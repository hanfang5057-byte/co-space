//! Persist and revalidate the signed materials used by a detached updater.

use std::fs::{File, OpenOptions};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

use super::{
    extract_binary, read_release_floor, read_update_state, verify_manifest, ReleaseFloor,
    TrustedKey, UpdateOperation, UpdatePhase, VerifiedRelease,
};
use crate::{error::ReviewError, ids, paths};

const MAX_MANIFEST: usize = 256 * 1024;
const MAX_SIGNATURE: usize = 4096;
const MAX_ARCHIVE: usize = 128 * 1024 * 1024;

fn invalid() -> ReviewError {
    ReviewError::new(
        "INVALID_RESPONSE",
        "The prepared update could not be verified.",
    )
    .in_domain("edge")
}

fn io_error() -> ReviewError {
    ReviewError::new("IO_ERROR", "The prepared update is unavailable.").in_domain("external")
}

fn directory(root: &Path, id: &str) -> Result<PathBuf, ReviewError> {
    if !root.is_absolute() || !ids::is_compact_id(id) {
        return Err(invalid());
    }
    Ok(root.join("update/operations").join(id))
}

fn current_platform() -> Result<(&'static str, &'static str), ReviewError> {
    let os = match std::env::consts::OS {
        "macos" => "darwin",
        "linux" => "linux",
        "windows" => "windows",
        _ => return Err(invalid()),
    };
    let arch = match std::env::consts::ARCH {
        "x86_64" => "x64",
        "aarch64" => "arm64",
        _ => return Err(invalid()),
    };
    Ok((os, arch))
}

fn verify_proof(
    root: &Path,
    key: TrustedKey<'_>,
    manifest: &[u8],
    signature: &[u8],
    archive: &[u8],
) -> Result<VerifiedRelease, ReviewError> {
    let prior = read_release_floor(&root.join("update"))?;
    let floor = prior
        .as_ref()
        .map_or_else(ReleaseFloor::default, |prior| prior.verification_floor());
    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_err(|_| invalid())?
        .as_secs();
    let (os, arch) = current_platform()?;
    let release = verify_manifest(manifest, signature, &[key], now, &floor, os, arch)?;
    let _ = extract_binary(archive, &release)?;
    Ok(release)
}

fn write_new(path: &Path, bytes: &[u8]) -> Result<(), ReviewError> {
    let mut options = OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let mut file = options.open(path).map_err(|_| io_error())?;
    file.write_all(bytes)
        .and_then(|()| file.sync_all())
        .map_err(|_| io_error())
}

/// Signed bytes and archive held only while preparing an update.
pub(super) struct UpdateProof<'a> {
    pub manifest: &'a [u8],
    pub signature: &'a [u8],
    pub archive: &'a [u8],
}

pub(super) fn save_update_plan(
    _operation: &UpdateOperation,
    root: &Path,
    id: &str,
    key: TrustedKey<'_>,
    expected: &VerifiedRelease,
    proof: &UpdateProof<'_>,
) -> Result<(), ReviewError> {
    if proof.manifest.len() > MAX_MANIFEST
        || proof.signature.len() > MAX_SIGNATURE
        || proof.archive.len() > MAX_ARCHIVE
        || verify_proof(root, key, proof.manifest, proof.signature, proof.archive)? != *expected
    {
        return Err(invalid());
    }
    let dir = directory(root, id)?;
    let parent = dir.parent().ok_or_else(invalid)?;
    paths::create_private_directory(parent).map_err(|_| io_error())?;
    if !std::fs::symlink_metadata(parent)
        .map_err(|_| io_error())?
        .file_type()
        .is_dir()
    {
        return Err(invalid());
    }
    let required = (proof.archive.len() as u64)
        .saturating_add(expected.asset.unpacked_size.saturating_mul(2))
        .saturating_add(1024 * 1024);
    if fs2::available_space(parent).map_err(|_| io_error())? < required {
        return Err(ReviewError::new(
            "STORAGE_FULL",
            "There is not enough space to prepare the update.",
        ));
    }
    std::fs::create_dir(&dir).map_err(|_| io_error())?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        if std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o700)).is_err() {
            let _ = std::fs::remove_dir(&dir);
            return Err(io_error());
        }
    }
    let result = (|| {
        write_new(&dir.join("manifest.json"), proof.manifest)?;
        write_new(&dir.join("signature.json"), proof.signature)?;
        write_new(&dir.join("archive"), proof.archive)?;
        #[cfg(unix)]
        File::open(&dir)
            .and_then(|file| file.sync_all())
            .map_err(|_| io_error())?;
        Ok(())
    })();
    if result.is_err() {
        let _ = std::fs::remove_dir_all(&dir);
    } else {
        prune_operations(parent, id);
    }
    result
}

