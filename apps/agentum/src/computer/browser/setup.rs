use super::*;
use crate::Error;
use std::io::Write;
use std::process::{Command, Stdio};
/// SHA-256 of each Chrome for Testing 156.0.8078.4 archive, from sha256sum of
/// the files downloaded on 17 Dec 2026. A new revision needs new pins.
fn pin(platform: &str) -> Option<&'static str> {
    match platform {
        "linux64" => Some("43fd31766c7533a02dda2ded5ad50c2f861cd5400be7509c0abad71129f79d79"),
        "linux-arm64" => Some("910a12fff6170202195f72ef3d353801c7063d301ab80b1f51b77d791fda60ce"),
        _ => None,
    }
}
/// Whether a downloaded archive's digest is the pinned one for its platform.
fn pinned(platform: &str, digest: &[u8]) -> bool {
    pin(platform).is_some_and(|p| hex::encode(digest) == p)
}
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
        let mut digest = Sha256::new();
        while let Some(chunk) = response.chunk().await.map_err(|_| install())? {
            digest.update(&chunk);
            file.write_all(&chunk).map_err(|_| install())?;
        }
        if !pinned(platform, &digest.finalize()) {
            return Err(Error::new(
                5,
                "Downloaded Chromium archive does not match its pinned SHA-256. Not installed.",
            ));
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

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn archive_pin() {
        let digest = Sha256::digest(b"abc");
        assert!(!pinned("linux64", &digest));
        assert!(!pinned("mac-arm64", &digest));
        for platform in ["linux64", "linux-arm64"] {
            let pin = hex::decode(pin(platform).unwrap()).unwrap();
            assert_eq!(pin.len(), 32);
            assert!(pinned(platform, &pin));
            let mut flipped = pin.clone();
            flipped[31] ^= 1;
            assert!(!pinned(platform, &flipped));
        }
        assert!(!pinned(
            "linux-arm64",
            &hex::decode(pin("linux64").unwrap()).unwrap()
        ));
        assert!(pin(process::PLATFORM).is_some());
    }
}
