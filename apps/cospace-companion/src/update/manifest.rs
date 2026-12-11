//! Validation of signed release metadata at the network boundary.

use std::collections::HashSet;

use base64::{engine::general_purpose::STANDARD, Engine as _};
use ed25519_dalek::{Signature, VerifyingKey};
use serde::Deserialize;

use crate::error::ReviewError;
use crate::json::sha256_hex;

/// Maximum size of a release manifest, in bytes.
const MAX_MANIFEST_BYTES: usize = 256 * 1024;
/// Maximum size of a detached signature envelope, in bytes.
const MAX_SIGNATURE_BYTES: usize = 4096;
/// Maximum compressed or uncompressed executable asset size.
const MAX_ASSET_BYTES: u64 = 128 * 1024 * 1024;
/// Maximum number of supported operating-system and architecture pairs.
const MAX_ASSETS: usize = 5;

/// One explicitly trusted release signing key.
#[derive(Clone, Copy)]
pub struct TrustedKey<'a> {
    /// Public key identifier included in a signature envelope.
    pub id: &'a str,
    /// Raw Ed25519 public key bytes.
    pub public_key: [u8; 32],
}

/// Highest already accepted release and digest used to prevent equivocation.
#[derive(Default)]
pub struct ReleaseFloor<'a> {
    /// The highest previously accepted release sequence.
    pub sequence: u64,
    /// Hexadecimal digest of the manifest accepted at that sequence, if any.
    pub manifest_sha256: Option<&'a str>,
}

/// One validated platform-specific asset from signed metadata.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct VerifiedAsset {
    /// Operating system identifier.
    pub os: String,
    /// Architecture identifier.
    pub arch: String,
    /// Archive format identifier.
    pub format: String,
    /// Exact release-relative archive file name.
    pub file: String,
    /// Lowercase SHA-256 digest of the compressed archive.
    pub sha256: String,
    /// Compressed archive size in bytes.
    pub size: u64,
    /// Expected executable size in bytes.
    pub unpacked_size: u64,
    /// Exact executable entry name in the archive.
    pub binary: String,
}

