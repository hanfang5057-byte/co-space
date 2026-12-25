//! Browser-owned loopback service for the shared single-document review UI.

use std::collections::HashMap;
use std::io::{self, BufReader, Read, Write};
use std::net::{Ipv4Addr, TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine as _};
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};

use crate::bridge::Bridge;
use crate::framing::read_line_bounded;

pub(crate) const ISSUE_METHOD: &str = "issueReviewPreview";
const IO_TIMEOUT: Duration = Duration::from_secs(3);
const REQUEST_LIMIT: usize = 8192;
const BODY_LIMIT: usize = 800 * 1024;
const MAX_TRACKED_DOCUMENTS: usize = 256;
const MAX_DOCUMENT_ID_BYTES: usize = 800;
const MAX_ENCODED_DOCUMENT_ID: usize = (MAX_DOCUMENT_ID_BYTES * 4).div_ceil(3);
const MAX_CLIENTS: usize = 32;
const ASSET_CHUNK: usize = 192 * 1024;
const MAX_ASSET_SIZE: usize = 8 * 1024 * 1024;
const PORT_RECORD_SCHEMA: u32 = 2;
const LEGACY_PORT_RECORD_SCHEMA: u32 = 1;
const PORT_RECORD_LIMIT: u64 = 256;
const LOCATOR_BYTES: usize = 24;
/// Keep this encoded length in sync with `preview-route.ts`.
const LOCATOR_ENCODED_LEN: usize = 32;

#[derive(Default)]
struct Changes {
    clock: u64,
    documents: HashMap<String, u64>,
}

#[derive(Debug, Deserialize, PartialEq, Serialize)]
struct PortRecord {
    schema: u32,
    port: u16,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    locator: Option<String>,
}

/// A stable address belongs to one host kind inside one browser profile.
///
/// The bridge directory already separates browser profiles and the development
/// home. The host-kind suffix keeps a debug Host from borrowing the release
/// Host's port even when both are pointed at the same profile directory.
fn port_record_path(bridge_directory: &Path, debug_host: bool) -> PathBuf {
    bridge_directory.join(if debug_host {
        "preview-port-debug.json"
    } else {
        "preview-port-release.json"
    })
}

fn valid_locator(value: &str) -> bool {
    value.len() == LOCATOR_ENCODED_LEN
        && value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-' || byte == b'_')
}

fn new_locator() -> Option<String> {
    let mut bytes = [0; LOCATOR_BYTES];
    getrandom::getrandom(&mut bytes).ok()?;
    Some(URL_SAFE_NO_PAD.encode(bytes))
}

fn read_port_record(path: &Path) -> Option<PortRecord> {
    let metadata = std::fs::symlink_metadata(path).ok()?;
    if !metadata.file_type().is_file() || metadata.len() > PORT_RECORD_LIMIT {
        return None;
    }
    let bytes = std::fs::read(path).ok()?;
    let mut record: PortRecord = serde_json::from_slice(&bytes).ok()?;
    if record.port == 0 {
        return None;
    }
    match record.schema {
        LEGACY_PORT_RECORD_SCHEMA => {
            record.locator = None;
            Some(record)
        }
        PORT_RECORD_SCHEMA if record.locator.as_deref().is_some_and(valid_locator) => Some(record),
        _ => None,
    }
}

fn write_port_record(path: &Path, port: u16, locator: &str) -> io::Result<()> {
    let bytes = serde_json::to_vec(&PortRecord {
        schema: PORT_RECORD_SCHEMA,
        port,
        locator: Some(locator.to_owned()),
    })
    .map_err(io::Error::other)?;
    let Some(directory) = path.parent() else {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "preview port record has no parent directory",
        ));
    };
    crate::paths::create_private_directory(directory)?;
    let temporary = directory.join(format!(".preview-port-{}.tmp", crate::ids::create_id()));
    let mut options = std::fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let mut file = options.open(&temporary)?;
    let result = (|| {
        file.write_all(&bytes)?;
        file.sync_all()?;
        drop(file);
        std::fs::rename(&temporary, path)?;
        #[cfg(unix)]
        std::fs::File::open(directory)?.sync_all()?;
        Ok::<(), io::Error>(())
    })();
    if result.is_err() {
        let _ = std::fs::remove_file(&temporary);
    }
    result
}

