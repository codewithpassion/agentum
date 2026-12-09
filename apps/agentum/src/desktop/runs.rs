//! A display per run on the attached computer. The client owns allocation: the relay only names
//! the run. See `docs/v4/parallel-runs.md`, "Design (PR.12)".
use super::{
    Desktop,
    pool::{Pool, RunDisplay},
    profile, unavailable,
};
use crate::computer::OpResult;
use std::{
    fs,
    path::{Path, PathBuf},
    sync::Arc,
    time::Instant,
};

/// Run displays start this far above the base display, clear of the base displays that
/// instances on one host take from 90 up.
const RUN_DISPLAY_OFFSET: u16 = 100;
/// How many display numbers a launch looks through for a free one.
const RUN_DISPLAY_SPAN: u16 = 400;
/// The profile folder beside a display's Xauthority, where the packaged `chromium` wrapper looks.
const PROFILE: &str = "chromium-profile";

/// One run's display: X server, window manager, session bus and profile copy, in one folder.
pub struct RunDesktop {
    pub desktop: Desktop,
    dir: PathBuf,
    profile: PathBuf,
}

impl RunDesktop {
    /// The display's env, plus the profile for hosts without the packaged `chromium` wrapper.
    /// The wrapper finds the same folder from `XAUTHORITY`.
    pub fn environment(&self) -> Vec<(String, String)> {
        with_profile(self.desktop.environment(), &self.profile)
    }
}

/// Adds `--user-data-dir` to `CHROMIUM_FLAGS`, keeping the flags already there.
fn with_profile(mut environment: Vec<(String, String)>, profile: &Path) -> Vec<(String, String)> {
    let flag = format!("--user-data-dir={}", profile.display());
    match environment
        .iter_mut()
        .find(|(key, _)| key == "CHROMIUM_FLAGS")
    {
        Some((_, flags)) => {
            flags.push(' ');
            flags.push_str(&flag);
        }
        None => environment.push(("CHROMIUM_FLAGS".into(), flag)),
    }
    environment
}

impl RunDisplay for RunDesktop {
    fn release(&self) {
        // Browsers first: they run in their own sessions and would outlive the X server.
        profile::kill_users(&self.profile);
        self.desktop.stop();
        if let Err(error) = fs::remove_dir_all(&self.dir) {
            tracing::warn!(%error, dir = %self.dir.display(), "Cannot remove a run desktop");
        }
    }
}

/// The first display number above `base` with no X lock file or socket, so a display another
/// instance runs is never taken.
pub fn free_run_display(base: u16, tmp: &Path) -> Option<u16> {
    let first = base.saturating_add(RUN_DISPLAY_OFFSET);
    (first..first.saturating_add(RUN_DISPLAY_SPAN)).find(|n| {
        !tmp.join(format!(".X{n}-lock")).exists() && !tmp.join(format!(".X11-unix/X{n}")).exists()
    })
}

/// Ends what a client that stopped or crashed left in the run folders: browsers on their
/// profiles, then the folders.
fn sweep(dir: &Path) {
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        profile::kill_users(&path.join(PROFILE));
        if let Err(error) = fs::remove_dir_all(&path) {
            tracing::warn!(%error, dir = %path.display(), "Cannot remove a leftover run desktop");
        }
    }
}

pub struct RunDesktops {
    pool: Pool<RunDesktop>,
    /// `<state>/dr`: one folder per display number, short enough for the bus socket path.
    dir: PathBuf,
    base_display: u16,
    base_profile: PathBuf,
    agent_apps: bool,
}

impl RunDesktops {
    /// Up to `cap` run displays beside `base`. Sweeps what an earlier client left.
    pub fn new(state: &Path, base: &Desktop, cap: u16) -> Self {
        let dir = state.join("dr");
        sweep(&dir);
        Self {
            pool: Pool::new(cap.into()),
            dir,
            base_display: base.display,
            base_profile: base.dir.join(PROFILE),
            agent_apps: base.agent_apps,
        }
    }

    /// The run's display. Only an agent's desktop op passes `create`.
    pub fn get(&self, run_id: &str, create: bool) -> OpResult<Option<Arc<RunDesktop>>> {
        self.pool
            .get(run_id, create, Instant::now(), || self.launch())
    }

