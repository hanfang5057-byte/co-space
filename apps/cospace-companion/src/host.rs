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
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::mpsc;
use std::sync::{Arc, Mutex};

use fs2::FileExt;
use interprocess::local_socket::prelude::*;
use interprocess::local_socket::ListenerOptions;
use interprocess::TryClone;
use serde::Deserialize;
use serde_json::{json, Map, Value};

use crate::framing::{
    read_line_bounded, LineError, BROWSER_REPLY_TIMEOUT, CLIENT_READ_TIMEOUT, CLIENT_WRITE_TIMEOUT,
    MAX_BRIDGE_CLIENTS, MAX_CLIENT_LINE_BYTES, MAX_PENDING_REPLIES,
};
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
    preview_ready: bool,
    preview: Option<Arc<crate::preview::Preview>>,
    pending: HashMap<String, Pending>,
    update_service: crate::update::UpdateService,
}

/// Whether this client may send its request to the browser.
enum Reservation {
    Ready,
    Offline,
    Duplicate,
    Full,
}

impl State {
    /// Check readiness, duplicates, capacity and insertion in one critical
    /// section. Splitting the check from the insert let two connections claim
    /// the same ID and let `insert` silently replace the first entry.
    fn reserve_reply(&mut self, id: &str, owner: u64, reply: mpsc::Sender<Value>) -> Reservation {
        if !self.native_ready {
            return Reservation::Offline;
        }
        if self.pending.contains_key(id) {
            return Reservation::Duplicate;
        }
        if self.pending.len() >= MAX_PENDING_REPLIES {
            return Reservation::Full;
        }
        self.pending.insert(id.to_owned(), Pending { owner, reply });
        Reservation::Ready
    }
}

type Shared = Arc<Mutex<State>>;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct StartRequest {
    extension_protocol: ProtocolRange,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ProtocolRange {
    min: u32,
    max: u32,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct StatusRequest {
    #[serde(default)]
    force: bool,
}

fn status_response(
    payload: Option<&Value>,
    service: &crate::update::UpdateService,
) -> Result<Value, crate::error::ReviewError> {
    let request: StatusRequest = serde_json::from_value(payload.cloned().unwrap_or(Value::Null))
        .map_err(|_| crate::error::ReviewError::new("INVALID_INPUT", "Invalid status request."))?;
    let root = paths::install_root().ok_or_else(|| {
        crate::error::ReviewError::new("IO_ERROR", "The update state is unavailable.")
    })?;
    let operation = crate::update::read_update_state(&root.join("update"))?;
    let reconnecting = operation
        .as_ref()
        .is_some_and(|state| state.phase == crate::update::UpdatePhase::Reconnecting);
    let update_check = if reconnecting {
        service.status()
    } else {
        service.check(request.force)
    };
    let capabilities = if service.can_apply() {
        vec!["status", "check", "start"]
    } else if service.can_check() {
        vec!["status", "check"]
    } else {
        vec!["status"]
    };
    Ok(json!({
        "currentVersion": COMPANION_VERSION,
        "capabilities": capabilities,
        "check": update_check,
        "operation": operation,
    }))
}

fn valid_request_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 64
        && id
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-' || byte == b'_')
}

fn service_from(state: &Shared) -> Result<crate::update::UpdateService, crate::error::ReviewError> {
    state
        .lock()
        .map(|guard| guard.update_service.clone())
        .map_err(|_| {
            crate::error::ReviewError::new("UNAVAILABLE", "The update service is unavailable.")
        })
}

fn ping_response(
    state: &Shared,
    origin: &str,
    payload: Option<&Value>,
) -> Result<Value, crate::error::ReviewError> {
    let payload = payload
        .and_then(as_object)
        .ok_or_else(|| crate::error::ReviewError::new("INVALID_INPUT", "Invalid ping request."))?;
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
        })
        .ok_or_else(|| {
            crate::error::ReviewError::new(
                "BRIDGE_PROTOCOL_MISMATCH",
                "Update the CoSpace browser component shown in popup settings.",
            )
        })?;
    let negotiated = negotiate_bridge_protocol(range.0, range.1).map_err(|code| {
        crate::error::ReviewError::new(
            code,
            "Update the CoSpace browser component shown in popup settings.",
        )
    })?;
    if let Ok(mut guard) = state.lock() {
        guard.native_ready = true;
    }
    #[cfg(unix)]
    confirm_after_handshake();
    if let Ok(guard) = state.lock() {
        let _ = guard.update_service.start_periodic();
    }
    let mut result = Map::new();
    result.insert("companionVersion".into(), json!(COMPANION_VERSION));
    result.insert("protocolVersion".into(), json!(BRIDGE_PROTOCOL_VERSION));
    result.insert("negotiatedProtocolVersion".into(), json!(negotiated));
    result.insert(
        "minSupportedProtocolVersion".into(),
        json!(BRIDGE_PROTOCOL_MIN_SUPPORTED),
    );
    result.insert(
        "maxSupportedProtocolVersion".into(),
        json!(BRIDGE_PROTOCOL_MAX_SUPPORTED),
    );
    result.insert("extensionOrigin".into(), json!(origin));
    result.insert("exclusiveAccess".into(), json!(true));
    result.insert("profile".into(), json!(paths::profile_name()));
    if let Some(version) = payload.get("extensionVersion").and_then(Value::as_str) {
        result.insert("extensionVersion".into(), json!(version));
    }
    Ok(Value::Object(result))
}

