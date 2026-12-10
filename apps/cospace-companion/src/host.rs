//! Native Messaging Host mode.
//!
//! The browser launches this same executable with the extension origin as the
//! first argument. The host owns the per-user local socket, receives framed
//! Native Messaging messages from the extension, and relays MCP kernel calls to
//! it. Nothing here understands CoSpace review semantics; the extension remains
//! the only decision maker.
#![deny(missing_docs)]

use std::collections::HashMap;
use std::io::{Read, Write};
use std::sync::mpsc;
use std::sync::{Arc, Mutex};

use fs2::FileExt;
use interprocess::local_socket::prelude::*;
use interprocess::local_socket::ListenerOptions;
use interprocess::TryClone;
use serde_json::{json, Map, Value};

use crate::ids::is_bridge_request_id;
use crate::json::{as_object, compact};
use crate::paths;
use crate::version::{
    negotiate_bridge_protocol, BRIDGE_PROTOCOL_MAX_SUPPORTED, BRIDGE_PROTOCOL_MIN_SUPPORTED,
    BRIDGE_PROTOCOL_VERSION, COMPANION_VERSION,
};

/// Largest Native Messaging frame accepted from the browser.
const MAX_NATIVE_MESSAGE: usize = 1024 * 1024;
/// Largest bridge message forwarded to the browser.
const MAX_BRIDGE_MESSAGE: usize = 900 * 1024;
/// Exit code when another host already owns the socket.
const EXIT_SOCKET_IN_USE: i32 = 4;
/// Exit code when the browser sends a malformed frame.
const EXIT_BAD_FRAME: i32 = 3;
/// Exit code for an invalid invocation.
const EXIT_BAD_USAGE: i32 = 2;

struct Pending {
    owner: u64,
    reply: mpsc::Sender<Value>,
}

/// Shared host state between the browser reader and client connections.
struct State {
    native_ready: bool,
    pending: HashMap<String, Pending>,
}

type Shared = Arc<Mutex<State>>;

/// Run the Native Messaging Host for one extension origin.
pub fn serve(extension_origin: &str) -> i32 {
    if !valid_origin(extension_origin) {
        eprintln!("CoSpace: invalid extension origin.");
        return EXIT_BAD_USAGE;
    }
    let profile = paths::profile_name();
    let Some(directory) = paths::bridge_directory(&profile) else {
        eprintln!("CoSpace: no home directory for the browser bridge.");
        return EXIT_BAD_USAGE;
    };
    if let Err(error) = paths::create_private_directory(&directory) {
        eprintln!("CoSpace: cannot create the browser bridge directory: {error}");
        return EXIT_BAD_USAGE;
    }
    let mut lock_options = std::fs::OpenOptions::new();
    lock_options
        .read(true)
        .write(true)
        .create(true)
        .truncate(false);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        lock_options.mode(0o600);
    }
    let lock = match lock_options.open(directory.join("host.lock")) {
        Ok(file) => file,
        Err(_) => return EXIT_BAD_USAGE,
    };
    if let Err(error) = FileExt::try_lock_exclusive(&lock) {
        if error.kind() == fs2::lock_contended_error().kind() {
            report_bridge_in_use();
        }
        return EXIT_SOCKET_IN_USE;
    }
    #[cfg(unix)]
    let socket_path = directory.join("bridge.sock");
    #[cfg(unix)]
    {
        if socket_is_live(&socket_path) {
            report_bridge_in_use();
            eprintln!("CoSpace bridge socket is already owned by another Native Messaging Host.");
            return EXIT_SOCKET_IN_USE;
        }
        // A stale socket file from a crashed host would block binding.
        let _ = std::fs::remove_file(&socket_path);
    }
    let Ok(listener) = create_listener(&profile) else {
        // A second process may have bound the endpoint after the initial probe.
        #[cfg(unix)]
        if socket_is_live(&socket_path) {
            report_bridge_in_use();
        }
        #[cfg(windows)]
        if pipe_is_live(&profile) {
            report_bridge_in_use();
        }
        eprintln!("CoSpace: cannot open the browser bridge socket.");
        return EXIT_SOCKET_IN_USE;
    };
    #[cfg(unix)]
    {
        let _ = paths::restrict_to_owner(&socket_path);
    }

    let state: Shared = Arc::new(Mutex::new(State {
        native_ready: false,
        pending: HashMap::new(),
    }));
    let output = Arc::new(Mutex::new(std::io::stdout()));

    // Accept MCP clients on their own threads; each holds one request open at a
    // time, which matches how the MCP Companion calls the bridge.
    {
        let state = Arc::clone(&state);
        let output = Arc::clone(&output);
        std::thread::spawn(move || {
            for (client, connection) in (1u64..).zip(listener.incoming()) {
                let Ok(connection) = connection else { break };
                let state = Arc::clone(&state);
                let output = Arc::clone(&output);
                std::thread::spawn(move || serve_client(connection, client, state, output));
            }
        });
    }

    let result = read_browser_frames(&state, &output, extension_origin);
    cleanup(&profile);
    result
}

