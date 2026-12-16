//! Shared tab mode: the daemon side of the extension's native messaging link.
mod auth;
pub(super) mod frames;
use super::{Blob, invalid, now, origin, safe_id};
use crate::{
    computer::{Fault, OpResult, encode_reply},
    instance::{ComputerConfig, Paths, private_dir},
    relay::{Reply, Shutdown},
};
use frames::{Envelope, Reassembly};
use serde::Deserialize;
use serde_json::{Value, json};
use std::{
    collections::{HashMap, VecDeque},
    os::unix::fs::MetadataExt,
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
    time::Duration,
};
use tokio::{
    io::{AsyncRead, AsyncWrite},
    net::{UnixListener, UnixStream},
    sync::{mpsc, oneshot, watch},
    time::{Instant, sleep_until, timeout},
};
use tokio_util::sync::CancellationToken;

const HEARTBEAT: Duration = Duration::from_secs(15);
const HANDSHAKE: Duration = Duration::from_secs(10);
/// An unpaired extension waits while the person types the code, at most its 5 minute life.
const PAIRING: Duration = Duration::from_secs(300);

fn missing() -> Fault {
    Fault::new(
        "grant_missing",
        "No live shared tab grant for this conversation",
    )
}
fn offline() -> Fault {
    Fault::new(
        "extension_offline",
        "The Agentum extension is not connected",
    )
}
/// Offers carry the owner's origins, narrowed by the agent's list when it has one.
fn intersect(owner: &[String], agent: &[String]) -> Vec<String> {
    if agent.is_empty() {
        return owner.to_vec();
    }
    let agent: Vec<String> = agent.iter().filter_map(|a| origin(a).ok()).collect();
    owner
        .iter()
        .filter(|o| agent.contains(o))
        .cloned()
        .collect()
}
#[derive(Deserialize)]
struct Request {
    operation_id: String,
    conversation_id: String,
    profile_id: String,
    run_id: String,
    deadline_ms: i64,
    generation: u64,
    grant_epoch: u64,
    op: String,
    payload: Value,
}
impl Request {
    fn parse(v: &Value) -> OpResult<Self> {
        let r: Self = serde_json::from_value(v.clone()).map_err(|_| invalid())?;
        if !safe_id(&r.profile_id)
            || !(1..=96).contains(&r.operation_id.len())
            || !(1..=200).contains(&r.run_id.len())
            || !(1..=200).contains(&r.conversation_id.len())
            || (r.grant_epoch == 0 && r.op != "browser_end")
            || r.deadline_ms <= now()
            || !r.payload.is_object()
        {
            return Err(invalid());
        }
        Ok(r)
    }
}
struct Offer {
    generation: u64,
    request_id: String,
    code: String,
    origins: Vec<String>,
    reason: String,
    ready: bool,
    epoch: u64,
    conversation: String,
    profile: String,
    run: String,
    expires_ms: i64,
}
struct Grant {
    // Chrome reads file inputs lazily. Drop on document cleanup or grant end.
    uploads: HashMap<PathBuf, tempfile::TempDir>,
    run: String,
    generation: u64,
    epoch: u64,
    conversation: String,
    profile: String,
    link: u64,
}
impl Grant {
    fn matches(&self, r: &Request) -> bool {
        self.run == r.run_id && self.generation == r.generation && self.addressed_by(r)
    }
    // A rejected grant may no longer have a server-side run or generation.
    fn addressed_by(&self, r: &Request) -> bool {
        self.epoch == r.grant_epoch
            && self.conversation == r.conversation_id
            && self.profile == r.profile_id
    }
}
struct Link {
    id: u64,
    tx: mpsc::UnboundedSender<Value>,
    close: CancellationToken,
}
#[derive(Default)]
struct State {
    offers: HashMap<String, Offer>,
    grant: Option<Grant>,
    link: Option<Link>,
    links: u64,
    socket_inode: Option<u64>,
    pending: HashMap<String, (u64, oneshot::Sender<OpResult<Value>>)>,
    blobs: HashMap<String, (String, String, Blob)>,
}
impl State {
    fn send(&self, body: Value) {
        if let Some(link) = &self.link {
            let _ = link.tx.send(body);
        }
    }
    fn push_offers(&self) {
        let mut offers: Vec<_> = self.offers.values().collect();
        offers.sort_by(|a, b| a.request_id.cmp(&b.request_id));
        let offers: Vec<_> = offers
            .iter()
            .map(|o| json!({"requestId":o.request_id,"pairingCode":o.code,"origins":o.origins,"reason":o.reason,"ready":o.ready,"epoch":o.epoch,"conversationId":o.conversation,"expiresMs":o.expires_ms}))
            .collect();
        self.send(json!({"type":"offers","offers":offers}));
    }
}
pub struct Shared {
    root: PathBuf,
    owner: Vec<String>,
    store: auth::Store,
    pairing: Mutex<()>,
    state: Mutex<State>,
    events: mpsc::UnboundedSender<Value>,
    stopped: CancellationToken,
}
impl Shared {
    fn new(root: PathBuf, owner: Vec<String>) -> (Arc<Self>, mpsc::UnboundedReceiver<Value>) {
        let (events, rx) = mpsc::unbounded_channel();
        let shared = Arc::new(Self {
            store: auth::Store::new(&root),
            root,
            owner,
            pairing: Mutex::new(()),
            state: Mutex::default(),
            events,
            stopped: CancellationToken::new(),
        });
        (shared, rx)
    }
    fn state(&self) -> std::sync::MutexGuard<'_, State> {
        self.state.lock().unwrap_or_else(|e| e.into_inner())
    }
    fn emit(&self, event: Value) {
        let _ = self
            .events
            .send(json!({"type":"browser_event","event":event}));
    }
    /// Frames for a shared profile, a live epoch or the shared backend. Private mode never
    /// sends a nonzero epoch.
    pub fn owns(&self, frame: &Value) -> bool {
        let profile = frame["profile_id"].as_str().unwrap_or_default();
        let s = self.state();
        frame["op"] == "browser_grant"
            || frame["payload"]["backend"] == "shared_tab"
            || frame["grant_epoch"].as_u64().is_some_and(|e| e > 0)
            || s.grant.as_ref().is_some_and(|g| g.profile == profile)
            || s.offers.values().any(|o| o.profile == profile)
    }
    pub fn frame(self: &Arc<Self>, frame: Value, reply: Reply) {
        let me = self.clone();
        tokio::spawn(async move {
            let id = frame["id"].as_str().unwrap_or_default().to_owned();
            let result = if id.is_empty() {
                Err(invalid())
            } else {
                me.handle(frame).await
            };
            let _ = reply.send(encode_reply(&id, result)).await;
        });
    }
    async fn handle(&self, frame: Value) -> OpResult<Value> {
        let r = Request::parse(&frame)?;
        let p = &r.payload;
        match r.op.as_str() {
            "browser_grant" => self.offer(&r),
            "browser_open" => {
                let mut s = self.state();
                if p["release"] == true {
                    if s.grant.as_ref().is_some_and(|g| g.addressed_by(&r)) {
                        self.end(&mut s, "run_end", None);
                    }
                    return Ok(json!({"resumed":false}));
                }
                if p["backend"] != "shared_tab" {
                    return Err(invalid());
                }
                if s.grant.as_ref().is_some_and(|g| g.matches(&r)) {
                    Ok(json!({"resumed":true}))
                } else {
                    Err(missing())
                }
            }
            "browser_blob" => {
                let mut s = self.state();
                if !s.grant.as_ref().is_some_and(|g| g.matches(&r)) {
                    return Err(missing());
                }
                let blob_id = p["blob_id"]
                    .as_str()
                    .filter(|s| safe_id(s))
                    .ok_or_else(invalid)?;
                let (op, key, mut blob) = s
                    .blobs
                    .remove(&r.profile_id)
                    .unwrap_or_else(|| (r.operation_id.clone(), blob_id.into(), Blob::default()));
                if op != r.operation_id || key != blob_id {
                    return Err(invalid());
                }
                blob.push(p)?;
                s.blobs.insert(r.profile_id.clone(), (op, key, blob));
                Ok(json!({"accepted":true}))
            }
            "browser_command" => self.command(&r).await,
            "browser_end" => {
                let mut s = self.state();
                if s.grant.as_ref().is_some_and(|g| {
                    g.profile == r.profile_id || g.conversation == r.conversation_id
                }) {
                    self.end(&mut s, "ended", None);
                }
                s.offers.retain(|_, o| o.conversation != r.conversation_id);
                s.blobs.remove(&r.profile_id);
                s.push_offers();
                Ok(json!({"ended":true}))
            }
            _ => Err(invalid()),
        }
    }
    fn offer(&self, r: &Request) -> OpResult<Value> {
        let p = &r.payload;
        let request_id = p["request_id"]
            .as_str()
            .filter(|s| (1..=96).contains(&s.len()))
            .ok_or_else(invalid)?;
        let mut s = self.state();
        if p["withdraw"] == true {
            if s.offers
                .get(request_id)
                .is_some_and(|o| o.conversation == r.conversation_id)
            {
                s.offers.remove(request_id);
                s.push_offers();
            }
            return Ok(json!({"offered":true}));
        }
        let code = p["pairing_code"]
            .as_str()
            .filter(|c| {
                (4..=8).contains(&c.len())
                    && c.bytes()
                        .all(|b| b.is_ascii_uppercase() || b.is_ascii_digit())
            })
            .ok_or_else(invalid)?;
        let agent: Vec<String> =
            serde_json::from_value(p["allowed_origins"].clone()).map_err(|_| invalid())?;
        let reason = p["reason"]
            .as_str()
            .filter(|s| s.chars().count() <= 500)
            .ok_or_else(invalid)?;
        let (Some(ready), Some(expires_ms)) = (p["ready"].as_bool(), p["expires_ms"].as_i64())
        else {
            return Err(invalid());
        };
        if agent.len() > 50 || expires_ms <= now() {
            return Err(invalid());
        }
        let origins = intersect(&self.owner, &agent);
        if origins.is_empty() {
            return Err(Fault::new(
                "bad_request",
                "No allowed origin is on the owner's --browser-origin list",
            ));
        }
        s.offers.insert(
            request_id.into(),
            Offer {
                generation: r.generation,
                request_id: request_id.into(),
                code: code.into(),
                origins,
                reason: reason.into(),
                ready,
                epoch: r.grant_epoch,
                conversation: r.conversation_id.clone(),
                profile: r.profile_id.clone(),
                run: r.run_id.clone(),
                expires_ms,
            },
        );
        s.push_offers();
        Ok(json!({"offered":true}))
    }
    async fn command(&self, r: &Request) -> OpResult<Value> {
        let p = &r.payload;
        if !p["tool"]
            .as_str()
            .is_some_and(|s| s.starts_with("browser_"))
            || !p["input"].is_object()
            || (p.get("secret").is_some() && p["tool"] != "browser_fill_secret")
        {
            return Err(invalid());
        }
        let (rx, id) = {
            let mut s = self.state();
            let link = s.link.as_ref().map(|l| l.id).ok_or_else(offline)?;
            let grant = s
                .grant
                .as_ref()
                .filter(|g| g.matches(r))
                .ok_or_else(missing)?;
            let epoch = grant.epoch;
            let mut command = json!({"operationId":r.operation_id,"deadlineMs":r.deadline_ms,"tool":p["tool"],"input":p["input"],
                "scope":{"backend":"shared_tab","conversationId":r.conversation_id,"generation":r.generation,"grantEpoch":r.grant_epoch,"runId":r.run_id}});
            if let Some(policy) = p.get("navigation_policy") {
                command["navigationPolicy"] = policy.clone();
            }
            if let Some(secret) = p.get("secret") {
                command["secret"] = secret.clone();
            }
            if let Some(upload) = p.get("upload") {
                let (op, key, blob) = s.blobs.remove(&r.profile_id).ok_or_else(invalid)?;
                if p["tool"] != "browser_upload"
                    || op != r.operation_id
                    || upload["blob_id"] != key
                    || blob
                        .sha
                        .as_deref()
                        .is_none_or(|sha| upload["sha256"] != sha)
                {
                    return Err(invalid());
                }
                let dir = tempfile::tempdir_in(&self.root)?;
                let path = dir.path().join("upload");
                std::fs::write(&path, &blob.data)?;
                use base64::{Engine, engine::general_purpose::STANDARD};
                command["upload"] = json!({"fileName":upload["fileName"],"mimeType":upload["mimeType"],"sha256":upload["sha256"],"path":path,"bytes_b64":STANDARD.encode(&blob.data)});
                s.grant
                    .as_mut()
                    .ok_or_else(missing)?
                    .uploads
                    .insert(path, dir);
            }
            let id = uuid::Uuid::new_v4().to_string();
            let (tx, rx) = oneshot::channel();
            s.pending.insert(id.clone(), (link, tx));
            s.send(json!({"type":"command","id":id,"epoch":epoch,"command":command}));
            (rx, id)
        };
        let budget = Duration::from_millis((r.deadline_ms - now()).clamp(0, 120000) as u64);
        match timeout(budget, rx).await {
            Ok(Ok(result)) => result,
            Ok(Err(_)) => Err(offline()),
            Err(_) => {
                self.state().pending.remove(&id);
                Err(Fault::new("timeout", "Browser deadline exceeded"))
            }
        }
    }
    /// Ends the live grant. `server` carries the reason the server hears of; an end the
    /// server asked for is not echoed back.
    fn end(&self, s: &mut State, reason: &str, server: Option<&str>) {
        let Some(g) = s.grant.take() else { return };
        s.blobs.remove(&g.profile);
        for (_, (_, tx)) in s.pending.drain() {
            let _ = tx.send(Err(missing()));
        }
        s.send(json!({"type":"end_grant","epoch":g.epoch,"reason":reason}));
        s.send(json!({"type":"grant_state","epoch":g.epoch,"state":"ended","reason":reason}));
        if let Some(reason) = server {
            self.emit(json!({"kind":"grant_ended","conversation_id":g.conversation,"profile_id":g.profile,"grant_epoch":g.epoch,"reason":reason}));
        }
    }
    fn tick(&self, now_ms: i64) {
        let mut s = self.state();
        let before = s.offers.len();
        s.offers.retain(|_, o| o.expires_ms > now_ms);
        if s.offers.len() != before {
            s.push_offers();
        }
    }
    fn on_body(&self, link: u64, body: Value) {
        let mut s = self.state();
        if s.link.as_ref().is_none_or(|l| l.id != link) {
            return;
        }
        match body["type"].as_str() {
            Some("remove_upload") => {
                // Only drop a directory we staged for this grant. Never unlink a supplied path.
                if let Some(g) = s.grant.as_mut()
                    && g.link == link
                    && Some(g.epoch) == body["epoch"].as_u64()
                    && let Some(path) = body["path"].as_str()
                {
                    g.uploads.remove(Path::new(path));
                }
            }
            Some("result") => {
                let id = body["id"].as_str().unwrap_or_default();
                if s.pending.get(id).is_some_and(|(l, _)| *l == link)
                    && let Some((_, tx)) = s.pending.remove(id)
                {
                    let mut body = body;
                    let _ = tx.send(Ok(body["result"].take()));
                }
            }
            Some("granted") => {
                let request_id = body["requestId"].as_str().unwrap_or_default();
                let epoch = body["epoch"].as_u64().unwrap_or(0);
                let tab = body["origin"].as_str().and_then(|o| origin(o).ok());
                let fits = s.offers.get(request_id).is_some_and(|o| {
                    o.epoch == epoch
                        && o.ready
                        && o.expires_ms > now()
                        && tab.as_ref().is_some_and(|t| o.origins.contains(t))
                });
                let Some(o) = fits.then(|| s.offers.remove(request_id)).flatten() else {
                    s.send(json!({"type":"end_grant","epoch":epoch,"reason":"refused"}));
                    return;
                };
                self.end(&mut s, "tab_replaced", Some("tab_replaced"));
                s.grant = Some(Grant {
                    uploads: HashMap::new(),
                    run: o.run.clone(),
                    generation: o.generation,
                    epoch,
                    conversation: o.conversation.clone(),
                    profile: o.profile.clone(),
                    link,
                });
                tracing::info!(run = o.run, epoch, "Shared tab granted");
                s.push_offers();
                s.send(json!({"type":"grant_state","epoch":epoch,"state":"active"}));
                self.emit(json!({"kind":"granted","request_id":o.request_id,"conversation_id":o.conversation,"profile_id":o.profile,"grant_epoch":epoch,"origin":tab}));
            }
            Some("grant_ended") => {
                let epoch = body["epoch"].as_u64();
                if s.grant
                    .as_ref()
                    .is_some_and(|g| Some(g.epoch) == epoch && g.link == link)
                {
                    let reason = body["reason"]
                        .as_str()
                        .filter(|r| {
                            ["stop", "detach", "tab_replaced", "navigation", "closed"].contains(r)
                        })
                        .unwrap_or("closed");
                    self.end(&mut s, reason, Some(reason));
                }
            }
            _ => {}
        }
    }
    fn drop_link(&self, link: u64, reason: &str) {
        let mut s = self.state();
        s.pending.retain(|_, (l, _)| *l != link);
        if s.grant.as_ref().is_some_and(|g| g.link == link) {
            self.end(&mut s, reason, Some(reason));
        }
        if s.link.as_ref().is_some_and(|l| l.id == link) {
            s.link = None;
        }
    }
    /// One extension connection: handshake, then enveloped bodies until either side stops.
    async fn serve<S: AsyncRead + AsyncWrite + Send + 'static>(self: Arc<Self>, stream: S) {
        let (mut rd, mut wr) = tokio::io::split(stream);
        let refuse = |reason: &'static str| json!({"type":"refused","reason":reason});
        let Ok(Ok(Some(hello))) = timeout(HANDSHAKE, frames::read_json(&mut rd)).await else {
            return;
        };
        let (mut handshake, challenge) = match auth::Handshake::hello(&hello, &self.store) {
            Ok(v) => v,
            Err(reason) => {
                let _ = frames::write_json(&mut wr, &refuse(reason)).await;
                return;
            }
        };
        if frames::write_json(&mut wr, &challenge).await.is_err() {
            return;
        }
        let wait = if challenge["paired"] == true {
            HANDSHAKE
        } else {
            PAIRING
        };
        let Ok(Ok(Some(answer))) = timeout(wait, frames::read_json(&mut rd)).await else {
            return;
        };
        let checked = {
            let _guard = self.pairing.lock().unwrap_or_else(|e| e.into_inner());
            handshake.answer(&answer, &self.store, now())
        };
        if let Err(reason) = checked {
            tracing::warn!(reason, "Shared tab extension refused");
            let _ = frames::write_json(&mut wr, &refuse(reason)).await;
            return;
        }
        let session = auth::random_hex();
        if frames::write_json(&mut wr, &json!({"type":"ready","session":session}))
            .await
            .is_err()
        {
            return;
        }
        let (tx, mut rx) = mpsc::unbounded_channel::<Value>();
        let close = CancellationToken::new();
        let link = {
            let mut s = self.state();
            s.links += 1;
            let id = s.links;
            self.end(&mut s, "closed", Some("closed"));
            if let Some(old) = s.link.replace(Link {
                id,
                tx,
                close: close.clone(),
            }) {
                old.close.cancel();
            }
            s.push_offers();
            id
        };
        let mut out = Envelope::new(session.clone());
        let writer_close = close.clone();
        let writer = tokio::spawn(async move {
            loop {
                let body = tokio::select! {
                    _ = writer_close.cancelled() => break,
                    body = rx.recv() => match body { Some(b) => b, None => break },
                };
                for part in frames::split(&body) {
                    if frames::write_json(&mut wr, &out.wrap(part)).await.is_err() {
                        writer_close.cancel();
                        return;
                    }
                }
            }
        });
        let mut inn = Envelope::new(session);
        let mut chunks = Reassembly::default();
        let mut beat = Instant::now() + HEARTBEAT;
        let reason = loop {
            let frame = tokio::select! {
                _ = close.cancelled() => break "closed",
                _ = self.stopped.cancelled() => break "closed",
                _ = sleep_until(beat) => break "heartbeat",
                frame = frames::read_json(&mut rd) => frame,
            };
            let Ok(Some(frame)) = frame else {
                break "closed";
            };
            // A wrong session, a replayed or skipped seq, or a broken chunk run ends the session.
            let Ok(body) = inn.open(frame).and_then(|b| chunks.push(b)) else {
                break "closed";
            };
            let Some(body) = body else { continue };
            if body["type"] == "heartbeat" {
                beat = Instant::now() + HEARTBEAT;
            } else {
                self.on_body(link, body);
            }
        };
        tracing::info!(reason, "Shared tab extension disconnected");
        self.drop_link(link, reason);
        close.cancel();
        let _ = writer.await;
    }
    fn listen(self: &Arc<Self>, path: &Path) -> std::io::Result<()> {
        use std::os::unix::fs::PermissionsExt;
        match std::fs::remove_file(path) {
            Err(e) if e.kind() != std::io::ErrorKind::NotFound => return Err(e),
            _ => {}
        }
        let listener = UnixListener::bind(path)?;
        self.state().socket_inode = Some(std::fs::metadata(path)?.ino());
        std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o600))?;
        let me = self.clone();
        let euid = nix::unistd::geteuid().as_raw();
        tokio::spawn(async move {
            loop {
                tokio::select! {
                    _ = me.stopped.cancelled() => break,
                    accepted = listener.accept() => match accepted {
                        Ok((stream, _)) => { tokio::spawn(me.clone().accept(stream, euid)); }
                        Err(_) => tokio::time::sleep(Duration::from_millis(100)).await,
                    },
                }
            }
        });
        Ok(())
    }
    async fn accept(self: Arc<Self>, mut stream: UnixStream, euid: u32) {
        let peer = stream.peer_cred().map(|c| c.uid()).ok();
        if !peer.is_some_and(|uid| auth::same_uid(uid, euid)) {
            tracing::warn!(?peer, "Shared tab socket refused another user");
            let _ =
                frames::write_json(&mut stream, &json!({"type":"refused","reason":"uid"})).await;
            return;
        }
        self.serve(stream).await
    }
    pub fn shutdown(&self, reason: Shutdown) {
        if reason == Shutdown::Disconnected {
            self.end(&mut self.state(), "disconnected", None);
            return;
        }
        let mut s = self.state();
        self.end(&mut s, "stopped", None);
        if let Some(link) = s.link.take() {
            link.close.cancel();
        }
        self.stopped.cancel();
        // A replacement daemon may already have bound the same path.
        let path = self.root.join("shared.sock");
        if std::fs::metadata(&path).is_ok_and(|m| Some(m.ino()) == s.socket_inode) {
            let _ = std::fs::remove_file(path);
        }
    }
}
pub fn owner(config: &ComputerConfig) -> Option<Vec<String>> {
    let list = &config.browser_origin;
    (!list.is_empty() && list.iter().all(|o| origin(o).as_ref() == Ok(o))).then(|| list.clone())
}
/// Opens the socket, installs the Chrome manifest and returns the host with its event stream.
pub fn start(
    paths: &Paths,
    name: &str,
    config: &ComputerConfig,
) -> OpResult<(Arc<Shared>, mpsc::UnboundedReceiver<Value>)> {
    let owner = owner(config).ok_or_else(|| {
        Fault::new(
            "browser_unavailable",
            "Shared tab needs at least one --browser-origin",
        )
    })?;
    let root = paths.state(name).join("browser");
    private_dir(&root).map_err(|e| Fault::new("op_failed", e.message))?;
    let (shared, events) = Shared::new(root.clone(), owner);
    shared.listen(&root.join("shared.sock"))?;
    let me = shared.clone();
    tokio::spawn(async move {
        let mut every = tokio::time::interval(Duration::from_secs(1));
        loop {
            tokio::select! {
                _ = me.stopped.cancelled() => break,
                _ = every.tick() => me.tick(now()),
            }
        }
    });
    let exe = std::env::current_exe()?;
    if let Err(error) = super::native::install(paths, name, &exe, None) {
        tracing::warn!(%error, "Cannot install the Chrome native host manifest");
    }
    Ok((shared, events))
}
/// Sends browser events on the current computer socket, keeping a few while it is down.
pub async fn forward(
    mut events: mpsc::UnboundedReceiver<Value>,
    mut relay: watch::Receiver<Option<Reply>>,
) {
    let mut backlog = VecDeque::new();
    loop {
        tokio::select! {
            event = events.recv() => match event {
                Some(e) => { backlog.push_back(e); if backlog.len() > 32 { backlog.pop_front(); } }
                None => break,
            },
            changed = relay.changed() => if changed.is_err() { break },
        }
        let reply = relay.borrow().clone();
        while let (Some(reply), Some(event)) = (&reply, backlog.front()) {
            if reply.send(event.clone()).await.is_err() {
                break;
            }
            backlog.pop_front();
        }
    }
}
/// `agentum browser-pair`: a fresh one-time code, and the manifest Chrome needs.
pub fn pair(paths: &Paths, name: &str) -> crate::Result<String> {
    let root = paths.state(name).join("browser");
    private_dir(&root)?;
    let exe = std::env::current_exe().map_err(|e| crate::Error::new(5, e.to_string()))?;
    if let Err(error) = super::native::install(paths, name, &exe, None) {
        eprintln!("Could not install the Chrome native host manifest: {error}");
    }
    auth::Store::new(&root).issue(now())
}

