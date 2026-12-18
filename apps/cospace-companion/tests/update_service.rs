//! The Host checks signed metadata asynchronously without duplicate requests.

use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

use base64::{engine::general_purpose::STANDARD, Engine as _};
use cospace_companion::error::ReviewError;
use cospace_companion::update::{TrustedKey, UpdateService, UpdateSource};
use ed25519_dalek::{Signer, SigningKey};
use serde_json::json;

struct Source {
    manifest: Vec<u8>,
    signature: Vec<u8>,
    requests: AtomicUsize,
}

impl UpdateSource for Source {
    fn read(&self, relative: &str, limit: usize) -> Result<Vec<u8>, ReviewError> {
        self.requests.fetch_add(1, Ordering::SeqCst);
        std::thread::sleep(Duration::from_millis(25));
        let data = match relative {
            "update.json" => &self.manifest,
            "update.sig" => &self.signature,
            _ => return Err(ReviewError::new("NETWORK_UNAVAILABLE", "Unavailable")),
        };
        if data.len() > limit {
            return Err(ReviewError::new("INVALID_RESPONSE", "Invalid"));
        }
        Ok(data.clone())
    }
}

#[test]
fn signed_check_runs_in_background_and_caches_result() {
    let os = match std::env::consts::OS {
        "macos" => "darwin",
        "linux" => "linux",
        "windows" => "windows",
        _ => return,
    };
    let arch = match std::env::consts::ARCH {
        "x86_64" => "x64",
        "aarch64" if os != "windows" => "arm64",
        _ => return,
    };
    let (format, binary) = if os == "windows" {
        ("zip", "cospace-companion.exe")
    } else {
        ("tar.gz", "cospace-companion")
    };
    let manifest = serde_json::to_vec(&json!({
        "schemaVersion":1, "sequence":42, "version":"999.0.0", "expiresAt":4102444800u64,
        "bridgeProtocol":{"min":1,"max":1}, "managementProtocol":{"min":1,"max":1},
        "assets":[{"os":os,"arch":arch,"format":format,"file":format!("cospace-companion-{os}-{arch}.{format}"),
            "sha256":"a".repeat(64),"size":1,"unpackedSize":1,"binary":binary}]
    })).expect("encode metadata");
    let key = SigningKey::from_bytes(&[39; 32]);
    let signature = serde_json::to_vec(
        &json!({ "keyId":"fixture", "signature":STANDARD.encode(key.sign(&manifest).to_bytes()) }),
    )
    .expect("encode signature");
    let source = Arc::new(Source {
        manifest,
        signature,
        requests: AtomicUsize::new(0),
    });
    let root = std::env::temp_dir().join(format!("cospace-check-{}", std::process::id()));
    let service = UpdateService::new(
        source.clone(),
        Some(TrustedKey {
            id: "fixture",
            public_key: key.verifying_key().to_bytes(),
        }),
        root.join("locks"),
        root.join("state"),
    );
    assert_eq!(service.check(false).state, "checking");
    assert_eq!(service.check(true).state, "checking");
    let deadline = Instant::now() + Duration::from_secs(5);
    loop {
        let result = service.check(false);
        if result.state != "checking" {
            assert_eq!(result.state, "available");
            assert_eq!(result.latest_version.as_deref(), Some("999.0.0"));
            break;
        }
        assert!(Instant::now() < deadline, "background check timed out");
        std::thread::sleep(Duration::from_millis(10));
    }
    assert_eq!(source.requests.load(Ordering::SeqCst), 2);
    assert_eq!(service.check(false).state, "available");
    assert_eq!(source.requests.load(Ordering::SeqCst), 2);
    let unconfigured = UpdateService::new(
        source.clone(),
        None,
        root.join("other-locks"),
        root.join("other-state"),
    );
    assert!(!unconfigured.can_check());
    assert_eq!(unconfigured.check(true).state, "unavailable");
    assert_eq!(source.requests.load(Ordering::SeqCst), 2);
    std::fs::remove_dir_all(root).expect("remove test state");
}