fn bind_listener(port_record: &Path) -> io::Result<(TcpListener, String)> {
    let saved = read_port_record(port_record);
    let locator = match saved.as_ref().and_then(|record| record.locator.as_deref()) {
        Some(locator) => locator.to_owned(),
        None => {
            new_locator().ok_or_else(|| io::Error::other("preview locator entropy unavailable"))?
        }
    };
    let listener = match saved
        .as_ref()
        .and_then(|record| TcpListener::bind((Ipv4Addr::LOCALHOST, record.port)).ok())
    {
        Some(listener) => listener,
        None => TcpListener::bind((Ipv4Addr::LOCALHOST, 0))?,
    };
    let port = listener.local_addr()?.port();
    let _ = write_port_record(port_record, port, &locator);
    Ok((listener, locator))
}

pub(crate) struct Preview {
    port: u16,
    locator: String,
    changes: Mutex<Changes>,
    stopped: AtomicBool,
    chinese: AtomicBool,
    relay_credential: String,
}

impl Preview {
    pub(crate) fn start(
        bridge: Bridge,
        bridge_directory: &Path,
        debug_host: bool,
    ) -> io::Result<Arc<Self>> {
        let (listener, locator) = bind_listener(&port_record_path(bridge_directory, debug_host))?;
        listener.set_nonblocking(true)?;
        let service = Arc::new(Self {
            port: listener.local_addr()?.port(),
            locator,
            changes: Mutex::default(),
            stopped: AtomicBool::new(false),
            chinese: AtomicBool::new(false),
            relay_credential: secret()
                .ok_or_else(|| io::Error::other("preview entropy unavailable"))?,
        });
        let owned = Arc::clone(&service);
        std::thread::Builder::new()
            .name("cospace-preview".into())
            .spawn(move || owned.listen(listener, bridge))?;
        Ok(service)
    }

    pub(crate) fn admits_relay(&self, credential: Option<&str>) -> bool {
        credential == Some(self.relay_credential.as_str())
    }

    pub(crate) fn set_chinese(&self, chinese: bool) {
        self.chinese.store(chinese, Ordering::Release);
    }

    pub(crate) fn stop(&self) {
        self.stopped.store(true, Ordering::Release);
    }

    pub(crate) fn issue(&self, document: &str) -> Option<String> {
        if !valid_document_id(document) {
            return None;
        }
        let encoded = URL_SAFE_NO_PAD.encode(document.as_bytes());
        Some(format!(
            "http://127.0.0.1:{}/review/{}/{encoded}/",
            self.port, self.locator
        ))
    }

    pub(crate) fn changed(&self, document: &str) {
        if !valid_document_id(document) {
            return;
        }
        if let Ok(mut changes) = self.changes.lock() {
            if changes.documents.len() >= MAX_TRACKED_DOCUMENTS
                && !changes.documents.contains_key(document)
            {
                changes.documents.clear();
            }
            changes.clock = changes.clock.wrapping_add(1);
            let revision = changes.clock;
            changes.documents.insert(document.to_owned(), revision);
        }
    }

    fn listen(&self, listener: TcpListener, bridge: Bridge) {
        let active = Arc::new(AtomicUsize::new(0));
        std::thread::scope(|scope| {
            while !self.stopped.load(Ordering::Acquire) {
                match listener.accept() {
                    Ok((stream, _)) => {
                        if active.load(Ordering::Relaxed) >= MAX_CLIENTS {
                            continue;
                        }
                        active.fetch_add(1, Ordering::Relaxed);
                        let active = Arc::clone(&active);
                        let bridge = bridge.clone();
                        scope.spawn(move || {
                            let _ = self.serve(stream, &bridge);
                            active.fetch_sub(1, Ordering::Relaxed);
                        });
                    }
                    Err(error) if error.kind() == io::ErrorKind::WouldBlock => {
                        std::thread::sleep(Duration::from_millis(25));
                    }
                    Err(_) => break,
                }
            }
            drop(listener);
            self.stop();
        });
    }

