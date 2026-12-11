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

use std::io::{BufRead, Write};

use serde_json::{json, Map, Value};

use crate::bridge::Bridge;
use crate::error::ReviewError;
use crate::ids::create_id;
use crate::json::{as_object, compact};
use crate::version::{negotiate_mcp_protocol, COMPANION_VERSION};

/// Run the MCP server until stdin closes.
pub fn serve() -> i32 {
    let Some(lock_directory) = crate::paths::update_lock_directory() else {
        return 1;
    };
    let Ok(_process_lease) =
        crate::update::acquire_process(&lock_directory, crate::update::ProcessKind::Mcp)
    else {
        eprintln!("CoSpace: the Companion is updating or unavailable.");
        return 1;
    };
    let bridge = Bridge::new();
    start_runtime_heartbeat(bridge.clone());
    let stdin = std::io::stdin();
    let mut stdout = std::io::stdout();
    for line in stdin.lock().lines() {
        let Ok(line) = line else { break };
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
        let Some(response) = handle(&bridge, &request) else {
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

fn handle(bridge: &Bridge, request: &Value) -> Option<Value> {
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
        "initialize" => Some(result_response(&id, initialize(params))),
        "ping" => Some(result_response(&id, json!({}))),
        "tools/list" => Some(result_response(
            &id,
            json!({ "tools": catalog::catalog().tools }),
        )),
        "tools/call" => Some(tool_response(bridge, &id, params)),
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

fn tool_response(bridge: &Bridge, id: &Value, params: Option<&Value>) -> Value {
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
    match tools::call_tool(bridge, name, params.get("arguments")) {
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

/// Announce this MCP server to the extension so the popup can show its version.
fn start_runtime_heartbeat(bridge: Bridge) {
    let instance_id = create_id();
    let announce = move |bridge: &Bridge, instance: &str| {
        let args = json!({
            "instanceId": instance,
            "companionVersion": COMPANION_VERSION,
            "running": true,
        });
        let _ = bridge.call("cospace.runtime_status", args);
    };
    let initial = instance_id.clone();
    std::thread::spawn(move || {
        announce(&bridge, &initial);
        loop {
            std::thread::sleep(std::time::Duration::from_secs(60));
            announce(&bridge, &initial);
        }
    });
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
        assert!(handle(&bridge, &request).is_none());
    }
}
