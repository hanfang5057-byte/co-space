//! Non-blocking release checks owned by the running Native Messaging Host.

use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use serde::Serialize;

use super::plan::{save_update_plan, UpdateProof};
use super::{
    begin_update, check_and_record_release, download_archive, read_update_state, stage_release,
    validate_staged_release, validate_update_plan, write_update_state, StagedRelease, TrustedKey,
    UpdateOperation, UpdatePhase, UpdateSource, UpdateState, VerifiedRelease,
};
use crate::version::COMPANION_VERSION;
use crate::{error::ReviewError, ids};

const CHECK_INTERVAL: Duration = Duration::from_secs(24 * 60 * 60);
const FAILURE_RETRY_INTERVAL: Duration = Duration::from_secs(60 * 60);

/// Path-free result of checking for an authenticated update.
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateCheck {
    /// One of `checking`, `available`, `up_to_date`, `current_newer`, or `unavailable`.
    pub state: &'static str,
    /// Current Host version.
    pub current_version: &'static str,
    /// Latest verified version, when a check succeeded.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub latest_version: Option<String>,
    /// Safe error code when checking failed.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error_code: Option<String>,
}

struct CheckState {
    status: UpdateCheck,
    candidate: Option<VerifiedRelease>,
    last_attempt: Option<Instant>,
    in_flight: bool,
    operation: Option<UpdateState>,
    staged: Option<StagedRelease>,
    apply_requested: bool,
    helper_launched: bool,
    periodic_started: bool,
}

/// Shared asynchronous checker; it does not download or apply an update.
#[derive(Clone)]
pub struct UpdateService {
    state: Arc<Mutex<CheckState>>,
    source: Arc<dyn UpdateSource + Send + Sync>,
    key: Option<TrustedKey<'static>>,
    lock_directory: PathBuf,
    state_directory: PathBuf,
}

impl UpdateService {
    /// Construct a checker with a trusted build key and bounded source.
    pub fn new(
        source: Arc<dyn UpdateSource + Send + Sync>,
        key: Option<TrustedKey<'static>>,
        lock_directory: PathBuf,
        state_directory: PathBuf,
    ) -> Self {
        Self {
            state: Arc::new(Mutex::new(CheckState {
                status: UpdateCheck {
                    state: "unavailable",
                    current_version: COMPANION_VERSION,
                    latest_version: None,
                    error_code: Some("UNAVAILABLE".into()),
                },
                candidate: None,
                last_attempt: None,
                in_flight: false,
                operation: None,
                staged: None,
                apply_requested: false,
                helper_launched: false,
                periodic_started: false,
            })),
            source,
            key,
            lock_directory,
            state_directory,
        }
    }

    /// Whether this build has a configured signing key.
    pub fn can_check(&self) -> bool {
        self.key.is_some()
    }

    /// Return the current check state without starting network work.
    pub fn status(&self) -> UpdateCheck {
        self.state
            .lock()
            .map(|state| state.status.clone())
            .unwrap_or_else(|_| unavailable("INTERNAL_ERROR"))
    }

    /// Whether this Host can launch a detached updater on its current platform.
    pub fn can_apply(&self) -> bool {
        cfg!(unix) && self.key.is_some()
    }

    /// Whether this Host owns the named user-confirmed update operation.
    pub fn owns_operation(&self, id: &str) -> bool {
        self.state.lock().ok().is_some_and(|state| {
            state.apply_requested
                && state
                    .operation
                    .as_ref()
                    .is_some_and(|operation| operation.operation_id == id)
        })
    }

    /// Start or deduplicate an explicit update and hand off to its helper.
    ///
    /// # Errors
    /// Returns a safe error if checking, compatibility or staging cannot start.
    pub fn start_update(
        &self,
        extension_min: u32,
        extension_max: u32,
    ) -> Result<UpdateState, ReviewError> {
        if !self.can_apply() {
            return Err(ReviewError::new(
                "UNAVAILABLE",
                "The update service is unavailable.",
            ));
        }
        if let Some(previous) = read_update_state(&self.state_directory)? {
            if previous.phase == UpdatePhase::Retryable {
                return self.retry_prepared(previous, extension_min, extension_max);
            }
        }
        let operation = self.start_staging(extension_min, extension_max)?;
        let mut state = self
            .state
            .lock()
            .map_err(|_| ReviewError::new("UNAVAILABLE", "The update service is unavailable."))?;
        state.apply_requested = true;
        if state.staged.is_some() && !state.helper_launched {
            let candidate = state.staged.as_ref().ok_or_else(|| {
                ReviewError::new("UNAVAILABLE", "The update service is unavailable.")
            })?;
            launch_helper(candidate, &operation.operation_id)?;
            state.helper_launched = true;
        }
        let persisted = read_update_state(&self.state_directory)?;
        Ok(persisted
            .filter(|current| current.operation_id == operation.operation_id)
            .unwrap_or(operation))
    }

