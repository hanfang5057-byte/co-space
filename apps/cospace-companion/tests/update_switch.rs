//! The stable entry is the only durable record of the active version.
//!
//! These tests cover the two things the switch has to get right without a
//! journal: it never overwrites an entry it does not own, and an interrupted
//! update is reconciled from the entry itself.
#![cfg(unix)]

use std::os::unix::fs::{symlink, PermissionsExt};
use std::path::{Path, PathBuf};

use cospace_companion::json::sha256_hex;
use cospace_companion::update::{
    confirm_switch, entry_version, flip_entry, read_update_state, reconcile_startup,
    validate_staged_release, write_update_state, UpdatePhase, UpdateState, VerifiedAsset,
    VerifiedRelease,
};
use flate2::{write::GzEncoder, Compression};

const BINARY: &str = "cospace-companion";
const OLD_VERSION: &str = "0.0.1";
const NEW_VERSION: &str = "9.9.9";

fn root(name: &str) -> PathBuf {
    let root = std::env::temp_dir().join(format!("cospace-switch-{name}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&root);
    std::fs::create_dir_all(&root).expect("create installation root");
    root
}

fn platform() -> (&'static str, &'static str) {
    let os = if cfg!(target_os = "macos") {
        "darwin"
    } else {
        "linux"
    };
    let arch = if cfg!(target_arch = "aarch64") {
        "arm64"
    } else {
        "x64"
    };
    (os, arch)
}

fn install_version(root: &Path, version: &str, bytes: &[u8]) {
    let directory = root.join("versions").join(version);
    std::fs::create_dir_all(&directory).expect("create version directory");
    let binary = directory.join(BINARY);
    std::fs::write(&binary, bytes).expect("write binary");
    std::fs::set_permissions(&binary, std::fs::Permissions::from_mode(0o700))
        .expect("mark binary executable");
}

fn point_entry_at(root: &Path, version: &str) {
    let directory = root.join("bin");
    std::fs::create_dir_all(&directory).expect("create bin directory");
    symlink(
        root.join("versions").join(version).join(BINARY),
        directory.join(BINARY),
    )
    .expect("point the stable entry at the version");
}

/// Create a staged candidate the way `stage_release` would, and return the
/// verified release plus the archive it was extracted from.
fn candidate(root: &Path, version: &str, reported: &str) -> (VerifiedRelease, Vec<u8>) {
    let script = format!("#!/bin/sh\nprintf '{reported}\\n'\n");
    let bytes = script.as_bytes();
    let mut tar = tar::Builder::new(GzEncoder::new(Vec::new(), Compression::fast()));
    let mut header = tar::Header::new_gnu();
    header.set_size(bytes.len() as u64);
    header.set_mode(0o700);
    header.set_cksum();
    tar.append_data(&mut header, BINARY, bytes)
        .expect("append archive entry");
    let archive = tar
        .into_inner()
        .expect("finish tar")
        .finish()
        .expect("finish gzip");
    let (os, arch) = platform();
    let release = VerifiedRelease {
        version: version.to_owned(),
        sequence: 7,
        expires_at: 4_102_444_800,
        bridge_min: 1,
        bridge_max: 1,
        management_min: 1,
        management_max: 1,
        manifest_sha256: "a".repeat(64),
        asset: VerifiedAsset {
            os: os.to_owned(),
            arch: arch.to_owned(),
            format: "tar.gz".to_owned(),
            file: format!("cospace-companion-{os}-{arch}.tar.gz"),
            sha256: sha256_hex(&archive),
            size: archive.len() as u64,
            unpacked_size: bytes.len() as u64,
            binary: BINARY.to_owned(),
        },
    };
    install_version(root, version, bytes);
    (release, archive)
}

fn state(version: &str, phase: UpdatePhase) -> UpdateState {
    UpdateState {
        schema_version: 1,
        operation_id: "0123456789abcdef".to_owned(),
        version: version.to_owned(),
        previous_version: Some(OLD_VERSION.to_owned()),
        phase,
        downloaded_bytes: None,
        total_bytes: None,
        error_code: None,
    }
}

#[test]
fn flip_switches_the_entry_to_the_staged_candidate() {
    let root = root("flip");
    install_version(&root, OLD_VERSION, b"#!/bin/sh\nprintf '0.0.1\\n'\n");
    point_entry_at(&root, OLD_VERSION);
    let (release, archive) = candidate(&root, NEW_VERSION, NEW_VERSION);
    let staged = validate_staged_release(&root, &release, &archive).expect("validate candidate");
    flip_entry(&root, OLD_VERSION, &staged).expect("flip the entry");
    assert_eq!(
        entry_version(&root).expect("read entry").as_deref(),
        Some(NEW_VERSION)
    );
    confirm_switch(&root, NEW_VERSION).expect("confirm the switched entry");
    assert!(confirm_switch(&root, OLD_VERSION).is_err());
    std::fs::remove_dir_all(root).expect("remove installation");
}

#[test]
fn flip_refuses_an_entry_it_does_not_own() {
    let root = root("foreign");
    install_version(&root, OLD_VERSION, b"#!/bin/sh\nprintf '0.0.1\\n'\n");
    install_version(&root, "8.8.8", b"#!/bin/sh\nprintf '8.8.8\\n'\n");
    let (release, archive) = candidate(&root, NEW_VERSION, NEW_VERSION);
    let staged = validate_staged_release(&root, &release, &archive).expect("validate candidate");

    // A foreign regular file is never treated as our entry.
    std::fs::create_dir_all(root.join("bin")).expect("create bin directory");
    std::fs::write(root.join("bin").join(BINARY), b"foreign").expect("write foreign entry");
    assert_eq!(
        entry_version(&root).expect("read entry"),
        None,
        "a regular file is not one of our links"
    );
    assert!(flip_entry(&root, OLD_VERSION, &staged).is_err());

    // A link that belongs to another version is not silently replaced either.
    std::fs::remove_file(root.join("bin").join(BINARY)).expect("remove foreign entry");
    point_entry_at(&root, "8.8.8");
    assert!(flip_entry(&root, OLD_VERSION, &staged).is_err());
    std::fs::remove_dir_all(root).expect("remove installation");
}

#[test]
fn reconcile_promotes_a_completed_flip() {
    let root = root("promote");
    install_version(&root, NEW_VERSION, b"#!/bin/sh\nprintf '9.9.9\\n'\n");
    point_entry_at(&root, NEW_VERSION);
    write_update_state(
        &root.join("update"),
        &state(NEW_VERSION, UpdatePhase::Staged),
    )
    .expect("write status");
    reconcile_startup(&root).expect("reconcile");
    let status = read_update_state(&root.join("update"))
        .expect("read status")
        .expect("status exists");
    assert_eq!(status.phase, UpdatePhase::Reconnecting);
    assert_eq!(status.error_code, None);
    std::fs::remove_dir_all(root).expect("remove installation");
}

#[test]
fn reconcile_marks_an_unfinished_update_retryable() {
    let root = root("retry");
    install_version(&root, OLD_VERSION, b"#!/bin/sh\nprintf '0.0.1\\n'\n");
    point_entry_at(&root, OLD_VERSION);
    write_update_state(
        &root.join("update"),
        &state(NEW_VERSION, UpdatePhase::Switching),
    )
    .expect("write status");
    reconcile_startup(&root).expect("reconcile");
    let status = read_update_state(&root.join("update"))
        .expect("read status")
        .expect("status exists");
    assert_eq!(status.phase, UpdatePhase::Retryable);
    assert_eq!(status.error_code.as_deref(), Some("UNAVAILABLE"));
    std::fs::remove_dir_all(root).expect("remove installation");
}

#[test]
fn reconcile_removes_unreadable_status() {
    let root = root("corrupt");
    let directory = root.join("update");
    std::fs::create_dir_all(&directory).expect("create update directory");
    std::fs::write(directory.join("update-state.json"), b"{not json")
        .expect("write corrupt status");
    reconcile_startup(&root).expect("reconcile tolerates corrupt status");
    assert!(
        read_update_state(&directory)
            .expect("read status")
            .is_none(),
        "a corrupt status must not disable the feature forever"
    );
    std::fs::remove_dir_all(root).expect("remove installation");
}
