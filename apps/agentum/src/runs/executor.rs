use super::{
    Host,
    api::{Failure, Http, Result, RunApi},
    copy::Attachment,
    helpers::{task_folder, text, with_library_synced, workspace_instructions},
};
use crate::{
    approvals::Gate,
    claude::{self, Driver},
    files::{self, Disk},
    library::{self, LibraryApi, Sync, WithoutPrivate},
};
use serde_json::{Value, json};
use std::{
    collections::VecDeque,
    sync::{Arc, atomic::Ordering},
    time::Duration,
};
use tokio::sync::mpsc;
use tokio_util::sync::CancellationToken;

/// A run's own folders in the working folder. Runs of one agent share the folder, so
/// each keeps its scratch, its input files and its skills apart.
pub fn run_folders(run: &str) -> [String; 3] {
    [
        format!("inbox/{run}"),
        format!("tmp/{run}"),
        format!(".claude/runs/{run}"),
    ]
}
/// Readies the working folder for `run`. A run alone in it empties `.claude`, `inbox`
/// and `tmp`, as before parallel runs. With another run working there it touches only its
/// own folders, so the other run keeps its files.
pub async fn prepare(disk: &Disk, run: &str, alone: bool) -> Result<()> {
    let own = run_folders(run);
    let fresh: &[String] = if alone {
        &[".claude".into(), "inbox".into(), "tmp".into()]
    } else {
        &own
    };
    for path in fresh {
        disk.remove(path, true).await?;
    }
    for path in &own {
        disk.mkdir(path).await?;
    }
    disk.mkdir(&format!("{}/.claude/skills", own[2])).await?;
    if alone {
        disk.mkdir(".claude/skills").await?;
    }
    disk.remove(".mcp.json", false).await?;
    // The copy outlives runs, and a run for another person (or none) can read it.
    library::purge_private(disk, !alone).await
}
/// Removes the run's own folders once it has ended.
async fn clean_up(disk: &Disk, run: &str) {
    for path in run_folders(run) {
        if disk.remove(&path, true).await.is_err() {
            tracing::warn!("Could not remove a run folder");
        }
    }
}
/// The next library change for this run, or never without a watcher.
async fn next_change(watch: &mut Option<mpsc::UnboundedReceiver<()>>) -> Option<()> {
    match watch {
        Some(receiver) => receiver.recv().await,
        None => std::future::pending().await,
    }
}

