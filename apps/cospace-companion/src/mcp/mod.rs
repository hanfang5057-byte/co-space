//! MCP stdio protocol loop.
//!
//! Framing is one UTF-8 JSON-RPC message per line, which is what MCP stdio
//! clients expect. The server answers the same method set as the reference
//! TypeScript companion, including the CoSpace Skills extension, and forwards
//! every tool call to the browser through [`crate::bridge`].
#![deny(missing_docs)]

pub mod catalog;
pub mod skills;
pub mod tools;

use std::io::Write;
use std::sync::{mpsc, Arc, Mutex};
use std::time::Duration;

use serde_json::{json, Map, Value};

use crate::bridge::Bridge;
use crate::error::ReviewError;
use crate::framing::{read_line_bounded, LineError, MAX_MCP_LINE_BYTES};
use crate::ids::create_id;
use crate::json::{as_object, compact};
use crate::version::{negotiate_mcp_protocol, COMPANION_VERSION};

/// How often a session re-announces itself to the extension.
const HEARTBEAT_INTERVAL: Duration = Duration::from_secs(60);

/// Who this process is, for the extension's session list.
///
/// The label comes from `--agent` or, failing that, from the MCP `clientInfo`
/// the client sends in `initialize`. Both are self-declared: the extension uses
/// them as a display name only.
#[derive(Clone)]
struct RuntimeIdentity {
    agent: Arc<Mutex<Option<String>>>,
    wake: mpsc::Sender<()>,
}

impl RuntimeIdentity {
    /// Start with the label from the command line, if any.
    fn new(agent: Option<String>) -> (Self, mpsc::Receiver<()>) {
        let (wake, receiver) = mpsc::channel();
        (
            Self {
                agent: Arc::new(Mutex::new(agent)),
                wake,
            },
            receiver,
        )
    }

    /// Adopt the client's self-reported name unless `--agent` already won.
    fn adopt_client_name(&self, name: Option<&str>) {
        let Some(label) = name.and_then(normalize_agent_label) else {
            return;
        };
        let changed = match self.agent.lock() {
            Ok(mut guard) => {
                if guard.is_some() {
                    false
                } else {
                    *guard = Some(label);
                    true
                }
            }
            Err(_) => false,
        };
        if changed {
            let _ = self.wake.send(());
        }
    }

    fn current(&self) -> Option<String> {
        self.agent.lock().ok().and_then(|guard| guard.clone())
    }
}

/// Normalize a client-reported or installer-provided name into the shape
/// `--agent` accepts.
///
/// Lowercase, non-alphanumerics become dashes, repeated and leading/trailing
/// dashes are dropped, and the result must still be 2–32 characters starting
/// with a letter. Returns `None` when nothing valid remains.
pub fn normalize_agent_label(raw: &str) -> Option<String> {
    let mut label = String::new();
    for character in raw.trim().chars() {
        let lowered = character.to_ascii_lowercase();
        if lowered.is_ascii_lowercase() || lowered.is_ascii_digit() || lowered == '-' {
            label.push(lowered);
        } else if lowered == ' ' || lowered == '_' || lowered == '.' {
            label.push('-');
        }
    }
    let label = label.trim_matches('-').to_string();
    crate::label::valid(&label).then_some(label)
}

/// Run the MCP server until stdin closes.
pub fn serve(agent: Option<String>) -> i32 {
    let dev_session = match crate::dev_session::DevSession::start() {
        Ok(session) => session,
        Err(()) => {
            eprintln!("CoSpace: the development session is no longer active.");
            return 1;
        }
    };
    if let Some(session) = dev_session {
        std::thread::spawn(move || loop {
            std::thread::sleep(Duration::from_millis(500));
            if !session.active() {
                std::process::exit(0);
            }
        });
    }
    let bridge = Bridge::new();
    let (identity, wake) = RuntimeIdentity::new(agent);
    start_runtime_heartbeat(bridge.clone(), identity.clone(), wake);
    let stdin = std::io::stdin();
    let mut stdout = std::io::stdout();
    let mut reader = std::io::BufReader::new(stdin.lock());
    loop {
        let line = match read_line_bounded(&mut reader, MAX_MCP_LINE_BYTES) {
            Ok(Some(line)) => line,
            Ok(None) => break,
            Err(LineError::TooLong) => {
                // A line this process refused cannot be resynchronised, so the
                // session ends after telling the client why.
                let error = json!({
                    "jsonrpc": "2.0",
                    "id": Value::Null,
                    "error": { "code": -32600, "message": "Request line exceeds the MCP limit" },
                });
                let _ = write_message(&mut stdout, &error);
                return 2;
            }
            Err(_) => break,
        };
        if line.trim().is_empty() {
            continue;
        }
        let request: Value = match serde_json::from_str(&line) {
            Ok(value) => value,
            Err(_) => {
                let error = json!({
                    "jsonrpc": "2.0",
                    "id": Value::Null,
                    "error": { "code": -32700, "message": "Parse error" },
                });
                if write_message(&mut stdout, &error).is_err() {
                    return 1;
                }
                continue;
            }
        };
        let Some(response) = handle(&bridge, &identity, &request) else {
            continue;
        };
        if write_message(&mut stdout, &response).is_err() {
            return 1;
        }
    }
    0
}

