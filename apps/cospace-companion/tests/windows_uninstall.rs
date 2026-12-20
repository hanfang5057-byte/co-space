//! Windows registry uninstall behaviour in an isolated registry tree.
//!
//! The production registration keys live under `HKCU\Software\...`. These tests
//! run the same uninstall logic under a unique test-only root and a temporary
//! `LOCALAPPDATA`, so they never touch a real browser registration.
#![cfg(windows)]

use std::path::PathBuf;
use std::process::Command;
use std::sync::Mutex;

use cospace_companion::install::{
    uninstall_with_registry_root, Browser, UninstallState, BROWSERS, NATIVE_HOST_NAME,
};
use serde_json::json;
use windows_registry::CURRENT_USER;

const EXTENSION_ID: &str = "abcdefghijklmnopabcdefghijklmnop";
static TEST_LOCK: Mutex<()> = Mutex::new(());

fn lock_fixture() -> std::sync::MutexGuard<'static, ()> {
    TEST_LOCK.lock().unwrap_or_else(|error| error.into_inner())
}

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
    let _guard = lock_fixture();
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

fn powershell_script(script: &str) -> Result<String, String> {
    let mut errors = Vec::new();
    for program in ["pwsh", "powershell.exe"] {
        match Command::new(program)
            .args(["-NoProfile", "-NonInteractive", "-Command", script])
            .output()
        {
            Ok(output) if output.status.success() => {
                return Ok(String::from_utf8_lossy(&output.stdout).into_owned());
            }
            Ok(output) => errors.push(format!(
                "{program}: {}",
                String::from_utf8_lossy(&output.stderr)
            )),
            Err(error) => errors.push(format!("{program}: {error}")),
        }
    }
    Err(errors.join("; "))
}

fn open_acl_powershell_prefix(key: &str) -> String {
    let path = key.replace('\'', "''");
    format!(
        "$rights=[System.Security.AccessControl.RegistryRights]::ReadPermissions -bor [System.Security.AccessControl.RegistryRights]::ChangePermissions; \
         $key=[Microsoft.Win32.Registry]::CurrentUser.OpenSubKey('{path}', [Microsoft.Win32.RegistryKeyPermissionCheck]::ReadWriteSubTree, $rights); \
         if ($null -eq $key) {{ throw 'test registry key not found' }}; \
         $acl=$key.GetAccessControl();"
    )
}

fn restore_acl(key: &str, original_acl: &str) -> Result<(), String> {
    let encoded = original_acl.replace('\'', "''");
    let script = format!(
        "{} $restored=New-Object System.Security.AccessControl.RegistrySecurity; \
         $restored.SetSecurityDescriptorBinaryForm([Convert]::FromBase64String('{encoded}')); \
         $key.SetAccessControl($restored); $key.Close()",
        open_acl_powershell_prefix(key)
    );
    powershell_script(&script).map(|_| ())
}

struct DenyAcl {
    key: String,
    original_acl: Option<String>,
}

impl DenyAcl {
    fn new(key: &str, right: &str) -> Self {
        let script = format!(
            "{} $original=[Convert]::ToBase64String($acl.GetSecurityDescriptorBinaryForm()); \
             $id=[System.Security.Principal.WindowsIdentity]::GetCurrent().Name; \
             $ruleRight=[System.Security.AccessControl.RegistryRights]::{right}; \
             $rule=New-Object System.Security.AccessControl.RegistryAccessRule($id,$ruleRight,[System.Security.AccessControl.AccessControlType]::Deny); \
             $acl.AddAccessRule($rule); $key.SetAccessControl($acl); $key.Close(); \
             [Console]::Out.Write($original)",
            open_acl_powershell_prefix(key)
        );
        let original_acl = powershell_script(&script).expect("apply deny ACL");
        assert!(
            !original_acl.trim().is_empty(),
            "original ACL was not recorded"
        );
        Self {
            key: key.to_string(),
            original_acl: Some(original_acl.trim().to_string()),
        }
    }

    fn restore(mut self) {
        let original_acl = self
            .original_acl
            .take()
            .expect("original ACL must be present once");
        restore_acl(&self.key, &original_acl).expect("restore original ACL");
    }
}

impl Drop for DenyAcl {
    fn drop(&mut self) {
        if let Some(original_acl) = self.original_acl.take() {
            let _ = restore_acl(&self.key, &original_acl);
        }
    }
}

