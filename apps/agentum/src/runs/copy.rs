//! The working folder one agent's runs share on this machine (parallel runs, old PR.7).
//! Several runs of an agent work in one folder and one library copy at once. Each run
//! attaches while it works. The attachment gives it the lock that keeps the runs' setup
//! and library syncs apart, tells it whether it is alone, names the task folders of the
//! other runs, and shares one library watcher between them.
use std::{
    collections::HashMap,
    path::{Path, PathBuf},
    sync::{Arc, Mutex, Weak},
};
use tokio::sync::mpsc;

/// Every working folder with a run attached, by its path.
#[derive(Clone, Default)]
pub struct Copies {
    folders: Arc<Mutex<HashMap<PathBuf, Arc<Copy>>>>,
}
#[derive(Default)]
pub struct Copy {
    /// Held while a run prepares the folder and while it syncs the library copy.
    pub lock: Arc<tokio::sync::Mutex<()>>,
    attached: Mutex<Attached>,
    /// One watcher on `<folder>/library` for every run that watches it. It has its own
    /// lock because its callback takes `attached`: `attached` is never held while the
    /// watcher is made, started or dropped.
    watcher: Mutex<Option<notify::RecommendedWatcher>>,
}
#[derive(Default)]
struct Attached {
    runs: Vec<Member>,
}
struct Member {
    run: String,
    /// The run's task folder in the library, such as `agents/ada/tasks/<run>`.
    task_folder: String,
    wake: Option<mpsc::UnboundedSender<()>>,
}
/// A run's place in a working folder. Dropping it detaches the run.
pub struct Attachment {
    copies: Copies,
    folder: PathBuf,
    pub copy: Arc<Copy>,
    run: String,
}
impl Copies {
    /// Attaches `run` to the working folder at `folder`.
    pub fn attach(&self, folder: &Path, run: &str, task_folder: String) -> Attachment {
        let copy = self
            .folders
            .lock()
            .unwrap()
            .entry(folder.to_path_buf())
            .or_default()
            .clone();
        copy.attached.lock().unwrap().runs.push(Member {
            run: run.into(),
            task_folder,
            wake: None,
        });
        Attachment {
            copies: self.clone(),
            folder: folder.to_path_buf(),
            copy,
            run: run.into(),
        }
    }
}
impl Attachment {
    /// No other run works in the folder now.
    pub fn alone(&self) -> bool {
        self.copy
            .attached
            .lock()
            .unwrap()
            .runs
            .iter()
            .all(|member| member.run == self.run)
    }
    /// The task folders of the other runs working in the folder now. A run never sends
    /// them to the library: they hold another run's half-written files.
    pub fn others(&self) -> Vec<String> {
        self.copy.others(&self.run)
    }
    /// Wakes the returned receiver when a file under `library` changes, for the run
    /// whose task folder holds it, or the first attached run for a shared file. The
    /// folder has one watcher whatever the number of runs. None when it cannot watch.
    pub fn watch(&self, library: &Path) -> Option<mpsc::UnboundedReceiver<()>> {
        use notify::Watcher;
        let (send, receive) = mpsc::unbounded_channel();
        let mut watcher_slot = self.copy.watcher.lock().unwrap();
        if watcher_slot.is_none() {
            let copy = Arc::downgrade(&self.copy);
            let root = library.to_path_buf();
            let mut watcher =
                notify::recommended_watcher(move |event: notify::Result<notify::Event>| {
                    if let Ok(event) = event
                        && !matches!(event.kind, notify::EventKind::Access(_))
                    {
                        route(&copy, &root, &event.paths);
                    }
                })
                .ok()?;
            watcher
                .watch(library, notify::RecursiveMode::Recursive)
                .ok()?;
            *watcher_slot = Some(watcher);
        }
        let mut attached = self.copy.attached.lock().unwrap();
        let member = attached.runs.iter_mut().find(|m| m.run == self.run)?;
        member.wake = Some(send);
        Some(receive)
    }
}
impl Drop for Attachment {
    fn drop(&mut self) {
        let mut folders = self.copies.folders.lock().unwrap();
        let mut watcher = self.copy.watcher.lock().unwrap();
        let (empty, unwatched) = {
            let mut attached = self.copy.attached.lock().unwrap();
            attached.runs.retain(|member| member.run != self.run);
            (
                attached.runs.is_empty(),
                attached.runs.iter().all(|member| member.wake.is_none()),
            )
        };
        let stopped = if unwatched { watcher.take() } else { None };
        if empty {
            folders.remove(&self.folder);
        }
        drop(watcher);
        drop(folders);
        // Dropped with no lock held, because stopping waits for the watcher's thread.
        drop(stopped);
    }
}
impl Copy {
    /// The task folders of the runs in the folder other than `run`.
    pub fn others(&self, run: &str) -> Vec<String> {
        self.attached
            .lock()
            .unwrap()
            .runs
            .iter()
            .filter(|member| member.run != run)
            .map(|member| member.task_folder.clone())
            .collect()
    }
}
/// Sends each changed path to the run whose task folder holds it, or to the first
/// watching run for any other path. A run that has stopped listening (its work ended,
/// its final sync is still to come) passes a shared path on to the next run. A new
/// folder that holds task folders, such as `agents`, also wakes their runs: the watcher
/// may report only the folder and not the files written into it at once.
fn route(copy: &Weak<Copy>, library: &Path, paths: &[PathBuf]) {
    let Some(copy) = copy.upgrade() else {
        return;
    };
    let attached = copy.attached.lock().unwrap();
    let watching = attached
        .runs
        .iter()
        .filter_map(|m| m.wake.as_ref().map(|wake| (m, wake)))
        .collect::<Vec<_>>();
    for path in paths {
        let relative = path
            .strip_prefix(library)
            .ok()
            .and_then(Path::to_str)
            .unwrap_or("");
        if let Some((_, wake)) = watching
            .iter()
            .find(|(m, _)| inside(relative, &m.task_folder))
        {
            let _ = wake.send(());
        } else {
            for (member, wake) in &watching {
                if relative.is_empty() || inside(&member.task_folder, relative) {
                    let _ = wake.send(());
                }
            }
            let _ = watching.iter().find(|(_, wake)| wake.send(()).is_ok());
        }
    }
}
/// `path` is `folder` or lies under it.
pub fn inside(path: &str, folder: &str) -> bool {
    !folder.is_empty()
        && (path == folder
            || path
                .strip_prefix(folder)
                .is_some_and(|rest| rest.starts_with('/')))
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn a_run_is_alone_until_another_attaches_and_after_it_leaves() {
        let copies = Copies::default();
        let folder = Path::new("/work/A");
        let a = copies.attach(folder, "a", "agents/ada/tasks/a".into());
        assert!(a.alone());
        assert!(a.others().is_empty());
        let b = copies.attach(folder, "b", "agents/ada/tasks/b".into());
        assert!(!a.alone());
        assert_eq!(a.others(), vec!["agents/ada/tasks/b".to_owned()]);
        assert_eq!(b.others(), vec!["agents/ada/tasks/a".to_owned()]);
        // Both runs share one lock.
        assert!(Arc::ptr_eq(&a.copy.lock, &b.copy.lock));
        drop(b);
        assert!(a.alone());
        // Another folder is another copy.
        let other = copies.attach(Path::new("/work/B"), "c", "agents/bo/tasks/c".into());
        assert!(other.alone());
        assert!(!Arc::ptr_eq(&a.copy.lock, &other.copy.lock));
    }
    #[test]
    fn the_last_run_to_leave_forgets_the_folder() {
        let copies = Copies::default();
        let folder = Path::new("/work/A");
        let first = copies.attach(folder, "a", "t/a".into());
        let lock = first.copy.lock.clone();
        drop(first);
        assert!(copies.folders.lock().unwrap().is_empty());
        let again = copies.attach(folder, "b", "t/b".into());
        assert!(!Arc::ptr_eq(&lock, &again.copy.lock));
    }
    #[test]
    fn inside_matches_whole_segments() {
        assert!(inside("agents/ada/tasks/a", "agents/ada/tasks/a"));
        assert!(inside("agents/ada/tasks/a/out.md", "agents/ada/tasks/a"));
        assert!(!inside("agents/ada/tasks/ab/out.md", "agents/ada/tasks/a"));
        assert!(!inside("anything", ""));
    }
    async fn woke(receiver: &mut mpsc::UnboundedReceiver<()>) -> bool {
        tokio::time::timeout(std::time::Duration::from_secs(5), receiver.recv())
            .await
            .is_ok()
    }
    #[tokio::test]
    async fn one_watcher_wakes_the_run_that_owns_the_changed_task_folder() {
        let temp = tempfile::tempdir().unwrap();
        let library = temp.path().join("library");
        std::fs::create_dir_all(library.join("agents/ada/tasks/a")).unwrap();
        std::fs::create_dir_all(library.join("agents/ada/tasks/b")).unwrap();
        let copies = Copies::default();
        let a = copies.attach(temp.path(), "a", "agents/ada/tasks/a".into());
        let b = copies.attach(temp.path(), "b", "agents/ada/tasks/b".into());
        let mut wake_a = a.watch(&library).unwrap();
        let mut wake_b = b.watch(&library).unwrap();
        std::fs::write(library.join("agents/ada/tasks/b/out.md"), "b").unwrap();
        assert!(woke(&mut wake_b).await);
        // A shared path goes to the first run that watches.
        std::fs::write(library.join("agents/ada/notes.md"), "shared").unwrap();
        assert!(woke(&mut wake_a).await);
        // a stopped listening: a shared change goes on to b.
        drop(wake_a);
        std::fs::write(library.join("agents/ada/other.md"), "shared").unwrap();
        assert!(woke(&mut wake_b).await);
        drop(a);
        drop(b);
        assert!(copies.folders.lock().unwrap().is_empty());
    }
}
