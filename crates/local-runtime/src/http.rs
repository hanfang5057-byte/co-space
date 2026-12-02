//! Experimental loopback HTTP transport. Process lifecycle and complete
//! compatibility checks remain outstanding; this is not a production daemon.
use crate::{Client, Surface};
use axum::{
    body::{to_bytes, Body},
    extract::State,
    http::{header, HeaderMap, Method, Request, StatusCode},
    response::{
        sse::{Event, KeepAlive, Sse},
        IntoResponse, Response,
    },
    routing::any,
    Json, Router,
};
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    net::SocketAddr,
    path::PathBuf,
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};
use tokio::net::TcpListener;

#[derive(Default)]
struct Sessions {
    mcp: HashMap<String, Instant>,
    ui: HashMap<String, Instant>,
    draining: bool,
    stopping: bool,
    in_flight: usize,
}
#[derive(Clone)]
pub struct HttpState {
    inner: Arc<Inner>,
}
struct Inner {
    client: Client,
    address: SocketAddr,
    ui_token: String,
    rpc_token: String,
    runtime_id: String,
    event_runtime_id: String,
    version: String,
    web_root: Option<PathBuf>,
    sessions: Mutex<Sessions>,
    stop: tokio::sync::watch::Sender<bool>,
}
impl HttpState {
    pub fn new(
        client: Client,
        address: SocketAddr,
        ui_token: String,
        rpc_token: String,
        runtime_id: String,
        version: String,
    ) -> Result<Self, &'static str> {
        if !address.ip().is_loopback() {
            return Err("CoSpace HTTP must bind to loopback");
        }
        if ui_token.is_empty() || rpc_token.is_empty() || ui_token == rpc_token {
            return Err("Distinct local tokens are required");
        }
        let (stop, _) = tokio::sync::watch::channel(false);
        Ok(Self {
            inner: Arc::new(Inner {
                client,
                address,
                ui_token,
                rpc_token,
                runtime_id,
                event_runtime_id: uuid::Uuid::new_v4().to_string(),
                version,
                web_root: None,
                sessions: Mutex::new(Sessions::default()),
                stop,
            }),
        })
    }
    pub fn with_web_root(mut self, root: PathBuf) -> Self {
        Arc::get_mut(&mut self.inner)
            .expect("state has not been shared")
            .web_root = Some(root);
        self
    }
    pub fn router(self) -> Router {
        Router::new().fallback(any(handle)).with_state(self)
    }
}
fn value(headers: &HeaderMap, name: &str) -> Option<String> {
    headers
        .get(name)
        .and_then(|h| h.to_str().ok())
        .map(str::to_owned)
}
fn failure(status: StatusCode, code: &str, message: &str) -> Response {
    (
        status,
        [(header::CACHE_CONTROL, "no-store")],
        Json(json!({"error":{"code":code,"message":message}})),
    )
        .into_response()
}
fn ok(value: Value) -> Response {
    (
        StatusCode::OK,
        [(header::CACHE_CONTROL, "no-store")],
        Json(json!({"result":value})),
    )
        .into_response()
}
fn prune(state: &mut Sessions) {
    let now = Instant::now();
    state
        .mcp
        .retain(|_, t| now.duration_since(*t) < Duration::from_secs(60));
    state
        .ui
        .retain(|_, t| now.duration_since(*t) < Duration::from_secs(90));
}
struct InFlight(Arc<Inner>);
impl Drop for InFlight {
    fn drop(&mut self) {
        if let Ok(mut state) = self.0.sessions.lock() {
            state.in_flight = state.in_flight.saturating_sub(1);
        }
    }
}
async fn handle(State(state): State<HttpState>, request: Request<Body>) -> Response {
    let address = state.inner.address.to_string();
    if value(request.headers(), "host").as_deref() != Some(address.as_str()) {
        return failure(StatusCode::FORBIDDEN, "FORBIDDEN", "Invalid Host");
    }
    let origin = value(request.headers(), "origin");
    let expected_origin = format!("http://{address}");
    let method = request.method().clone();
    let path = request.uri().path().to_owned();
    if method == Method::GET && matches!(path.as_str(), "/" | "/app.js" | "/app.css") {
        return static_resource(&state, &path).await;
    }
    if method == Method::GET && path == "/cospace-events" {
        return event_stream(&state, &request);
    }
    if method == Method::GET && path == "/__cospace/health" {
        let Ok(mut sessions) = state.inner.sessions.lock() else {
            return failure(
                StatusCode::SERVICE_UNAVAILABLE,
                "SERVICE_UNAVAILABLE",
                "Service unavailable",
            );
        };
        prune(&mut sessions);
        return (StatusCode::OK,[(header::CACHE_CONTROL,"no-store")],Json(json!({"ready":!sessions.stopping,"implementation":"rust","draining":sessions.draining,"runtimeId":state.inner.runtime_id,"version":state.inner.version,"protocolVersion":3,"updaterEnabled":false,"activeMcpClients":sessions.mcp.len(),"activeUiSessions":sessions.ui.len()}))).into_response();
    }
    let guard = {
        let Ok(mut sessions) = state.inner.sessions.lock() else {
            return failure(
                StatusCode::SERVICE_UNAVAILABLE,
                "SERVICE_UNAVAILABLE",
                "Service unavailable",
            );
        };
        if sessions.stopping {
            return failure(
                StatusCode::SERVICE_UNAVAILABLE,
                "UPDATE_IN_PROGRESS",
                "Service update in progress",
            );
        }
        sessions.in_flight += 1;
        InFlight(state.inner.clone())
    };
    if method != Method::POST {
        return failure(
            StatusCode::METHOD_NOT_ALLOWED,
            "METHOD_NOT_ALLOWED",
            "Only POST is supported",
        );
    }
    let rpc = path.starts_with("/__cospace/mcp/") || path.starts_with("/__cospace/control/");
    let token = if rpc {
        value(request.headers(), "x-cospace-rpc-token")
    } else {
        value(request.headers(), "x-cospace-token")
    };
    let expected = if rpc {
        &state.inner.rpc_token
    } else {
        &state.inner.ui_token
    };
    if token.as_deref() != Some(expected.as_str()) {
        return failure(
            StatusCode::FORBIDDEN,
            "FORBIDDEN",
            "Invalid local authorization",
        );
    }
    if matches!(path.as_str(), "/cospace-api" | "/__cospace/mcp/rpc")
        && origin.as_deref().is_some_and(|v| v != expected_origin)
    {
        return failure(
            StatusCode::FORBIDDEN,
            "FORBIDDEN",
            "Cross-origin request denied",
        );
    }
    if path == "/__cospace/control/stop" {
        let Ok(mut sessions) = state.inner.sessions.lock() else {
            return failure(
                StatusCode::SERVICE_UNAVAILABLE,
                "SERVICE_UNAVAILABLE",
                "Service unavailable",
            );
        };
        prune(&mut sessions);
        if !sessions.mcp.is_empty() || !sessions.ui.is_empty() || sessions.in_flight > 1 {
            return failure(
                StatusCode::CONFLICT,
                "ACTIVE_MCP_CLIENTS",
                "Cannot stop while CoSpace is active.",
            );
        }
        sessions.stopping = true;
        let _ = state.inner.stop.send(true);
        return ok(json!({"stopping":true}));
    }
    if !value(request.headers(), "content-type")
        .is_some_and(|v| v.to_ascii_lowercase().starts_with("application/json"))
    {
        return failure(
            StatusCode::UNSUPPORTED_MEDIA_TYPE,
            "UNSUPPORTED_MEDIA_TYPE",
            "JSON required",
        );
    }
    let bytes = match to_bytes(request.into_body(), 1024 * 1024).await {
        Ok(bytes) => bytes,
        Err(_) => {
            return failure(
                StatusCode::BAD_REQUEST,
                "LIMIT_EXCEEDED",
                "Request too large",
            )
        }
    };
    let input_text = match std::str::from_utf8(&bytes) {
        Ok(input) => input,
        Err(_) => return failure(StatusCode::BAD_REQUEST, "INVALID_INPUT", "Invalid JSON"),
    };
    let normalized = cospace_review_core::json::normalize_unpaired_surrogates(input_text);
    let input: Value = match serde_json::from_str(&normalized) {
        Ok(input) => input,
        Err(_) => return failure(StatusCode::BAD_REQUEST, "INVALID_INPUT", "Invalid JSON"),
    };
    match path.as_str() {
        "/__cospace/mcp/session" | "/__cospace/ui/session" => {
            let Ok(mut sessions) = state.inner.sessions.lock() else {
                return failure(
                    StatusCode::SERVICE_UNAVAILABLE,
                    "SERVICE_UNAVAILABLE",
                    "Service unavailable",
                );
            };
            prune(&mut sessions);
            let id = input["id"].as_str().unwrap_or("");
            let action = input["action"].as_str().unwrap_or("");
            let ui = path.contains("/ui/");
            let valid = if ui {
                id.len() == 36 && id.bytes().all(|c| c.is_ascii_hexdigit() || c == b'-')
            } else {
                action != "open"
                    || (input["id"].is_string()
                        && id.encode_utf16().count() >= 16
                        && id.encode_utf16().count() <= 128)
            };
            if !valid {
                return failure(
                    StatusCode::BAD_REQUEST,
                    "INVALID_SESSION",
                    "Invalid session id",
                );
            }
            if sessions.draining
                && (action == "open"
                    || (ui && action == "heartbeat" && !sessions.ui.contains_key(id)))
            {
                return failure(
                    StatusCode::SERVICE_UNAVAILABLE,
                    "SERVICE_DRAINING",
                    "CoSpace is preparing an update.",
                );
            }
            let map = if ui {
                &mut sessions.ui
            } else {
                &mut sessions.mcp
            };
            match action {
                "open" => {
                    map.insert(id.into(), Instant::now());
                }
                "heartbeat" if ui || map.contains_key(id) => {
                    map.insert(id.into(), Instant::now());
                }
                "close" => {
                    map.remove(id);
                }
                _ => {
                    return failure(
                        StatusCode::BAD_REQUEST,
                        "INVALID_SESSION",
                        "Invalid session action",
                    )
                }
            }
            ok(if ui {
                json!({"activeUiSessions":map.len()})
            } else {
                json!({"activeMcpClients":map.len()})
            })
        }
        "/__cospace/control/drain" => {
            let Ok(mut sessions) = state.inner.sessions.lock() else {
                return failure(
                    StatusCode::SERVICE_UNAVAILABLE,
                    "SERVICE_UNAVAILABLE",
                    "Service unavailable",
                );
            };
            prune(&mut sessions);
            match input["action"].as_str() {
                Some("start") => sessions.draining = true,
                Some("cancel") => sessions.draining = false,
                Some("status") => {}
                Some("finish") => {
                    if !sessions.draining {
                        return failure(
                            StatusCode::CONFLICT,
                            "DRAIN_NOT_STARTED",
                            "The service is not draining.",
                        );
                    }
                    if !sessions.mcp.is_empty() || !sessions.ui.is_empty() || sessions.in_flight > 1
                    {
                        return failure(
                            StatusCode::CONFLICT,
                            "SERVICE_BUSY",
                            "Agent connections, review pages or requests are still active.",
                        );
                    }
                    sessions.stopping = true;
                    let _ = state.inner.stop.send(true);
                    return ok(json!({"stopping":true}));
                }
                _ => {
                    return failure(
                        StatusCode::BAD_REQUEST,
                        "INVALID_DRAIN_ACTION",
                        "Invalid drain action",
                    )
                }
            }
            ok(
                json!({"draining":sessions.draining,"activeMcpClients":sessions.mcp.len(),"activeUiSessions":sessions.ui.len(),"inFlight":sessions.in_flight.saturating_sub(1)}),
            )
        }
        "/__cospace/mcp/rpc" | "/cospace-api" => {
            let surface = if rpc { Surface::Mcp } else { Surface::Ui };
            let method = input["method"].as_str().unwrap_or("").to_owned();
            let args = input.get("args").cloned().unwrap_or(json!({}));
            let client = state.inner.client.clone();
            let result = tokio::task::spawn_blocking(move || {
                // Retain in-flight accounting even if the HTTP client disconnects.
                let _guard = guard;
                client.call(
                    surface,
                    &method,
                    args,
                    &chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true),
                    &uuid::Uuid::new_v4().to_string(),
                )
            })
            .await;
            match result {
                Ok(Ok(value)) => ok(value),
                Ok(Err(error)) => {
                    let mut body = json!({"code":error.code,"message":error.message});
                    if let Some(details) = error.details {
                        body["details"] = details;
                    }
                    (
                        StatusCode::BAD_REQUEST,
                        [(header::CACHE_CONTROL, "no-store")],
                        Json(json!({"error":body})),
                    )
                        .into_response()
                }
                Err(_) => failure(
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "INTERNAL",
                    "Service request failed",
                ),
            }
        }
        _ => failure(StatusCode::NOT_FOUND, "NOT_FOUND", "Not found"),
    }
}
pub async fn serve(
    listener: TcpListener,
    state: HttpState,
    shutdown: impl std::future::Future<Output = ()> + Send + 'static,
) -> std::io::Result<()> {
    if listener.local_addr()? != state.inner.address {
        return Err(std::io::Error::other(
            "HTTP listener and advertised address differ",
        ));
    }
    let mut stop = state.inner.stop.subscribe();
    let inner = state.inner.clone();
    axum::serve(listener, state.router())
        .with_graceful_shutdown(async move { tokio::select! { _=shutdown=>{}, _=async {while !*stop.borrow_and_update() {if stop.changed().await.is_err(){break;}}}=>{} } if let Ok(mut sessions)=inner.sessions.lock(){sessions.stopping=true;} })
        .await
}

