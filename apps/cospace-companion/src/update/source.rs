//! Bounded, fixed-origin update metadata and archive retrieval.

use std::io::Read;
use std::time::Duration;

use crate::error::ReviewError;
use crate::json::sha256_hex;

use super::{
    read_release_floor, save_release_floor, verify_manifest, ReleaseFloor, TrustedKey,
    UpdateOperation, VerifiedRelease,
};
use std::path::Path;

/// Release distribution root; update requests may not choose a different host.
const UPDATE_BASE: &str = "https://cospace.hakov.cn/downloads/browser-companion/";
const MAX_MANIFEST_BYTES: usize = 256 * 1024;
const MAX_SIGNATURE_BYTES: usize = 4096;
const MAX_ARCHIVE_BYTES: usize = 128 * 1024 * 1024;
const DOWNLOAD_ATTEMPTS: usize = 3;

fn unavailable() -> ReviewError {
    ReviewError::new("NETWORK_UNAVAILABLE", "The update service is unavailable.")
        .in_domain("external")
}

fn invalid() -> ReviewError {
    ReviewError::new(
        "INVALID_RESPONSE",
        "The update download could not be verified.",
    )
    .in_domain("edge")
}

/// A bounded source of release assets relative to the fixed update root.
///
/// The interface also permits isolated tests to supply in-memory fixtures;
/// production code must instantiate [`FixedHttpsSource`].
pub trait UpdateSource {
    /// Read a relative asset and reject any response larger than `limit` bytes.
    ///
    /// # Errors
    ///
    /// Returns a safe error on an invalid path, network failure or size limit.
    fn read(&self, relative: &str, limit: usize) -> Result<Vec<u8>, ReviewError>;
}

/// HTTPS-only release source with fixed origin, bounded waits and no redirects.
pub struct FixedHttpsSource {
    agent: ureq::Agent,
}

impl Default for FixedHttpsSource {
    fn default() -> Self {
        Self {
            agent: ureq::AgentBuilder::new()
                .redirects(0)
                .timeout_connect(Duration::from_secs(10))
                .timeout(Duration::from_secs(180))
                .build(),
        }
    }
}

fn valid_relative_path(relative: &str) -> bool {
    !relative.is_empty()
        && relative.len() <= 256
        && relative.split('/').all(|segment| {
            !segment.is_empty()
                && segment != "."
                && segment != ".."
                && segment
                    .bytes()
                    .all(|byte| byte.is_ascii_alphanumeric() || b"-._".contains(&byte))
        })
}

impl UpdateSource for FixedHttpsSource {
    fn read(&self, relative: &str, limit: usize) -> Result<Vec<u8>, ReviewError> {
        if !valid_relative_path(relative) || limit == 0 || limit > MAX_ARCHIVE_BYTES {
            return Err(invalid());
        }
        let url = format!("{UPDATE_BASE}{relative}");
        for _ in 0..DOWNLOAD_ATTEMPTS {
            let response = match self.agent.get(&url).call() {
                Ok(response) => response,
                Err(_) => continue,
            };
            if response
                .header("content-length")
                .and_then(|value| value.parse::<u64>().ok())
                .is_some_and(|size| size > limit as u64)
            {
                return Err(invalid());
            }
            let mut output = Vec::new();
            let mut reader = response.into_reader().take((limit as u64) + 1);
            if reader.read_to_end(&mut output).is_err() {
                continue;
            }
            if output.len() > limit {
                return Err(invalid());
            }
            return Ok(output);
        }
        Err(unavailable())
    }
}

/// Fetch and verify signed metadata for the current machine.
///
/// # Errors
///
/// Returns a safe error on download, signature, rollback or platform failure.
pub fn check_release(
    source: &(impl UpdateSource + ?Sized),
    trusted_keys: &[TrustedKey<'_>],
    now_seconds: u64,
    floor: &ReleaseFloor<'_>,
    os: &str,
    arch: &str,
) -> Result<VerifiedRelease, ReviewError> {
    let manifest = source.read("update.json", MAX_MANIFEST_BYTES)?;
    let signature = source.read("update.sig", MAX_SIGNATURE_BYTES)?;
    verify_manifest(
        &manifest,
        &signature,
        trusted_keys,
        now_seconds,
        floor,
        os,
        arch,
    )
}

/// Verify a release against the persisted floor and atomically advance it.
///
/// The operation lock serializes the entire read, verification and write, so
/// another local checker cannot race a newer accepted sequence into the past.
///
/// # Errors
/// Returns a safe error if network retrieval, signature validation, rollback
/// protection or persistence fails.
pub fn check_and_record_release(
    operation: &UpdateOperation,
    directory: &Path,
    source: &(impl UpdateSource + ?Sized),
    trusted_keys: &[TrustedKey<'_>],
    now_seconds: u64,
    os: &str,
    arch: &str,
) -> Result<VerifiedRelease, ReviewError> {
    let previous = read_release_floor(directory)?;
    let floor = previous
        .as_ref()
        .map_or_else(ReleaseFloor::default, |value| value.verification_floor());
    let release = check_release(source, trusted_keys, now_seconds, &floor, os, arch)?;
    save_release_floor(operation, directory, &release)?;
    Ok(release)
}

/// Download the platform archive and verify its signed size and digest.
///
/// # Errors
///
/// Returns a safe error if the bounded download, size or digest check fails.
pub fn download_archive(
    source: &(impl UpdateSource + ?Sized),
    release: &VerifiedRelease,
) -> Result<Vec<u8>, ReviewError> {
    let path = format!("{}/{}", release.version, release.asset.file);
    let limit = usize::try_from(release.asset.size).map_err(|_| invalid())?;
    if limit == 0 || limit > MAX_ARCHIVE_BYTES {
        return Err(invalid());
    }
    let archive = source.read(&path, limit)?;
    if archive.len() != limit || sha256_hex(&archive) != release.asset.sha256 {
        return Err(invalid());
    }
    Ok(archive)
}

#[cfg(test)]
mod tests {
    use super::valid_relative_path;

    #[test]
    fn relative_paths_are_restricted_to_safe_components() {
        assert!(valid_relative_path(
            "1.2.3/cospace-companion-darwin-arm64.tar.gz"
        ));
        for input in [
            "",
            "../secret",
            "/absolute",
            "https://example.test",
            "1.0/a?x=1",
            "1.0//a",
            "a\\b",
        ] {
            assert!(!valid_relative_path(input), "must reject {input}");
        }
    }
}
