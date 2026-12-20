//! Chrome-family Native Messaging registration.
//!
//! The reference installer wrote a single Google Chrome manifest, so Edge,
//! Brave and Chromium users could never connect. This module registers every
//! Chromium-based browser that is actually installed, and only those: an absent
//! browser must not leave files or registry keys behind.
//!
//! The manifest points at the Companion binary itself. The browser launches it
//! with the extension origin as the first argument, which the binary recognises
//! as host mode, so no wrapper script or extra executable is needed.
#![deny(missing_docs)]

use std::path::{Path, PathBuf};

use serde_json::json;

use crate::paths;

/// Native Messaging host name shared with the extension.
pub const NATIVE_HOST_NAME: &str = "com.cospace.review_bridge";

/// Published store extension ids.
///
/// The extension has not passed store review yet, so this list is intentionally
/// empty: the distribution plan forbids inventing an id. Until the store ids are
/// known, installers pass `--extension-id` explicitly, and the extension builds
/// that argument from `chrome.runtime.id`.
pub const STORE_EXTENSION_IDS: &[&str] = &[];

/// One Chromium-based browser this installer knows how to register.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub struct Browser {
    /// Stable command-line name.
    pub id: &'static str,
    /// Human-readable browser name used in reports.
    pub name: &'static str,
    /// Directory under the platform's application-support/config root.
    macos_directory: &'static str,
    /// macOS application bundle used for detection.
    macos_app: &'static str,
    /// Linux configuration directory name.
    linux_directory: &'static str,
    /// Windows native messaging registry prefix.
    windows_key: &'static str,
    /// Windows executable path relative to a program root.
    windows_executable: &'static str,
}

/// Browsers registered by default when installed.
pub const BROWSERS: [Browser; 4] = [
    Browser {
        id: "chrome",
        name: "Chrome",
        macos_directory: "Google/Chrome",
        macos_app: "Google Chrome",
        linux_directory: "google-chrome",
        windows_key: r"Software\Google\Chrome",
        windows_executable: r"Google\Chrome\Application\chrome.exe",
    },
    Browser {
        id: "edge",
        name: "Edge",
        macos_directory: "Microsoft Edge",
        macos_app: "Microsoft Edge",
        linux_directory: "microsoft-edge",
        windows_key: r"Software\Microsoft\Edge",
        windows_executable: r"Microsoft\Edge\Application\msedge.exe",
    },
    Browser {
        id: "brave",
        name: "Brave",
        macos_directory: "BraveSoftware/Brave-Browser",
        macos_app: "Brave Browser",
        linux_directory: "BraveSoftware/Brave-Browser",
        windows_key: r"Software\BraveSoftware\Brave-Browser",
        windows_executable: r"BraveSoftware\Brave-Browser\Application\brave.exe",
    },
    Browser {
        id: "chromium",
        name: "Chromium",
        macos_directory: "Chromium",
        macos_app: "Chromium",
        linux_directory: "chromium",
        windows_key: r"Software\Chromium",
        windows_executable: r"Chromium\Application\chromium.exe",
    },
];

/// Outcome of one registration run.
#[derive(Debug)]
pub struct InstallReport {
    /// Browsers that now point at this binary.
    pub registered: Vec<&'static str>,
    /// Browsers that were requested but are not installed.
    pub skipped: Vec<&'static str>,
    /// Manifest files written or replaced.
    pub manifests: Vec<PathBuf>,
    /// Extension origins allowed to start the host.
    pub origins: Vec<String>,
    /// Absolute binary path the browser will launch.
    pub executable: PathBuf,
}

/// Result of inspecting or removing one browser registration.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum UninstallState {
    /// A CoSpace-owned registration was removed.
    Removed,
    /// No registration existed for this browser.
    Absent,
    /// A registration exists, but it is not provably CoSpace-owned and was left untouched.
    Preserved,
    /// A CoSpace-owned registration could not be removed and remains in place.
    Failed,
    /// A shared Windows manifest remains because other browsers still use it.
    Shared,
}

/// Per-browser result of an uninstall attempt.
#[derive(Debug)]
pub struct UninstallEntry {
    /// Stable command-line name of the inspected browser.
    pub browser: &'static str,
    /// Human-readable browser name.
    pub name: &'static str,
    /// Outcome for this browser.
    pub state: UninstallState,
    /// Registration file that was inspected or removed.
    pub manifest: PathBuf,
    /// Safe explanation for a preserved or failed registration.
    pub detail: Option<String>,
}

/// Result for a Windows manifest shared by several browsers.
#[derive(Debug)]
pub struct UninstallManifest {
    /// Shared manifest path.
    pub path: PathBuf,
    /// Outcome for the shared manifest.
    pub state: UninstallState,
    /// Safe explanation for a preserved or failed manifest.
    pub detail: Option<String>,
    /// Browser names that still reference this manifest.
    pub retained_for: Vec<&'static str>,
}