fn event_stream(state: &HttpState, request: &Request<Body>) -> Response {
    if value(request.headers(), "x-cospace-token").as_deref() != Some(state.inner.ui_token.as_str())
    {
        return failure(
            StatusCode::FORBIDDEN,
            "FORBIDDEN",
            "Invalid local authorization",
        );
    }
    let query: HashMap<String, String> =
        form_urlencoded::parse(request.uri().query().unwrap_or("").as_bytes())
            .into_owned()
            .collect();
    let session = query.get("sessionId").cloned().unwrap_or_default();
    {
        let Ok(mut sessions) = state.inner.sessions.lock() else {
            return failure(
                StatusCode::SERVICE_UNAVAILABLE,
                "SERVICE_UNAVAILABLE",
                "Service unavailable",
            );
        };
        prune(&mut sessions);
        if sessions.draining || sessions.stopping {
            return failure(
                StatusCode::SERVICE_UNAVAILABLE,
                "SERVICE_DRAINING",
                "CoSpace is preparing an update.",
            );
        }
        if !sessions.ui.contains_key(&session) {
            return failure(StatusCode::FORBIDDEN, "FORBIDDEN", "Invalid session");
        }
    }
    let mut cursor = query
        .get("after")
        .and_then(|s| s.parse::<u64>().ok())
        .filter(|n| *n <= 9_007_199_254_740_991)
        .unwrap_or(0);
    if query
        .get("runtimeId")
        .is_some_and(|value| !value.is_empty() && value != &state.inner.event_runtime_id)
    {
        cursor = 0;
    }
    let inner = state.inner.clone();
    let mut changes = inner.client.subscribe_changes();
    let mut stop = inner.stop.subscribe();
    let stream = async_stream::stream! {
        let mut first=true;
        loop {
            {let Ok(mut sessions)=inner.sessions.lock() else {break;};prune(&mut sessions);if sessions.draining || sessions.stopping || !sessions.ui.contains_key(&session) {break;}}
            let client=inner.client.clone();let after=cursor;
            let result=tokio::task::spawn_blocking(move||client.call(Surface::Ui,"getChangesAfter",json!({"cursor":after}),"","")).await;
            let snapshot=match result {Ok(Ok(value))=>value,_=>break};
            let current=snapshot["cursor"].as_u64().unwrap_or(cursor);
            let reset=snapshot["reset"].as_bool().unwrap_or(true);
            if first {
                let ready=if reset {current}else{cursor};
                yield Ok::<Event,std::convert::Infallible>(Event::default().event("ready").json_data(json!({"runtimeId":inner.event_runtime_id,"cursor":ready})).expect("serializable"));
                first=false;
            }
            if reset {
                cursor=current;
                yield Ok(Event::default().event("reset").json_data(json!({"runtimeId":inner.event_runtime_id,"cursor":current})).expect("serializable"));
            } else if let Some(events)=snapshot["events"].as_array() {
                for event in events {
                    let id=event["cursor"].as_u64().unwrap_or(cursor);if id<=cursor {continue;}
                    let mut data=json!({"documentId":event["documentId"],"revision":event["revision"],"kinds":event["kinds"],"runtimeId":inner.event_runtime_id});
                    if event["deleted"]==true {data["deleted"]=json!(true);}
                    cursor=id;
                    yield Ok(Event::default().event("document.changed").id(id.to_string()).json_data(data).expect("serializable"));
                }
            }
            loop {
                tokio::select! {
                    result = changes.changed() => { if result.is_err() { return; } break; },
                    _ = stop.changed() => return,
                    _ = tokio::time::sleep(Duration::from_secs(1)) => {
                        let Ok(mut sessions) = inner.sessions.lock() else { return; };
                        prune(&mut sessions);
                        if sessions.draining || sessions.stopping || !sessions.ui.contains_key(&session) { return; }
                    },
                }
            }
        }
    };
    (
        [
            (header::CACHE_CONTROL, "no-cache, no-transform"),
            (header::HeaderName::from_static("x-accel-buffering"), "no"),
        ],
        Sse::new(stream).keep_alive(
            KeepAlive::new()
                .interval(Duration::from_secs(25))
                .text("keep-alive"),
        ),
    )
        .into_response()
}

