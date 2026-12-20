//! Message validation and response shaping for the Native Messaging Host.
//!
//! These functions only read protocol fields and the update state; they never
//! touch the browser connection, so they are unit-testable without a socket.

use serde::Deserialize;
use serde_json::{json, Map, Value};

use crate::error::ReviewError;
use crate::ids::is_bridge_request_id;
use crate::json::as_object;
use crate::paths;
use crate::version::{
    negotiate_bridge_protocol, BRIDGE_PROTOCOL_MAX_SUPPORTED, BRIDGE_PROTOCOL_MIN_SUPPORTED,
    BRIDGE_PROTOCOL_VERSION, COMPANION_VERSION,
};

#[cfg(unix)]
use super::confirm_after_handshake;
use super::Shared;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct StartRequest {
    extension_protocol: ProtocolRange,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ProtocolRange {
    min: u32,
    max: u32,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct StatusRequest {
    #[serde(default)]
    force: bool,
}

/// Bridge method an MCP session uses to announce itself.
pub(super) const RUNTIME_STATUS_METHOD: &str = "runtime.status";

/// One validated MCP session announcement.
pub(super) struct RuntimeStatus {
    pub(super) instance_id: String,
    pub(super) companion_version: String,
    pub(super) agent: Option<String>,
}

struct PingProtocol {
    negotiated: u32,
}

/// Read and negotiate the protocol range from one control request.
fn ping_protocol(payload: &Map<String, Value>) -> Result<PingProtocol, ReviewError> {
    let version = |key: &str| {
        payload
            .get(key)
            .and_then(Value::as_u64)
            .and_then(|value| u32::try_from(value).ok())
    };
    let range = version("minSupportedProtocolVersion")
        .zip(version("maxSupportedProtocolVersion"))
        .filter(|(min, max)| max >= min)
        .or_else(|| version("protocolVersion").map(|value| (value, value)))
        .ok_or_else(|| {
            ReviewError::new(
                "BRIDGE_PROTOCOL_MISMATCH",
                "Update the CoSpace browser component shown in popup settings.",
            )
        })?;
    let negotiated = negotiate_bridge_protocol(range.0, range.1).map_err(|code| {
        ReviewError::new(
            code,
            "Update the CoSpace browser component shown in popup settings.",
        )
    })?;
    Ok(PingProtocol { negotiated })
}

/// Answer a diagnostic ping from a local bridge client.
///
/// The host owns this reply: it must not be forwarded to the extension, whose
/// kernel dispatcher only accepts the versioned kernel envelope. Unlike the
/// extension handshake, this diagnostic does not mark the extension ready or
/// change the update schedule. It reports what the host already knows.
pub(super) fn bridge_ping_response(
    state: &Shared,
    payload: Option<&Value>,
) -> Result<Value, ReviewError> {
    let payload = payload
        .and_then(as_object)
        .ok_or_else(|| ReviewError::new("INVALID_INPUT", "Invalid ping request."))?;
    let protocol = ping_protocol(payload)?;
    let guard = state
        .lock()
        .map_err(|_| ReviewError::new("INTERNAL_ERROR", "The bridge state is unavailable."))?;
    let mut result = Map::new();
    result.insert("companionVersion".into(), json!(COMPANION_VERSION));
    result.insert("protocolVersion".into(), json!(BRIDGE_PROTOCOL_VERSION));
    result.insert(
        "negotiatedProtocolVersion".into(),
        json!(protocol.negotiated),
    );
    result.insert(
        "minSupportedProtocolVersion".into(),
        json!(BRIDGE_PROTOCOL_MIN_SUPPORTED),
    );
    result.insert(
        "maxSupportedProtocolVersion".into(),
        json!(BRIDGE_PROTOCOL_MAX_SUPPORTED),
    );
    result.insert("extensionConnected".into(), json!(guard.native_ready));
    if let Some(version) = &guard.extension_version {
        result.insert("extensionVersion".into(), json!(version));
    }
    if let Some(protocol_version) = guard.extension_protocol {
        result.insert("extensionProtocolVersion".into(), json!(protocol_version));
    }
    if let Some(error) = &guard.extension_error {
        result.insert("extensionErrorCode".into(), json!(error));
    }
    result.insert(
        "buildKind".into(),
        json!(if guard.debug_host { "debug" } else { "release" }),
    );
    Ok(Value::Object(result))
}

pub(super) fn status_response(
    payload: Option<&Value>,
    service: &crate::update::UpdateService,
) -> Result<Value, crate::error::ReviewError> {
    let request: StatusRequest = serde_json::from_value(payload.cloned().unwrap_or(Value::Null))
        .map_err(|_| crate::error::ReviewError::new("INVALID_INPUT", "Invalid status request."))?;
    let root = paths::install_root().ok_or_else(|| {
        crate::error::ReviewError::new("IO_ERROR", "The update state is unavailable.")
    })?;
    let operation = crate::update::read_update_state(&root.join("update"))?;
    let reconnecting = operation
        .as_ref()
        .is_some_and(|state| state.phase == crate::update::UpdatePhase::Reconnecting);
    let update_check = if reconnecting {
        service.status()
    } else {
        service.check(request.force)
    };
    let capabilities = if service.can_apply() {
        vec!["status", "check", "start"]
    } else if service.can_check() {
        vec!["status", "check"]
    } else {
        vec!["status"]
    };
    Ok(json!({
        "currentVersion": COMPANION_VERSION,
        "capabilities": capabilities,
        "check": update_check,
        "operation": operation,
    }))
}

pub(super) fn valid_request_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 64
        && id
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-' || byte == b'_')
}

pub(super) fn ping_response(
    state: &Shared,
    origin: &str,
    payload: Option<&Value>,
) -> Result<Value, crate::error::ReviewError> {
    let payload = payload
        .and_then(as_object)
        .ok_or_else(|| crate::error::ReviewError::new("INVALID_INPUT", "Invalid ping request."))?;
    let extension_kind = match payload.get("buildKind") {
        None => "release",
        Some(Value::String(kind)) if kind == "debug" || kind == "release" => kind.as_str(),
        Some(_) => {
            return Err(crate::error::ReviewError::new(
                "INVALID_INPUT",
                "Invalid buildKind.",
            ))
        }
    };
    let host_kind = state
        .lock()
        .map(|guard| if guard.debug_host { "debug" } else { "release" })
        .unwrap_or("release");
    if extension_kind != host_kind {
        if let Ok(mut guard) = state.lock() {
            guard.native_ready = false;
            guard.extension_version = None;
            guard.extension_protocol = None;
            guard.extension_error = Some("ENVIRONMENT_MISMATCH".into());
        }
        return Err(crate::error::ReviewError::new(
            "ENVIRONMENT_MISMATCH",
            "The extension and Host build types do not match.",
        ));
    }
    let protocol = match ping_protocol(payload) {
        Ok(protocol) => protocol,
        Err(error) => {
            if let Ok(mut guard) = state.lock() {
                guard.native_ready = false;
                guard.extension_version = None;
                guard.extension_protocol = None;
                guard.extension_error = Some(error.code.clone());
            }
            return Err(error);
        }
    };
    let extension_version = payload
        .get("extensionVersion")
        .and_then(Value::as_str)
        .filter(|version| stable_version(version))
        .map(str::to_string);
    if let Ok(mut guard) = state.lock() {
        guard.native_ready = true;
        guard.extension_version = extension_version;
        guard.extension_protocol = Some(protocol.negotiated);
        guard.extension_error = None;
    }
    #[cfg(unix)]
    confirm_after_handshake();
    if let Ok(guard) = state.lock() {
        let _ = guard.update_service.start_periodic();
    }
    let mut result = Map::new();
    result.insert("companionVersion".into(), json!(COMPANION_VERSION));
    result.insert("protocolVersion".into(), json!(BRIDGE_PROTOCOL_VERSION));
    result.insert(
        "negotiatedProtocolVersion".into(),
        json!(protocol.negotiated),
    );
    result.insert(
        "minSupportedProtocolVersion".into(),
        json!(BRIDGE_PROTOCOL_MIN_SUPPORTED),
    );
    result.insert(
        "maxSupportedProtocolVersion".into(),
        json!(BRIDGE_PROTOCOL_MAX_SUPPORTED),
    );
    result.insert("extensionOrigin".into(), json!(origin));
    result.insert("exclusiveAccess".into(), json!(true));
    result.insert("profile".into(), json!(paths::profile_name()));
    result.insert("buildKind".into(), json!(host_kind));
    if let Some(version) = payload.get("extensionVersion").and_then(Value::as_str) {
        result.insert("extensionVersion".into(), json!(version));
    }
    Ok(Value::Object(result))
}

pub(super) fn start_response(
    service: &crate::update::UpdateService,
    payload: Option<&Value>,
) -> Result<Value, crate::error::ReviewError> {
    let request: StartRequest = serde_json::from_value(payload.cloned().unwrap_or(Value::Null))
        .map_err(|_| crate::error::ReviewError::new("INVALID_INPUT", "Invalid start request."))?;
    let range = request.extension_protocol;
    if range.max < range.min {
        return Err(crate::error::ReviewError::new(
            "INVALID_INPUT",
            "Invalid start request.",
        ));
    }
    let operation = service.start_update(range.min, range.max)?;
    Ok(json!({ "operationId": operation.operation_id, "state": operation.phase }))
}

/// Validate one session announcement before it reaches the extension.
pub(super) fn runtime_status_from(
    args: Option<&Value>,
) -> Result<RuntimeStatus, crate::error::ReviewError> {
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase", deny_unknown_fields)]
    struct RuntimeStatusArgs {
        instance_id: String,
        companion_version: String,
        #[serde(default)]
        agent: Option<String>,
        #[serde(default)]
        running: bool,
    }
    let parsed: RuntimeStatusArgs = serde_json::from_value(args.cloned().unwrap_or(Value::Null))
        .map_err(|_| crate::error::ReviewError::new("INVALID_INPUT", "Invalid runtime status."))?;
    if !is_bridge_request_id(&parsed.instance_id)
        || !parsed.running
        || !stable_version(&parsed.companion_version)
    {
        return Err(crate::error::ReviewError::new(
            "INVALID_INPUT",
            "Invalid runtime status.",
        ));
    }
    Ok(RuntimeStatus {
        instance_id: parsed.instance_id,
        companion_version: parsed.companion_version,
        agent: parsed.agent.filter(|label| valid_agent_label(label)),
    })
}

/// Stable `major.minor.patch`, digits only.
fn stable_version(value: &str) -> bool {
    let parts: Vec<&str> = value.split('.').collect();
    parts.len() == 3
        && parts.iter().all(|part| {
            !part.is_empty() && part.len() <= 6 && part.bytes().all(|byte| byte.is_ascii_digit())
        })
}

/// Lowercase label a session may declare for itself.
fn valid_agent_label(value: &str) -> bool {
    crate::label::valid(value)
}
