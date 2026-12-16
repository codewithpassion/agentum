use super::*;
use crate::Error;
use std::io::Write;
use std::process::{Command, Stdio};
pub async fn setup(paths: &Paths) -> crate::Result<()> {
    if !cfg!(all(
        target_os = "linux",
        any(target_arch = "x86_64", target_arch = "aarch64")
    )) {
        return Err(Error::new(
            5,
            "Pinned Chrome for Testing requires Linux x64 or arm64",
        ));
    }
    paths.prepare_state_root()?;
    let chrome = process::binary(paths);
    let install = || {
        Error::new(
            5,
            "Could not install Chromium 1248. Check connectivity, permissions and unzip.",
        )
    };
    if !chrome.is_file() {
        let tmp = tempfile::tempdir_in(&paths.state_root).map_err(|_| install())?;
        let zip = tmp.path().join("chrome.zip");
        let platform = process::PLATFORM;
        let archive = format!(
            "https://storage.googleapis.com/chrome-for-testing-public/156.0.8078.4/{platform}/chrome-{platform}.zip"
        );
        let mut response = reqwest::get(archive)
            .await
            .and_then(|r| r.error_for_status())
            .map_err(|_| install())?;
        let mut file = fs::File::create(&zip).map_err(|_| install())?;
        while let Some(chunk) = response.chunk().await.map_err(|_| install())? {
            file.write_all(&chunk).map_err(|_| install())?;
        }
        let dir = tmp.path().join("chromium");
        if !Command::new("unzip")
            .arg("-q")
            .arg(zip)
            .arg("-d")
            .arg(&dir)
            .status()
            .is_ok_and(|s| s.success())
        {
            return Err(install());
        }
        fs::rename(dir, paths.state_root.join("chromium-1248")).map_err(|_| install())?;
    }
    let os = fs::read_to_string("/etc/os-release").unwrap_or_default();
    if os.contains("ID=ubuntu") && os.contains("24.04") {
        let fail = || Error::new(5, "Failed to install AppArmor profile for private Chromium");
        let path = chrome.canonicalize().map_err(|_| fail())?;
        let path = path
            .to_str()
            .filter(|s| {
                s.bytes()
                    .all(|c| c.is_ascii_alphanumeric() || b"/-._ ".contains(&c))
            })
            .ok_or_else(fail)?;
        let name = format!(
            "agentum-chromium-{}",
            &hex::encode(Sha256::digest(path))[..16]
        );
        let profile = format!(
            "abi <abi/4.0>,\ninclude <tunables/global>\nprofile {name} \"{path}\" flags=(unconfined) {{\n userns,\n}}\n"
        );
        let file = format!("/etc/apparmor.d/{name}");
        eprintln!("Install Chromium user namespace AppArmor profile with sudo for {path}");
        let mut child = Command::new("sudo")
            .args(["tee", &file])
            .stdin(Stdio::piped())
            .stdout(Stdio::null())
            .spawn()
            .map_err(|_| fail())?;
        child
            .stdin
            .take()
            .unwrap()
            .write_all(profile.as_bytes())
            .map_err(|_| fail())?;
        if !child.wait().is_ok_and(|s| s.success())
            || !Command::new("sudo")
                .args(["apparmor_parser", "-r", &file])
                .status()
                .is_ok_and(|s| s.success())
        {
            return Err(fail());
        }
    }
    Ok(())
}
