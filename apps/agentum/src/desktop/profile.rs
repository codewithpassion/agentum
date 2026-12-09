//! Chromium profiles for run displays: a copy of the persistent base profile per run, and the
//! cleanup that ends every browser on a run's profile.
use std::{
    fs, io,
    path::{Path, PathBuf},
    time::{Duration, Instant},
};

/// What a run's profile copy holds: the logins and site data, not caches or history.
const COPY_FILES: &[&str] = &[
    "Local State",
    "Default/Preferences",
    "Default/Network/Cookies",
    "Default/Network/Cookies-journal",
    "Default/Network/Cookies-wal",
    // Before Chromium 96 the cookie store sat at the top of the profile.
    "Default/Cookies",
    "Default/Cookies-journal",
    "Default/Cookies-wal",
];
const COPY_DIRS: &[&str] = &[
    "Default/IndexedDB",
    "Default/Local Storage",
    "Default/Session Storage",
];
/// Chromium's own profile lock: a symlink to `<hostname>-<pid>`.
const LOCK: &str = "SingletonLock";

#[derive(Debug, PartialEq, Eq)]
pub enum ProfileCopy {
    /// The run's profile starts from the base profile's logins.
    Copied,
    /// There is no base profile yet: the run starts with an empty one.
    NoBase,
    /// A browser has the base profile open, so its files are changing: the run starts empty.
    BaseOpen,
}

/// Holds the base profile's lock while the copy runs, and gives it back.
struct Claim {
    path: PathBuf,
    target: String,
}
impl Drop for Claim {
    fn drop(&mut self) {
        if fs::read_link(&self.path).is_ok_and(|t| t.to_string_lossy() == self.target) {
            let _ = fs::remove_file(&self.path);
        }
    }
}

fn hostname() -> String {
    nix::unistd::gethostname()
        .map(|h| h.to_string_lossy().into_owned())
        .unwrap_or_default()
}

/// Whether a lock target names a live process on this host. A lock from another host, or from a
/// process that is gone, is stale: a recreated container gets a new hostname on the same volume.
fn lock_is_live(target: &str, host: &str) -> bool {
    let Some((owner, pid)) = target.rsplit_once('-') else {
        return false;
    };
    let Ok(pid) = pid.parse::<i32>() else {
        return false;
    };
    owner == host
        && pid > 0
        && matches!(
            nix::sys::signal::kill(nix::unistd::Pid::from_raw(pid), None),
            Ok(()) | Err(nix::errno::Errno::EPERM)
        )
}

/// Claims the base profile with Chromium's own lock for the copy. A live lock means a browser has
/// the profile open, which this reads from the lock itself instead of a racy pgrep. The claim
/// does not keep out a browser that starts during the copy: the packaged wrapper deletes a lock
/// no Chromium uses, and Chromium may treat a non-Chromium holder as stale.
fn claim(base: &Path) -> io::Result<Option<Claim>> {
    let host = hostname();
    let target = format!("{host}-{}", std::process::id());
    let path = base.join(LOCK);
    for _ in 0..2 {
        match std::os::unix::fs::symlink(&target, &path) {
            Ok(()) => return Ok(Some(Claim { path, target })),
            Err(e) if e.kind() == io::ErrorKind::AlreadyExists => {
                let held = fs::read_link(&path)?.to_string_lossy().into_owned();
                if lock_is_live(&held, &host) {
                    return Ok(None);
                }
                fs::remove_file(&path)?;
            }
            Err(e) => return Err(e),
        }
    }
    Ok(None)
}

fn copy_tree(from: &Path, to: &Path) -> io::Result<()> {
    crate::computer::ensure_directory(to)?;
    for entry in fs::read_dir(from)? {
        let entry = entry?;
        let kind = entry.file_type()?;
        let target = to.join(entry.file_name());
        // Symlinks are left out: a profile holds none worth following.
        if kind.is_dir() {
            copy_tree(&entry.path(), &target)?;
        } else if kind.is_file() {
            fs::copy(entry.path(), target)?;
        }
    }
    Ok(())
}

