//! Stage and verify a signed executable without touching the active entry.

use std::fs::{File, OpenOptions};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::mpsc;
use std::time::{Duration, Instant};

use super::{extract_binary, manifest::stable_version, UpdateOperation, VerifiedRelease};
use crate::{error::ReviewError, json::sha256_hex, paths};

const CANDIDATE_TIMEOUT: Duration = Duration::from_secs(5);
const MAX_VERSION_OUTPUT: u64 = 128;

/// A locally verified candidate, produced only by the staging process.
pub struct StagedRelease {
    #[cfg(unix)]
    pub(super) version: String,
    pub(super) binary: PathBuf,
    #[cfg(unix)]
    pub(super) sha256: String,
}

impl StagedRelease {
    fn verified(binary: PathBuf, _release: &VerifiedRelease, _content: &[u8]) -> Self {
        Self {
            binary,
            // Only Unix switches the active entry to a staged candidate.
            #[cfg(unix)]
            version: _release.version.clone(),
            #[cfg(unix)]
            sha256: sha256_hex(_content),
        }
    }

    /// Location of the verified candidate within the private installation root.
    pub fn binary_path(&self) -> &Path {
        &self.binary
    }
}

fn invalid() -> ReviewError {
    ReviewError::new(
        "INVALID_RESPONSE",
        "The update candidate could not be verified.",
    )
    .in_domain("edge")
}

fn io_error() -> ReviewError {
    ReviewError::new("IO_ERROR", "The update candidate could not be staged.").in_domain("external")
}

fn create_private_file(path: &Path) -> std::io::Result<File> {
    let mut options = OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o700);
    }
    options.open(path)
}

fn file_digest(path: &Path, limit: u64) -> Result<String, ReviewError> {
    let mut bytes = Vec::new();
    File::open(path)
        .map_err(|_| io_error())?
        .take(limit.saturating_add(1))
        .read_to_end(&mut bytes)
        .map_err(|_| io_error())?;
    if bytes.is_empty() || u64::try_from(bytes.len()).map_err(|_| invalid())? > limit {
        return Err(invalid());
    }
    Ok(sha256_hex(&bytes))
}

fn test_candidate(binary: &Path, expected_version: &str) -> Result<(), ReviewError> {
    let mut child = Command::new(binary)
        .arg("version")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|_| invalid())?;
    let Some(stdout) = child.stdout.take() else {
        let _ = child.kill();
        let _ = child.wait();
        return Err(invalid());
    };
    let (sender, receiver) = mpsc::sync_channel(1);
    if std::thread::Builder::new()
        .name("cospace-update-probe".into())
        .spawn(move || {
            let mut bytes = Vec::new();
            let result = stdout
                .take(MAX_VERSION_OUTPUT + 1)
                .read_to_end(&mut bytes)
                .map(|_| bytes);
            let _ = sender.send(result);
        })
        .is_err()
    {
        let _ = child.kill();
        let _ = child.wait();
        return Err(io_error());
    }
    let deadline = Instant::now() + CANDIDATE_TIMEOUT;
    let mut output = None;
    let status = loop {
        if output.is_none() {
            match receiver.try_recv() {
                Ok(Ok(bytes)) if bytes.len() as u64 <= MAX_VERSION_OUTPUT => output = Some(bytes),
                Ok(_) | Err(mpsc::TryRecvError::Disconnected) => {
                    let _ = child.kill();
                    let _ = child.wait();
                    return Err(invalid());
                }
                Err(mpsc::TryRecvError::Empty) => {}
            }
        }
        match child.try_wait() {
            Ok(Some(status)) => break status,
            Ok(None) if Instant::now() < deadline => std::thread::sleep(Duration::from_millis(20)),
            _ => {
                let _ = child.kill();
                let _ = child.wait();
                return Err(invalid());
            }
        }
    };
    if !status.success() {
        return Err(invalid());
    }
    let bytes = match output {
        Some(bytes) => bytes,
        None => receiver
            .recv_timeout(deadline.saturating_duration_since(Instant::now()))
            .map_err(|_| invalid())?
            .map_err(|_| invalid())?,
    };
    if bytes.len() as u64 > MAX_VERSION_OUTPUT
        || bytes != format!("{expected_version}\n").as_bytes()
    {
        return Err(invalid());
    }
    Ok(())
}

