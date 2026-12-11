//! Check release retrieval and archive digest binding without external network access.

use std::collections::HashMap;

use base64::{engine::general_purpose::STANDARD, Engine as _};
use cospace_companion::error::ReviewError;
use cospace_companion::json::sha256_hex;
use cospace_companion::update::{
    begin_update, check_and_record_release, check_release, download_archive, read_release_floor,
    save_release_floor, ReleaseFloor, TrustedKey, UpdateSource,
};
use ed25519_dalek::{Signer, SigningKey};
use serde_json::json;

struct FixtureSource(HashMap<String, Vec<u8>>);

impl UpdateSource for FixtureSource {
    fn read(&self, relative: &str, limit: usize) -> Result<Vec<u8>, ReviewError> {
        let bytes = self
            .0
            .get(relative)
            .ok_or_else(|| ReviewError::new("NETWORK_UNAVAILABLE", "Unavailable"))?;
        if bytes.len() > limit {
            return Err(ReviewError::new("INVALID_RESPONSE", "Too large"));
        }
        Ok(bytes.clone())
    }
}

#[test]
fn accepted_release_floor_survives_restart_and_rejects_rollback() {
    let (source, public_key) = fixture();
    let keys = [TrustedKey {
        id: "test",
        public_key,
    }];
    let mut release = check_release(
        &source,
        &keys,
        1000,
        &ReleaseFloor::default(),
        "darwin",
        "arm64",
    )
    .expect("verify fixture");
    let root = std::env::temp_dir().join(format!("cospace-floor-{}", std::process::id()));
    let operation = begin_update(&root.join("locks")).expect("lock update");
    let directory = root.join("state");
    check_and_record_release(
        &operation, &directory, &source, &keys, 1000, "darwin", "arm64",
    )
    .expect("verify and save floor");
    drop(operation);
    let floor = read_release_floor(&directory)
        .expect("read floor")
        .expect("floor exists");
    assert!(check_release(
        &source,
        &keys,
        1000,
        &floor.verification_floor(),
        "darwin",
        "arm64"
    )
    .is_ok());
    let operation = begin_update(&root.join("locks")).expect("lock next update");
    release.sequence -= 1;
    assert!(save_release_floor(&operation, &directory, &release).is_err());
    release.sequence += 1;
    release.manifest_sha256 = "a".repeat(64);
    assert!(save_release_floor(&operation, &directory, &release).is_err());
    assert_eq!(
        read_release_floor(&directory).expect("preserved floor"),
        Some(floor)
    );
    drop(operation);
    std::fs::remove_dir_all(root).expect("remove test state");
}

fn fixture() -> (FixtureSource, [u8; 32]) {
    let archive = b"valid archive".to_vec();
    let manifest = serde_json::to_vec(&json!({
        "schemaVersion": 1, "sequence": 4, "version": "1.2.3", "expiresAt": 2000,
        "bridgeProtocol": { "min": 1, "max": 1 }, "managementProtocol": { "min": 1, "max": 1 },
        "assets": [{ "os": "darwin", "arch": "arm64", "format": "tar.gz", "file": "cospace-companion-darwin-arm64.tar.gz", "sha256": sha256_hex(&archive), "size": archive.len(), "unpackedSize": 100, "binary": "cospace-companion" }]
    })).expect("fixture metadata serializes");
    let key = SigningKey::from_bytes(&[41; 32]);
    let signature = serde_json::to_vec(
        &json!({ "keyId": "test", "signature": STANDARD.encode(key.sign(&manifest).to_bytes()) }),
    )
    .expect("fixture signature serializes");
    let mut data = HashMap::new();
    data.insert("update.json".into(), manifest);
    data.insert("update.sig".into(), signature);
    data.insert(
        "1.2.3/cospace-companion-darwin-arm64.tar.gz".into(),
        archive,
    );
    (FixtureSource(data), key.verifying_key().to_bytes())
}

#[test]
fn metadata_and_archive_are_checked_before_use() {
    let (mut source, public_key) = fixture();
    let release = check_release(
        &source,
        &[TrustedKey {
            id: "test",
            public_key,
        }],
        1000,
        &ReleaseFloor::default(),
        "darwin",
        "arm64",
    )
    .expect("signed fixture accepted");
    assert_eq!(
        download_archive(&source, &release).expect("valid archive"),
        b"valid archive"
    );
    source.0.insert(
        "1.2.3/cospace-companion-darwin-arm64.tar.gz".into(),
        b"wrong archive".to_vec(),
    );
    assert!(
        download_archive(&source, &release).is_err(),
        "same-length archive corruption must be rejected"
    );
    source.0.insert(
        "1.2.3/cospace-companion-darwin-arm64.tar.gz".into(),
        vec![0; 14],
    );
    assert!(
        download_archive(&source, &release).is_err(),
        "wrong-sized archive must be rejected"
    );
    source.0.remove("update.sig");
    assert!(check_release(
        &source,
        &[TrustedKey {
            id: "test",
            public_key
        }],
        1000,
        &ReleaseFloor::default(),
        "darwin",
        "arm64"
    )
    .is_err());
}
