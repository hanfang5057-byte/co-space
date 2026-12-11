//! Detached update helper. All input beyond the operation ID is local and verified.

use std::path::Path;
use std::time::{Duration, Instant};

use super::switch::journal_is_reconnecting;
use super::{
    begin_update, configured_update_key, read_update_state, recover_switch, switch_entry,
    validate_staged_release, validate_update_plan, write_update_state, RecoveryStatus, UpdateLease,
    UpdatePhase,
};
use crate::{error::ReviewError, ids, paths};

const HANDOFF_TIMEOUT: Duration = Duration::from_secs(10);
const AGENT_TIMEOUT: Duration = Duration::from_secs(120);
const HOST_TIMEOUT: Duration = Duration::from_secs(15);
const POLL_INTERVAL: Duration = Duration::from_millis(100);

/// Recover a pending switch before a new Host acquires its process lease.
///
/// # Errors
/// Fails closed if the journal cannot be verified or processes cannot drain.
pub fn recover_before_host() -> Result<RecoveryStatus, ReviewError> {
    let root = paths::install_root().ok_or_else(unavailable)?;
    let journal = root.join("update/switch-journal.json");
    match std::fs::symlink_metadata(journal) {
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            return Ok(RecoveryStatus::None)
        }
        Ok(metadata) if metadata.file_type().is_file() => {}
        _ => return Err(unavailable()),
    }
    let locks = paths::update_lock_directory().ok_or_else(unavailable)?;
    let operation = begin_update(&locks).map_err(|_| draining())?;
    if journal_is_reconnecting(&root)? {
        super::verify_pending_switch(&operation, &root, crate::version::COMPANION_VERSION)?;
        return Ok(RecoveryStatus::AwaitingConfirmation);
    }
    #[cfg(windows)]
    {
        use std::process::{Command, Stdio};
        let state = read_update_state(&root.join("update"))?.ok_or_else(unavailable)?;
        let key = configured_update_key().ok_or_else(unavailable)?;
        let (release, archive) = validate_update_plan(&operation, &root, &state.operation_id, key)?;
        let candidate = validate_staged_release(&root, &release, &archive)?;
        Command::new(candidate.binary_path())
            .args(["__update-recover", &state.operation_id])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .map_err(|_| unavailable())?;
        return Ok(RecoveryStatus::RecoveryScheduled);
    }
    #[cfg(unix)]
    {
        let mut lease = operation.drain().map_err(|_| draining())?;
        lease.try_acquire_mcp().map_err(|_| draining())?;
        lease.try_acquire_host().map_err(|_| draining())?;
        let outcome = recover_switch(&lease, &root)?;
        if outcome == RecoveryStatus::RolledBack {
            if let Some(state) = read_update_state(&root.join("update"))? {
                phase(
                    &root,
                    &state.operation_id,
                    UpdatePhase::Retryable,
                    Some("UNAVAILABLE"),
                )?;
            }
        }
        Ok(outcome)
    }
}

fn unavailable() -> ReviewError {
    ReviewError::new("UNAVAILABLE", "The update helper is unavailable.")
}

fn draining() -> ReviewError {
    ReviewError::new(
        "SERVICE_DRAINING",
        "Close the AI assistant and retry the update.",
    )
}

fn phase(root: &Path, id: &str, phase: UpdatePhase, code: Option<&str>) -> Result<(), ReviewError> {
    let directory = root.join("update");
    let mut state = read_update_state(&directory)?.ok_or_else(unavailable)?;
    if state.operation_id != id {
        return Err(unavailable());
    }
    state.phase = phase;
    state.error_code = code.map(str::to_owned);
    write_update_state(&directory, &state)
}

fn wait_for_lease(
    lease: &mut UpdateLease,
    host: bool,
    timeout: Duration,
) -> Result<(), ReviewError> {
    let deadline = Instant::now() + timeout;
    loop {
        let result = if host {
            lease.try_acquire_host()
        } else {
            lease.try_acquire_mcp()
        };
        match result {
            Ok(()) => return Ok(()),
            Err(error)
                if error.kind() == fs2::lock_contended_error().kind()
                    && Instant::now() < deadline =>
            {
                std::thread::sleep(POLL_INTERVAL)
            }
            Err(error) if error.kind() == fs2::lock_contended_error().kind() => {
                return Err(draining())
            }
            Err(_) => {
                return Err(ReviewError::new(
                    "IO_ERROR",
                    "The update lock is unavailable.",
                ))
            }
        }
    }
}

