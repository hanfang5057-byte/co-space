//! Stage a real executable without changing the active installation.

#[cfg(unix)]
#[test]
fn stages_real_binary_and_preserves_existing_versions() {
    use cospace_companion::json::sha256_hex;
    use cospace_companion::update::{
        begin_update, confirm_switch, recover_switch, stage_release, switch_entry, RecoveryStatus,
        VerifiedAsset, VerifiedRelease,
    };
    use cospace_companion::version::COMPANION_VERSION;
    use flate2::{write::GzEncoder, Compression};

    let content = std::fs::read(env!("CARGO_BIN_EXE_cospace-companion")).expect("built binary");
    let mut tar = tar::Builder::new(GzEncoder::new(Vec::new(), Compression::fast()));
    let mut header = tar::Header::new_gnu();
    header.set_size(content.len() as u64);
    header.set_mode(0o700);
    header.set_cksum();
    tar.append_data(&mut header, "cospace-companion", content.as_slice())
        .expect("archive binary");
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
    let mut release = VerifiedRelease {
        version: COMPANION_VERSION.into(),
        sequence: 1,
        expires_at: u64::MAX,
        bridge_min: 1,
        bridge_max: 1,
        management_min: 1,
        management_max: 1,
        manifest_sha256: "a".repeat(64),
        asset: VerifiedAsset {
            os: os.into(),
            arch: arch.into(),
            format: "tar.gz".into(),
            file: "unused".into(),
            sha256: sha256_hex(&archive),
            size: archive.len() as u64,
            unpacked_size: content.len() as u64,
            binary: "cospace-companion".into(),
        },
    };
    let root = std::env::temp_dir().join(format!("cospace-update-stage-{}", std::process::id()));
    std::fs::create_dir_all(root.join("bin")).expect("create root");
    let active = root.join("bin/cospace-companion");
    std::fs::write(&active, b"existing active entry").expect("write active entry");
    let operation = begin_update(&root.join("locks")).expect("acquire operation");
    let staged = stage_release(&operation, &root, &release, &archive).expect("stage real binary");
    assert_eq!(
        std::fs::read(staged.binary_path()).expect("read staged binary"),
        content
    );
    assert_eq!(
        std::fs::read(&active).expect("read active entry"),
        b"existing active entry"
    );
    assert!(stage_release(&operation, &root, &release, &archive).is_err());
    assert_eq!(
        std::fs::read(staged.binary_path()).expect("existing candidate preserved"),
        content
    );
    release.version = "1.2.345".into();
    assert!(stage_release(&operation, &root, &release, &archive).is_err());
    assert!(!root.join("versions/1.2.345").exists());
    let old = root.join("versions/0.0.1/cospace-companion");
    std::fs::create_dir_all(old.parent().expect("old parent")).expect("old version directory");
    std::fs::write(&old, &content).expect("old binary");
    let mut lease = operation.drain().expect("close gate");
    lease.try_acquire_mcp().expect("drain MCP");
    lease.try_acquire_host().expect("drain Host");
    assert!(switch_entry(&lease, &root, &staged, "0.0.1").is_err());
    assert_eq!(
        std::fs::read(&active).expect("unowned entry preserved"),
        b"existing active entry"
    );
    std::fs::remove_file(&active).expect("remove test sentinel");
    std::os::unix::fs::symlink(&old, &active).expect("old stable link");
    switch_entry(&lease, &root, &staged, "0.0.1").expect("switch to candidate");
    assert_eq!(
        std::fs::read_link(&active).expect("read active link"),
        staged.binary_path()
    );
    assert_eq!(
        recover_switch(&lease, &root).expect("inspect switch"),
        RecoveryStatus::AwaitingConfirmation
    );
    std::fs::write(staged.binary_path(), b"tampered").expect("tamper candidate");
    assert!(recover_switch(&lease, &root).is_err());
    std::fs::write(staged.binary_path(), &content).expect("restore candidate");
    let journal_path = root.join("update/switch-journal.json");
    let mut journal: serde_json::Value =
        serde_json::from_slice(&std::fs::read(&journal_path).expect("read journal"))
            .expect("parse journal");
    journal["phase"] = "prepared".into();
    std::fs::write(
        &journal_path,
        serde_json::to_vec(&journal).expect("serialize journal"),
    )
    .expect("simulate interruption");
    assert_eq!(
        recover_switch(&lease, &root).expect("recover switch"),
        RecoveryStatus::RolledBack
    );
    assert_eq!(
        std::fs::read_link(&active).expect("read restored link"),
        old
    );
    switch_entry(&lease, &root, &staged, "0.0.1").expect("retry switch");
    drop(lease);
    let operation = begin_update(&root.join("locks")).expect("acquire confirmation lock");
    assert!(confirm_switch(&operation, &root, "9.9.9").is_err());
    confirm_switch(&operation, &root, COMPANION_VERSION).expect("confirm new version");
    assert!(!journal_path.exists());
    drop(operation);
    std::fs::remove_dir_all(root).expect("remove test installation");
}