fn report_bridge_in_use() {
    let output = Arc::new(Mutex::new(std::io::stdout()));
    write_native(&output, &json!({ "kind": "bridge-in-use" }));
}

#[cfg(windows)]
fn pipe_is_live(profile: &str) -> bool {
    use interprocess::local_socket::{ConnectOptions, GenericNamespaced};
    use interprocess::ConnectWaitMode;
    use std::time::Duration;
    let name = paths::bridge_pipe_name(profile);
    let Ok(name) = name.to_ns_name::<GenericNamespaced>() else {
        return false;
    };
    ConnectOptions::new()
        .name(name)
        .wait_mode(ConnectWaitMode::Timeout(Duration::from_millis(250)))
        .connect_sync()
        .is_ok()
}

fn cleanup(profile: &str) {
    #[cfg(unix)]
    if let Some(path) = paths::bridge_socket_path(profile) {
        let _ = std::fs::remove_file(path);
    }
    #[cfg(windows)]
    {
        let _ = profile;
    }
}

fn valid_origin(origin: &str) -> bool {
    let Some(rest) = origin.strip_prefix("chrome-extension://") else {
        return false;
    };
    let Some(id) = rest.strip_suffix('/') else {
        return false;
    };
    id.len() == 32 && id.bytes().all(|byte| (b'a'..=b'p').contains(&byte))
}

#[cfg(unix)]
fn create_listener(profile: &str) -> std::io::Result<interprocess::local_socket::Listener> {
    use interprocess::local_socket::GenericFilePath;
    let path = paths::bridge_socket_path(profile)
        .ok_or_else(|| std::io::Error::new(std::io::ErrorKind::NotFound, "no home"))?;
    let name = path.as_path().to_fs_name::<GenericFilePath>()?;
    ListenerOptions::new().name(name).create_sync()
}

#[cfg(windows)]
fn create_listener(profile: &str) -> std::io::Result<interprocess::local_socket::Listener> {
    use interprocess::local_socket::GenericNamespaced;
    let name = paths::bridge_pipe_name(profile).to_ns_name::<GenericNamespaced>()?;
    ListenerOptions::new().name(name).create_sync()
}

#[cfg(unix)]
fn socket_is_live(path: &std::path::Path) -> bool {
    use interprocess::local_socket::{ConnectOptions, GenericFilePath};
    use interprocess::ConnectWaitMode;
    use std::time::Duration;
    let Ok(name) = path.to_fs_name::<GenericFilePath>() else {
        return false;
    };
    ConnectOptions::new()
        .name(name)
        .wait_mode(ConnectWaitMode::Timeout(Duration::from_millis(250)))
        .connect_sync()
        .is_ok()
}

/// Read length-prefixed Native Messaging frames until the browser closes stdin.
fn read_browser_frames(state: &Shared, output: &Arc<Mutex<std::io::Stdout>>, origin: &str) -> i32 {
    let mut stdin = std::io::stdin();
    let mut header = [0u8; 4];
    loop {
        match stdin.read_exact(&mut header) {
            Ok(()) => {}
            Err(error) if error.kind() == std::io::ErrorKind::UnexpectedEof => return 0,
            Err(_) => return 0,
        }
        let length = u32::from_le_bytes(header) as usize;
        if length > MAX_NATIVE_MESSAGE {
            return EXIT_BAD_FRAME;
        }
        let mut body = vec![0u8; length];
        if stdin.read_exact(&mut body).is_err() {
            return 0;
        }
        let Ok(message) = serde_json::from_slice::<Value>(&body) else {
            write_native(
                output,
                &json!({ "id": Value::Null, "error": "Invalid message" }),
            );
            continue;
        };
        handle_browser_message(state, output, origin, &message);
    }
}