/// Apply an already prepared user-confirmed operation in a separate process.
///
/// `id` is the only accepted argument; all paths are derived from the user's
/// private install root and the signed plan is verified again before switching.
///
/// # Errors
/// Returns a safe error when trust, locks, candidate, recovery or switching fails.
pub fn run_update_helper(id: &str) -> Result<(), ReviewError> {
    if !ids::is_compact_id(id) {
        return Err(unavailable());
    }
    let root = paths::install_root().ok_or_else(unavailable)?;
    let locks = paths::update_lock_directory().ok_or_else(unavailable)?;
    let key = configured_update_key().ok_or_else(unavailable)?;
    let deadline = Instant::now() + HANDOFF_TIMEOUT;
    let operation = loop {
        match begin_update(&locks) {
            Ok(operation) => break operation,
            Err(error)
                if error.kind() == fs2::lock_contended_error().kind()
                    && Instant::now() < deadline =>
            {
                std::thread::sleep(POLL_INTERVAL)
            }
            Err(_) => return Err(draining()),
        }
    };
    let candidate = match (|| {
        let (release, archive) = validate_update_plan(&operation, &root, id, key)?;
        validate_staged_release(&root, &release, &archive)
    })() {
        Ok(candidate) => candidate,
        Err(error) => {
            let code = if error.code == "IO_ERROR" {
                "IO_ERROR"
            } else {
                "INVALID_RESPONSE"
            };
            let _ = phase(&root, id, UpdatePhase::Failed, Some(code));
            return Err(error);
        }
    };
    let previous_version = read_update_state(&root.join("update"))?
        .filter(|state| state.operation_id == id)
        .and_then(|state| state.previous_version)
        .ok_or_else(unavailable)?;
    let mut lease = operation.drain().map_err(|_| draining())?;
    let result = (|| {
        phase(&root, id, UpdatePhase::WaitingForAgents, None)?;
        wait_for_lease(&mut lease, false, AGENT_TIMEOUT)?;
        phase(&root, id, UpdatePhase::Switching, None)?;
        wait_for_lease(&mut lease, true, HOST_TIMEOUT)?;
        switch_entry(&lease, &root, &candidate, &previous_version)?;
        phase(&root, id, UpdatePhase::Reconnecting, None)
    })();
    if let Err(error) = &result {
        let recovered = recover_switch(&lease, &root);
        let next = if matches!(recovered, Ok(RecoveryStatus::AwaitingConfirmation)) {
            UpdatePhase::Reconnecting
        } else if error.code == "SERVICE_DRAINING" {
            UpdatePhase::Retryable
        } else {
            UpdatePhase::Failed
        };
        let code = match error.code.as_str() {
            "SERVICE_DRAINING" => "SERVICE_DRAINING",
            "IO_ERROR" => "IO_ERROR",
            _ => "INVALID_RESPONSE",
        };
        let _ = phase(&root, id, next, Some(code));
    }
    result
}

/// Recover a prepared Windows switch from a separate verified executable.
///
/// # Errors
/// Fails closed on an invalid plan, occupied process leases, or failed rollback.
#[cfg(windows)]
pub fn run_recovery_helper(id: &str) -> Result<(), ReviewError> {
    if !ids::is_compact_id(id) {
        return Err(unavailable());
    }
    let root = paths::install_root().ok_or_else(unavailable)?;
    let locks = paths::update_lock_directory().ok_or_else(unavailable)?;
    let key = configured_update_key().ok_or_else(unavailable)?;
    let deadline = Instant::now() + HANDOFF_TIMEOUT;
    let operation = loop {
        match begin_update(&locks) {
            Ok(operation) => break operation,
            Err(error)
                if error.kind() == fs2::lock_contended_error().kind()
                    && Instant::now() < deadline =>
            {
                std::thread::sleep(POLL_INTERVAL)
            }
            Err(_) => return Err(draining()),
        }
    };
    let (release, archive) = validate_update_plan(&operation, &root, id, key)?;
    let _ = validate_staged_release(&root, &release, &archive)?;
    let mut lease = operation.drain().map_err(|_| draining())?;
    wait_for_lease(&mut lease, false, AGENT_TIMEOUT)?;
    wait_for_lease(&mut lease, true, HOST_TIMEOUT)?;
    if recover_switch(&lease, &root)? != RecoveryStatus::RolledBack {
        return Err(unavailable());
    }
    phase(&root, id, UpdatePhase::Retryable, Some("UNAVAILABLE"))
}
