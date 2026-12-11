//! Bounded and validated persistent status for a Companion update.

use std::fs::OpenOptions;
use std::io::{Read, Write};
use std::path::Path;

use serde::{Deserialize, Serialize};

use crate::{error::ReviewError, ids, paths};

const MAX_STATE_BYTES: u64 = 256 * 1024;

/// Progress of one explicit update operation.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum UpdatePhase {
    /// A signed release is available.
    Available,
    /// Downloading the signed archive.
    Downloading,
    /// Checking the downloaded archive.
    Verifying,
    /// The candidate has been staged.
    Staged,
    /// Accepted for wire compatibility with older hosts; never produced now
    /// that switching does not wait for other processes.
    WaitingForAgents,
    /// Switching the entry and registrations.
    Switching,
    /// Waiting for confirmation from the new Host.
    Reconnecting,
    /// The new Host has confirmed the operation.
    Succeeded,
    /// The operation failed and requires user action.
    Failed,
    /// Accepted for wire compatibility with older hosts; a failed switch keeps
    /// the previous entry instead of restoring it in a separate phase.
    Rollback,
    /// The operation can be retried.
    Retryable,
}

/// Public, path-free update status persisted across Host restarts.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct UpdateState {
    /// Status format revision; currently 1.
    pub schema_version: u32,
    /// Unique identifier of the user-initiated operation.
    pub operation_id: String,
    /// The validated target version.
    pub version: String,
    /// Version of the running Host when the user requested the update.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub previous_version: Option<String>,
    /// Current operation phase.
    pub phase: UpdatePhase,
    /// Number of archive bytes downloaded, when available.
    pub downloaded_bytes: Option<u64>,
    /// Signed archive size, when available.
    pub total_bytes: Option<u64>,
    /// Stable error code when an operation cannot proceed.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error_code: Option<String>,
}

fn io_error() -> ReviewError {
    ReviewError::new("IO_ERROR", "The update state is unavailable.").in_domain("external")
}

fn invalid() -> ReviewError {
    ReviewError::new("INVALID_RESPONSE", "The update state is invalid.").in_domain("edge")
}

fn validate(state: &UpdateState) -> Result<(), ReviewError> {
    let version: Vec<_> = state.version.split('.').collect();
    let version_valid = version.len() == 3
        && version.iter().all(|part| {
            !part.is_empty()
                && (part.len() == 1 || !part.starts_with('0'))
                && part.bytes().all(|byte| byte.is_ascii_digit())
                && part.parse::<u64>().is_ok()
        });
    let progress_valid = match (state.downloaded_bytes, state.total_bytes) {
        (None, None) => true,
        (Some(downloaded), Some(total)) => {
            total > 0 && total <= 128 * 1024 * 1024 && downloaded <= total
        }
        _ => false,
    };
    if state.schema_version != 1
        || !ids::is_compact_id(&state.operation_id)
        || !version_valid
        || state
            .previous_version
            .as_deref()
            .is_some_and(|version| !super::manifest::stable_version(version))
        || !progress_valid
        || state.error_code.as_deref().is_some_and(|code| {
            !matches!(
                code,
                "IO_ERROR"
                    | "INVALID_RESPONSE"
                    | "NETWORK_UNAVAILABLE"
                    | "SERVICE_DRAINING"
                    | "STORAGE_FULL"
                    | "UNAVAILABLE"
            )
        })
    {
        return Err(invalid());
    }
    Ok(())
}

/// Read and validate the last operation status, if present.
///
/// # Errors
/// Returns a safe error if the file cannot be read or its contents are invalid.
pub fn read_update_state(directory: &Path) -> Result<Option<UpdateState>, ReviewError> {
    let file = match std::fs::File::open(directory.join("update-state.json")) {
        Ok(file) => file,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(_) => return Err(io_error()),
    };
    let mut bytes = Vec::new();
    file.take(MAX_STATE_BYTES + 1)
        .read_to_end(&mut bytes)
        .map_err(|_| io_error())?;
    if bytes.len() as u64 > MAX_STATE_BYTES {
        return Err(invalid());
    }
    let state: UpdateState = serde_json::from_slice(&bytes).map_err(|_| invalid())?;
    validate(&state)?;
    Ok(Some(state))
}

/// Atomically replace the path-free status after validating its fields.
///
/// The caller serializes writers using the update operation lock.
///
/// # Errors
/// Returns a safe error if validation or a filesystem operation fails.
pub fn write_update_state(directory: &Path, state: &UpdateState) -> Result<(), ReviewError> {
    validate(state)?;
    let bytes = serde_json::to_vec(state).map_err(|_| invalid())?;
    if bytes.len() as u64 > MAX_STATE_BYTES {
        return Err(invalid());
    }
    paths::create_private_directory(directory).map_err(|_| io_error())?;
    let temporary = directory.join(format!(".update-state-{}.tmp", ids::create_id()));
    let mut options = OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let mut file = options.open(&temporary).map_err(|_| io_error())?;
    let result = (|| {
        file.write_all(&bytes)?;
        file.sync_all()?;
        drop(file);
        std::fs::rename(&temporary, directory.join("update-state.json"))
    })();
    if result.is_err() {
        let _ = std::fs::remove_file(&temporary);
    }
    result.map_err(|_| io_error())
}
