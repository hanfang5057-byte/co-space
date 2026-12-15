//! Doctor diagnostics over the real local IPC host and its failure states.
#![cfg(unix)]

use std::io::{BufRead, BufReader, Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::{Duration, Instant};

use interprocess::local_socket::{prelude::*, GenericFilePath, ListenerOptions};
use interprocess::TryClone;
use serde_json::{json, Value};

const ORIGIN: &str = "chrome-extension://abcdefghijklmnopabcdefghijklmnop/";
static NEXT: AtomicUsize = AtomicUsize::new(1);

struct Host {
    child: Child,
    stdin: Option<ChildStdin>,
    stdout: std::process::ChildStdout,
}

impl Host {
    fn spawn(home: &Path, profile: &str) -> Self {
        let mut child = Command::new(env!("CARGO_BIN_EXE_cospace-companion"))
            .arg(ORIGIN)
            .env("HOME", home)
            .env("USERPROFILE", home)
            .env("COSPACE_BROWSER_PROFILE", profile)
            .env_remove("XDG_DATA_HOME")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .expect("spawn host");
        let stdin = child.stdin.take();
        let stdout = child.stdout.take().expect("host stdout");
        Self {
            child,
            stdin,
            stdout,
        }
    }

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

fn fixture(name: &str) -> (PathBuf, String) {
    let serial = NEXT.fetch_add(1, Ordering::SeqCst);
    let home = PathBuf::from("/tmp").join(format!(
        "cospace-doctor-{name}-{}-{serial}",
        std::process::id()
    ));
    let _ = std::fs::remove_dir_all(&home);
    std::fs::create_dir_all(&home).expect("temporary home");
    (home, format!("doctor{name}{}", std::process::id()))
}

fn doctor(home: &Path, profile: &str) -> Value {
    let output = Command::new(env!("CARGO_BIN_EXE_cospace-companion"))
        .args(["doctor", "--json"])
        .env("HOME", home)
        .env("USERPROFILE", home)
        .env("COSPACE_BROWSER_PROFILE", profile)
        .env_remove("XDG_DATA_HOME")
        .output()
        .expect("run doctor");
    serde_json::from_slice(&output.stdout).expect("doctor JSON")
}

fn wait_for_host(home: &Path, profile: &str) -> Value {
    let deadline = Instant::now() + Duration::from_secs(5);
    loop {
        let report = doctor(home, profile);
        if report["runtime"]["connected"] == Value::Bool(true) {
            return report;
        }
        assert!(Instant::now() < deadline, "host never answered doctor");
        std::thread::sleep(Duration::from_millis(25));
    }
}

fn handshake(host: &mut Host, id: &str, range: (u32, u32)) {
    host.frame(&json!({
        "id": id,
        "method": "ping",
        "payload": {
            "minSupportedProtocolVersion": range.0,
            "maxSupportedProtocolVersion": range.1,
            "extensionVersion": "0.1.3",
        },
    }));
}

#[test]
fn doctor_tracks_host_extension_handshake_and_offline_states() {
    let (home, profile) = fixture("host");
    let mut host = Host::spawn(&home, &profile);

    let report = wait_for_host(&home, &profile);
    let runtime = &report["runtime"];
    assert_eq!(runtime["state"], "extension-offline");
    assert_eq!(runtime["connected"], true);
    assert_eq!(runtime["companionVersion"], env!("CARGO_PKG_VERSION"));
    assert_eq!(runtime["protocolVersion"], 1);
    assert_eq!(runtime["extensionConnected"], false);
    assert!(runtime["extensionErrorCode"].is_null());
    assert!(runtime["errorCode"].is_null());
    assert!(
        runtime["updateState"].is_string(),
        "status must answer locally before the extension handshake"
    );

    handshake(&mut host, "handshake1", (1, 1));
    let reply = host.read_frame();
    assert_eq!(reply["id"], "handshake1");
    assert_eq!(reply["result"]["negotiatedProtocolVersion"], 1);
    let report = doctor(&home, &profile);
    let runtime = &report["runtime"];
    assert_eq!(runtime["state"], "connected");
    assert_eq!(runtime["connected"], true);
    assert_eq!(runtime["extensionConnected"], true);
    assert_eq!(runtime["extensionVersion"], "0.1.3");
    assert_eq!(runtime["extensionProtocolVersion"], 1);
    assert!(runtime["extensionErrorCode"].is_null());
    assert!(runtime["errorCode"].is_null());

    handshake(&mut host, "handshake2", (2, 2));
    let reply = host.read_frame();
    assert_eq!(reply["id"], "handshake2");
    assert_eq!(reply["error"]["code"], "UPDATE_COMPANION");
    let report = doctor(&home, &profile);
    let runtime = &report["runtime"];
    assert_eq!(runtime["state"], "extension-protocol-mismatch");
    assert_eq!(runtime["connected"], true);
    assert_eq!(runtime["companionVersion"], env!("CARGO_PKG_VERSION"));
    assert_eq!(runtime["extensionConnected"], false);
    assert_eq!(runtime["extensionErrorCode"], "UPDATE_COMPANION");
    assert!(runtime["errorCode"].is_null());

    handshake(&mut host, "handshake3", (1, 1));
    let reply = host.read_frame();
    assert_eq!(reply["id"], "handshake3");
    assert!(reply.get("result").is_some());
    let report = doctor(&home, &profile);
    assert_eq!(report["runtime"]["state"], "connected");
    assert_eq!(report["runtime"]["extensionConnected"], true);
    assert!(report["runtime"]["extensionErrorCode"].is_null());

    drop(host);
    let report = doctor(&home, &profile);
    let runtime = &report["runtime"];
    assert_eq!(runtime["state"], "host-offline");
    assert_eq!(runtime["connected"], false);
    assert_eq!(runtime["errorCode"], "EXTENSION_OFFLINE");
    let _ = std::fs::remove_dir_all(&home);
}

#[test]
fn doctor_reports_a_stalled_host_as_timeout() {
    let (home, profile) = fixture("timeout");
    let path = home
        .join(".cospace-browser-bridge")
        .join(&profile)
        .join("bridge.sock");
    std::fs::create_dir_all(path.parent().expect("socket directory")).expect("socket directory");
    let name = path.to_fs_name::<GenericFilePath>().expect("socket name");
    let listener = ListenerOptions::new()
        .name(name)
        .create_sync()
        .expect("fake host");
    let server = std::thread::spawn(move || {
        let Some(Ok(connection)) = listener.incoming().next() else {
            return;
        };
        let mut reader = BufReader::new(connection.try_clone().expect("clone"));
        let mut line = String::new();
        let _ = reader.read_line(&mut line);
        std::thread::sleep(Duration::from_millis(2300));
    });
    let report = doctor(&home, &profile);
    let runtime = &report["runtime"];
    assert_eq!(runtime["state"], "timeout");
    assert_eq!(runtime["connected"], false);
    assert_eq!(runtime["errorCode"], "EXTENSION_OFFLINE");
    server.join().expect("fake host thread");
    let _ = std::fs::remove_dir_all(&home);
}

#[test]
fn doctor_reports_a_host_protocol_mismatch() {
    let (home, profile) = fixture("mismatch");
    let path = home
        .join(".cospace-browser-bridge")
        .join(&profile)
        .join("bridge.sock");
    std::fs::create_dir_all(path.parent().expect("socket directory")).expect("socket directory");
    let name = path.to_fs_name::<GenericFilePath>().expect("socket name");
    let listener = ListenerOptions::new()
        .name(name)
        .create_sync()
        .expect("fake host");
    let server = std::thread::spawn(move || {
        let Some(Ok(mut connection)) = listener.incoming().next() else {
            return;
        };
        let mut reader = BufReader::new(connection.try_clone().expect("clone"));
        let mut line = String::new();
        reader.read_line(&mut line).expect("doctor request");
        let request: Value = serde_json::from_str(line.trim_end()).expect("request JSON");
        let id = request["id"].as_str().expect("request id");
        let reply = json!({
            "id": id,
            "error": {
                "code": "UPDATE_COMPANION",
                "message": "Update the companion.",
            },
        });
        connection
            .write_all(
                format!("{}\n", serde_json::to_string(&reply).expect("reply JSON")).as_bytes(),
            )
            .expect("reply");
    });
    let report = doctor(&home, &profile);
    let runtime = &report["runtime"];
    assert_eq!(runtime["state"], "protocol-mismatch");
    assert_eq!(runtime["connected"], true);
    assert_eq!(runtime["errorCode"], "UPDATE_COMPANION");
    assert!(runtime["companionVersion"].is_null());
    server.join().expect("fake host thread");
    let _ = std::fs::remove_dir_all(&home);
}
