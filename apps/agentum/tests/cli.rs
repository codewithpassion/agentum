use std::process::Command;

fn command(temp: &tempfile::TempDir) -> Command {
    let mut command = Command::new(env!("CARGO_BIN_EXE_agentum"));
    command
        .env("AGENTUM_CONFIG_DIR", temp.path().join("config"))
        .env("AGENTUM_STATE_DIR", temp.path().join("state"))
        .env_remove("AGENTUM_ENROLL_CODE");
    command
}
#[test]
fn version_help_usage_and_service_exit_codes() {
    let temp = tempfile::tempdir().unwrap();
    for flag in ["version", "--version", "-v"] {
        let output = command(&temp).arg(flag).output().unwrap();
        assert!(output.status.success());
        assert!(
            String::from_utf8(output.stdout)
                .unwrap()
                .contains(agentum::VERSION)
        );
    }
    for args in [
        vec!["run", "--help"],
        vec!["service", "restart", "--help"],
        vec!["help", "enroll"],
    ] {
        let output = command(&temp).args(args).output().unwrap();
        assert!(output.status.success());
        assert!(
            String::from_utf8(output.stdout)
                .unwrap()
                .contains("Example:")
        );
    }
    assert_eq!(
        command(&temp)
            .args(["run", "--nonsense"])
            .output()
            .unwrap()
            .status
            .code(),
        Some(2)
    );
    let output = command(&temp)
        .args([
            "service",
            "install",
            "--system",
            "--instance",
            "rc-integration-uninstalled",
        ])
        .output()
        .unwrap();
    assert_eq!(output.status.code(), Some(4));
    let error = String::from_utf8(output.stderr).unwrap();
    assert!(error.starts_with("Problem: "));
    assert!(error.contains("Not enrolled"));
    assert!(error.contains("Why:"));
    assert!(error.contains("Fix:"));
}

#[test]
fn modes_and_symlinks_cannot_expose_credentials() {
    use agentum::{
        instance::{Config, Paths, RunAs},
        wire::MachineRole,
    };
    use std::{
        fs,
        os::unix::fs::{PermissionsExt, symlink},
    };
    let temp = tempfile::tempdir().unwrap();
    let paths = Paths::new(temp.path().join("config"), temp.path().join("state"), false);
    let config = Config::new(
        "machine".into(),
        "test".into(),
        "https://example.com".into(),
        vec![MachineRole::Computer],
        false,
        RunAs::Current,
    );
    paths.save("test", &config, "ag_mach_secret").unwrap();
    fs::set_permissions(
        paths.config("test").join("credential"),
        fs::Permissions::from_mode(0o644),
    )
    .unwrap();
    assert_eq!(paths.load("test").unwrap_err().code, 5);
    fs::remove_file(paths.config("test").join("credential")).unwrap();
    let outside = temp.path().join("outside");
    fs::write(&outside, "ag_mach_secret").unwrap();
    fs::set_permissions(&outside, fs::Permissions::from_mode(0o600)).unwrap();
    symlink(outside, paths.config("test").join("credential")).unwrap();
    assert_eq!(paths.load("test").unwrap_err().code, 5);
}

#[test]
fn run_as_and_computer_settings_are_a_stable_config_contract() {
    use agentum::{
        cli::{Cli, Command},
        instance::{Config, RunAs},
        wire::MachineRole,
    };
    use clap::Parser;
    for (run_as, single) in [
        (RunAs::Current, true),
        (RunAs::User("dom".into()), true),
        (RunAs::AgentUser, false),
    ] {
        let config = Config::new(
            "m".into(),
            "office".into(),
            "https://example.com".into(),
            vec![MachineRole::Computer],
            true,
            run_as,
        );
        assert_eq!(config.single_user, single);
        let json = serde_json::to_value(config).unwrap();
        let decoded: Config = serde_json::from_value(json).unwrap();
        assert_eq!(decoded.single_user, single);
        assert_eq!(decoded.computer.max_file_bytes, 256 << 20);
    }
    let cli = Cli::try_parse_from([
        "agentum",
        "run",
        "--desktop",
        "--workdir",
        "/work",
        "--read-only",
        "--allow-env",
        "LANG",
        "--allow-app",
        "chromium",
        "--allow-app",
        "Google Chrome",
        "--allow-headed",
        "--max-file-bytes",
        "42",
        "--audit-keep",
        "-1",
    ])
    .unwrap();
    let Command::Run(args) = cli.command else {
        panic!()
    };
    let mut settings = agentum::instance::ComputerConfig::default();
    settings.apply(&args.computer);
    assert_eq!(settings.max_file_bytes, 42);
    assert_eq!(settings.audit_keep, -1);
    assert!(settings.desktop && settings.read_only);
    assert_eq!(settings.allow_env, ["LANG"]);
    assert_eq!(settings.allow_apps, ["chromium", "Google Chrome"]);
    assert!(settings.allow_headed);
    assert!(
        agentum::instance::ComputerConfig::default()
            .allow_apps
            .is_empty()
    );
    assert!(!agentum::instance::ComputerConfig::default().allow_headed);
    assert!(Cli::try_parse_from(["agentum", "run", "--allow-app", "-x"]).is_err());
    let json = serde_json::to_value(&settings).unwrap();
    assert_eq!(json["workdir"], "/work");
}

