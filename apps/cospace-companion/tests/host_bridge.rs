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

fn review_url_after_handshake(host: &mut Host, home: &std::path::Path) -> String {
    host.frame(&json!({
        "id": "preview-handshake",
        "method": "ping",
        "payload": {
            "protocolVersion": 1,
            "extensionVersion": "0.1.3",
            "minSupportedProtocolVersion": 1,
            "maxSupportedProtocolVersion": 1,
        },
    }));
    let handshake = host.read_frame();
    assert_eq!(handshake["result"]["buildKind"], "release");
    host.frame(&json!({
        "id": "preview-ready",
        "method": "previewReady",
        "payload": { "language": "en" },
    }));
    let ready = host.read_frame();
    assert_eq!(ready["id"], "preview-ready");
    assert!(ready.get("error").is_none(), "previewReady failed: {ready}");

    let mut client = wait_for_socket(home, PORT_PROFILE);
    client
        .write_all(
            format!(
                "{}\n",
                serde_json::to_string(&json!({
                    "id": "issue00000000001",
                    "method": "issueReviewPreview",
                    "args": { "docId": "document-one" },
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

#[test]
fn host_reuses_the_review_port_after_restart() {
    let home = home().with_file_name(format!("cospace-host-port-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&home);
    std::fs::create_dir_all(&home).expect("temp port home");
    let spawn = || {
        let mut child = Command::new(env!("CARGO_BIN_EXE_cospace-companion"))
            .arg(ORIGIN)
            .env("HOME", &home)
            .env("USERPROFILE", &home)
            .env("LOCALAPPDATA", home.join("AppData/Local"))
            .env_remove("XDG_DATA_HOME")
            .env("COSPACE_BROWSER_PROFILE", PORT_PROFILE)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .expect("spawn port host");
        let stdin = child.stdin.take().expect("port host stdin");
        let stdout = child.stdout.take().expect("port host stdout");
        Host {
            child,
            stdin: Some(stdin),
            stdout,
        }
    };

    let mut first = spawn();
    let first_url = review_url_after_handshake(&mut first, &home);
    assert!(first_url.starts_with("http://127.0.0.1:"));
    let first_address = url::Url::parse(&first_url).expect("review URL");
    let mut stream =
        std::net::TcpStream::connect(("127.0.0.1", first_address.port().expect("review port")))
            .expect("connect review page");
    let author = format!(
        "{}:{}",
        first_address.host_str().expect("review host"),
        first_address.port().expect("review port")
    );
    stream
        .write_all(
            format!(
                "GET {} HTTP/1.1\r\nHost: {author}\r\nConnection: close\r\n\r\n",
                first_address.path(),
            )
            .as_bytes(),
        )
        .expect("request review page");
    let mut page = String::new();
    stream
        .read_to_string(&mut page)
        .expect("read review page response");
    assert!(page.starts_with("HTTP/1.1 200 OK"), "{page}");
    drop(stream);
    first.stdin.take();
    let status = first.child.wait().expect("first port host exit");
    assert!(status.success(), "first port host exit status {status:?}");

    let mut second = spawn();
    let second_url = review_url_after_handshake(&mut second, &home);
    assert_eq!(
        second_url, first_url,
        "host restart must reuse the stable review port"
    );
    second.stdin.take();
    let status = second.child.wait().expect("second port host exit");
    assert!(status.success(), "second port host exit status {status:?}");
    let _ = std::fs::remove_dir_all(&home);
}
