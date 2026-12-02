//! Experimental Desktop service actor. Network admission and session handling
//! must be supplied by the transport; this module is not yet a daemon.
use cospace_review_core::service::SpaceService;
use serde_json::{json, Value};
use std::{
    path::PathBuf,
    sync::mpsc::{self, SyncSender, TrySendError},
    thread::{self, JoinHandle},
    time::Duration,
};

#[derive(Clone, Copy, Debug)]
pub enum Surface {
    Ui,
    Mcp,
}
#[derive(Debug)]
pub struct Failure {
    pub code: String,
    pub message: String,
    pub details: Option<Value>,
}
impl Failure {
    fn new(code: &str, message: &str) -> Self {
        Self {
            code: code.into(),
            message: message.into(),
            details: None,
        }
    }
}
struct Call {
    surface: Surface,
    method: String,
    args: Value,
    now: String,
    uuid: String,
    reply: SyncSender<std::result::Result<Value, Failure>>,
}
enum Message {
    Call(Call),
    Stop,
}
#[derive(Clone)]
pub struct Client {
    sender: SyncSender<Message>,
    changes: tokio::sync::watch::Sender<u64>,
}
pub struct Runtime {
    client: Client,
    thread: Option<JoinHandle<()>>,
}

impl Runtime {
    pub fn start(home: PathBuf) -> std::result::Result<Self, Failure> {
        let (sender, receiver) = mpsc::sync_channel::<Message>(128);
        let (changes, _) = tokio::sync::watch::channel(0);
        let actor_changes = changes.clone();
        let (ready, started) = mpsc::sync_channel(1);
        let thread = thread::Builder::new()
            .name("cospace-core".into())
            .spawn(move || {
                let service = match SpaceService::open(&home) {
                    Ok(service) => service,
                    Err(error) => {
                        let _ = ready.send(Err(Failure {
                            code: error.code().unwrap_or("STORAGE_ERROR").into(),
                            message: error.to_string(),
                            details: error.details().cloned(),
                        }));
                        return;
                    }
                };
                if let Err(error) = service.invoke("markInterruptedUnknown", &Value::Null, "", "") {
                    let _ = ready.send(Err(Failure {
                        code: error.code().unwrap_or("STORAGE_ERROR").into(),
                        message: error.to_string(),
                        details: error.details().cloned(),
                    }));
                    return;
                }
                if ready.send(Ok(())).is_err() {
                    return;
                }
                while let Ok(message) = receiver.recv() {
                    match message {
                        Message::Stop => break,
                        Message::Call(call) => {
                            let before = service.event_cursor();
                            let result = route(
                                &service,
                                call.surface,
                                &call.method,
                                &call.args,
                                &call.now,
                                &call.uuid,
                            );
                            let after = service.event_cursor();
                            if after != before {
                                actor_changes.send_replace(after);
                            }
                            let _ = call.reply.send(result);
                        }
                    }
                }
            })
            .map_err(|_| {
                Failure::new(
                    "SERVICE_START_FAILED",
                    "Could not start the CoSpace service",
                )
            })?;
        match started.recv_timeout(Duration::from_secs(15)) {
            Ok(Ok(())) => Ok(Self {
                client: Client { sender, changes },
                thread: Some(thread),
            }),
            Ok(Err(error)) => {
                let _ = thread.join();
                Err(error)
            }
            Err(_) => Err(Failure::new(
                "SERVICE_START_FAILED",
                "CoSpace service did not become ready",
            )),
        }
    }
    pub fn client(&self) -> Client {
        self.client.clone()
    }
    pub fn shutdown(mut self) {
        let _ = self.client.sender.send(Message::Stop);
        if let Some(thread) = self.thread.take() {
            let _ = thread.join();
        }
    }
}
impl Client {
    pub fn subscribe_changes(&self) -> tokio::sync::watch::Receiver<u64> {
        self.changes.subscribe()
    }
    pub fn call(
        &self,
        surface: Surface,
        method: &str,
        args: Value,
        now: &str,
        uuid: &str,
    ) -> std::result::Result<Value, Failure> {
        let (reply, receive) = mpsc::sync_channel(1);
        let message = Message::Call(Call {
            surface,
            method: method.into(),
            args,
            now: now.into(),
            uuid: uuid.into(),
            reply,
        });
        match self.sender.try_send(message) {
            Ok(()) => {}
            Err(TrySendError::Full(_)) => {
                return Err(Failure::new(
                    "SERVICE_BUSY",
                    "CoSpace request queue is full",
                ))
            }
            Err(TrySendError::Disconnected(_)) => {
                return Err(Failure::new(
                    "SERVICE_UNAVAILABLE",
                    "CoSpace service is unavailable",
                ))
            }
        }
        // The HTTP request remains in-flight until the actor actually finishes.
        // A caller-side timeout must not permit an update to drain while an
        // already admitted write is still queued or executing.
        receive
            .recv()
            .map_err(|_| Failure::new("SERVICE_UNAVAILABLE", "CoSpace service is unavailable"))?
    }
}
fn route(
    service: &SpaceService,
    surface: Surface,
    method: &str,
    args: &Value,
    now: &str,
    uuid: &str,
) -> std::result::Result<Value, Failure> {
    let (operation, input) = match surface {
        Surface::Mcp => match method {
            "createDocument" | "propose" | "proposeWithComment" | "proposeBatch" => {
                (method, args.clone())
            }
            "readDocument" | "listComments" => (method, json!({"docId":args["id"]})),
            "listSuggestions" => (
                method,
                json!({"docId":args["id"],"status":args.get("status").and_then(Value::as_str).unwrap_or("all")}),
            ),
            "readInstructions" => ("readCollaboration", args.clone()),
            _ => return Err(Failure::new("METHOD_NOT_FOUND", "未知 MCP 操作")),
        },
        Surface::Ui => match method {
            "createDocument" => {
                let title = args["title"].as_str().unwrap_or("");
                if cospace_review_core::text::js_trim(title).is_empty() {
                    return Err(Failure::new("INVALID_INPUT", "Title required"));
                }
                let operation_id = args["operationId"]
                    .as_str()
                    .filter(|s| !s.is_empty())
                    .unwrap_or(uuid);
                let id: String = String::from_utf16_lossy(
                    &format!("doc-{operation_id}")
                        .encode_utf16()
                        .take(200)
                        .collect::<Vec<_>>(),
                );
                let content = cospace_review_core::service::document_with_title(title)
                    .map_err(|e| Failure::new(e.code().unwrap_or("INTERNAL"), &e.to_string()))?;
                return service
                    .invoke(
                        "createDocument",
                        &json!({"id":id,"content":content,"operationId":operation_id}),
                        now,
                        uuid,
                    )
                    .map_err(|error| Failure {
                        code: error.code().unwrap_or("INTERNAL").into(),
                        message: error.to_string(),
                        details: error.details().cloned(),
                    });
            }
            "getUser" => return Ok(Value::Null),
            "sendComments" => {
                return Err(Failure::new(
                    "SESSION_UNAVAILABLE",
                    "当前对话发送能力不可用",
                ))
            }
            "listSpaces"
            | "listDocuments"
            | "getDocumentSummaries"
            | "readDocument"
            | "readCollaboration"
            | "saveInstructions"
            | "deleteDocument"
            | "decide"
            | "listComments"
            | "createComment"
            | "deleteComment"
            | "getChangesAfter"
            | "getDocumentRevision" => (method, args.clone()),
            "updateDocument" => ("updateContent", args.clone()),
            _ => return Err(Failure::new("METHOD_NOT_FOUND", "未知操作")),
        },
    };
    service
        .invoke(operation, &input, now, uuid)
        .map_err(|error| Failure {
            code: error.code().unwrap_or("INTERNAL").into(),
            message: error.to_string(),
            details: error.details().cloned(),
        })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{
        fs,
        sync::atomic::{AtomicU64, Ordering},
    };
    static NEXT: AtomicU64 = AtomicU64::new(0);
    fn home() -> PathBuf {
        std::env::temp_dir().join(format!(
            "cospace-rust-runtime-{}-{}",
            std::process::id(),
            NEXT.fetch_add(1, Ordering::Relaxed)
        ))
    }
    const NOW: &str = "2025-01-02T03:04:05.000Z";
    #[test]
    fn change_notifications_follow_commits_and_ignore_reads_and_replays() {
        let home = home();
        let runtime = Runtime::start(home.clone()).unwrap();
        let client = runtime.client();
        let mut changes = client.subscribe_changes();
        client.call(Surface::Ui, "listDocuments", json!({}), NOW, "uuid").unwrap();
        assert!(!changes.has_changed().unwrap());
        let args = json!({"title":"title","operationId":"create"});
        client.call(Surface::Ui, "createDocument", args.clone(), NOW, "uuid").unwrap();
        assert!(changes.has_changed().unwrap());
        assert_eq!(*changes.borrow_and_update(), 1);
        client.call(Surface::Ui, "createDocument", args, NOW, "uuid").unwrap();
        assert!(!changes.has_changed().unwrap());
        runtime.shutdown();
        let _ = fs::remove_dir_all(home);
    }
    #[test]
    fn ui_and_multiple_agent_clients_share_a_core_and_decisions_are_ui_only() {
        let home = home();
        let runtime = Runtime::start(home.clone()).unwrap();
        let ui = runtime.client();
        let mcp = runtime.client();
        let created = ui
            .call(
                Surface::Ui,
                "createDocument",
                json!({"title":"测试","operationId":"create"}),
                NOW,
                "uuid",
            )
            .unwrap();
        let id = created["id"].as_str().unwrap();
        let proposed=mcp.call(Surface::Mcp,"propose",json!({"docId":id,"baseVersion":0,"from":2,"to":4,"expected":"测试","replacement":"文档","operationId":"proposal"}),NOW,"uuid").unwrap();
        let denied=mcp.call(Surface::Mcp,"decide",json!({"docId":id,"suggestionId":proposed["id"],"decision":"accept","operationId":"denied"}),NOW,"uuid").unwrap_err();
        assert_eq!(denied.code, "METHOD_NOT_FOUND");
        let copy = runtime.client();
        let id_owned = id.to_string();
        let thread = std::thread::spawn(move || {
            copy.call(
                Surface::Mcp,
                "readDocument",
                json!({"id":id_owned}),
                NOW,
                "uuid",
            )
            .unwrap()
        });
        assert_eq!(thread.join().unwrap()["content"], "# 测试\n\n\n");
        ui.call(Surface::Ui,"decide",json!({"docId":id,"suggestionId":proposed["id"],"decision":"accept","operationId":"accept"}),NOW,"uuid").unwrap();
        assert_eq!(
            mcp.call(Surface::Mcp, "readDocument", json!({"id":id}), NOW, "uuid")
                .unwrap()["content"],
            "# 文档\n\n\n"
        );
        runtime.shutdown();
        assert_eq!(
            mcp.call(Surface::Mcp, "readDocument", json!({"id":id}), NOW, "uuid")
                .unwrap_err()
                .code,
            "SERVICE_UNAVAILABLE"
        );
        let _ = fs::remove_dir_all(home);
    }
}

pub mod http;
