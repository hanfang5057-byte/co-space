//! Public error envelope shared with the TypeScript kernel and extension.
//!
//! Tool results must not leak internal details. The extension and the reference
//! `publicError()` helper turn a known review error into
//! `{ code, faultDomain, message, details }`, and anything else into the opaque
//! `INTERNAL` envelope. The same mapping is repeated here so an Agent sees
//! identical text whichever Companion build answers it.
//!
//! The four code sets below mirror `packages/diagnostics`; a unit test compares
//! them with `contract/error-codes.json`, which `scripts/generate-companion-codes.mts`
//! exports from the TypeScript source. Adding a code means updating that source
//! and regenerating the manifest, so the two Companions cannot disagree about
//! what is safe to show or which domain owns a failure.
#![deny(missing_docs)]

use serde_json::{json, Map, Value};

/// Codes whose origin is the review kernel.
const CORE_CODES: &[&str] = &[
    "ANCHOR_STALE",
    "BACKUP_INTEGRITY",
    "COMMENT_ALREADY_PROCESSED",
    "COMMENT_BUSY",
    "COMMENT_NOT_FOUND",
    "COMMENT_NOT_SENDABLE",
    "CONFLICT",
    "DATA_LAYOUT_MIGRATION_REQUIRED",
    "DATA_LAYOUT_MISMATCH",
    "DATA_MIGRATION_INVALID",
    "DECISION_CONFLICT",
    "DOCUMENT_EXISTS",
    "DOCUMENT_NOT_FOUND",
    "EDIT_REQUIRES_UNANNOTATED_DOCUMENT",
    "FOLDER_AMBIGUOUS",
    "FOLDER_NOT_EMPTY",
    "FOLDER_NOT_FOUND",
    "INVALID_INPUT",
    "INVALID_RANGE",
    "OPERATION_ID_CONFLICT",
    "OPERATION_EXPIRED",
    "OVERLAPPING_SUGGESTION",
    "SEND_CONFLICT",
    "SEND_NOT_FOUND",
    "SUGGESTION_NOT_FOUND",
    "TREE_CONFLICT",
    "UNSUPPORTED_SCHEMA",
    "VERSION_CONFLICT",
];

/// Codes produced while talking to another component or by the OS.
const EXTERNAL_CODES: &[&str] = &[
    "IO_ERROR",
    "LOCAL_SERVER_START_TIMEOUT",
    "LOCAL_SERVER_UNAVAILABLE",
    "NETWORK_UNAVAILABLE",
    "PERMISSION_DENIED",
    "PORT_IN_USE",
    "SQLITE_BUSY",
    "SQLITE_LOCKED",
    "STORAGE_FULL",
    "UNAVAILABLE",
];

/// Codes produced at the boundary between components.
const EDGE_CODES: &[&str] = &[
    "BRIDGE_PROTOCOL_MISMATCH",
    "ENVIRONMENT_MISMATCH",
    "EXTENSION_OFFLINE",
    "EXTENSION_OPERATION_FAILED",
    "FORBIDDEN",
    "HOST_OUTDATED",
    "INVALID_CURSOR",
    "INVALID_RESPONSE",
    "LIMIT_EXCEEDED",
    "LOCAL_SERVER_BUILD_MISMATCH",
    "LOCAL_SERVER_PROTOCOL_MISMATCH",
    "LOCAL_SERVER_REQUEST_FAILED",
    "LOCAL_SERVER_SESSION_FAILED",
    "LOCAL_SERVER_VERSION_MISMATCH",
    "METHOD_NOT_FOUND",
    "PLUGIN_UPGRADE_REQUIRED",
    "REQUEST_FAILED",
    "REQUEST_TOO_LARGE",
    "RESULT_TOO_LARGE",
    "SERVICE_DRAINING",
    "UNAUTHORIZED",
    "UPDATE_COMPANION",
    "UPDATE_EXTENSION",
];

