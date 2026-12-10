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
