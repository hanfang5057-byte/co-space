//! Experimental MCP stdio transport; incomplete and not used by Desktop builds.
use percent_encoding::{percent_decode_str, utf8_percent_encode, AsciiSet, CONTROLS};
use reqwest::{blocking::Client, header};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    env,
    io::{self, BufRead, Write},
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc,
    },
    thread,
    time::Duration,
};
use url::Url;
const URI_COMPONENT: &AsciiSet = &CONTROLS
    .add(b' ')
    .add(b'"')
    .add(b'#')
    .add(b'$')
    .add(b'%')
    .add(b'&')
    .add(b'+')
    .add(b',')
    .add(b'/')
    .add(b':')
    .add(b';')
    .add(b'<')
    .add(b'=')
    .add(b'>')
    .add(b'?')
    .add(b'@')
    .add(b'[')
    .add(b'\\')
    .add(b']')
    .add(b'^')
    .add(b'`')
    .add(b'{')
    .add(b'|')
    .add(b'}');
struct Remote {
    client: Client,
    url: String,
    token: String,
}
impl Remote {
    fn request(&self, path: &str, input: Value) -> Result<Value, Value> {
        let response=self.client.post(format!("{}{}",self.url.trim_end_matches('/'),path)).header("x-cospace-rpc-token",&self.token).json(&input).send().map_err(|_|json!({"code":"SERVICE_UNAVAILABLE","message":"Local service unavailable","details":{}}))?;
        let status = response.status();
        let body: Value = response.json().map_err(
            |_| json!({"code":"INTERNAL","message":"Invalid local service response","details":{}}),
        )?;
        if !status.is_success() || body.get("error").is_some() {
            return Err(body.get("error").cloned().unwrap_or(
                json!({"code":"INTERNAL","message":"Local service request failed","details":{}}),
            ));
        }
        Ok(body.get("result").cloned().unwrap_or(Value::Null))
    }
    fn call(&self, method: &str, args: Value) -> Result<Value, Value> {
        self.request("/__cospace/mcp/rpc", json!({"method":method,"args":args}))
    }
    fn session(&self, action: &str, id: &str) -> Result<Value, Value> {
        self.request("/__cospace/mcp/session", json!({"action":action,"id":id}))
    }
}
fn reference(id: &str) -> String {
    format!("space:{}", utf8_percent_encode(id, URI_COMPONENT))
}
fn decode(id: &str) -> Result<String, Value> {
    if let Some(encoded) = id.strip_prefix("space:") {
        let bytes = encoded.as_bytes();
        let mut index = 0;
        while index < bytes.len() {
            if bytes[index] == b'%' {
                if index + 2 >= bytes.len()
                    || !bytes[index + 1].is_ascii_hexdigit()
                    || !bytes[index + 2].is_ascii_hexdigit()
                {
                    return Err(error("INVALID_INPUT", "Invalid Space reference"));
                }
                index += 3;
            } else {
                index += 1;
            }
        }
        percent_decode_str(encoded)
            .decode_utf8()
            .map(|s| s.into_owned())
            .map_err(|_| error("INVALID_INPUT", "Invalid Space reference"))
    } else {
        Ok(id.to_owned())
    }
}
fn error(code: &str, message: &str) -> Value {
    json!({"code":code,"message":message,"details":{}})
}
fn required<'a>(args: &'a Value, key: &str) -> Result<&'a str, Value> {
    args.get(key)
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty() && s.encode_utf16().count() <= 200)
        .ok_or_else(|| error("INVALID_INPUT", "Invalid tool arguments"))
}
fn enrich(mut result: Value, id: &str, review_url: &str) -> Value {
    if let Some(object) = result.as_object_mut() {
        if !object.contains_key("reference") {
            object.insert("reference".into(), json!(reference(id)));
        }
        if let Ok(mut url) = Url::parse(review_url) {
            url.query_pairs_mut().append_pair("document", id);
            object.insert("reviewUrl".into(), json!(url.to_string()));
        }
    }
    result
}
fn require_version(doc: &Value, version: &Value) -> Result<(), Value> {
    if doc["version"] != *version {
        return Err(
            json!({"code":"VERSION_CONFLICT","message":"Document changed; read it again","details":{"currentVersion":doc["version"]}}),
        );
    }
    Ok(())
}
fn page(items: Vec<Value>, args: &Value, identity: Value) -> Result<Value, Value> {
    use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
    let fingerprint = format!(
        "{:x}",
        Sha256::digest(
            serde_json::to_vec(&identity)
                .map_err(|_| error("INTERNAL", "Invalid cursor identity"))?
        )
    );
    let limit = args.get("limit").and_then(Value::as_u64).unwrap_or(50);
    if !(1..=100).contains(&limit) {
        return Err(error("INVALID_INPUT", "Invalid tool arguments"));
    }
    let mut offset = 0usize;
    if let Some(cursor) = args["cursor"].as_str().filter(|s| !s.is_empty()) {
        let decoded = URL_SAFE_NO_PAD
            .decode(cursor)
            .map_err(|_| error("INVALID_CURSOR", "Invalid pagination cursor"))?;
        let state: Value = serde_json::from_slice(&decoded)
            .map_err(|_| error("INVALID_CURSOR", "Invalid pagination cursor"))?;
        offset = state["offset"]
            .as_u64()
            .and_then(|n| usize::try_from(n).ok())
            .ok_or_else(|| error("INVALID_CURSOR", "Pagination cursor is stale or invalid"))?;
        if state["fingerprint"] != fingerprint || offset > items.len() {
            return Err(error(
                "INVALID_CURSOR",
                "Pagination cursor is stale or invalid",
            ));
        }
    }
    let end = (offset + limit as usize).min(items.len());
    let mut result = json!({"items":&items[offset..end]});
    if end < items.len() {
        let next = json!({"fingerprint":fingerprint,"offset":end});
        result["nextCursor"] = json!(URL_SAFE_NO_PAD.encode(serde_json::to_vec(&next).unwrap()));
    }
    Ok(result)
}
fn add_fields(mut base: Value, more: Value) -> Value {
    if let (Some(base), Some(more)) = (base.as_object_mut(), more.as_object()) {
        for (key, value) in more {
            base.insert(key.clone(), value.clone());
        }
    }
    base
}
fn read_range(content: &str, from: usize, to: usize) -> Result<String, Value> {
    let (a, b) = cospace_review_core::text::byte_offset(content, from)
        .zip(cospace_review_core::text::byte_offset(content, to))
        .filter(|(a, b)| a <= b)
        .ok_or_else(|| error("INVALID_RANGE", "Invalid UTF-16 range"))?;
    if to - from > 100_000 {
        return Err(error(
            "LIMIT_EXCEEDED",
            "Range exceeds 100000 UTF-16 code units",
        ));
    }
    Ok(content[a..b].to_string())
}
fn find_matches(content: &str, query: &str, case_sensitive: bool) -> Result<Vec<Value>, Value> {
    if query.is_empty() || query.encode_utf16().count() > 1000 {
        return Err(error("INVALID_INPUT", "Invalid tool arguments"));
    }
    let expression = regex::RegexBuilder::new(&regex::escape(query))
        .case_insensitive(!case_sensitive)
        .build()
        .map_err(|_| error("INVALID_INPUT", "Invalid search"))?;
    let mut found = Vec::new();
    let mut previous_byte = 0usize;
    let mut previous_utf16 = 0usize;
    for m in expression.find_iter(content) {
        // Matches do not overlap, so count each gap once instead of scanning
        // the entire document prefix again for every match.
        let from = previous_utf16 + content[previous_byte..m.start()].encode_utf16().count();
        let to = from + m.as_str().encode_utf16().count();
        previous_byte = m.end();
        previous_utf16 = to;
        // Walk only the bounded context. Including a whole scalar when the
        // 80-unit boundary lands inside a surrogate pair matches JS boundary().
        let (mut start, mut before) = (m.start(), 0usize);
        for ch in content[..m.start()].chars().rev() {
            if before >= 80 { break; }
            before += ch.len_utf16();
            start -= ch.len_utf8();
        }
        let (mut end, mut after) = (m.end(), 0usize);
        for ch in content[m.end()..].chars() {
            if after >= 80 { break; }
            after += ch.len_utf16();
            end += ch.len_utf8();
        }
        found.push(json!({"from":from,"to":to,"text":m.as_str(),"contextFrom":from-before,"contextTo":to+after,"context":&content[start..end]}));
    }
    Ok(found)
}
fn outline(content: &str) -> Vec<Value> {
    use pulldown_cmark::{Event, Parser, Tag};
    // Markdown normalizes CR and CRLF to line breaks, whereas the existing
    // JS offset table advances only at LF. Map parser line numbers back via
    // that table to preserve the historical offsets for CR-only documents.
    let len = content.encode_utf16().count();
    let mut offsets = vec![0usize];
    let mut position = 0usize;
    for ch in content.chars() {
        position += ch.len_utf16();
        if ch == '\n' { offsets.push(position); }
    }
    let mut line_starts = vec![0usize];
    let mut chars = content.char_indices().peekable();
    while let Some((byte, ch)) = chars.next() {
        if ch == '\r' {
            let end = if chars.peek().is_some_and(|(_, next)| *next == '\n') {
                chars.next().unwrap().0 + 1
            } else { byte + 1 };
            line_starts.push(end);
        } else if ch == '\n' { line_starts.push(byte + 1); }
    }
    let line_number = |byte: usize| line_starts.partition_point(|start| *start <= byte) - 1;
    let mut headings: Vec<(String, u64, usize, usize)> = Vec::new();
    for (event, range) in Parser::new(content).into_offset_iter() {
        let Event::Start(Tag::Heading { level, .. }) = event else {
            continue;
        };
        let start_line = line_number(range.start);
        let prefix = &content[..range.end];
        let end_line = line_number(range.end) + usize::from(!prefix.ends_with(['\r', '\n']));
        let raw = content[range.start..range.end].replace("\r\n", "\n").replace('\r', "\n");
        let mut lines = raw.lines();
        let first = lines.next().unwrap_or("");
        let stripped = first.trim_start().trim_start_matches('>').trim_start();
        let title = if stripped.starts_with('#') {
            let after = stripped.trim_start_matches('#').trim();
            let without_hash = after.trim_end_matches('#');
            if without_hash.len() < after.len()
                && (without_hash.is_empty() || without_hash.ends_with(char::is_whitespace))
            {
                without_hash.trim_end().to_string()
            } else {
                after.to_string()
            }
        } else {
            let all = raw.trim_end_matches(['\r', '\n']);
            let endline = all.rfind('\n').unwrap_or(all.len());
            all[..endline].trim().to_string()
        };
        headings.push((
            title,
            level as u64,
            *offsets.get(start_line).unwrap_or(&len),
            *offsets.get(end_line).unwrap_or(&len),
        ));
    }
    headings
        .iter()
        .enumerate()
        .map(|(index, (title, level, from, heading_to))| {
            let to = headings[index + 1..]
                .iter()
                .find(|(_, other, _, _)| other <= level)
                .map(|(_, _, at, _)| *at)
                .unwrap_or(len);
            json!({"title":title,"level":level,"from":from,"headingTo":heading_to,"to":to})
        })
        .collect()
}

