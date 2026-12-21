//! Build-time facts for the Companion binary.
//!
//! The release version lives in `release/cospace-companion-version.json` so the Rust
//! binary and the remaining TypeScript package cannot drift apart. The build
//! script fails when that marker is missing or malformed, which keeps a broken
//! version out of a published asset.
use std::path::PathBuf;

fn main() {
    println!("cargo:rerun-if-env-changed=COSPACE_UPDATE_KEY_ID");
    println!("cargo:rerun-if-env-changed=COSPACE_UPDATE_PUBLIC_KEY_HEX");
    match (
        std::env::var("COSPACE_UPDATE_KEY_ID").ok(),
        std::env::var("COSPACE_UPDATE_PUBLIC_KEY_HEX").ok(),
    ) {
        (None, None) => {}
        (Some(id), Some(key)) => {
            assert!(
                !id.is_empty()
                    && id.len() <= 64
                    && id
                        .as_bytes()
                        .first()
                        .is_some_and(|b| b.is_ascii_lowercase() || b.is_ascii_digit())
                    && id.bytes().all(|b| b.is_ascii_lowercase()
                        || b.is_ascii_digit()
                        || b"-._".contains(&b)),
                "invalid update key ID"
            );
            assert!(
                key.len() == 64
                    && key
                        .bytes()
                        .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b)),
                "invalid update public key"
            );
            println!("cargo:rustc-env=COSPACE_UPDATE_KEY_ID={id}");
            println!("cargo:rustc-env=COSPACE_UPDATE_PUBLIC_KEY_HEX={key}");
        }
        _ => panic!("update key ID and public key must be configured together"),
    }
    println!("cargo:rerun-if-changed=../../release/cospace-companion-version.json");
    let marker = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("../../release/cospace-companion-version.json");
    let source = std::fs::read_to_string(&marker)
        .unwrap_or_else(|error| panic!("cannot read {}: {error}", marker.display()));
    let value: serde_json::Value = serde_json::from_str(&source)
        .unwrap_or_else(|error| panic!("invalid {}: {error}", marker.display()));
    let version = value
        .get("version")
        .and_then(serde_json::Value::as_str)
        .unwrap_or_default();
    let stable = version.split('.').count() == 3
        && version
            .split('.')
            .all(|part| !part.is_empty() && part.bytes().all(|byte| byte.is_ascii_digit()));
    assert!(
        stable,
        "release marker version {version:?} is not a stable semver"
    );
    println!("cargo:rustc-env=COSPACE_COMPANION_VERSION={version}");
}
