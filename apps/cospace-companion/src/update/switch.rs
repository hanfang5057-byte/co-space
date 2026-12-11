//! Atomic replacement of the stable Companion entry after staging.
//!
//! `bin/cospace-companion` is a symlink into an immutable version directory, so
//! switching versions is one `rename` of a temporary link. The link itself is
//! the durable record of which version is active: there is deliberately no
//! second journal that could disagree with it. Recovery therefore only has to
//! compare the persisted status with the link on the next start.
//!
//! This module is Unix-only. Windows cannot replace a running executable, so a
//! Windows build reports `check`/`status` capability but never applies an
//! update; see [`super::UpdateService::can_apply`].

use std::fs::File;
use std::io::{ErrorKind, Read};
use std::os::unix::fs::symlink;
use std::path::{Path, PathBuf};

use crate::error::ReviewError;
use crate::ids;
use crate::json::sha256_hex;
use crate::paths;

use super::manifest::stable_version;
use super::{read_update_state, write_update_state, StagedRelease, UpdatePhase, UpdateState};

const BINARY_NAME: &str = "cospace-companion";
const MAX_BINARY_BYTES: u64 = 128 * 1024 * 1024;
/// Stable error code used when a stale operation needs a fresh start.
const RETRY_CODE: &str = "UNAVAILABLE";

fn invalid() -> ReviewError {
    ReviewError::new(
        "INVALID_RESPONSE",
        "The update switch could not be verified.",
    )
    .in_domain("edge")
}

fn io_error() -> ReviewError {
    ReviewError::new("IO_ERROR", "The update switch could not be completed.").in_domain("external")
}

fn version_path(root: &Path, version: &str) -> Result<PathBuf, ReviewError> {
    if !root.is_absolute() || !stable_version(version) {
        return Err(invalid());
    }
    Ok(root.join("versions").join(version).join(BINARY_NAME))
}

fn entry_path(root: &Path) -> PathBuf {
    root.join("bin").join(BINARY_NAME)
}

fn file_hash(path: &Path) -> Result<String, ReviewError> {
    let metadata = std::fs::symlink_metadata(path).map_err(|_| io_error())?;
    if !metadata.file_type().is_file() || metadata.len() == 0 || metadata.len() > MAX_BINARY_BYTES {
        return Err(invalid());
    }
    let mut bytes = Vec::new();
    File::open(path)
        .map_err(|_| io_error())?
        .take(MAX_BINARY_BYTES + 1)
        .read_to_end(&mut bytes)
        .map_err(|_| io_error())?;
    if bytes.is_empty() || bytes.len() as u64 > MAX_BINARY_BYTES {
        return Err(invalid());
    }
    Ok(sha256_hex(&bytes))
}

/// Read the version the stable entry currently points at.
///
/// Returns `None` when the entry is missing or does not resolve to exactly
/// `versions/<version>/cospace-companion`, so a foreign entry is never reported
/// as one of ours.
///
/// # Errors
/// Returns a safe error only if an existing entry cannot be inspected.
pub fn entry_version(root: &Path) -> Result<Option<String>, ReviewError> {
    let entry = entry_path(root);
    let target = match std::fs::read_link(&entry) {
        Ok(target) => target,
        Err(error) if error.kind() == ErrorKind::NotFound => return Ok(None),
        Err(error) if error.kind() == ErrorKind::InvalidInput => return Ok(None),
        Err(_) => return Err(io_error()),
    };
    let Some(version) = target
        .parent()
        .and_then(Path::file_name)
        .and_then(|name| name.to_str())
    else {
        return Ok(None);
    };
    if target != version_path(root, version)? {
        return Ok(None);
    }
    Ok(Some(version.to_owned()))
}

/// Whether the stable entry currently resolves to `version`.
///
/// # Errors
/// Returns a safe error only if the entry cannot be inspected.
pub fn entry_matches(root: &Path, version: &str) -> Result<bool, ReviewError> {
    Ok(entry_version(root)?.as_deref() == Some(version))
}

