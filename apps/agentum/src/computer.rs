//! Computer protocol v1: machine-local policy, bounded execution and transfers.
mod audit;
pub mod browser;
pub mod files;
mod policy;
mod runner;
mod worker;
use crate::{
    Error, Result,
    instance::{Config, Paths},
    privilege::on_path,
    relay::{Reply, Role, Shutdown, SocketRole},
    wire::{self, ComputerCapabilities, ComputerHello},
};
use async_trait::async_trait;
use serde_json::{Value, json};
use std::{
    collections::HashMap,
    path::PathBuf,
    sync::{Arc, Mutex, OnceLock},
};
use tokio::sync::Semaphore;
use tokio_util::sync::CancellationToken;
pub use worker::entry as worker_entry;
#[derive(Debug)]
pub struct Fault {
    pub code: &'static str,
    pub message: String,
}
pub(crate) type OpResult<T> = std::result::Result<T, Fault>;
impl Fault {
    pub fn new(code: &'static str, message: impl Into<String>) -> Self {
        Self {
            code,
            message: message.into(),
        }
    }
    pub fn decode(error: impl std::fmt::Display) -> Self {
        Self::new("bad_request", error.to_string())
    }
}
impl From<std::io::Error> for Fault {
    fn from(e: std::io::Error) -> Self {
        Self::new(
            if e.kind() == std::io::ErrorKind::NotFound {
                "not_found"
            } else {
                "op_failed"
            },
            e.to_string(),
        )
    }
}
pub fn hello(
    hostname: &str,
    os: &str,
    arch: &str,
    version: &str,
    user: &str,
    workdir: &str,
    capabilities: ComputerCapabilities,
) -> ComputerHello {
    ComputerHello {
        r#type: "hello".into(),
        protocol_version: 1,
        hostname: hostname.into(),
        os: os.into(),
        arch: arch.into(),
        version: version.into(),
        run_as_user: user.into(),
        workdir: workdir.into(),
        capabilities,
    }
}
struct Engine {
    audit_sink: Option<tokio::sync::mpsc::UnboundedSender<Value>>,
    policy: policy::Policy,
    state: PathBuf,
    audit: Mutex<Option<audit::Log>>,
    transfers: files::Transfers,
    running: Mutex<HashMap<String, CancellationToken>>,
    pids: Mutex<HashMap<String, u32>>,
    slots: Semaphore,
    process_gate: Mutex<()>,
    handlers: Arc<Semaphore>,
    desktop: Option<Arc<crate::desktop::Desktop>>,
    /// A display per run beside the base desktop, when the desktop runs and the cap is above 0.
    runs: Option<Arc<crate::desktop::RunDesktops>>,
}
impl Engine {
    fn new(
        config: crate::instance::ComputerConfig,
        state: PathBuf,
        config_dir: PathBuf,
        work: PathBuf,
        desktop: Option<Arc<crate::desktop::Desktop>>,
    ) -> OpResult<Self> {
        Self::prepare(config, state, config_dir, work, desktop, None)
    }
    fn prepare(
        mut config: crate::instance::ComputerConfig,
        state: PathBuf,
        config_dir: PathBuf,
        work: PathBuf,
        desktop: Option<Arc<crate::desktop::Desktop>>,
        audit_sink: Option<tokio::sync::mpsc::UnboundedSender<Value>>,
    ) -> OpResult<Self> {
        if config.max_concurrent == 0 {
            config.max_concurrent = 4;
        }
        if config.max_queue == 0 {
            config.max_queue = 32;
        }
        if config.max_exec_seconds == 0 {
            config.max_exec_seconds = 1800;
        }
        if config.max_file_bytes == 0 {
            config.max_file_bytes = 256 << 20;
        }
        let slots = Semaphore::new(config.max_concurrent);
        let policy = policy::Policy::new(config, state.clone(), config_dir, work)?;
        ensure_directory(&policy.work)?;
        crate::instance::private_dir(&state.join("running"))
            .map_err(|e| Fault::new("op_failed", e.to_string()))?;
        let audit = Mutex::new(if audit_sink.is_none() {
            Some(audit::Log::new(
                &state,
                policy.config.audit_max_bytes,
                policy.config.audit_keep,
            )?)
        } else {
            None
        });
        runner::sweep(&state);
        let runs = desktop
            .as_deref()
            .filter(|_| policy.config.desktop_runs > 0)
            .map(|base| {
                Arc::new(crate::desktop::RunDesktops::new(
                    &state,
                    base,
                    policy.config.desktop_runs,
                ))
            });
        Ok(Self {
            audit_sink,
            policy,
            state,
            audit,
            transfers: Default::default(),
            running: Default::default(),
            pids: Default::default(),
            slots,
            process_gate: Mutex::new(()),
            handlers: Arc::new(Semaphore::new(64)),
            desktop,
            runs,
        })
    }
    fn reserve(&self, id: &str) -> OpResult<()> {
        let mut running = self.running.lock().unwrap();
        if running.contains_key(id) {
            return Err(Fault::new(
                "duplicate_id",
                "a command with this request id is already running",
            ));
        }
        if running.len()
            >= self.policy.config.max_concurrent.max(1) + self.policy.config.max_queue.max(1)
        {
            return Err(Fault::new(
                "queue_full",
                "too many commands are already queued",
            ));
        }
        running.insert(id.into(), CancellationToken::new());
        Ok(())
    }
    fn cancel(&self, id: &str) -> bool {
        if let Some(token) = self.running.lock().unwrap().get(id) {
            token.cancel();
            true
        } else {
            false
        }
    }
    fn record(&self, entry: Value) {
        if let Some(sink) = &self.audit_sink {
            let _ = sink.send(json!({"audit":entry}));
            return;
        }
        if let Some(log) = self.audit.lock().unwrap().as_mut()
            && let Err(error) = log.record(entry)
        {
            tracing::warn!(%error,"Cannot write computer audit log");
        }
    }
    async fn dispatch(&self, frame: Value) -> OpResult<Value> {
        let op = frame["op"].as_str().unwrap_or("");
        let id = frame["id"].as_str().unwrap_or("");
        let mut entry = json!({"op":op,"request_id":id});
        let cwd = frame["cwd"]
            .as_str()
            .filter(|s| !s.is_empty())
            .map(std::path::Path::new)
            .unwrap_or(&self.policy.work);
        if op == "exec"
            && let Ok(cwd) = policy::resolve(cwd)
        {
            entry["cwd"] = json!(cwd);
        }
        if let Some(path) = frame["path"].as_str()
            && let Ok(path) = policy::resolve(std::path::Path::new(path))
        {
            entry["path"] = json!(path);
        }
        if let Some(command) = frame.get("command") {
            entry["command"] = command.clone();
        }
        let mut result = match op {
            "exec" => {
                let token = self
                    .running
                    .lock()
                    .unwrap()
                    .get(id)
                    .cloned()
                    .unwrap_or_default();
                let result = runner::exec(self, id, frame.clone(), token).await;
                self.running.lock().unwrap().remove(id);
                result
            }
            "cancel" => match frame["target_id"].as_str() {
                Some(target) => Ok(json!({"cancelled":self.cancel(target)})),
                None => Err(Fault::new("bad_request", "target_id must be a string")),
            },
            "file_put" => self.transfers.put(frame.clone(), &self.policy).await,
            "file_get" => files::get(frame.clone(), &self.policy),
            op if op.starts_with("desktop_") => self.desktop_op(&frame).await,
            _ => Err(Fault::new(
                "unknown_op",
                "this computer does not implement the requested op",
            )),
        };
        entry["outcome"] = json!(match &result {
            Ok(r) if op == "exec" && r["_started"] == false => "error",
            Ok(_) => "ok",
            Err(e) if ["denied", "read_only"].contains(&e.code) => "denied",
            Err(_) => "error",
        });
        if let Some(actions) = frame["actions"].as_array().filter(|a| a.len() <= 64) {
            entry["actions"] = json!(
                actions
                    .iter()
                    .filter_map(|a| a["type"].as_str())
                    .collect::<Vec<_>>()
            );
        }
        if matches!(op, "desktop_snapshot" | "desktop_act" | "desktop_apps") {
            // The app, ref and action the model named, and how much it typed, never what.
            for key in ["app", "ref", "action"] {
                if let Some(value) = frame[key].as_str() {
                    entry[key] = json!(value.chars().take(64).collect::<String>());
                }
            }
            if let Some(text) = frame["text"].as_str() {
                entry["typed"] = json!(text.chars().count());
            }
            if frame["headed"] == true {
                entry["headed"] = json!(true);
            }
        }
        if op == "cancel" {
            entry["command"] = json!(format!(
                "cancel {}",
                frame["target_id"].as_str().unwrap_or("")
            ));
        }
        match &result {
            Ok(r) => {
                if let Some(data) = r["data_b64"].as_str() {
                    entry["bytes"] = json!(data.len());
                }
                if let Some(text) = r["text"].as_str() {
                    entry["bytes"] = json!(text.len());
                }
                if op == "desktop_act"
                    && let Some(app) = r["app"].as_str()
                {
                    entry["app"] = json!(app);
                }
                if op == "desktop_clipboard_set" {
                    entry["bytes"] = json!(frame["text"].as_str().map_or(0, str::len));
                }
                for (src, dst) in [
                    ("exit_code", "exit_code"),
                    ("bytes_total", "bytes"),
                    ("bytes_written", "bytes"),
                    ("truncated", "truncated"),
                    ("duration_ms", "duration_ms"),
                ] {
                    if let Some(v) = r.get(src) {
                        entry[dst] = v.clone();
                    }
                }
            }
            Err(e) => entry["error"] = json!(audited_error(e, op)),
        }
        self.record(entry);
        if let Ok(value) = &mut result
            && let Some(object) = value.as_object_mut()
        {
            object.remove("_started");
        }
        result
    }
    /// A desktop op on the display it names: a run's display when the frame names a run and
    /// this computer runs one per run, the base desktop otherwise.
    async fn desktop_op(&self, frame: &Value) -> OpResult<Value> {
        let op = frame["op"].as_str().unwrap_or("");
        let run = frame["run_id"].as_str().filter(|run| !run.is_empty());
        let config = &self.policy.config;
        match (&self.runs, run) {
            (Some(runs), Some(run)) if op == "desktop_release" => {
                let (runs, run) = (runs.clone(), run.to_owned());
                let released = tokio::task::spawn_blocking(move || runs.release(&run))
                    .await
                    .unwrap_or(false);
                Ok(json!({ "released": released }))
            }
            (Some(runs), Some(run)) => {
                // Only an agent's desktop op creates a display; a person's never does.
                let create = frame["create_display"] == true;
                let display =
                    tokio::task::block_in_place(|| runs.get(run, create))?.ok_or_else(|| {
                        Fault::new("desktop_unavailable", "this task has no desktop open")
                    })?;
                crate::desktop::dispatch(Some(&display.desktop), frame, config).await
            }
            (_, _) if op == "desktop_release" => Ok(json!({ "released": false })),
            (runs, _) => {
                let result = crate::desktop::dispatch(self.desktop.as_deref(), frame, config).await;
                // The clear after a person empties every display, since they may have used any.
                if result.is_ok()
                    && op == "desktop_clipboard_set"
                    && frame["all_displays"] == true
                    && let Some(runs) = runs
                {
                    for display in runs.all() {
                        match crate::desktop::dispatch(Some(&display.desktop), frame, config).await
                        {
                            Err(error) if error.code != "desktop_unavailable" => return Err(error),
                            _ => {}
                        }
                    }
                }
                result
            }
        }
    }
    /// The display env a command of `run` gets: the run's display if it has one, nothing if
    /// it has none, and the base desktop for a command that names no run.
    fn display_env(&self, run: Option<&str>) -> Vec<(String, String)> {
        match (&self.runs, run.filter(|run| !run.is_empty())) {
            (Some(runs), Some(run)) => tokio::task::block_in_place(|| runs.get(run, false))
                .ok()
                .flatten()
                .map(|display| display.environment())
                .unwrap_or_default(),
            _ => self
                .desktop
                .as_ref()
                .map(|desktop| desktop.environment())
                .unwrap_or_default(),
        }
    }
    /// Ends the base desktop and every run display.
    fn stop_desktops(&self) {
        if let Some(runs) = &self.runs {
            runs.stop();
        }
        if let Some(desktop) = &self.desktop {
            desktop.stop();
        }
    }
    fn stop(&self) {
        let _gate = self.process_gate.lock().unwrap();
        for token in self.running.lock().unwrap().values() {
            token.cancel();
        }
        for pid in self.pids.lock().unwrap().values() {
            runner::kill(*pid);
        }
        self.transfers.abandon();
    }
}
struct Computer {
    paths: Paths,
    name: String,
    config: Config,
    state_file: PathBuf,
    config_dir: PathBuf,
    agent_home: PathBuf,
    workdir: PathBuf,
    engine: OnceLock<Arc<Engine>>,
    capabilities: OnceLock<ComputerCapabilities>,
    worker: OnceLock<worker::Worker>,
    browser: OnceLock<browser::Host>,
    shared: OnceLock<Arc<browser::shared::Shared>>,
    relay: tokio::sync::watch::Sender<Option<Reply>>,
}
pub fn role(paths: &Paths, name: &str, config: &Config) -> Arc<dyn Role> {
    Arc::new(Computer {
        paths: paths.clone(),
        name: name.into(),
        config: config.clone(),
        state_file: paths.state(name).join("connection-computer.json"),
        config_dir: paths.config(name),
        agent_home: paths.agent_home(name),
        workdir: config
            .computer
            .workdir
            .clone()
            .unwrap_or_else(|| paths.work_root(name, &config.run_as)),
        engine: OnceLock::new(),
        capabilities: OnceLock::new(),
        worker: OnceLock::new(),
        browser: OnceLock::new(),
        shared: OnceLock::new(),
        relay: tokio::sync::watch::channel(None).0,
    })
}
#[async_trait]
impl Role for Computer {
    fn kind(&self) -> SocketRole {
        SocketRole::Computer
    }
    fn state_file(&self) -> Option<&std::path::Path> {
        Some(&self.state_file)
    }
    fn prerequisites(&self) -> Result<()> {
        if self.config.run_as != crate::instance::RunAs::AgentUser {
            crate::privilege::computer::check_root(
                nix::unistd::geteuid().as_raw(),
                self.config.computer.allow_root,
                &self.name,
            )?;
        }
        let (private, shared) = browser::modes(&self.config.computer);
        if cfg!(any(target_os = "linux", target_os = "macos")) && shared {
            match browser::shared::start(&self.paths, &self.name, &self.config.computer) {
                Ok((host, events)) => {
                    tokio::spawn(browser::shared::forward(events, self.relay.subscribe()));
                    let _ = self.shared.set(host);
                }
                Err(fault) => tracing::warn!(reason = %fault.message, "Shared tab disabled"),
            }
        }
        if cfg!(target_os = "linux") && private {
            match browser::Host::start(self) {
                Ok(host) => {
                    let _ = self.browser.set(host);
                }
                Err(fault) => tracing::warn!(
                    reason = %fault.message,
                    "Private browser disabled: no origin list, setup missing or Chromium sandbox self-test failed"
                ),
            }
        }
        if self.config.run_as == crate::instance::RunAs::AgentUser {
            let worker = worker::Worker::start(self)?;
            let capabilities = worker.capabilities();
            let _ = self.capabilities.set(capabilities);
            let _ = self.worker.set(worker);
            return Ok(());
        }
        let state = self.state_file.parent().unwrap();
        let mut reason = None;
        let desktop = if self.config.computer.desktop {
            match crate::desktop::Desktop::launch(
                state,
                self.config.computer.desktop_display.unwrap_or(90),
                !self.config.computer.allow_apps.is_empty(),
            ) {
                Ok(d) => Some(Arc::new(d)),
                Err(e) => {
                    reason = Some(e.message.chars().take(256).collect());
                    tracing::warn!(reason=?reason,"Desktop unavailable");
                    None
                }
            }
        } else {
            None
        };
        let _ = self.capabilities.set(detect_capabilities(
            desktop.is_some(),
            desktop.is_some() && !self.config.computer.allow_apps.is_empty(),
            if desktop.is_some() {
                self.config.computer.desktop_runs
            } else {
                0
            },
            reason,
        ));
        let engine=Engine::new(self.config.computer.clone(),state.into(),self.config_dir.clone(),self.workdir.clone(),desktop).map_err(|e|Error::new(5,format!("Prepare computer role: {}. Check ownership and permissions of {} and the --workdir setting.",e.message,state.display())))?;
        let _ = self.engine.set(Arc::new(engine));
        Ok(())
    }
    fn machine_name(&self) -> &str {
        &self.config.machine_name
    }
    async fn problems(&self) -> Option<Value> {
        Some(
            crate::doctor::problems(&crate::doctor::Context {
                paths: &self.paths,
                name: &self.name,
                config: Some(&self.config),
            })
            .await,
        )
    }
    fn hello(&self) -> Value {
        let capabilities = self
            .capabilities
            .get()
            .map(|c| ComputerCapabilities {
                python3: c.python3,
                git: c.git,
                skills: c.skills,
                desktop: c.desktop,
                agent_desktop: c.agent_desktop,
                desktop_runs: c.desktop_runs,
                desktop_unavailable_reason: c.desktop_unavailable_reason.clone(),
            })
            .unwrap_or(ComputerCapabilities {
                python3: false,
                git: false,
                skills: false,
                desktop: false,
                agent_desktop: false,
                desktop_runs: 0,
                desktop_unavailable_reason: None,
            });
        let capabilities = self.worker.get().map_or(capabilities, |w| w.capabilities());
        let mut value = serde_json::to_value(hello(
            &wire::hostname(),
            wire::os(),
            wire::arch(),
            &format!("agentum-rs@{}", crate::VERSION),
            &self.config.run_as.user(&self.name),
            &self
                .engine
                .get()
                .map(|e| e.policy.work.clone())
                .unwrap_or_else(|| {
                    self.worker
                        .get()
                        .map(|w| w.workdir())
                        .unwrap_or(self.workdir.clone())
                })
                .to_string_lossy(),
            capabilities,
        ))
        .expect("encode hello");
        let shared = self.shared.get().is_some();
        if let Some(host) = self.browser.get() {
            value["capabilities"]["browser"] = host.capability.clone();
            value["capabilities"]["browser"]["shared_tab"] = json!(shared);
        } else if shared {
            value["capabilities"]["browser"] =
                json!({"version":1,"private":false,"shared_tab":true,"separate_uid":false});
        }
        value
    }
    fn on_frame(&self, frame: Value, reply: Reply) -> Result<()> {
        if frame["op"]
            .as_str()
            .is_some_and(|op| op.starts_with("browser_"))
            || frame.get("browser_profile").is_some()
        {
            if let Some(shared) = self.shared.get()
                && frame.get("browser_profile").is_none()
                && (self.browser.get().is_none() || shared.owns(&frame))
            {
                shared.frame(frame, reply)
            } else if let Some(host) = self.browser.get() {
                host.frame(frame, reply)
            } else {
                browser::refuse(&frame, reply)
            }
            return Ok(());
        }
        if let Some(worker) = self.worker.get() {
            return worker.frame(frame, reply);
        }
        let Some(engine) = self.engine.get().cloned() else {
            return Err(Error::new(5, "computer role was not prepared"));
        };
        let id = frame["id"].as_str().unwrap_or("").to_owned();
        let exec = frame["op"] == "exec";
        let refusal = if id.is_empty() {
            Some(Fault::new(
                "bad_request",
                "a nonempty request id is required",
            ))
        } else if exec {
            engine.reserve(&id).err()
        } else {
            None
        };
        let permit = engine.handlers.clone().try_acquire_owned();
        let refusal = refusal.or_else(|| {
            permit.as_ref().err().map(|_| {
                if exec {
                    engine.running.lock().unwrap().remove(&id);
                }
                Fault::new("queue_full", "too many in-flight handlers")
            })
        });
        tokio::spawn(async move {
            let _permit = permit.ok();
            let result = match refusal {
                Some(e) => {
                    engine.record(json!({"op":frame["op"],"request_id":id,"outcome":"error","error":e.message}));
                    Err(e)
                }
                None => engine.dispatch(frame).await,
            };
            let response = encode_reply(&id, result);
            if let Err(error) = reply.send(response).await {
                engine.record(
                    json!({"request_id":id,"outcome":"reply_dropped","error":error.to_string()}),
                );
            }
        });
        Ok(())
    }
    fn on_connect(&self, reply: Reply) {
        self.relay.send_replace(Some(reply));
    }
    async fn shutdown(&self, reason: Shutdown) {
        if let Some(shared) = self.shared.get()
            && matches!(reason, Shutdown::Stopped | Shutdown::Revoked)
        {
            shared.stop();
        }
        if let Some(host) = self.browser.get() {
            host.stop(reason).await;
        }
        if let Some(worker) = self.worker.get() {
            worker.shutdown(reason);
        }
        if let Some(engine) = self.engine.get() {
            engine.transfers.abandon();
            if matches!(reason, Shutdown::Stopped | Shutdown::Revoked) {
                engine.stop();
                engine.stop_desktops();
            }
        }
    }
}
#[cfg(test)]
mod tests;