fn handle_browser_message(
    state: &Shared,
    output: &Arc<Mutex<std::io::Stdout>>,
    origin: &str,
    message: &Value,
) {
    let Some(map) = as_object(message) else {
        write_native(
            output,
            &json!({ "id": Value::Null, "error": "Invalid message" }),
        );
        return;
    };
    let Some(id) = map.get("id").and_then(Value::as_str) else {
        write_native(
            output,
            &json!({ "id": Value::Null, "error": "Invalid message" }),
        );
        return;
    };
    if map.get("method").and_then(Value::as_str) == Some("ping") {
        let payload = map.get("payload").and_then(as_object);
        let Some(payload) = payload else {
            write_native(
                output,
                &json!({ "id": Value::Null, "error": "Invalid message" }),
            );
            return;
        };
        let range = payload
            .get("minSupportedProtocolVersion")
            .and_then(Value::as_u64)
            .zip(
                payload
                    .get("maxSupportedProtocolVersion")
                    .and_then(Value::as_u64),
            )
            .filter(|(min, max)| max >= min)
            .map(|(min, max)| (min as u32, max as u32))
            .or_else(|| {
                payload
                    .get("protocolVersion")
                    .and_then(Value::as_u64)
                    .map(|version| (version as u32, version as u32))
            });
        let Some((min, max)) = range else {
            write_native(
                output,
                &json!({
                    "id": id,
                    "error": {
                        "code": "BRIDGE_PROTOCOL_MISMATCH",
                        "message": "Update the CoSpace browser component shown in popup settings.",
                    },
                }),
            );
            return;
        };
        match negotiate_bridge_protocol(min, max) {
            Ok(negotiated) => {
                if let Ok(mut guard) = state.lock() {
                    guard.native_ready = true;
                }
                let mut result = Map::new();
                result.insert(
                    "companionVersion".into(),
                    Value::String(COMPANION_VERSION.into()),
                );
                result.insert(
                    "protocolVersion".into(),
                    Value::Number(BRIDGE_PROTOCOL_VERSION.into()),
                );
                result.insert(
                    "negotiatedProtocolVersion".into(),
                    Value::Number(negotiated.into()),
                );
                result.insert(
                    "minSupportedProtocolVersion".into(),
                    Value::Number(BRIDGE_PROTOCOL_MIN_SUPPORTED.into()),
                );
                result.insert(
                    "maxSupportedProtocolVersion".into(),
                    Value::Number(BRIDGE_PROTOCOL_MAX_SUPPORTED.into()),
                );
                if let Some(version) = payload.get("extensionVersion").and_then(Value::as_str) {
                    result.insert("extensionVersion".into(), Value::String(version.into()));
                }
                result.insert("extensionOrigin".into(), Value::String(origin.into()));
                result.insert("exclusiveAccess".into(), Value::Bool(true));
                write_native(
                    output,
                    &json!({ "id": id, "result": Value::Object(result) }),
                );
            }
            Err(code) => write_native(
                output,
                &json!({
                    "id": id,
                    "error": {
                        "code": code,
                        "message": "Update the CoSpace browser component shown in popup settings.",
                    },
                }),
            ),
        }
        return;
    }
    if !is_bridge_request_id(id) {
        write_native(
            output,
            &json!({ "id": Value::Null, "error": "Invalid message" }),
        );
        return;
    }
    let Some(pending) = state
        .lock()
        .ok()
        .and_then(|mut guard| guard.pending.remove(id))
    else {
        return;
    };
    let mut reply = Map::new();
    reply.insert("id".to_string(), Value::String(id.to_string()));
    if let Some(result) = map.get("result") {
        reply.insert("result".to_string(), result.clone());
    }
    if let Some(error) = map.get("error") {
        reply.insert("error".to_string(), error.clone());
    }
    let _ = pending.reply.send(Value::Object(reply));
}

fn write_native(output: &Arc<Mutex<std::io::Stdout>>, message: &Value) {
    let body = compact(message);
    let body = body.as_bytes();
    if body.len() > MAX_NATIVE_MESSAGE {
        return;
    }
    let mut header = [0u8; 4];
    header.copy_from_slice(&(body.len() as u32).to_le_bytes());
    if let Ok(mut stdout) = output.lock() {
        let _ = stdout.write_all(&header);
        let _ = stdout.write_all(body);
        let _ = stdout.flush();
    }
}