/// Complete result of an uninstall request.
#[derive(Debug)]
pub struct UninstallReport {
    /// Results for the browsers the caller selected.
    pub entries: Vec<UninstallEntry>,
    /// Unselected browsers that still have a registration.
    pub remaining: Vec<&'static str>,
    /// Shared manifest result on Windows.
    pub shared: Option<UninstallManifest>,
}

impl UninstallReport {
    /// Whether every selected browser reached a safe, expected end state.
    pub fn clean(&self) -> bool {
        self.entries.iter().all(|entry| {
            matches!(
                entry.state,
                UninstallState::Removed | UninstallState::Absent
            )
        }) && self.shared.as_ref().is_none_or(|manifest| {
            matches!(
                manifest.state,
                UninstallState::Removed | UninstallState::Absent | UninstallState::Shared
            )
        })
    }

    /// Whether no selected or unselected registration remains usable.
    pub fn complete(&self) -> bool {
        self.clean()
            && self.remaining.is_empty()
            && self
                .shared
                .as_ref()
                .is_none_or(|manifest| manifest.retained_for.is_empty())
    }
}

/// Parse a `--browser` value such as `chrome,edge` or `all`.
///
/// # Errors
///
/// Returns a message naming the unsupported value, or `no browser selected` when
/// the list contains only separators.
pub fn parse_browser_list(value: &str) -> Result<Vec<Browser>, String> {
    let mut selected = Vec::new();
    for part in value.split(',') {
        let part = part.trim();
        if part.is_empty() {
            continue;
        }
        if part == "all" {
            return Ok(BROWSERS.to_vec());
        }
        match BROWSERS.iter().find(|browser| browser.id == part) {
            Some(browser) if !selected.contains(browser) => selected.push(*browser),
            Some(_) => {}
            None => {
                return Err(format!(
                    "unsupported browser {part:?}; use chrome, edge, brave, chromium or all"
                ))
            }
        }
    }
    if selected.is_empty() {
        return Err("no browser selected".to_string());
    }
    Ok(selected)
}

/// Validate one extension id: 32 letters in the `a`-`p` Chrome alphabet.
pub fn valid_extension_id(value: &str) -> bool {
    value.len() == 32 && value.bytes().all(|byte| (b'a'..=b'p').contains(&byte))
}

/// Build the `allowed_origins` list for every known extension id.
pub fn allowed_origins(extension_ids: &[String]) -> Vec<String> {
    let mut ids: Vec<String> = STORE_EXTENSION_IDS
        .iter()
        .map(|id| (*id).to_string())
        .chain(extension_ids.iter().cloned())
        .collect();
    ids.sort();
    ids.dedup();
    ids.into_iter()
        .map(|id| format!("chrome-extension://{id}/"))
        .collect()
}

/// Register the host with the selected browsers.
///
/// # Errors
///
/// Fails when the executable path is not absolute and existing, when an
/// extension id is malformed, when no id is known, or when a manifest or
/// registry entry cannot be written. Browsers that are not installed are skipped
/// rather than treated as failures.
pub fn install(
    browsers: &[Browser],
    extension_ids: &[String],
    executable: &Path,
) -> Result<InstallReport, String> {
    if !executable.is_absolute() || !executable.exists() {
        return Err("the Companion executable must be an absolute, existing path".to_string());
    }
    for id in extension_ids {
        if !valid_extension_id(id) {
            return Err(format!(
                "{id:?} is not a 32-character Chrome extension id (letters a-p)"
            ));
        }
    }
    let mut all_ids = extension_ids.to_vec();
    let mut pending = Vec::new();
    for browser in browsers {
        if browser.is_installed() {
            let path = browser.manifest_path();
            let (ids, previous) = existing_extension_ids(&path, executable).map_err(|reason| {
                format!("{} registration at {:?}: {reason}. Inspect the host path and origins. Back up the file and verify the copy. Only after confirming the old host is no longer needed, move the original aside and rerun the full installer with the same options. If unsure, leave it in place.", browser.id, path)
            })?;
            #[cfg(windows)]
            {
                let key = browser.registration_key();
                if registry_key_exists(&key) && !browser.is_registered() {
                    return Err(format!(
                        "{}: external registry entry {key}; inspect and back up before retrying",
                        browser.id
                    ));
                }
            }
            all_ids.extend(ids);
            pending.push((*browser, path, previous));
        }
    }
    let origins = allowed_origins(&all_ids);
    if origins.is_empty() {
        return Err(
            "no extension id is known yet; pass --extension-id with the id shown in the extension"
                .to_string(),
        );
    }
    let manifest = json!({
        "name": NATIVE_HOST_NAME,
        "description": "CoSpace browser review bridge",
        "path": executable,
        "type": "stdio",
        "allowed_origins": origins,
    });
    let mut report = InstallReport {
        registered: Vec::new(),
        skipped: Vec::new(),
        manifests: Vec::new(),
        origins,
        executable: executable.to_path_buf(),
    };
    let bytes = format!(
        "{}\n",
        serde_json::to_string_pretty(&manifest).map_err(|_| "invalid manifest")?
    )
    .into_bytes();
    let mut changed = Vec::new();
    for browser in browsers {
        if !pending.iter().any(|(b, _, _)| b == browser) {
            report.skipped.push(browser.id);
        }
    }
    for (browser, path, previous) in pending {
        let result = (|| -> Result<(), String> {
            if !report.manifests.contains(&path) {
                if let Some(parent) = path.parent() {
                    paths::create_private_directory(parent)
                        .map_err(|_| "cannot prepare manifest directory")?;
                }
                if read_registration(&path)? != previous {
                    return Err("registration changed during install".into());
                }
                replace_manifest(&path, &bytes)?;
                changed.push(Change::Manifest(path.clone(), previous));
                report.manifests.push(path.clone());
            }
            #[cfg(windows)]
            if !browser.is_registered() {
                let key = browser.registration_key();
                if registry_key_exists(&key) {
                    return Err("registry entry changed during install".into());
                }
                changed.push(Change::Registry(browser));
                browser.register(&path)?;
            }
            Ok(())
        })();
        if let Err(reason) = result {
            let residual = rollback(changed, &bytes);
            return Err(format!(
                "{} registration failed at {:?}: {reason}; {residual}",
                browser.id, path
            ));
        }
        report.registered.push(browser.id);
    }
    Ok(report)
}

