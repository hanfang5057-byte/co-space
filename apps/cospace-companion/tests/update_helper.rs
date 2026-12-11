//! End-to-end detached helper, signed proof and live-process coordination.

#[cfg(any(unix, windows))]
#[test]
fn helper_waits_for_processes_and_switches_only_after_revalidation() {
    use std::io::{BufRead, Read, Write};
    #[cfg(unix)]
    use std::os::unix::fs::symlink;
    use std::process::{Command, Stdio};
    use std::time::{Duration, Instant};

    use base64::{engine::general_purpose::STANDARD, Engine as _};
    use cospace_companion::json::sha256_hex;
    use cospace_companion::update::{
        acquire_process, configured_update_key, read_update_state, write_update_state, ProcessKind,
        UpdatePhase, UpdateState,
    };
    use ed25519_dalek::{Signer, SigningKey};
    #[cfg(unix)]
    use flate2::{write::GzEncoder, Compression};
    use serde_json::json;

    let key = SigningKey::from_bytes(&[42; 32]);
    let Some(configured) = configured_update_key() else {
        return;
    };
    if configured.id != "fixture-key" || configured.public_key != key.verifying_key().to_bytes() {
        return;
    }
    #[cfg(unix)]
    let home =
        std::path::PathBuf::from("/tmp").join(format!("cospace-helper-{}", std::process::id()));
    #[cfg(windows)]
    let home = std::env::temp_dir().join(format!("cospace-helper-{}", std::process::id()));
    #[cfg(target_os = "macos")]
    let root = home.join(".cospace-companion");
    #[cfg(target_os = "linux")]
    let root = home.join(".local/share/cospace-companion");
    #[cfg(windows)]
    let root = home.join("AppData/Local/CoSpace/companion");
    let locks = home.join(".cospace-browser-bridge/update-locks");
    let version = env!("CARGO_PKG_VERSION");
    let binary_name = if cfg!(windows) { "cospace-companion.exe" } else { "cospace-companion" };
    let candidate = root.join("versions").join(version).join(binary_name);
    let old = root.join("versions/0.0.1").join(binary_name);
    std::fs::create_dir_all(candidate.parent().expect("candidate parent"))
        .expect("candidate directory");
    std::fs::create_dir_all(old.parent().expect("old parent")).expect("old directory");
    std::fs::create_dir_all(root.join("bin")).expect("entry directory");
    let executable = env!("CARGO_BIN_EXE_cospace-companion");
    std::fs::copy(executable, &candidate).expect("copy candidate");
    std::fs::copy(executable, &old).expect("copy old binary");
    #[cfg(windows)]
    std::fs::OpenOptions::new().append(true).open(&old).expect("open old binary")
        .write_all(b"old version marker").expect("mark old binary");
    let entry = root.join("bin").join(binary_name);
    #[cfg(unix)]
    symlink(&old, &entry).expect("old entry");
    #[cfg(windows)]
    std::fs::copy(&old, &entry).expect("old entry");
    let bytes = std::fs::read(&candidate).expect("candidate bytes");
    #[cfg(unix)]
    let archive = {
    let mut tar = tar::Builder::new(GzEncoder::new(Vec::new(), Compression::fast()));
    let mut header = tar::Header::new_gnu();
    header.set_size(bytes.len() as u64);
    header.set_mode(0o700);
    header.set_cksum();
    tar.append_data(&mut header, "cospace-companion", bytes.as_slice())
        .expect("archive binary");
    tar
        .into_inner()
        .expect("finish tar")
        .finish()
        .expect("finish gzip")
    };
    #[cfg(windows)]
    let archive = {
        let mut zip = zip::ZipWriter::new(std::io::Cursor::new(Vec::new()));
        zip.start_file(binary_name, zip::write::SimpleFileOptions::default()).expect("zip entry");
        zip.write_all(&bytes).expect("zip binary");
        zip.finish().expect("finish zip").into_inner()
    };
    let os = if cfg!(target_os = "macos") { "darwin" } else if cfg!(windows) { "windows" } else { "linux" };
    let arch = if cfg!(target_arch = "aarch64") {
        "arm64"
    } else {
        "x64"
    };
    let format = if cfg!(windows) { "zip" } else { "tar.gz" };
    let file = format!("cospace-companion-{os}-{arch}.{format}");
    let manifest = serde_json::to_vec(&json!({ "schemaVersion":1,"sequence":1,"version":version,
        "expiresAt":4102444800u64,"bridgeProtocol":{"min":1,"max":1},"managementProtocol":{"min":1,"max":1},
        "assets":[{"os":os,"arch":arch,"format":format,"file":file,"sha256":sha256_hex(&archive),
            "size":archive.len(),"unpackedSize":bytes.len(),"binary":binary_name}] })).expect("manifest");
    let signature = serde_json::to_vec(&json!({"keyId":"fixture-key", "signature":STANDARD.encode(key.sign(&manifest).to_bytes())})).expect("signature");
    let id = "AbCdEf0123456789";
    let plan = root.join("update/operations").join(id);
    std::fs::create_dir_all(&plan).expect("plan directory");
    std::fs::write(plan.join("manifest.json"), manifest).expect("manifest proof");
    std::fs::write(plan.join("signature.json"), signature).expect("signature proof");
    std::fs::write(plan.join("archive"), archive).expect("archive proof");
    write_update_state(
        &root.join("update"),
        &UpdateState {
            schema_version: 1,
            operation_id: id.into(),
            version: version.into(),
            previous_version: Some("0.0.1".into()),
            phase: UpdatePhase::Staged,
            downloaded_bytes: None,
            total_bytes: None,
            error_code: None,
        },
    )
    .expect("staged state");

    let host_lease = acquire_process(&locks, ProcessKind::Host).expect("hold Host lease");
    let mut mcp = Command::new(&entry)
        .arg("mcp")
        .env("HOME", &home)
        .env("USERPROFILE", &home)
        .env("LOCALAPPDATA", home.join("AppData/Local"))
        .env_remove("XDG_DATA_HOME")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()
        .expect("start MCP");
    let mut mcp_input = mcp.stdin.take().expect("MCP stdin");
    mcp_input
        .write_all(b"{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"ping\"}\n")
        .expect("ping MCP");
    let mut mcp_output = std::io::BufReader::new(mcp.stdout.take().expect("MCP stdout"));
    let mut line = String::new();
    mcp_output.read_line(&mut line).expect("MCP response");
    assert!(line.contains("result"));
    let mut helper = Command::new(&candidate)
        .args(["__update-helper", id])
        .env("HOME", &home)
        .env("USERPROFILE", &home)
        .env("LOCALAPPDATA", home.join("AppData/Local"))
        .env_remove("XDG_DATA_HOME")
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .expect("start helper");
    let deadline = Instant::now() + Duration::from_secs(30);
    let wait_for = |expected: UpdatePhase| loop {
        let state = read_update_state(&root.join("update"))
            .expect("read state")
            .expect("state exists");
        assert_ne!(
            state.phase,
            UpdatePhase::Failed,
            "helper failed: {:?}",
            state.error_code
        );
        if state.phase == expected {
            break;
        }
        assert!(
            Instant::now() < deadline,
            "helper timed out at {:?}",
            state.phase
        );
        std::thread::sleep(Duration::from_millis(20));
    };
    wait_for(UpdatePhase::WaitingForAgents);
    #[cfg(unix)]
    assert_eq!(std::fs::read_link(&entry).expect("old link"), old);
    #[cfg(windows)]
    assert_eq!(std::fs::read(&entry).expect("old entry"), std::fs::read(&old).expect("old binary"));
    drop(mcp_input);
    assert!(mcp.wait().expect("MCP exit").success());
    wait_for(UpdatePhase::Switching);
    #[cfg(unix)]
    assert_eq!(
        std::fs::read_link(&entry).expect("old link before Host exit"),
        old
    );
    #[cfg(windows)]
    assert_eq!(std::fs::read(&entry).expect("old entry"), std::fs::read(&old).expect("old binary"));
    #[cfg(windows)]
    let blocking_handle = {
        use std::os::windows::fs::OpenOptionsExt;
        std::fs::OpenOptions::new().read(true).share_mode(1).open(&entry).expect("block replacement")
    };
    drop(host_lease);
    #[cfg(windows)]
    {
        wait_for(UpdatePhase::Retryable);
        assert!(!helper.wait().expect("blocked helper exit").success());
        assert_eq!(std::fs::read(&entry).expect("old entry after failure"), std::fs::read(&old).expect("old binary"));
        drop(blocking_handle);
        let mut state = read_update_state(&root.join("update")).expect("retry status").expect("state exists");
        state.phase = UpdatePhase::Staged;
        state.error_code = None;
        write_update_state(&root.join("update"), &state).expect("retry staged state");
        helper = Command::new(&candidate).args(["__update-helper", id])
            .env("HOME", &home).env("USERPROFILE", &home).env("LOCALAPPDATA", home.join("AppData/Local"))
            .stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null()).spawn().expect("retry helper");
    }
    wait_for(UpdatePhase::Reconnecting);
    assert!(helper.wait().expect("helper exit").success());
    #[cfg(unix)]
    assert_eq!(std::fs::read_link(&entry).expect("new link"), candidate);
    #[cfg(windows)]
    assert_eq!(std::fs::read(&entry).expect("new entry"), bytes);
    let mut host = Command::new(&entry)
        .arg("chrome-extension://abcdefghijklmnopabcdefghijklmnop/")
        .env("HOME", &home)
        .env("USERPROFILE", &home)
        .env("LOCALAPPDATA", home.join("AppData/Local"))
        .env("COSPACE_BROWSER_PROFILE", format!("helper-{}", std::process::id()))
        .env_remove("XDG_DATA_HOME")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::inherit())
        .spawn()
        .expect("start updated Host");
    let mut input = host.stdin.take().expect("Host stdin");
    let mut output = host.stdout.take().expect("Host stdout");
    let request = serde_json::to_vec(&json!({"id":"handshake", "method":"ping", "payload":{
        "protocolVersion":1,"minSupportedProtocolVersion":1,"maxSupportedProtocolVersion":1}}))
    .expect("handshake");
    input
        .write_all(&(request.len() as u32).to_le_bytes())
        .expect("frame header");
    input.write_all(&request).expect("frame body");
    input.flush().expect("flush handshake");
    let mut header = [0; 4];
    output.read_exact(&mut header).expect("reply header");
    let mut body = vec![0; u32::from_le_bytes(header) as usize];
    output.read_exact(&mut body).expect("reply body");
    let reply: serde_json::Value = serde_json::from_slice(&body).expect("reply JSON");
    assert_eq!(reply["result"]["companionVersion"], version);
    assert_eq!(
        read_update_state(&root.join("update"))
            .expect("success state")
            .expect("state exists")
            .phase,
        UpdatePhase::Succeeded
    );
    assert!(!root.join("update/switch-journal.json").exists());
    drop(input);
    assert!(host.wait().expect("Host exit").success());
    std::fs::remove_dir_all(home).expect("remove test home");
}