#[cfg(test)]
mod tests {
    use super::*;
    use auth::tests::{PROFILE, pair_msg};
    use frames::{read_json, write_json};
    const A: &str = "https://a.example";
    const B: &str = "https://b.example";
    fn host() -> (
        tempfile::TempDir,
        Arc<Shared>,
        mpsc::UnboundedReceiver<Value>,
    ) {
        // A Unix socket path has a 108-byte limit, and a test runner may set a long TMPDIR.
        let tmp = tempfile::tempdir_in("/tmp").unwrap();
        let (s, rx) = Shared::new(tmp.path().into(), vec![A.into(), B.into()]);
        (tmp, s, rx)
    }
    struct Ext {
        io: tokio::io::DuplexStream,
        out: Envelope,
        inn: Envelope,
    }
    impl Ext {
        async fn connect(shared: &Arc<Shared>) -> Self {
            let (mut io, server) = tokio::io::duplex(1 << 24);
            tokio::spawn(shared.clone().serve(server));
            write_json(
                &mut io,
                &json!({"type":"hello","version":1,"profile":PROFILE}),
            )
            .await
            .unwrap();
            let challenge = read_json(&mut io).await.unwrap().unwrap();
            let code = shared.store.issue(now()).unwrap();
            write_json(&mut io, &pair_msg(&challenge, &code, &[9; 32]))
                .await
                .unwrap();
            let ready = read_json(&mut io).await.unwrap().unwrap();
            assert_eq!(ready["type"], "ready", "{ready}");
            let session = ready["session"].as_str().unwrap().to_owned();
            Self {
                io,
                out: Envelope::new(session.clone()),
                inn: Envelope::new(session),
            }
        }
        async fn send(&mut self, body: Value) {
            for part in frames::split(&body) {
                let v = self.out.wrap(part);
                write_json(&mut self.io, &v).await.unwrap();
            }
        }
        async fn until(&mut self, kind: &str) -> Value {
            loop {
                let v = read_json(&mut self.io).await.unwrap().unwrap();
                let body = self.inn.open(v).unwrap();
                if body["type"] == kind {
                    return body;
                }
            }
        }
        async fn grant(&mut self, shared: &Shared, epoch: u64) {
            shared
                .handle(op("browser_grant", epoch, grant()))
                .await
                .unwrap();
            self.until("offers").await;
            self.send(json!({"type":"granted","requestId":"req1","epoch":epoch,"origin":"https://a.example/"}))
                .await;
            self.until("grant_state").await;
        }
    }
    fn op(op: &str, epoch: u64, payload: Value) -> Value {
        json!({"id":"r","operation_id":"op1","conversation_id":"c1","profile_id":"p1","run_id":"run1","generation":1,"grant_epoch":epoch,"deadline_ms":now()+30000,"op":op,"payload":payload})
    }
    fn grant() -> Value {
        json!({"request_id":"req1","pairing_code":"AB12","allowed_origins":[],"reason":"why","ready":true,"expires_ms":now()+60000})
    }
    fn command() -> Value {
        json!({"tool":"browser_snapshot","input":{},"intent_id":null})
    }
    #[tokio::test]
    async fn grant_command_and_end() {
        let (_tmp, shared, mut events) = host();
        assert_eq!(
            shared
                .handle(op("browser_command", 3, command()))
                .await
                .unwrap_err()
                .code,
            "extension_offline"
        );
        let mut ext = Ext::connect(&shared).await;
        shared
            .handle(op("browser_grant", 3, grant()))
            .await
            .unwrap();
        let offers = ext.until("offers").await;
        let offers = if offers["offers"].as_array().unwrap().is_empty() {
            ext.until("offers").await
        } else {
            offers
        };
        assert_eq!(offers["offers"][0]["origins"], json!([A, B]));
        assert_eq!(offers["offers"][0]["epoch"], 3);
        assert_eq!(offers["offers"][0]["pairingCode"], "AB12");
        ext.send(
            json!({"type":"granted","requestId":"req1","epoch":3,"origin":"https://a.example/"}),
        )
        .await;
        assert_eq!(ext.until("grant_state").await["state"], "active");
        let event = events.recv().await.unwrap();
        assert_eq!(event["type"], "browser_event");
        assert_eq!(
            event["event"],
            json!({"kind":"granted","request_id":"req1","conversation_id":"c1","profile_id":"p1","grant_epoch":3,"origin":A})
        );
        let open = json!({"backend":"shared_tab"});
        assert_eq!(
            shared
                .handle(op("browser_open", 3, open.clone()))
                .await
                .unwrap(),
            json!({"resumed":true})
        );
        assert_eq!(
            shared
                .handle(op("browser_open", 4, open))
                .await
                .unwrap_err()
                .code,
            "grant_missing"
        );
        assert_eq!(
            shared
                .handle(op("browser_command", 4, command()))
                .await
                .unwrap_err()
                .code,
            "grant_missing"
        );
        for field in ["run_id", "generation"] {
            let mut other = op("browser_command", 3, command());
            other[field] = if field == "run_id" {
                json!("run2")
            } else {
                json!(2)
            };
            assert_eq!(
                shared.handle(other).await.unwrap_err().code,
                "grant_missing"
            );
        }
        let mut other = op("browser_command", 3, command());
        other["conversation_id"] = json!("c2");
        assert_eq!(
            shared.handle(other).await.unwrap_err().code,
            "grant_missing"
        );
        // A command goes to the extension and its result, chunked, comes back.
        let me = shared.clone();
        let call =
            tokio::spawn(async move { me.handle(op("browser_command", 3, command())).await });
        let sent = ext.until("command").await;
        assert_eq!(sent["epoch"], 3);
        assert_eq!(sent["command"]["scope"]["backend"], "shared_tab");
        assert_eq!(sent["command"]["scope"]["grantEpoch"], 3);
        assert_eq!(sent["command"]["tool"], "browser_snapshot");
        let big = "x".repeat(900_000);
        ext.send(json!({"type":"result","id":sent["id"],"result":{"new_origins":[],"outcome":{"ok":true,"text":big}}}))
            .await;
        let result = call.await.unwrap().unwrap();
        assert_eq!(result["outcome"]["text"].as_str().unwrap().len(), 900_000);
        ext.send(json!({"type":"grant_ended","epoch":3,"reason":"stop"}))
            .await;
        let event = events.recv().await.unwrap();
        assert_eq!(event["event"]["kind"], "grant_ended");
        assert_eq!(event["event"]["reason"], "stop");
        assert_eq!(
            shared
                .handle(op("browser_end", 0, json!({"reason":"ended"})))
                .await
                .unwrap(),
            json!({"ended":true})
        );
    }
    #[tokio::test]
    async fn offers_follow_the_owner_list() {
        let (_tmp, shared, _events) = host();
        assert_eq!(intersect(&[A.into(), B.into()], &[]), [A, B]);
        assert_eq!(
            intersect(
                &[A.into(), B.into()],
                &["https://B.example/".into(), "https://c.example".into()]
            ),
            [B]
        );
        let mut p = grant();
        p["allowed_origins"] = json!(["https://c.example"]);
        assert_eq!(
            shared
                .handle(op("browser_grant", 3, p))
                .await
                .unwrap_err()
                .code,
            "bad_request"
        );
        let mut p = grant();
        p["allowed_origins"] = json!([B]);
        p["ready"] = json!(false);
        shared.handle(op("browser_grant", 3, p)).await.unwrap();
        assert_eq!(shared.state().offers["req1"].origins, [B]);
        assert!(
            shared
                .owns(&json!({"op":"browser_end","profile_id":"p1","grant_epoch":0,"payload":{}}))
        );
        assert!(
            !shared
                .owns(&json!({"op":"browser_end","profile_id":"p2","grant_epoch":0,"payload":{}}))
        );
        assert!(shared.owns(&json!({"op":"browser_open","profile_id":"p2","grant_epoch":0,"payload":{"backend":"shared_tab"}})));
        assert!(!shared.owns(&json!({"op":"browser_open","profile_id":"p2","grant_epoch":0,"payload":{"backend":"machine"}})));
        let mut ext = Ext::connect(&shared).await;
        // Not ready yet, and not an offered origin: refused.
        ext.send(json!({"type":"granted","requestId":"req1","epoch":3,"origin":B}))
            .await;
        assert_eq!(ext.until("end_grant").await["reason"], "refused");
        let mut p = grant();
        p["allowed_origins"] = json!([B]);
        shared.handle(op("browser_grant", 3, p)).await.unwrap();
        ext.send(json!({"type":"granted","requestId":"req1","epoch":3,"origin":A}))
            .await;
        assert_eq!(ext.until("end_grant").await["reason"], "refused");
        ext.send(json!({"type":"granted","requestId":"req1","epoch":4,"origin":B}))
            .await;
        assert_eq!(ext.until("end_grant").await["reason"], "refused");
        assert!(shared.state().grant.is_none());
        let mut p = grant();
        p["withdraw"] = json!(true);
        shared.handle(op("browser_grant", 3, p)).await.unwrap();
        assert!(shared.state().offers.is_empty());
        shared
            .handle(op("browser_grant", 3, grant()))
            .await
            .unwrap();
        shared.tick(now() + 61000);
        assert!(shared.state().offers.is_empty());
    }
    #[tokio::test(start_paused = true)]
    async fn lost_heartbeat_ends_the_grant() {
        let (_tmp, shared, mut events) = host();
        let mut ext = Ext::connect(&shared).await;
        ext.grant(&shared, 5).await;
        assert_eq!(events.recv().await.unwrap()["event"]["kind"], "granted");
        let start = Instant::now();
        tokio::time::sleep(Duration::from_secs(10)).await;
        ext.send(json!({"type":"heartbeat"})).await;
        tokio::time::sleep(Duration::from_secs(10)).await;
        assert!(shared.state().grant.is_some());
        let event = events.recv().await.unwrap();
        assert_eq!(
            event["event"],
            json!({"kind":"grant_ended","conversation_id":"c1","profile_id":"p1","grant_epoch":5,"reason":"heartbeat"})
        );
        assert!(start.elapsed() >= Duration::from_secs(25));
        assert!(shared.state().link.is_none());
        assert_eq!(
            shared
                .handle(op("browser_command", 5, command()))
                .await
                .unwrap_err()
                .code,
            "extension_offline"
        );
    }
    #[tokio::test]
    async fn replayed_seq_drops_the_session() {
        let (_tmp, shared, mut events) = host();
        let mut ext = Ext::connect(&shared).await;
        ext.grant(&shared, 2).await;
        events.recv().await.unwrap();
        let replay = json!({"session":ext.out.session,"seq":1,"body":{"type":"heartbeat"}});
        write_json(&mut ext.io, &replay).await.unwrap();
        assert_eq!(events.recv().await.unwrap()["event"]["reason"], "closed");
        let mut ext = Ext::connect(&shared).await;
        ext.grant(&shared, 3).await;
        events.recv().await.unwrap();
        let wrong = json!({"session":"0".repeat(64),"seq":ext.out.wrap(json!(0))["seq"],"body":{"type":"heartbeat"}});
        write_json(&mut ext.io, &wrong).await.unwrap();
        assert_eq!(events.recv().await.unwrap()["event"]["reason"], "closed");
        assert_eq!(
            shared
                .handle(op("browser_command", 3, command()))
                .await
                .unwrap_err()
                .code,
            "extension_offline"
        );
    }
    #[tokio::test]
    async fn offline_extension_and_ended_grant_fail_commands() {
        let (_tmp, shared, mut events) = host();
        let mut ext = Ext::connect(&shared).await;
        ext.grant(&shared, 2).await;
        events.recv().await.unwrap();
        // Ending the grant fails the command waiting on the extension.
        let me = shared.clone();
        let call =
            tokio::spawn(async move { me.handle(op("browser_command", 2, command())).await });
        ext.until("command").await;
        shared
            .handle(op("browser_end", 0, json!({"reason":"ended"})))
            .await
            .unwrap();
        assert_eq!(call.await.unwrap().unwrap_err().code, "grant_missing");
        // A command waiting when the extension goes away fails as offline.
        ext.grant(&shared, 3).await;
        events.recv().await.unwrap();
        let me = shared.clone();
        let call =
            tokio::spawn(async move { me.handle(op("browser_command", 3, command())).await });
        ext.until("command").await;
        drop(ext);
        assert_eq!(call.await.unwrap().unwrap_err().code, "extension_offline");
        assert_eq!(events.recv().await.unwrap()["event"]["reason"], "closed");
        assert_eq!(
            shared
                .handle(op("browser_command", 3, command()))
                .await
                .unwrap_err()
                .code,
            "extension_offline"
        );
    }
    #[tokio::test]
    async fn replacement_releases_only_its_own_socket() {
        let (tmp, shared, _events) = host();
        let path = tmp.path().join("shared.sock");
        shared.listen(&path).unwrap();
        let (new, _) = Shared::new(tmp.path().into(), vec![A.into()]);
        new.listen(&path).unwrap();
        shared.shutdown(Shutdown::Replaced);
        assert!(shared.stopped.is_cancelled());
        assert!(UnixStream::connect(&path).await.is_ok());
        new.shutdown(Shutdown::Replaced);
        assert!(!path.exists());
    }
    #[tokio::test]
    async fn socket_same_uid_gets_a_challenge() {
        use std::os::unix::fs::PermissionsExt;
        let (tmp, shared, _events) = host();
        let path = tmp.path().join("shared.sock");
        std::fs::write(&path, b"stale").unwrap();
        shared.listen(&path).unwrap();
        assert_eq!(
            std::fs::metadata(&path).unwrap().permissions().mode() & 0o777,
            0o600
        );
        let mut stream = UnixStream::connect(&path).await.unwrap();
        write_json(
            &mut stream,
            &json!({"type":"hello","version":1,"profile":PROFILE}),
        )
        .await
        .unwrap();
        let challenge = read_json(&mut stream).await.unwrap().unwrap();
        assert_eq!(challenge["type"], "challenge");
        assert!(auth::is_hex(challenge["nonce"].as_str().unwrap(), 64));
        write_json(&mut stream, &json!({"type":"auth","mac":"00"}))
            .await
            .unwrap();
        assert_eq!(
            read_json(&mut stream).await.unwrap().unwrap(),
            json!({"type":"refused","reason":"auth"})
        );
        shared.shutdown(Shutdown::Stopped);
        assert!(!path.exists());
    }
}