#[test]
fn doctor_without_enrolment_reports_every_area_without_launching_claude() {
    let temp = tempfile::tempdir().unwrap();
    let output = command(&temp)
        .args(["doctor", "--instance", "rc-integration-uninstalled"])
        .output()
        .unwrap();
    assert_eq!(output.status.code(), Some(4));
    let text = String::from_utf8(output.stdout).unwrap();
    for area in [
        "instance:",
        "systemd:",
        "service:",
        "claude:",
        "computer:",
        "server:",
    ] {
        assert!(text.contains(area), "missing {area}: {text}");
    }
    assert!(text.contains("enroll"));
    assert!(!text.contains("enable-linger user"));
}

#[test]
fn doctor_without_enrollment_and_malformed_code() {
    let temp = tempfile::tempdir().unwrap();
    assert_eq!(
        command(&temp)
            .args(["doctor", "--instance", "rc-integration-uninstalled"])
            .output()
            .unwrap()
            .status
            .code(),
        Some(4)
    );
    let output = command(&temp)
        .args(["enroll", "--url", "http://127.0.0.1:1", "--code", "bad"])
        .output()
        .unwrap();
    assert_eq!(output.status.code(), Some(2));
    assert!(String::from_utf8_lossy(&output.stderr).contains("malformed"));
}

#[test]
fn all_help_entries_have_descriptions_and_examples() {
    use clap::CommandFactory;
    fn check(mut command: clap::Command) {
        for arg in command.get_arguments() {
            assert!(
                arg.get_help().is_some(),
                "{}: {}",
                command.get_name(),
                arg.get_id()
            );
        }
        assert!(command.render_help().to_string().contains("Example:"));
        for sub in command.get_subcommands() {
            if sub.get_name() != "help" {
                assert!(sub.get_about().is_some(), "{}", sub.get_name());
                check(sub.clone());
            }
        }
    }
    check(agentum::cli::Cli::command());
}

#[test]
fn rendered_problems_always_explain_the_specific_failure() {
    let temp = tempfile::tempdir().unwrap();
    for args in [
        vec!["status"],
        vec!["service", "restart"],
        vec!["enroll", "--url", "http://127.0.0.1:1", "--code", "bad"],
        vec!["run", "--nonsense"],
    ] {
        let output = command(&temp)
            .args(&args)
            .args(["--instance", "rc-integration-uninstalled"])
            .output()
            .unwrap();
        assert!(!output.status.success());
        let error = String::from_utf8(output.stderr).unwrap();
        assert!(error.contains("Why:"), "{error}");
        assert!(
            !error.contains("The command could not complete."),
            "{error}"
        );
        if args == ["status"] {
            assert!(
                error.contains("Why: No instance is enrolled on this machine for this user."),
                "{error}"
            );
        }
    }
}

#[test]
fn doctor_reports_saved_role_failure_once_and_exits_nonzero() {
    use agentum::{
        instance::{Config, Paths, RunAs, atomic_write},
        privilege::Problem,
        wire::MachineRole,
    };
    let temp = tempfile::tempdir().unwrap();
    let paths = Paths::new(temp.path().join("config"), temp.path().join("state"), false);
    let config = Config::new(
        "m".into(),
        "office".into(),
        "http://127.0.0.1:1".into(),
        vec![MachineRole::Computer],
        false,
        RunAs::Current,
    );
    paths.save("office", &config, "ag_mach_secret").unwrap();
    let reason = Problem::Revoked.explain("user", "office").to_string();
    atomic_write(
        &paths.state("office").join("connection-computer.json"),
        serde_json::to_string(&serde_json::json!({"status":"stopped", "reason":reason}))
            .unwrap()
            .as_bytes(),
    )
    .unwrap();
    let output = command(&temp)
        .args(["doctor", "--instance", "office"])
        .output()
        .unwrap();
    assert_eq!(output.status.code(), Some(5));
    let text = String::from_utf8(output.stdout).unwrap();
    assert!(
        text.contains("Problem: computer connection: Authenticate the machine"),
        "{text}"
    );
    assert!(
        text.contains("Why: the server rejected the credential"),
        "{text}"
    );
    assert!(text.contains("--instance office --replace"));
    assert!(!text.contains(": Problem:"));
    let summary = String::from_utf8(output.stderr).unwrap();
    let count = text
        .lines()
        .filter(|line| line.starts_with("Problem:"))
        .count();
    assert_eq!(
        summary.trim(),
        format!("Doctor found {count} problems. Apply the fixes above.")
    );
}