enum Change {
    Manifest(PathBuf, Option<Vec<u8>>),
    #[cfg(windows)]
    Registry(Browser),
}

fn rollback(changes: Vec<Change>, written: &[u8]) -> String {
    let mut residual = Vec::new();
    for change in changes.into_iter().rev() {
        match change {
            Change::Manifest(path, previous) => {
                if !matches!(read_registration(&path),Ok(Some(current)) if current == written)
                    || match previous {
                        Some(original) => replace_manifest(&path, &original).is_err(),
                        None => std::fs::remove_file(&path).is_err(),
                    }
                {
                    residual.push(format!("{path:?}"));
                }
            }
            #[cfg(windows)]
            Change::Registry(browser) => {
                let key = browser.registration_key();
                // A failed set can leave an empty key. The transaction only
                // removes an empty or provably owned key and never deletes
                // unrelated values or child registrations.
                if remove_registry_key_transacted(&key, &browser.manifest_path(), true).is_err() {
                    residual.push(key);
                }
            }
        }
    }
    if residual.is_empty() {
        "registrations unchanged or restored".into()
    } else {
        format!("rollback incomplete: {}", residual.join(", "))
    }
}

fn replace_manifest(path: &Path, bytes: &[u8]) -> Result<(), String> {
    use std::io::Write;
    let temp = path.with_extension("json.tmp");
    let mut options = std::fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let mut file = options
        .open(&temp)
        .map_err(|_| "cannot stage registration")?;
    let result = file.write_all(bytes);
    drop(file);
    if result.and_then(|_| std::fs::rename(&temp, path)).is_err() {
        let _ = std::fs::remove_file(temp);
        return Err("cannot replace registration".into());
    }
    Ok(())
}

fn read_registration(path: &Path) -> Result<Option<Vec<u8>>, String> {
    use std::io::Read;
    if !path.is_absolute() || path.is_symlink() {
        return Err("unsafe registration path".into());
    }
    let file = match std::fs::File::open(path) {
        Ok(file) => file,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(_) => return Err("cannot read existing browser registration".to_string()),
    };
    let mut bytes = Vec::new();
    file.take(65537)
        .read_to_end(&mut bytes)
        .map_err(|_| "cannot read existing browser registration")?;
    if bytes.len() > 65536 {
        return Err("existing browser registration is too large".to_string());
    }
    Ok(Some(bytes))
}

fn existing_extension_ids(
    path: &Path,
    executable: &Path,
) -> Result<(Vec<String>, Option<Vec<u8>>), String> {
    let Some(bytes) = read_registration(path)? else {
        return Ok((Vec::new(), None));
    };
    let value: serde_json::Value =
        serde_json::from_slice(&bytes).map_err(|_| "invalid existing browser registration")?;
    if value.get("name").and_then(serde_json::Value::as_str) != Some(NATIVE_HOST_NAME)
        || value.get("type").and_then(serde_json::Value::as_str) != Some("stdio")
        || !value
            .get("path")
            .and_then(serde_json::Value::as_str)
            .map(Path::new)
            .is_some_and(|old| {
                owned_executable_path(old, executable, paths::install_root().as_deref())
            })
    {
        return Err(
            "existing browser registration belongs to a different host or executable path; inspect it before retrying"
                .to_string(),
        );
    }
    let origins = value
        .get("allowed_origins")
        .and_then(serde_json::Value::as_array)
        .ok_or("invalid existing browser registration")?;
    let ids = origins
        .iter()
        .map(|origin| {
            let id = origin
                .as_str()
                .and_then(|s| s.strip_prefix("chrome-extension://"))
                .and_then(|s| s.strip_suffix('/'))
                .filter(|s| valid_extension_id(s))
                .ok_or("invalid existing browser registration")?;
            Ok(id.to_string())
        })
        .collect::<Result<Vec<_>, String>>()?;
    Ok((ids, Some(bytes)))
}