fn start_response(
    service: &crate::update::UpdateService,
    payload: Option<&Value>,
) -> Result<Value, crate::error::ReviewError> {
    let request: StartRequest = serde_json::from_value(payload.cloned().unwrap_or(Value::Null))
        .map_err(|_| crate::error::ReviewError::new("INVALID_INPUT", "Invalid start request."))?;
    let range = request.extension_protocol;
    if range.max < range.min {
        return Err(crate::error::ReviewError::new(
            "INVALID_INPUT",
            "Invalid start request.",
        ));
    }
    let operation = service.start_update(range.min, range.max)?;
    Ok(json!({ "operationId": operation.operation_id, "state": operation.phase }))
}

/// Run the Native Messaging Host for one extension origin.
pub fn serve(extension_origin: &str) -> i32 {
    if !valid_origin(extension_origin) {
        eprintln!("CoSpace: invalid extension origin.");
        return EXIT_BAD_USAGE;
    }
    let Some(lock_directory) = paths::update_lock_directory() else {
        return EXIT_BAD_USAGE;
    };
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

    let Some(install_root) = paths::install_root() else {
        return EXIT_BAD_USAGE;
    };
    // Reconcile an interrupted update before reporting status: the stable entry
    // is authoritative, so a crash only needs the persisted phase compared with
    // the link, not a separate recovery process.
    #[cfg(unix)]
    let _ = crate::update::reconcile_startup(&install_root);
    let update_service = crate::update::UpdateService::new(
        Arc::new(crate::update::FixedHttpsSource::default()),
        crate::update::configured_update_key(),
        lock_directory,
        install_root.join("update"),
    );
    let pending_handshake = crate::update::read_update_state(&install_root.join("update"))
        .ok()
        .flatten()
        .is_some_and(|operation| operation.phase == crate::update::UpdatePhase::Reconnecting);
    if !pending_handshake {
        let _ = update_service.start_periodic();
    }
    let preview = crate::preview::Preview::start(crate::bridge::Bridge::for_profile(&profile)).ok();
    let state: Shared = Arc::new(Mutex::new(State {
        native_ready: false,
        preview_ready: false,
        preview: preview.clone(),
        pending: HashMap::new(),
        update_service,
    }));
    let output = Arc::new(Mutex::new(std::io::stdout()));

    // Accept MCP clients on their own threads; each holds one request open at a
    // time, which matches how the MCP Companion calls the bridge.
    {
        let state = Arc::clone(&state);
        let output = Arc::clone(&output);
        let active = Arc::new(AtomicUsize::new(0));
        std::thread::spawn(move || {
            for (client, connection) in (1u64..).zip(listener.incoming()) {
                let Ok(connection) = connection else { break };
                if active.fetch_add(1, Ordering::SeqCst) >= MAX_BRIDGE_CLIENTS {
                    active.fetch_sub(1, Ordering::SeqCst);
                    reject_client(connection);
                    continue;
                }
                let state = Arc::clone(&state);
                let output = Arc::clone(&output);
                let active = Arc::clone(&active);
                std::thread::spawn(move || {
                    serve_client(connection, client, state, output);
                    active.fetch_sub(1, Ordering::SeqCst);
                });
            }
        });
    }

    let (reader_send, reader_receive) = mpsc::sync_channel(1);
    let reader_state = Arc::clone(&state);
    let reader_output = Arc::clone(&output);
    let reader_origin = extension_origin.to_owned();
    if std::thread::Builder::new()
        .name("cospace-native-reader".into())
        .spawn(move || {
            let result = read_browser_frames(&reader_state, &reader_output, &reader_origin);
            let _ = reader_send.send(result);
        })
        .is_err()
    {
        if let Some(preview) = &preview {
            preview.stop();
        }
        cleanup(&profile);
        return EXIT_BAD_USAGE;
    }
    let result = loop {
        match reader_receive.recv_timeout(std::time::Duration::from_millis(200)) {
            Ok(result) => break result,
            Err(mpsc::RecvTimeoutError::Disconnected) => break EXIT_BAD_USAGE,
            Err(mpsc::RecvTimeoutError::Timeout) => {}
        }
        let operation = crate::update::read_update_state(&install_root.join("update"))
            .ok()
            .flatten();
        let should_exit = operation.is_some_and(|operation| {
            operation.phase == crate::update::UpdatePhase::Reconnecting
                && state.lock().ok().is_some_and(|guard| {
                    guard.update_service.owns_operation(&operation.operation_id)
                })
        });
        if should_exit {
            write_native(
                &output,
                &json!({ "kind": "lifecycle", "event": "restarting" }),
            );
            break 0;
        }
    };
    if let Some(preview) = &preview {
        preview.stop();
    }
    cleanup(&profile);
    result
}

