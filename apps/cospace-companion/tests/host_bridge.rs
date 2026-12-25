//! Native Messaging Host framing and relay test.
//!
//! The host is the piece a browser launches. This test plays the browser: it
//! speaks length-prefixed Native Messaging frames on stdio, performs the bridge
//! handshake, and then drives one kernel call from a bridge client to prove the
//! request reaches the "browser" and the reply comes back unchanged.
use std::io::{Read, Write};
use std::path::PathBuf;
use std::process::{Child, ChildStdin, Command, Stdio};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use cospace_companion::update::{write_update_state, UpdatePhase, UpdateState};
use interprocess::local_socket::{prelude::*, ConnectOptions};
use serde_json::{json, Value};

const ORIGIN: &str = "chrome-extension://abcdefghijklmnopabcdefghijklmnop/";
const PROFILE: &str = "hosttest";
const REQUEST_ID: &str = "abcdefghijklmnop";

struct Host {
    child: Child,
    stdin: Option<ChildStdin>,
    stdout: std::process::ChildStdout,
}

impl Host {
    fn frame(&mut self, message: &Value) {
        let body = serde_json::to_vec(message).expect("frame JSON");
        let mut header = [0u8; 4];
        header.copy_from_slice(&(body.len() as u32).to_le_bytes());
        let stdin = self.stdin.as_mut().expect("host stdin open");
        stdin.write_all(&header).expect("frame header");
        stdin.write_all(&body).expect("frame body");
        stdin.flush().expect("frame flush");
    }

    fn read_frame(&mut self) -> Value {
        let mut header = [0u8; 4];
        self.stdout.read_exact(&mut header).expect("reply header");
        let length = u32::from_le_bytes(header) as usize;
        let mut body = vec![0u8; length];
        self.stdout.read_exact(&mut body).expect("reply body");
        serde_json::from_slice(&body).expect("reply JSON")
    }
}