pub(crate) fn kill_group(pid: u32) {
    runner::kill(pid);
}

pub(crate) fn ensure_directory(path: &std::path::Path) -> std::io::Result<()> {
    use std::os::unix::fs::DirBuilderExt;
    std::fs::DirBuilder::new()
        .recursive(true)
        .mode(0o700)
        .create(path)
}

fn detect_capabilities(
    desktop: bool,
    agent_desktop: bool,
    desktop_runs: u16,
    reason: Option<String>,
) -> ComputerCapabilities {
    let python3 = on_path("python3");
    let git = on_path("git");
    let skills = python3
        && git
        && std::process::Command::new("timeout")
            .args(["10", "python3", "-c", "import pydantic"])
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .status()
            .is_ok_and(|s| s.success());
    ComputerCapabilities {
        python3,
        git,
        skills,
        desktop,
        agent_desktop,
        desktop_runs,
        desktop_unavailable_reason: reason,
    }
}

/// What the audit keeps of an error. agent-desktop can quote the element's value in a refusal,
/// and for an action that value is what was just typed, so the log keeps only its error code.
fn audited_error(error: &Fault, op: &str) -> String {
    if op == "desktop_act"
        && error.code == "op_failed"
        && let Some((code, _)) = error.message.split_once(": ")
    {
        let plain = !code.is_empty()
            && code.len() <= 40
            && code.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_');
        return if plain {
            code
        } else {
            "agent-desktop refused the action"
        }
        .into();
    }
    error.message.clone()
}

fn encode_reply(id: &str, result: OpResult<Value>) -> Value {
    let reply = match result {
        Ok(result) => json!({"id":id,"result":result}),
        Err(e) => json!({"id":id,"error":{"code":e.code,"message":e.message}}),
    };
    bound_reply(reply)
}
fn bound_reply(reply: Value) -> Value {
    if serde_json::to_vec(&reply).map_or(true, |bytes| bytes.len() > 8 << 20) {
        json!({"id":reply["id"],"error":{"code":"frame_too_large","message":"reply exceeds the 8 MiB frame limit"}})
    } else {
        reply
    }
}