/// Stage a previously verified platform release into a new version directory.
///
/// The caller must hold the updater operation lock and pass a release produced
/// by signature verification. Existing version directories are never replaced:
/// re-staging a version that is already present reuses the existing binary only
/// when its bytes still match the signed digest, which makes retrying an apply
/// that failed after staging unnecessary to redownload. The current executable
/// entry and browser registrations remain untouched.
///
/// # Errors
/// Rejects malformed assets, an unsupported platform, an existing version whose
/// bytes differ from the signed digest, a failing version probe, or a
/// filesystem failure without switching versions.
pub fn stage_release(
    _operation: &UpdateOperation,
    root: &Path,
    release: &VerifiedRelease,
    archive: &[u8],
) -> Result<StagedRelease, ReviewError> {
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
    let name = if cfg!(windows) {
        "cospace-companion.exe"
    } else {
        "cospace-companion"
    };
    if !root.is_absolute()
        || !stable_version(&release.version)
        || release.asset.os != os
        || release.asset.arch != arch
        || release.asset.binary != name
    {
        return Err(invalid());
    }
    let content = extract_binary(archive, release)?;
    let versions = root.join("versions");
    paths::create_private_directory(&versions).map_err(|_| io_error())?;
    if !std::fs::symlink_metadata(&versions)
        .map_err(|_| io_error())?
        .file_type()
        .is_dir()
    {
        return Err(io_error());
    }
    let directory = versions.join(&release.version);
    let binary = directory.join(name);
    match std::fs::symlink_metadata(&binary) {
        Ok(metadata) if metadata.file_type().is_file() => {
            // A previous attempt already staged this version. Reuse it only when
            // it is still byte-identical to the signed archive.
            if metadata.len() != release.asset.unpacked_size
                || file_digest(&binary, release.asset.unpacked_size)? != sha256_hex(&content)
            {
                return Err(invalid());
            }
            test_candidate(&binary, &release.version)?;
            return Ok(StagedRelease::verified(binary, release, &content));
        }
        Ok(_) => return Err(invalid()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
        Err(_) => return Err(io_error()),
    }
    std::fs::create_dir(&directory).map_err(|_| io_error())?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        if std::fs::set_permissions(&directory, std::fs::Permissions::from_mode(0o700)).is_err() {
            let _ = std::fs::remove_dir(&directory);
            return Err(io_error());
        }
    }
    let candidate = directory.join(if cfg!(windows) {
        ".candidate.exe"
    } else {
        ".candidate"
    });
    let result = (|| {
        let mut file = create_private_file(&candidate).map_err(|_| io_error())?;
        file.write_all(&content)
            .and_then(|()| file.sync_all())
            .map_err(|_| io_error())?;
        drop(file);
        let mut written = Vec::new();
        File::open(&candidate)
            .map_err(|_| io_error())?
            .take(content.len() as u64 + 1)
            .read_to_end(&mut written)
            .map_err(|_| io_error())?;
        if written != content {
            return Err(invalid());
        }
        test_candidate(&candidate, &release.version)?;
        std::fs::rename(&candidate, &binary).map_err(|_| io_error())?;
        Ok(StagedRelease::verified(binary.clone(), release, &content))
    })();
    if result.is_err() {
        let _ = std::fs::remove_dir_all(&directory);
    }
    result
}

/// Revalidate the staged executable against a freshly verified signed archive.
///
/// This is used after launching a detached updater; the persisted operation
/// identifier alone is never treated as proof that a file is executable.
///
/// # Errors
/// Returns a safe error if the path, archive, executable bytes or version probe
/// is invalid or unreadable.
pub fn validate_staged_release(
    root: &Path,
    release: &VerifiedRelease,
    archive: &[u8],
) -> Result<StagedRelease, ReviewError> {
    if !root.is_absolute() || !stable_version(&release.version) {
        return Err(invalid());
    }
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
    let name = if cfg!(windows) {
        "cospace-companion.exe"
    } else {
        "cospace-companion"
    };
    if release.asset.os != os || release.asset.arch != arch || release.asset.binary != name {
        return Err(invalid());
    }
    let versions = root.join("versions");
    let directory = versions.join(&release.version);
    for dir in [&versions, &directory] {
        if !std::fs::symlink_metadata(dir)
            .map_err(|_| io_error())?
            .file_type()
            .is_dir()
        {
            return Err(invalid());
        }
    }
    let binary = directory.join(name);
    let metadata = std::fs::symlink_metadata(&binary).map_err(|_| io_error())?;
    if !metadata.file_type().is_file() || metadata.len() != release.asset.unpacked_size {
        return Err(invalid());
    }
    let expected = extract_binary(archive, release)?;
    let mut actual = Vec::new();
    File::open(&binary)
        .map_err(|_| io_error())?
        .take(expected.len() as u64 + 1)
        .read_to_end(&mut actual)
        .map_err(|_| io_error())?;
    if actual != expected {
        return Err(invalid());
    }
    test_candidate(&binary, &release.version)?;
    Ok(StagedRelease::verified(binary, release, &expected))
}