/// Serve one MCP client connection until it closes.
fn serve_client(
    connection: interprocess::local_socket::Stream,
    client: u64,
    state: Shared,
    output: Arc<Mutex<std::io::Stdout>>,
) {
    use std::io::{BufRead, BufReader};
    let reader = BufReader::new(connection);
    let mut writer = reader.get_ref().try_clone().ok();
    let mut line = String::new();
    let mut reader = reader;
    loop {
        line.clear();
        match reader.read_line(&mut line) {
            Ok(0) | Err(_) => break,
            Ok(_) => {}
        }
        let Ok(request) = serde_json::from_str::<Value>(line.trim_end()) else {
            break;
        };
        let Some(map) = as_object(&request) else {
            break;
        };
        let (Some(id), Some(method)) = (
            map.get("id").and_then(Value::as_str),
            map.get("method").and_then(Value::as_str),
        ) else {
            break;
        };
        if !is_bridge_request_id(id) {
            break;
        }
        let mut reply_now: Option<Value> = None;
        {
            let Ok(guard) = state.lock() else { break };
            if !guard.native_ready {
                reply_now = Some(json!({
                    "id": id,
                    "error": {
                        "code": "EXTENSION_OFFLINE",
                        "message": "Open the CoSpace extension popup and connect the browser bridge.",
                    },
                }));
            } else if guard.pending.contains_key(id) {
                reply_now = Some(json!({
                    "id": id,
                    "error": {
                        "code": "INVALID_INPUT",
                        "message": "Duplicate bridge request ID.",
                    },
                }));
            }
        }
        if let Some(reply) = reply_now {
            write_line(&mut writer, &reply);
            continue;
        }
        let message = json!({
            "id": id,
            "kind": "mcp-request",
            "method": method,
            "args": map.get("args").cloned().unwrap_or(Value::Null),
        });
        if compact(&message).len() > MAX_BRIDGE_MESSAGE {
            write_line(
                &mut writer,
                &json!({
                    "id": id,
                    "error": {
                        "code": "REQUEST_TOO_LARGE",
                        "message": "This request exceeds the browser bridge message limit.",
                    },
                }),
            );
            continue;
        }
        let (sender, receiver) = mpsc::channel();
        if let Ok(mut guard) = state.lock() {
            guard.pending.insert(
                id.to_string(),
                Pending {
                    owner: client,
                    reply: sender,
                },
            );
        }
        write_native(&output, &message);
        // Wait for the browser, but never forever: a disconnected extension would
        // otherwise pin this thread and its pending entry for the host lifetime.
        match receiver.recv_timeout(std::time::Duration::from_secs(60)) {
            Ok(reply) => write_line(&mut writer, &reply),
            Err(_) => {
                if let Ok(mut guard) = state.lock() {
                    guard.pending.remove(id);
                }
                write_line(
                    &mut writer,
                    &json!({
                        "id": id,
                        "error": {
                            "code": "EXTENSION_OFFLINE",
                            "message": "Browser extension did not respond.",
                        },
                    }),
                );
                break;
            }
        }
    }
    if let Ok(mut guard) = state.lock() {
        guard.pending.retain(|_, pending| pending.owner != client);
    }
}

fn write_line(writer: &mut Option<interprocess::local_socket::Stream>, message: &Value) {
    let Some(stream) = writer.as_mut() else {
        return;
    };
    let mut line = compact(message);
    line.push('\n');
    let _ = stream.write_all(line.as_bytes());
    let _ = stream.flush();
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_chrome_extension_origins_are_accepted() {
        assert!(valid_origin(
            "chrome-extension://abcdefghijklmnopabcdefghijklmnop/"
        ));
        assert!(!valid_origin(
            "chrome-extension://abcdefghijklmnopabcdefghijklmno/"
        ));
        assert!(!valid_origin("https://example.test/"));
        assert!(!valid_origin(
            "chrome-extension://ABCDEFGHIJKLMNOPABCDEFGHIJKLMNOP/"
        ));
    }

    #[test]
    fn bridge_protocol_negotiation_reports_which_side_to_update() {
        assert_eq!(negotiate_bridge_protocol(1, 1), Ok(1));
        assert_eq!(negotiate_bridge_protocol(2, 3), Err("UPDATE_COMPANION"));
        assert_eq!(negotiate_bridge_protocol(0, 0), Err("UPDATE_EXTENSION"));
    }
}
