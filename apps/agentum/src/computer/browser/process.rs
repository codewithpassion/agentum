use super::*;
use std::{
    os::{
        fd::{AsRawFd, OwnedFd},
        unix::fs::PermissionsExt,
    },
    process::Stdio,
};
use tokio::{
    io::{AsyncBufReadExt, AsyncWriteExt, BufReader},
    process::{Child, ChildStdin, ChildStdout, Command},
};

pub(super) const PLATFORM: &str = if cfg!(target_arch = "aarch64") {
    "linux-arm64"
} else {
    "linux64"
};
pub(super) fn binary(paths: &Paths) -> PathBuf {
    paths
        .state_root
        .join(format!("chromium-1248/chrome-{PLATFORM}/chrome"))
}

pub(super) fn sidecar(root: &Path) -> OpResult<PathBuf> {
    let embedded = include_bytes!(env!("SIDECAR_PATH"));
    if embedded.is_empty() {
        return Ok(std::env::current_exe()?.with_file_name("agentum-browser"));
    }
    let path = root.join(".sidecar");
    atomic_write(&path, embedded).map_err(|_| failed())?;
    fs::set_permissions(&path, fs::Permissions::from_mode(0o700))?;
    Ok(path)
}

// Both descriptors are CLOEXEC in the parent. Move above 4 before dup2 so
// neither destination can overwrite the source of the second duplication.
fn attach(cmd: &mut Command, a: &OwnedFd, b: &OwnedFd) {
    let (a, b) = (a.as_raw_fd(), b.as_raw_fd());
    // SAFETY: the caller keeps both pipes alive through spawn. Only async-signal-safe syscalls.
    unsafe {
        cmd.pre_exec(move || {
            use nix::libc::{F_DUPFD_CLOEXEC, dup2, fcntl};
            let x = fcntl(a, F_DUPFD_CLOEXEC, 5);
            let y = fcntl(b, F_DUPFD_CLOEXEC, 5);
            if x < 0 || y < 0 || dup2(x, 3) < 0 || dup2(y, 4) < 0 {
                return Err(std::io::Error::last_os_error());
            }
            Ok(())
        });
    }
}
pub(super) struct Live {
    pub display: crate::desktop::Desktop,
    pub policy: Vec<String>,
    pub(super) chrome: Option<Child>,
    side: Child,
    input: ChildStdin,
    output: BufReader<ChildStdout>,
}
impl Drop for Live {
    fn drop(&mut self) {
        if let Some(pid) = self.chrome.as_ref().and_then(Child::id) {
            super::super::kill_group(pid);
        }
        let _ = self.side.start_kill();
    }
}
impl Live {
    pub fn alive(&mut self) -> bool {
        self.side.try_wait().is_ok_and(|r| r.is_none())
            && self
                .chrome
                .as_mut()
                .is_some_and(|p| p.try_wait().is_ok_and(|r| r.is_none()))
    }
    async fn read(&mut self) -> OpResult<Value> {
        let mut line = String::new();
        self.output.read_line(&mut line).await?;
        let answer: Value = serde_json::from_str(&line).map_err(|_| failed())?;
        if answer.get("error").is_some() {
            return Err(failed());
        }
        Ok(answer)
    }
    async fn write(&mut self, v: &Value) -> OpResult<()> {
        let mut data = serde_json::to_vec(v).map_err(|_| failed())?;
        data.push(b'\n');
        self.input.write_all(&data).await?;
        Ok(())
    }
    pub async fn call(&mut self, v: &Value) -> OpResult<Value> {
        self.write(v).await?;
        self.read().await
    }
    pub async fn close(mut self) {
        let _ = tokio::time::timeout(Duration::from_secs(5), async {
            let _ = self.write(&json!({"op":"close"})).await;
            if let Some(c) = self.chrome.as_mut() {
                let _ = c.wait().await;
            }
        })
        .await;
    }
    pub async fn launch(
        chrome: &Path,
        side: &Path,
        profile: &Path,
        owner: &[String],
        policy: Vec<String>,
        verify: bool,
        #[cfg(test)] unsandboxed: bool,
    ) -> OpResult<Self> {
        preferences(profile)?;
        let display = (200..1200)
            .find(|i| !Path::new(&format!("/tmp/.X{i}-lock")).exists())
            .ok_or_else(failed)?;
        let desktop = crate::desktop::Desktop::start(profile, display, false)?;
        #[cfg(target_os = "linux")]
        let pipe = || nix::unistd::pipe2(nix::fcntl::OFlag::O_CLOEXEC).map_err(|_| failed());
        #[cfg(not(target_os = "linux"))]
        let pipe = || {
            use nix::fcntl::{FcntlArg, FdFlag, fcntl};
            let pair = nix::unistd::pipe().map_err(|_| failed())?;
            for fd in [&pair.0, &pair.1] {
                fcntl(fd, FcntlArg::F_SETFD(FdFlag::FD_CLOEXEC)).map_err(|_| failed())?;
            }
            Ok::<_, Fault>(pair)
        };
        let (read, write) = pipe()?;
        let (out, reply) = pipe()?;
        let mut cmd = Command::new(side);
        attach(&mut cmd, &write, &out);
        let mut child = cmd
            .env_clear()
            .current_dir(profile)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .kill_on_drop(true)
            .spawn()?;
        drop((write, out));
        let mut live = Self {
            input: child.stdin.take().unwrap(),
            output: BufReader::new(child.stdout.take().unwrap()),
            side: child,
            chrome: None,
            display: desktop,
            policy,
        };
        let port = live
            .call(&json!({"owner":owner,"policy":live.policy}))
            .await?;
        let proxy = port["proxy"]
            .as_str()
            .filter(|s| s.starts_with("http://127.0.0.1:"))
            .ok_or_else(failed)?;
        let mut cmd = Command::new(chrome);
        attach(&mut cmd, &read, &reply);
        #[cfg(test)]
        if unsandboxed {
            cmd.args([
                "--no-sandbox",
                "--no-proxy-server",
                "--host-resolver-rules=MAP fixture.example 127.0.0.1",
            ]);
        }
        cmd.env_clear()
            .env("HOME", profile)
            .envs(live.display.environment())
            .args([
                "--remote-debugging-pipe",
                "--password-store=basic",
                "--no-first-run",
                "--no-default-browser-check",
                "--disable-background-networking",
                "--disable-component-extensions-with-background-pages",
                "--site-per-process",
                "--disable-popup-blocking",
                "--disable-quic",
                "--proxy-bypass-list=<-loopback>",
                "--force-webrtc-ip-handling-policy=disable_non_proxied_udp",
                "--window-position=0,0",
                "--window-size=1280,800",
            ])
            .arg(format!("--proxy-server={proxy}"))
            .arg(format!("--user-data-dir={}", profile.display()));
        live.chrome = Some(
            cmd.process_group(0)
                .stdin(Stdio::null())
                .stderr(Stdio::null())
                .stdout(Stdio::null())
                .kill_on_drop(true)
                .spawn()?,
        );
        drop((read, reply));
        live.call(&json!({"op":if verify{"verify"}else{"start"}}))
            .await?;
        Ok(live)
    }
}

fn preferences(profile: &Path) -> OpResult<()> {
    private_dir(profile).map_err(|_| failed())?;
    let dir = profile.join("Default");
    fs::create_dir_all(&dir)?;
    let file = dir.join("Preferences");
    let mut prefs: Value = if file.exists() {
        serde_json::from_slice(&fs::read(&file)?).map_err(|_| failed())?
    } else {
        json!({})
    };
    if !prefs.is_object()
        || ["session", "profile"]
            .iter()
            .any(|key| !prefs[*key].is_null() && !prefs[*key].is_object())
    {
        return Err(failed());
    }
    prefs["session"]["restore_on_startup"] = json!(1);
    prefs["profile"]["exit_type"] = json!("Normal");
    atomic_write(&file, &serde_json::to_vec(&prefs).map_err(|_| failed())?).map_err(|_| failed())
}