fn write_message(writer: &mut impl Write, message: &Value) -> std::io::Result<()> {
    writer.write_all(compact(message).as_bytes())?;
    writer.write_all(b"\n")?;
    writer.flush()
}

fn handle(bridge: &Bridge, identity: &RuntimeIdentity, request: &Value) -> Option<Value> {
    let map = as_object(request)?;
    let method = map
        .get("method")
        .and_then(Value::as_str)
        .unwrap_or_default();
    let params = map.get("params");
    let id = map.get("id").cloned();
    // Notifications carry no id and expect no reply.
    let id = id?;
    if method.is_empty() {
        return Some(error_response(&id, -32600, "Invalid Request"));
    }
    match method {
        "initialize" => {
            identity.adopt_client_name(client_name(params));
            Some(result_response(&id, initialize(params)))
        }
        "ping" => Some(result_response(&id, json!({}))),
        "tools/list" => Some(result_response(
            &id,
            json!({ "tools": catalog::catalog().tools }),
        )),
        "tools/call" => Some(tool_response(bridge, identity, &id, params)),
        "skills/list" => Some(result_response(&id, skills::list_result())),
        "skills/get" => Some(match requested_uri(params) {
            Some(uri) => match skills::get_result(&uri) {
                Some(result) => result_response(&id, result),
                None => error_response(&id, -32602, &format!("{uri} is not a known skill")),
            },
            None => error_response(&id, -32602, "Invalid params"),
        }),
        "resources/list" => Some(result_response(&id, skills::resources_list())),
        "resources/read" => Some(match requested_uri(params) {
            Some(uri) => match skills::resource_read(&uri) {
                Some(result) => result_response(&id, result),
                None => error_response(&id, -32602, &format!("{uri} is not a readable resource")),
            },
            None => error_response(&id, -32602, "Invalid params"),
        }),
        "resources/directory/read" => {
            let uri = requested_uri(params).unwrap_or_default();
            Some(error_response(
                &id,
                -32602,
                &format!("{uri} is not a directory resource"),
            ))
        }
        _ if method.starts_with("notifications/") => None,
        _ => Some(error_response(&id, -32601, "Method not found")),
    }
}

fn requested_uri(params: Option<&Value>) -> Option<String> {
    params
        .and_then(as_object)
        .and_then(|map| map.get("uri"))
        .and_then(Value::as_str)
        .map(str::to_string)
}

fn initialize(params: Option<&Value>) -> Value {
    let requested = params
        .and_then(as_object)
        .and_then(|map| map.get("protocolVersion"))
        .and_then(Value::as_str);
    let protocol_version = negotiate_mcp_protocol(requested);
    json!({
        "protocolVersion": protocol_version,
        "capabilities": catalog::catalog().capabilities,
        "serverInfo": { "name": "CoSpace", "version": COMPANION_VERSION },
        "instructions": catalog::catalog().instructions,
    })
}

fn tool_response(
    bridge: &Bridge,
    identity: &RuntimeIdentity,
    id: &Value,
    params: Option<&Value>,
) -> Value {
    let Some(params) = params.and_then(as_object) else {
        return error_response(id, -32602, "Invalid params");
    };
    let Some(name) = params.get("name").and_then(Value::as_str) else {
        return error_response(id, -32602, "Invalid params");
    };
    let known = catalog::catalog()
        .tools
        .as_array()
        .map(|tools| {
            tools
                .iter()
                .any(|tool| tool.get("name").and_then(Value::as_str) == Some(name))
        })
        .unwrap_or(false);
    if !known {
        return error_response(id, -32602, &format!("Tool {name} not found"));
    }
    // One identity, two consumers: the session list and the persisted author.
    let label = identity.current();
    let default_author = label.as_deref();
    match tools::call_tool(bridge, name, params.get("arguments"), default_author) {
        Ok(result) => result_response(id, tool_envelope(&result)),
        Err(error) => result_response(id, tool_error(&error)),
    }
}

/// Success envelope: JSON text plus structured content for object results.
fn tool_envelope(result: &Value) -> Value {
    let mut envelope = Map::new();
    envelope.insert(
        "content".to_string(),
        json!([{ "type": "text", "text": compact(result) }]),
    );
    if result.is_object() {
        envelope.insert("structuredContent".to_string(), result.clone());
    }
    Value::Object(envelope)
}

