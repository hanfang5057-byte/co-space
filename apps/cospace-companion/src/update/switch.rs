//! Journaled entry switching with recovery before browser reconnection.

use std::fs::{File, OpenOptions};
use std::io::{Read, Write};
#[cfg(unix)]
use std::os::unix::fs::{symlink, OpenOptionsExt};
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

use super::{manifest::stable_version, StagedRelease, UpdateLease, UpdateOperation};
use crate::{error::ReviewError, ids, json::sha256_hex, paths};

const MAX_BINARY_BYTES: u64 = 128 * 1024 * 1024;
const MAX_JOURNAL_BYTES: u64 = 4096;
#[cfg(unix)]
const BINARY_NAME: &str = "cospace-companion";
#[cfg(windows)]
const BINARY_NAME: &str = "cospace-companion.exe";

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
enum Phase {
    Prepared,
    Reconnecting,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Journal {
    schema_version: u32,
    old_version: String,
    old_sha256: String,
    new_version: String,
    new_sha256: String,
    phase: Phase,
}

/// Outcome of inspecting an interrupted switch.
#[derive(Debug, PartialEq, Eq)]
pub enum RecoveryStatus {
    /// No unfinished switch exists.
    None,
    /// An interrupted switch was restored to its previous entry.
    RolledBack,
    /// The switched entry is verified and awaits browser confirmation.
    AwaitingConfirmation,
    /// Windows launched a separate recovery process and this Host must exit.
    RecoveryScheduled,
}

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

#[cfg(windows)]
fn replace_error(error: &std::io::Error) -> ReviewError {
    if matches!(error.raw_os_error(), Some(5 | 32 | 33)) {
        ReviewError::new("SERVICE_DRAINING", "Close applications using the connector, then retry.")
            .in_domain("edge")
    } else {
        io_error()
    }
}

fn version_binary(root: &Path, version: &str) -> Result<PathBuf, ReviewError> {
    if !root.is_absolute() || !stable_version(version) {
        return Err(invalid());
    }
    let versions = root.join("versions");
    let directory = versions.join(version);
    for part in [&versions, &directory] {
        if !std::fs::symlink_metadata(part)
            .map_err(|_| io_error())?
            .file_type()
            .is_dir()
        {
            return Err(invalid());
        }
    }
    Ok(directory.join(BINARY_NAME))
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

#[cfg(unix)]
fn entry_version(root: &Path) -> Result<String, ReviewError> {
    let entry = root.join("bin").join(BINARY_NAME);
    let target = std::fs::read_link(entry).map_err(|_| invalid())?;
    let version = target
        .parent()
        .and_then(Path::file_name)
        .and_then(|v| v.to_str())
        .ok_or_else(invalid)?;
    if target != version_binary(root, version)? {
        return Err(invalid());
    }
    Ok(version.to_owned())
}

fn entry_matches(root: &Path, version: &str, digest: &str) -> Result<bool, ReviewError> {
    let binary = version_binary(root, version)?;
    if file_hash(&binary)? != digest {
        return Ok(false);
    }
    #[cfg(unix)]
    {
        Ok(entry_version(root)? == version)
    }
    #[cfg(windows)]
    {
        Ok(file_hash(&root.join("bin").join(BINARY_NAME))? == digest)
    }
}

fn sync_directory(directory: &Path) -> std::io::Result<()> {
    #[cfg(unix)]
    {
        File::open(directory)?.sync_all()
    }
    #[cfg(windows)]
    {
        let _ = directory;
        Ok(())
    }
}

fn journal_directory(root: &Path) -> PathBuf {
    root.join("update")
}
fn journal_path(root: &Path) -> PathBuf {
    journal_directory(root).join("switch-journal.json")
}

fn write_journal(root: &Path, journal: &Journal) -> Result<(), ReviewError> {
    let directory = journal_directory(root);
    paths::create_private_directory(&directory).map_err(|_| io_error())?;
    let bytes = serde_json::to_vec(journal).map_err(|_| invalid())?;
    if bytes.len() as u64 > MAX_JOURNAL_BYTES {
        return Err(invalid());
    }
    let temporary = directory.join(format!(".journal-{}.tmp", ids::create_id()));
    let mut options = OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    options.mode(0o600);
    let mut file = options.open(&temporary).map_err(|_| io_error())?;
    let result = (|| {
        file.write_all(&bytes)?;
        file.sync_all()?;
        drop(file);
        std::fs::rename(&temporary, journal_path(root))?;
        sync_directory(&directory)
    })();
    if result.is_err() {
        let _ = std::fs::remove_file(&temporary);
    }
    result.map_err(|_| io_error())
}

fn read_journal(root: &Path) -> Result<Option<Journal>, ReviewError> {
    let file = match File::open(journal_path(root)) {
        Ok(file) => file,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(_) => return Err(io_error()),
    };
    let mut bytes = Vec::new();
    file.take(MAX_JOURNAL_BYTES + 1)
        .read_to_end(&mut bytes)
        .map_err(|_| io_error())?;
    if bytes.len() as u64 > MAX_JOURNAL_BYTES {
        return Err(invalid());
    }
    let journal: Journal = serde_json::from_slice(&bytes).map_err(|_| invalid())?;
    let digest = |value: &str| {
        value.len() == 64
            && value
                .bytes()
                .all(|c| c.is_ascii_digit() || (b'a'..=b'f').contains(&c))
    };
    if journal.schema_version != 1
        || !stable_version(&journal.old_version)
        || !stable_version(&journal.new_version)
        || journal.old_version == journal.new_version
        || !digest(&journal.old_sha256)
        || !digest(&journal.new_sha256)
    {
        return Err(invalid());
    }
    Ok(Some(journal))
}

pub(super) fn journal_is_reconnecting(root: &Path) -> Result<bool, ReviewError> {
    Ok(read_journal(root)?.is_some_and(|journal| matches!(journal.phase, Phase::Reconnecting)))
}

#[cfg(unix)]
fn set_entry(root: &Path, version: &str) -> Result<(), ReviewError> {
    let target = version_binary(root, version)?;
    let directory = root.join("bin");
    let temporary = directory.join(format!(".entry-{}", ids::create_id()));
    symlink(target, &temporary).map_err(|_| io_error())?;
    let result = std::fs::rename(&temporary, directory.join(BINARY_NAME))
        .and_then(|()| sync_directory(&directory));
    if result.is_err() {
        let _ = std::fs::remove_file(&temporary);
    }
    result.map_err(|_| io_error())
}

#[cfg(windows)]
fn set_entry(root: &Path, version: &str) -> Result<(), ReviewError> {
    let target = version_binary(root, version)?;
    let expected = file_hash(&target)?;
    let directory = root.join("bin");
    let temporary = directory.join(format!(".entry-{}.tmp", ids::create_id()));
    let mut output = OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&temporary)
        .map_err(|_| io_error())?;
    let result = (|| {
        let mut input = File::open(&target)
            .map_err(|_| io_error())?
            .take(MAX_BINARY_BYTES + 1);
        let copied = std::io::copy(&mut input, &mut output).map_err(|_| io_error())?;
        if copied == 0 || copied > MAX_BINARY_BYTES {
            return Err(invalid());
        }
        output.sync_all().map_err(|_| io_error())?;
        drop(output);
        if file_hash(&temporary)? != expected {
            return Err(invalid());
        }
        std::fs::rename(&temporary, directory.join(BINARY_NAME)).map_err(|error| replace_error(&error))
    })();
    if result.is_err() {
        let _ = std::fs::remove_file(&temporary);
    }
    result
}

/// Switch a validated candidate after both Host and MCP leases have drained.
///
/// A journal is durable before the entry is changed. The caller must retain it
/// until the replacement Host confirms the browser handshake.
///
/// # Errors
/// Returns a safe error for an existing journal, unowned entry, changed binary,
/// missing lease, or filesystem failure. Recovery handles interrupted switches.
pub fn switch_entry(
    lease: &UpdateLease,
    root: &Path,
    candidate: &StagedRelease,
    old_version: &str,
) -> Result<(), ReviewError> {
    if !lease.fully_drained() || read_journal(root)?.is_some() {
        return Err(invalid());
    }
    if old_version == candidate.version
        || candidate.binary != version_binary(root, &candidate.version)?
        || file_hash(&candidate.binary)? != candidate.sha256
    {
        return Err(invalid());
    }
    let old_sha256 = file_hash(&version_binary(root, old_version)?)?;
    if !entry_matches(root, old_version, &old_sha256)? {
        return Err(invalid());
    }
    let mut journal = Journal {
        schema_version: 1,
        old_version: old_version.to_owned(),
        old_sha256,
        new_version: candidate.version.clone(),
        new_sha256: candidate.sha256.clone(),
        phase: Phase::Prepared,
    };
    write_journal(root, &journal)?;
    set_entry(root, &journal.new_version)?;
    journal.phase = Phase::Reconnecting;
    write_journal(root, &journal)
}

/// Recover a switch interrupted before reconnect, or validate one awaiting it.
///
/// # Errors
/// Fails closed if the journal, entry, or relevant binary has been altered.
pub fn recover_switch(lease: &UpdateLease, root: &Path) -> Result<RecoveryStatus, ReviewError> {
    if !lease.fully_drained() {
        return Err(invalid());
    }
    let Some(journal) = read_journal(root)? else {
        return Ok(RecoveryStatus::None);
    };
    match journal.phase {
        Phase::Prepared => {
            let old_active = entry_matches(root, &journal.old_version, &journal.old_sha256)?;
            let new_active = if old_active {
                false
            } else {
                entry_matches(root, &journal.new_version, &journal.new_sha256)?
            };
            if !old_active && !new_active {
                return Err(invalid());
            }
            if file_hash(&version_binary(root, &journal.old_version)?)? != journal.old_sha256 {
                return Err(invalid());
            }
            if !old_active {
                set_entry(root, &journal.old_version)?;
            }
            std::fs::remove_file(journal_path(root)).map_err(|_| io_error())?;
            Ok(RecoveryStatus::RolledBack)
        }
        Phase::Reconnecting => {
            if !entry_matches(root, &journal.new_version, &journal.new_sha256)? {
                return Err(invalid());
            }
            Ok(RecoveryStatus::AwaitingConfirmation)
        }
    }
}

/// Confirm a reconnected Host after verifying the active entry and candidate.
///
/// The caller must first validate the browser handshake and running version.
///
/// # Errors
/// Returns a safe error if the switch is absent, changed, or cannot be recorded.
pub fn confirm_switch(
    operation: &UpdateOperation,
    root: &Path,
    running_version: &str,
) -> Result<(), ReviewError> {
    verify_pending_switch(operation, root, running_version)?;
    std::fs::remove_file(journal_path(root)).map_err(|_| io_error())?;
    sync_directory(&journal_directory(root)).map_err(|_| io_error())
}

/// Verify the switched entry before recording a successful browser handshake.
///
/// # Errors
/// Returns a safe error if the pending journal, entry, or binary is invalid.
pub fn verify_pending_switch(
    _operation: &UpdateOperation,
    root: &Path,
    running_version: &str,
) -> Result<(), ReviewError> {
    let journal = read_journal(root)?.ok_or_else(invalid)?;
    if !matches!(journal.phase, Phase::Reconnecting)
        || journal.new_version != running_version
        || !entry_matches(root, &journal.new_version, &journal.new_sha256)?
    {
        return Err(invalid());
    }
    Ok(())
}
