//! Channel limits and reservation behaviour of the Native Messaging host.
//!
//! The host used to read a complete line before checking its size, and it
//! checked a request's pending ID in one lock acquisition and inserted it in
//! another. These tests drive the real binary over its local socket: an
//! oversized line must be refused without waiting for its end, and two
//! connections claiming one ID must not silently overwrite each other.
use std::io::{BufRead, BufReader, Read, Write};
use std::path::PathBuf;
use std::process::{Child, ChildStdin, Command, Stdio};
use std::time::{Duration, Instant};

use cospace_companion::framing::MAX_CLIENT_LINE_BYTES;
use interprocess::local_socket::{prelude::*, ConnectOptions};
use interprocess::TryClone;
use serde_json::{json, Value};

const ORIGIN: &str = "chrome-extension://abcdefghijklmnopabcdefghijklmnop/";

fn profile_for(home: &std::path::Path) -> String {
    home.file_name()
        .expect("temp home name")
        .to_string_lossy()
        .chars()
        .map(|character| {
            if character.is_ascii_alphanumeric() || character == '_' || character == '-' {
                character
            } else {
                '_'
            }
        })
        .collect()
}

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

fn home(name: &str) -> PathBuf {
    let base = if cfg!(unix) {
        PathBuf::from("/tmp")
    } else {
        std::env::temp_dir()
    };
    base.join(format!("cospace-limits-{}-{name}", std::process::id()))
}

#[cfg(unix)]
fn wait_for_socket(home: &std::path::Path) -> interprocess::local_socket::Stream {
    use interprocess::local_socket::GenericFilePath;
    let profile = profile_for(home);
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
fn wait_for_socket(home: &std::path::Path) -> interprocess::local_socket::Stream {
    use interprocess::local_socket::GenericNamespaced;
    let name = cospace_companion::paths::bridge_pipe_name(&profile_for(home))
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

fn spawn_host(home: &std::path::Path) -> Host {
    std::fs::create_dir_all(home).expect("temp home");
    let profile = profile_for(home);
    let mut child = Command::new(env!("CARGO_BIN_EXE_cospace-companion"))
        .arg(ORIGIN)
        .env("HOME", home)
        .env("USERPROFILE", home)
        .env("LOCALAPPDATA", home.join("AppData/Local"))
        .env_remove("XDG_DATA_HOME")
        .env("COSPACE_BROWSER_PROFILE", profile)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .expect("spawn host");
    let stdin = child.stdin.take().expect("host stdin");
    let stdout = child.stdout.take().expect("host stdout");
    Host {
        child,
        stdin: Some(stdin),
        stdout,
    }
}

#[test]
fn an_oversized_client_line_is_refused_and_the_connection_closes() {
    let home = home("oversized");
    let _ = std::fs::remove_dir_all(&home);
    let host = spawn_host(&home);
    let stream = wait_for_socket(&home);

    // One byte over the limit is enough; the host must answer without waiting
    // for a newline it would never accept.
    let payload = vec![b'a'; MAX_CLIENT_LINE_BYTES + 1];
    {
        let mut writer = stream.try_clone().expect("clone stream");
        let _ = writer.write_all(&payload);
        let _ = writer.flush();
    }

    let mut reader = BufReader::new(stream);
    let mut line = String::new();
    reader.read_line(&mut line).expect("refusal reply");
    let reply: Value = serde_json::from_str(line.trim_end()).expect("refusal JSON");
    assert_eq!(reply["error"]["code"], "REQUEST_TOO_LARGE");

    let mut rest = String::new();
    let read = reader.read_line(&mut rest).expect("closed stream");
    assert_eq!(read, 0, "the host must close the out-of-sync stream");
    drop(host);
    let _ = std::fs::remove_dir_all(&home);
}

#[test]
fn two_connections_cannot_claim_one_request_id() {
    let home = home("duplicate");
    let _ = std::fs::remove_dir_all(&home);
    let mut host = spawn_host(&home);
    let mut first = wait_for_socket(&home);
    let mut second = wait_for_socket(&home);

    // Complete the browser handshake so the host accepts bridge requests.
    host.frame(&json!({
        "id": "handshake1",
        "method": "ping",
        "payload": {
            "protocolVersion": 1,
            "extensionVersion": "0.1.3",
            "minSupportedProtocolVersion": 1,
            "maxSupportedProtocolVersion": 1,
        },
    }));
    let handshake = host.read_frame();
    assert_eq!(handshake["result"]["negotiatedProtocolVersion"], 1);

    let request = |id: &str| {
        format!(
            "{}\n",
            serde_json::to_string(&json!({
                "id": id,
                "method": "getTreeSnapshot",
                "args": { "kernelBridgeVersion": 1, "kernelArguments": [] },
            }))
            .expect("request JSON")
        )
    };
    let id = "abcdefghijklmnop";
    first
        .write_all(request(id).as_bytes())
        .expect("first request");
    first.flush().expect("first flush");
    // The host forwards the first request to the browser; read that frame so the
    // pipe stays clear.
    let forwarded = host.read_frame();
    assert_eq!(forwarded["id"], id);

    second
        .write_all(request(id).as_bytes())
        .expect("second request");
    second.flush().expect("second flush");
    let mut duplicate_line = String::new();
    {
        let mut reader = BufReader::new(&mut second);
        reader
            .read_line(&mut duplicate_line)
            .expect("duplicate reply");
    }
    let duplicate: Value = serde_json::from_str(duplicate_line.trim_end()).expect("duplicate JSON");
    assert_eq!(duplicate["error"]["code"], "INVALID_INPUT");
    assert_eq!(
        duplicate["error"]["message"],
        "Duplicate bridge request ID."
    );

    // The original request's reply still reaches its own connection.
    host.frame(&json!({ "id": id, "result": { "ok": true } }));
    let mut reply_line = String::new();
    {
        let mut reader = BufReader::new(&mut first);
        reader.read_line(&mut reply_line).expect("first reply");
    }
    let reply: Value = serde_json::from_str(reply_line.trim_end()).expect("reply JSON");
    assert_eq!(reply["result"]["ok"], true);

    drop(host);
    let _ = std::fs::remove_dir_all(&home);
}
