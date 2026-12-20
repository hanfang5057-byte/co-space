//! Windows registry uninstall behaviour in an isolated registry tree.
//!
//! The production registration keys live under `HKCU\Software\...`. These tests
//! run the same uninstall logic under a unique test-only root and a temporary
//! `LOCALAPPDATA`, so they never touch a real browser registration.
#![cfg(windows)]

use std::path::PathBuf;

use cospace_companion::install::{
    uninstall_with_registry_root, Browser, UninstallState, BROWSERS, NATIVE_HOST_NAME,
};
use serde_json::json;
use windows_registry::CURRENT_USER;

const EXTENSION_ID: &str = "abcdefghijklmnopabcdefghijklmnop";

struct Fixture {
    root: String,
    base: PathBuf,
}

impl Drop for Fixture {
    fn drop(&mut self) {
        let _ = CURRENT_USER.remove_tree(&self.root);
        let _ = std::fs::remove_dir_all(&self.base);
    }
}

fn browser_key(root: &str, browser: &Browser) -> String {
    let suffix = match browser.id {
        "chrome" => r"\Google\Chrome",
        "edge" => r"\Microsoft\Edge",
        "brave" => r"\BraveSoftware\Brave-Browser",
        "chromium" => r"\Chromium",
        other => panic!("unknown test browser {other}"),
    };
    format!("{root}{suffix}\\NativeMessagingHosts\\{NATIVE_HOST_NAME}")
}

fn manifest_bytes(executable: &std::path::Path) -> Vec<u8> {
    serde_json::to_vec(&json!({
        "name": NATIVE_HOST_NAME,
        "type": "stdio",
        "path": executable.to_string_lossy(),
        "allowed_origins": [format!("chrome-extension://{EXTENSION_ID}/")],
    }))
    .expect("serialize manifest")
}

fn write_manifest(path: &std::path::Path, executable: &std::path::Path) {
    std::fs::create_dir_all(path.parent().expect("manifest parent")).expect("create manifest dir");
    std::fs::write(path, manifest_bytes(executable)).expect("write manifest");
}