#[test]
fn installed_checks_the_unit_file_without_querying_systemd() {
    use agentum::instance::{Config, Paths, RunAs};
    let temp = tempfile::tempdir().unwrap();
    let paths = Paths::new(temp.path().join("config"), temp.path().join("state"), false);
    let config = Config::new(
        "m".into(),
        "office".into(),
        "http://127.0.0.1:1".into(),
        vec![agentum::wire::MachineRole::Computer],
        false,
        RunAs::Current,
    );
    paths.save("office", &config, "ag_mach_secret").unwrap();
    let bin = temp.path().join("bin");
    std::fs::create_dir(&bin).unwrap();
    let systemctl = bin.join("systemctl");
    std::fs::write(
        &systemctl,
        "#!/bin/sh\necho called >> \"$HOME/systemctl-called\"\nexit 3\n",
    )
    .unwrap();
    use std::os::unix::fs::PermissionsExt;
    std::fs::set_permissions(systemctl, std::fs::Permissions::from_mode(0o755)).unwrap();
    let unit = temp
        .path()
        .join(".config/systemd/user/agentum-office.service");
    std::fs::create_dir_all(unit.parent().unwrap()).unwrap();
    for present in [false, true, false] {
        if present {
            std::fs::write(&unit, "fake unit").unwrap();
        } else if unit.exists() {
            std::fs::remove_file(&unit).unwrap();
        }
        let output = command(&temp)
            .env("HOME", temp.path())
            .env("PATH", &bin)
            .args(["service", "installed", "--instance", "office"])
            .output()
            .unwrap();
        assert_eq!(output.status.code(), Some(if present { 0 } else { 1 }));
        assert!(output.stdout.is_empty());
        assert!(output.stderr.is_empty());
    }
    assert!(!temp.path().join("systemctl-called").exists());
    // A filesystem error must be distinguishable from an absent unit.
    std::os::unix::fs::symlink(&unit, &unit).unwrap();
    let output = command(&temp)
        .env("HOME", temp.path())
        .args(["service", "installed", "--instance", "office"])
        .output()
        .unwrap();
    assert_eq!(output.status.code(), Some(5));
    assert!(String::from_utf8_lossy(&output.stderr).contains("Cannot check unit file"));
}

#[test]
fn native_host_copies_frames_between_stdio_and_the_socket() {
    use std::io::{Read, Write};
    let temp = tempfile::tempdir_in("/tmp").unwrap();
    let dir = temp.path().join("state/box/browser");
    std::fs::create_dir_all(&dir).unwrap();
    let listener = std::os::unix::net::UnixListener::bind(dir.join("shared.sock")).unwrap();
    let mut host = command(&temp)
        .args([
            "native-host",
            "--instance",
            "box",
            "chrome-extension://gjioimfkmckplcahlbjoapdpjjehbllb/",
            "--parent-window=0",
        ])
        .stdin(std::process::Stdio::piped())
        .stdout(std::process::Stdio::piped())
        .spawn()
        .unwrap();
    let frame = |body: &[u8]| [&(body.len() as u32).to_le_bytes()[..], body].concat();
    let mut stdin = host.stdin.take().unwrap();
    stdin.write_all(&frame(b"{\"type\":\"hello\"}")).unwrap();
    let (mut socket, _) = listener.accept().unwrap();
    let mut got = vec![0; 20];
    socket.read_exact(&mut got).unwrap();
    assert_eq!(got, frame(b"{\"type\":\"hello\"}"));
    socket
        .write_all(&frame(b"{\"type\":\"challenge\"}"))
        .unwrap();
    drop(socket);
    let output = host.wait_with_output().unwrap();
    assert_eq!(output.stdout, frame(b"{\"type\":\"challenge\"}"));
    drop(stdin);
}