impl Drop for Host {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

fn home() -> PathBuf {
    let base = if cfg!(unix) {
        PathBuf::from("/tmp")
    } else {
        std::env::temp_dir()
    };
    base.join(format!("cospace-host-{}", std::process::id()))
}

#[cfg(unix)]
fn wait_for_socket(home: &std::path::Path, profile: &str) -> interprocess::local_socket::Stream {
    use interprocess::local_socket::GenericFilePath;
    let path = home
        .join(".cospace-browser-bridge")
        .join(profile)
        .join("bridge.sock");
    let name = path
        .as_path()
        .to_fs_name::<GenericFilePath>()
        .expect("socket name");
    let deadline = Instant::now() + Duration::from_secs(5);
    loop {
        if let Ok(stream) = ConnectOptions::new().name(name.clone()).connect_sync() {
            return stream;
        }
        assert!(Instant::now() < deadline, "host socket never appeared");
        std::thread::sleep(Duration::from_millis(25));
    }
}

#[cfg(windows)]
fn wait_for_socket(_home: &std::path::Path, profile: &str) -> interprocess::local_socket::Stream {
    use interprocess::local_socket::GenericNamespaced;
    let name = cospace_companion::paths::bridge_pipe_name(profile)
        .to_ns_name::<GenericNamespaced>()
        .expect("pipe name");
    let deadline = Instant::now() + Duration::from_secs(5);
    loop {
        if let Ok(stream) = ConnectOptions::new().name(name.clone()).connect_sync() {
            return stream;
        }
        assert!(Instant::now() < deadline, "host named pipe never appeared");
        std::thread::sleep(Duration::from_millis(25));
    }
}

#[test]
fn host_relays_mcp_requests_to_the_browser_and_back() {
    let home = home();
    let _ = std::fs::remove_dir_all(&home);
    std::fs::create_dir_all(&home).expect("temp home");
    #[cfg(target_os = "macos")]
    let update_directory = home.join(".cospace-companion/update");
    #[cfg(target_os = "linux")]
    let update_directory = home.join(".local/share/cospace-companion/update");
    #[cfg(target_os = "windows")]
    let update_directory = home.join("AppData/Local/CoSpace/companion/update");
    write_update_state(
        &update_directory,
        &UpdateState {
            schema_version: 1,
            operation_id: "AbCdEf0123456789".into(),
            version: "1.2.3".into(),
            previous_version: Some("1.2.2".into()),
            phase: UpdatePhase::WaitingForAgents,
            downloaded_bytes: None,
            total_bytes: None,
            error_code: None,
        },
    )
    .expect("persist update status");
    let mut child = Command::new(env!("CARGO_BIN_EXE_cospace-companion"))
        .arg(ORIGIN)
        .env("HOME", &home)
        .env("USERPROFILE", &home)
        .env("LOCALAPPDATA", home.join("AppData/Local"))
        .env_remove("XDG_DATA_HOME")
        .env("COSPACE_BROWSER_PROFILE", PROFILE)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .expect("spawn host");
    let stdin = child.stdin.take().expect("host stdin");
    let stdout = child.stdout.take().expect("host stdout");
    let mut host = Host {
        child,
        stdin: Some(stdin),
        stdout,
    };

    // Before the handshake the host must refuse calls instead of hanging.
    let mut early = wait_for_socket(&home, PROFILE);
    early
        .write_all(
            format!(
                "{}\n",
                serde_json::to_string(&json!({
                    "id": "early00000000000",
                    "method": "getTreeSnapshot",
                    "args": { "kernelBridgeVersion": 1, "kernelArguments": [] },
                }))
                .unwrap()
            )
            .as_bytes(),
        )
        .expect("early request");
    let mut line = String::new();
    {
        use std::io::BufRead;
        let mut reader = std::io::BufReader::new(&early);
        reader.read_line(&mut line).expect("early reply");
    }
    let early_reply: Value = serde_json::from_str(line.trim_end()).expect("early reply JSON");
    assert_eq!(early_reply["error"]["code"], "EXTENSION_OFFLINE");

    // Management status works before and independently of the review handshake.
    host.frame(&json!({ "id": "management1", "method": "status", "payload": {} }));
    let management = host.read_frame();
    assert_eq!(
        management["result"]["currentVersion"],
        env!("CARGO_PKG_VERSION")
    );
    assert_eq!(
        management["result"]["operation"]["phase"],
        "waiting_for_agents"
    );
    assert_eq!(
        management["result"]["operation"]["operationId"],
        "AbCdEf0123456789"
    );
    let capabilities = management["result"]["capabilities"]
        .as_array()
        .expect("management capabilities");
    assert!(capabilities.contains(&json!("status")));
    assert_eq!(
        capabilities.contains(&json!("check")),
        cospace_companion::update::configured_update_key().is_some()
    );
    host.frame(&json!({ "id": "management2", "method": "status", "payload": { "url": "https://invalid.test" } }));
    assert_eq!(host.read_frame()["error"]["code"], "INVALID_INPUT");
    host.frame(&json!({ "id": "management3", "method": "status", "payload": { "force": "yes" } }));
    assert_eq!(host.read_frame()["error"]["code"], "INVALID_INPUT");
    host.frame(
        &json!({ "id": "management4", "method": "start", "payload": {
        "extensionProtocol": { "min": 1, "max": 0 } } }),
    );
    assert_eq!(host.read_frame()["error"]["code"], "INVALID_INPUT");
    host.frame(&json!({ "id": "management6", "method": "status", "payload": { "force": true } }));
    assert!(host.read_frame()["result"]["capabilities"].is_array());
    if cospace_companion::update::configured_update_key().is_none() {
        host.frame(
            &json!({ "id": "management5", "method": "start", "payload": {
            "extensionProtocol": { "min": 1, "max": 1 } } }),
        );
        assert_eq!(host.read_frame()["error"]["code"], "UNAVAILABLE");
    }

    // Handshake as the extension would after Chrome starts the host.
    host.frame(&json!({
        "id": "handshake",
        "method": "ping",
        "payload": {
            "protocolVersion": 1,
            "extensionVersion": "0.1.3",
            "minSupportedProtocolVersion": 1,
            "maxSupportedProtocolVersion": 1,
        },
    }));
    let handshake = host.read_frame();
    assert_eq!(handshake["id"], "handshake");
    assert_eq!(handshake["result"]["negotiatedProtocolVersion"], 1);
    assert_eq!(handshake["result"]["extensionOrigin"], ORIGIN);
    assert_eq!(handshake["result"]["exclusiveAccess"], true);
    assert_eq!(handshake["result"]["buildKind"], "release");
    // The popup asks for a read-only Agent inventory: booleans only, no values.
    std::fs::write(
        home.join(".claude.json"),
        r#"{"mcpServers":{"cospace":{"command":"x","args":["mcp","--agent","claude-code"],"env":{"TOKEN":"hunter2"}}}}"#,
    )
    .expect("write fixture");
    host.frame(&json!({ "id": "agents1", "method": "agents" }));
    let agents = host.read_frame();
    let claude = agents["result"]["agents"]
        .as_array()
        .expect("agents array")
        .iter()
        .find(|agent| agent["id"] == "claude-code")
        .expect("claude entry");
    assert_eq!(claude["configured"], true);
    assert_eq!(claude["labelled"], true);
    assert!(!agents.to_string().contains("hunter2"));

    let mut second = Command::new(env!("CARGO_BIN_EXE_cospace-companion"))
        .arg(ORIGIN)
        .env("HOME", &home)
        .env("USERPROFILE", &home)
        .env("COSPACE_BROWSER_PROFILE", PROFILE)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .expect("spawn competing host");
    let mut header = [0u8; 4];
    let stdout = second.stdout.as_mut().expect("competing host stdout");
    stdout
        .read_exact(&mut header)
        .expect("conflict frame header");
    let mut bytes = vec![0; u32::from_le_bytes(header) as usize];
    stdout.read_exact(&mut bytes).expect("conflict frame body");
    let conflict: Value = serde_json::from_slice(&bytes).expect("conflict frame JSON");
    assert_eq!(conflict["kind"], "lifecycle");
    assert_eq!(conflict["event"], "bridge-in-use");
    assert!(!second.wait().expect("competing host exit").success());
    assert_eq!(
        handshake["result"]["companionVersion"],
        env!("CARGO_PKG_VERSION")
    );

    // A session announcement is not a kernel call: the host forwards it as its
    // own message kind and acknowledges it on the socket.
    let mut announcer = wait_for_socket(&home, PROFILE);
    announcer
        .write_all(
            format!(
                "{}\n",
                serde_json::to_string(&json!({
                    "id": "status0000000001",
                    "method": "runtime.status",
                    "args": {
                        "instanceId": "AbCdEf0123456789",
                        "companionVersion": env!("CARGO_PKG_VERSION"),
                        "running": true,
                        "agent": "claude-code",
                    },
                }))
                .unwrap()
            )
            .as_bytes(),
        )
        .expect("status request");
    let status_message = host.read_frame();
    assert_eq!(status_message["kind"], "mcp-status");
    assert_eq!(status_message["instanceId"], "AbCdEf0123456789");
    assert_eq!(status_message["agent"], "claude-code");
    let mut status_line = String::new();
    {
        use std::io::BufRead;
        let mut reader = std::io::BufReader::new(&announcer);
        reader.read_line(&mut status_line).expect("status reply");
    }
    let status_reply: Value =
        serde_json::from_str(status_line.trim_end()).expect("status reply JSON");
    assert_eq!(status_reply["result"]["accepted"], true);

    // An announcement without an agent is still valid and carries no label.
    announcer
        .write_all(
            format!(
                "{}\n",
                serde_json::to_string(&json!({
                    "id": "status0000000002",
                    "method": "runtime.status",
                    "args": {
                        "instanceId": "AbCdEf0123456789",
                        "companionVersion": env!("CARGO_PKG_VERSION"),
                        "running": true,
                    },
                }))
                .unwrap()
            )
            .as_bytes(),
        )
        .expect("anonymous status request");
    let anonymous = host.read_frame();
    assert_eq!(anonymous["kind"], "mcp-status");
    assert!(anonymous.get("agent").is_none());
    let mut anonymous_line = String::new();
    {
        use std::io::BufRead;
        let mut reader = std::io::BufReader::new(&announcer);
        reader
            .read_line(&mut anonymous_line)
            .expect("anonymous reply");
    }

    // Drive one kernel call through the local socket.
    let mut client = wait_for_socket(&home, PROFILE);
    client
        .write_all(
            format!(
                "{}\n",
                serde_json::to_string(&json!({
                    "id": REQUEST_ID,
                    "method": "getTreeSnapshot",
                    "args": { "kernelBridgeVersion": 1, "kernelArguments": [] },
                }))
                .unwrap()
            )
            .as_bytes(),
        )
        .expect("client request");

    let forwarded = host.read_frame();
    assert_eq!(forwarded["id"], REQUEST_ID);
    assert_eq!(forwarded["kind"], "mcp-request");
    assert_eq!(forwarded["method"], "getTreeSnapshot");

    host.frame(&json!({
        "id": REQUEST_ID,
        "result": { "treeRevision": 9, "nodes": [] },
    }));
    let mut reply_line = String::new();
    {
        use std::io::BufRead;
        let mut reader = std::io::BufReader::new(&client);
        reader.read_line(&mut reply_line).expect("client reply");
    }
    let reply: Value = serde_json::from_str(reply_line.trim_end()).expect("client reply JSON");
    assert_eq!(reply["id"], REQUEST_ID);
    assert_eq!(reply["result"]["treeRevision"], 9);

    // Closing stdin is the browser closing the port; the host must exit cleanly.
    host.stdin.take();
    let status = host.child.wait().expect("host exit");
    assert!(status.success(), "host exit status {status:?}");
    let _ = std::fs::remove_dir_all(&home);
}

/// A debug Host requires a live development session and exposes its build kind.
#[test]
fn debug_host_rejects_release_extensions_and_exits_with_its_session() {
    let home = home().with_file_name(format!("cospace-host-dev-{}", std::process::id()));
    let real_home = home.with_file_name(format!("cospace-host-dev-real-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&home);
    let _ = std::fs::remove_dir_all(&real_home);
    std::fs::create_dir_all(home.join(".workbuddy")).expect("temp dev home");
    std::fs::create_dir_all(real_home.join(".workbuddy")).expect("temp real home");
    let launcher = home.join("companion");
    // The development HOME carries a generated WorkBuddy test entry. It must not
    // make the debug Host claim WorkBuddy is configured on this computer.
    std::fs::write(
        home.join(".workbuddy/mcp.json"),
        serde_json::to_vec(&json!({
            "mcpServers": {
                "cospace-browser-test": {
                    "command": launcher.to_string_lossy(),
                    "args": ["mcp", "--agent", "workbuddy"],
                },
            },
        }))
        .expect("dev WorkBuddy fixture"),
    )
    .expect("write dev WorkBuddy config");
    // The real home has only the release MCP entry.
    std::fs::write(
        real_home.join(".workbuddy/mcp.json"),
        r#"{"mcpServers":{"cospace":{"command":"/Applications/CoSpace/cospace-companion","args":["mcp","--agent","workbuddy"]}}}"#,
    )
    .expect("write real WorkBuddy config");
    let mut configure_script = real_home.join("configure-workbuddy-browser-mcp.mts");
    // Keep the real Agent home outside the development HOME.
    std::fs::write(&configure_script, "# test configure script\n").expect("write configure script");
    configure_script =
        std::fs::canonicalize(&configure_script).expect("canonical configure script path");
    let session_path = home.join("dev-session.json");
    let write_session = |heartbeat: u64| {
        std::fs::write(
            &session_path,
            serde_json::to_vec(&json!({
                "schema": 1,
                "ownerPid": 4242,
                "heartbeatAt": heartbeat,
            }))
            .expect("session JSON"),
        )
        .expect("write session");
    };
    let now = u64::try_from(
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("clock")
            .as_millis(),
    )
    .expect("timestamp");
    write_session(now);
    let profile = "hostdev";
    let spawn = |session: &std::path::Path| {
        Command::new(env!("CARGO_BIN_EXE_cospace-companion"))
            .arg(ORIGIN)
            .env("HOME", &home)
            .env("USERPROFILE", &home)
            .env("LOCALAPPDATA", home.join("AppData/Local"))
            .env_remove("XDG_DATA_HOME")
            .env("COSPACE_BROWSER_PROFILE", profile)
            .env("COSPACE_DEV_SESSION", session)
            .env("COSPACE_AGENT_HOME", &real_home)
            .env("COSPACE_DEV_CONFIGURE_SCRIPT", &configure_script)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .expect("spawn debug host")
    };
    let missing = spawn(&home.join("missing-session.json"));
    let exited = missing.wait_with_output().expect("invalid session exit");
    assert!(
        !exited.status.success(),
        "missing session must refuse to start"
    );

    let mut child = spawn(&session_path);
    let stdin = child.stdin.take().expect("host stdin");
    let stdout = child.stdout.take().expect("host stdout");
    let mut host = Host {
        child,
        stdin: Some(stdin),
        stdout,
    };
    // A release extension is refused even though its protocol range matches.
    host.frame(&json!({
        "id": "handshake-release",
        "method": "ping",
        "payload": {
            "protocolVersion": 1,
            "extensionVersion": "0.1.7",
            "minSupportedProtocolVersion": 1,
            "maxSupportedProtocolVersion": 1,
            "buildKind": "release",
        },
    }));
    let rejected = host.read_frame();
    assert_eq!(rejected["error"]["code"], "ENVIRONMENT_MISMATCH");

    host.frame(&json!({
        "id": "handshake-debug",
        "method": "ping",
        "payload": {
            "protocolVersion": 1,
            "extensionVersion": "0.1.7",
            "minSupportedProtocolVersion": 1,
            "maxSupportedProtocolVersion": 1,
            "buildKind": "debug",
        },
    }));
    let accepted = host.read_frame();
    assert_eq!(accepted["result"]["buildKind"], "debug");

    host.frame(&json!({
        "id": "preview-ready-debug",
        "method": "previewReady",
        "payload": { "language": "en" },
    }));
    let ready = host.read_frame();
    assert_eq!(ready["id"], "preview-ready-debug");
    assert!(ready.get("error").is_none(), "previewReady failed: {ready}");
    let mut preview_client = wait_for_socket(&home, profile);
    preview_client
        .write_all(
            format!(
                "{}\n",
                serde_json::to_string(&json!({
                    "id": "issue00000000003",
                    "method": "issueReviewPreview",
                    "args": { "docId": "debug-document" },
                }))
                .unwrap()
            )
            .as_bytes(),
        )
        .expect("issue debug review preview");
    let mut preview_line = String::new();
    {
        use std::io::BufRead;
        let mut reader = std::io::BufReader::new(&preview_client);
        reader
            .read_line(&mut preview_line)
            .expect("debug review preview reply");
    }
    let preview_reply: Value =
        serde_json::from_str(preview_line.trim_end()).expect("debug review preview JSON");
    let debug_url = preview_reply["result"]
        .as_str()
        .expect("debug issueReviewPreview result");
    let debug_port = url::Url::parse(debug_url)
        .expect("debug review URL")
        .port()
        .expect("debug review port");
    let bridge_directory = home.join(".cospace-browser-bridge").join(profile);
    let debug_record: Value = serde_json::from_slice(
        &std::fs::read(bridge_directory.join("preview-port-debug.json"))
            .expect("debug port record"),
    )
    .expect("debug port record JSON");
    assert_eq!(debug_record["port"], debug_port);
    assert!(
        !bridge_directory.join("preview-port-release.json").exists(),
        "a debug Host must not use the release port record"
    );

    // Detection ignores the isolated test entry and release-only real entries.
    host.frame(&json!({ "id": "agents-release-only", "method": "agents" }));
    let agents = host.read_frame();
    let workbuddy = agents["result"]["agents"]
        .as_array()
        .expect("agents array")
        .iter()
        .find(|agent| agent["id"] == "workbuddy")
        .expect("workbuddy entry");
    assert_eq!(workbuddy["configured"], false);
    assert_eq!(
        agents["result"]["executable"],
        launcher.to_string_lossy().as_ref()
    );
    assert_eq!(
        agents["result"]["configureScript"],
        configure_script.to_string_lossy().as_ref()
    );
    assert_eq!(
        agents["result"]["developmentHome"],
        home.to_string_lossy().as_ref()
    );

    // A real Codex home keeps release and third-party entries usable while the
    // quoted development table is added and then removed.
    let codex_config = real_home.join(".codex/config.toml");
    std::fs::create_dir_all(codex_config.parent().expect("codex parent"))
        .expect("create codex dir");
    let codex_original = "# keep\n[mcp_servers.cospace]\ncommand = \"/Applications/CoSpace/cospace-companion\"\nargs = [\"mcp\", \"--agent\", \"codex\"]\n\n[mcp_servers.other]\ncommand = \"/opt/other\"\n";
    std::fs::write(&codex_config, codex_original).expect("write original codex config");
    host.frame(&json!({ "id": "agents-codex-release-only", "method": "agents" }));
    let agents = host.read_frame();
    let codex = agents["result"]["agents"]
        .as_array()
        .expect("agents array")
        .iter()
        .find(|agent| agent["id"] == "codex")
        .expect("codex entry");
    assert_eq!(codex["configured"], false);
    std::fs::write(
        &codex_config,
        format!(
            "{codex_original}\n[mcp_servers.\"cospace-browser-test\"]\ncommand = {:?}\nargs = [\"mcp\", \"--agent\", \"codex\"]\n",
            launcher.to_string_lossy()
        ),
    )
    .expect("add development codex table");
    host.frame(&json!({ "id": "agents-codex-dev", "method": "agents" }));
    let agents = host.read_frame();
    let codex = agents["result"]["agents"]
        .as_array()
        .expect("agents array")
        .iter()
        .find(|agent| agent["id"] == "codex")
        .expect("codex entry");
    assert_eq!(codex["configured"], true);
    assert_eq!(codex["labelled"], true);
    std::fs::write(&codex_config, codex_original).expect("restore original codex config");
    host.frame(&json!({ "id": "agents-codex-restored", "method": "agents" }));
    let agents = host.read_frame();
    let codex = agents["result"]["agents"]
        .as_array()
        .expect("agents array")
        .iter()
        .find(|agent| agent["id"] == "codex")
        .expect("codex entry");
    assert_eq!(codex["configured"], false);
    assert_eq!(
        std::fs::read_to_string(&codex_config).expect("read codex config"),
        codex_original
    );

    // Explicitly adding the development entry to the real config makes it visible.
    std::fs::write(
        real_home.join(".workbuddy/mcp.json"),
        serde_json::to_vec(&json!({
            "mcpServers": {
                "cospace": {
                    "command": "/Applications/CoSpace/cospace-companion",
                    "args": ["mcp", "--agent", "workbuddy"],
                },
                "cospace-browser-test": {
                    "command": launcher.to_string_lossy(),
                    "args": ["mcp", "--agent", "workbuddy"],
                },
            },
        }))
        .expect("real WorkBuddy fixture"),
    )
    .expect("write real WorkBuddy config");
    host.frame(&json!({ "id": "agents-dev-entry", "method": "agents" }));
    let agents = host.read_frame();
    let workbuddy = agents["result"]["agents"]
        .as_array()
        .expect("agents array")
        .iter()
        .find(|agent| agent["id"] == "workbuddy")
        .expect("workbuddy entry");
    assert_eq!(workbuddy["configured"], true);
    assert_eq!(workbuddy["labelled"], true);

    // The development command removes the lease on exit; the Host follows it.
    std::fs::remove_file(&session_path).expect("remove session");
    let deadline = Instant::now() + Duration::from_secs(3);
    let exited = loop {
        if let Some(status) = host.child.try_wait().expect("poll host") {
            break status;
        }
        assert!(
            Instant::now() < deadline,
            "debug host did not exit with its session"
        );
        std::thread::sleep(Duration::from_millis(50));
    };
    assert!(exited.success(), "debug host exit status {exited:?}");
    let _ = std::fs::remove_dir_all(&home);
    let _ = std::fs::remove_dir_all(&real_home);
}

const PORT_PROFILE: &str = "hostport";

fn review_url_after_handshake(
    host: &mut Host,
    home: &std::path::Path,
    profile: &str,
    build_kind: &str,
    document: &str,
) -> String {
    host.frame(&json!({
        "id": "preview-handshake",
        "method": "ping",
        "payload": {
            "protocolVersion": 1,
            "extensionVersion": "0.1.3",
            "minSupportedProtocolVersion": 1,
            "maxSupportedProtocolVersion": 1,
            "buildKind": build_kind,
        },
    }));
    let handshake = host.read_frame();
    assert_eq!(handshake["result"]["buildKind"], build_kind);
    host.frame(&json!({
        "id": "preview-ready",
        "method": "previewReady",
        "payload": { "language": "en" },
    }));
    let ready = host.read_frame();
    assert_eq!(ready["id"], "preview-ready");
    assert!(ready.get("error").is_none(), "previewReady failed: {ready}");

    let mut client = wait_for_socket(home, profile);
    client
        .write_all(
            format!(
                "{}\n",
                serde_json::to_string(&json!({
                    "id": "issue00000000001",
                    "method": "issueReviewPreview",
                    "args": { "docId": document },
                }))
                .unwrap()
            )
            .as_bytes(),
        )
        .expect("issue review preview");
    let mut line = String::new();
    {
        use std::io::BufRead;
        let mut reader = std::io::BufReader::new(&client);
        reader.read_line(&mut line).expect("review preview reply");
    }
    let reply: Value = serde_json::from_str(line.trim_end()).expect("review preview JSON");
    assert_eq!(reply["id"], "issue00000000001");
    reply["result"]
        .as_str()
        .expect("issueReviewPreview result")
        .to_owned()
}

const IDENTITY_PROFILE_A: &str = "hostidentitya";
const IDENTITY_PROFILE_B: &str = "hostidentityb";
const KIND_PROFILE: &str = "hostkind";
const REVIEW_DOCUMENT: &str = "review-document";

fn test_home(name: &str) -> PathBuf {
    let directory = home().with_file_name(format!("cospace-host-{name}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&directory);
    std::fs::create_dir_all(&directory).expect("temp test home");
    directory
}

fn spawn_review_host(
    home: &std::path::Path,
    profile: &str,
    dev_session: Option<&std::path::Path>,
) -> Host {
    let mut command = Command::new(env!("CARGO_BIN_EXE_cospace-companion"));
    command
        .arg(ORIGIN)
        .env("HOME", home)
        .env("USERPROFILE", home)
        .env("LOCALAPPDATA", home.join("AppData/Local"))
        .env_remove("XDG_DATA_HOME")
        .env_remove("COSPACE_DEV_SESSION")
        .env("COSPACE_BROWSER_PROFILE", profile)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    if let Some(session) = dev_session {
        command.env("COSPACE_DEV_SESSION", session);
    }
    let mut child = command.spawn().expect("spawn review host");
    let stdin = child.stdin.take().expect("review host stdin");
    let stdout = child.stdout.take().expect("review host stdout");
    Host {
        child,
        stdin: Some(stdin),
        stdout,
    }
}

fn stop_review_host(mut host: Host) {
    host.stdin.take();
    let status = host.child.wait().expect("wait for review host");
    assert!(status.success(), "review host exit status {status:?}");
}

fn review_url_parts(url: &str) -> (String, String) {
    let parsed = url::Url::parse(url).expect("review URL");
    let mut parts = parsed.path().trim_matches('/').split('/');
    assert_eq!(parts.next(), Some("review"));
    let locator = parts.next().expect("review locator").to_owned();
    let encoded = parts.next().expect("encoded document").to_owned();
    assert_eq!(parts.next(), None);
    (locator, encoded)
}

fn write_dev_session(path: &std::path::Path) {
    let now = u64::try_from(
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("test clock")
            .as_millis(),
    )
    .expect("timestamp");
    std::fs::write(
        path,
        serde_json::to_vec(&json!({
            "schema": 1,
            "ownerPid": 4242,
            "heartbeatAt": now,
        }))
        .expect("session JSON"),
    )
    .expect("write dev session");
}

fn port_record_file(home: &std::path::Path, profile: &str, debug: bool) -> PathBuf {
    home.join(".cospace-browser-bridge")
        .join(profile)
        .join(if debug {
            "preview-port-debug.json"
        } else {
            "preview-port-release.json"
        })
}

fn rewrite_port_record(home: &std::path::Path, profile: &str, debug: bool, port: u16) {
    let path = port_record_file(home, profile, debug);
    let mut record: Value =
        serde_json::from_slice(&std::fs::read(&path).expect("read port record"))
            .expect("port record JSON");
    record["port"] = json!(port);
    std::fs::write(
        &path,
        serde_json::to_vec(&record).expect("port record JSON"),
    )
    .expect("rewrite port record");
}

#[derive(Debug)]
struct HttpReply {
    status: u16,
    body: String,
}

fn http_reply(
    port: u16,
    method: &str,
    path: &str,
    body: Option<&[u8]>,
    include_origin: bool,
) -> HttpReply {
    let mut stream = std::net::TcpStream::connect(("127.0.0.1", port)).expect("connect preview");
    stream
        .set_read_timeout(Some(Duration::from_secs(4)))
        .expect("preview read timeout");
    stream
        .set_write_timeout(Some(Duration::from_secs(4)))
        .expect("preview write timeout");
    let authority = format!("127.0.0.1:{port}");
    let mut request =
        format!("{method} {path} HTTP/1.1\r\nHost: {authority}\r\nConnection: close\r\n");
    if let Some(body) = body {
        if include_origin {
            request.push_str(&format!("Origin: http://{authority}\r\n"));
        }
        request.push_str("Content-Type: application/json\r\n");
        request.push_str(&format!("Content-Length: {}\r\n", body.len()));
    }
    request.push_str("\r\n");
    stream
        .write_all(request.as_bytes())
        .expect("write preview request");
    if let Some(body) = body {
        stream.write_all(body).expect("write preview body");
    }
    let mut response = Vec::new();
    stream
        .read_to_end(&mut response)
        .expect("read preview response");
    let response = String::from_utf8_lossy(&response);
    let (head, body) = response
        .split_once("\r\n\r\n")
        .expect("preview response body");
    let status = head
        .lines()
        .next()
        .and_then(|line| line.split(' ').nth(1))
        .and_then(|value| value.parse::<u16>().ok())
        .expect("preview status");
    HttpReply {
        status,
        body: body.to_owned(),
    }
}

fn read_document_through_preview(
    host: &mut Host,
    port: u16,
    path: &str,
    document: &str,
    result: Value,
) -> HttpReply {
    let path = path.to_owned();
    let request = std::thread::spawn(move || http_reply(port, "GET", &path, None, false));
    let forwarded = host.read_frame();
    assert_eq!(forwarded["kind"], "mcp-request", "{forwarded}");
    assert_eq!(forwarded["method"], "readReviewDocument");
    assert_eq!(forwarded["args"]["kernelBridgeVersion"], 1);
    assert_eq!(
        forwarded["args"]["kernelArguments"][0].as_str(),
        Some(document)
    );
    let id = forwarded["id"].clone();
    host.frame(&json!({ "id": id, "result": result }));
    request.join().expect("document request thread")
}

fn call_preview_api(
    host: &mut Host,
    port: u16,
    path: &str,
    document: &str,
    method: &str,
    args: Value,
    result: Value,
) -> HttpReply {
    let body = serde_json::to_vec(&json!({ "method": method, "args": args })).expect("API body");
    let path = path.to_owned();
    let method = method.to_owned();
    let request = std::thread::spawn(move || http_reply(port, "POST", &path, Some(&body), true));
    let forwarded = host.read_frame();
    assert_eq!(forwarded["kind"], "mcp-request", "{forwarded}");
    assert_eq!(forwarded["method"], "previewReviewApi");
    assert_eq!(forwarded["args"]["method"].as_str(), Some(method.as_str()));
    assert_eq!(forwarded["args"]["args"]["docId"].as_str(), Some(document));
    let id = forwarded["id"].clone();
    host.frame(&json!({ "id": id, "result": result }));
    request.join().expect("preview API request thread")
}

fn assert_read_write_through_review(host: &mut Host, port: u16, url: &str, document: &str) {
    let address = url::Url::parse(url).expect("review URL");
    let page = address.path().to_owned();
    let expected_document = json!({ "id": document, "content": "from the requested host" });
    let reply = read_document_through_preview(
        host,
        port,
        &format!("{page}document"),
        document,
        expected_document.clone(),
    );
    assert_eq!(reply.status, 200, "document request: {reply:?}");
    assert_eq!(
        serde_json::from_str::<Value>(&reply.body).expect("document response"),
        expected_document
    );

    let read_result = json!({ "content": "from the requested host" });
    let reply = call_preview_api(
        host,
        port,
        &format!("{page}api"),
        document,
        "readDocument",
        json!({ "docId": document }),
        read_result.clone(),
    );
    assert_eq!(reply.status, 200, "read API: {reply:?}");
    let body: Value = serde_json::from_str(&reply.body).expect("read API response");
    assert_eq!(body["result"], read_result);

    let write_result = json!({ "revision": 2 });
    let reply = call_preview_api(
        host,
        port,
        &format!("{page}api"),
        document,
        "updateDocument",
        json!({
            "docId": document,
            "expectedVersion": 1,
            "content": "changed through the old review link"
        }),
        write_result.clone(),
    );
    assert_eq!(reply.status, 200, "write API: {reply:?}");
    let body: Value = serde_json::from_str(&reply.body).expect("write API response");
    assert_eq!(body["result"], write_result);
}

fn assert_locator_rejected(host: &mut Host, port: u16, url: &str, document: &str) {
    let address = url::Url::parse(url).expect("review URL");
    let page = address.path().to_owned();
    for route in ["", "document", "events", "preview.js", "preview.css"] {
        let reply = http_reply(port, "GET", &format!("{page}{route}"), None, false);
        assert_eq!(
            reply.status, 404,
            "another host's locator reached {route}: {reply:?}"
        );
    }
    let body = serde_json::to_vec(&json!({
        "method": "updateDocument",
        "args": {
            "docId": document,
            "expectedVersion": 0,
            "content": "a wrong host must not write"
        }
    }))
    .expect("API body");
    let reply = http_reply(port, "POST", &format!("{page}api"), Some(&body), true);
    assert_eq!(
        reply.status, 404,
        "another host's locator reached the write API: {reply:?}"
    );
    host.frame(&json!({ "id": "after-wrong-locator", "method": "agents" }));
    let next = host.read_frame();
    assert_eq!(
        next["id"].as_str(),
        Some("after-wrong-locator"),
        "a wrong-locator request was relayed: {next}"
    );
}

#[test]
fn review_url_restart_reuses_identity_and_routes_reads_and_writes() {
    let home = test_home("identity");
    let mut first = spawn_review_host(&home, PORT_PROFILE, None);
    let first_url =
        review_url_after_handshake(&mut first, &home, PORT_PROFILE, "release", REVIEW_DOCUMENT);
    assert!(first_url.starts_with("http://127.0.0.1:"));
    let first_address = url::Url::parse(&first_url).expect("first review URL");
    let first_port = first_address.port().expect("first review port");
    let page = http_reply(first_port, "GET", first_address.path(), None, false);
    assert_eq!(page.status, 200, "review page: {page:?}");
    let (_, encoded_document) = review_url_parts(&first_url);
    let old_path = format!("/review/{encoded_document}/");
    let old_link = http_reply(first_port, "GET", &old_path, None, false);
    assert_eq!(
        old_link.status, 404,
        "a link without a locator: {old_link:?}"
    );
    assert_read_write_through_review(&mut first, first_port, &first_url, REVIEW_DOCUMENT);
    stop_review_host(first);

    let mut second = spawn_review_host(&home, PORT_PROFILE, None);
    let second_url =
        review_url_after_handshake(&mut second, &home, PORT_PROFILE, "release", REVIEW_DOCUMENT);
    assert_eq!(
        second_url, first_url,
        "host restart must reuse both the stable port and locator"
    );
    assert_read_write_through_review(&mut second, first_port, &first_url, REVIEW_DOCUMENT);
    stop_review_host(second);
    let _ = std::fs::remove_dir_all(&home);
}

const UPGRADE_PROFILE: &str = "hostupgrade";

#[test]
fn review_upgrade_keeps_the_port_and_assigns_a_locator() {
    let home = test_home("upgrade");
    let mut first = spawn_review_host(&home, UPGRADE_PROFILE, None);
    let first_url = review_url_after_handshake(
        &mut first,
        &home,
        UPGRADE_PROFILE,
        "release",
        REVIEW_DOCUMENT,
    );
    let first_address = url::Url::parse(&first_url).expect("first review URL");
    let first_port = first_address.port().expect("first review port");
    let (first_locator, _) = review_url_parts(&first_url);
    stop_review_host(first);

    let record_path = port_record_file(&home, UPGRADE_PROFILE, false);
    let record: Value =
        serde_json::from_slice(&std::fs::read(&record_path).expect("pre-upgrade record"))
            .expect("pre-upgrade record JSON");
    std::fs::write(
        &record_path,
        serde_json::to_vec(&json!({ "schema": 1, "port": record["port"] }))
            .expect("legacy record JSON"),
    )
    .expect("write legacy record");

    let mut upgraded = spawn_review_host(&home, UPGRADE_PROFILE, None);
    let upgraded_url = review_url_after_handshake(
        &mut upgraded,
        &home,
        UPGRADE_PROFILE,
        "release",
        REVIEW_DOCUMENT,
    );
    let upgraded_address = url::Url::parse(&upgraded_url).expect("upgraded review URL");
    assert_eq!(upgraded_address.port(), Some(first_port));
    let (upgraded_locator, _) = review_url_parts(&upgraded_url);
    assert_ne!(upgraded_locator, first_locator);
    let upgraded_record: Value =
        serde_json::from_slice(&std::fs::read(&record_path).expect("upgraded record should exist"))
            .expect("upgraded record JSON");
    assert_eq!(upgraded_record["schema"], 2);
    assert_eq!(upgraded_record["locator"], upgraded_locator);
    assert_read_write_through_review(&mut upgraded, first_port, &upgraded_url, REVIEW_DOCUMENT);
    stop_review_host(upgraded);

    let mut restarted = spawn_review_host(&home, UPGRADE_PROFILE, None);
    let restarted_url = review_url_after_handshake(
        &mut restarted,
        &home,
        UPGRADE_PROFILE,
        "release",
        REVIEW_DOCUMENT,
    );
    assert_eq!(restarted_url, upgraded_url);
    stop_review_host(restarted);
    let _ = std::fs::remove_dir_all(&home);
}

#[test]
fn review_locator_is_scoped_to_the_profile_not_the_listening_port() {
    let home = test_home("locator");
    let mut a = spawn_review_host(&home, IDENTITY_PROFILE_A, None);
    let a_url = review_url_after_handshake(
        &mut a,
        &home,
        IDENTITY_PROFILE_A,
        "release",
        REVIEW_DOCUMENT,
    );
    let a_address = url::Url::parse(&a_url).expect("profile A review URL");
    let a_port = a_address.port().expect("profile A review port");
    let (a_locator, _) = review_url_parts(&a_url);
    stop_review_host(a);

    let mut b = spawn_review_host(&home, IDENTITY_PROFILE_B, None);
    let b_url = review_url_after_handshake(
        &mut b,
        &home,
        IDENTITY_PROFILE_B,
        "release",
        REVIEW_DOCUMENT,
    );
    stop_review_host(b);
    rewrite_port_record(&home, IDENTITY_PROFILE_B, false, a_port);
    let mut b = spawn_review_host(&home, IDENTITY_PROFILE_B, None);
    let b_on_a_url = review_url_after_handshake(
        &mut b,
        &home,
        IDENTITY_PROFILE_B,
        "release",
        REVIEW_DOCUMENT,
    );
    let b_address = url::Url::parse(&b_on_a_url).expect("profile B review URL");
    assert_eq!(b_address.port(), Some(a_port));
    let (b_locator, _) = review_url_parts(&b_on_a_url);
    assert_eq!(
        review_url_parts(&b_url).0,
        b_locator,
        "profile B's own locator stays stable"
    );
    assert_ne!(b_locator, a_locator);
    assert_locator_rejected(&mut b, a_port, &a_url, REVIEW_DOCUMENT);
    let page = http_reply(a_port, "GET", b_address.path(), None, false);
    assert_eq!(page.status, 200, "profile B's own page: {page:?}");

    let mut a_fallback = spawn_review_host(&home, IDENTITY_PROFILE_A, None);
    let a_fallback_url = review_url_after_handshake(
        &mut a_fallback,
        &home,
        IDENTITY_PROFILE_A,
        "release",
        REVIEW_DOCUMENT,
    );
    let fallback_address = url::Url::parse(&a_fallback_url).expect("fallback review URL");
    let fallback_port = fallback_address.port().expect("fallback review port");
    assert_ne!(fallback_port, a_port);
    assert_eq!(
        review_url_parts(&a_fallback_url).0,
        a_locator,
        "port fallback must keep the profile A locator"
    );
    assert_read_write_through_review(
        &mut a_fallback,
        fallback_port,
        &a_fallback_url,
        REVIEW_DOCUMENT,
    );
    stop_review_host(a_fallback);
    stop_review_host(b);

    let mut a_restarted = spawn_review_host(&home, IDENTITY_PROFILE_A, None);
    let a_restarted_url = review_url_after_handshake(
        &mut a_restarted,
        &home,
        IDENTITY_PROFILE_A,
        "release",
        REVIEW_DOCUMENT,
    );
    assert_eq!(a_restarted_url, a_fallback_url);
    assert_read_write_through_review(
        &mut a_restarted,
        fallback_port,
        &a_fallback_url,
        REVIEW_DOCUMENT,
    );
    stop_review_host(a_restarted);
    let _ = std::fs::remove_dir_all(&home);
}

#[test]
fn review_debug_and_release_hosts_keep_separate_locators_when_they_reuse_a_port() {
    let home = test_home("kind");
    let session_path = home.join("dev-session.json");
    let mut release = spawn_review_host(&home, KIND_PROFILE, None);
    let release_url = review_url_after_handshake(
        &mut release,
        &home,
        KIND_PROFILE,
        "release",
        REVIEW_DOCUMENT,
    );
    let release_address = url::Url::parse(&release_url).expect("release review URL");
    let release_port = release_address.port().expect("release review port");
    let (release_locator, _) = review_url_parts(&release_url);
    stop_review_host(release);

    write_dev_session(&session_path);
    let mut debug = spawn_review_host(&home, KIND_PROFILE, Some(&session_path));
    let debug_url =
        review_url_after_handshake(&mut debug, &home, KIND_PROFILE, "debug", REVIEW_DOCUMENT);
    let (debug_locator, _) = review_url_parts(&debug_url);
    assert_ne!(debug_locator, release_locator);
    stop_review_host(debug);

    rewrite_port_record(&home, KIND_PROFILE, true, release_port);
    write_dev_session(&session_path);
    let mut debug = spawn_review_host(&home, KIND_PROFILE, Some(&session_path));
    let debug_on_release_url =
        review_url_after_handshake(&mut debug, &home, KIND_PROFILE, "debug", REVIEW_DOCUMENT);
    let debug_address = url::Url::parse(&debug_on_release_url).expect("debug review URL");
    assert_eq!(debug_address.port(), Some(release_port));
    assert_eq!(review_url_parts(&debug_on_release_url).0, debug_locator);
    assert_locator_rejected(&mut debug, release_port, &release_url, REVIEW_DOCUMENT);
    let page = http_reply(release_port, "GET", debug_address.path(), None, false);
    assert_eq!(page.status, 200, "debug page after port reuse: {page:?}");
    stop_review_host(debug);

    let release_record: Value = serde_json::from_slice(
        &std::fs::read(port_record_file(&home, KIND_PROFILE, false)).expect("release port record"),
    )
    .expect("release port record JSON");
    assert_eq!(release_record["port"], release_port);
    assert_eq!(release_record["locator"], release_locator);
    let _ = std::fs::remove_dir_all(&home);
}
