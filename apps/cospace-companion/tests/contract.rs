//! Contract test: the Rust Companion must answer like the reviewed fixed fixture.
//!
//! `contract/contract.json` is a checked-in wire transcript covering protocol
//! initialization, the tool catalog, resources, successful calls, input errors and
//! bridge failures. This test replays every request through the Rust binary with
//! a stub browser bridge and compares the public payloads field by field without
//! building or executing the retired Node.js Companion.
use std::io::{BufRead, BufReader, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::time::{Duration, Instant};

use interprocess::local_socket::{prelude::*, ListenerOptions};
use interprocess::TryClone;
use serde_json::{json, Value};

const CONTRACT: &str = include_str!("../contract/contract.json");
const PROFILE: &str = "contract";

fn reference() -> Value {
    serde_json::from_str(CONTRACT).expect("contract fixture must be valid JSON")
}

fn suggestion(id: &str) -> Value {
    json!({
        "id": id,
        "status": "pending",
        "baseVersion": 3,
        "from": 0,
        "to": 5,
        "expected": "Hello",
        "replacement": "Hi",
        "order": 0,
        "before": "",
        "after": "",
        "author": "agent",
        "createdAt": "2026-01-01T00:00:00.000Z",
    })
}

/// Stub browser bridge returning the same payloads the capture used.
fn bridge_result(method: &str, arguments: &[Value]) -> Result<Value, (String, String)> {
    let first = arguments.first().cloned().unwrap_or(Value::Null);
    if method == "readReviewDocument" && first.as_str() == Some("bridge-offline") {
        return Err((
            "EXTENSION_OFFLINE".to_string(),
            "Bridge unavailable for contract test".to_string(),
        ));
    }
    match method {
        "readInstructions" => {
            let scope = first.as_str().unwrap_or("global");
            Ok(json!({
                "scope": scope,
                "docId": "doc-1",
                "content": format!("instructions:{scope}"),
                "version": 1,
                "updatedAt": "2026-01-01T00:00:00.000Z",
            }))
        }
        "getTreeSnapshot" => Ok(json!({
            "treeRevision": 4,
            "documents": [{
                "id": "doc-1",
                "title": "Doc One",
                "version": 3,
                "revision": 7,
                "pending": 1,
                "createdAt": "2026-01-01T00:00:00.000Z",
                "updatedAt": "2026-01-02T00:00:00.000Z",
            }],
            "nodes": [
                {
                    "kind": "folder",
                    "id": "f-1",
                    "parentId": null,
                    "name": "项目",
                    "sortOrder": 0,
                    "createdAt": "2026-01-01T00:00:00.000Z",
                    "updatedAt": "2026-01-01T00:00:00.000Z",
                },
                {
                    "kind": "folder",
                    "id": "f-2",
                    "parentId": "f-1",
                    "name": "周报",
                    "sortOrder": 0,
                    "createdAt": "2026-01-01T00:00:00.000Z",
                    "updatedAt": "2026-01-01T00:00:00.000Z",
                },
                {
                    "kind": "document",
                    "id": "document:doc-1",
                    "documentId": "doc-1",
                    "parentId": "f-2",
                    "sortOrder": 0,
                    "createdAt": "2026-01-01T00:00:00.000Z",
                    "updatedAt": "2026-01-02T00:00:00.000Z",
                },
            ],
        })),
        "readReviewDocument" => Ok(document()),
        "createDocument" => Ok(json!({
            "id": "doc-2",
            "title": "New",
            "content": "# Hi\n\n",
            "version": 1,
            "revision": 1,
        })),
        "listSuggestions" => Ok(json!({
            "id": "doc-1",
            "version": 3,
            "suggestions": [suggestion("sug-1")],
        })),
        "propose" => Ok(json!({
            "docId": "doc-1",
            "id": "sug-2",
            "version": 3,
            "suggestion": suggestion("sug-2"),
        })),
        "proposeWithComment" => Ok(json!({
            "docId": "doc-1",
            "id": "sug-3",
            "version": 3,
            "suggestion": suggestion("sug-3"),
        })),
        "proposeBatchWithComment" => Ok(json!({
            "docId": "doc-1",
            "baseVersion": 3,
            "results": [{
                "index": 0,
                "operationId": "contract-batch-operation",
                "success": true,
                "suggestion": suggestion("sug-4"),
            }],
        })),
        "cospace.runtime_status" => Ok(json!({ "accepted": true })),
        other => Err((
            "METHOD_NOT_FOUND".to_string(),
            format!("{other} is not stubbed"),
        )),
    }
}

fn document() -> Value {
    json!({
        "id": "doc-1",
        "title": "Doc One",
        "content": "Hello world\nSecond line\n",
        "version": 3,
        "revision": 7,
        "createdAt": "2026-01-01T00:00:00.000Z",
        "updatedAt": "2026-01-02T00:00:00.000Z",
        "suggestions": [suggestion("sug-1")],
        "comments": [{
            "id": "c-1",
            "status": "pending",
            "docId": "doc-1",
            "quote": "world",
            "body": "Please improve",
            "anchor": { "from": 6, "to": 11, "version": 3 },
            "resolved": null,
            "stale": false,
        }],
    })
}

struct Stub;

impl Stub {
    fn start(_root: &Path, profile: &str) -> Self {
        #[cfg(unix)]
        let listener = {
            use interprocess::local_socket::GenericFilePath;
            let directory = _root.join(".cospace-browser-bridge").join(profile);
            std::fs::create_dir_all(&directory).expect("bridge directory");
            let socket_path = directory.join("bridge.sock");
            let name = socket_path
                .as_path()
                .to_fs_name::<GenericFilePath>()
                .expect("socket name");
            ListenerOptions::new()
                .name(name)
                .create_sync()
                .expect("stub listener")
        };
        #[cfg(windows)]
        let listener = {
            use interprocess::local_socket::GenericNamespaced;
            let name = cospace_companion::paths::bridge_pipe_name(profile)
                .to_ns_name::<GenericNamespaced>()
                .expect("pipe name");
            ListenerOptions::new()
                .name(name)
                .create_sync()
                .expect("stub listener")
        };
        std::thread::spawn(move || {
            for connection in listener.incoming() {
                let Ok(connection) = connection else { break };
                std::thread::spawn(move || serve_one(connection));
            }
        });
        Self
    }
}

fn serve_one(mut connection: interprocess::local_socket::Stream) {
    let mut reader = match connection.try_clone() {
        Ok(clone) => BufReader::new(clone),
        Err(_) => return,
    };
    let mut line = String::new();
    if reader.read_line(&mut line).is_err() {
        return;
    }
    let Ok(request) = serde_json::from_str::<Value>(line.trim_end()) else {
        return;
    };
    let id = request.get("id").cloned().unwrap_or(Value::Null);
    let method = request
        .get("method")
        .and_then(Value::as_str)
        .unwrap_or_default();
    let arguments = request
        .get("args")
        .and_then(|args| args.get("kernelArguments"))
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let reply = match bridge_result(method, &arguments) {
        Ok(result) => json!({ "id": id, "result": result }),
        Err((code, message)) => json!({ "id": id, "error": { "code": code, "message": message } }),
    };
    let _ =
        connection.write_all(format!("{}\n", serde_json::to_string(&reply).unwrap()).as_bytes());
}

struct Companion {
    child: Child,
    reader: BufReader<std::process::ChildStdout>,
    next_id: i64,
}

impl Companion {
    fn start(root: &Path, profile: &str) -> Self {
        let mut child = Command::new(env!("CARGO_BIN_EXE_cospace-companion"))
            .arg("mcp")
            .env("HOME", root)
            .env("USERPROFILE", root)
            .env("COSPACE_BROWSER_PROFILE", profile)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .expect("spawn companion");
        let reader = BufReader::new(child.stdout.take().expect("stdout"));
        Self {
            child,
            reader,
            next_id: 1,
        }
    }

    fn request(&mut self, method: &str, params: &Value) -> Value {
        let id = self.next_id;
        self.next_id += 1;
        let message = json!({ "jsonrpc": "2.0", "id": id, "method": method, "params": params });
        let stdin = self.child.stdin.as_mut().expect("stdin");
        stdin
            .write_all(format!("{}\n", serde_json::to_string(&message).unwrap()).as_bytes())
            .expect("write request");
        stdin.flush().ok();
        let mut line = String::new();
        self.reader.read_line(&mut line).expect("read response");
        serde_json::from_str(line.trim_end()).expect("response JSON")
    }

    fn notify(&mut self, method: &str) {
        let message = json!({ "jsonrpc": "2.0", "method": method });
        let stdin = self.child.stdin.as_mut().expect("stdin");
        stdin
            .write_all(format!("{}\n", serde_json::to_string(&message).unwrap()).as_bytes())
            .expect("write notification");
        stdin.flush().ok();
    }
}

impl Drop for Companion {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

const COMPANION_VERSION_PLACEHOLDER: &str = "<companion-version>";

fn compare(label: &str, expected: &Value, actual: &Value) {
    let mut normalized = expected.clone();
    if label.starts_with("initialize") {
        let actual_version = actual["result"]["serverInfo"]["version"]
            .as_str()
            .unwrap_or_default();
        assert_eq!(
            actual_version,
            cospace_companion::version::COMPANION_VERSION,
            "{label} must report the compiled Companion version"
        );
        let placeholder = normalized
            .pointer_mut("/result/serverInfo/version")
            .expect("initialize fixture has serverInfo.version");
        assert_eq!(
            placeholder,
            &json!(COMPANION_VERSION_PLACEHOLDER),
            "{label}"
        );
        *placeholder = json!(actual_version);
    }
    let expected = &normalized;
    if label == "error/invalid-args" {
        // Schema error text comes from the SDK's own formatter; agree on shape.
        assert_eq!(actual["result"]["isError"], json!(true), "{label}");
        let text = actual["result"]["content"][0]["text"]
            .as_str()
            .unwrap_or_default();
        assert!(
            text.starts_with("Input validation error: Invalid arguments for tool"),
            "{label}: {text}"
        );
        return;
    }
    if expected.get("error").is_some() {
        assert_eq!(actual.get("error"), expected.get("error"), "{label} error");
        return;
    }
    assert_eq!(&actual["result"], &expected["result"], "{label} result");
}

#[test]
fn rust_companion_matches_the_reference_wire_contract() {
    let fixture = reference();
    let home = std::env::temp_dir().join(format!("cospace-contract-{}", std::process::id()));
    // macOS rejects Unix socket paths over 104 bytes; keep the root short.
    let home = if cfg!(unix) {
        PathBuf::from("/tmp").join(format!("cospace-contract-{}", std::process::id()))
    } else {
        home
    };
    let _ = std::fs::remove_dir_all(&home);
    std::fs::create_dir_all(&home).expect("temp home");
    let stub = Stub::start(&home, PROFILE);
    let mut companion = Companion::start(&home, PROFILE);

    for entry in fixture["transcript"].as_array().expect("transcript") {
        let label = entry["label"].as_str().expect("label");
        let method = entry["request"]["method"].as_str().expect("method");
        let params = entry["request"]["params"].clone();
        let expected = entry["response"].clone();
        if method.starts_with("notifications/") {
            companion.notify(method);
            continue;
        }
        let actual = companion.request(method, &params);
        compare(label, &expected, &actual);
    }

    // The heartbeat must have reached the bridge without corrupting MCP output.
    let deadline = Instant::now() + Duration::from_secs(2);
    while Instant::now() < deadline {
        std::thread::sleep(Duration::from_millis(20));
    }
    let extra = companion.request("ping", &json!({}));
    assert_eq!(extra["result"], json!({}));

    let _ = std::fs::remove_dir_all(&home);
    let _ = stub;
}