/// Codes that may appear verbatim in a public envelope.
const SAFE_CODES: &[&str] = &[
    "ACTIVE_MCP_CLIENTS",
    "ALREADY_EXISTS",
    "ANCHOR_STALE",
    "BACKUP_INTEGRITY",
    "BRIDGE_PROTOCOL_MISMATCH",
    "COMMENT_ALREADY_PROCESSED",
    "COMMENT_BUSY",
    "COMMENT_NOT_FOUND",
    "COMMENT_NOT_SENDABLE",
    "CONFLICT",
    "DATA_LAYOUT_MIGRATION_REQUIRED",
    "DATA_LAYOUT_MISMATCH",
    "DATA_MIGRATION_INVALID",
    "DECISION_CONFLICT",
    "DOCUMENT_EXISTS",
    "DOCUMENT_NOT_FOUND",
    "EDIT_REQUIRES_UNANNOTATED_DOCUMENT",
    "ENVIRONMENT_MISMATCH",
    "EXTENSION_OFFLINE",
    "EXTENSION_OPERATION_FAILED",
    "FOLDER_AMBIGUOUS",
    "FOLDER_NOT_EMPTY",
    "FOLDER_NOT_FOUND",
    "FORBIDDEN",
    "HOST_OUTDATED",
    "INTERNAL_ERROR",
    "INVALID_CURSOR",
    "INVALID_INPUT",
    "INVALID_RANGE",
    "INVALID_RESPONSE",
    "IO_ERROR",
    "LIMIT_EXCEEDED",
    "LOCAL_SERVER_BUILD_MISMATCH",
    "LOCAL_SERVER_PROTOCOL_MISMATCH",
    "LOCAL_SERVER_REQUEST_FAILED",
    "LOCAL_SERVER_RUNTIME_MISSING",
    "LOCAL_SERVER_SESSION_FAILED",
    "LOCAL_SERVER_START_TIMEOUT",
    "LOCAL_SERVER_UNAVAILABLE",
    "LOCAL_SERVER_VERSION_MISMATCH",
    "METHOD_NOT_FOUND",
    "NETWORK_UNAVAILABLE",
    "OPERATION_ID_CONFLICT",
    "OPERATION_EXPIRED",
    "OVERLAPPING_SUGGESTION",
    "PERMISSION_DENIED",
    "PLUGIN_UPGRADE_REQUIRED",
    "PORT_IN_USE",
    "REQUEST_FAILED",
    "REQUEST_TOO_LARGE",
    "RESULT_TOO_LARGE",
    "RUNTIME_ASSETS_INVALID",
    "RUNTIME_INSTALL_CONFLICT",
    "RUNTIME_INTEGRITY_FAILED",
    "SEND_CONFLICT",
    "SEND_NOT_FOUND",
    "SERVICE_ALREADY_RUNNING",
    "SERVICE_DRAINING",
    "SERVICE_RESTART_CONFLICT",
    "SERVICE_STATE_UNCERTAIN",
    "SERVICE_STOPPING",
    "SESSION_UNAVAILABLE",
    "SQLITE_BUSY",
    "SQLITE_LOCKED",
    "STORAGE_FULL",
    "SUGGESTION_NOT_FOUND",
    "TREE_CONFLICT",
    "UNAUTHORIZED",
    "UNAVAILABLE",
    "UNSUPPORTED_SCHEMA",
    "UPDATE_COMPANION",
    "UPDATE_EXTENSION",
    "VERSION_CONFLICT",
];

/// Default user-facing text when a known error carries no message.
pub const DEFAULT_MESSAGE: &str = "CoSpace could not complete the operation.";

/// One failure surfaced to an Agent.
#[derive(Debug, Clone)]
pub struct ReviewError {
    /// Stable machine-readable code.
    pub code: String,
    /// Message safe to show in a tool result.
    pub message: String,
    /// Structured, non-sensitive details for the Agent.
    pub details: Value,
    /// Fault domain override; derived from the code when absent.
    pub fault_domain: Option<String>,
}

impl ReviewError {
    /// Build a known review error with an empty details object.
    pub fn new(code: &str, message: impl Into<String>) -> Self {
        Self {
            code: code.to_string(),
            message: message.into(),
            details: json!({}),
            fault_domain: None,
        }
    }

    /// Build a review error with structured details.
    pub fn with_details(code: &str, message: impl Into<String>, details: Value) -> Self {
        Self {
            code: code.to_string(),
            message: message.into(),
            details,
            fault_domain: None,
        }
    }

    /// Record the component that observed the failure.
    pub fn in_domain(mut self, domain: &str) -> Self {
        self.fault_domain = Some(domain.to_string());
        self
    }

    /// Rebuild a failure reported by the extension bridge.
    pub fn from_bridge(code: Option<&str>, message: Option<&str>) -> Self {
        Self::new(
            code.unwrap_or("INTERNAL_ERROR"),
            message.unwrap_or(DEFAULT_MESSAGE),
        )
    }

    /// Normalise the code the way `safeErrorCode()` does.
    fn safe_code(&self) -> &str {
        if SAFE_CODES.contains(&self.code.as_str()) {
            &self.code
        } else {
            "INTERNAL_ERROR"
        }
    }