/// A signed, bounded release selected for a single supported platform.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct VerifiedRelease {
    /// Stable Companion version.
    pub version: String,
    /// Monotonically increasing signed release sequence.
    pub sequence: u64,
    /// Expiration time in seconds since the Unix epoch.
    pub expires_at: u64,
    /// Lowest supported browser bridge protocol.
    pub bridge_min: u32,
    /// Highest supported browser bridge protocol.
    pub bridge_max: u32,
    /// Lowest supported update-management protocol.
    pub management_min: u32,
    /// Highest supported update-management protocol.
    pub management_max: u32,
    /// SHA-256 digest of the exact signed manifest bytes.
    pub manifest_sha256: String,
    /// Archive selected for the requested platform.
    pub asset: VerifiedAsset,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct SignatureEnvelope {
    key_id: String,
    signature: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Manifest {
    schema_version: u32,
    sequence: u64,
    version: String,
    expires_at: u64,
    bridge_protocol: ProtocolRange,
    management_protocol: ProtocolRange,
    assets: Vec<Asset>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct ProtocolRange {
    min: u32,
    max: u32,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Asset {
    os: String,
    arch: String,
    format: String,
    file: String,
    sha256: String,
    size: u64,
    unpacked_size: u64,
    binary: String,
}

fn invalid() -> ReviewError {
    ReviewError::new(
        "INVALID_RESPONSE",
        "The update metadata could not be verified.",
    )
    .in_domain("edge")
}

pub(super) fn stable_version(value: &str) -> bool {
    let parts: Vec<&str> = value.split('.').collect();
    parts.len() == 3
        && parts.iter().all(|part| {
            !part.is_empty()
                && (part.len() == 1 || !part.starts_with('0'))
                && part.bytes().all(|byte| byte.is_ascii_digit())
                && part.parse::<u64>().is_ok()
        })
}

pub(super) fn valid_digest(value: &str) -> bool {
    value.len() == 64
        && value
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
}

fn valid_protocol(range: &ProtocolRange) -> bool {
    range.min > 0 && range.min <= range.max
}

fn validate_asset(asset: &Asset) -> bool {
    let (format, binary) = match (asset.os.as_str(), asset.arch.as_str()) {
        ("darwin" | "linux", "x64" | "arm64") => ("tar.gz", "cospace-companion"),
        ("windows", "x64") => ("zip", "cospace-companion.exe"),
        _ => return false,
    };
    asset.format == format
        && asset.binary == binary
        && asset.file == format!("cospace-companion-{}-{}.{}", asset.os, asset.arch, format)
        && valid_digest(&asset.sha256)
        && (1..=MAX_ASSET_BYTES).contains(&asset.size)
        && (1..=MAX_ASSET_BYTES).contains(&asset.unpacked_size)
}

/// Verify a detached signature, validate the complete manifest and select an asset.
///
/// The caller supplies the trusted keys, current time, anti-rollback floor and
/// local platform; none may be sourced from the unverified manifest.
///
/// # Errors
///
/// Returns a safe `INVALID_RESPONSE` if signature, schema, expiry, rollback
/// protection, resource bounds or platform selection fails.
pub fn verify_manifest(
    manifest_bytes: &[u8],
    signature_bytes: &[u8],
    trusted_keys: &[TrustedKey<'_>],
    now_seconds: u64,
    floor: &ReleaseFloor<'_>,
    os: &str,
    arch: &str,
) -> Result<VerifiedRelease, ReviewError> {
    if manifest_bytes.is_empty()
        || manifest_bytes.len() > MAX_MANIFEST_BYTES
        || signature_bytes.is_empty()
        || signature_bytes.len() > MAX_SIGNATURE_BYTES
    {
        return Err(invalid());
    }
    let envelope: SignatureEnvelope =
        serde_json::from_slice(signature_bytes).map_err(|_| invalid())?;
    let key = trusted_keys
        .iter()
        .find(|key| key.id == envelope.key_id)
        .ok_or_else(invalid)?;
    let public_key = VerifyingKey::from_bytes(&key.public_key).map_err(|_| invalid())?;
    let signature_bytes = STANDARD.decode(envelope.signature).map_err(|_| invalid())?;
    let signature = Signature::from_slice(&signature_bytes).map_err(|_| invalid())?;
    public_key
        .verify_strict(manifest_bytes, &signature)
        .map_err(|_| invalid())?;

    let manifest: Manifest = serde_json::from_slice(manifest_bytes).map_err(|_| invalid())?;
    let digest = sha256_hex(manifest_bytes);
    if manifest.schema_version != 1
        || manifest.sequence == 0
        || (floor.sequence > 0 && !floor.manifest_sha256.is_some_and(valid_digest))
        || manifest.sequence < floor.sequence
        || (manifest.sequence == floor.sequence
            && floor
                .manifest_sha256
                .is_some_and(|previous| previous != digest))
        || !stable_version(&manifest.version)
        || manifest.expires_at <= now_seconds
        || !valid_protocol(&manifest.bridge_protocol)
        || !valid_protocol(&manifest.management_protocol)
        || manifest.assets.is_empty()
        || manifest.assets.len() > MAX_ASSETS
    {
        return Err(invalid());
    }
    let mut seen = HashSet::new();
    for asset in &manifest.assets {
        if !validate_asset(asset) || !seen.insert((&asset.os, &asset.arch)) {
            return Err(invalid());
        }
    }
    let asset = manifest
        .assets
        .into_iter()
        .find(|asset| asset.os == os && asset.arch == arch)
        .ok_or_else(invalid)?;
    Ok(VerifiedRelease {
        version: manifest.version,
        sequence: manifest.sequence,
        expires_at: manifest.expires_at,
        bridge_min: manifest.bridge_protocol.min,
        bridge_max: manifest.bridge_protocol.max,
        management_min: manifest.management_protocol.min,
        management_max: manifest.management_protocol.max,
        manifest_sha256: digest,
        asset: VerifiedAsset {
            os: asset.os,
            arch: asset.arch,
            format: asset.format,
            file: asset.file,
            sha256: asset.sha256,
            size: asset.size,
            unpacked_size: asset.unpacked_size,
            binary: asset.binary,
        },
    })
}