    fn retry_prepared(
        &self,
        mut state: UpdateState,
        extension_min: u32,
        extension_max: u32,
    ) -> Result<UpdateState, ReviewError> {
        let operation = begin_update(&self.lock_directory).map_err(|_| {
            ReviewError::new("SERVICE_DRAINING", "Another update is already running.")
        })?;
        let root = self
            .state_directory
            .parent()
            .ok_or_else(|| ReviewError::new("IO_ERROR", "The update directory is unavailable."))?;
        let key = self
            .key
            .ok_or_else(|| ReviewError::new("UNAVAILABLE", "The update service is unavailable."))?;
        let (release, archive) = validate_update_plan(&operation, root, &state.operation_id, key)?;
        if !compatible(&release, extension_min, extension_max) {
            return Err(ReviewError::new(
                "UPDATE_EXTENSION",
                "Update the CoSpace extension first.",
            ));
        }
        let candidate = validate_staged_release(root, &release, &archive)?;
        state.phase = UpdatePhase::Staged;
        state.error_code = None;
        write_update_state(&self.state_directory, &state)?;
        let mut guard = self
            .state
            .lock()
            .map_err(|_| ReviewError::new("UNAVAILABLE", "The update service is unavailable."))?;
        guard.operation = Some(state.clone());
        guard.staged = Some(candidate);
        guard.apply_requested = true;
        guard.helper_launched = false;
        let candidate = guard
            .staged
            .as_ref()
            .ok_or_else(|| ReviewError::new("UNAVAILABLE", "The update service is unavailable."))?;
        if let Err(error) = launch_helper(candidate, &state.operation_id) {
            state.phase = UpdatePhase::Retryable;
            state.error_code = Some("UNAVAILABLE".into());
            let _ = write_update_state(&self.state_directory, &state);
            guard.operation = Some(state);
            return Err(error);
        }
        guard.helper_launched = true;
        Ok(state)
    }

    /// Start a single user-confirmed download and staging operation.
    ///
    /// This only prepares a candidate; it does not switch the running entry.
    /// Repeated calls while preparing return the existing operation.
    ///
    /// # Errors
    /// Fails if there is no fresh verified candidate, it is incompatible with
    /// the extension, or another process holds the update lock.
    pub fn start_staging(
        &self,
        extension_min: u32,
        extension_max: u32,
    ) -> Result<UpdateState, ReviewError> {
        let mut state = self
            .state
            .lock()
            .map_err(|_| ReviewError::new("UNAVAILABLE", "The update service is unavailable."))?;
        if let Some(operation) = &state.operation {
            if matches!(
                operation.phase,
                UpdatePhase::Downloading | UpdatePhase::Verifying | UpdatePhase::Staged
            ) {
                return Ok(operation.clone());
            }
        }
        let release = state
            .candidate
            .as_ref()
            .filter(|_| state.status.state == "available")
            .cloned()
            .ok_or_else(|| ReviewError::new("UNAVAILABLE", "No verified update is available."))?;
        let now = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_err(|_| ReviewError::new("INVALID_RESPONSE", "The update metadata is invalid."))?
            .as_secs();
        if now >= release.expires_at {
            return Err(ReviewError::new(
                "INVALID_RESPONSE",
                "The update metadata has expired.",
            ));
        }
        if !compatible(&release, extension_min, extension_max) {
            return Err(ReviewError::new(
                "UPDATE_EXTENSION",
                "Update the CoSpace extension first.",
            ));
        }
        let operation_lock = begin_update(&self.lock_directory).map_err(|_| {
            ReviewError::new("SERVICE_DRAINING", "Another update is already running.")
        })?;
        let operation = UpdateState {
            schema_version: 1,
            operation_id: ids::create_id(),
            version: release.version.clone(),
            previous_version: Some(COMPANION_VERSION.into()),
            phase: UpdatePhase::Downloading,
            downloaded_bytes: None,
            total_bytes: None,
            error_code: None,
        };
        write_update_state(&self.state_directory, &operation)?;
        state.apply_requested = false;
        state.helper_launched = false;
        state.staged = None;
        state.operation = Some(operation.clone());
        let service = self.clone();
        let started = operation.clone();
        if std::thread::Builder::new()
            .name("cospace-update-stage".into())
            .spawn(move || service.run_stage(operation_lock, release, started))
            .is_err()
        {
            let mut failed = operation.clone();
            failed.phase = UpdatePhase::Failed;
            failed.error_code = Some("UNAVAILABLE".into());
            let _ = write_update_state(&self.state_directory, &failed);
            state.operation = Some(failed);
            return Err(ReviewError::new(
                "UNAVAILABLE",
                "The update service is unavailable.",
            ));
        }
        Ok(operation)
    }

