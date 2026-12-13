//! Browser-owned, document-scoped loopback preview service.

use std::collections::HashMap;
use std::io::{self, BufReader, Read, Write};
use std::net::{Ipv4Addr, TcpListener, TcpStream};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine as _};
use serde_json::{json, Value};

use crate::bridge::Bridge;
use crate::framing::read_line_bounded;

pub(crate) const ISSUE_METHOD: &str = "issueReviewPreview";
const LIFETIME: Duration = Duration::from_secs(30 * 60);
const IO_TIMEOUT: Duration = Duration::from_secs(3);
const REQUEST_LIMIT: usize = 8192;
const MAX_LINKS: usize = 256;
const MAX_CLIENTS: usize = 32;
const ASSET_CHUNK: usize = 192 * 1024;
const MAX_ASSET_SIZE: usize = 8 * 1024 * 1024;

struct Grant {
    document: String,
    expires: Instant,
}

pub(crate) struct Preview {
    port: u16,
    grants: Mutex<HashMap<String, Grant>>,
    changes: Mutex<HashMap<String, u64>>,
    stopped: AtomicBool,
    chinese: AtomicBool,
}

impl Preview {
    pub(crate) fn start(bridge: Bridge) -> io::Result<Arc<Self>> {
        let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0))?;
        listener.set_nonblocking(true)?;
        let service = Arc::new(Self {
            port: listener.local_addr()?.port(),
            grants: Mutex::new(HashMap::new()),
            changes: Mutex::new(HashMap::new()),
            stopped: AtomicBool::new(false),
            chinese: AtomicBool::new(false),
        });
        let owned = Arc::clone(&service);
        std::thread::Builder::new()
            .name("cospace-preview".into())
            .spawn(move || owned.listen(listener, bridge))?;
        Ok(service)
    }

    pub(crate) fn set_chinese(&self, chinese: bool) {
        self.chinese.store(chinese, Ordering::Release);
    }

    pub(crate) fn stop(&self) {
        self.stopped.store(true, Ordering::Release);
    }

    pub(crate) fn issue(&self, document: &str) -> Option<String> {
        if document.is_empty() || document.len() > 800 {
            return None;
        }
        let mut secret = [0; 32];
        getrandom::getrandom(&mut secret).ok()?;
        let token = URL_SAFE_NO_PAD.encode(secret);
        let now = Instant::now();
        let mut grants = self.grants.lock().ok()?;
        grants.retain(|_, grant| grant.expires > now);
        if grants.len() >= MAX_LINKS {
            return None;
        }
        grants.insert(
            token.clone(),
            Grant {
                document: document.to_owned(),
                expires: now + LIFETIME,
            },
        );
        Some(format!("http://127.0.0.1:{}/review/{token}/", self.port))
    }

    pub(crate) fn changed(&self, document: &str) {
        let Ok(grants) = self.grants.lock() else {
            return;
        };
        let now = Instant::now();
        if let Ok(mut changes) = self.changes.lock() {
            changes.retain(|id, _| {
                grants
                    .values()
                    .any(|grant| grant.expires > now && &grant.document == id)
            });
            if grants
                .values()
                .any(|grant| grant.expires > now && grant.document == document)
            {
                let revision = changes.entry(document.to_owned()).or_default();
                *revision = revision.wrapping_add(1);
            }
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
        stream.set_read_timeout(Some(IO_TIMEOUT))?;
        stream.set_write_timeout(Some(IO_TIMEOUT))?;
        let Some(path) = request_path(&mut stream, self.port)? else {
            return respond(&mut stream, "400 Bad Request", "text/plain", b"Bad Request");
        };
        let grant = path
            .strip_prefix("/review/")
            .and_then(|path| path.split_once('/'))
            .and_then(|(token, route)| {
                let grants = self.grants.lock().ok()?;
                let grant = grants.get(token)?;
                (grant.expires > Instant::now())
                    .then(|| (grant.document.clone(), grant.expires, route))
            });
        let Some((document, expires, route)) = grant else {
            return respond(&mut stream, "404 Not Found", "text/plain", b"Not Found");
        };
        match route {
            "" => respond(
                &mut stream,
                "200 OK",
                "text/html; charset=utf-8",
                PAGE.replace(
                    "<html>",
                    if self.chinese.load(Ordering::Acquire) {
                        "<html lang=zh>"
                    } else {
                        "<html lang=en>"
                    },
                )
                .as_bytes(),
            ),
            "document" => {
                let value = bridge.call(
                    "readReviewDocument",
                    json!({
                        "kernelBridgeVersion": 1, "kernelArguments": [document]
                    }),
                );
                if expires <= Instant::now() {
                    return respond(&mut stream, "404 Not Found", "text/plain", b"Not Found");
                }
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
            "events" => self.events(&mut stream, &document, expires),
            "preview.js" | "preview.css" => asset(&mut stream, bridge, route),
            _ => respond(&mut stream, "404 Not Found", "text/plain", b"Not Found"),
        }
    }

    fn events(&self, stream: &mut TcpStream, document: &str, expires: Instant) -> io::Result<()> {
        headers(stream, "200 OK", "text/event-stream")?;
        stream.write_all(b"\r\n")?;
        let mut previous = None;
        let mut heartbeat = Instant::now();
        while !self.stopped.load(Ordering::Acquire) && Instant::now() < expires {
            let revision = self
                .changes
                .lock()
                .ok()
                .and_then(|changes| changes.get(document).copied())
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

fn request_path(stream: &mut TcpStream, port: u16) -> io::Result<Option<String>> {
    let bounded = TimedRequest {
        stream,
        deadline: Instant::now() + IO_TIMEOUT,
    };
    let mut reader = BufReader::new(bounded.take(REQUEST_LIMIT as u64));
    let Ok(Some(line)) = read_line_bounded(&mut reader, REQUEST_LIMIT) else {
        return Ok(None);
    };
    let Some(path) = line
        .strip_prefix("GET ")
        .and_then(|line| line.trim_end().strip_suffix(" HTTP/1.1"))
    else {
        return Ok(None);
    };
    let mut valid_host = false;
    let authority = format!("127.0.0.1:{port}");
    loop {
        let Ok(Some(header)) = read_line_bounded(&mut reader, REQUEST_LIMIT) else {
            return Ok(None);
        };
        if header == "\r\n" {
            return Ok(valid_host.then(|| path.to_owned()));
        }
        let Some((name, value)) = header.split_once(':') else {
            return Ok(None);
        };
        if name.eq_ignore_ascii_case("host") {
            if valid_host || value.trim() != authority {
                return Ok(None);
            }
            valid_host = true;
        }
        if name.eq_ignore_ascii_case("origin") && value.trim() != format!("http://{authority}") {
            return Ok(None);
        }
    }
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

pub(crate) fn valid_url(value: &str) -> bool {
    let Ok(url) = url::Url::parse(value) else {
        return false;
    };
    let token = url
        .path()
        .strip_prefix("/review/")
        .and_then(|path| path.strip_suffix('/'));
    url.scheme() == "http"
        && url.host_str() == Some("127.0.0.1")
        && url.port().is_some()
        && url.username().is_empty()
        && url.password().is_none()
        && url.query().is_none()
        && url.fragment().is_none()
        && token.is_some_and(|token| {
            URL_SAFE_NO_PAD
                .decode(token)
                .is_ok_and(|bytes| bytes.len() == 32)
        })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn preview_links_are_scoped_and_released_after_expiry() {
        let preview = Preview {
            port: 12345,
            grants: Mutex::default(),
            changes: Mutex::default(),
            stopped: AtomicBool::new(false),
            chinese: AtomicBool::new(false),
        };
        let url = preview.issue("doc-one").expect("issue preview grant");
        assert!(valid_url(&url));
        assert!(!valid_url(&url.replace("127.0.0.1", "example.com")));
        assert!(!valid_url(&format!("{url}?docId=doc-two")));
        preview.changed("doc-two");
        preview.changed("doc-one");
        {
            let changes = preview.changes.lock().expect("read change revisions");
            assert_eq!(changes.get("doc-one"), Some(&1));
            assert!(!changes.contains_key("doc-two"));
        }
        for grant in preview.grants.lock().expect("read grants").values_mut() {
            grant.expires = Instant::now();
        }
        preview.changed("doc-one");
        assert!(preview
            .changes
            .lock()
            .expect("read change revisions")
            .is_empty());
        preview
            .issue("doc-two")
            .expect("issue second preview grant");
        assert_eq!(preview.grants.lock().expect("read grants").len(), 1);
    }
}