fn agent_comments(doc: &Value) -> Vec<Value> {
    doc["comments"].as_array().into_iter().flatten().map(|comment|json!({"id":comment["id"],"docId":comment["docId"],"quote":comment["quote"],"body":comment["body"],"anchor":comment["anchor"],"resolved":comment["resolved"],"status":comment["status"],"stale":comment["stale"]})).collect()
}

/// Validate and normalize against the generated MCP schema. Like Zod object
/// schemas, non-strict objects discard unknown fields; strict batch items reject
/// them. This prevents a client from smuggling `docId` through a batch item.
fn validate(schema: &Value, value: &Value) -> Result<Value, ()> {
    match schema["type"].as_str().unwrap_or("") {
        "object" => {
            let input = value.as_object().ok_or(())?;
            let properties = schema["properties"].as_object().ok_or(())?;
            if let Some(required) = schema["required"].as_array() {
                for key in required {
                    if !key.as_str().is_some_and(|key| input.contains_key(key)) {
                        return Err(());
                    }
                }
            }
            if schema["additionalProperties"] == false
                && input.keys().any(|key| !properties.contains_key(key))
            {
                return Err(());
            }
            let mut output = serde_json::Map::new();
            for (key, value) in input {
                if let Some(property) = properties.get(key) {
                    output.insert(key.clone(), validate(property, value)?);
                }
            }
            Ok(Value::Object(output))
        }
        "array" => {
            let array = value.as_array().ok_or(())?;
            if schema["minItems"]
                .as_u64()
                .is_some_and(|n| array.len() < n as usize)
                || schema["maxItems"]
                    .as_u64()
                    .is_some_and(|n| array.len() > n as usize)
            {
                return Err(());
            }
            Ok(Value::Array(
                array
                    .iter()
                    .map(|item| validate(&schema["items"], item))
                    .collect::<Result<Vec<_>, _>>()?,
            ))
        }
        "string" => {
            let text = value.as_str().ok_or(())?;
            let len = text.encode_utf16().count();
            if schema["minLength"]
                .as_u64()
                .is_some_and(|n| len < n as usize)
                || schema["maxLength"]
                    .as_u64()
                    .is_some_and(|n| len > n as usize)
            {
                return Err(());
            }
            if schema["enum"]
                .as_array()
                .is_some_and(|v| !v.contains(value))
            {
                return Err(());
            }
            Ok(value.clone())
        }
        "integer" => {
            let number = value
                .as_f64()
                .filter(|n| n.is_finite() && n.fract() == 0.0)
                .ok_or(())?;
            if schema["minimum"].as_f64().is_some_and(|n| number < n)
                || schema["maximum"].as_f64().is_some_and(|n| number > n)
                || schema["exclusiveMinimum"]
                    .as_f64()
                    .is_some_and(|n| number <= n)
            {
                return Err(());
            }
            // Canonicalize integral floats as JS JSON.stringify does.
            if number >= i64::MIN as f64 && number <= i64::MAX as f64 {
                Ok(json!(number as i64))
            } else {
                Err(())
            }
        }
        "boolean" => {
            if value.is_boolean() {
                Ok(value.clone())
            } else {
                Err(())
            }
        }
        _ => Err(()),
    }
}