    fn run_stage(
        &self,
        operation_lock: UpdateOperation,
        release: VerifiedRelease,
        mut state: UpdateState,
    ) {
        let result = (|| {
            let archive = download_archive(self.source.as_ref(), &release)?;
            state.phase = UpdatePhase::Verifying;
            write_update_state(&self.state_directory, &state)?;
            let root = self.state_directory.parent().ok_or_else(|| {
                ReviewError::new("IO_ERROR", "The update directory is unavailable.")
            })?;
            let key = self.key.ok_or_else(|| {
                ReviewError::new("UNAVAILABLE", "The update service is unavailable.")
            })?;
            let manifest = self.source.read("update.json", 256 * 1024)?;
            let signature = self.source.read("update.sig", 4096)?;
            save_update_plan(
                &operation_lock,
                root,
                &state.operation_id,
                key,
                &release,
                &UpdateProof {
                    manifest: &manifest,
                    signature: &signature,
                    archive: &archive,
                },
            )?;
            stage_release(&operation_lock, root, &release, &archive)
        })();
        let mut staged = None;
        match result {
            Ok(candidate) => {
                state.phase = UpdatePhase::Staged;
                staged = Some(candidate);
            }
            Err(error) => {
                state.phase = UpdatePhase::Failed;
                state.error_code = Some(
                    match error.code.as_str() {
                        "IO_ERROR" => "IO_ERROR",
                        "NETWORK_UNAVAILABLE" => "NETWORK_UNAVAILABLE",
                        "STORAGE_FULL" => "STORAGE_FULL",
                        _ => "INVALID_RESPONSE",
                    }
                    .into(),
                );
            }
        }
        if write_update_state(&self.state_directory, &state).is_err() {
            state.phase = UpdatePhase::Failed;
            state.error_code = Some("IO_ERROR".into());
            staged = None;
        }
        if let Ok(mut guard) = self.state.lock() {
            guard.operation = Some(state);
            guard.staged = staged;
            if guard.apply_requested && !guard.helper_launched {
                if let (Some(candidate), Some(operation)) =
                    (guard.staged.as_ref(), guard.operation.as_ref())
                {
                    if launch_helper(candidate, &operation.operation_id).is_ok() {
                        guard.helper_launched = true;
                    } else {
                        let mut failed = operation.clone();
                        failed.phase = UpdatePhase::Failed;
                        failed.error_code = Some("UNAVAILABLE".into());
                        let _ = write_update_state(&self.state_directory, &failed);
                        guard.operation = Some(failed);
                    }
                }
            }
        }
    }

    /// Start the initial check and a low-frequency timer for a live Host.
    ///
    /// # Errors
    /// Returns an I/O error only if the timer thread cannot be started.
    pub fn start_periodic(&self) -> std::io::Result<()> {
        {
            let mut state = self
                .state
                .lock()
                .map_err(|_| std::io::Error::other("update state unavailable"))?;
            if state.periodic_started {
                return Ok(());
            }
            state.periodic_started = true;
        }
        let _ = self.check(false);
        if self.key.is_none() {
            return Ok(());
        }
        let state = Arc::downgrade(&self.state);
        let source = Arc::clone(&self.source);
        let key = self.key;
        let lock_directory = self.lock_directory.clone();
        let state_directory = self.state_directory.clone();
        std::thread::Builder::new()
            .name("cospace-update-timer".into())
            .spawn(move || loop {
                std::thread::sleep(FAILURE_RETRY_INTERVAL);
                let Some(state) = state.upgrade() else {
                    break;
                };
                let service = Self {
                    state,
                    source: Arc::clone(&source),
                    key,
                    lock_directory: lock_directory.clone(),
                    state_directory: state_directory.clone(),
                };
                let _ = service.check(false);
            })
            .map(|_| ())
    }

    /// Start one background check if due, and return immediately with status.
    pub fn check(&self, force: bool) -> UpdateCheck {
        let Ok(mut state) = self.state.lock() else {
            return unavailable("INTERNAL_ERROR");
        };
        if state.candidate.as_ref().is_some_and(|release| {
            SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .map_or(true, |now| now.as_secs() >= release.expires_at)
        }) {
            state.candidate = None;
            state.last_attempt = None;
            state.status = unavailable("INVALID_RESPONSE");
        }
        let interval = if state.status.state == "unavailable" {
            FAILURE_RETRY_INTERVAL
        } else {
            CHECK_INTERVAL
        };
        let due = state
            .last_attempt
            .is_none_or(|last| last.elapsed() >= interval);
        if self.key.is_some() && !state.in_flight && (force || due) {
            state.in_flight = true;
            state.last_attempt = Some(Instant::now());
            state.status = UpdateCheck {
                state: "checking",
                current_version: COMPANION_VERSION,
                latest_version: None,
                error_code: None,
            };
            let service = self.clone();
            if std::thread::Builder::new()
                .name("cospace-update-check".into())
                .spawn(move || service.run_check())
                .is_err()
            {
                state.in_flight = false;
                state.status = unavailable("UNAVAILABLE");
            }
        }
        state.status.clone()
    }