fn owned_executable_path(old: &Path, current: &Path, root: Option<&Path>) -> bool {
    if old == current {
        return true;
    }
    let Some(root) = root else {
        return false;
    };
    let expected = if cfg!(windows) {
        "cospace-companion.exe"
    } else {
        "cospace-companion"
    };
    let belongs = |path: &Path| {
        path.is_absolute()
            && path.file_name().is_some_and(|name| name == expected)
            && (path.parent() == Some(root.join("bin").as_path())
                || path.parent().and_then(Path::parent) == Some(root.join("versions").as_path()))
    };
    belongs(old) && belongs(current)
}

/// Prefer the stable installed entry if it resolves to the running executable.
pub fn stable_executable(executable: &Path) -> PathBuf {
    let Some(root) = paths::install_root() else {
        return executable.to_path_buf();
    };
    let name = if cfg!(windows) {
        "cospace-companion.exe"
    } else {
        "cospace-companion"
    };
    let stable = root.join("bin").join(name);
    match (stable.canonicalize(), executable.canonicalize()) {
        (Ok(entry), Ok(current)) if entry == current => stable,
        _ => executable.to_path_buf(),
    }
}

/// Report and remove CoSpace-owned registrations for the selected browsers.
///
/// Unselected browsers and registrations that cannot be proven to belong to
/// CoSpace are preserved and reported instead of being deleted by file name.
///
/// # Errors
///
/// Returns an error only if the platform registration root cannot be inspected.
#[cfg(not(target_os = "windows"))]
pub fn uninstall(browsers: &[Browser], executable: &Path) -> Result<UninstallReport, String> {
    let mut report = UninstallReport {
        entries: Vec::new(),
        remaining: Vec::new(),
        shared: None,
    };
    for browser in browsers {
        let manifest = browser.manifest_path();
        let mut entry = UninstallEntry {
            browser: browser.id,
            name: browser.name,
            state: UninstallState::Absent,
            manifest: manifest.clone(),
            detail: None,
        };
        match existing_extension_ids(&manifest, executable) {
            Ok((_, None)) => {}
            Ok(_) => match std::fs::remove_file(&manifest) {
                Ok(()) => entry.state = UninstallState::Removed,
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
                Err(_) => {
                    entry.state = UninstallState::Failed;
                    entry.detail = Some(
                        "cannot remove browser registration; check permissions and retry".into(),
                    );
                }
            },
            Err(detail) => {
                entry.state = UninstallState::Preserved;
                entry.detail = Some(detail);
            }
        }
        report.entries.push(entry);
    }
    for browser in &BROWSERS {
        if !browsers.contains(browser) && browser.is_registered() {
            report.remaining.push(browser.id);
        }
    }
    Ok(report)
}

/// Report and remove CoSpace-owned registrations for the selected browsers.
///
/// A Windows manifest is shared by every browser, so it is removed only after
/// no browser still references it.
///
/// # Errors
///
/// Returns an error only if the platform registration root cannot be inspected.
#[cfg(target_os = "windows")]
pub fn uninstall(browsers: &[Browser], executable: &Path) -> Result<UninstallReport, String> {
    uninstall_in(browsers, executable, DEFAULT_REGISTRY_ROOT)
}

/// Test seam that runs the Windows uninstaller under an isolated registry root.
///
/// # Errors
///
/// Returns an error for an invalid root or when the registration tree cannot be inspected.
#[cfg(target_os = "windows")]
#[doc(hidden)]
pub fn uninstall_with_registry_root(
    browsers: &[Browser],
    executable: &Path,
    registry_root: &str,
) -> Result<UninstallReport, String> {
    if registry_root.is_empty()
        || registry_root.starts_with('\\')
        || registry_root.ends_with('\\')
        || registry_root.contains('/')
    {
        return Err("invalid registry root".into());
    }
    uninstall_in(browsers, executable, registry_root)
}