/// Copies the logins of the base profile into `dest`, a new profile for one run. Nothing is
/// promoted back: what the run's browser changes ends with the run.
pub fn copy_base(base: &Path, dest: &Path) -> io::Result<ProfileCopy> {
    crate::computer::ensure_directory(dest)?;
    if !base.is_dir() {
        return Ok(ProfileCopy::NoBase);
    }
    let Some(_claim) = claim(base)? else {
        return Ok(ProfileCopy::BaseOpen);
    };
    for file in COPY_FILES {
        let from = base.join(file);
        if from.is_file() {
            let to = dest.join(file);
            if let Some(parent) = to.parent() {
                crate::computer::ensure_directory(parent)?;
            }
            fs::copy(&from, &to)?;
        }
    }
    for dir in COPY_DIRS {
        let from = base.join(dir);
        if from.is_dir() {
            copy_tree(&from, &dest.join(dir))?;
        }
    }
    Ok(ProfileCopy::Copied)
}

/// Whether a NUL-separated command line passes exactly `--user-data-dir=<profile>`. A prefix is
/// not enough: the profile of display 9 must not match the profile of display 91.
pub fn uses_profile(cmdline: &[u8], profile: &Path) -> bool {
    let wanted = format!("--user-data-dir={}", profile.display());
    cmdline
        .split(|byte| *byte == 0)
        .any(|arg| arg == wanted.as_bytes())
}

/// The processes whose command line names `profile`, read from a `/proc`-like folder.
pub fn processes_using(proc_root: &Path, profile: &Path) -> Vec<i32> {
    let Ok(entries) = fs::read_dir(proc_root) else {
        return vec![];
    };
    entries
        .flatten()
        .filter_map(|entry| entry.file_name().to_str()?.parse::<i32>().ok())
        .filter(|pid| *pid > 1 && *pid != std::process::id() as i32)
        .filter(|pid| {
            fs::read(proc_root.join(pid.to_string()).join("cmdline"))
                .is_ok_and(|cmdline| uses_profile(&cmdline, profile))
        })
        .collect()
}

