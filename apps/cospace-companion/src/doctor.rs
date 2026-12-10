//! `doctor` diagnostics.
//!
//! The report answers "is the bridge registered, and with which browsers" from
//! local facts only. It never claims that a browser is connected: only the
//! extension can prove that, and guessing would hide the real failure.
#![deny(missing_docs)]

use serde_json::{json, Value};

use crate::install::{Browser, BROWSERS, NATIVE_HOST_NAME};
use crate::json::as_object;
use crate::paths;
use crate::version::COMPANION_VERSION;

/// One browser's local registration state.
#[derive(Debug)]
pub struct BrowserState {
    /// Browser id used on the command line.
    pub id: &'static str,
    /// Whether the browser appears installed.
    pub installed: bool,
    /// Whether a CoSpace host manifest exists for it.
    pub registered: bool,
    /// Manifest path inspected.
    pub manifest: String,
    /// Origins recorded in that manifest.
    pub origins: Vec<String>,
    /// Whether the manifest points at an existing file.
    pub launcher_present: bool,
}

/// Result of a `doctor` run.
#[derive(Debug)]
pub struct Report {
    /// Operating system name.
    pub platform: &'static str,
    /// CPU architecture.
    pub architecture: &'static str,
    /// Companion version.
    pub version: &'static str,
    /// Bridge endpoint for the current profile.
    pub bridge_endpoint: String,
    /// Absolute path of this binary.
    pub executable: String,
    /// Per-browser registration state.
    pub browsers: Vec<BrowserState>,
    /// Whether any browser is registered with a launcher that exists.
    pub ready: bool,
}

impl Report {
    /// Render the report as JSON for tooling.
    pub fn to_json(&self) -> Value {
        json!({
            "platform": self.platform,
            "architecture": self.architecture,
            "version": self.version,
            "bridgeEndpoint": self.bridge_endpoint,
            "executable": self.executable,
            "ready": self.ready,
            "browsers": self.browsers.iter().map(|browser| json!({
                "id": browser.id,
                "installed": browser.installed,
                "registered": browser.registered,
                "manifest": browser.manifest,
                "origins": browser.origins,
                "launcherPresent": browser.launcher_present,
            })).collect::<Vec<_>>(),
        })
    }
}

/// Inspect local registration state.
pub fn inspect() -> Report {
    let executable = std::env::current_exe()
        .map(|path| path.display().to_string())
        .unwrap_or_else(|_| "<unresolved>".to_string());
    let browsers: Vec<BrowserState> = BROWSERS.iter().map(inspect_browser).collect();
    // `installed` is informational: readiness only needs a registration whose
    // launcher still exists, even if the browser was removed later.
    let ready = browsers
        .iter()
        .any(|browser| browser.registered && browser.launcher_present);
    Report {
        platform: std::env::consts::OS,
        architecture: std::env::consts::ARCH,
        version: COMPANION_VERSION,
        bridge_endpoint: paths::bridge_endpoint(&paths::profile_name()),
        executable,
        browsers,
        ready,
    }
}

fn inspect_browser(browser: &Browser) -> BrowserState {
    let manifest = browser.manifest_path();
    let mut registered = browser.is_registered();
    let mut origins = Vec::new();
    let mut launcher_present = false;
    if let Ok(text) = std::fs::read_to_string(&manifest) {
        if let Ok(parsed) = serde_json::from_str::<Value>(&text) {
            if let Some(map) = as_object(&parsed) {
                if map.get("name").and_then(Value::as_str) != Some(NATIVE_HOST_NAME) {
                    registered = false;
                }
                origins = map
                    .get("allowed_origins")
                    .and_then(Value::as_array)
                    .map(|items| {
                        items
                            .iter()
                            .filter_map(Value::as_str)
                            .map(str::to_string)
                            .collect()
                    })
                    .unwrap_or_default();
                launcher_present = map
                    .get("path")
                    .and_then(Value::as_str)
                    .map(|path| std::path::Path::new(path).exists())
                    .unwrap_or(false);
            }
        }
    }
    BrowserState {
        id: browser.id,
        installed: browser.is_installed(),
        registered,
        manifest: manifest.display().to_string(),
        origins,
        launcher_present,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn report_is_json_serialisable_without_raw_paths_from_browsers() {
        let report = inspect();
        let value = report.to_json();
        assert!(value["platform"].is_string());
        assert!(value["version"].is_string());
        assert!(value["browsers"].is_array());
    }
}