#[cfg(debug_assertions)]
#[test]
fn windows_uninstall_rolls_back_after_registration_changes_before_commit() {
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::Arc;

    use cospace_companion::install::set_registry_before_commit_hook;

    let _guard = lock_fixture();
    let base =
        std::env::temp_dir().join(format!("cospace-windows-conflict-{}", std::process::id()));
    let root = format!(r"Software\CoSpaceTests\{}-conflict", std::process::id());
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
    let chrome_key = CURRENT_USER.create(&chrome).expect("create chrome key");
    chrome_key
        .set_string("", &manifest_value)
        .expect("set chrome default");
    drop(chrome_key);

    let hooked = Arc::new(AtomicBool::new(false));
    let target = chrome.clone();
    let hook_flag = Arc::clone(&hooked);
    set_registry_before_commit_hook(Some(Box::new(move |key: &str| {
        if key != target {
            return;
        }
        if let Ok(entry) = CURRENT_USER.options().read().write().open(&target) {
            if entry.set_string("LateValue", "keep").is_ok() {
                hook_flag.store(true, Ordering::SeqCst);
            }
        }
    })));
    struct HookReset;
    impl Drop for HookReset {
        fn drop(&mut self) {
            set_registry_before_commit_hook(None);
        }
    }
    let _reset = HookReset;

    let report = uninstall_with_registry_root(&BROWSERS[0..1], &executable, &fixture.root)
        .expect("uninstall with concurrent change");
    assert!(
        hooked.load(Ordering::SeqCst),
        "test hook did not change the key"
    );
    assert_eq!(report.entries[0].state, UninstallState::Preserved);
    assert!(!report.clean());
    assert!(manifest.exists(), "shared manifest must be preserved");
    let key = CURRENT_USER
        .open(&chrome)
        .expect("key remains after rollback");
    assert_eq!(key.get_string("").expect("default remains"), manifest_value);
    assert_eq!(
        key.get_string("LateValue").expect("late value remains"),
        "keep"
    );
}

#[test]
fn windows_uninstall_preserves_acl_denied_registrations_and_retries() {
    let _guard = lock_fixture();
    let base = std::env::temp_dir().join(format!("cospace-windows-acl-{}", std::process::id()));
    let root = format!(r"Software\CoSpaceTests\{}-acl", std::process::id());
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
    let chrome_key = CURRENT_USER.create(&chrome).expect("create chrome key");
    chrome_key
        .set_string("", &manifest_value)
        .expect("set chrome default");
    drop(chrome_key);

    // Reading the registration is denied: preserve it and its manifest.
    let deny_read = DenyAcl::new(&chrome, "QueryValues");
    let report = uninstall_with_registry_root(&BROWSERS[0..1], &executable, &fixture.root)
        .expect("uninstall with denied read");
    assert_eq!(report.entries[0].state, UninstallState::Preserved);
    assert!(report.entries[0]
        .detail
        .as_deref()
        .is_some_and(|detail| detail.contains("cannot read")));
    assert!(!report.clean());
    assert!(manifest.exists(), "manifest must remain after denied read");
    deny_read.restore();
    let restored = CURRENT_USER
        .open(&chrome)
        .expect("read access must be restored");
    assert_eq!(
        restored.get_string("").expect("restored default value"),
        manifest_value
    );
    drop(restored);

    let retry = uninstall_with_registry_root(&BROWSERS[0..1], &executable, &fixture.root)
        .expect("retry after restoring read access");
    assert_eq!(
        retry.entries[0].state,
        UninstallState::Removed,
        "{:?}",
        retry.entries[0]
    );
    assert!(retry.complete());
    assert!(!manifest.exists());

    // Deleting the registration is denied: preserve it and its manifest.
    write_manifest(&manifest, &executable);
    let chrome_key = CURRENT_USER.create(&chrome).expect("recreate chrome key");
    chrome_key
        .set_string("", &manifest_value)
        .expect("set clean chrome default");
    drop(chrome_key);
    let deny_delete = DenyAcl::new(&chrome, "Delete");
    let failed = uninstall_with_registry_root(&BROWSERS[0..1], &executable, &fixture.root)
        .expect("uninstall with denied delete");
    assert_eq!(failed.entries[0].state, UninstallState::Failed);
    assert!(failed.entries[0]
        .detail
        .as_deref()
        .is_some_and(|detail| detail.contains("cannot remove")));
    assert!(!failed.clean());
    assert!(
        manifest.exists(),
        "manifest must remain after denied delete"
    );
    drop(deny_delete);

    let retry = uninstall_with_registry_root(&BROWSERS[0..1], &executable, &fixture.root)
        .expect("retry after restoring delete access");
    assert_eq!(
        retry.entries[0].state,
        UninstallState::Removed,
        "{:?}",
        retry.entries[0]
    );
    assert!(retry.complete());
    assert!(!manifest.exists());
}