#[cfg(target_os = "windows")]
fn uninstall_in(
    browsers: &[Browser],
    executable: &Path,
    registry_root: &str,
) -> Result<UninstallReport, String> {
    let mut report = UninstallReport {
        entries: Vec::new(),
        remaining: Vec::new(),
        shared: None,
    };
    for browser in browsers {
        let manifest = browser.manifest_path();
        let key = browser.registration_key_at(registry_root);
        let mut entry = UninstallEntry {
            browser: browser.id,
            name: browser.name,
            state: UninstallState::Absent,
            manifest: manifest.clone(),
            detail: None,
        };
        match inspect_registry_registration(&key, &manifest) {
            RegistryRegistration::Missing => {}
            RegistryRegistration::Unreadable => {
                entry.state = UninstallState::Preserved;
                entry.detail =
                    Some("cannot read browser registration; check permissions and retry".into());
            }
            RegistryRegistration::Empty => {
                entry.state = UninstallState::Preserved;
                entry.detail = Some("browser registration key is empty; left unchanged".into());
            }
            RegistryRegistration::InvalidDefault => {
                entry.state = UninstallState::Preserved;
                entry.detail = Some(
                    "browser registration has a missing or non-string manifest path; left unchanged"
                        .into(),
                );
            }
            RegistryRegistration::Foreign => {
                entry.state = UninstallState::Preserved;
                entry.detail = Some(
                    "browser registration points to a different manifest; left unchanged".into(),
                );
            }
            RegistryRegistration::Owned { extra: true } => {
                entry.state = UninstallState::Preserved;
                entry.detail = Some(
                    "browser registration contains additional values or subkeys; left unchanged"
                        .into(),
                );
            }
            RegistryRegistration::Owned { extra: false } => {
                match existing_extension_ids(&manifest, executable) {
                    Err(detail) => {
                        entry.state = UninstallState::Preserved;
                        entry.detail = Some(detail);
                    }
                    Ok(_) => match remove_owned_registry_key(&key, &manifest) {
                        Ok(()) => entry.state = UninstallState::Removed,
                        Err(RegistryRemoveError::Changed) => {
                            entry.state = UninstallState::Preserved;
                            entry.detail = Some(
                                "browser registration changed during uninstall; left unchanged"
                                    .into(),
                            );
                        }
                        Err(RegistryRemoveError::Failed) => {
                            entry.state = UninstallState::Failed;
                            entry.detail = Some(
                                "cannot remove browser registration; check permissions and retry"
                                    .into(),
                            );
                        }
                    },
                }
            }
        }
        report.entries.push(entry);
    }
    for browser in &BROWSERS {
        if !browsers.contains(browser)
            && registry_key_present(&browser.registration_key_at(registry_root))
        {
            report.remaining.push(browser.id);
        }
    }
    let shared = BROWSERS[0].manifest_path();
    if shared.exists() {
        let retained_for: Vec<&'static str> = BROWSERS
            .iter()
            .filter(|browser| registry_key_present(&browser.registration_key_at(registry_root)))
            .map(|browser| browser.id)
            .collect();
        let owned = existing_extension_ids(&shared, executable);
        let (state, detail) = if !retained_for.is_empty() {
            match owned {
                Ok(_) => (UninstallState::Shared, None),
                Err(detail) => (UninstallState::Preserved, Some(detail)),
            }
        } else {
            match owned {
                Ok(_) => match std::fs::remove_file(&shared) {
                    Ok(()) => (UninstallState::Removed, None),
                    Err(_) => (
                        UninstallState::Failed,
                        Some(
                            "cannot remove shared browser registration; check permissions and retry"
                                .into(),
                        ),
                    ),
                },
                Err(detail) => (UninstallState::Preserved, Some(detail)),
            }
        };
        report.shared = Some(UninstallManifest {
            path: shared,
            state,
            detail,
            retained_for,
        });
    }
    Ok(report)
}

impl Browser {
    /// Whether this browser appears to be installed on this machine.
    pub fn is_installed(&self) -> bool {
        #[cfg(target_os = "macos")]
        {
            return Path::new("/Applications")
                .join(format!("{}.app", self.macos_app))
                .exists()
                || paths::home_directory()
                    .map(|home| {
                        home.join("Applications")
                            .join(format!("{}.app", self.macos_app))
                            .exists()
                    })
                    .unwrap_or(false)
                || self
                    .macos_directory_root()
                    .map(|dir| dir.exists())
                    .unwrap_or(false);
        }
        #[cfg(target_os = "linux")]
        {
            let configured = self
                .linux_directory_root()
                .map(|dir| dir.exists())
                .unwrap_or(false);
            return configured || executable_in_path(browser_executable_name(self.id));
        }
        #[cfg(target_os = "windows")]
        {
            return self
                .windows_executable_candidates()
                .iter()
                .any(|path| path.exists())
                || registry_key_exists(self.windows_key);
        }
        #[allow(unreachable_code)]
        false
    }

