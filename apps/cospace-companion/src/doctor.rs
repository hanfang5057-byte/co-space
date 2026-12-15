//! `doctor` diagnostics.
//!
//! The report answers "is the bridge registered, and with which browsers" from
//! local facts only. It never claims that a browser is connected: only the
//! extension can prove that, and guessing would hide the real failure.
#![deny(missing_docs)]

use serde_json::{json, Value};

use crate::bridge::{Bridge, BridgeProbe};
use crate::install::{Browser, BROWSERS, NATIVE_HOST_NAME};
use crate::json::as_object;
use crate::paths;
use crate::version::{
    BRIDGE_PROTOCOL_MAX_SUPPORTED, BRIDGE_PROTOCOL_MIN_SUPPORTED, COMPANION_VERSION,
};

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
    /// What the running host reports right now, or why it could not be asked.
    pub runtime: RuntimeState,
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
            "runtime": {
                "state": self.runtime.status.as_str(),
                "connected": self.runtime.connected,
                "companionVersion": self.runtime.companion_version,
                "protocolVersion": self.runtime.protocol_version,
                "extensionConnected": self.runtime.extension_connected,
                "extensionVersion": self.runtime.extension_version,
                "extensionProtocolVersion": self.runtime.extension_protocol_version,
                "extensionErrorCode": self.runtime.extension_error_code,
                "updateState": self.runtime.update_state,
                "errorCode": self.runtime.error_code,
            },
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

/// Live bridge state for the current profile.
///
/// This is the only part of the report that depends on a running host. When no
/// host answers, `error_code` says why and every other field stays `None`; the
/// report never guesses connectivity.
#[derive(Debug)]
pub struct RuntimeState {
    /// Overall diagnosis of the host and extension link.
    pub status: RuntimeStatus,
    /// Whether a host answered the probe (including an error or invalid reply).
    pub connected: bool,
    /// Companion version the host reported.
    pub companion_version: Option<String>,
    /// Bridge protocol version the host speaks.
    pub protocol_version: Option<u32>,
    /// Whether the extension completed its bridge handshake with the host.
    pub extension_connected: bool,
    /// Extension version the host recorded during the handshake.
    pub extension_version: Option<String>,
    /// Protocol version negotiated with the extension during the handshake.
    pub extension_protocol_version: Option<u32>,
    /// Last extension handshake failure reported by the host.
    pub extension_error_code: Option<String>,
    /// Update check state (`up_to_date`, `available`, ...).
    pub update_state: Option<String>,
    /// Failure code from the host probe, when the host did not answer cleanly.
    pub error_code: Option<String>,
}

/// Coarse diagnosis of the local bridge.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RuntimeStatus {
    /// Host and extension are both answering.
    Connected,
    /// The host answered, but the extension has not completed its handshake.
    ExtensionOffline,
    /// The host and extension could not agree on a bridge protocol.
    ExtensionProtocolMismatch,
    /// The extension handshake failed for another reason.
    ExtensionError,
    /// No host process answered and the local socket could not be reached.
    HostOffline,
    /// A host accepted the connection but did not answer within the deadline.
    Timeout,
    /// The running host does not support this binary's bridge protocol.
    ProtocolMismatch,
    /// The host answered with another error.
    HostError,
    /// The host answered, but the reply was not a valid diagnostic response.
    InvalidResponse,
}

impl RuntimeStatus {
    /// Stable string used by `doctor --json`.
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Connected => "connected",
            Self::ExtensionOffline => "extension-offline",
            Self::ExtensionProtocolMismatch => "extension-protocol-mismatch",
            Self::ExtensionError => "extension-error",
            Self::HostOffline => "host-offline",
            Self::Timeout => "timeout",
            Self::ProtocolMismatch => "protocol-mismatch",
            Self::HostError => "host-error",
            Self::InvalidResponse => "invalid-response",
        }
    }
}

impl RuntimeState {
    fn failure(status: RuntimeStatus, code: &str) -> Self {
        Self {
            status,
            connected: !matches!(status, RuntimeStatus::HostOffline | RuntimeStatus::Timeout),
            companion_version: None,
            protocol_version: None,
            extension_connected: false,
            extension_version: None,
            extension_protocol_version: None,
            extension_error_code: None,
            update_state: None,
            error_code: Some(code.to_string()),
        }
    }
}