    /// Whether the failure may be described to the caller.
    pub fn is_known(&self) -> bool {
        self.safe_code() != "INTERNAL_ERROR"
    }

    /// Public envelope for a tool result or diagnostic.
    pub fn public_envelope(&self) -> Value {
        if !self.is_known() {
            return json!({
                "code": "INTERNAL",
                "faultDomain": self.fault_domain(),
                "message": DEFAULT_MESSAGE,
                "details": {},
            });
        }
        let message = if self.message.is_empty() {
            DEFAULT_MESSAGE
        } else {
            &self.message
        };
        let mut envelope = Map::new();
        envelope.insert("code".into(), Value::String(self.safe_code().to_string()));
        envelope.insert("faultDomain".into(), Value::String(self.fault_domain()));
        envelope.insert("message".into(), Value::String(message.to_string()));
        envelope.insert("details".into(), self.details.clone());
        Value::Object(envelope)
    }

    /// Fault domain used in public envelopes.
    pub fn fault_domain(&self) -> String {
        if let Some(domain) = &self.fault_domain {
            if matches!(domain.as_str(), "core" | "edge" | "external" | "unknown") {
                return domain.clone();
            }
        }
        fault_domain_for(self.safe_code()).to_string()
    }
}

/// Map a safe error code to its fault domain, mirroring `safeFaultDomain()`.
pub fn fault_domain_for(code: &str) -> &'static str {
    if EXTERNAL_CODES.contains(&code) {
        "external"
    } else if CORE_CODES.contains(&code) {
        "core"
    } else if EDGE_CODES.contains(&code) {
        "edge"
    } else {
        "unknown"
    }
}

/// Argument validation failure, matching `invalidInput()` in the reference.
pub fn invalid_input() -> ReviewError {
    ReviewError::new("INVALID_INPUT", "Invalid tool arguments")
}

/// Missing document failure used by read paths.
pub fn document_not_found() -> ReviewError {
    ReviewError::with_details("DOCUMENT_NOT_FOUND", "Document not found", json!({}))
        .in_domain("core")
}

/// Missing suggestion failure used by list paths.
pub fn suggestion_not_found() -> ReviewError {
    ReviewError::new("SUGGESTION_NOT_FOUND", "Suggestion not found")
}

/// Failure used when the browser bridge is unreachable.
pub fn extension_offline() -> ReviewError {
    ReviewError::new(
        "EXTENSION_OFFLINE",
        "Browser extension is offline. Open the CoSpace extension popup and connect the bridge.",
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn known_codes_keep_their_message_and_domain() {
        let error = ReviewError::new("VERSION_CONFLICT", "Document changed; read it again");
        let envelope = error.public_envelope();
        assert_eq!(envelope["code"], "VERSION_CONFLICT");
        assert_eq!(envelope["faultDomain"], "core");
        assert_eq!(envelope["message"], "Document changed; read it again");
        assert_eq!(envelope["details"], json!({}));
    }

    #[test]
    fn unknown_codes_become_the_opaque_internal_envelope() {
        let error = ReviewError::new("SOMETHING_NEW", "secret detail");
        let envelope = error.public_envelope();
        assert_eq!(envelope["code"], "INTERNAL");
        assert_eq!(envelope["message"], DEFAULT_MESSAGE);
        assert_eq!(envelope["faultDomain"], "unknown");
    }

    #[test]
    fn invalid_input_is_a_core_failure_in_the_reference_mapping() {
        assert_eq!(invalid_input().fault_domain(), "core");
    }

    #[test]
    fn error_code_tables_match_the_typescript_source() {
        let manifest: Value = serde_json::from_str(include_str!("../contract/error-codes.json"))
            .expect("contract/error-codes.json must be valid JSON");
        for (key, table) in [
            ("safe", SAFE_CODES),
            ("core", CORE_CODES),
            ("edge", EDGE_CODES),
            ("external", EXTERNAL_CODES),
        ] {
            let mut expected: Vec<&str> = manifest[key]
                .as_array()
                .expect("each set must be an array")
                .iter()
                .map(|value| value.as_str().expect("each code must be a string"))
                .collect();
            let mut actual: Vec<&str> = table.to_vec();
            expected.sort_unstable();
            actual.sort_unstable();
            assert_eq!(
                actual, expected,
                "{key} codes drifted from packages/diagnostics; regenerate the manifest"
            );
        }
    }
}
