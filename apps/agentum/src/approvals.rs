//! PreToolUse is the decision point; every failure denies the call.
use crate::runs::{
    api::{Failure, Result, RunApi},
    helpers::text,
};
use serde_json::{Value, json};
use std::{
    collections::HashSet,
    sync::{
        Mutex,
        atomic::{AtomicBool, Ordering},
    },
};
use tokio_util::sync::CancellationToken;

pub const HOOK_TIMEOUT_SECONDS: u64 = 90_000;
const UNAVAILABLE: &str = "The platform could not take this request, so the call did not run.";
const ABORTED: &str = "The run is ending, so the call did not run.";
const GATE_CAPABILITY: &str = "browser-gate-v1";
// The server refuses a gate body whose input is over this many bytes.
const MAX_GATE_INPUT_BYTES: usize = 65_536;
const PARKED: &str = "Your question was sent to the person. Their answer will arrive later as a new message in this conversation, so do not wait for it. End your turn now without calling more tools, and say briefly what you asked.";
pub fn tool_key(name: &str, servers: &[String]) -> String {
    let lower = name.to_lowercase();
    match lower.as_str() {
        "multiedit" => return "edit".into(),
        "webfetch" => return "web_fetch".into(),
        "websearch" => return "web_search".into(),
        "bash" | "edit" | "read" | "run_script" | "run_skill_script" | "web_fetch"
        | "web_search" | "write" => return lower,
        _ => {}
    }
    servers
        .iter()
        .filter_map(|key| {
            name.strip_prefix(&format!("mcp__{key}__"))
                .filter(|suffix| !suffix.is_empty())
                .map(|suffix| (key, suffix))
        })
        .max_by_key(|(key, _)| key.len())
        .map(|(key, suffix)| format!("{key}/{suffix}"))
        .unwrap_or(lower)
}
pub fn approval_summary(name: &str, input: &Value) -> String {
    let mut summary = format!("Use {name}");
    if name.contains('/') {
        summary = format!("Call {name}");
    } else if input.is_object() {
        if name == "a2a_send" && input["peer"].is_string() {
            summary = format!("Send a message to {}", text(&input["peer"]));
        } else if name.eq_ignore_ascii_case("bash") && input["command"].is_string() {
            summary = format!("Run `{}`", text(&input["command"]));
        } else if let Some(detail) = ["file_path", "url", "query"]
            .iter()
            .find_map(|key| input[key].as_str().filter(|s| !s.is_empty()))
        {
            summary = format!("{name} {detail}");
        }
    }
    let summary = regex::Regex::new("[\r\n\u{2028}\u{2029}]+")
        .unwrap()
        .replace_all(&summary, " ")
        .into_owned();
    if summary.encode_utf16().count() > 200 {
        format!(
            "{}…",
            String::from_utf16_lossy(&summary.encode_utf16().take(199).collect::<Vec<_>>())
        )
    } else {
        summary
    }
}
pub fn outcome_text(kind: &str, outcome: &Value) -> Result<Option<String>> {
    if kind == "takeover" {
        let message = match text(&outcome["status"]) {
            "expired" => "Nobody took over the computer in time. Go on without it or stop and say what you need.".into(),
            "cancelled" => "The person cancelled the takeover request. Go on without the computer or stop and say what you need.".into(),
            "answered" if outcome["answer"].is_object() && outcome["answer"].get("decision").is_none() && outcome["answer"].get("answers").is_none() => { let note = text(&outcome["answer"]["note"]);format!("A person took over the computer and handed it back.{}",if note.is_empty(){String::new()}else{format!(" Note: {note}")}) },
            _ => return Err(Failure::local(UNAVAILABLE)),
        };
        return Ok(Some(message));
    }
    let approval = kind == "approval";
    if kind == "browser_grant" && text(&outcome["status"]) == "answered" {
        let note = text(&outcome["answer"]["note"]);
        return match outcome["answer"]["granted"].as_bool() {
            Some(true) => Ok(None),
            Some(false) => Ok(Some(format!(
                "A person did not share the tab.{}",
                if note.is_empty() {
                    String::new()
                } else {
                    format!(" {note}")
                }
            ))),
            None => Err(Failure::local(UNAVAILABLE)),
        };
    }
    let approval = approval || kind == "browser_grant";
    match text(&outcome["status"]) {
        "expired"=>Ok(Some(if approval{"Nobody answered within the time limit, so the call did not run."}else{"Nobody answered the question in time. Go on without it or stop and say what you need."}.into())),
        "cancelled"=>Ok(Some(if approval{"The call was withdrawn because the run is ending."}else{"The question was withdrawn because the run is ending."}.into())),
        "answered" if approval=>match text(&outcome["answer"]["decision"]) {
            "deny"=>{let note=text(&outcome["answer"]["note"]);Ok(Some(format!("A person denied this call.{}",if note.is_empty(){String::new()}else{format!(" {note}")})))},
            "allow_once"|"always_allow"=>Ok(None),_=>Err(Failure::local(UNAVAILABLE))
        },
        "answered"=>outcome["answer"]["answers"].as_object().map(|a|Some(a.iter().map(|(q,a)|format!("Q: {q} A: {}",text(a))).collect::<Vec<_>>().join("\n"))).ok_or_else(||Failure::local(UNAVAILABLE)),
        _=>Err(Failure::local(UNAVAILABLE))
    }
}
pub fn question_answers(input: &Value, answer: &Value) -> Value {
    let mut answers = serde_json::Map::new();
    if let Some(questions) = input["questions"].as_array() {
        for question in questions {
            if let Some(q) = question["question"].as_str()
                && let Some(a) = answer["answers"][q].as_str()
            {
                answers.insert(q.into(), json!(a));
            }
        }
    }
    Value::Object(answers)
}
// The needs-approval body. Every tool carries its input when it fits the
// limit, so an approval shows what it would run. A larger input is left out
// rather than turning the call into a 400: a browser tool then fails closed
// on its input rules, any other tool is asked about without it.
fn gate_body(key: &str, input: &Value, tool_input: &Value) -> Value {
    let mut body = json!({"toolKey":key,"capability":GATE_CAPABILITY,"kind":"tool"});
    if let Some(id) = input["tool_use_id"]
        .as_str()
        .filter(|id| (1..=200).contains(&id.chars().count()))
    {
        body["toolUseId"] = json!(id);
    }
    if tool_input.to_string().len() <= MAX_GATE_INPUT_BYTES {
        body["input"] = tool_input.clone();
    }
    body
}
// Only deliberate gate verdicts may reach Claude as denial reasons. Transport
// errors are always rendered with the platform-unavailable message.
enum Denial {
    Unavailable,
    Reason(String),
}
impl From<Failure> for Denial {
    fn from(_: Failure) -> Self {
        Self::Unavailable
    }
}
pub struct Gate {
    api: RunApi,
    asking: Mutex<HashSet<String>>,
    servers: Vec<String>,
    current: bool,
    later: bool,
    parked: AtomicBool,
}
impl Gate {
    pub fn new(api: RunApi, claim: &Value) -> Self {
        Self {
            api,
            asking: Mutex::new(
                claim["toolRules"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .filter_map(|v| v.as_str().map(str::to_owned))
                    .collect(),
            ),
            servers: claim["mcpServers"]
                .as_object()
                .into_iter()
                .flat_map(|o| o.keys().cloned())
                .collect(),
            current: claim["currentApprovals"] == true,
            later: claim["questionsLater"] == true,
            parked: AtomicBool::new(false),
        }
    }
    pub fn parked(&self) -> bool {
        self.parked.load(Ordering::SeqCst)
    }
    async fn retry<T, F, Fut>(&self, cancel: &CancellationToken, mut work: F) -> Result<T>
    where
        F: FnMut() -> Fut,
        Fut: std::future::Future<Output = Result<T>>,
    {
        for attempt in 0..=10 {
            let result = tokio::select! {_ = cancel.cancelled()=>return Err(Failure::local(ABORTED)),result=work()=>result};
            match result {
                Err(e) if e.transient() && attempt < 10 => {
                    let delay = crate::relay::retry_delay(
                        crate::relay::SocketRole::AgentHost,
                        attempt,
                        false,
                        rand::random(),
                    );
                    tokio::select! {_ = cancel.cancelled()=>return Err(Failure::local(ABORTED)),_=tokio::time::sleep(delay)=>{}}
                }
                other => return other,
            }
        }
        unreachable!()
    }
    async fn decide(
        &self,
        input: &Value,
        cancel: &CancellationToken,
    ) -> std::result::Result<Value, Denial> {
        let name = text(&input["tool_name"]);
        let key = tool_key(name, &self.servers);
        let asks = matches!(name, "AskUserQuestion" | "ask_user");
        if asks && self.parked() {
            return Err(Denial::Reason(PARKED.into()));
        }
        let api = self.api.with_cancel(cancel.clone());
        let empty_input = json!({});
        let tool_input = if input["tool_input"].is_null() {
            &empty_input
        } else {
            &input["tool_input"]
        };
        let required = if self.current && !asks {
            let response = api
                .call("needs-approval", Some(&gate_body(&key, input, tool_input)))
                .await?;
            if response.get("action").is_some() {
                return self.flagged(&response, &key, cancel, &api).await;
            }
            response["required"]
                .as_bool()
                .ok_or_else(|| Failure::local(UNAVAILABLE))?
        } else {
            self.asking.lock().unwrap().contains(&key)
        };
        if !asks && !required {
            return Ok(json!({}));
        }
        let display = if asks {
            let questions=tool_input["questions"].as_array().filter(|a|(1..=4).contains(&a.len())).ok_or_else(||Denial::Reason("AskUserQuestion needs one to four questions, each with its text. Ask again with that shape.".into()))?;
            let mut shown = vec![];
            for q in questions {
                let question=q["question"].as_str().filter(|q|!q.is_empty()).ok_or_else(||Denial::Reason("AskUserQuestion needs one to four questions, each with its text. Ask again with that shape.".into()))?;
                let choices = q["options"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .filter_map(|v| v["label"].as_str().filter(|s| !s.is_empty()))
                    .collect::<Vec<_>>();
                if choices.len() > 6 {
                    return Err(Denial::Unavailable);
                }
                let mut item = json!({"question":question});
                if !choices.is_empty() {
                    item["choices"] = json!(choices);
                }
                if let Some(header) = q["header"].as_str().filter(|s| !s.is_empty()) {
                    item["header"] = json!(header);
                }
                if let Some(multi) = q["multiSelect"].as_bool() {
                    item["multiSelect"] = json!(multi);
                }
                shown.push(item);
            }
            json!({"questions":shown})
        } else {
            let serialized = tool_input.to_string();
            let displayed = if serialized.len() > 8192 {
                json!(format!(
                    "{}… [truncated]",
                    String::from_utf16_lossy(
                        &serialized.encode_utf16().take(1300).collect::<Vec<_>>()
                    )
                ))
            } else {
                tool_input.clone()
            };
            json!({"input":displayed,"summary":approval_summary(if key.contains('/') {&key}else{name},tool_input),"toolKey":key,"toolName":name})
        };
        let kind = if asks { "question" } else { "approval" };
        let body =
            json!({"kind":kind,"toolName":name,"toolUseId":input["tool_use_id"],"display":display});
        let opened = self
            .retry(cancel, || api.call("requests", Some(&body)))
            .await?;
        let mut outcome = opened["outcome"].clone();
        if outcome.is_null() && !opened["requestId"].is_string() {
            return Err(Denial::Unavailable);
        }
        if asks && self.later && opened["deferred"] == true && outcome.is_null() {
            self.parked.store(true, Ordering::SeqCst);
            return Err(Denial::Reason(PARKED.into()));
        }
        while outcome.is_null() {
            outcome = self
                .retry(cancel, || api.wait(text(&opened["requestId"])))
                .await?["outcome"]
                .clone();
        }
        let reason = outcome_text(kind, &outcome)?;
        let mut result = json!({"hookEventName":"PreToolUse","permissionDecision":"allow"});
        if asks {
            if !outcome["answer"]["answers"].is_object() {
                return Err(Denial::Reason(reason.unwrap_or_else(|| UNAVAILABLE.into())));
            }
            let mut updated = tool_input.clone();
            updated["answers"] = question_answers(tool_input, &outcome["answer"]);
            result["updatedInput"] = updated;
        } else if let Some(reason) = reason {
            return Err(Denial::Reason(reason));
        } else if outcome["answer"]["decision"] == "always_allow" {
            self.asking.lock().unwrap().remove(&key);
        }
        Ok(json!({"hookSpecificOutput":result}))
    }
    // A reply in the browser-gate-v1 shape: the server decided, and opened any
    // request itself, so the hook never opens one here.
    async fn flagged(
        &self,
        response: &Value,
        key: &str,
        cancel: &CancellationToken,
        api: &RunApi,
    ) -> std::result::Result<Value, Denial> {
        match response["action"].as_str() {
            Some("allow") => return Ok(json!({})),
            Some("wait") => {}
            // A deliberate verdict on the call's input: the agent reads why.
            Some("deny") => {
                return Err(response["reason"]
                    .as_str()
                    .filter(|reason| !reason.is_empty())
                    .map_or(Denial::Unavailable, |reason| {
                        Denial::Reason(reason.to_owned())
                    }));
            }
            _ => return Err(Denial::Unavailable),
        }
        let request = response["requestId"]
            .as_str()
            .filter(|id| !id.is_empty())
            .ok_or(Denial::Unavailable)?;
        let kind = response["requestKind"]
            .as_str()
            .filter(|kind| matches!(*kind, "approval" | "browser_grant" | "takeover"))
            .ok_or(Denial::Unavailable)?;
        let mut outcome = Value::Null;
        while outcome.is_null() {
            outcome = self.retry(cancel, || api.wait(request)).await?["outcome"].clone();
        }
        let reason = outcome_text(kind, &outcome)?;
        // A takeover is answered by its outcome, so /mcp never runs the tool.
        if kind == "takeover" {
            return Err(Denial::Reason(reason.unwrap_or_else(|| UNAVAILABLE.into())));
        }
        if let Some(reason) = reason {
            return Err(Denial::Reason(reason));
        }
        if outcome["answer"]["decision"] == "always_allow" {
            self.asking.lock().unwrap().remove(key);
        }
        Ok(
            json!({"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"allow"}}),
        )
    }
    pub async fn hook(&self, input: &Value, cancel: CancellationToken) -> Value {
        if input["hook_event_name"] != "PreToolUse" {
            return json!({});
        }
        match self.decide(input, &cancel).await {
            Ok(v) => v,
            Err(denial) => {
                let reason = if cancel.is_cancelled() {
                    ABORTED.to_owned()
                } else {
                    match denial {
                        Denial::Unavailable => UNAVAILABLE.into(),
                        Denial::Reason(reason) => reason,
                    }
                };
                json!({"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"deny","permissionDecisionReason":reason}})
            }
        }
    }
}