    fn run_check(&self) {
        let result = (|| {
            let key = self.key.ok_or("UNAVAILABLE")?;
            let now = SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .map_err(|_| "INVALID_RESPONSE")?
                .as_secs();
            let os = match std::env::consts::OS {
                "macos" => "darwin",
                "linux" => "linux",
                "windows" => "windows",
                _ => return Err("UNAVAILABLE"),
            };
            let arch = match std::env::consts::ARCH {
                "x86_64" => "x64",
                "aarch64" => "arm64",
                _ => return Err("UNAVAILABLE"),
            };
            let operation = begin_update(&self.lock_directory).map_err(|_| "SERVICE_DRAINING")?;
            check_and_record_release(
                &operation,
                &self.state_directory,
                self.source.as_ref(),
                &[key],
                now,
                os,
                arch,
            )
            .map_err(|error| match error.code.as_str() {
                "NETWORK_UNAVAILABLE" => "NETWORK_UNAVAILABLE",
                "IO_ERROR" => "IO_ERROR",
                _ => "INVALID_RESPONSE",
            })
        })();
        let Ok(mut state) = self.state.lock() else {
            return;
        };
        state.in_flight = false;
        match result {
            Ok(release) => {
                let ordering = compare_versions(&release.version, COMPANION_VERSION);
                let status = match ordering {
                    Some(std::cmp::Ordering::Greater) => "available",
                    Some(std::cmp::Ordering::Equal) => "up_to_date",
                    Some(std::cmp::Ordering::Less) => "current_newer",
                    None => {
                        state.status = unavailable("INVALID_RESPONSE");
                        state.candidate = None;
                        return;
                    }
                };
                state.status = UpdateCheck {
                    state: status,
                    current_version: COMPANION_VERSION,
                    latest_version: Some(release.version.clone()),
                    error_code: None,
                };
                state.candidate = Some(release);
            }
            Err(code) => {
                state.status = unavailable(code);
                state.candidate = None;
            }
        }
    }
}

fn compatible(release: &VerifiedRelease, minimum: u32, maximum: u32) -> bool {
    minimum > 0
        && minimum <= maximum
        && release.bridge_min <= maximum
        && release.bridge_max >= minimum
        && release.management_min <= 1
        && release.management_max >= 1
}

#[cfg(any(unix, windows))]
fn launch_helper(candidate: &StagedRelease, id: &str) -> Result<(), ReviewError> {
    use std::process::{Command, Stdio};
    let mut child = Command::new(candidate.binary_path())
        .args(["__update-helper", id])
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|_| ReviewError::new("UNAVAILABLE", "The update helper could not start."))?;
    // A failed helper may exit while the Host remains active; reap it without
    // blocking the Host. The helper's own waits are bounded to under 3 minutes.
    let _ = std::thread::Builder::new()
        .name("cospace-update-reaper".into())
        .spawn(move || {
            let deadline = Instant::now() + Duration::from_secs(300);
            while Instant::now() < deadline {
                match child.try_wait() {
                    Ok(Some(_)) | Err(_) => return,
                    Ok(None) => std::thread::sleep(Duration::from_millis(250)),
                }
            }
        });
    Ok(())
}

#[cfg(not(any(unix, windows)))]
fn launch_helper(_candidate: &StagedRelease, _id: &str) -> Result<(), ReviewError> {
    Err(ReviewError::new(
        "UNAVAILABLE",
        "The update helper is unavailable on this platform.",
    ))
}

fn unavailable(code: &str) -> UpdateCheck {
    UpdateCheck {
        state: "unavailable",
        current_version: COMPANION_VERSION,
        latest_version: None,
        error_code: Some(code.to_owned()),
    }
}

fn compare_versions(left: &str, right: &str) -> Option<std::cmp::Ordering> {
    fn parts(version: &str) -> Option<[u64; 3]> {
        let mut parts = version.split('.');
        let value = [
            parts.next()?.parse().ok()?,
            parts.next()?.parse().ok()?,
            parts.next()?.parse().ok()?,
        ];
        if parts.next().is_some() {
            return None;
        }
        Some(value)
    }
    Some(parts(left)?.cmp(&parts(right)?))
}