    fn serve(&self, mut stream: TcpStream, bridge: &Bridge) -> io::Result<()> {
        // macOS accepted sockets can inherit the listener's nonblocking mode;
        // restore blocking writes so large review assets are not truncated.
        stream.set_nonblocking(false)?;
        stream.set_read_timeout(Some(IO_TIMEOUT))?;
        stream.set_write_timeout(Some(IO_TIMEOUT))?;
        let Some(request) = request(&mut stream, self.port)? else {
            return respond(&mut stream, "400 Bad Request", "text/plain", b"Bad Request");
        };
        let Some((locator, path)) = request
            .path
            .strip_prefix("/review/")
            .and_then(|path| path.split_once('/'))
        else {
            return respond(&mut stream, "404 Not Found", "text/plain", b"Not Found");
        };
        if locator != self.locator.as_str() {
            return respond(&mut stream, "404 Not Found", "text/plain", b"Not Found");
        }
        let Some((document, route)) = path.split_once('/').and_then(|(encoded, route)| {
            decode_document_id(encoded).map(|document| (document, route))
        }) else {
            return respond(&mut stream, "404 Not Found", "text/plain", b"Not Found");
        };
        if let Some(body) = request.body {
            return match route {
                "api" => review_request(
                    &mut stream,
                    bridge,
                    &self.relay_credential,
                    &document,
                    &body,
                ),
                _ => respond(
                    &mut stream,
                    "405 Method Not Allowed",
                    "text/plain",
                    b"Method Not Allowed",
                ),
            };
        }
        match route {
            "" => {
                let page = PAGE.replace(
                    "<html>",
                    if self.chinese.load(Ordering::Acquire) {
                        "<html lang=zh>"
                    } else {
                        "<html lang=en>"
                    },
                );
                respond(
                    &mut stream,
                    "200 OK",
                    "text/html; charset=utf-8",
                    page.as_bytes(),
                )
            }
            "document" => {
                let value = bridge.call(
                    "readReviewDocument",
                    json!({
                        "kernelBridgeVersion": 1, "kernelArguments": [document]
                    }),
                );
                match value {
                    Ok(Value::Null) => {
                        respond(&mut stream, "404 Not Found", "text/plain", b"Not Found")
                    }
                    Ok(value) => respond(
                        &mut stream,
                        "200 OK",
                        "application/json",
                        value.to_string().as_bytes(),
                    ),
                    Err(_) => respond(
                        &mut stream,
                        "503 Service Unavailable",
                        "text/plain",
                        b"Unavailable",
                    ),
                }
            }
            "events" => self.events(&mut stream, &document),
            "preview.js" | "preview.css" => asset(&mut stream, bridge, route),
            _ => respond(&mut stream, "404 Not Found", "text/plain", b"Not Found"),
        }
    }

    fn events(&self, stream: &mut TcpStream, document: &str) -> io::Result<()> {
        headers(stream, "200 OK", "text/event-stream")?;
        stream.write_all(b"\r\n")?;
        let mut previous = None;
        let mut heartbeat = Instant::now();
        while !self.stopped.load(Ordering::Acquire) {
            let revision = self
                .changes
                .lock()
                .ok()
                .and_then(|changes| changes.documents.get(document).copied())
                .unwrap_or(0);
            if previous != Some(revision) {
                stream.write_all(b"data: changed\n\n")?;
                previous = Some(revision);
                heartbeat = Instant::now();
            } else if heartbeat.elapsed() >= Duration::from_secs(10) {
                stream.write_all(b": keepalive\n\n")?;
                heartbeat = Instant::now();
            }
            std::thread::sleep(Duration::from_millis(250));
        }
        stream.write_all(b"event: closed\ndata: closed\n\n")
    }
}

const PAGE: &str = "<!doctype html><html><head><meta charset=utf-8><meta name=viewport content=\"width=device-width,initial-scale=1\"><title>CoSpace</title><link rel=stylesheet href=preview.css></head><body><div id=root></div><script src=preview.js defer></script></body></html>";

struct TimedRequest<'a> {
    stream: &'a mut TcpStream,
    deadline: Instant,
}

impl Read for TimedRequest<'_> {
    fn read(&mut self, bytes: &mut [u8]) -> io::Result<usize> {
        let remaining = self.deadline.saturating_duration_since(Instant::now());
        if remaining.is_zero() {
            return Err(io::ErrorKind::TimedOut.into());
        }
        self.stream.set_read_timeout(Some(remaining))?;
        self.stream.read(bytes)
    }
}

struct Request {
    path: String,
    body: Option<Vec<u8>>,
}

