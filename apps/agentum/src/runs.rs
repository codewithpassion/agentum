//! RC.4 owns agent_host execution. The transport owns socket lifecycle.
pub mod api;
pub mod copy;
mod executor;
pub mod files;
pub mod helpers;
use crate::{
    Error, Result,
    instance::{Config, Paths, RunAs},
    relay::{Reply, Role, Shutdown, SocketRole},
    wire,
};
use api::{Http, RunApi};
use async_trait::async_trait;
use helpers::{Masker, text};
use serde_json::{Value, json};
use std::{
    collections::{HashMap, HashSet, VecDeque},
    path::PathBuf,
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, Ordering},
    },
};
use tokio::sync::{Notify, mpsc, oneshot};
use tokio_util::sync::CancellationToken;

/// How long the daemon waits for a run's session to take a steered message.
/// The relay gives up after 2 s, so this answers first.
const STEER_ANSWER_TIMEOUT: std::time::Duration = std::time::Duration::from_millis(1500);

/// The most runs of one agent the daemon runs at once, whatever an offer says
/// (`MAX_LIVE_RUN_LIMIT` on the server).
const MAX_LIVE_RUN_LIMIT: usize = 20;
struct Slot {
    run: String,
    /// The queue the run came from: its agent, or `subagent:<run>` for a subagent.
    lane: String,
    cancel: CancellationToken,
    changes: mpsc::UnboundedSender<Vec<String>>,
    steers: mpsc::UnboundedSender<crate::claude::Steer>,
}
#[derive(Default)]
struct State {
    known: HashSet<String>,
    queues: HashMap<String, VecDeque<String>>,
    /// The runs working now, by run id.
    active: HashMap<String, Slot>,
    /// How many runs of each agent may work at once, from its latest offer. 1 when
    /// no offer named a limit, as for a server that predates parallel runs.
    limits: HashMap<String, usize>,
    stopped: bool,
}
impl State {
    /// How many runs of `lane` may work at once: a subagent runs alone in its lane.
    fn capacity(&self, lane: &str) -> usize {
        self.limits.get(lane).copied().unwrap_or(1)
    }
}
#[derive(Clone)]
struct Host {
    root: PathBuf,
    config: Config,
    credential: String,
    user: Option<String>,
    state: Arc<Mutex<State>>,
    /// The working folders the runs share, with their locks and library watchers.
    copies: copy::Copies,
    idle: Arc<Notify>,
    /// Whether the installed Claude Code takes `--autocompact`. Set once in
    /// `prerequisites`, so runs never read the version.
    autocompact: Arc<AtomicBool>,
    /// Whether the installed Claude Code can be steered (`supports_steer`).
    /// Set once in `prerequisites`, with `autocompact`.
    steer: Arc<AtomicBool>,
}
struct AgentHost {
    instance: String,
    paths: Paths,
    state_file: PathBuf,
    host: Host,
    load_error: Option<String>,
    claude_version: Mutex<String>,
}
pub fn role(paths: &Paths, name: &str, config: &Config) -> Arc<dyn Role> {
    let loaded = paths.load(name);
    let load_error = loaded.as_ref().err().map(ToString::to_string);
    let credential = loaded.map(|(_, credential)| credential).unwrap_or_default();
    Arc::new(AgentHost {
        instance: name.into(),
        paths: paths.clone(),
        state_file: paths.state(name).join("connection-agent_host.json"),
        host: Host {
            root: paths.work_root(name, &config.run_as),
            config: config.clone(),
            credential,
            user: if config.run_as == RunAs::AgentUser {
                Some(config.run_as.user(name))
            } else {
                None
            },
            state: Arc::new(Mutex::new(State::default())),
            copies: copy::Copies::default(),
            idle: Arc::new(Notify::new()),
            autocompact: Arc::new(AtomicBool::new(false)),
            steer: Arc::new(AtomicBool::new(false)),
        },
        load_error,
        claude_version: Mutex::new("unknown".into()),
    })
}
impl Host {
    fn offer(&self, agent: String, run: String) {
        self.offer_slot(agent.clone(), run, agent);
    }
    /// An `offer` frame. A server that runs several runs of an agent at once names the
    /// agent's limit in it; without one the agent keeps the limit it had, 1 at first.
    fn on_offer(&self, frame: &Value) {
        let (Some(agent), Some(run)) = (frame["agentId"].as_str(), frame["runId"].as_str()) else {
            return;
        };
        if let Some(limit) = frame["liveRunLimit"].as_u64() {
            self.limit(agent, limit);
        }
        if frame["subagent"] == true {
            self.offer_subagent(agent.into(), run.into());
        } else {
            self.offer(agent.into(), run.into());
        }
    }
    /// The agent's live run limit, from an offer. A raise starts queued runs at once.
    /// A lower limit stops nothing: no run of the agent starts until fewer than the
    /// new limit work.
    fn limit(&self, agent: &str, limit: u64) {
        let limit = usize::try_from(limit)
            .unwrap_or(MAX_LIVE_RUN_LIMIT)
            .clamp(1, MAX_LIVE_RUN_LIMIT);
        self.state
            .lock()
            .unwrap()
            .limits
            .insert(agent.to_owned(), limit);
        self.pump(agent.to_owned(), agent.to_owned());
    }
    fn offer_subagent(&self, agent: String, run: String) {
        // A subagent has its own session. Ordinary runs keep the per-agent FIFO.
        self.offer_slot(agent, run.clone(), format!("subagent:{run}"));
    }
    fn offer_slot(&self, agent: String, run: String, slot: String) {
        let mut state = self.state.lock().unwrap();
        if state.stopped || !state.known.insert(run.clone()) {
            return;
        }
        state.queues.entry(slot.clone()).or_default().push_back(run);
        drop(state);
        self.pump(agent, slot);
    }
    /// Starts queued runs of `slot` while it has room.
    fn pump(&self, agent: String, slot: String) {
        while self.start_next(&agent, &slot) {}
    }
    /// Starts the next queued run of `slot` when fewer than its limit work. False when
    /// it started none.
    fn start_next(&self, agent: &str, slot: &str) -> bool {
        let mut state = self.state.lock().unwrap();
        let working = state.active.values().filter(|s| s.lane == slot).count();
        if working >= state.capacity(slot) {
            return false;
        }
        let Some(run) = state.queues.get_mut(slot).and_then(VecDeque::pop_front) else {
            state.queues.remove(slot);
            return false;
        };
        let cancel = CancellationToken::new();
        let (changes, receiver) = mpsc::unbounded_channel();
        let (steers, steer_receiver) = mpsc::unbounded_channel();
        state.active.insert(
            run.clone(),
            Slot {
                run: run.clone(),
                lane: slot.to_owned(),
                cancel: cancel.clone(),
                changes,
                steers,
            },
        );
        drop(state);
        let agent = agent.to_owned();
        let slot = slot.to_owned();
        let host = self.clone();
        tokio::spawn(async move {
            let initial = Masker::new(&json!({"machine_credential":host.credential}));
            // Claim remains in flight through a cancel, so a claimed run can be completed as aborted.
            let mut api = RunApi::new(
                Http::new(
                    &host.config.server,
                    &host.credential,
                    initial,
                    CancellationToken::new(),
                    30,
                ),
                &run,
            );
            match api.call("claim", None).await {
                Ok(claim) => {
                    if claim["run"]["id"] != run
                        || claim["run"]["agentId"] != agent
                        || !executor::valid_claim(&claim)
                    {
                        tracing::warn!("Claim does not match the offer or protocol");
                    } else {
                        let mut secrets = claim["env"].as_object().cloned().unwrap_or_default();
                        secrets.insert("machine_credential".into(), json!(host.credential));
                        secrets.insert("run_token".into(), claim["runToken"].clone());
                        api.http.masker = Masker::new(&Value::Object(secrets));
                        executor::execute(&host, &claim, api, cancel, receiver, steer_receiver)
                            .await;
                    }
                }
                Err(error) => tracing::warn!(status = error.status, "Could not claim run"),
            }
            let mut state = host.state.lock().unwrap();
            state.active.remove(&run);
            state.known.remove(&run);
            drop(state);
            host.idle.notify_waiters();
            host.pump(agent, slot);
        });
        true
    }
    fn cancel(&self, run: &str) {
        let mut state = self.state.lock().unwrap();
        for queue in state.queues.values_mut() {
            queue.retain(|id| id != run);
        }
        for slot in state.active.values() {
            if slot.run == run {
                slot.cancel.cancel();
            }
        }
        if !state.active.values().any(|slot| slot.run == run) {
            state.known.remove(run);
        }
    }
    /// Hands a message to the session of a run working here. False when the
    /// run is not working on this daemon, its session refused it, or it did
    /// not answer in time; the server then queues the message.
    async fn steer(&self, run: &str, operation_id: String, text: String) -> bool {
        let sender = self
            .state
            .lock()
            .unwrap()
            .active
            .values()
            .find(|slot| slot.run == run)
            .map(|slot| slot.steers.clone());
        let Some(sender) = sender else {
            return false;
        };
        let (answer, answered) = oneshot::channel();
        let request = crate::claude::Steer {
            operation_id,
            text,
            answer,
        };
        if sender.send(request).is_err() {
            return false;
        }
        matches!(
            tokio::time::timeout(STEER_ANSWER_TIMEOUT, answered).await,
            Ok(Ok(true))
        )
    }
    fn cancel_all(&self, stop: bool) {
        let mut state = self.state.lock().unwrap();
        state.stopped |= stop;
        state.queues.clear();
        let active = state
            .active
            .values()
            .map(|s| s.run.clone())
            .collect::<HashSet<_>>();
        state.known.retain(|r| active.contains(r));
        for slot in state.active.values() {
            slot.cancel.cancel();
        }
    }
    async fn abort_all(&self, stop: bool) {
        self.cancel_all(stop);
        loop {
            let notified = self.idle.notified();
            if self.state.lock().unwrap().active.is_empty() {
                break;
            }
            notified.await;
        }
        self.state.lock().unwrap().known.clear();
    }
}
#[async_trait]
impl Role for AgentHost {
    fn kind(&self) -> SocketRole {
        SocketRole::AgentHost
    }
    fn state_file(&self) -> Option<&std::path::Path> {
        Some(&self.state_file)
    }
    fn prerequisites(&self) -> Result<()> {
        if let Some(error) = &self.load_error {
            return Err(Error::new(5, error));
        }
        let version = crate::claude::prerequisites(
            &self.host.config,
            self.host.user.as_deref(),
            &self.instance,
        )?;
        self.host.autocompact.store(
            crate::claude::supports_autocompact(&version),
            Ordering::Relaxed,
        );
        self.host
            .steer
            .store(crate::claude::supports_steer(&version), Ordering::Relaxed);
        *self.claude_version.lock().unwrap() = version;
        Ok(())
    }
    fn machine_name(&self) -> &str {
        &self.host.config.machine_name
    }
    async fn problems(&self) -> Option<Value> {
        Some(
            crate::doctor::problems(&crate::doctor::Context {
                paths: &self.paths,
                name: &self.instance,
                config: Some(&self.host.config),
            })
            .await,
        )
    }
    fn hello(&self) -> Value {
        serde_json::to_value(wire::daemon_hello(
            crate::VERSION,
            &self.claude_version.lock().unwrap(),
        ))
        .expect("encode hello")
    }
    fn on_frame(&self, frame: Value, reply: Reply) -> Result<()> {
        match text(&frame["type"]) {
            "offer" => self.host.on_offer(&frame),
            "cancel" => self.host.cancel(text(&frame["runId"])),
            "steer" => {
                let host = self.host.clone();
                tokio::spawn(async move {
                    let taken = host
                        .steer(
                            text(&frame["runId"]),
                            text(&frame["operationId"]).to_owned(),
                            text(&frame["text"]).to_owned(),
                        )
                        .await;
                    let answer = json!({"type":"steer_result","id":frame["id"],"taken":taken});
                    if reply.send(answer).await.is_err() {
                        tracing::warn!("Steer answer not sent: its socket closed");
                    }
                });
            }
            "library_changed" => {
                let paths = frame["paths"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .filter_map(|p| p.as_str().map(str::to_owned))
                    .collect::<Vec<_>>();
                for slot in self.host.state.lock().unwrap().active.values() {
                    let _ = slot.changes.send(paths.clone());
                }
            }
            _ => {}
        }
        Ok(())
    }
    async fn shutdown(&self, reason: Shutdown) {
        if reason == Shutdown::Replaced {
            self.host.cancel_all(false);
        } else if reason != Shutdown::Disconnected {
            self.host
                .abort_all(matches!(reason, Shutdown::Stopped | Shutdown::Revoked))
                .await;
        }
    }
}
#[cfg(test)]
mod tests;
