//! CLI behaviour: registration, doctor reporting and clean uninstall.
//!
//! Every run uses an isolated HOME so the test never touches a developer's real
//! browser profile. The assertions follow whatever browser is installed on the
//! machine: with a browser present the registration must round-trip, and with
//! none present the command must explain the situation instead of failing
//! silently.
use std::path::PathBuf;
use std::process::Command;

use serde_json::Value;

const EXTENSION_ID: &str = "abcdefghijklmnopabcdefghijklmnop";

fn home() -> PathBuf {
    let base = if cfg!(unix) {
        PathBuf::from("/tmp")
    } else {
        std::env::temp_dir()
    };
    base.join(format!("cospace-cli-{}", std::process::id()))
}

fn run(home: &PathBuf, args: &[&str]) -> std::process::Output {
    Command::new(env!("CARGO_BIN_EXE_cospace-companion"))
        .args(args)
        .env("HOME", home)
        .env("USERPROFILE", home)
        .env("XDG_CONFIG_HOME", home.join(".config"))
        .env_remove("COSPACE_BROWSER_PROFILE")
        .output()
        .expect("run companion")
}

#[cfg(unix)]
#[test]
fn registering_another_browser_preserves_existing_origins() {
    let home = home().with_file_name(format!("cospace-cli-origins-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&home);
    #[cfg(target_os = "macos")]
    let (chrome, edge) = (
        home.join("Library/Application Support/Google/Chrome"),
        home.join("Library/Application Support/Microsoft Edge"),
    );
    #[cfg(not(target_os = "macos"))]
    let (chrome, edge) = (
        home.join(".config/google-chrome"),
        home.join(".config/microsoft-edge"),
    );
    std::fs::create_dir_all(&chrome).expect("fake Chrome installation");
    std::fs::create_dir_all(&edge).expect("fake Edge installation");
    let second = "ponmlkjihgfedcbaponmlkjihgfedcba";
    assert!(
        run(&home, &["install-host", "--extension-id", EXTENSION_ID])
            .status
            .success()
    );
    assert!(run(&home, &["install-host", "--extension-id", second])
        .status
        .success());
    let path = chrome.join("NativeMessagingHosts/com.cospace.review_bridge.json");
    let before = std::fs::read(&path).expect("original Chrome bytes");
    let fault = edge.join("NativeMessagingHosts/com.cospace.review_bridge.json.tmp");
    std::fs::create_dir(&fault).expect("block second staging write");
    let failed = run(
        &home,
        &[
            "install-host",
            "--browser",
            "chrome,edge",
            "--extension-id",
            "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        ],
    );
    assert!(!failed.status.success());
    assert!(String::from_utf8_lossy(&failed.stderr).contains("restored"));
    assert_eq!(std::fs::read(&path).expect("restored Chrome"), before);
    std::fs::remove_dir(fault).expect("clear fault");
    assert!(run(
        &home,
        &[
            "install-host",
            "--browser",
            "chrome,edge",
            "--extension-id",
            second
        ]
    )
    .status
    .success());
    let foreign = br#"{"name":"com.cospace.review_bridge","type":"stdio","path":"/external"}"#;
    std::fs::write(&path, foreign).expect("seed external host");
    let args = [
        "install-host",
        "--browser",
        "chrome",
        "--extension-id",
        EXTENSION_ID,
    ];
    let conflict = run(&home, &args);
    assert!(!conflict.status.success());
    let message = String::from_utf8_lossy(&conflict.stderr);
    for step in [
        "chrome",
        &format!("{path:?}"),
        "Inspect",
        "Back up",
        "confirming",
        "move",
        "full installer",
    ] {
        assert!(message.contains(step), "{message}");
    }
    let backup = home.join("backup");
    std::fs::copy(&path, &backup).expect("copy registration");
    assert_eq!(std::fs::read(&backup).expect("verify backup"), foreign);
    std::fs::rename(&path, home.join("saved")).expect("move original");
    assert!(run(&home, &args).status.success());
    assert!(run(&home, &["install-host", "--extension-id", second])
        .status
        .success());
    for browser in [chrome, edge] {
        let path = browser.join("NativeMessagingHosts/com.cospace.review_bridge.json");
        let manifest: Value =
            serde_json::from_slice(&std::fs::read(path).expect("registered manifest"))
                .expect("manifest JSON");
        let origins = manifest["allowed_origins"].as_array().expect("origins");
        assert!(origins.contains(&Value::String(format!(
            "chrome-extension://{EXTENSION_ID}/"
        ))));
        assert!(origins.contains(&Value::String(format!("chrome-extension://{second}/"))));
    }
    let _ = std::fs::remove_dir_all(home);
}

#[cfg(unix)]
#[test]
fn installed_registration_uses_stable_entry_and_keeps_origins() {
    use std::os::unix::fs::symlink;
    let home = home().with_file_name(format!("cospace-cli-stable-{}", std::process::id()));
    #[cfg(target_os = "macos")]
    let (root, chrome) = (
        home.join(".cospace-companion"),
        home.join("Library/Application Support/Google/Chrome"),
    );
    #[cfg(not(target_os = "macos"))]
    let (root, chrome) = (
        home.join(".local/share/cospace-companion"),
        home.join(".config/google-chrome"),
    );
    let manifest_dir = chrome.join("NativeMessagingHosts");
    std::fs::create_dir_all(&manifest_dir).expect("fake browser directory");
    let version_dir = root.join("versions/0.0.2");
    std::fs::create_dir_all(&version_dir).expect("create version directory");
    std::fs::create_dir_all(root.join("bin")).expect("create bin directory");
    let version_bin = version_dir.join("cospace-companion");
    std::fs::copy(env!("CARGO_BIN_EXE_cospace-companion"), &version_bin).expect("copy companion");
    let stable = root.join("bin/cospace-companion");
    symlink(&version_bin, &stable).expect("create stable entry");
    let manifest_path = manifest_dir.join("com.cospace.review_bridge.json");
    let old_entry = root.join("versions/0.0.1/cospace-companion");
    let old_origin = format!("chrome-extension://{EXTENSION_ID}/");
    let manifest = serde_json::json!({"name":"com.cospace.review_bridge", "type":"stdio", "path":old_entry, "allowed_origins":[old_origin]});
    std::fs::write(
        &manifest_path,
        serde_json::to_vec(&manifest).expect("serialize manifest"),
    )
    .expect("write manifest");
    let second = "ponmlkjihgfedcbaponmlkjihgfedcba";
    let result = Command::new(&stable)
        .args([
            "install-host",
            "--browser",
            "chrome",
            "--extension-id",
            second,
        ])
        .env("HOME", &home)
        .env("USERPROFILE", &home)
        .env("XDG_CONFIG_HOME", home.join(".config"))
        .env("XDG_DATA_HOME", home.join(".local/share"))
        .output()
        .expect("run installed companion");
    assert!(
        result.status.success(),
        "{}",
        String::from_utf8_lossy(&result.stderr)
    );
    let actual: Value =
        serde_json::from_slice(&std::fs::read(&manifest_path).expect("read manifest"))
            .expect("parse manifest");
    assert_eq!(actual["path"], stable.to_string_lossy().as_ref());
    let origins = actual["allowed_origins"].as_array().expect("origins");
    assert!(origins.contains(&Value::String(format!(
        "chrome-extension://{EXTENSION_ID}/"
    ))));
    assert!(origins.contains(&Value::String(format!("chrome-extension://{second}/"))));
    std::fs::remove_dir_all(home).expect("remove test home");
}

fn registered_browser(home: &PathBuf) -> Option<String> {
    let output = run(home, &["doctor", "--json"]);
    let report: Value = serde_json::from_slice(&output.stdout).expect("doctor JSON");
    report["browsers"]
        .as_array()
        .expect("browsers")
        .iter()
        .find(|browser| browser["installed"] == Value::Bool(true))
        .and_then(|browser| browser["id"].as_str().map(str::to_string))
}

#[test]
fn install_host_registers_an_installed_browser_and_uninstall_removes_it() {
    let home = home();
    let _ = std::fs::remove_dir_all(&home);
    std::fs::create_dir_all(&home).expect("temp home");

    let Some(browser) = registered_browser(&home) else {
        // No Chromium-family browser: the command must explain the failure.
        let output = run(
            &home,
            &[
                "install-host",
                "--browser",
                "chrome",
                "--extension-id",
                EXTENSION_ID,
            ],
        );
        assert!(!output.status.success());
        let stderr = String::from_utf8_lossy(&output.stderr);
        assert!(
            stderr.contains("No installed browser accepted the registration"),
            "{stderr}"
        );
        let _ = std::fs::remove_dir_all(&home);
        return;
    };

    let output = run(
        &home,
        &[
            "install-host",
            "--browser",
            &browser,
            "--extension-id",
            EXTENSION_ID,
        ],
    );
    assert!(
        output.status.success(),
        "install failed: {}",
        String::from_utf8_lossy(&output.stderr)
    );
    let stdout = String::from_utf8_lossy(&output.stdout);
    assert!(stdout.contains(&format!("Registered the browser bridge for {browser}")));
    assert!(stdout.contains("mcpServers"));

    let manifest = run(&home, &["doctor", "--json"]);
    let report: Value = serde_json::from_slice(&manifest.stdout).expect("doctor JSON");
    let entry = report["browsers"]
        .as_array()
        .expect("browsers")
        .iter()
        .find(|entry| entry["id"] == Value::String(browser.clone()))
        .expect("browser entry")
        .clone();
    assert_eq!(entry["registered"], Value::Bool(true));
    assert_eq!(entry["launcherPresent"], Value::Bool(true));
    let origins = entry["origins"].as_array().expect("origins");
    assert_eq!(
        origins[0],
        Value::String(format!("chrome-extension://{EXTENSION_ID}/"))
    );

    let uninstall = run(&home, &["uninstall-host", "--browser", &browser]);
    assert!(uninstall.status.success());
    let after = run(&home, &["doctor", "--json"]);
    let report: Value = serde_json::from_slice(&after.stdout).expect("doctor JSON");
    let entry = report["browsers"]
        .as_array()
        .expect("browsers")
        .iter()
        .find(|entry| entry["id"] == Value::String(browser.clone()))
        .expect("browser entry")
        .clone();
    assert_eq!(entry["registered"], Value::Bool(false));

    let _ = std::fs::remove_dir_all(&home);
}

/// The printed snippet is the only place an Agent learns its MCP configuration,
/// so a label given to the installer must survive into it.
#[cfg(unix)]
#[test]
fn install_host_prints_the_agent_label_in_the_mcp_snippet() {
    // Its own home: the other tests share one directory per process and run in
    // parallel, so a label test must not depend on their state.
    let home = home().join("agent-label");
    std::fs::create_dir_all(&home).expect("create isolated home");
    let options = [
        "install-host",
        "--browser",
        "chrome",
        "--extension-id",
        "abcdefghijklmnopabcdefghijklmnop",
        "--agent",
        "Claude Code",
    ];
    let output = run(&home, &options);
    let stdout = String::from_utf8_lossy(&output.stdout);
    assert!(stdout.contains("\"--agent\""), "{stdout}");
    assert!(stdout.contains("\"claude-code\""), "{stdout}");

    let rejected = Command::new(env!("CARGO_BIN_EXE_cospace-companion"))
        .args([
            "install-host",
            "--browser",
            "chrome",
            "--extension-id",
            "abcdefghijklmnopabcdefghijklmnop",
            "--agent",
            "1",
        ])
        .env("HOME", &home)
        .env("USERPROFILE", &home)
        .env("XDG_CONFIG_HOME", home.join(".config"))
        .env_remove("COSPACE_BROWSER_PROFILE")
        .output()
        .expect("run companion");
    assert!(!rejected.status.success());
    let _ = std::fs::remove_dir_all(&home);
}

#[cfg(unix)]
#[test]
fn install_host_requires_an_extension_id_until_store_ids_are_known() {
    let home = home().with_file_name(format!("cospace-cli-id-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&home);
    std::fs::create_dir_all(&home).expect("temp home");
    let output = run(&home, &["install-host", "--browser", "chrome"]);
    assert!(!output.status.success());
    let stderr = String::from_utf8_lossy(&output.stderr);
    assert!(
        stderr.contains("no extension id is known yet") || stderr.contains("No installed browser"),
        "{stderr}"
    );
    let _ = std::fs::remove_dir_all(&home);
}

#[test]
fn version_and_skill_commands_are_available_without_a_browser() {
    let home = home().with_file_name(format!("cospace-cli-version-{}", std::process::id()));
    std::fs::create_dir_all(&home).expect("temp home");
    let version = run(&home, &["version"]);
    assert!(version.status.success());
    let text = String::from_utf8_lossy(&version.stdout).trim().to_string();
    assert_eq!(text.split('.').count(), 3, "{text}");

    let skill = run(&home, &["show-skill"]);
    assert!(skill.status.success());
    let markdown = String::from_utf8_lossy(&skill.stdout);
    assert!(markdown.starts_with("---\nname: cospace-review"));
    let _ = std::fs::remove_dir_all(&home);
}