fn js_literal(value: &str) -> String {
    serde_json::to_string(value)
        .expect("string is serializable")
        .replace('<', "\\u003c")
        .replace('>', "\\u003e")
        .replace('&', "\\u0026")
        .replace('\u{2028}', "\\u2028")
        .replace('\u{2029}', "\\u2029")
}
async fn static_resource(state: &HttpState, path: &str) -> Response {
    if path == "/" {
        let Ok(sessions) = state.inner.sessions.lock() else {
            return failure(
                StatusCode::SERVICE_UNAVAILABLE,
                "SERVICE_UNAVAILABLE",
                "Service unavailable",
            );
        };
        if sessions.draining || sessions.stopping {
            return failure(
                StatusCode::SERVICE_UNAVAILABLE,
                "SERVICE_DRAINING",
                "CoSpace is preparing an update.",
            );
        }
    }
    let Some(root) = state.inner.web_root.clone() else {
        return failure(StatusCode::NOT_FOUND, "NOT_FOUND", "Web assets unavailable");
    };
    let file = match path {
        "/" => "index.html",
        "/app.js" => "app.js",
        "/app.css" => "app.css",
        _ => return failure(StatusCode::NOT_FOUND, "NOT_FOUND", "Not found"),
    };
    let data = match tokio::task::spawn_blocking(move || std::fs::read(root.join(file))).await {
        Ok(Ok(data)) => data,
        _ => return failure(StatusCode::NOT_FOUND, "NOT_FOUND", "Web asset not found"),
    };
    if path != "/" {
        let content_type = if path.ends_with(".js") {
            "text/javascript; charset=utf-8"
        } else {
            "text/css; charset=utf-8"
        };
        return (
            StatusCode::OK,
            [
                (header::CONTENT_TYPE, content_type),
                (header::CACHE_CONTROL, "no-store"),
            ],
            data,
        )
            .into_response();
    }
    let Ok(html) = String::from_utf8(data) else {
        return failure(
            StatusCode::INTERNAL_SERVER_ERROR,
            "INVALID_ASSET",
            "Invalid web asset",
        );
    };
    let session = format!(
        "{}{}",
        uuid::Uuid::new_v4().simple(),
        &uuid::Uuid::new_v4().simple().to_string()[..4]
    );
    {
        let Ok(mut sessions) = state.inner.sessions.lock() else {
            return failure(
                StatusCode::SERVICE_UNAVAILABLE,
                "SERVICE_UNAVAILABLE",
                "Service unavailable",
            );
        };
        if sessions.draining || sessions.stopping {
            return failure(
                StatusCode::SERVICE_UNAVAILABLE,
                "SERVICE_DRAINING",
                "CoSpace is preparing an update.",
            );
        }
        sessions.ui.insert(session.clone(), Instant::now());
    }
    let bootstrap = include_str!("session-bootstrap.js")
        .replace("__TOKEN__", &js_literal(&state.inner.ui_token))
        .replace("__SESSION__", &js_literal(&session))
        .replace(
            "__BASE__",
            &js_literal(&format!("http://{}", state.inner.address)),
        );
    let html = html.replacen(
        "<!--COSPACE_TOKEN-->",
        &format!("<script>{bootstrap}</script>"),
        1,
    );
    (
        StatusCode::OK,
        [
            (header::CONTENT_TYPE, "text/html; charset=utf-8"),
            (header::CACHE_CONTROL, "no-store"),
        ],
        html,
    )
        .into_response()
}
