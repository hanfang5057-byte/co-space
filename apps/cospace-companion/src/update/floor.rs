//! Persistent anti-rollback state for verified release metadata.

use std::fs::{File, OpenOptions};
use std::io::{Read, Write};
use std::path::Path;

use serde::{Deserialize, Serialize};

use super::{manifest::valid_digest, ReleaseFloor, UpdateOperation, VerifiedRelease};
use crate::{error::ReviewError, ids, paths};

const MAX_FLOOR_BYTES: u64 = 4096;

/// Highest accepted signed release and the digest fixed at that sequence.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AcceptedRelease {
    sequence: u64,
    manifest_sha256: String,
}

impl AcceptedRelease {
    /// Borrow this record as the verification floor for the next check.
    pub fn verification_floor(&self) -> ReleaseFloor<'_> {
        ReleaseFloor {
            sequence: self.sequence,
            manifest_sha256: Some(&self.manifest_sha256),
        }
    }
}

fn invalid() -> ReviewError {
    ReviewError::new(
        "INVALID_RESPONSE",
        "The update verification state is invalid.",
    )
    .in_domain("edge")
}

fn io_error() -> ReviewError {
    ReviewError::new("IO_ERROR", "The update verification state is unavailable.")
        .in_domain("external")
}

/// Read the last accepted release sequence without trusting malformed state.
///
/// # Errors
/// Returns a safe error if the record is unreadable, malformed, or oversized.
pub fn read_release_floor(directory: &Path) -> Result<Option<AcceptedRelease>, ReviewError> {
    let file = match File::open(directory.join("release-floor.json")) {
        Ok(file) => file,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(_) => return Err(io_error()),
    };
    let mut bytes = Vec::new();
    file.take(MAX_FLOOR_BYTES + 1)
        .read_to_end(&mut bytes)
        .map_err(|_| io_error())?;
    if bytes.len() as u64 > MAX_FLOOR_BYTES {
        return Err(invalid());
    }
    let state: AcceptedRelease = serde_json::from_slice(&bytes).map_err(|_| invalid())?;
    if state.sequence == 0 || !valid_digest(&state.manifest_sha256) {
        return Err(invalid());
    }
    Ok(Some(state))
}

/// Persist a verified release only if it does not roll back or equivocate.
///
/// A serialized updater operation must be held from the preceding read and
/// signature verification through this write.
///
/// # Errors
/// Returns a safe error on rollback, changed metadata at the same sequence,
/// malformed input, or a filesystem failure.
pub fn save_release_floor(
    _operation: &UpdateOperation,
    directory: &Path,
    release: &VerifiedRelease,
) -> Result<(), ReviewError> {
    if release.sequence == 0 || !valid_digest(&release.manifest_sha256) {
        return Err(invalid());
    }
    if let Some(previous) = read_release_floor(directory)? {
        if release.sequence < previous.sequence
            || (release.sequence == previous.sequence
                && release.manifest_sha256 != previous.manifest_sha256)
        {
            return Err(invalid());
        }
        if release.sequence == previous.sequence {
            return Ok(());
        }
    }
    paths::create_private_directory(directory).map_err(|_| io_error())?;
    let state = AcceptedRelease {
        sequence: release.sequence,
        manifest_sha256: release.manifest_sha256.clone(),
    };
    let bytes = serde_json::to_vec(&state).map_err(|_| invalid())?;
    let temporary = directory.join(format!(".floor-{}.tmp", ids::create_id()));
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
        std::fs::rename(&temporary, directory.join("release-floor.json"))?;
        #[cfg(unix)]
        File::open(directory)?.sync_all()?;
        Ok::<(), std::io::Error>(())
    })();
    if result.is_err() {
        let _ = std::fs::remove_file(&temporary);
    }
    result.map_err(|_| io_error())
}