/// Ends every browser on `profile`. A command's children run in their own session and outlive
/// the X server, so they are found by the profile they hold, not by process group.
pub fn kill_users(profile: &Path) {
    use nix::{sys::signal, unistd::Pid};
    let proc_root = Path::new("/proc");
    let pids = processes_using(proc_root, profile);
    for pid in &pids {
        let _ = signal::kill(Pid::from_raw(*pid), signal::Signal::SIGTERM);
    }
    let deadline = Instant::now() + Duration::from_secs(3);
    while Instant::now() < deadline && !processes_using(proc_root, profile).is_empty() {
        std::thread::sleep(Duration::from_millis(50));
    }
    for pid in processes_using(proc_root, profile) {
        let _ = signal::kill(Pid::from_raw(pid), signal::Signal::SIGKILL);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::process::{CommandExt, ExitStatusExt};

    fn write(path: &Path, bytes: &[u8]) {
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(path, bytes).unwrap();
    }

    #[test]
    fn the_copy_takes_cookies_with_their_wal_and_the_site_storage() {
        let dir = tempfile::tempdir().unwrap();
        let base = dir.path().join("base");
        for (file, body) in [
            ("Local State", "key"),
            ("Default/Preferences", "{}"),
            ("Default/Network/Cookies", "db"),
            ("Default/Network/Cookies-wal", "wal"),
            ("Default/Network/Cookies-journal", "journal"),
            (
                "Default/IndexedDB/https_mail.example_0.indexeddb.leveldb/000003.log",
                "idb",
            ),
            ("Default/Session Storage/CURRENT", "session"),
            ("Default/Local Storage/leveldb/CURRENT", "local"),
            ("Default/Cache/Cache_Data/data_0", "cache"),
            ("Default/History", "history"),
        ] {
            write(&base.join(file), body.as_bytes());
        }
        let dest = dir.path().join("run/chromium-profile");

        assert_eq!(copy_base(&base, &dest).unwrap(), ProfileCopy::Copied);

        for (file, body) in [
            ("Local State", "key"),
            ("Default/Network/Cookies", "db"),
            ("Default/Network/Cookies-wal", "wal"),
            ("Default/Network/Cookies-journal", "journal"),
            (
                "Default/IndexedDB/https_mail.example_0.indexeddb.leveldb/000003.log",
                "idb",
            ),
            ("Default/Session Storage/CURRENT", "session"),
            ("Default/Local Storage/leveldb/CURRENT", "local"),
        ] {
            assert_eq!(fs::read_to_string(dest.join(file)).unwrap(), body, "{file}");
        }
        assert!(!dest.join("Default/Cache").exists());
        assert!(!dest.join("Default/History").exists());
        // The claim is given back, so the base browser can open its profile again.
        assert!(fs::symlink_metadata(base.join(LOCK)).is_err());
    }

    #[test]
    fn a_base_browser_holding_the_lock_leaves_the_run_with_an_empty_profile() {
        let dir = tempfile::tempdir().unwrap();
        let base = dir.path().join("base");
        write(&base.join("Default/Network/Cookies"), b"db");
        let live = format!("{}-{}", hostname(), std::process::id());
        std::os::unix::fs::symlink(&live, base.join(LOCK)).unwrap();
        let dest = dir.path().join("run");

        assert_eq!(copy_base(&base, &dest).unwrap(), ProfileCopy::BaseOpen);
        assert!(!dest.join("Default/Network/Cookies").exists());
        // The browser's lock is left alone.
        assert_eq!(
            fs::read_link(base.join(LOCK)).unwrap().to_string_lossy(),
            live
        );
    }

    #[test]
    fn a_stale_lock_is_replaced_and_the_copy_runs() {
        let dir = tempfile::tempdir().unwrap();
        let base = dir.path().join("base");
        write(&base.join("Default/Network/Cookies"), b"db");
        for stale in ["other-host-1", &format!("{}-999999999", hostname())] {
            std::os::unix::fs::symlink(stale, base.join(LOCK)).unwrap();
            let dest = dir.path().join(format!("run-{}", stale.len()));
            assert_eq!(copy_base(&base, &dest).unwrap(), ProfileCopy::Copied);
            assert!(dest.join("Default/Network/Cookies").exists());
            assert!(fs::symlink_metadata(base.join(LOCK)).is_err());
        }
    }

    #[test]
    fn no_base_profile_starts_the_run_empty() {
        let dir = tempfile::tempdir().unwrap();
        let dest = dir.path().join("run");
        assert_eq!(
            copy_base(&dir.path().join("missing"), &dest).unwrap(),
            ProfileCopy::NoBase
        );
        assert!(dest.is_dir());
    }

    #[test]
    fn the_profile_match_is_exact() {
        let profile = Path::new("/state/dr/9/chromium-profile");
        let cmd = |arg: &str| format!("chromium\0--no-first-run\0{arg}\0").into_bytes();
        assert!(uses_profile(
            &cmd("--user-data-dir=/state/dr/9/chromium-profile"),
            profile
        ));
        assert!(!uses_profile(
            &cmd("--user-data-dir=/state/dr/91/chromium-profile"),
            profile
        ));
        assert!(!uses_profile(
            &cmd("--user-data-dir=/state/dr/9/chromium-profile2"),
            profile
        ));
        assert!(!uses_profile(&cmd("/state/dr/9/chromium-profile"), profile));
    }

    #[test]
    fn processes_are_found_by_profile_in_a_proc_folder() {
        let dir = tempfile::tempdir().unwrap();
        let profile = Path::new("/p/9");
        write(
            &dir.path().join("100/cmdline"),
            b"chromium\0--user-data-dir=/p/9\0",
        );
        write(
            &dir.path().join("101/cmdline"),
            b"chromium\0--user-data-dir=/p/91\0",
        );
        write(&dir.path().join("self/cmdline"), b"--user-data-dir=/p/9\0");
        assert_eq!(processes_using(dir.path(), profile), vec![100]);
    }

    #[test]
    fn kill_users_ends_a_process_that_holds_the_profile() {
        let dir = tempfile::tempdir().unwrap();
        let profile = dir.path().join("chromium-profile");
        // A shell that keeps running, with the profile flag on its own command line.
        let mut child = std::process::Command::new("sh")
            .args(["-c", "sleep 30; :", "sh"])
            .arg(format!("--user-data-dir={}", profile.display()))
            .process_group(0)
            .spawn()
            .unwrap();
        let pid = child.id();
        let deadline = Instant::now() + Duration::from_secs(5);
        while !processes_using(Path::new("/proc"), &profile).contains(&(pid as i32)) {
            assert!(Instant::now() < deadline, "the process never showed up");
            std::thread::sleep(Duration::from_millis(10));
        }

        kill_users(&profile);

        assert!(child.wait().unwrap().signal().is_some());
        // The shell's sleep is in its process group; end it too.
        crate::computer::kill_group(pid);
    }
}