pub fn valid_claim(c: &Value) -> bool {
    ["id", "agentId", "workspaceId", "inputText"]
        .iter()
        .all(|key| c["run"][key].is_string())
        && ["id", "model", "slug"]
            .iter()
            .all(|key| c["agent"][key].is_string())
        && c["agent"]["runtimeConfig"].is_object()
        && c["runToken"].is_string()
        && c["instructions"].is_string()
        && c["mcpServers"].is_object()
        && c["inputFileIds"].is_array()
}
fn id_ok(id: &str) -> bool {
    !id.is_empty()
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"_-".contains(&b))
}
async fn flush(api: &RunApi, pending: &mut VecDeque<Value>, cancel: &CancellationToken) {
    while !pending.is_empty() {
        let count = pending.len().min(100);
        let batch = pending.iter().take(count).cloned().collect::<Vec<_>>();
        match api.call("events", Some(&json!({"events":batch}))).await {
            Ok(_) => {
                pending.drain(..count);
            }
            Err(error) => {
                if error.status == 409 {
                    cancel.cancel();
                }
                if (400..500).contains(&error.status) && !matches!(error.status, 408 | 429) {
                    pending.drain(..count);
                }
                tracing::warn!(status = error.status, "Could not post run events");
                break;
            }
        }
    }
}
pub async fn execute(
    host: &Host,
    claim: &Value,
    api: RunApi,
    cancel: CancellationToken,
    mut changes: mpsc::UnboundedReceiver<Vec<String>>,
    steers: mpsc::UnboundedReceiver<claude::Steer>,
) {
    let run = text(&claim["run"]["id"]);
    let beat_stop = CancellationToken::new();
    let beat_done = beat_stop.clone();
    let beat_api = api.clone();
    let beat_cancel = cancel.clone();
    let beat = tokio::spawn(async move {
        let mut timer = tokio::time::interval_at(
            tokio::time::Instant::now() + Duration::from_secs(20),
            Duration::from_secs(20),
        );
        loop {
            tokio::select! {_ = beat_done.cancelled()=>break,_ = timer.tick()=>{if let Err(e)=beat_api.call("heartbeat",None).await && e.status==409{beat_cancel.cancel();}}}
        }
    });
    let http = Http::new(
        &host.config.server,
        text(&claim["runToken"]),
        api.http.masker.clone(),
        cancel.clone(),
        120,
    );
    let (events, mut receiver) = mpsc::channel::<Value>(256);
    let event_api = api.clone();
    let event_cancel = cancel.clone();
    let batcher = tokio::spawn(async move {
        let mut pending = VecDeque::new();
        let mut seq = 1;
        let mut timer = tokio::time::interval_at(
            tokio::time::Instant::now() + Duration::from_millis(500),
            Duration::from_millis(500),
        );
        loop {
            tokio::select! {
                item=receiver.recv()=>match item{Some(mut event)=>{event["seq"]=json!(seq);seq+=1;pending.push_back(event);},None=>{flush(&event_api,&mut pending,&event_cancel).await;break}},
                _ = timer.tick()=>flush(&event_api,&mut pending,&event_cancel).await
            }
        }
    });
    let mut sync = None;
    let mut live = false;
    let mut attached: Option<(Attachment, Disk)> = None;
    let mut gate_kept = None;
    let work = async {
        let workspace = text(&claim["run"]["workspaceId"]);
        let agent = text(&claim["run"]["agentId"]);
        if !id_ok(workspace) || !id_ok(agent) || !id_ok(run) {
            return Err(Failure::local("Refused workspace, agent or run id"));
        }
        let root = host.root.join(workspace).join(agent);
        let workdir = if claim["run"]["subagentLevel"].as_u64().unwrap_or(0) > 0 {
            let session = text(&claim["run"]["sessionId"]);
            if !id_ok(session) {
                return Err(Failure::local("Refused subagent session id"));
            }
            root.join("subagents").join(session).join("work")
        } else {
            root.join("work")
        };
        let disk = Disk::new(workdir, host.user.clone());
        disk.mkdir("").await?;
        let slug = text(&claim["agent"]["slug"]);
        let own_folder = claim["library"]["taskFolder"]
            .as_str()
            .map_or_else(|| task_folder(slug, run), str::to_owned);
        let attachment = host.copies.attach(&disk.root, run, own_folder);
        let copy = attachment.copy.clone();
        let alone = {
            let _held = copy.lock.lock().await;
            let alone = attachment.alone();
            attached = Some((attachment, disk.clone()));
            prepare(&disk, run, alone).await?;
            alone
        };
        if !alone {
            tracing::info!("Another task of this agent works in the same folder");
        }
        let [inbox, tmp, run_dir] = run_folders(run);
        // A run alone keeps its skills where Claude Code always found them, so an agent at
        // one task at a time runs as before. Beside another run, skills go in its own folder.
        let skills_dir = if alone {
            ".claude/skills".to_owned()
        } else {
            format!("{run_dir}/.claude/skills")
        };
        if let Err(e) = files::skills(&http, run, &disk, &skills_dir).await {
            tracing::warn!(status = e.status, "Skills did not sync; run continues");
        }
        let mut watch_receive = None;
        if claim["library"].is_object() {
            let me = run.to_owned();
            let others = copy.clone();
            let mut library = Sync::new(
                WithoutPrivate(LibraryApi::new(http.clone(), run)),
                disk.clone(),
                library::with_memory_root(library::roots(&claim["library"]), slug),
                run.into(),
            )
            .await
            .shared(copy.lock.clone(), Arc::new(move || others.others(&me)))
            .stop_on(cancel.clone());
            match library.sync_in(None).await {
                Ok(_) => {
                    if host.user.is_none() {
                        disk.mkdir("library").await?;
                        watch_receive = attached
                            .as_ref()
                            .and_then(|(a, _)| a.watch(&disk.root.join("library")));
                        live = watch_receive.is_some();
                    }
                    sync = Some(library);
                }
                Err(e) => tracing::warn!(status = e.status, "Library did not sync; run continues"),
            }
        }
        let ids = claim["inputFileIds"]
            .as_array()
            .unwrap()
            .iter()
            .map(|id| text(id).to_owned())
            .collect::<Vec<_>>();
        let paths = super::files::input_files(&http, &disk, &ids, &inbox).await?;
        let message = super::files::message_with_files(text(&claim["run"]["inputText"]), &paths);
        let prompt = format!(
            "{}\n\n{}",
            text(&claim["instructions"]),
            workspace_instructions(
                &disk.root.display().to_string(),
                if sync.is_some() {
                    Some(&claim["library"])
                } else {
                    None
                },
                live,
                slug,
                run
            )
        );
        let gate = if claim.get("toolRules").is_some() || claim["currentApprovals"] == true {
            Some(Arc::new(Gate::new(api.clone(), claim)))
        } else {
            None
        };
        gate_kept.clone_from(&gate);
        if cancel.is_cancelled() {
            return Ok(json!({"status":"aborted"}));
        }
        // The driver must keep consuming pipes and control responses while a
        // library request is awaiting the network.
        let driver_disk = disk.clone();
        let mut driver_claim = claim.clone();
        if live {
            with_library_synced(&mut driver_claim);
        }
        let driver_config = host.config.clone();
        let driver_autocompact = host.autocompact.load(Ordering::Relaxed);
        let driver_steer = host.steer.load(Ordering::Relaxed);
        let driver_events = events.clone();
        let driver_cancel = cancel.clone();
        let driver_run_dir = (!alone).then(|| disk.root.join(&run_dir));
        let driver_tmp = disk.root.join(&tmp);
        let driver = tokio::spawn(async move {
            claude::drive(Driver {
                binary: driver_config.claude_binary.as_deref().unwrap_or("claude"),
                disk: &driver_disk,
                run_dir: driver_run_dir.as_deref(),
                tmp: &driver_tmp,
                claim: &driver_claim,
                machine: &driver_config.machine_id,
                prompt,
                message,
                gate,
                autocompact: driver_autocompact,
                steer: driver_steer,
                steers,
                cancel: driver_cancel,
                events: driver_events,
            })
            .await
        });
        tokio::pin!(driver);
        let mut checkpoint = tokio::time::interval_at(
            tokio::time::Instant::now() + Duration::from_secs(300),
            Duration::from_secs(300),
        );
        let mut dirty = false;
        let mut first_edit = None;
        let mut quiet = tokio::time::Instant::now() + Duration::from_secs(86400);
        loop {
            tokio::select! {
                biased;
                body=&mut driver=>break body.unwrap_or_else(|_| Err(Failure::local("Claude driver task failed"))),
                paths=changes.recv()=>{if let Some(paths)=paths && !driver.is_finished() && let Some(sync)=&mut sync && !cancel.is_cancelled() && sync.sync_in(Some(&paths)).await.is_err(){tracing::warn!("Library pull failed");}},
                _ = next_change(&mut watch_receive), if live=>{dirty=true;let now=tokio::time::Instant::now();let first=*first_edit.get_or_insert(now);quiet=(now+Duration::from_millis(750)).min(first+Duration::from_secs(5));},
                _ = tokio::time::sleep_until(quiet), if dirty=>{dirty=false;first_edit=None;if !cancel.is_cancelled() && let Some(sync)=&mut sync && sync.sync_out().await.is_err(){tracing::warn!("Live library push failed");}},
                _ = checkpoint.tick()=>{if !cancel.is_cancelled() && let Some(sync)=&mut sync && sync.sync_out().await.is_err(){tracing::warn!("Library checkpoint failed");}}
            }
        }
    };
    let body: Result<Value> = work.await;
    // drive owns the process and must reap it before releasing the slot. Cancellation is
    // handled inside drive; preparation is cancelled by its HTTP token.
    drop(events);
    let _ = batcher.await;
    if !cancel.is_cancelled()
        && let Some(sync) = &mut sync
        && sync.sync_out().await.is_err()
    {
        tracing::warn!("Final library sync failed");
    }
    if let Some((attachment, disk)) = attached {
        clean_up(&disk, run).await;
        drop(attachment);
    }
    let mut body = if cancel.is_cancelled() {
        json!({"status":"aborted"})
    } else {
        body.unwrap_or_else(|e| json!({"status":"failed","error":api.http.masker.mask(&e.message)}))
    };
    if body["status"] == "done" && gate_kept.as_ref().is_some_and(|gate| gate.parked()) {
        body["awaitingAnswer"] = json!(true);
    }
    beat_stop.cancel();
    let _ = beat.await;
    if let Err(e) = api.call("complete", Some(&body)).await {
        tracing::warn!(status = e.status, "Could not complete run");
    }
}