fn report_bridge_in_use() {
    let output = Arc::new(Mutex::new(std::io::stdout()));
    write_native(
        &output,
        &json!({ "kind": "lifecycle", "event": "bridge-in-use" }),
    );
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
    if map.get("kind").and_then(Value::as_str) == Some("preview-change") {
        if let Some(document) = map.get("docId").and_then(Value::as_str) {
            let preview = state.lock().ok().and_then(|guard| guard.preview.clone());
            if let Some(preview) = preview {
                preview.changed(document);
            }
        }
        return;
    }
    let Some(id) = map.get("id").and_then(Value::as_str) else {
        write_native(
            output,
            &json!({ "id": Value::Null, "error": "Invalid message" }),
        );
        return;
    };
    if let Some(method) = map.get("method").and_then(Value::as_str) {
        if !valid_request_id(id) {
            write_native(
                output,
                &json!({
                    "id": Value::Null,
                    "error": { "code": "INVALID_INPUT", "message": "Invalid request id." },
                }),
            );
            return;
        }
        let outcome = match method {
            "previewReady" => {
                if let Ok(mut guard) = state.lock() {
                    guard.preview_ready = guard.native_ready;
                    if let Some(preview) = &guard.preview {
                        preview.set_chinese(
                            map.get("payload")
                                .and_then(|value| value.get("language"))
                                .and_then(Value::as_str)
                                .is_some_and(|value| value.starts_with("zh")),
                        );
                    }
                }
                Ok(Value::Null)
            }
            "agents" => Ok(crate::agents::report()),
            "ping" => ping_response(state, origin, map.get("payload")),
            "status" => service_from(state)
                .and_then(|service| status_response(map.get("payload"), &service)),
            "start" => {
                service_from(state).and_then(|service| start_response(&service, map.get("payload")))
            }
            other => Err(crate::error::ReviewError::new(
                "INVALID_INPUT",
                format!("Unknown host method {other}."),
            )),
        };
        match outcome {
            Ok(result) => write_native(output, &json!({ "id": id, "result": result })),
            Err(error) => write_native(
                output,
                &json!({ "id": id, "error": error.public_envelope() }),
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

#[cfg(unix)]
fn confirm_after_handshake() {
    let Some(root) = paths::install_root() else {
        return;
    };
    let Some(locks) = paths::update_lock_directory() else {
        return;
    };
    let Ok(Some(mut state)) = crate::update::read_update_state(&root.join("update")) else {
        return;
    };
    if !matches!(
        state.phase,
        crate::update::UpdatePhase::Reconnecting | crate::update::UpdatePhase::Succeeded
    ) || state.version != COMPANION_VERSION
    {
        return;
    }
    let entry = root.join("bin").join("cospace-companion");
    let paths_match = std::env::current_exe()
        .ok()
        .and_then(|path| path.canonicalize().ok())
        .zip(entry.canonicalize().ok())
        .is_some_and(|(current, stable)| current == stable);
    if !paths_match {
        return;
    }
    if crate::update::confirm_switch(&root, COMPANION_VERSION).is_err() {
        return;
    }
    // Serialize with a concurrent apply before recording the outcome.
    let Ok(_operation) = crate::update::begin_update(&locks) else {
        return;
    };
    state.phase = crate::update::UpdatePhase::Succeeded;
    state.error_code = None;
    let _ = crate::update::write_update_state(&root.join("update"), &state);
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

// Serve one MCP client connection until it closes: one request at a time, and
// every pending reply owned by this client is dropped on disconnect.

/// Bridge method an MCP session uses to announce itself.
const RUNTIME_STATUS_METHOD: &str = "runtime.status";

struct RuntimeStatus {
    instance_id: String,
    companion_version: String,
    agent: Option<String>,
}

/// Validate one session announcement before it reaches the extension.
fn runtime_status_from(args: Option<&Value>) -> Result<RuntimeStatus, crate::error::ReviewError> {
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase", deny_unknown_fields)]
    struct RuntimeStatusArgs {
        instance_id: String,
        companion_version: String,
        #[serde(default)]
        agent: Option<String>,
        #[serde(default)]
        running: bool,
    }
    let parsed: RuntimeStatusArgs = serde_json::from_value(args.cloned().unwrap_or(Value::Null))
        .map_err(|_| crate::error::ReviewError::new("INVALID_INPUT", "Invalid runtime status."))?;
    if !is_bridge_request_id(&parsed.instance_id)
        || !parsed.running
        || !stable_version(&parsed.companion_version)
    {
        return Err(crate::error::ReviewError::new(
            "INVALID_INPUT",
            "Invalid runtime status.",
        ));
    }
    Ok(RuntimeStatus {
        instance_id: parsed.instance_id,
        companion_version: parsed.companion_version,
        agent: parsed.agent.filter(|label| valid_agent_label(label)),
    })
}

/// Stable `major.minor.patch`, digits only.
fn stable_version(value: &str) -> bool {
    let parts: Vec<&str> = value.split('.').collect();
    parts.len() == 3
        && parts.iter().all(|part| {
            !part.is_empty() && part.len() <= 6 && part.bytes().all(|byte| byte.is_ascii_digit())
        })
}

/// Lowercase label a session may declare for itself.
fn valid_agent_label(value: &str) -> bool {
    crate::label::valid(value)
}

fn serve_client(
    connection: interprocess::local_socket::Stream,
    client: u64,
    state: Shared,
    output: Arc<Mutex<std::io::Stdout>>,
) {
    use std::io::BufReader;
    // A peer that connects and stays silent must not pin this thread; a peer
    // that stops reading must not pin it on write either.
    let _ = connection.set_recv_timeout(Some(CLIENT_READ_TIMEOUT));
    let _ = connection.set_send_timeout(Some(CLIENT_WRITE_TIMEOUT));
    let mut reader = BufReader::new(connection);
    let mut writer = reader.get_ref().try_clone().ok();
    loop {
        let line = match read_line_bounded(&mut reader, MAX_CLIENT_LINE_BYTES) {
            Ok(Some(line)) => line,
            Ok(None) => break,
            Err(LineError::TooLong) => {
                // The stream cannot be resynchronised after a refused line.
                write_line(
                    &mut writer,
                    &json!({
                        "id": Value::Null,
                        "error": {
                            "code": "REQUEST_TOO_LARGE",
                            "message": "This request exceeds the bridge client line limit.",
                        },
                    }),
                );
                break;
            }
            Err(_) => break,
        };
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
        if method == crate::preview::ISSUE_METHOD {
            let url = state.lock().ok().and_then(|guard| {
                if !guard.native_ready || !guard.preview_ready {
                    return None;
                }
                let document = map.get("args")?.get("docId")?.as_str()?;
                guard.preview.as_ref()?.issue(document)
            });
            write_line(&mut writer, &json!({ "id": id, "result": url }));
            continue;
        }
        if method == RUNTIME_STATUS_METHOD {
            match runtime_status_from(map.get("args")) {
                Ok(status) => {
                    let mut message = Map::new();
                    message.insert("kind".into(), json!("mcp-status"));
                    message.insert("instanceId".into(), json!(status.instance_id));
                    message.insert("companionVersion".into(), json!(status.companion_version));
                    message.insert("running".into(), json!(true));
                    if let Some(agent) = status.agent {
                        message.insert("agent".into(), json!(agent));
                    }
                    write_native(&output, &Value::Object(message));
                    write_line(
                        &mut writer,
                        &json!({ "id": id, "result": { "accepted": true } }),
                    );
                }
                Err(error) => write_line(
                    &mut writer,
                    &json!({ "id": id, "error": error.public_envelope() }),
                ),
            }
            continue;
        }
        let mut args = map.get("args").cloned().unwrap_or(Value::Null);
        if method == "previewReviewApi" {
            let credential = args
                .as_object_mut()
                .and_then(|args| args.remove("relayCredential"));
            let admitted = state.lock().ok().is_some_and(|guard| {
                guard.preview.as_ref().is_some_and(|preview| {
                    preview.admits_relay(credential.as_ref().and_then(Value::as_str))
                })
            });
            if !admitted {
                write_line(
                    &mut writer,
                    &json!({
                        "id": id, "error": { "code": "FORBIDDEN", "message": "Access denied." },
                    }),
                );
                continue;
            }
        }
        let message = json!({
            "id": id,
            "kind": "mcp-request",
            "method": method,
            "args": args,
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
        let reservation = match state.lock() {
            Ok(mut guard) => guard.reserve_reply(id, client, sender),
            Err(_) => break,
        };
        match reservation {
            Reservation::Ready => {}
            Reservation::Offline => {
                write_line(
                    &mut writer,
                    &json!({
                        "id": id,
                        "error": {
                            "code": "EXTENSION_OFFLINE",
                            "message": "Open the CoSpace extension popup and connect the browser bridge.",
                        },
                    }),
                );
                continue;
            }
            Reservation::Duplicate => {
                write_line(
                    &mut writer,
                    &json!({
                        "id": id,
                        "error": {
                            "code": "INVALID_INPUT",
                            "message": "Duplicate bridge request ID.",
                        },
                    }),
                );
                continue;
            }
            Reservation::Full => {
                write_line(
                    &mut writer,
                    &json!({
                        "id": id,
                        "error": {
                            "code": "LIMIT_EXCEEDED",
                            "message": "Too many pending browser requests.",
                        },
                    }),
                );
                continue;
            }
        }
        write_native(&output, &message);
        // Wait for the browser, but never forever: a disconnected extension would
        // otherwise pin this thread and its pending entry for the host lifetime.
        match receiver.recv_timeout(BROWSER_REPLY_TIMEOUT) {
            Ok(reply) => write_line(&mut writer, &reply),
            Err(_) => {
                if let Ok(mut guard) = state.lock() {
                    // Only the owner may clear this entry; another connection may
                    // already hold a newer request under the same ID.
                    if guard
                        .pending
                        .get(id)
                        .is_some_and(|pending| pending.owner == client)
                    {
                        guard.pending.remove(id);
                    }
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

/// Refuse a client without spawning a thread for it.
fn reject_client(connection: interprocess::local_socket::Stream) {
    let mut connection = connection;
    let mut line = compact(&json!({
        "id": Value::Null,
        "error": {
            "code": "LIMIT_EXCEEDED",
            "message": "Too many local bridge clients.",
        },
    }));
    line.push('\n');
    let _ = connection.write_all(line.as_bytes());
    let _ = connection.flush();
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
