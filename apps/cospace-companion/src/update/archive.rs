//! Strictly bounded extraction of a signed, single-executable archive.

use std::io::{Cursor, Read};

use flate2::read::GzDecoder;

use crate::error::ReviewError;
use crate::json::sha256_hex;

use super::VerifiedRelease;

const MAX_EXECUTABLE_BYTES: u64 = 128 * 1024 * 1024;

fn invalid() -> ReviewError {
    ReviewError::new(
        "INVALID_RESPONSE",
        "The update archive could not be verified.",
    )
    .in_domain("edge")
}

fn read_binary(reader: impl Read, size: u64) -> Result<Vec<u8>, ReviewError> {
    if size == 0 || size > MAX_EXECUTABLE_BYTES {
        return Err(invalid());
    }
    let mut output = Vec::new();
    reader
        .take(size + 1)
        .read_to_end(&mut output)
        .map_err(|_| invalid())?;
    if u64::try_from(output.len()).map_err(|_| invalid())? != size {
        return Err(invalid());
    }
    Ok(output)
}

fn extract_tar(archive: &[u8], binary: &str, size: u64) -> Result<Vec<u8>, ReviewError> {
    let reader = GzDecoder::new(Cursor::new(archive));
    let mut archive = tar::Archive::new(reader);
    let mut entries = archive.entries().map_err(|_| invalid())?;
    let mut entry = entries.next().ok_or_else(invalid)?.map_err(|_| invalid())?;
    if !entry.header().entry_type().is_file()
        || entry.path().map_err(|_| invalid())?.as_ref() != std::path::Path::new(binary)
        || entry.size() != size
    {
        return Err(invalid());
    }
    let content = read_binary(&mut entry, size)?;
    drop(entry);
    if entries.next().is_some() {
        return Err(invalid());
    }
    Ok(content)
}

fn extract_zip(archive: &[u8], binary: &str, size: u64) -> Result<Vec<u8>, ReviewError> {
    // Reject oversized central-directory counts before ZipArchive allocates its
    // index. The release format never needs ZIP64 or multiple disks.
    validate_zip_directory(archive)?;
    let mut archive = zip::ZipArchive::new(Cursor::new(archive)).map_err(|_| invalid())?;
    if archive.len() != 1 {
        return Err(invalid());
    }
    let entry = archive.by_index(0).map_err(|_| invalid())?;
    let mode = entry.unix_mode().unwrap_or(0);
    // When Unix mode is present, reject symbolic links and other special files.
    let file_type = mode & 0o170000;
    if entry.name() != binary
        || entry.enclosed_name().as_deref() != Some(std::path::Path::new(binary))
        || entry.is_dir()
        || (file_type != 0 && file_type != 0o100000)
        || entry.size() != size
    {
        return Err(invalid());
    }
    read_binary(entry, size)
}

fn validate_zip_directory(bytes: &[u8]) -> Result<(), ReviewError> {
    const END_LENGTH: usize = 22;
    const MAX_COMMENT: usize = 65_535;
    if bytes.len() < END_LENGTH {
        return Err(invalid());
    }
    let lower = bytes.len().saturating_sub(END_LENGTH + MAX_COMMENT);
    let start = (lower..=bytes.len() - END_LENGTH)
        .rev()
        .find(|&index| bytes.get(index..index + 4) == Some(b"PK\x05\x06"))
        .ok_or_else(invalid)?;
    let read_u16 = |offset: usize| -> Result<u16, ReviewError> {
        let raw: [u8; 2] = bytes
            .get(start + offset..start + offset + 2)
            .ok_or_else(invalid)?
            .try_into()
            .map_err(|_| invalid())?;
        Ok(u16::from_le_bytes(raw))
    };
    let read_u32 = |offset: usize| -> Result<u32, ReviewError> {
        let raw: [u8; 4] = bytes
            .get(start + offset..start + offset + 4)
            .ok_or_else(invalid)?
            .try_into()
            .map_err(|_| invalid())?;
        Ok(u32::from_le_bytes(raw))
    };
    let comment = usize::from(read_u16(20)?);
    let directory_size = usize::try_from(read_u32(12)?).map_err(|_| invalid())?;
    let directory_offset = usize::try_from(read_u32(16)?).map_err(|_| invalid())?;
    if start + END_LENGTH + comment != bytes.len()
        || read_u16(4)? != 0
        || read_u16(6)? != 0
        || read_u16(8)? != 1
        || read_u16(10)? != 1
        || directory_offset
            .checked_add(directory_size)
            .is_none_or(|end| end > start)
    {
        return Err(invalid());
    }
    Ok(())
}

/// Extract only the signed executable from an already verified archive.
///
/// The archive length and digest are rechecked before processing, and the
/// declared executable length is enforced before allocating its contents.
///
/// # Errors
///
/// Returns a safe `INVALID_RESPONSE` for mismatched digests, malformed archives,
/// multiple entries, unsafe entry types or unexpected sizes and names.
pub fn extract_binary(archive: &[u8], release: &VerifiedRelease) -> Result<Vec<u8>, ReviewError> {
    if u64::try_from(archive.len()).map_err(|_| invalid())? != release.asset.size
        || sha256_hex(archive) != release.asset.sha256
    {
        return Err(invalid());
    }
    match release.asset.format.as_str() {
        "tar.gz" => extract_tar(archive, &release.asset.binary, release.asset.unpacked_size),
        "zip" => extract_zip(archive, &release.asset.binary, release.asset.unpacked_size),
        _ => Err(invalid()),
    }
}