fn sync_directory(directory: &Path) -> std::io::Result<()> {
    File::open(directory)?.sync_all()
}

/// Point the stable entry at an already staged candidate.
///
/// The candidate is re-hashed immediately before the swap and the current entry
/// must still belong to `previous_version`, so a concurrent or foreign change is
/// never overwritten silently. The swap is a single `rename` of a temporary
/// link: a crash leaves either the old or the new entry, never a partial one.
///
/// # Errors
/// Returns a safe error if the candidate is missing or altered, the current
/// entry is not the expected previous version, or the link cannot be replaced.
pub fn flip_entry(
    root: &Path,
    previous_version: &str,
    candidate: &StagedRelease,
) -> Result<(), ReviewError> {
    if previous_version == candidate.version {
        return Err(invalid());
    }
    let target = version_path(root, &candidate.version)?;
    let metadata = std::fs::symlink_metadata(&target).map_err(|_| io_error())?;
    if !metadata.file_type().is_file() || file_hash(&target)? != candidate.sha256 {
        return Err(invalid());
    }
    match std::fs::symlink_metadata(entry_path(root)) {
        Err(error) if error.kind() == ErrorKind::NotFound => {}
        Ok(metadata) if metadata.file_type().is_symlink() => {
            if !entry_matches(root, previous_version)? {
                return Err(invalid());
            }
        }
        _ => return Err(invalid()),
    }
    let directory = root.join("bin");
    paths::create_private_directory(&directory).map_err(|_| io_error())?;
    let temporary = directory.join(format!(".entry-{}", ids::create_id()));
    symlink(&target, &temporary).map_err(|_| io_error())?;
    let result =
        std::fs::rename(&temporary, entry_path(root)).and_then(|()| sync_directory(&directory));
    if result.is_err() {
        let _ = std::fs::remove_file(&temporary);
    }
    result.map_err(|_| io_error())
}

/// Verify that the stable entry was switched to the running version.
///
/// # Errors
/// Returns a safe error when the entry is missing or points elsewhere.
pub fn confirm_switch(root: &Path, running_version: &str) -> Result<(), ReviewError> {
    if !entry_matches(root, running_version)? {
        return Err(invalid());
    }
    Ok(())
}

/// Reconcile persisted status with the entry after an interrupted update.
///
/// A crash can leave the status one phase behind the link. The link is
/// authoritative: when it already points at the recorded target the operation
/// continues in `reconnecting`; otherwise it is offered for retry. Unreadable
/// status is removed so a corrupt file cannot permanently disable the feature.
///
/// # Errors
/// Returns a safe error only if the reconciled status cannot be written.
pub fn reconcile_startup(root: &Path) -> Result<(), ReviewError> {
    let directory = root.join("update");
    let mut state = match read_update_state(&directory) {
        Ok(Some(state)) => state,
        Ok(None) => return Ok(()),
        Err(error) => {
            if error.code == "INVALID_RESPONSE" {
                let _ = std::fs::remove_file(directory.join("update-state.json"));
            }
            return Ok(());
        }
    };
    let entry = entry_version(root)?;
    let phase = match state.phase {
        UpdatePhase::Downloading
        | UpdatePhase::Verifying
        | UpdatePhase::Staged
        | UpdatePhase::Switching => {
            if entry.as_deref() == Some(state.version.as_str()) {
                UpdatePhase::Reconnecting
            } else {
                UpdatePhase::Retryable
            }
        }
        UpdatePhase::Reconnecting if entry.as_deref() != Some(state.version.as_str()) => {
            UpdatePhase::Retryable
        }
        _ => return Ok(()),
    };
    if phase == state.phase {
        return Ok(());
    }
    apply_phase(&mut state, phase);
    write_update_state(&directory, &state)
}

fn apply_phase(state: &mut UpdateState, phase: UpdatePhase) {
    state.phase = phase.clone();
    state.error_code = matches!(phase, UpdatePhase::Retryable).then(|| RETRY_CODE.to_owned());
}
