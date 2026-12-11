//! Verify that only signed, bounded, current release metadata is accepted.

use base64::{engine::general_purpose::STANDARD, Engine as _};
use cospace_companion::update::{verify_manifest, ReleaseFloor, TrustedKey};
use ed25519_dalek::{Signer, SigningKey};
use serde_json::{json, Value};

fn manifest() -> Value {
    json!({
        "schemaVersion": 1,
        "sequence": 7,
        "version": "1.2.3",
        "expiresAt": 2000,
        "bridgeProtocol": {"min": 1, "max": 2},
        "managementProtocol": {"min": 1, "max": 1},
        "assets": [{
            "os": "darwin", "arch": "arm64", "format": "tar.gz",
            "file": "cospace-companion-darwin-arm64.tar.gz",
            "sha256": "a".repeat(64), "size": 100, "unpackedSize": 200,
            "binary": "cospace-companion"
        }]
    })
}

fn signed(value: &Value) -> (Vec<u8>, Vec<u8>, [u8; 32]) {
    let key = SigningKey::from_bytes(&[42u8; 32]);
    let bytes = serde_json::to_vec(value).expect("test manifest must serialize");
    let signature = key.sign(&bytes);
    let envelope = serde_json::to_vec(&json!({
        "keyId": "test-key",
        "signature": STANDARD.encode(signature.to_bytes()),
    }))
    .expect("test signature must serialize");
    (bytes, envelope, key.verifying_key().to_bytes())
}

fn verify(value: &Value, floor: &ReleaseFloor<'_>) -> bool {
    let (bytes, signature, public_key) = signed(value);
    verify_manifest(
        &bytes,
        &signature,
        &[TrustedKey {
            id: "test-key",
            public_key,
        }],
        1000,
        floor,
        "darwin",
        "arm64",
    )
    .is_ok()
}

#[test]
fn accepts_a_valid_release_and_rejects_tampering_or_unknown_key() {
    let (mut bytes, signature, public_key) = signed(&manifest());
    let key = TrustedKey {
        id: "test-key",
        public_key,
    };
    let release = verify_manifest(
        &bytes,
        &signature,
        &[key],
        1000,
        &ReleaseFloor::default(),
        "darwin",
        "arm64",
    )
    .expect("correctly signed test release must be accepted");
    assert_eq!(release.version, "1.2.3");
    assert_eq!(release.sequence, 7);
    assert_eq!(release.asset.unpacked_size, 200);
    assert!(verify_manifest(
        &bytes,
        &signature,
        &[],
        1000,
        &ReleaseFloor::default(),
        "darwin",
        "arm64"
    )
    .is_err());
    bytes.push(b' ');
    assert!(verify_manifest(
        &bytes,
        &signature,
        &[key],
        1000,
        &ReleaseFloor::default(),
        "darwin",
        "arm64"
    )
    .is_err());
    assert!(verify_manifest(
        &bytes,
        &signature,
        &[key],
        1000,
        &ReleaseFloor::default(),
        "windows",
        "x64"
    )
    .is_err());
}

#[test]
fn rejects_expiry_rollback_equivocation_and_unknown_fields() {
    assert!(verify(&manifest(), &ReleaseFloor::default()));
    assert!(!verify(
        &manifest(),
        &ReleaseFloor {
            sequence: 8,
            manifest_sha256: Some(&"a".repeat(64))
        }
    ));
    assert!(!verify(
        &manifest(),
        &ReleaseFloor {
            sequence: 7,
            manifest_sha256: None
        }
    ));
    assert!(!verify(
        &manifest(),
        &ReleaseFloor {
            sequence: 7,
            manifest_sha256: Some(&"b".repeat(64))
        }
    ));
    let mut expired = manifest();
    expired["expiresAt"] = json!(1000);
    assert!(!verify(&expired, &ReleaseFloor::default()));
    let mut unknown = manifest();
    unknown["arbitraryUrl"] = json!("https://example.test/");
    assert!(!verify(&unknown, &ReleaseFloor::default()));
}

#[test]
fn rejects_unsafe_paths_duplicate_assets_and_resource_overflows() {
    for (field, value) in [
        ("file", json!("../malicious.tar.gz")),
        ("binary", json!("../cospace-companion")),
        ("sha256", json!("f".repeat(63))),
        ("size", json!(134217729)),
        ("unpackedSize", json!(0)),
    ] {
        let mut input = manifest();
        input["assets"][0][field] = value;
        assert!(
            !verify(&input, &ReleaseFloor::default()),
            "unsafe {field} must be rejected"
        );
    }
    let mut duplicate = manifest();
    let copy = duplicate["assets"][0].clone();
    duplicate["assets"]
        .as_array_mut()
        .expect("fixture assets")
        .push(copy);
    assert!(!verify(&duplicate, &ReleaseFloor::default()));
}

#[test]
fn accepts_typescript_signer_fixture() {
    let fixture: Value =
        serde_json::from_str(include_str!("../contract/update-signature-test.json"))
            .expect("signed interoperability fixture must parse");
    let manifest_bytes = STANDARD
        .decode(fixture["manifest"].as_str().expect("manifest bytes"))
        .expect("fixture manifest is base64");
    let signature_bytes = STANDARD
        .decode(fixture["signature"].as_str().expect("signature bytes"))
        .expect("fixture signature is base64");
    let hex = fixture["publicKey"].as_str().expect("public key hex");
    let mut public_key = [0u8; 32];
    for (index, byte) in public_key.iter_mut().enumerate() {
        *byte = u8::from_str_radix(&hex[index * 2..index * 2 + 2], 16)
            .expect("fixture public key must be hexadecimal");
    }
    let result = verify_manifest(
        &manifest_bytes,
        &signature_bytes,
        &[TrustedKey {
            id: "fixture-key",
            public_key,
        }],
        1000,
        &ReleaseFloor::default(),
        "darwin",
        "arm64",
    )
    .expect("Rust must accept bytes signed by TypeScript release signer");
    assert_eq!(result.version, "1.2.3");
    assert_eq!(result.asset.unpacked_size, 14);
}