/// Drop operation directories left by earlier, finished operations.
///
/// Each one can hold a whole downloaded archive, so keeping them would leak
/// disk space on every retry. Only direct children with our identifier shape
/// are touched, and symlinks are skipped so a foreign entry is never followed.
fn prune_operations(parent: &Path, keep: &str) {
    let Ok(entries) = std::fs::read_dir(parent) else {
        return;
    };
    for entry in entries.flatten() {
        let name = entry.file_name();
        let Some(name) = name.to_str() else {
            continue;
        };
        if name == keep || !ids::is_compact_id(name) {
            continue;
        }
        let Ok(metadata) = std::fs::symlink_metadata(entry.path()) else {
            continue;
        };
        if metadata.file_type().is_dir() {
            let _ = std::fs::remove_dir_all(entry.path());
        }
    }
}

fn read_bounded(path: &Path, limit: usize) -> Result<Vec<u8>, ReviewError> {
    let metadata = std::fs::symlink_metadata(path).map_err(|_| io_error())?;
    if !metadata.file_type().is_file() || metadata.len() == 0 || metadata.len() > limit as u64 {
        return Err(invalid());
    }
    let mut bytes = Vec::new();
    File::open(path)
        .map_err(|_| io_error())?
        .take(limit as u64 + 1)
        .read_to_end(&mut bytes)
        .map_err(|_| io_error())?;
    if bytes.len() > limit {
        return Err(invalid());
    }
    Ok(bytes)
}

/// Revalidate a staged operation's signature, anti-rollback floor and archive.
///
/// The detached helper accepts only an operation ID and uses fixed file names;
/// neither paths nor download URLs come from the browser or on-disk metadata.
///
/// # Errors
/// Fails closed for an unknown operation, invalid state, corrupt proof, expired
/// metadata, rollback, unsupported platform, or untrusted archive.
pub fn validate_update_plan(
    _operation: &UpdateOperation,
    root: &Path,
    id: &str,
    key: TrustedKey<'_>,
) -> Result<(VerifiedRelease, Vec<u8>), ReviewError> {
    let state = read_update_state(&root.join("update"))?.ok_or_else(invalid)?;
    if state.operation_id != id
        || !matches!(
            state.phase,
            UpdatePhase::Staged
                | UpdatePhase::WaitingForAgents
                | UpdatePhase::Switching
                | UpdatePhase::Retryable
        )
    {
        return Err(invalid());
    }
    let dir = directory(root, id)?;
    for part in [
        root.join("update"),
        root.join("update/operations"),
        dir.clone(),
    ] {
        if !std::fs::symlink_metadata(part)
            .map_err(|_| io_error())?
            .file_type()
            .is_dir()
        {
            return Err(invalid());
        }
    }
    let manifest = read_bounded(&dir.join("manifest.json"), MAX_MANIFEST)?;
    let signature = read_bounded(&dir.join("signature.json"), MAX_SIGNATURE)?;
    let archive = read_bounded(&dir.join("archive"), MAX_ARCHIVE)?;
    let release = verify_proof(root, key, &manifest, &signature, &archive)?;
    if state.version != release.version {
        return Err(invalid());
    }
    Ok((release, archive))
}
