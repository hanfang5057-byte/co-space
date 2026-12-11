//! Stage a real executable without changing the active installation.

#[cfg(unix)]
#[test]
fn stages_real_binary_and_preserves_existing_versions() {
    use cospace_companion::json::sha256_hex;
    use cospace_companion::update::{begin_update, stage_release, VerifiedAsset, VerifiedRelease};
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
    let restaged = stage_release(&operation, &root, &release, &archive)
        .expect("re-staging an identical version reuses the candidate");
    assert_eq!(restaged.binary_path(), staged.binary_path());
    // Reuse is only allowed while the bytes still match the signed digest.
    std::fs::write(staged.binary_path(), b"tampered").expect("tamper candidate");
    assert!(stage_release(&operation, &root, &release, &archive).is_err());
    std::fs::write(staged.binary_path(), &content).expect("restore candidate");
    assert_eq!(
        std::fs::read(staged.binary_path()).expect("existing candidate preserved"),
        content
    );
    release.version = "1.2.345".into();
    assert!(stage_release(&operation, &root, &release, &archive).is_err());
    assert!(!root.join("versions/1.2.345").exists());
    assert_eq!(
        std::fs::read(&active).expect("unowned entry preserved"),
        b"existing active entry"
    );
    drop(operation);
    std::fs::remove_dir_all(root).expect("remove test installation");
}