    /// Directory that receives `NativeMessagingHosts/<name>.json`.
    fn manifest_directory(&self) -> Result<PathBuf, String> {
        #[cfg(target_os = "macos")]
        {
            let home = paths::home_directory().ok_or("no home directory")?;
            return Ok(home
                .join("Library/Application Support")
                .join(self.macos_directory)
                .join("NativeMessagingHosts"));
        }
        #[cfg(target_os = "linux")]
        {
            let home = paths::home_directory().ok_or("no home directory")?;
            let base = std::env::var_os("XDG_CONFIG_HOME")
                .map(PathBuf::from)
                .unwrap_or_else(|| home.join(".config"));
            return Ok(base.join(self.linux_directory).join("NativeMessagingHosts"));
        }
        #[cfg(target_os = "windows")]
        {
            let base = std::env::var_os("LOCALAPPDATA")
                .map(PathBuf::from)
                .or_else(|| paths::home_directory().map(|home| home.join("AppData/Local")))
                .ok_or("no local application data directory")?;
            return Ok(base.join("CoSpace").join("NativeMessagingHosts"));
        }
        #[allow(unreachable_code)]
        Err("unsupported platform".to_string())
    }

    /// Whether this browser currently points at the CoSpace host manifest.
    ///
    /// On Windows every browser shares one manifest file, so the registry entry
    /// is the only per-browser truth. Elsewhere the manifest itself is the
    /// registration Chrome reads.
    pub fn is_registered(&self) -> bool {
        #[cfg(target_os = "windows")]
        {
            let key = self.registration_key();
            let manifest = self.manifest_path();
            matches!(
                inspect_registry_registration(&key, &manifest),
                RegistryRegistration::Owned { .. }
            )
        }
        #[cfg(not(target_os = "windows"))]
        {
            self.manifest_path().exists()
        }
    }

    /// Path of this browser's CoSpace host manifest.
    pub fn manifest_path(&self) -> PathBuf {
        self.manifest_directory()
            .map(|directory| directory.join(format!("{NATIVE_HOST_NAME}.json")))
            .unwrap_or_else(|_| PathBuf::from(format!("{NATIVE_HOST_NAME}.json")))
    }

    #[cfg(windows)]
    fn registration_key(&self) -> String {
        self.registration_key_at(DEFAULT_REGISTRY_ROOT)
    }

    #[cfg(windows)]
    fn registration_key_at(&self, registry_root: &str) -> String {
        let suffix = self
            .windows_key
            .strip_prefix(DEFAULT_REGISTRY_ROOT)
            .unwrap_or(self.windows_key);
        format!("{registry_root}{suffix}\\NativeMessagingHosts\\{NATIVE_HOST_NAME}")
    }

    #[cfg(windows)]
    fn register(&self, manifest_path: &Path) -> Result<(), String> {
        set_registry_string(&self.registration_key(), manifest_path)
    }

    #[cfg(target_os = "macos")]
    fn macos_directory_root(&self) -> Option<PathBuf> {
        paths::home_directory().map(|home| {
            home.join("Library/Application Support")
                .join(self.macos_directory)
        })
    }

    #[cfg(target_os = "linux")]
    fn linux_directory_root(&self) -> Option<PathBuf> {
        let base = std::env::var_os("XDG_CONFIG_HOME")
            .map(PathBuf::from)
            .or_else(|| paths::home_directory().map(|home| home.join(".config")))?;
        Some(base.join(self.linux_directory))
    }

    #[cfg(target_os = "windows")]
    fn windows_executable_candidates(&self) -> Vec<PathBuf> {
        let mut candidates = Vec::new();
        if let Some(local) = std::env::var_os("LOCALAPPDATA") {
            candidates.push(PathBuf::from(local).join(self.windows_executable));
        }
        if let Some(program_files) = std::env::var_os("PROGRAMFILES") {
            candidates.push(PathBuf::from(program_files).join(self.windows_executable));
        }
        if let Some(program_files) = std::env::var_os("PROGRAMFILES(X86)") {
            candidates.push(PathBuf::from(program_files).join(self.windows_executable));
        }
        candidates
    }
}

#[cfg(target_os = "linux")]
fn executable_in_path(name: &str) -> bool {
    std::env::var_os("PATH")
        .map(|paths| std::env::split_paths(&paths).any(|directory| directory.join(name).exists()))
        .unwrap_or(false)
}

#[cfg(target_os = "linux")]
fn browser_executable_name(id: &str) -> &'static str {
    match id {
        "chrome" => "google-chrome",
        "edge" => "microsoft-edge",
        "brave" => "brave-browser",
        _ => "chromium",
    }
}

#[cfg(target_os = "windows")]
fn set_registry_string(key: &str, manifest_path: &Path) -> Result<(), String> {
    use windows_registry::CURRENT_USER;
    let key = CURRENT_USER
        .create(key)
        .map_err(|error| error.to_string())?;
    key.set_string("", manifest_path.to_string_lossy())
        .map_err(|error| error.to_string())
}

#[cfg(target_os = "windows")]
const DEFAULT_REGISTRY_ROOT: &str = "Software";

#[cfg(target_os = "windows")]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum RegistryRegistration {
    Missing,
    Unreadable,
    Empty,
    InvalidDefault,
    Foreign,
    Owned { extra: bool },
}

