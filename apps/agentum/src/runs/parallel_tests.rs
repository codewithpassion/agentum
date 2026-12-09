//! Parallel runs of one agent on this machine (old PR.7): the slot takes its limit from
//! the offer, each run keeps its own folders, and the runs share one library copy safely.
use super::*;
use crate::library::{LEASE_LOST, Remote, Sync};
use std::time::Duration;

/// Waits up to 10 s for `check` to hold.
async fn until(check: impl Fn() -> bool) {
    tokio::time::timeout(Duration::from_secs(10), async {
        while !check() {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .unwrap();
}
fn claimed(server: &Server, run: &str) -> bool {
    let path = format!("/api/machines/runs/{run}/claim");
    server.calls.lock().unwrap().iter().any(|(p, _)| *p == path)
}
fn completed(server: &Server, run: &str) -> bool {
    let path = format!("/api/machines/runs/{run}/complete");
    server.calls.lock().unwrap().iter().any(|(p, _)| *p == path)
}
fn offer(run: &str, limit: Option<u64>) -> Value {
    let mut frame = json!({"type":"offer","agentId":"A","runId":run});
    if let Some(limit) = limit {
        frame["liveRunLimit"] = json!(limit);
    }
    frame
}

#[tokio::test]
async fn an_agent_runs_up_to_the_offered_limit_each_run_in_its_own_folders() {
    let (url, server, task) = server().await;
    let temp = tempfile::tempdir().unwrap();
    let host = host(&url, temp.path());
    let work = temp.path().join("work/WS/A/work");
    // A folder a crashed daemon left behind.
    std::fs::create_dir_all(work.join("tmp/stale")).unwrap();
    host.on_offer(&offer("hold-1", Some(2)));
    until(|| work.join("tmp/hold-1").is_dir()).await;
    // Alone in the folder, the run empties it as before.
    assert!(!work.join("tmp/stale").exists());
    std::fs::write(work.join("tmp/hold-1/keep"), "mine").unwrap();
    std::fs::create_dir_all(work.join("inbox/hold-1")).unwrap();
    std::fs::write(work.join("inbox/hold-1/input.txt"), "mine").unwrap();

    host.on_offer(&offer("hold-2", Some(2)));
    host.on_offer(&offer("hold-3", Some(2)));
    until(|| claimed(&server, "hold-2")).await;
    until(|| work.join("tmp/hold-2").is_dir()).await;
    until(|| work.join(".claude/runs/hold-2/.claude/skills").is_dir()).await;
    // The second run left the first run's files alone.
    assert!(work.join("tmp/hold-1/keep").exists());
    assert!(work.join("inbox/hold-1/input.txt").exists());
    assert!(work.join(".claude/runs/hold-1/.claude/skills").is_dir());
    // Two run, so the third waits for a slot.
    tokio::time::sleep(Duration::from_millis(200)).await;
    assert!(!claimed(&server, "hold-3"));

    host.cancel("hold-1");
    until(|| claimed(&server, "hold-3")).await;
    // A run's own folders go when it ends.
    until(|| completed(&server, "hold-1")).await;
    until(|| !work.join("tmp/hold-1").exists()).await;
    assert!(!work.join(".claude/runs/hold-1").exists());
    assert!(work.join("tmp/hold-2").is_dir());

    // Lowering the limit stops nothing, and nothing starts until fewer than 1 run.
    host.on_offer(&offer("hold-4", Some(1)));
    tokio::time::sleep(Duration::from_millis(200)).await;
    assert!(!claimed(&server, "hold-4"));
    assert!(!completed(&server, "hold-2"));
    host.cancel("hold-2");
    until(|| completed(&server, "hold-2")).await;
    tokio::time::sleep(Duration::from_millis(200)).await;
    assert!(!claimed(&server, "hold-4"));
    host.cancel("hold-3");
    until(|| claimed(&server, "hold-4")).await;
    host.cancel("hold-4");
    until(|| completed(&server, "hold-4")).await;
    task.abort();
}

#[tokio::test]
async fn an_offer_without_a_limit_keeps_one_run_per_agent() {
    let (url, server, task) = server().await;
    let temp = tempfile::tempdir().unwrap();
    let host = host(&url, temp.path());
    host.on_offer(&offer("hold-1", None));
    host.on_offer(&offer("hold-2", None));
    until(|| claimed(&server, "hold-1")).await;
    tokio::time::sleep(Duration::from_millis(200)).await;
    assert!(!claimed(&server, "hold-2"));
    // A raise starts the queued run at once, without a new offer for it.
    host.on_offer(&offer("hold-1", Some(2)));
    until(|| claimed(&server, "hold-2")).await;
    host.cancel("hold-1");
    host.cancel("hold-2");
    until(|| completed(&server, "hold-1") && completed(&server, "hold-2")).await;
    task.abort();
}

#[test]
fn the_offered_limit_is_kept_between_1_and_20() {
    let temp = tempfile::tempdir().unwrap();
    let host = host("http://127.0.0.1:9", temp.path());
    host.state.lock().unwrap().stopped = true;
    for (given, kept) in [(3, 3), (0, 1), (99, 20)] {
        host.on_offer(&offer("r", Some(given)));
        assert_eq!(host.state.lock().unwrap().limits["A"], kept);
    }
    host.on_offer(&offer("r", None));
    assert_eq!(host.state.lock().unwrap().limits["A"], 20);
    // A subagent lane always runs one.
    assert_eq!(host.state.lock().unwrap().capacity("subagent:x"), 1);
}

const ROOTS: &str = r#"[{"path":"agents/ada","mode":"write"}]"#;
async fn copy_with(
    remote: &MemoryRemote,
    disk: &crate::files::Disk,
    lock: &Arc<tokio::sync::Mutex<()>>,
    run: &str,
    other: &str,
) -> Sync<MemoryRemote> {
    let skip = format!("agents/ada/tasks/{other}");
    Sync::new(
        remote.clone(),
        disk.clone(),
        serde_json::from_str(ROOTS).unwrap(),
        run.into(),
    )
    .await
    .shared(lock.clone(), Arc::new(move || vec![skip.clone()]))
}

#[tokio::test]
async fn a_push_leaves_out_the_other_runs_task_folder_and_reads_the_shared_manifest() {
    let temp = tempfile::tempdir().unwrap();
    let disk = crate::files::Disk::new(temp.path().into(), None);
    let remote = MemoryRemote::default();
    let lock = Arc::new(tokio::sync::Mutex::new(()));
    remote.put("agents/ada/tasks/b/old.md", "b's earlier file");
    let mut a = copy_with(&remote, &disk, &lock, "a", "b").await;
    let mut b = copy_with(&remote, &disk, &lock, "b", "a").await;
    a.sync_in(None).await.unwrap();
    // b is half way through its task, and removed one of its files.
    disk.write("library/agents/ada/tasks/b/half.md", b"half")
        .await
        .unwrap();
    disk.remove("library/agents/ada/tasks/b/old.md", false)
        .await
        .unwrap();
    disk.write("library/agents/ada/tasks/a/out.md", b"a's result")
        .await
        .unwrap();
    disk.write("library/agents/ada/notes.md", b"v1")
        .await
        .unwrap();
    let pushed = a.sync_out().await.unwrap();
    assert_eq!(
        pushed["written"],
        json!(["agents/ada/notes.md", "agents/ada/tasks/a/out.md"])
    );
    assert_eq!(pushed["deleted"], json!([]));
    assert!(remote.entry("agents/ada/tasks/b/half.md").is_none());
    assert!(remote.entry("agents/ada/tasks/b/old.md").is_some());

    // b reads the manifest a left, so an edit after a's push is a plain write, not a conflict.
    disk.write("library/agents/ada/notes.md", b"v2")
        .await
        .unwrap();
    let pushed = b.sync_out().await.unwrap();
    assert_eq!(pushed["conflicts"], json!([]));
    assert_eq!(
        pushed["written"],
        json!(["agents/ada/notes.md", "agents/ada/tasks/b/half.md"])
    );
    assert_eq!(pushed["deleted"], json!(["agents/ada/tasks/b/old.md"]));
    assert_eq!(remote.files.lock().unwrap()["agents/ada/notes.md"].0, b"v2");
    assert!(remote.entry("agents/ada/tasks/a/out.md").is_some());
}

#[tokio::test]
async fn a_sync_waits_for_the_one_holding_the_copy() {
    let temp = tempfile::tempdir().unwrap();
    let disk = crate::files::Disk::new(temp.path().into(), None);
    let remote = MemoryRemote::default();
    let lock = Arc::new(tokio::sync::Mutex::new(()));
    let mut a = copy_with(&remote, &disk, &lock, "a", "b").await;
    disk.write("library/agents/ada/notes.md", b"x")
        .await
        .unwrap();
    let held = lock.clone().lock_owned().await;
    let push = tokio::spawn(async move { a.sync_out().await.unwrap() });
    tokio::time::sleep(Duration::from_millis(100)).await;
    assert!(!push.is_finished());
    assert!(remote.entry("agents/ada/notes.md").is_none());
    drop(held);
    assert_eq!(
        push.await.unwrap()["written"],
        json!(["agents/ada/notes.md"])
    );
}

/// A remote that loses the run's lease right after its first write.
#[derive(Clone)]
struct LosesLease {
    inner: MemoryRemote,
    lease: tokio_util::sync::CancellationToken,
}
#[async_trait::async_trait]
impl Remote for LosesLease {
    async fn stat(&self, path: &str) -> api::Result<Option<crate::library::Entry>> {
        self.inner.stat(path).await
    }
    async fn list(&self, path: &str) -> api::Result<Vec<crate::library::Entry>> {
        self.inner.list(path).await
    }
    async fn read(&self, path: &str) -> api::Result<Option<(Vec<u8>, String)>> {
        self.inner.read(path).await
    }
    async fn write(
        &self,
        path: &str,
        bytes: Vec<u8>,
        etag: Option<&str>,
    ) -> api::Result<Option<String>> {
        let written = self.inner.write(path, bytes, etag).await;
        self.lease.cancel();
        written
    }
    async fn remove(&self, path: &str) -> api::Result<()> {
        self.inner.remove(path).await
    }
    async fn conflict(&self, path: &str, copy: &str) -> api::Result<()> {
        self.inner.conflict(path, copy).await
    }
}

#[tokio::test]
async fn a_lost_lease_stops_the_sync_before_its_next_write() {
    let temp = tempfile::tempdir().unwrap();
    let disk = crate::files::Disk::new(temp.path().into(), None);
    let memory = MemoryRemote::default();
    let lease = tokio_util::sync::CancellationToken::new();
    let remote = LosesLease {
        inner: memory.clone(),
        lease: lease.clone(),
    };
    for name in ["a", "b", "c"] {
        disk.write(&format!("library/agents/ada/{name}.md"), b"x")
            .await
            .unwrap();
    }
    let mut sync = Sync::new(
        remote,
        disk.clone(),
        serde_json::from_str(ROOTS).unwrap(),
        "r".into(),
    )
    .await
    .stop_on(lease);
    let error = sync.sync_out().await.unwrap_err();
    assert_eq!(error.message, LEASE_LOST);
    assert_eq!(memory.files.lock().unwrap().len(), 1);
    assert!(sync.sync_in(None).await.is_err());
}

#[tokio::test]
async fn a_copy_another_run_uses_is_never_removed_when_it_cannot_be_walked() {
    let outside = tempfile::tempdir().unwrap();
    let root = tempfile::tempdir().unwrap();
    let disk = crate::files::Disk::new(root.path().into(), None);
    disk.write("library/agents/ada/people.md", b"x")
        .await
        .unwrap();
    disk.write("library.manifest.json", b"[]").await.unwrap();
    std::os::unix::fs::symlink(
        outside.path(),
        root.path().join("library/agents/ada/memory"),
    )
    .unwrap();
    assert!(crate::library::purge_private(&disk, true).await.is_err());
    assert!(root.path().join("library/agents/ada/people.md").exists());
    assert!(root.path().join("library.manifest.json").exists());
}

#[tokio::test]
async fn a_run_beside_another_touches_only_its_own_folders() {
    let temp = tempfile::tempdir().unwrap();
    let disk = crate::files::Disk::new(temp.path().into(), None);
    for path in [
        "tmp/a/keep",
        "inbox/a/in.txt",
        ".claude/runs/a/.claude/skills/s/SKILL.md",
    ] {
        disk.write(path, b"a's").await.unwrap();
    }
    disk.write("tmp/b/old", b"stale").await.unwrap();
    crate::runs::executor::prepare(&disk, "b", false)
        .await
        .unwrap();
    for path in [
        "tmp/a/keep",
        "inbox/a/in.txt",
        ".claude/runs/a/.claude/skills/s/SKILL.md",
    ] {
        assert!(temp.path().join(path).exists(), "{path}");
    }
    assert!(!temp.path().join("tmp/b/old").exists());
    assert!(temp.path().join(".claude/runs/b/.claude/skills").is_dir());
    assert!(temp.path().join("inbox/b").is_dir());
    // Alone, a run empties the shared folders.
    crate::runs::executor::prepare(&disk, "c", true)
        .await
        .unwrap();
    assert!(!temp.path().join("tmp/a").exists());
    assert!(!temp.path().join(".claude/runs/a").exists());
    assert!(temp.path().join("tmp/c").is_dir());
}

/// The library paths `run` wrote through its own run's library API.
fn library_writes(server: &Server, run: &str) -> Vec<String> {
    let prefix = format!("/api/runs/{run}/library/file");
    server
        .calls
        .lock()
        .unwrap()
        .iter()
        .filter(|(uri, _)| uri.starts_with(&prefix))
        .filter_map(|(uri, _)| {
            url::Url::parse(&format!("http://test{uri}"))
                .ok()?
                .query_pairs()
                .find(|(key, _)| key == "path")
                .map(|(_, path)| path.into_owned())
        })
        .collect()
}

#[tokio::test]
async fn two_live_runs_share_the_copy_and_each_pushes_only_its_own_task_folder() {
    let (url, server, task) = server().await;
    *server.library_claim.lock().unwrap() = Some(
        json!({"paths":["agents/ada"],"roots":[{"path":"agents/ada","mode":"write"}],"conflicts":[]}),
    );
    let temp = tempfile::tempdir().unwrap();
    let host = host(&url, temp.path());
    let library = temp.path().join("work/WS/A/work/library/agents/ada/tasks");
    host.on_offer(&offer("hold-1", Some(2)));
    host.on_offer(&offer("hold-2", Some(2)));
    until(|| claimed(&server, "hold-1") && claimed(&server, "hold-2")).await;
    // Both runs have synced in and watch the copy once their scratch is there.
    until(|| {
        let work = temp.path().join("work/WS/A/work");
        work.join("tmp/hold-1").is_dir() && work.join("tmp/hold-2").is_dir()
    })
    .await;
    tokio::time::sleep(Duration::from_millis(300)).await;
    std::fs::create_dir_all(library.join("hold-2")).unwrap();
    std::fs::write(library.join("hold-2/out.md"), "two").unwrap();
    until(|| library_writes(&server, "hold-2").contains(&"agents/ada/tasks/hold-2/out.md".into()))
        .await;
    std::fs::create_dir_all(library.join("hold-1")).unwrap();
    std::fs::write(library.join("hold-1/out.md"), "one").unwrap();
    until(|| library_writes(&server, "hold-1").contains(&"agents/ada/tasks/hold-1/out.md".into()))
        .await;
    host.cancel("hold-1");
    host.cancel("hold-2");
    until(|| completed(&server, "hold-1") && completed(&server, "hold-2")).await;
    assert!(
        library_writes(&server, "hold-1")
            .iter()
            .all(|path| !path.contains("tasks/hold-2")),
        "{:?}",
        library_writes(&server, "hold-1")
    );
    assert!(
        library_writes(&server, "hold-2")
            .iter()
            .all(|path| !path.contains("tasks/hold-1")),
        "{:?}",
        library_writes(&server, "hold-2")
    );
    task.abort();
}
