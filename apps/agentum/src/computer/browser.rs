//! The daemon owns private profiles, even when a different uid runs computer commands.
pub mod native;
mod process;
mod setup;
pub mod shared;
use super::{Fault, OpResult, Reply, Shutdown, encode_reply};
use crate::instance::{ComputerConfig, Paths, atomic_write, private_dir};
use base64::{Engine, engine::general_purpose::STANDARD};
use process::Live;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
pub use setup::setup;
use sha2::{Digest, Sha256};
use std::{
    collections::HashMap,
    fs,
    path::{Path, PathBuf},
    time::Duration,
};
use tokio::{
    sync::{mpsc, oneshot},
    time::timeout,
};

fn now() -> i64 {
    chrono::Utc::now().timestamp_millis()
}
fn failed() -> Fault {
    Fault::new("op_failed", "Private browser unavailable")
}
fn invalid() -> Fault {
    Fault::new("bad_request", "Invalid or stale browser request")
}
pub fn origin(s: &str) -> Result<String, String> {
    url::Url::parse(s)
        .ok()
        .filter(|u| {
            matches!(u.scheme(), "http" | "https")
                && u.username().is_empty()
                && u.password().is_none()
                && u.path() == "/"
                && u.query().is_none()
                && u.fragment().is_none()
        })
        .map(|u| u.origin().ascii_serialization())
        .ok_or_else(|| "Expected an HTTP(S) origin".into())
}
fn safe_id(s: &str) -> bool {
    (1..=96).contains(&s.len())
        && s.bytes()
            .all(|c| c.is_ascii_alphanumeric() || b"_-".contains(&c))
}
/// Which of private and shared-tab mode `--allow-browser` turns on.
pub fn modes(config: &ComputerConfig) -> (bool, bool) {
    let list = config.allow_browser.as_deref().unwrap_or_default();
    let on = |mode| list.split(',').any(|m| m == mode);
    (on("private"), on("shared-tab"))
}
/// `private`, `shared-tab` or both, comma separated, stored in that order.
pub fn parse_modes(s: &str) -> Result<String, String> {
    let list: Vec<&str> = s.split(',').map(str::trim).collect();
    if list.is_empty() || list.iter().any(|m| !["private", "shared-tab"].contains(m)) {
        return Err("use private, shared-tab or private,shared-tab".into());
    }
    Ok(["private", "shared-tab"]
        .into_iter()
        .filter(|m| list.contains(m))
        .collect::<Vec<_>>()
        .join(","))
}
/// Private mode needs the owner's origin list. Without one it stays off.
fn configured(config: &ComputerConfig) -> bool {
    modes(config).0 && shared::owner(config).is_some()
}
fn separate(daemon: u32, agent: Option<u32>) -> bool {
    agent.is_some_and(|uid| uid != daemon)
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
            || r.grant_epoch != 0
            || r.deadline_ms <= now()
            || !r.payload.is_object()
        {
            return Err(invalid());
        }
        Ok(r)
    }
}
#[derive(Default)]
struct Blob {
    seq: u64,
    data: Vec<u8>,
    sha: Option<String>,
}
impl Blob {
    fn push(&mut self, p: &Value) -> OpResult<()> {
        let data = STANDARD
            .decode(p["data_b64"].as_str().ok_or_else(invalid)?)
            .map_err(|_| invalid())?;
        if self.sha.is_some()
            || p["seq"].as_u64() != Some(self.seq)
            || self.data.len() + data.len() > 10 << 20
            || !p["final"].is_boolean()
            || p.get("sha256").is_none()
        {
            return Err(invalid());
        }
        self.data.extend(data);
        if p["final"] == true {
            let digest = hex::encode(Sha256::digest(&self.data));
            if p["sha256"] != digest {
                return Err(invalid());
            }
            self.sha = Some(digest);
        } else if !p["sha256"].is_null() {
            return Err(invalid());
        }
        self.seq += 1;
        Ok(())
    }
}
#[derive(Serialize, Deserialize, Clone)]
struct Profile {
    conversation: String,
    generation: u64,
    last: i64,
    ended: bool,
}
impl Profile {
    fn matches(&self, r: &Request) -> bool {
        self.conversation == r.conversation_id
            && (self.generation == r.generation
                || (r.op == "browser_open" && self.generation < r.generation))
            && !self.ended
    }
}
#[derive(Default)]
struct Claim {
    run: String,
    blob: Option<(String, String, Blob)>,
}
struct Manager {
    root: PathBuf,
    chrome: PathBuf,
    side: PathBuf,
    config: ComputerConfig,
    profiles: HashMap<String, Profile>,
    live: HashMap<String, Live>,
    claims: HashMap<String, Claim>,
}
impl Manager {
    fn persist(&self) -> OpResult<()> {
        atomic_write(
            &self.root.join(".profiles"),
            &serde_json::to_vec(&self.profiles).map_err(|_| failed())?,
        )
        .map_err(|_| failed())
    }
    /// Closes every live browser without ending its profile, so the next open
    /// relaunches from the folder.
    async fn close_live(&mut self) {
        self.claims.retain(|id, _| !self.live.contains_key(id));
        futures_util::future::join_all(self.live.drain().map(|(_, live)| live.close())).await;
    }
    async fn close(&mut self, id: &str) {
        self.claims.remove(id);
        if let Some(live) = self.live.remove(id) {
            live.close().await
        }
    }
    /// Fences the profile, closes it and deletes its folder. Once `ended` is
    /// on disk the profile is refused for good, so a folder that will not go
    /// is left to the next sweep instead of failing the end.
    async fn end(&mut self, id: &str) -> OpResult<()> {
        self.profiles.get_mut(id).ok_or_else(invalid)?.ended = true;
        self.persist()?;
        self.close(id).await;
        match fs::remove_dir_all(self.root.join(id)) {
            Err(e) if e.kind() != std::io::ErrorKind::NotFound => {
                tracing::warn!(profile = id, "Private browser folder not deleted yet")
            }
            _ => {}
        }
        Ok(())
    }
    async fn sweep(&mut self, at: i64, revoked: bool) -> OpResult<()> {
        let ids: Vec<_> = self
            .profiles
            .iter()
            .filter(|(id, p)| {
                if p.ended {
                    self.root.join(id).exists()
                } else {
                    revoked || at - p.last >= 86_400_000
                }
            })
            .map(|(id, _)| id.clone())
            .collect();
        for id in ids {
            self.end(&id).await?
        }
        Ok(())
    }
    async fn open(&mut self, r: &Request) -> OpResult<Value> {
        let p = &r.payload;
        let policy: Vec<String> =
            serde_json::from_value(p["allowed_origins"].clone()).map_err(|_| invalid())?;
        if p["backend"] != "machine"
            || policy.len() > 50
            || policy.iter().any(|s| s.is_empty() || s.len() > 2048)
        {
            return Err(invalid());
        }
        let id = &r.profile_id;
        let others: Vec<_> = self
            .profiles
            .iter()
            .filter(|(k, v)| *k != id && v.conversation == r.conversation_id && !v.ended)
            .map(|(k, _)| k.clone())
            .collect();
        for old in others {
            self.end(&old).await?
        }
        self.profiles.insert(
            id.clone(),
            Profile {
                conversation: r.conversation_id.clone(),
                generation: r.generation,
                last: now(),
                ended: false,
            },
        );
        self.persist()?;
        let resumed = self
            .live
            .get_mut(id)
            .is_some_and(|live| live.policy == policy && live.alive());
        if !resumed {
            self.close(id).await;
            if let Some(old) = victim(&self.profiles, self.live.keys()) {
                self.close(&old).await
            }
            let live = Live::launch(
                &self.chrome,
                &self.side,
                &self.root.join(id),
                &self.config.browser_origin,
                policy,
                false,
                #[cfg(test)]
                false,
            )
            .await?;
            self.live.insert(id.clone(), live);
        }
        self.claims.insert(
            id.clone(),
            Claim {
                run: r.run_id.clone(),
                blob: None,
            },
        );
        Ok(json!({"resumed":resumed}))
    }
    async fn browser(&mut self, mut frame: Value, r: &Request) -> OpResult<Value> {
        let id = &r.profile_id;
        let p = &r.payload;
        if r.op == "browser_end" {
            if !matches!(
                p["reason"].as_str(),
                Some(
                    "ended"
                        | "forgotten"
                        | "expired"
                        | "settings_changed"
                        | "machine_changed"
                        | "revoked"
                )
            ) {
                return Err(invalid());
            }
            let entry = self.profiles.entry(id.clone()).or_insert(Profile {
                conversation: r.conversation_id.clone(),
                generation: r.generation,
                last: now(),
                ended: true,
            });
            if entry.conversation != r.conversation_id {
                return Err(invalid());
            }
            if r.generation >= entry.generation {
                self.end(id).await?;
            }
            return Ok(json!({"ended":true}));
        }
        self.sweep(now(), false).await?;
        if self.profiles.get(id).is_some_and(|v| !v.matches(r)) {
            return Err(invalid());
        }
        if r.op == "browser_open" {
            if p["release"] == true {
                if self.claims.get(id).is_some_and(|c| c.run == r.run_id)
                    && self
                        .profiles
                        .get(id)
                        .is_some_and(|v| v.generation == r.generation)
                {
                    self.claims.remove(id);
                }
                return Ok(json!({"resumed":self.live.contains_key(id)}));
            }
            return self.open(r).await;
        }
        let claim = self
            .claims
            .get_mut(id)
            .filter(|c| c.run == r.run_id)
            .ok_or_else(invalid)?;
        if r.op == "browser_blob" {
            let blob_id = p["blob_id"]
                .as_str()
                .filter(|s| safe_id(s))
                .ok_or_else(invalid)?;
            let (op, key, mut blob) = claim
                .blob
                .take()
                .unwrap_or_else(|| (r.operation_id.clone(), blob_id.into(), Blob::default()));
            if op != r.operation_id || key != blob_id {
                return Err(invalid());
            }
            blob.push(p)?;
            claim.blob = Some((op, key, blob));
            return Ok(json!({"accepted":true}));
        }
        if r.op != "browser_command"
            || !p["tool"]
                .as_str()
                .is_some_and(|s| s.starts_with("browser_"))
            || !p["input"].is_object()
            || !matches!(
                p.get("intent_id"),
                Some(Value::Null) | Some(Value::String(_))
            )
        {
            return Err(invalid());
        }
        if let Some(upload) = p.get("upload") {
            let (op, key, blob) = claim.blob.take().ok_or_else(invalid)?;
            if p["tool"] != "browser_upload"
                || op != r.operation_id
                || upload["blob_id"] != key
                || upload["sha256"] != blob.sha.ok_or_else(invalid)?
            {
                return Err(invalid());
            }
            frame["bytes"] = json!(STANDARD.encode(blob.data));
        }
        if p.get("secret").is_some() && p["tool"] != "browser_fill_secret" {
            return Err(invalid());
        }
        self.profiles.get_mut(id).ok_or_else(invalid)?.last = now();
        self.persist()?;
        self.live.get_mut(id).ok_or_else(failed)?.call(&frame).await
    }
    async fn dispatch(&mut self, frame: Value) -> OpResult<Value> {
        if let Some(profile) = frame.get("browser_profile") {
            let live = self
                .live
                .get(profile.as_str().ok_or_else(invalid)?)
                .ok_or_else(|| Fault::new("desktop_unavailable", "Browser display closed"))?;
            if frame["op"] == "desktop_clipboard_set"
                && frame["text"] == ""
                && frame["selections"] == json!(["clipboard", "primary"])
            {
                live.display.clear_browser_clipboard()?;
                return Ok(json!({"ok":true}));
            }
            if !matches!(
                frame["op"].as_str(),
                Some(
                    "desktop_screenshot"
                        | "desktop_input"
                        | "desktop_clipboard_get"
                        | "desktop_clipboard_set"
                )
            ) {
                return Err(invalid());
            }
            return crate::desktop::dispatch(Some(&live.display), &frame, &self.config).await;
        }
        let r = Request::parse(&frame)?;
        let budget = Duration::from_millis((r.deadline_ms - now()).clamp(0, 120000) as u64);
        match timeout(budget, self.browser(frame, &r)).await {
            Ok(result) => result,
            Err(_) => {
                self.live.remove(&r.profile_id);
                self.claims.remove(&r.profile_id);
                Err(Fault::new("timeout", "Browser deadline exceeded"))
            }
        }
    }
}
fn victim<'a>(
    profiles: &HashMap<String, Profile>,
    live: impl ExactSizeIterator<Item = &'a String>,
) -> Option<String> {
    if live.len() < 4 {
        return None;
    }
    live.min_by_key(|k| profiles[*k].last).cloned()
}