fn request(stream: &mut TcpStream, port: u16) -> io::Result<Option<Request>> {
    let bounded = TimedRequest {
        stream,
        deadline: Instant::now() + IO_TIMEOUT,
    };
    let mut reader = BufReader::new(bounded);
    let mut remaining = REQUEST_LIMIT;
    let Ok(Some(line)) = read_line_bounded(&mut reader, remaining) else {
        return Ok(None);
    };
    remaining -= line.len();
    let Some((method, path)) = line
        .trim_end()
        .strip_suffix(" HTTP/1.1")
        .and_then(|line| line.split_once(' '))
    else {
        return Ok(None);
    };
    if !matches!(method, "GET" | "POST") {
        return Ok(None);
    }

    let authority = format!("127.0.0.1:{port}");
    let origin = format!("http://{authority}");
    let mut valid_host = false;
    let mut same_origin = false;
    let mut json_body = false;
    let mut length = None;
    loop {
        let Ok(Some(header)) = read_line_bounded(&mut reader, remaining) else {
            return Ok(None);
        };
        remaining -= header.len();
        if header == "\r\n" {
            break;
        }
        let Some((name, value)) = header.split_once(':') else {
            return Ok(None);
        };
        let value = value.trim();
        match name.to_ascii_lowercase().as_str() {
            "host" => {
                if valid_host || value != authority {
                    return Ok(None);
                }
                valid_host = true;
            }
            "origin" => {
                if same_origin || value != origin {
                    return Ok(None);
                }
                same_origin = true;
            }
            "content-type" => json_body = value == "application/json",
            "content-length" => {
                if length.is_some() {
                    return Ok(None);
                }
                let Ok(bytes) = value.parse::<usize>() else {
                    return Ok(None);
                };
                if bytes > BODY_LIMIT {
                    return Ok(None);
                }
                length = Some(bytes);
            }
            "transfer-encoding" => return Ok(None),
            _ => {}
        }
    }
    if !valid_host {
        return Ok(None);
    }
    let body = if method == "POST" {
        let Some(length) = length.filter(|_| same_origin && json_body) else {
            return Ok(None);
        };
        let mut data = vec![0; length];
        reader.read_exact(&mut data)?;
        Some(data)
    } else {
        None
    };
    Ok(Some(Request {
        path: path.to_owned(),
        body,
    }))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct ReviewRequest {
    method: String,
    args: Map<String, Value>,
}

fn review_request(
    stream: &mut TcpStream,
    bridge: &Bridge,
    relay_credential: &str,
    document: &str,
    body: &[u8],
) -> io::Result<()> {
    let Ok(input) = serde_json::from_slice::<ReviewRequest>(body) else {
        return respond(stream, "400 Bad Request", "text/plain", b"Bad Request");
    };
    if input.args.get("docId").and_then(Value::as_str) != Some(document)
        || !matches!(
            input.method.as_str(),
            "readDocument"
                | "updateDocument"
                | "decide"
                | "listComments"
                | "createComment"
                | "deleteComment"
                | "readCollaboration"
                | "saveInstructions"
        )
        || (input.method == "saveInstructions"
            && input.args.get("scope").and_then(Value::as_str) != Some("document"))
    {
        return forbidden(stream);
    }
    let result = bridge.call(
        "previewReviewApi",
        json!({
            "method": input.method, "args": input.args, "relayCredential": relay_credential,
        }),
    );
    match result {
        Ok(value) => json_response(stream, &json!({ "result": value })),
        Err(error) => json_response(stream, &json!({ "error": error.public_envelope() })),
    }
}

fn forbidden(stream: &mut TcpStream) -> io::Result<()> {
    respond(stream, "403 Forbidden", "text/plain", b"Forbidden")
}

fn json_response(stream: &mut TcpStream, body: &Value) -> io::Result<()> {
    respond(
        stream,
        "200 OK",
        "application/json",
        body.to_string().as_bytes(),
    )
}

fn secret() -> Option<String> {
    let mut bytes = [0; 32];
    getrandom::getrandom(&mut bytes).ok()?;
    Some(URL_SAFE_NO_PAD.encode(bytes))
}

fn headers(stream: &mut TcpStream, status: &str, media: &str) -> io::Result<()> {
    write!(stream, "HTTP/1.1 {status}\r\nContent-Type: {media}\r\nConnection: close\r\nCache-Control: no-store\r\nReferrer-Policy: no-referrer\r\nX-Content-Type-Options: nosniff\r\nContent-Security-Policy: default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; base-uri 'none'; form-action 'none'\r\n")
}

fn respond(stream: &mut TcpStream, status: &str, media: &str, data: &[u8]) -> io::Result<()> {
    headers(stream, status, media)?;
    write!(stream, "Content-Length: {}\r\n\r\n", data.len())?;
    stream.write_all(data)
}

fn asset(stream: &mut TcpStream, bridge: &Bridge, name: &str) -> io::Result<()> {
    let mut content = Vec::new();
    loop {
        let result = bridge.call_with_timeout(
            "previewAsset",
            json!({
                "name": name, "offset": content.len(), "length": ASSET_CHUNK
            }),
            IO_TIMEOUT,
        );
        let Ok(Value::String(encoded)) = result else {
            return respond(
                stream,
                "503 Service Unavailable",
                "text/plain",
                b"Unavailable",
            );
        };
        let Ok(bytes) = base64::engine::general_purpose::STANDARD.decode(encoded) else {
            return respond(
                stream,
                "503 Service Unavailable",
                "text/plain",
                b"Unavailable",
            );
        };
        if content.len() + bytes.len() > MAX_ASSET_SIZE || bytes.len() > ASSET_CHUNK {
            return respond(
                stream,
                "503 Service Unavailable",
                "text/plain",
                b"Unavailable",
            );
        }
        let complete = bytes.len() < ASSET_CHUNK;
        content.extend(bytes);
        if complete {
            let media = if name == "preview.js" {
                "text/javascript"
            } else {
                "text/css"
            };
            return respond(stream, "200 OK", media, &content);
        }
    }
}

fn valid_document_id(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= MAX_DOCUMENT_ID_BYTES
        && !value.chars().any(char::is_control)
}

fn decode_document_id(encoded: &str) -> Option<String> {
    if encoded.len() > MAX_ENCODED_DOCUMENT_ID {
        return None;
    }
    let document = String::from_utf8(URL_SAFE_NO_PAD.decode(encoded).ok()?).ok()?;
    valid_document_id(&document).then_some(document)
}

pub(crate) fn valid_url(value: &str) -> bool {
    let Ok(url) = url::Url::parse(value) else {
        return false;
    };
    let Some(path) = url
        .path()
        .strip_prefix("/review/")
        .and_then(|path| path.strip_suffix('/'))
    else {
        return false;
    };
    let mut segments = path.split('/');
    let (Some(locator), Some(encoded), None) = (segments.next(), segments.next(), segments.next())
    else {
        return false;
    };
    url.scheme() == "http"
        && url.host_str() == Some("127.0.0.1")
        && url.port().is_some()
        && url.username().is_empty()
        && url.password().is_none()
        && url.query().is_none()
        && url.fragment().is_none()
        && valid_locator(locator)
        && decode_document_id(encoded).is_some()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temporary_directory(name: &str) -> std::path::PathBuf {
        let directory = std::env::temp_dir().join(format!(
            "cospace-preview-port-{}-{name}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&directory);
        std::fs::create_dir_all(&directory).expect("create preview test directory");
        directory
    }

    #[test]
    fn port_record_round_trips_and_rejects_invalid_content() {
        let directory = temporary_directory("record");
        let path = port_record_path(&directory, false);
        let locator = "A".repeat(LOCATOR_ENCODED_LEN);
        assert_eq!(read_port_record(&path), None);
        write_port_record(&path, 43127, &locator).expect("write port record");
        let record = read_port_record(&path).expect("saved record");
        assert_eq!(record.port, 43127);
        assert_eq!(record.locator.as_deref(), Some(locator.as_str()));
        std::fs::write(&path, br#"{"schema":2,"port":43127}"#).expect("write missing locator");
        assert_eq!(read_port_record(&path), None);
        std::fs::write(&path, br#"{"schema":3,"port":43127}"#).expect("write invalid schema");
        assert_eq!(read_port_record(&path), None);
        std::fs::write(&path, br#"{"schema":1,"port":0}"#).expect("write invalid port");
        assert_eq!(read_port_record(&path), None);
        std::fs::write(&path, br#"{"schema":1,"port":43127}"#).expect("write legacy record");
        let legacy = read_port_record(&path).expect("legacy record");
        assert_eq!(legacy.port, 43127);
        assert_eq!(legacy.locator, None);
        std::fs::write(&path, vec![b' '; 1024]).expect("write oversized record");
        assert_eq!(read_port_record(&path), None);
        let _ = std::fs::remove_dir_all(&directory);
    }

    #[test]
    fn saved_port_is_reused_after_listener_restart() {
        let directory = temporary_directory("restart");
        let path = port_record_path(&directory, false);
        let (first, first_locator) = bind_listener(&path).expect("first preview listener");
        let port = first.local_addr().expect("first address").port();
        let record = read_port_record(&path).expect("first saved record");
        assert_eq!(record.port, port);
        assert_eq!(record.locator.as_deref(), Some(first_locator.as_str()));
        drop(first);
        let (second, second_locator) = bind_listener(&path).expect("second preview listener");
        assert_eq!(second.local_addr().expect("second address").port(), port);
        assert_eq!(second_locator, first_locator);
        let _ = std::fs::remove_dir_all(&directory);
    }

    #[test]
    fn legacy_port_record_keeps_its_port_and_gains_a_locator() {
        let directory = temporary_directory("legacy");
        let path = port_record_path(&directory, false);
        let probe = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).expect("probe a port");
        let port = probe.local_addr().expect("probe address").port();
        drop(probe);
        std::fs::write(&path, format!(r#"{{"schema":1,"port":{port}}}"#).as_bytes())
            .expect("write legacy port record");
        let (listener, locator) = bind_listener(&path).expect("migrated preview listener");
        assert_eq!(
            listener.local_addr().expect("listener address").port(),
            port
        );
        assert!(valid_locator(&locator));
        let record = read_port_record(&path).expect("migrated record");
        assert_eq!(record.schema, PORT_RECORD_SCHEMA);
        assert_eq!(record.locator.as_deref(), Some(locator.as_str()));
        let _ = std::fs::remove_dir_all(&directory);
    }

    #[test]
    fn unavailable_saved_port_falls_back_and_is_replaced() {
        let directory = temporary_directory("fallback");
        let path = port_record_path(&directory, false);
        let locator = "B".repeat(LOCATOR_ENCODED_LEN);
        let occupied = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).expect("occupy a port");
        let occupied_port = occupied.local_addr().expect("occupied address").port();
        write_port_record(&path, occupied_port, &locator).expect("write occupied port");
        let (listener, returned_locator) = bind_listener(&path).expect("preview listener");
        let port = listener.local_addr().expect("listener address").port();
        assert_ne!(port, occupied_port);
        assert_eq!(returned_locator, locator);
        let record = read_port_record(&path).expect("replacement record");
        assert_eq!(record.port, port);
        assert_eq!(record.locator.as_deref(), Some(locator.as_str()));
        drop(occupied);
        drop(listener);
        let (restarted, restarted_locator) = bind_listener(&path).expect("restarted listener");
        assert_eq!(
            restarted.local_addr().expect("restart address").port(),
            port
        );
        assert_eq!(restarted_locator, locator);
        let _ = std::fs::remove_dir_all(&directory);
    }

    #[test]
    fn preview_port_records_are_separated_between_host_kinds() {
        let directory = temporary_directory("kinds");
        let release = port_record_path(&directory, false);
        let debug = port_record_path(&directory, true);
        assert_ne!(release, debug);
        write_port_record(&release, 43127, &"D".repeat(LOCATOR_ENCODED_LEN))
            .expect("write release port");
        assert_eq!(read_port_record(&debug), None);
        let _ = std::fs::remove_dir_all(&directory);
    }

    #[test]
    fn local_review_links_encode_document_ids_and_reject_other_origins() {
        let locator = "C".repeat(LOCATOR_ENCODED_LEN);
        let preview = Preview {
            port: 12345,
            locator: locator.clone(),
            changes: Mutex::default(),
            stopped: AtomicBool::new(false),
            chinese: AtomicBool::new(false),
            relay_credential: "test relay credential".into(),
        };
        let url = preview.issue("draft / 文档").expect("document URL");
        assert!(valid_url(&url));
        assert!(url.contains(&format!("/review/{locator}/")));
        assert_eq!(preview.issue("draft / 文档").as_deref(), Some(url.as_str()));
        let encoded = URL_SAFE_NO_PAD.encode("draft / 文档");
        assert!(!valid_url(&format!(
            "http://127.0.0.1:12345/review/{encoded}/"
        )));
        assert!(!valid_url(&format!(
            "http://127.0.0.1:12345/review/{}/{encoded}/",
            "x".repeat(LOCATOR_ENCODED_LEN - 1)
        )));
        assert!(!valid_url(&format!(
            "http://127.0.0.1:12345/review/{locator}/{encoded}/extra/"
        )));
        assert!(!valid_url(&url.replace("127.0.0.1", "example.com")));
        assert!(!valid_url(&format!("{url}?docId=another")));
        assert!(preview.issue("").is_none());
        assert!(preview.issue("invalid\ndocument").is_none());
        assert!(!preview.admits_relay(None));
    }
}
