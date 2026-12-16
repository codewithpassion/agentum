//! Chrome native messaging: the host Chrome starts, and its manifest.
use super::shared::frames::{FRAME_MAX, read, write};
use crate::instance::{Paths, atomic_write, private_dir};
use serde_json::json;
use std::{
    io,
    path::{Path, PathBuf},
};
use tokio::io::{AsyncRead, AsyncWrite};

/// The ID Chrome derives from the `key` in apps/browser-extension's manifest.
pub const EXTENSION_ID: &str = "gjioimfkmckplcahlbjoapdpjjehbllb";
pub const HOST_NAME: &str = "io.agentum.browser";

pub fn extension_origin() -> String {
    format!("chrome-extension://{EXTENSION_ID}/")
}
fn hosts_dir() -> Option<PathBuf> {
    if let Some(dir) = std::env::var_os("AGENTUM_NATIVE_HOSTS_DIR") {
        return Some(dir.into());
    }
    let home = PathBuf::from(std::env::var_os("HOME")?);
    Some(if cfg!(target_os = "macos") {
        home.join("Library/Application Support/Google/Chrome/NativeMessagingHosts")
    } else {
        home.join(".config/google-chrome/NativeMessagingHosts")
    })
}
fn quote(s: &str) -> String {
    format!("'{}'", s.replace('\'', r"'\''"))
}
/// Chrome starts the host with its own environment, so the wrapper names the state root.
fn wrapper(exe: &Path, state_root: &Path, name: &str) -> String {
    format!(
        "#!/bin/sh\nexec env AGENTUM_STATE_DIR={} {} native-host --instance {} \"$@\"\n",
        quote(&state_root.to_string_lossy()),
        quote(&exe.to_string_lossy()),
        quote(name)
    )
}
/// Writes the instance's wrapper script and Chrome's manifest pointing at it.
pub fn install(paths: &Paths, name: &str, exe: &Path, dir: Option<&Path>) -> io::Result<PathBuf> {
    use std::os::unix::fs::PermissionsExt;
    let fail = |e: crate::Error| io::Error::other(e.message);
    let root = paths.state(name).join("browser").join(".shared");
    private_dir(&root).map_err(fail)?;
    let script = root.join("native-host");
    atomic_write(&script, wrapper(exe, &paths.state_root, name).as_bytes()).map_err(fail)?;
    std::fs::set_permissions(&script, std::fs::Permissions::from_mode(0o700))?;
    let dir = dir
        .map(Path::to_path_buf)
        .or_else(hosts_dir)
        .ok_or_else(|| io::Error::other("HOME is not set"))?;
    std::fs::create_dir_all(&dir)?;
    let manifest = json!({"name":HOST_NAME,"description":"Agentum shared tab","path":script,"type":"stdio","allowed_origins":[extension_origin()]});
    let file = dir.join(format!("{HOST_NAME}.json"));
    let text = serde_json::to_vec_pretty(&manifest).map_err(io::Error::other)?;
    atomic_write(&file, &text).map_err(fail)?;
    std::fs::set_permissions(&file, std::fs::Permissions::from_mode(0o644))?;
    Ok(file)
}
/// Copies frames unchanged until the reader closes.
async fn pump<R: AsyncRead + Unpin, W: AsyncWrite + Unpin>(
    mut r: R,
    mut w: W,
    cap: usize,
) -> io::Result<()> {
    while let Some(frame) = read(&mut r, cap).await? {
        write(&mut w, &frame, cap).await?;
    }
    Ok(())
}
async fn bridge<S: AsyncRead + AsyncWrite>(
    chrome_in: impl AsyncRead + Unpin,
    chrome_out: impl AsyncWrite + Unpin,
    socket: S,
) -> io::Result<()> {
    let (from_daemon, to_daemon) = tokio::io::split(socket);
    tokio::select! {
        r = pump(chrome_in, to_daemon, FRAME_MAX) => r,
        r = pump(from_daemon, chrome_out, FRAME_MAX) => r,
    }
}
/// `agentum native-host`: Chrome's end of the link to the daemon's socket.
pub async fn run(name: &str, origin: &str) -> crate::Result<()> {
    if origin != extension_origin() {
        return Err(crate::Error::new(
            2,
            "Native host refused: unknown extension",
        ));
    }
    let socket = Paths::discover(false)
        .state(name)
        .join("browser")
        .join("shared.sock");
    let stream = tokio::net::UnixStream::connect(&socket)
        .await
        .map_err(|e| crate::Error::new(5, format!("Cannot reach the agentum daemon: {e}")))?;
    bridge(tokio::io::stdin(), tokio::io::stdout(), stream)
        .await
        .map_err(|e| crate::Error::new(1, e.to_string()))
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::AsyncWriteExt;
    #[test]
    fn extension_id_matches_key() {
        assert_eq!(EXTENSION_ID.len(), 32);
        assert!(EXTENSION_ID.bytes().all(|c| (b'a'..=b'p').contains(&c)));
        assert_eq!(quote("it's"), r"'it'\''s'");
    }
    #[test]
    fn manifest_and_wrapper() {
        use std::os::unix::fs::PermissionsExt;
        let tmp = tempfile::tempdir().unwrap();
        let paths = Paths::new(tmp.path().join("c"), tmp.path().join("s"), false);
        let hosts = tmp.path().join("hosts");
        let file = install(&paths, "office", Path::new("/opt/agentum"), Some(&hosts)).unwrap();
        assert_eq!(file, hosts.join("io.agentum.browser.json"));
        let m: serde_json::Value = serde_json::from_slice(&std::fs::read(&file).unwrap()).unwrap();
        assert_eq!(m["allowed_origins"], json!([extension_origin()]));
        assert_eq!(m["type"], "stdio");
        let script = PathBuf::from(m["path"].as_str().unwrap());
        assert_eq!(
            std::fs::metadata(&script).unwrap().permissions().mode() & 0o777,
            0o700
        );
        let text = std::fs::read_to_string(script).unwrap();
        assert!(text.contains("'/opt/agentum' native-host --instance 'office' \"$@\""));
        assert!(text.contains(&format!(
            "AGENTUM_STATE_DIR='{}'",
            tmp.path().join("s").display()
        )));
        // The wrapper runs: /bin/echo stands in for agentum.
        let file = install(&paths, "it's", Path::new("/bin/echo"), Some(&hosts)).unwrap();
        let m: serde_json::Value = serde_json::from_slice(&std::fs::read(&file).unwrap()).unwrap();
        let out = std::process::Command::new(m["path"].as_str().unwrap())
            .arg("chrome-extension://x/")
            .output()
            .unwrap();
        assert_eq!(
            String::from_utf8_lossy(&out.stdout),
            "native-host --instance it's chrome-extension://x/\n"
        );
    }
    #[tokio::test]
    async fn host_copies_frames_both_ways() {
        let (mut chrome, chrome_side) = tokio::io::duplex(1 << 22);
        let (socket, mut daemon) = tokio::io::duplex(1 << 22);
        let (cin, cout) = tokio::io::split(chrome_side);
        let host = tokio::spawn(bridge(cin, cout, socket));
        write(&mut chrome, b"{\"type\":\"hello\"}", FRAME_MAX)
            .await
            .unwrap();
        assert_eq!(
            read(&mut daemon, FRAME_MAX).await.unwrap().unwrap(),
            b"{\"type\":\"hello\"}"
        );
        write(&mut daemon, b"{\"type\":\"challenge\"}", FRAME_MAX)
            .await
            .unwrap();
        assert_eq!(
            read(&mut chrome, FRAME_MAX).await.unwrap().unwrap(),
            b"{\"type\":\"challenge\"}"
        );
        // A frame over 1 MiB toward Chrome ends the host.
        daemon
            .write_all(&((FRAME_MAX + 1) as u32).to_le_bytes())
            .await
            .unwrap();
        assert!(host.await.unwrap().is_err());
    }
}