#[test]
fn windows_uninstall_preserves_uncertain_registrations_and_keeps_a_shared_manifest() {
    let base =
        std::env::temp_dir().join(format!("cospace-windows-uninstall-{}", std::process::id()));
    let root = format!(r"Software\CoSpaceTests\{}", std::process::id());
    let _ = CURRENT_USER.remove_tree(&root);
    let _ = std::fs::remove_dir_all(&base);
    std::fs::create_dir_all(&base).expect("create temp base");
    std::env::set_var("LOCALAPPDATA", &base);
    let fixture = Fixture {
        root: root.clone(),
        base,
    };

    let executable = PathBuf::from(r"C:\CoSpaceTest\cospace-companion.exe");
    let manifest = BROWSERS[0].manifest_path();
    write_manifest(&manifest, &executable);
    let manifest_value = manifest.to_string_lossy().into_owned();

    let chrome = browser_key(&fixture.root, &BROWSERS[0]);
    let edge = browser_key(&fixture.root, &BROWSERS[1]);
    let brave = browser_key(&fixture.root, &BROWSERS[2]);
    let chromium = browser_key(&fixture.root, &BROWSERS[3]);

    let chrome_key = CURRENT_USER.create(&chrome).expect("create chrome key");
    chrome_key
        .set_string("", &manifest_value)
        .expect("set chrome default");
    chrome_key
        .set_string("KeepExtra", "value")
        .expect("add extra named value");
    let edge_key = CURRENT_USER.create(&edge).expect("create edge key");
    edge_key
        .set_string("", &manifest_value)
        .expect("set edge default");
    let edge_child = CURRENT_USER
        .create(format!("{edge}\\Child"))
        .expect("create edge subkey");
    edge_child
        .set_string("KeepChild", "value")
        .expect("write edge subkey");
    let brave_key = CURRENT_USER.create(&brave).expect("create brave key");
    brave_key
        .set_u32("", 7)
        .expect("set wrong-type brave default");
    let chromium_key = CURRENT_USER.create(&chromium).expect("create chromium key");
    chromium_key
        .set_string("KeepOnlyNamed", "value")
        .expect("write named value without default");

    let report =
        uninstall_with_registry_root(&BROWSERS[..], &executable, &fixture.root).expect("uninstall");
    assert!(!report.clean());
    for entry in &report.entries {
        assert_eq!(entry.state, UninstallState::Preserved, "{}", entry.browser);
        assert!(entry.detail.is_some(), "{}", entry.browser);
    }
    assert!(
        manifest.exists(),
        "shared manifest must stay while registrations remain"
    );
    assert!(chrome_key.get_string("").expect("chrome default") == manifest_value);
    assert_eq!(
        chrome_key
            .get_string("KeepExtra")
            .expect("chrome extra value"),
        "value"
    );
    assert_eq!(
        edge_key.get_string("").expect("edge default"),
        manifest_value
    );
    assert_eq!(
        edge_child.get_string("KeepChild").expect("edge subkey"),
        "value"
    );
    assert_eq!(brave_key.get_u32("").expect("brave wrong type"), 7);
    assert!(chromium_key.get_string("").is_err());

    // Adding only the default value still leaves the extra named value, so
    // the registration remains preserved until the extra value is removed.
    chromium_key
        .set_string("", &manifest_value)
        .expect("repair chromium default");
    let still_extra =
        uninstall_with_registry_root(&BROWSERS[3..4], &executable, &fixture.root).expect("retry");
    assert_eq!(still_extra.entries[0].state, UninstallState::Preserved);
    assert!(still_extra.entries[0]
        .detail
        .as_deref()
        .is_some_and(|detail| detail.contains("additional values or subkeys")));
    assert_eq!(
        chromium_key
            .get_string("KeepOnlyNamed")
            .expect("chromium named value must remain"),
        "value"
    );
    assert_eq!(
        chromium_key
            .get_string("")
            .expect("chromium default remains"),
        manifest_value
    );
    chromium_key
        .remove_value("KeepOnlyNamed")
        .expect("remove test-only extra value");
    let report =
        uninstall_with_registry_root(&BROWSERS[3..4], &executable, &fixture.root).expect("retry");
    assert_eq!(report.entries[0].state, UninstallState::Removed);
    assert!(report.clean());
    assert!(!report.complete());

    // Clear the preserved fixtures, then verify normal removal and shared
    // manifest retention when an unselected browser still depends on it.
    for key in [&chrome, &edge, &brave] {
        CURRENT_USER.remove_tree(key).expect("remove fixture key");
    }
    write_manifest(&manifest, &executable);
    let chrome_key = CURRENT_USER.create(&chrome).expect("recreate chrome key");
    chrome_key
        .set_string("", &manifest_value)
        .expect("set clean chrome default");
    let edge_key = CURRENT_USER.create(&edge).expect("recreate edge key");
    edge_key
        .set_string("", &manifest_value)
        .expect("set clean edge default");
    let partial =
        uninstall_with_registry_root(&BROWSERS[0..1], &executable, &fixture.root).expect("partial");
    assert_eq!(partial.entries[0].state, UninstallState::Removed);
    assert_eq!(partial.remaining, vec!["edge"]);
    assert!(!partial.complete());
    assert!(
        manifest.exists(),
        "shared manifest stays for the remaining browser"
    );

    let complete = uninstall_with_registry_root(&BROWSERS[1..2], &executable, &fixture.root)
        .expect("complete");
    assert_eq!(complete.entries[0].state, UninstallState::Removed);
    assert!(complete.complete());
    assert!(
        !manifest.exists(),
        "shared manifest is removed with the last registration"
    );

    let repeated =
        uninstall_with_registry_root(&BROWSERS[0..1], &executable, &fixture.root).expect("repeat");
    assert_eq!(repeated.entries[0].state, UninstallState::Absent);
    assert!(repeated.clean());
}
