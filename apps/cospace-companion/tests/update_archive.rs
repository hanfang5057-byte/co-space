//! Exercise bounded update archive extraction and reject unexpected entries.

use std::io::{Cursor, Write};

use cospace_companion::json::sha256_hex;
use cospace_companion::update::{extract_binary, VerifiedAsset, VerifiedRelease};
use flate2::{write::GzEncoder, Compression};
use zip::write::SimpleFileOptions;

fn release(archive: &[u8], format: &str, binary: &str, unpacked_size: u64) -> VerifiedRelease {
    VerifiedRelease {
        version: "1.2.3".into(),
        sequence: 1,
        expires_at: 2000,
        bridge_min: 1,
        bridge_max: 1,
        management_min: 1,
        management_max: 1,
        manifest_sha256: "a".repeat(64),
        asset: VerifiedAsset {
            os: "test".into(),
            arch: "test".into(),
            format: format.into(),
            file: "test".into(),
            sha256: sha256_hex(archive),
            size: archive.len() as u64,
            unpacked_size,
            binary: binary.into(),
        },
    }
}

fn tar_archive(entries: &[(&str, &[u8], bool)]) -> Vec<u8> {
    let encoder = GzEncoder::new(Vec::new(), Compression::default());
    let mut archive = tar::Builder::new(encoder);
    for (name, data, is_link) in entries {
        let mut header = tar::Header::new_gnu();
        header.set_mode(0o755);
        if *is_link {
            header.set_entry_type(tar::EntryType::Symlink);
            header.set_size(0);
            header
                .set_link_name("/tmp/elsewhere")
                .expect("link fixture");
        } else {
            header.set_size(data.len() as u64);
        }
        header.set_cksum();
        archive
            .append_data(&mut header, name, *data)
            .expect("tar fixture");
    }
    archive
        .into_inner()
        .expect("tar finalized")
        .finish()
        .expect("gzip finalized")
}

fn zip_archive(entries: &[(&str, &[u8])]) -> Vec<u8> {
    let mut zip = zip::ZipWriter::new(Cursor::new(Vec::new()));
    for (name, bytes) in entries {
        zip.start_file(*name, SimpleFileOptions::default())
            .expect("zip entry");
        zip.write_all(bytes).expect("zip data");
    }
    zip.finish().expect("zip finalized").into_inner()
}

#[test]
fn accepts_only_exact_signed_tar_entry() {
    let data = b"binary";
    let archive = tar_archive(&[("cospace-companion", data, false)]);
    let expected = release(&archive, "tar.gz", "cospace-companion", data.len() as u64);
    assert_eq!(
        extract_binary(&archive, &expected).expect("valid archive"),
        data
    );
    let mut tampered = archive.clone();
    tampered[0] ^= 1;
    assert!(extract_binary(&tampered, &expected).is_err());
    assert!(extract_binary(
        &archive,
        &release(&archive, "tar.gz", "cospace-companion", 1)
    )
    .is_err());
    let two = tar_archive(&[("cospace-companion", data, false), ("extra", data, false)]);
    assert!(extract_binary(
        &two,
        &release(&two, "tar.gz", "cospace-companion", data.len() as u64)
    )
    .is_err());
    let wrong = tar_archive(&[("elsewhere", data, false)]);
    assert!(extract_binary(
        &wrong,
        &release(&wrong, "tar.gz", "cospace-companion", data.len() as u64)
    )
    .is_err());
    let symlink = tar_archive(&[("cospace-companion", b"", true)]);
    assert!(extract_binary(
        &symlink,
        &release(&symlink, "tar.gz", "cospace-companion", 1)
    )
    .is_err());
}

#[test]
fn accepts_only_exact_signed_zip_entry() {
    let data = b"windows-binary";
    let archive = zip_archive(&[("cospace-companion.exe", data)]);
    assert_eq!(
        extract_binary(
            &archive,
            &release(&archive, "zip", "cospace-companion.exe", data.len() as u64)
        )
        .expect("valid zip"),
        data
    );
    let two = zip_archive(&[("cospace-companion.exe", data), ("extra", data)]);
    assert!(extract_binary(
        &two,
        &release(&two, "zip", "cospace-companion.exe", data.len() as u64)
    )
    .is_err());
    let unsafe_path = zip_archive(&[("../cospace-companion.exe", data)]);
    assert!(extract_binary(
        &unsafe_path,
        &release(
            &unsafe_path,
            "zip",
            "cospace-companion.exe",
            data.len() as u64
        )
    )
    .is_err());
}