#[cfg(unix)]
#[test]
fn explicit_staging_is_idempotent_and_preserves_the_running_entry() {
    use cospace_companion::json::sha256_hex;
    use cospace_companion::update::{
        begin_update, read_update_state, validate_staged_release, validate_update_plan, UpdatePhase,
    };
    use flate2::{write::GzEncoder, Compression};

    struct StageSource {
        manifest: Vec<u8>,
        signature: Vec<u8>,
        archive: Vec<u8>,
        archive_name: String,
    }
    impl UpdateSource for StageSource {
        fn read(&self, relative: &str, limit: usize) -> Result<Vec<u8>, ReviewError> {
            let data = match relative {
                "update.json" => &self.manifest,
                "update.sig" => &self.signature,
                other if other == self.archive_name => &self.archive,
                _ => return Err(ReviewError::new("NETWORK_UNAVAILABLE", "Unavailable")),
            };
            if data.len() > limit {
                return Err(ReviewError::new("INVALID_RESPONSE", "Invalid"));
            }
            std::thread::sleep(Duration::from_millis(30));
            Ok(data.clone())
        }
    }
    let binary = b"#!/bin/sh\nprintf '999.0.0\\n'\n";
    let mut tar = tar::Builder::new(GzEncoder::new(Vec::new(), Compression::fast()));
    let mut header = tar::Header::new_gnu();
    header.set_size(binary.len() as u64);
    header.set_mode(0o700);
    header.set_cksum();
    tar.append_data(&mut header, "cospace-companion", binary.as_slice())
        .expect("archive fixture");
    let archive = tar
        .into_inner()
        .expect("finish tar")
        .finish()
        .expect("finish gzip");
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
    let file = format!("cospace-companion-{os}-{arch}.tar.gz");
    let manifest = serde_json::to_vec(&json!({
        "schemaVersion":1,"sequence":9,"version":"999.0.0","expiresAt":4102444800u64,
        "bridgeProtocol":{"min":1,"max":1},"managementProtocol":{"min":1,"max":1},
        "assets":[{"os":os,"arch":arch,"format":"tar.gz","file":file,"sha256":sha256_hex(&archive),
            "size":archive.len(),"unpackedSize":binary.len(),"binary":"cospace-companion"}]
    }))
    .expect("encode manifest");
    let key = SigningKey::from_bytes(&[40; 32]);
    let signature = serde_json::to_vec(
        &json!({"keyId":"fixture", "signature":STANDARD.encode(key.sign(&manifest).to_bytes())}),
    )
    .expect("signature");
    let source = Arc::new(StageSource {
        manifest,
        signature,
        archive,
        archive_name: format!("999.0.0/{file}"),
    });
    let root = std::env::temp_dir().join(format!("cospace-stage-service-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&root);
    let previous = env!("CARGO_PKG_VERSION");
    let previous_dir = root.join("versions").join(previous);
    std::fs::create_dir_all(root.join("bin")).expect("installation root");
    std::fs::create_dir_all(&previous_dir).expect("previous version directory");
    std::fs::write(previous_dir.join("cospace-companion"), b"active").expect("previous binary");
    std::os::unix::fs::symlink(
        previous_dir.join("cospace-companion"),
        root.join("bin/cospace-companion"),
    )
    .expect("stable entry");
    let service = UpdateService::new(
        source,
        Some(TrustedKey {
            id: "fixture",
            public_key: key.verifying_key().to_bytes(),
        }),
        root.join("locks"),
        root.join("update"),
    );
    let deadline = Instant::now() + Duration::from_secs(5);
    while service.check(false).state == "checking" {
        assert!(Instant::now() < deadline, "check timed out");
        std::thread::sleep(Duration::from_millis(10));
    }
    assert_eq!(
        service
            .start_staging(2, 2)
            .expect_err("incompatible extension")
            .code,
        "UPDATE_EXTENSION"
    );
    let first = service.start_staging(1, 1).expect("start staging");
    let second = service.start_staging(1, 1).expect("deduplicate staging");
    assert_eq!(first.operation_id, second.operation_id);
    loop {
        let state = read_update_state(&root.join("update"))
            .expect("read operation")
            .expect("operation exists");
        if state.phase == UpdatePhase::Staged {
            break;
        }
        assert_ne!(
            state.phase,
            UpdatePhase::Failed,
            "staging failed: {:?}",
            state.error_code
        );
        assert!(Instant::now() < deadline, "staging timed out");
        std::thread::sleep(Duration::from_millis(10));
    }
    assert_eq!(
        std::fs::read_link(root.join("bin/cospace-companion")).expect("active entry"),
        previous_dir.join("cospace-companion"),
        "staging must not touch the active entry"
    );
    assert_eq!(
        std::fs::read(root.join("versions/999.0.0/cospace-companion")).expect("candidate"),
        binary
    );
    let lock = loop {
        if let Ok(lock) = begin_update(&root.join("locks")) {
            break lock;
        }
        assert!(Instant::now() < deadline, "staging lock did not release");
        std::thread::sleep(Duration::from_millis(10));
    };
    let trust = TrustedKey {
        id: "fixture",
        public_key: key.verifying_key().to_bytes(),
    };
    let (restored, restored_archive) =
        validate_update_plan(&lock, &root, &first.operation_id, trust)
            .expect("restore signed plan");
    assert_eq!(restored.version, "999.0.0");
    let candidate = root.join("versions/999.0.0/cospace-companion");
    validate_staged_release(&root, &restored, &restored_archive).expect("revalidate candidate");
    let mut retry = read_update_state(&root.join("update"))
        .expect("read state")
        .expect("state exists");
    retry.phase = UpdatePhase::Retryable;
    retry.error_code = Some("SERVICE_DRAINING".into());
    cospace_companion::update::write_update_state(&root.join("update"), &retry)
        .expect("simulate retryable wait");
    drop(lock);
    assert_eq!(
        service
            .start_update(2, 2)
            .expect_err("incompatible retry")
            .code,
        "UPDATE_EXTENSION"
    );
    let resumed = service
        .start_update(1, 1)
        .expect("retry prepared operation");
    assert_eq!(resumed.operation_id, first.operation_id);
    assert_eq!(resumed.phase, UpdatePhase::Reconnecting);
    assert_eq!(
        std::fs::read_link(root.join("bin/cospace-companion")).expect("switched entry"),
        root.join("versions/999.0.0/cospace-companion"),
        "the retry applies the already staged candidate"
    );
    let lock = begin_update(&root.join("locks")).expect("retry lock released");
    std::fs::write(&candidate, b"tampered").expect("tamper candidate");
    assert!(validate_staged_release(&root, &restored, &restored_archive).is_err());
    let signature_path = root
        .join("update/operations")
        .join(&first.operation_id)
        .join("signature.json");
    std::fs::write(signature_path, b"tampered").expect("tamper signature");
    assert!(validate_update_plan(&lock, &root, &first.operation_id, trust).is_err());
    drop(lock);
    std::fs::remove_dir_all(root).expect("remove installation");
}

#[cfg(windows)]
#[test]
fn windows_is_check_only_and_refuses_to_apply_without_touching_the_install() {
    let root =
        std::env::temp_dir().join(format!("cospace-windows-check-only-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&root);
    let install = root.join("versions/1.2.3/cospace-companion.exe");
    std::fs::create_dir_all(install.parent().expect("install parent")).expect("install dir");
    std::fs::write(&install, b"active installation").expect("seed install");
    let key = SigningKey::from_bytes(&[41u8; 32]);
    let service = UpdateService::new(
        Arc::new(Source {
            manifest: Vec::new(),
            signature: Vec::new(),
            requests: AtomicUsize::new(0),
        }),
        Some(TrustedKey {
            id: "fixture",
            public_key: key.verifying_key().to_bytes(),
        }),
        root.join("locks"),
        root.join("update"),
    );
    assert!(
        service.can_check(),
        "signed metadata checking stays available"
    );
    assert!(
        !service.can_apply(),
        "Windows must not claim the Unix auto-apply capability"
    );
    let error = service
        .start_update(1, 1)
        .expect_err("unsupported apply must fail safely");
    assert_eq!(error.code, "UNAVAILABLE");
    assert_eq!(
        std::fs::read(&install).expect("read installation"),
        b"active installation"
    );
    assert!(
        !root.join("locks").exists(),
        "refused apply must not acquire an update lock"
    );
    assert!(
        !root.join("update").exists(),
        "refused apply must not write update state"
    );
    std::fs::remove_dir_all(root).expect("remove test installation");
}