enum Message {
    Frame(Value, Reply),
    Stop(bool, oneshot::Sender<()>),
    Close(oneshot::Sender<()>),
}
pub(super) struct Host {
    tx: mpsc::Sender<Message>,
    pub capability: Value,
}
impl Host {
    pub fn start(computer: &super::Computer) -> OpResult<Self> {
        let config = computer.config.computer.clone();
        // Origins read back from config.json skip clap's parser, so a hand-edited
        // file is refused here instead of reaching the proxy.
        if !configured(&config) {
            return Err(Fault::new(
                "browser_unavailable",
                "Private browser needs at least one --browser-origin, each a canonical HTTP(S) origin",
            ));
        }
        let root = computer.paths.state(&computer.name).join("browser");
        private_dir(&root).map_err(|_| failed())?;
        let chrome = process::binary(&computer.paths);
        let side = process::sidecar(&root)?;
        let file = root.join(".profiles");
        let profiles: HashMap<String, Profile> = if file.exists() {
            serde_json::from_slice(&fs::read(file)?).map_err(|_| failed())?
        } else {
            HashMap::new()
        };
        if profiles.keys().any(|id| !safe_id(id)) {
            return Err(failed());
        }
        let mut manager = Manager {
            root,
            chrome,
            side,
            profiles,
            config,
            live: HashMap::new(),
            claims: HashMap::new(),
        };
        let runtime = tokio::runtime::Handle::current();
        let mut manager = std::thread::spawn(move || {
            runtime.block_on(async move {
                manager.sweep(now(), false).await?;
                let tmp = tempfile::tempdir_in(&manager.root)?;
                let live = timeout(
                    Duration::from_secs(20),
                    Live::launch(
                        &manager.chrome,
                        &manager.side,
                        tmp.path(),
                        &[],
                        vec![],
                        true,
                        #[cfg(test)]
                        false,
                    ),
                )
                .await
                .map_err(|_| failed())??;
                live.close().await;
                Ok::<_, Fault>(manager)
            })
        })
        .join()
        .map_err(|_| failed())??;
        let uid = nix::unistd::geteuid().as_raw();
        let agent = if computer.config.run_as == crate::instance::RunAs::AgentUser {
            nix::unistd::User::from_name(&computer.config.run_as.user(&computer.name))
                .ok()
                .flatten()
                .map(|u| u.uid.as_raw())
        } else {
            Some(uid)
        };
        let capability = json!({"version":1,"private":true,"shared_tab":false,"separate_uid":separate(uid,agent)});
        let (tx, mut rx) = mpsc::channel(32);
        let mut audit = super::audit::Log::new(
            &manager.root,
            manager.config.audit_max_bytes,
            manager.config.audit_keep,
        )?;
        tokio::spawn(async move {
            let mut interval = tokio::time::interval(Duration::from_secs(60));
            loop {
                tokio::select! {
                    _=interval.tick()=>{let _=manager.sweep(now(),false).await;},
                    msg=rx.recv()=>match msg{
                        Some(Message::Frame(frame,reply))=>{
                            let id=frame["id"].as_str().unwrap_or_default().to_owned();
                            let op=frame["op"].clone();
                            let result=if id.is_empty(){Err(invalid())}else{manager.dispatch(frame).await};
                            let _=audit.record(json!({"op":op,"request_id":id,"ok":result.is_ok()}));
                            let _=reply.send(encode_reply(&id,result)).await;
                        }
                        Some(Message::Close(done))=>{
                            manager.close_live().await;
                            let _=done.send(());
                        }
                        Some(Message::Stop(revoked,done))=>{
                            if revoked{let _=manager.sweep(now(),true).await;}
                            futures_util::future::join_all(manager.live.drain().map(|(_,live)|live.close())).await;
                            let _=done.send(());
                            break;
                        }
                        None=>break,
                    }
                }
            }
        });
        Ok(Self { tx, capability })
    }
    pub fn frame(&self, v: Value, reply: Reply) {
        if let Err(e) = self.tx.try_send(Message::Frame(v, reply))
            && let Message::Frame(frame, reply) = e.into_inner()
        {
            refuse(&frame, reply);
        }
    }
    pub async fn stop(&self, reason: Shutdown) {
        let (tx, rx) = oneshot::channel();
        let message = match reason {
            Shutdown::Stopped | Shutdown::Revoked => Message::Stop(reason == Shutdown::Revoked, tx),
            // Another daemon took over the machine. Close the Chromium
            // processes but keep the profiles and keep serving, because this
            // daemon reconnects and may own the machine again.
            Shutdown::Replaced => Message::Close(tx),
            // The socket comes back, so runs keep their browsers.
            Shutdown::Disconnected => return,
        };
        let _ = self.tx.send(message).await;
        let _ = rx.await;
    }
}
pub(super) fn refuse(frame: &Value, reply: Reply) {
    let v = encode_reply(frame["id"].as_str().unwrap_or(""), Err(failed()));
    tokio::spawn(async move {
        let _ = reply.send(v).await;
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    use clap::Parser;
    #[test]
    fn flags_and_enforcement() {
        let cli = crate::cli::Cli::try_parse_from([
            "agentum",
            "run",
            "--allow-browser=private",
            "--browser-origin",
            "https://Example.com",
            "--browser-origin",
            "https://foo.org",
        ])
        .unwrap();
        let crate::cli::Command::Run(run) = cli.command else {
            panic!()
        };
        let mut cfg = ComputerConfig::default();
        cfg.apply(&run.computer);
        assert_eq!(cfg.allow_browser.as_deref(), Some("private"));
        assert_eq!(
            cfg.browser_origin,
            ["https://example.com", "https://foo.org"]
        );
        assert!(configured(&cfg));
        assert!(origin("https://example.org/secret").is_err());
        let mut open = cfg.clone();
        open.browser_origin.clear();
        assert!(!configured(&open));
        open.browser_origin = vec!["https://example.org/path".into()];
        assert!(!configured(&open));
        assert_eq!(
            parse_modes("shared-tab,private").unwrap(),
            "private,shared-tab"
        );
        assert_eq!(parse_modes("shared-tab").unwrap(), "shared-tab");
        assert!(parse_modes("public").is_err());
        let mut both = cfg.clone();
        both.allow_browser = Some("private,shared-tab".into());
        assert_eq!(modes(&both), (true, true));
        assert!(configured(&both));
        both.allow_browser = Some("shared-tab".into());
        assert_eq!(modes(&both), (false, true));
        assert!(!configured(&both));
        // The persisted config.json is read without clap's value parser.
        for bad in [
            "https://Example.com",
            "https://example.com:443",
            "https://user@example.com",
            "https://example.com/",
            "https://example.com/path",
            "ftp://example.com",
            "example.com",
        ] {
            let file = json!({"allow_browser":"private","browser_origin":["https://ok.org", bad]});
            let loaded: ComputerConfig = serde_json::from_value(file).unwrap();
            assert!(!configured(&loaded), "{bad}");
        }
        let file = json!({"allow_browser":"private","browser_origin":["https://ok.org","http://localhost:8080"]});
        assert!(configured(&serde_json::from_value(file).unwrap()));
        assert!(separate(100, Some(101)));
        assert!(!separate(100, None));
        assert!(!separate(100, Some(100)));
    }
    fn frame() -> Value {
        json!({"id":"request","operation_id":"op","conversation_id":"c","profile_id":"profile","run_id":"run","generation":4,"grant_epoch":0,"deadline_ms":now()+30000,"op":"browser_open","payload":{"backend":"machine","allowed_origins":[]}})
    }
    #[test]
    fn validation_and_digest() {
        for (key, bad) in [
            ("profile_id", json!("../x")),
            ("grant_epoch", json!(1)),
            ("run_id", json!("")),
            ("deadline_ms", json!(1)),
        ] {
            let mut f = frame();
            f[key] = bad;
            assert!(Request::parse(&f).is_err());
        }
        let mut b = Blob::default();
        let mut v = json!({"seq":1,"data_b64":"YQ==","final":false,"sha256":null});
        assert!(b.push(&v).is_err());
        v["seq"] = json!(0);
        b.push(&v).unwrap();
        v["seq"] = json!(1);
        v["final"] = json!(true);
        v["sha256"] = json!(hex::encode(Sha256::digest("aa")));
        b.push(&v).unwrap();
        assert!(b.push(&v).is_err());
        v["seq"] = json!(0);
        assert!(Blob::default().push(&v).is_err());
    }
    #[tokio::test]
    async fn expiry_lru_and_persistent_fencing() {
        let tmp = tempfile::tempdir().unwrap();
        let mut m = Manager {
            root: tmp.path().into(),
            chrome: "".into(),
            side: "".into(),
            config: Default::default(),
            profiles: Default::default(),
            live: Default::default(),
            claims: Default::default(),
        };
        for i in 0..4 {
            m.profiles.insert(
                format!("item{i}"),
                Profile {
                    last: now() + i * 10000,
                    generation: 4,
                    conversation: "c".into(),
                    ended: false,
                },
            );
        }
        assert_eq!(victim(&m.profiles, m.profiles.keys()).unwrap(), "item0");
        m.sweep(now() + 86400000, false).await.unwrap();
        assert!(m.profiles["item0"].ended);
        assert!(!m.profiles["item1"].ended);
        let mut v = frame();
        v["op"] = json!("browser_end");
        v["payload"] = json!({"reason":"forgotten"});
        m.dispatch(v).await.unwrap();
        m.profiles = serde_json::from_slice(&fs::read(m.root.join(".profiles")).unwrap()).unwrap();
        assert_eq!(m.dispatch(frame()).await.unwrap_err().code, "bad_request");
        let mut v = frame();
        v["profile_id"] = json!("item1");
        v["generation"] = json!(3);
        assert_eq!(m.dispatch(v).await.unwrap_err().code, "bad_request");
    }

    #[tokio::test]
    async fn stop_by_shutdown_reason() {
        for (reason, expected) in [
            (Shutdown::Disconnected, None),
            (Shutdown::Replaced, Some("close")),
            (Shutdown::Stopped, Some("stop")),
            (Shutdown::Revoked, Some("revoke")),
        ] {
            let (tx, mut rx) = mpsc::channel(1);
            let host = Host {
                tx,
                capability: json!({}),
            };
            let answer = tokio::spawn(async move {
                let got = match rx.recv().await {
                    Some(Message::Close(done)) => done.send(()).map(|_| "close"),
                    Some(Message::Stop(true, done)) => done.send(()).map(|_| "revoke"),
                    Some(Message::Stop(false, done)) => done.send(()).map(|_| "stop"),
                    _ => return None,
                };
                got.ok()
            });
            timeout(Duration::from_secs(5), host.stop(reason))
                .await
                .unwrap();
            drop(host);
            assert_eq!(answer.await.unwrap(), expected, "{reason:?}");
        }
    }
    #[tokio::test]
    async fn close_live_keeps_profiles() {
        let tmp = tempfile::tempdir().unwrap();
        let mut m = Manager {
            root: tmp.path().into(),
            chrome: "".into(),
            side: "".into(),
            config: Default::default(),
            profiles: Default::default(),
            live: Default::default(),
            claims: Default::default(),
        };
        m.profiles.insert(
            "kept".into(),
            Profile {
                last: now(),
                generation: 1,
                conversation: "c".into(),
                ended: false,
            },
        );
        fs::create_dir(m.root.join("kept")).unwrap();
        m.close_live().await;
        assert!(!m.profiles["kept"].ended);
        assert!(m.root.join("kept").is_dir());
    }

    #[tokio::test(flavor = "multi_thread")]
    #[ignore = "requires compiled sidecar, Xvfb and pinned Chrome"]
    async fn private_chromium() {
        use std::os::unix::fs::PermissionsExt;
        let tmp = tempfile::tempdir().unwrap();
        let chrome = PathBuf::from(std::env::var("HOME").unwrap())
            .join(".cache/ms-playwright/chromium-1248/chrome-linux64/chrome");
        let side = fs::canonicalize("../browser-sidecar/dist/agentum-browser").unwrap();
        let profile = tmp.path().join("profile");
        let launch = || Live::launch(&chrome, &side, &profile, &[], vec![], false, true);
        let mut live = timeout(Duration::from_secs(15), launch())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(
            fs::metadata(&profile).unwrap().permissions().mode() & 0o777,
            0o700
        );
        live.display.clear_browser_clipboard().unwrap();
        let mut f = frame();
        f["op"] = json!("browser_command");
        f["payload"] = json!({"tool":"browser_tabs","input":{},"intent_id":null});
        let reply = live.call(&f).await.unwrap();
        assert_eq!(reply["outcome"]["ok"], true, "{reply}");
        f["run_id"] = json!("next");
        assert_eq!(live.call(&f).await.unwrap()["outcome"]["ok"], true);
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!(
            "http://fixture.example:{}/",
            listener.local_addr().unwrap().port()
        );
        use std::sync::{
            Arc,
            atomic::{AtomicBool, Ordering},
        };
        let first = Arc::new(AtomicBool::new(true));
        tokio::spawn(async move {
            while let Ok((mut socket, _)) = listener.accept().await {
                let first = first.clone();
                tokio::spawn(async move {
                    let mut data = [0; 8192];
                    let n = socket.read(&mut data).await.unwrap_or(0);
                    let title = if String::from_utf8_lossy(&data[..n]).contains("session=yes") {
                        "returned"
                    } else {
                        "first"
                    };
                    if n == 0 {
                        return;
                    }
                    let cookie = if first.swap(false, Ordering::SeqCst) {
                        "Set-Cookie: session=yes; Path=/\r\n"
                    } else {
                        ""
                    };
                    let response = format!(
                        "HTTP/1.1 200 OK\r\n{cookie}Content-Type: text/html\r\nConnection: close\r\n\r\n<title>{title}</title>"
                    );
                    let _ = socket.write_all(response.as_bytes()).await;
                });
            }
        });
        for tool in ["browser_navigate", "browser_new_tab"] {
            f["payload"] = json!({"tool":tool,"input":{"url":url},"intent_id":null});
            let answer = live.call(&f).await.unwrap();
            assert_eq!(answer["outcome"]["ok"], true, "{answer}");
        }
        // Chrome batches cookie writes. Wait for the session cookie to reach disk.
        tokio::time::sleep(Duration::from_secs(35)).await;
        live.chrome.as_mut().unwrap().kill().await.unwrap();
        drop(live);
        let mut restored = launch().await.unwrap();
        tokio::time::sleep(Duration::from_secs(2)).await;
        f["payload"] = json!({"tool":"browser_tabs","input":{},"intent_id":null});
        f["deadline_ms"] = json!(now() + 10000);
        let answer = restored.call(&f).await.unwrap();
        let tabs = answer["outcome"]["tabs"].as_array().unwrap();
        assert_eq!(tabs.len(), 2, "{answer}");
        assert!(tabs.iter().any(|t| t["title"] == "returned"), "{answer}");
        restored.close().await;
    }
}