#[cfg(target_os = "windows")]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum RegistryRemoveError {
    Changed,
    Failed,
}

#[cfg(any(target_os = "windows", test))]
fn registry_win32_error_is_missing(code: u32) -> bool {
    matches!(code, 2 | 3)
}

#[cfg(any(target_os = "windows", test))]
fn registry_error_is_missing(code: i32) -> bool {
    let code = code as u32;
    code & 0xffff_0000 == 0x8007_0000 && registry_win32_error_is_missing(code & 0xffff)
}

#[cfg(target_os = "windows")]
fn inspect_registry_entry(entry: &windows_registry::Key, expected: &Path) -> RegistryRegistration {
    let mut default: Option<Result<String, ()>> = None;
    let mut values = match entry.values() {
        Ok(values) => values,
        Err(_) => return RegistryRegistration::Unreadable,
    };
    let mut extra = false;
    let mut count = 0usize;
    for (name, value) in values.by_ref() {
        count += 1;
        if count > 64 {
            extra = true;
            break;
        }
        if name.is_empty() {
            if default.is_some() {
                extra = true;
            }
            default = Some(String::try_from(value).map_err(|_| ()));
        } else {
            extra = true;
        }
    }
    let mut keys = match entry.keys() {
        Ok(keys) => keys,
        Err(_) => return RegistryRegistration::Unreadable,
    };
    let has_children = keys.next().is_some();
    if has_children {
        extra = true;
    }
    match default {
        None if count == 0 && !has_children => RegistryRegistration::Empty,
        None | Some(Err(())) => RegistryRegistration::InvalidDefault,
        Some(Ok(value)) => {
            if Path::new(&value) != expected {
                RegistryRegistration::Foreign
            } else {
                RegistryRegistration::Owned { extra }
            }
        }
    }
}

#[cfg(target_os = "windows")]
fn inspect_registry_registration(key: &str, expected: &Path) -> RegistryRegistration {
    use windows_registry::CURRENT_USER;
    match CURRENT_USER.open(key) {
        Ok(entry) => inspect_registry_entry(&entry, expected),
        Err(error) => {
            if registry_error_is_missing(error.code().0) {
                RegistryRegistration::Missing
            } else {
                RegistryRegistration::Unreadable
            }
        }
    }
}

#[cfg(target_os = "windows")]
fn registry_key_present(key: &str) -> bool {
    use windows_registry::CURRENT_USER;
    match CURRENT_USER.open(key) {
        Ok(_) => true,
        Err(error) => !registry_error_is_missing(error.code().0),
    }
}

/// Test-only registry removal hook callback.
#[cfg(all(target_os = "windows", debug_assertions))]
#[doc(hidden)]
pub type RegistryBeforeCommitHook = Box<dyn Fn(&str) + Send>;

#[cfg(all(target_os = "windows", debug_assertions))]
static REGISTRY_BEFORE_COMMIT_HOOK: std::sync::Mutex<Option<RegistryBeforeCommitHook>> =
    std::sync::Mutex::new(None);

/// Test-only hook invoked after the transacted delete request and before commit.
#[cfg(all(target_os = "windows", debug_assertions))]
#[doc(hidden)]
pub fn set_registry_before_commit_hook(hook: Option<RegistryBeforeCommitHook>) {
    if let Ok(mut slot) = REGISTRY_BEFORE_COMMIT_HOOK.lock() {
        *slot = hook;
    }
}

#[cfg(all(target_os = "windows", debug_assertions))]
fn run_registry_before_commit_hook(key: &str) {
    if let Ok(slot) = REGISTRY_BEFORE_COMMIT_HOOK.lock() {
        if let Some(hook) = slot.as_ref() {
            hook(key);
        }
    }
}

#[cfg(target_os = "windows")]
#[allow(unsafe_code)]
fn delete_registry_key_transacted(
    key: &str,
    transaction: &windows_registry::Transaction,
) -> Result<(), u32> {
    use windows_sys::Win32::System::Registry::{RegDeleteKeyTransactedW, HKEY_CURRENT_USER};
    let wide: Vec<u16> = key.encode_utf16().chain(std::iter::once(0)).collect();
    // SAFETY: `wide` is a live, null-terminated UTF-16 buffer for the call,
    // `transaction` is a valid handle owned by the Rust wrapper, and
    // HKEY_CURRENT_USER is a predefined root. The call only reads these
    // pointers and records the delete in the transaction.
    let status = unsafe {
        RegDeleteKeyTransactedW(
            HKEY_CURRENT_USER,
            wide.as_ptr(),
            0,
            0,
            transaction.as_raw(),
            std::ptr::null(),
        )
    };
    if status == 0 {
        Ok(())
    } else {
        Err(status)
    }
}