fn tool_error(error: &ReviewError) -> Value {
    // Schema violations are reported as plain model-facing text by the MCP SDK;
    // every other failure carries the public error envelope.
    if error.code == "INVALID_INPUT" && error.message.starts_with("Input validation error") {
        return json!({
            "content": [{ "type": "text", "text": error.message }],
            "isError": true,
        });
    }
    let envelope = error.public_envelope();
    json!({
        "content": [{ "type": "text", "text": compact(&json!({ "error": envelope })) }],
        "structuredContent": { "error": envelope },
        "isError": true,
    })
}

fn result_response(id: &Value, result: Value) -> Value {
    let mut response = Map::new();
    response.insert("jsonrpc".to_string(), Value::String("2.0".into()));
    response.insert("id".to_string(), id.clone());
    response.insert("result".to_string(), result);
    Value::Object(response)
}

fn error_response(id: &Value, code: i64, message: &str) -> Value {
    let mut response = Map::new();
    response.insert("jsonrpc".to_string(), Value::String("2.0".into()));
    response.insert("id".to_string(), id.clone());
    response.insert(
        "error".to_string(),
        json!({ "code": code, "message": message }),
    );
    Value::Object(response)
}

/// Announce this session to the extension so the popup can list it.
///
/// The loop re-announces every [`HEARTBEAT_INTERVAL`] and immediately after the
/// identity becomes known, so the settings list does not wait a full minute for
/// a name that `initialize` just supplied.
fn start_runtime_heartbeat(bridge: Bridge, identity: RuntimeIdentity, wake: mpsc::Receiver<()>) {
    let instance_id = create_id();
    std::thread::spawn(move || loop {
        let mut announce = Map::new();
        announce.insert("instanceId".into(), json!(instance_id));
        announce.insert("companionVersion".into(), json!(COMPANION_VERSION));
        announce.insert("running".into(), json!(true));
        if let Some(agent) = identity.current() {
            announce.insert("agent".into(), json!(agent));
        }
        let _ = bridge.call("runtime.status", Value::Object(announce));
        match wake.recv_timeout(HEARTBEAT_INTERVAL) {
            Ok(()) | Err(mpsc::RecvTimeoutError::Timeout) => {}
            Err(mpsc::RecvTimeoutError::Disconnected) => break,
        }
    });
}

/// The client's self-reported name from `initialize`, when present.
fn client_name(params: Option<&Value>) -> Option<&str> {
    params
        .and_then(as_object)
        .and_then(|map| map.get("clientInfo"))
        .and_then(as_object)
        .and_then(|info| info.get("name"))
        .and_then(Value::as_str)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn initialize_echoes_a_supported_revision() {
        let params = json!({ "protocolVersion": "2025-03-26" });
        let result = initialize(Some(&params));
        assert_eq!(result["protocolVersion"], "2025-03-26");
        assert_eq!(result["serverInfo"]["name"], "CoSpace");
        assert_eq!(result["serverInfo"]["version"], COMPANION_VERSION);
    }

    #[test]
    fn initialize_falls_back_to_the_newest_revision_for_unknown_clients() {
        let params = json!({ "protocolVersion": "2099-01-01" });
        let result = initialize(Some(&params));
        assert_eq!(result["protocolVersion"], "2025-11-25");
    }

    #[test]
    fn notifications_never_produce_a_response() {
        let request = json!({ "jsonrpc": "2.0", "method": "notifications/initialized" });
        let bridge = Bridge::for_profile("test");
        let (identity, _wake) = RuntimeIdentity::new(None);
        assert!(handle(&bridge, &identity, &request).is_none());
    }

    #[test]
    fn client_names_normalize_into_the_same_shape_as_agent_flags() {
        assert_eq!(
            normalize_agent_label("Claude Code"),
            Some("claude-code".into())
        );
        assert_eq!(normalize_agent_label("Cursor"), Some("cursor".into()));
        assert_eq!(normalize_agent_label("  "), None);
        assert_eq!(normalize_agent_label("1password"), None);
        assert_eq!(normalize_agent_label("x"), None);
    }

    #[test]
    fn the_agent_flag_outranks_a_client_reported_name() {
        let (identity, _wake) = RuntimeIdentity::new(Some("codex".into()));
        identity.adopt_client_name(Some("Claude Code"));
        assert_eq!(identity.current(), Some("codex".into()));
        identity.adopt_client_name(None);
        assert_eq!(identity.current(), Some("codex".into()));
    }

    #[test]
    fn a_client_reported_name_fills_an_unlabelled_session() {
        let (identity, _wake) = RuntimeIdentity::new(None);
        identity.adopt_client_name(Some("Claude Code"));
        assert_eq!(identity.current(), Some("claude-code".into()));
    }
}