fn execute(remote: &Remote, name: &str, args: &Value) -> Result<Value, Value> {
    match name {
        "space_document_create" => {
            let op = required(args, "operationId")?;
            let text = args["text"]
                .as_str()
                .ok_or_else(|| error("INVALID_INPUT", "Invalid tool arguments"))?;
            let id = args["id"]
                .as_str()
                .filter(|s| !s.is_empty())
                .map(str::to_string)
                .unwrap_or_else(|| {
                    format!(
                        "doc-{}",
                        &format!("{:x}", Sha256::digest(op.as_bytes()))[..24]
                    )
                });
            let mut result = remote.call(
                "createDocument",
                json!({"id":id,"content":text,"operationId":op}),
            )?;
            result["reference"] = json!(reference(&id));
            Ok(enrich(result, &id, &remote.url))
        }
        "space_document_read" => {
            let id = decode(required(args, "id")?)?;
            let mut doc = remote.call("readDocument", json!({"id":id}))?;
            let prefs = remote.call("readInstructions", json!({"docId":id}))?;
            if let Some(comments) = doc["comments"].as_array_mut() {
                for comment in comments {
                    if let Some(object) = comment.as_object_mut() {
                        object.retain(|key, _| {
                            matches!(
                                key.as_str(),
                                "id" | "docId"
                                    | "quote"
                                    | "body"
                                    | "anchor"
                                    | "resolved"
                                    | "status"
                                    | "stale"
                            )
                        });
                    }
                }
            }
            let instructions = [
                prefs["global"]["content"].as_str().unwrap_or(""),
                prefs["document"]["content"].as_str().unwrap_or(""),
            ]
            .into_iter()
            .filter(|s| !s.is_empty())
            .collect::<Vec<_>>()
            .join("\n\n");
            doc["collaboration"] = json!({"instructions":instructions});
            Ok(enrich(doc, &id, &remote.url))
        }
        "space_document_outline" => {
            let original = required(args, "docId")?;
            let id = decode(original)?;
            let doc = remote.call("readDocument", json!({"id":id}))?;
            let prefs = remote.call("readInstructions", json!({"docId":id}))?;
            let items = outline(doc["content"].as_str().unwrap_or(""));
            let instructions = [
                prefs["global"]["content"].as_str().unwrap_or(""),
                prefs["document"]["content"].as_str().unwrap_or(""),
            ]
            .into_iter()
            .filter(|s| !s.is_empty())
            .collect::<Vec<_>>()
            .join("\n\n");
            let result = add_fields(
                json!({"docId":id,"version":doc["version"]}),
                page(items, args, json!([original, doc["version"], "outline"]))?,
            );
            let result = add_fields(
                result,
                json!({"collaboration":{"instructions":instructions}}),
            );
            Ok(enrich(result, &id, &remote.url))
        }
        "space_document_read_range" | "space_document_find" | "space_comment_list" => {
            let original = required(args, "docId")?;
            let id = decode(original)?;
            let doc = remote.call("readDocument", json!({"id":id}))?;
            let content = doc["content"].as_str().unwrap_or("");
            let mut result = json!({"docId":id,"version":doc["version"]});
            match name {
                "space_document_read_range" => {
                    require_version(&doc, &args["version"])?;
                    let from = args["from"]
                        .as_u64()
                        .and_then(|v| usize::try_from(v).ok())
                        .ok_or_else(|| error("INVALID_INPUT", "Invalid tool arguments"))?;
                    let to = args["to"]
                        .as_u64()
                        .and_then(|v| usize::try_from(v).ok())
                        .ok_or_else(|| error("INVALID_INPUT", "Invalid tool arguments"))?;
                    result["from"] = json!(from);
                    result["to"] = json!(to);
                    result["content"] = json!(read_range(content, from, to)?);
                }
                "space_document_find" => {
                    require_version(&doc, &args["version"])?;
                    let query = args["query"]
                        .as_str()
                        .ok_or_else(|| error("INVALID_INPUT", "Invalid tool arguments"))?;
                    let matches = find_matches(
                        content,
                        query,
                        args["caseSensitive"].as_bool().unwrap_or(true),
                    )?;
                    let identity = json!([
                        original,
                        doc["version"],
                        query,
                        args.get("caseSensitive").cloned().unwrap_or(Value::Null)
                    ]);
                    result = add_fields(result, page(matches, args, identity)?);
                }
                _ => {
                    let comments = agent_comments(&doc)
                        .into_iter()
                        .filter(|item| {
                            let ids_ok = match args.get("commentIds") {
                                None => true,
                                Some(Value::Array(ids)) => ids.contains(&item["id"]),
                                _ => false,
                            };
                            let status_ok = match args["status"].as_str() {
                                None | Some("") => true,
                                Some(status) => item["status"] == status,
                            };
                            ids_ok && status_ok
                        })
                        .collect::<Vec<_>>();
                    let identity = json!([
                        original,
                        args.get("commentIds").cloned().unwrap_or(Value::Null),
                        args.get("status").cloned().unwrap_or(Value::Null),
                        comments
                    ]);
                    result = add_fields(result, page(comments, args, identity)?);
                }
            }
            Ok(enrich(result, &id, &remote.url))
        }
        "space_suggest" | "space_suggest_batch" => {
            let id = decode(required(args, "docId")?)?;
            let mut input = args.clone();
            input["docId"] = json!(id);
            let method = if name == "space_suggest_batch" {
                "proposeBatch"
            } else if input
                .get("commentId")
                .and_then(Value::as_str)
                .is_some_and(|s| !s.is_empty())
            {
                "proposeWithComment"
            } else {
                "propose"
            };
            Ok(enrich(remote.call(method, input)?, &id, &remote.url))
        }
        "space_suggestion_list" | "space_suggestion_get" => {
            let id = decode(required(args, "docId")?)?;
            let status = if name == "space_suggestion_get" {
                "all"
            } else {
                args["status"].as_str().unwrap_or("all")
            };
            let mut result = remote.call("listSuggestions", json!({"id":id,"status":status}))?;
            if name == "space_suggestion_get" {
                let wanted = args["suggestionId"]
                    .as_i64()
                    .ok_or_else(|| error("INVALID_INPUT", "Invalid tool arguments"))?;
                let suggestion = result["suggestions"]
                    .as_array()
                    .and_then(|s| s.iter().find(|v| v["id"] == wanted))
                    .cloned()
                    .ok_or_else(|| error("SUGGESTION_NOT_FOUND", "Suggestion not found"))?;
                result = json!({"docId":id,"version":result["version"],"suggestion":suggestion});
            } else {
                result["reference"] = json!(reference(&id));
            }
            Ok(enrich(result, &id, &remote.url))
        }
        _ => Err(error(
            "INTERNAL",
            "This experimental tool is not implemented",
        )),
    }
}
fn tool_result(value: Result<Value, Value>) -> Value {
    let (body, failed) = match value {
        Ok(value) => (value, false),
        Err(e) => {
            let allowed = [
                "INVALID_INPUT",
                "INVALID_RANGE",
                "INVALID_CURSOR",
                "LIMIT_EXCEEDED",
                "VERSION_CONFLICT",
                "ANCHOR_STALE",
                "DOCUMENT_EXISTS",
                "DOCUMENT_NOT_FOUND",
                "COMMENT_NOT_FOUND",
                "COMMENT_BUSY",
                "COMMENT_ALREADY_PROCESSED",
                "SUGGESTION_NOT_FOUND",
                "OPERATION_ID_CONFLICT",
                "OVERLAPPING_SUGGESTION",
                "SERVICE_DRAINING",
                "UPDATE_IN_PROGRESS",
            ];
            let body = if allowed.contains(&e["code"].as_str().unwrap_or("")) {
                json!({"error":{"code":e["code"],"message":e["message"],"details":e.get("details").filter(|v|v.is_object()).cloned().unwrap_or(json!({}))}})
            } else {
                json!({"error":error("INTERNAL","CoSpace could not complete the operation.")})
            };
            (body, true)
        }
    };
    let mut result = json!({"content":[{"type":"text","text":serde_json::to_string(&body).unwrap_or_default()}]});
    if body.is_object() {
        result["structuredContent"] = body;
    }
    if failed {
        result["isError"] = json!(true);
    }
    result
}
fn main() -> Result<(), Box<dyn std::error::Error>> {
    let url = env::var("COSPACE_DESKTOP_MCP_URL")?;
    let token = env::var("COSPACE_DESKTOP_MCP_RPC_TOKEN")?;
    let version = env::var("COSPACE_DESKTOP_MCP_VERSION")?;
    let parsed = Url::parse(&url)?;
    if parsed.scheme() != "http" || !matches!(parsed.host_str(), Some("127.0.0.1" | "::1")) {
        return Err("Only loopback service endpoints are allowed".into());
    }
    let client = Client::builder()
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(Duration::from_secs(15))
        .default_headers(header::HeaderMap::new())
        .build()?;
    let remote = Arc::new(Remote { client, url, token });
    let session = uuid::Uuid::new_v4().to_string();
    remote
        .session("open", &session)
        .map_err(|e| format!("MCP session failed: {}", e["code"]))?;
    let running = Arc::new(AtomicBool::new(true));
    let bg_remote = remote.clone();
    let bg_running = running.clone();
    let bg_session = session.clone();
    let heartbeat = thread::spawn(move || {
        while bg_running.load(Ordering::Relaxed) {
            thread::park_timeout(Duration::from_secs(20));
            if bg_running.load(Ordering::Relaxed) {
                let _ = bg_remote.session("heartbeat", &bg_session);
            }
        }
    });
    let contract: Value = serde_json::from_str(include_str!("../contracts/tools.json"))?;
    let stdin = io::stdin();
    let mut stdout = io::stdout().lock();
    for line in stdin.lock().lines() {
        let line = line?;
        if line.len() > 4 * 1024 * 1024 {
            continue;
        }
        let request: Value = match serde_json::from_str(&line) {
            Ok(v) => v,
            Err(_) => continue,
        };
        let Some(id) = request.get("id").cloned() else {
            continue;
        };
        let method = request["method"].as_str().unwrap_or("");
        let response = match method {
            "initialize" => {
                let requested = request["params"]["protocolVersion"]
                    .as_str()
                    .unwrap_or("2025-06-18");
                let protocol = if matches!(
                    requested,
                    "2024-11-05" | "2025-03-26" | "2025-06-18" | "2025-11-25"
                ) {
                    requested
                } else {
                    "2025-06-18"
                };
                let instructions=format!("This CoSpace MCP server exposes tools, not MCP resources. {}\n\nThe local review UI is available at {}. When a tool returns a reviewUrl, include it as a Markdown link. The user reviews and decides every suggestion there.",contract["guidance"].as_str().unwrap_or(""),remote.url);
                json!({"jsonrpc":"2.0","id":id,"result":{"protocolVersion":protocol,"capabilities":{"tools":{"listChanged":true}},"serverInfo":{"name":"CoSpace","version":version},"instructions":instructions}})
            }
            "ping" => json!({"jsonrpc":"2.0","id":id,"result":{}}),
            "tools/list" => json!({"jsonrpc":"2.0","id":id,"result":{"tools":contract["tools"]}}),
            "tools/call" => {
                let name = request["params"]["name"].as_str().unwrap_or("");
                let args = request["params"]
                    .get("arguments")
                    .cloned()
                    .unwrap_or(json!({}));
                let definition = contract["tools"]
                    .as_array()
                    .and_then(|tools| tools.iter().find(|tool| tool["name"] == name));
                let result = match definition {
                    None => {
                        json!({"content":[{"type":"text","text":format!("MCP error -32602: Tool {name} not found")}],"isError":true})
                    }
                    Some(definition) => match validate(&definition["inputSchema"], &args) {
                        Ok(args) => tool_result(execute(&remote, name, &args)),
                        Err(()) => {
                            json!({"content":[{"type":"text","text":format!("MCP error -32602: Input validation error: Invalid arguments for tool {name}")}],"isError":true})
                        }
                    },
                };
                json!({"jsonrpc":"2.0","id":id,"result":result})
            }
            _ => {
                json!({"jsonrpc":"2.0","id":id,"error":{"code":-32601,"message":"Method not found"}})
            }
        };
        writeln!(stdout, "{}", serde_json::to_string(&response)?)?;
        stdout.flush()?;
    }
    running.store(false, Ordering::Relaxed);
    heartbeat.thread().unpark();
    let _ = heartbeat.join();
    let _ = remote.session("close", &session);
    Ok(())
}
