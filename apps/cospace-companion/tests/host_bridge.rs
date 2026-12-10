//! Native Messaging Host framing and relay test.
//!
//! The host is the piece a browser launches. This test plays the browser: it
//! speaks length-prefixed Native Messaging frames on stdio, performs the bridge
//! handshake, and then drives one kernel call from a bridge client to prove the
//! request reaches the "browser" and the reply comes back unchanged.
use std::io::{Read, Write};
use std::path::PathBuf;
use std::process::{Child, ChildStdin, Command, Stdio};
use std::time::{Duration, Instant};

use interprocess::local_socket::{prelude::*, ConnectOptions, GenericFilePath};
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

fn wait_for_socket(path: &std::path::Path) -> interprocess::local_socket::Stream {
    let name = path.to_fs_name::<GenericFilePath>().expect("socket name");
    let deadline = Instant::now() + Duration::from_secs(5);
    loop {
        if let Ok(stream) = ConnectOptions::new().name(name.clone()).connect_sync() {
            return stream;
        }
        assert!(Instant::now() < deadline, "host socket never appeared");
        std::thread::sleep(Duration::from_millis(25));
    }
}

#[test]
fn host_relays_mcp_requests_to_the_browser_and_back() {
    let home = home();
    let _ = std::fs::remove_dir_all(&home);
    std::fs::create_dir_all(&home).expect("temp home");
    let mut child = Command::new(env!("CARGO_BIN_EXE_cospace-companion"))
        .arg(ORIGIN)
        .env("HOME", &home)
        .env("USERPROFILE", &home)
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
    let socket = home
        .join(".cospace-browser-bridge")
        .join(PROFILE)
        .join("bridge.sock");
    let mut early = wait_for_socket(&socket);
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
    assert_eq!(conflict["kind"], "bridge-in-use");
    assert!(!second.wait().expect("competing host exit").success());
    assert_eq!(
        handshake["result"]["companionVersion"],
        env!("CARGO_PKG_VERSION")
    );

    // Drive one kernel call through the local socket.
    let mut client = wait_for_socket(&socket);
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