    pub fn release(&self, run_id: &str) -> bool {
        self.pool.release(run_id)
    }

    pub fn all(&self) -> Vec<Arc<RunDesktop>> {
        self.pool.all()
    }

    pub fn stop(&self) {
        self.pool.stop_all();
    }

    fn launch(&self) -> OpResult<RunDesktop> {
        let number = free_run_display(self.base_display, Path::new("/tmp"))
            .ok_or_else(|| unavailable("no X display number is free for a run desktop"))?;
        let dir = self.dir.join(number.to_string());
        let _ = fs::remove_dir_all(&dir);
        crate::instance::private_dir(&dir).map_err(|e| unavailable(e.to_string()))?;
        let desktop = match Desktop::launch_run(dir.clone(), number, self.agent_apps) {
            Ok(desktop) => desktop,
            Err(error) => {
                let _ = fs::remove_dir_all(&dir);
                return Err(error);
            }
        };
        let profile = dir.join(PROFILE);
        match profile::copy_base(&self.base_profile, &profile) {
            Ok(profile::ProfileCopy::BaseOpen) => tracing::warn!(
                x_display = number,
                "The base browser is open, so this run's desktop starts with no logins"
            ),
            Ok(_) => {}
            Err(error) => tracing::warn!(
                %error,
                x_display = number,
                "Cannot copy the base browser profile; this run's desktop starts with no logins"
            ),
        }
        Ok(RunDesktop {
            desktop,
            dir,
            profile,
        })
    }
}

/// Run displays beside a base desktop with no X server, for tests that must not launch one.
#[cfg(test)]
pub(crate) fn for_test(state: &Path) -> RunDesktops {
    RunDesktops::new(state, &Desktop::for_test(&state.join("desktop")), 4)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_run_display_skips_numbers_with_a_lock_or_a_socket() {
        let tmp = tempfile::tempdir().unwrap();
        assert_eq!(free_run_display(90, tmp.path()), Some(190));
        fs::write(tmp.path().join(".X190-lock"), "1").unwrap();
        fs::create_dir_all(tmp.path().join(".X11-unix")).unwrap();
        fs::write(tmp.path().join(".X11-unix/X191"), "").unwrap();
        assert_eq!(free_run_display(90, tmp.path()), Some(192));
    }

    #[test]
    fn the_profile_flag_joins_the_flags_already_set() {
        let profile = Path::new("/s/dr/190/chromium-profile");
        assert_eq!(
            with_profile(vec![("DISPLAY".into(), ":190".into())], profile),
            vec![
                ("DISPLAY".into(), ":190".into()),
                (
                    "CHROMIUM_FLAGS".into(),
                    "--user-data-dir=/s/dr/190/chromium-profile".into()
                ),
            ]
        );
        assert_eq!(
            with_profile(
                vec![(
                    "CHROMIUM_FLAGS".into(),
                    "--force-renderer-accessibility".into()
                )],
                profile
            ),
            vec![(
                "CHROMIUM_FLAGS".into(),
                "--force-renderer-accessibility --user-data-dir=/s/dr/190/chromium-profile".into()
            )]
        );
    }

    #[test]
    fn the_bus_address_of_a_run_display_is_no_longer_than_the_base_one() {
        let state = Path::new("/var/lib/agentum/instances/office/state");
        let base = state.join("desktop/bus");
        // The highest number a launch looks at, above the first base display.
        let highest = 90 + RUN_DISPLAY_OFFSET + RUN_DISPLAY_SPAN;
        let run = state.join(format!("dr/{highest}/bus"));
        assert!(run.as_os_str().len() <= base.as_os_str().len());
    }

    #[test]
    fn the_sweep_removes_leftover_run_folders() {
        let state = tempfile::tempdir().unwrap();
        let leftover = state.path().join("dr/190/chromium-profile/Default");
        fs::create_dir_all(&leftover).unwrap();
        sweep(&state.path().join("dr"));
        assert!(!state.path().join("dr/190").exists());
        // A missing folder is nothing to sweep.
        sweep(&state.path().join("missing"));
    }
}