#[cfg(target_os = "windows")]
fn remove_registry_key_transacted(
    key: &str,
    expected: &Path,
    allow_empty: bool,
) -> Result<(), RegistryRemoveError> {
    use windows_registry::{Transaction, CURRENT_USER};
    let transaction = Transaction::new().map_err(|_| RegistryRemoveError::Failed)?;
    let entry = match CURRENT_USER
        .options()
        .read()
        .write()
        .transaction(&transaction)
        .open(key)
    {
        Ok(entry) => entry,
        Err(error) if registry_error_is_missing(error.code().0) => return Ok(()),
        Err(_) => return Err(RegistryRemoveError::Failed),
    };
    let state = inspect_registry_entry(&entry, expected);
    let removable = state == (RegistryRegistration::Owned { extra: false })
        || (allow_empty && state == RegistryRegistration::Empty);
    if !removable {
        return Err(RegistryRemoveError::Changed);
    }
    drop(entry);
    match delete_registry_key_transacted(key, &transaction) {
        Ok(()) => {
            #[cfg(debug_assertions)]
            run_registry_before_commit_hook(key);
            transaction
                .commit()
                .map_err(|_| RegistryRemoveError::Failed)
        }
        Err(code) if registry_win32_error_is_missing(code) => Ok(()),
        Err(_) => Err(RegistryRemoveError::Failed),
    }
}

#[cfg(target_os = "windows")]
fn remove_owned_registry_key(key: &str, expected: &Path) -> Result<(), RegistryRemoveError> {
    match remove_registry_key_transacted(key, expected, false) {
        Ok(()) => Ok(()),
        Err(RegistryRemoveError::Changed) => Err(RegistryRemoveError::Changed),
        Err(RegistryRemoveError::Failed) => match inspect_registry_registration(key, expected) {
            RegistryRegistration::Missing => Ok(()),
            RegistryRegistration::Owned { extra: false } => Err(RegistryRemoveError::Failed),
            _ => Err(RegistryRemoveError::Changed),
        },
    }
}

#[cfg(target_os = "windows")]
fn registry_key_exists(key: &str) -> bool {
    use windows_registry::CURRENT_USER;
    CURRENT_USER.open(key).is_ok()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rollback_reports_intervening_edits_without_overwriting_them() {
        let path = std::env::temp_dir().join(format!("registration-{}", std::process::id()));
        std::fs::write(&path, b"edited").expect("seed edit");
        let result = rollback(vec![Change::Manifest(path.clone(), None)], b"ours");
        assert!(result.contains("rollback incomplete") && result.contains(&format!("{path:?}")));
        assert_eq!(std::fs::read(&path).expect("read edit"), b"edited");
        std::fs::remove_file(path).expect("remove fixture");
    }

    #[test]
    fn windows_registry_errors_distinguish_missing_paths_from_other_failures() {
        assert!(registry_error_is_missing(0x8007_0002_u32 as i32));
        assert!(registry_error_is_missing(0x8007_0003_u32 as i32));
        assert!(registry_win32_error_is_missing(2));
        assert!(registry_win32_error_is_missing(3));
        assert!(!registry_win32_error_is_missing(5));
        assert!(!registry_error_is_missing(0x8007_0005_u32 as i32));
        assert!(!registry_error_is_missing(0x8004_0154_u32 as i32));
    }

    #[test]
    fn browser_lists_accept_names_and_all() {
        assert_eq!(parse_browser_list("chrome,edge").unwrap().len(), 2);
        assert_eq!(parse_browser_list("all").unwrap().len(), BROWSERS.len());
        assert!(parse_browser_list("safari").is_err());
    }

    #[test]
    fn extension_ids_use_the_chrome_alphabet() {
        assert!(valid_extension_id("abcdefghijklmnopabcdefghijklmnop"));
        assert!(!valid_extension_id("abcdefghijklmnopabcdefghijklmno"));
        assert!(!valid_extension_id("ABCDEFGHIJKLMNOPABCDEFGHIJKLMNOP"));
    }

    #[test]
    fn versioned_companion_paths_are_owned_only_within_install_root() {
        let root = Path::new("/tmp/cospace-test");
        let name = if cfg!(windows) {
            "cospace-companion.exe"
        } else {
            "cospace-companion"
        };
        let old = root.join("versions/1.0.0").join(name);
        let current = root.join("versions/1.0.1").join(name);
        if root.is_absolute() {
            assert!(owned_executable_path(&old, &current, Some(root)));
            assert!(owned_executable_path(
                &old,
                &root.join("bin").join(name),
                Some(root)
            ));
            assert!(!owned_executable_path(
                &root.join("other").join(name),
                &current,
                Some(root)
            ));
        }
    }

    #[test]
    fn origins_are_sorted_and_deduplicated() {
        let origins = allowed_origins(&[
            "abcdefghijklmnopabcdefghijklmnop".to_string(),
            "abcdefghijklmnopabcdefghijklmnop".to_string(),
        ]);
        assert_eq!(
            origins,
            vec!["chrome-extension://abcdefghijklmnopabcdefghijklmnop/".to_string()]
        );
    }
}