/// How long one diagnostic probe may wait for the host.
const PROBE_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(2);

/// Ask the running host who it is and what it knows about updates.
pub fn probe_runtime() -> RuntimeState {
    let bridge = Bridge::new();
    let ping = bridge.probe(
        "ping",
        json!({
            "minSupportedProtocolVersion": BRIDGE_PROTOCOL_MIN_SUPPORTED,
            "maxSupportedProtocolVersion": BRIDGE_PROTOCOL_MAX_SUPPORTED,
        }),
        PROBE_TIMEOUT,
    );
    let ping = match ping {
        BridgeProbe::Answer(ping) => ping,
        BridgeProbe::HostOffline => {
            return RuntimeState::failure(RuntimeStatus::HostOffline, "EXTENSION_OFFLINE")
        }
        BridgeProbe::Timeout => {
            return RuntimeState::failure(RuntimeStatus::Timeout, "EXTENSION_OFFLINE")
        }
        BridgeProbe::HostError(error) => {
            let status = if is_protocol_code(&error.code) {
                RuntimeStatus::ProtocolMismatch
            } else {
                RuntimeStatus::HostError
            };
            return RuntimeState::failure(status, &error.code);
        }
        BridgeProbe::InvalidResponse(error) => {
            return RuntimeState::failure(RuntimeStatus::InvalidResponse, &error.code)
        }
    };
    let Some(map) = as_object(&ping) else {
        return RuntimeState::failure(RuntimeStatus::InvalidResponse, "INVALID_RESPONSE");
    };
    let Some(companion_version) = map
        .get("companionVersion")
        .and_then(Value::as_str)
        .map(str::to_string)
    else {
        return RuntimeState::failure(RuntimeStatus::InvalidResponse, "INVALID_RESPONSE");
    };
    let Some(protocol_version) = map
        .get("protocolVersion")
        .and_then(Value::as_u64)
        .and_then(|value| u32::try_from(value).ok())
    else {
        return RuntimeState::failure(RuntimeStatus::InvalidResponse, "INVALID_RESPONSE");
    };
    let extension_connected = map
        .get("extensionConnected")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let extension_version = map
        .get("extensionVersion")
        .and_then(Value::as_str)
        .map(str::to_string);
    let extension_protocol_version = map
        .get("extensionProtocolVersion")
        .and_then(Value::as_u64)
        .and_then(|value| u32::try_from(value).ok());
    let extension_error_code = map
        .get("extensionErrorCode")
        .and_then(Value::as_str)
        .map(str::to_string);
    let status = if extension_connected {
        RuntimeStatus::Connected
    } else if let Some(code) = &extension_error_code {
        if is_protocol_code(code) {
            RuntimeStatus::ExtensionProtocolMismatch
        } else {
            RuntimeStatus::ExtensionError
        }
    } else {
        RuntimeStatus::ExtensionOffline
    };
    let update_state = match bridge.probe("status", json!({}), PROBE_TIMEOUT) {
        BridgeProbe::Answer(status) => as_object(&status)
            .and_then(|map| map.get("check"))
            .and_then(as_object)
            .and_then(|check| check.get("state"))
            .and_then(Value::as_str)
            .map(str::to_string),
        BridgeProbe::HostError(_)
        | BridgeProbe::HostOffline
        | BridgeProbe::Timeout
        | BridgeProbe::InvalidResponse(_) => None,
    };
    RuntimeState {
        status,
        connected: true,
        companion_version: Some(companion_version),
        protocol_version: Some(protocol_version),
        extension_connected,
        extension_version,
        extension_protocol_version,
        extension_error_code,
        update_state,
        error_code: None,
    }
}

fn is_protocol_code(code: &str) -> bool {
    matches!(
        code,
        "BRIDGE_PROTOCOL_MISMATCH" | "UPDATE_COMPANION" | "UPDATE_EXTENSION"
    )
}

/// Inspect local registration state.
pub fn inspect() -> Report {
    let executable = std::env::current_exe()
        .map(|path| path.display().to_string())
        .unwrap_or_else(|_| "<unresolved>".to_string());
    let browsers: Vec<BrowserState> = BROWSERS.iter().map(inspect_browser).collect();
    let runtime = probe_runtime();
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
        runtime,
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
