//! Shared helpers for the CoSpace tools.
//!
//! Argument validation stays with each tool; the reusable building blocks live
//! here: bridge invocation, document validation, reference handling, folder
//! paths, pagination, UTF-16 range reads, text search and comment shaping.
//! Keeping them separate keeps `tools.rs` readable and testable.
#![allow(clippy::result_large_err)]

use serde_json::{json, Map, Value};

use crate::bridge::{pack_kernel_arguments, Bridge};
use crate::error::{document_not_found, invalid_input, ReviewError};
use crate::json::{
    as_object, base64url_decode, base64url_encode, compact, sha256_hex, utf16_boundary, utf16_len,
    utf16_slice,
};

/// Maximum UTF-16 range returned by `space_document_read`.
pub(super) const MAX_RANGE_UNITS: usize = 100_000;

/// Schema-shaped validation failure, matching the SDK's pre-dispatch message.
pub(super) fn validation_error(tool: &str, path: &str, reason: &str) -> ReviewError {
    ReviewError::new(
        "INVALID_INPUT",
        format!("Input validation error: Invalid arguments for tool {tool}: {path}: {reason}"),
    )
}

pub(super) fn non_empty(value: Option<&Value>) -> bool {
    matches!(value, Some(Value::String(text)) if !text.is_empty())
}

pub(super) fn bounded_string(value: Option<&Value>, max: usize) -> bool {
    matches!(value, Some(Value::String(text)) if text.chars().count() <= max)
}

/// Call one kernel method through the versioned bridge envelope.
pub(super) fn invoke(
    bridge: &Bridge,
    method: &str,
    arguments: Vec<Value>,
) -> Result<Value, ReviewError> {
    bridge.call(method, pack_kernel_arguments(&arguments)?)
}

/// Decode a `space:<id>` reference, leaving bare ids untouched.
pub fn resolve_space_ref(value: &str) -> Result<String, ReviewError> {
    let Some(encoded) = value.strip_prefix("space:") else {
        return Ok(value.to_string());
    };
    percent_decode(encoded)
        .ok_or_else(|| ReviewError::new("INVALID_INPUT", "Invalid Space reference"))
}

/// Build the stable `space:<id>` reference for a document id.
pub(super) fn reference_for(value: &str) -> String {
    format!("space:{}", percent_encode(value))
}

pub(super) fn percent_decode(value: &str) -> Option<String> {
    let bytes = value.as_bytes();
    let mut output = Vec::with_capacity(bytes.len());
    let mut index = 0;
    while index < bytes.len() {
        if bytes[index] == b'%' {
            if index + 2 >= bytes.len() {
                return None;
            }
            let high = (bytes[index + 1] as char).to_digit(16)?;
            let low = (bytes[index + 2] as char).to_digit(16)?;
            output.push((high * 16 + low) as u8);
            index += 3;
        } else {
            output.push(bytes[index]);
            index += 1;
        }
    }
    String::from_utf8(output).ok()
}

pub(super) fn percent_encode(value: &str) -> String {
    let mut output = String::with_capacity(value.len());
    for byte in value.as_bytes() {
        match byte {
            b'A'..=b'Z'
            | b'a'..=b'z'
            | b'0'..=b'9'
            | b'-'
            | b'_'
            | b'.'
            | b'!'
            | b'~'
            | b'*'
            | b'\''
            | b'('
            | b')' => output.push(*byte as char),
            _ => output.push_str(&format!("%{byte:02X}")),
        }
    }
    output
}

/// Attach the stable reference to a tool result, exactly like `enrich()`.
pub(super) fn enrich(args: &Map<String, Value>, result: Value) -> Value {
    let Some(map) = result.as_object() else {
        return result;
    };
    let reference_source = map
        .get("docId")
        .and_then(Value::as_str)
        .or_else(|| args.get("docId").and_then(Value::as_str))
        .or_else(|| map.get("id").and_then(Value::as_str))
        .or_else(|| args.get("id").and_then(Value::as_str));
    let Some(reference_source) = reference_source else {
        return result;
    };
    let Ok(doc_id) = resolve_space_ref(reference_source) else {
        return result;
    };
    if doc_id.is_empty() {
        return result;
    }
    let existing = map.get("reference").and_then(Value::as_str);
    let reference = match existing {
        Some(value) if !value.is_empty() => value.to_string(),
        _ => reference_for(&doc_id),
    };
    let mut enriched = map.clone();
    enriched.insert("reference".to_string(), Value::String(reference));
    Value::Object(enriched)
}

pub(super) fn document_version(document: &Value) -> Option<u64> {
    document.get("version").and_then(Value::as_u64)
}

/// Validate a document payload, distinguishing "missing" from "malformed".
pub(super) fn validate_document(raw: Value) -> Result<Value, ReviewError> {
    if raw.is_null() {
        return Err(document_not_found());
    }
    let Some(map) = raw.as_object() else {
        return Err(ReviewError::new(
            "INVALID_RESPONSE",
            "Invalid review document",
        ));
    };
    let shaped = map.get("id").and_then(Value::as_str).is_some()
        && map.get("title").and_then(Value::as_str).is_some()
        && map.get("content").and_then(Value::as_str).is_some()
        && map.get("version").and_then(Value::as_u64).is_some()
        && map.get("suggestions").and_then(Value::as_array).is_some()
        && map.get("comments").and_then(Value::as_array).is_some();
    if !shaped {
        return Err(ReviewError::new(
            "INVALID_RESPONSE",
            "Invalid review document",
        ));
    }
    Ok(raw)
}

/// Read one document, optionally insisting on a version.
pub(super) fn read_target(
    bridge: &Bridge,
    raw_id: &str,
    requested_version: Option<u64>,
) -> Result<Value, ReviewError> {
    let resolved = resolve_space_ref(raw_id)?;
    let raw = invoke(bridge, "readReviewDocument", vec![Value::String(resolved)])?;
    let document = validate_document(raw)?;
    if let Some(version) = requested_version {
        let current = document_version(&document).unwrap_or_default();
        if current != version {
            return Err(ReviewError::with_details(
                "VERSION_CONFLICT",
                "Document changed; read it again",
                json!({ "currentVersion": current }),
            )
            .in_domain("core"));
        }
    }
    Ok(document)
}

pub(super) struct FolderRow {
    pub(super) id: String,
    pub(super) parent_id: Option<String>,
    pub(super) name: String,
}

pub(super) struct FolderPathRow {
    pub(super) id: String,
    pub(super) path: String,
}

pub(super) struct FolderSnapshot {
    pub(super) tree_revision: u64,
    pub(super) paths: Vec<FolderPathRow>,
}

/// Read the tree snapshot and flatten folder paths.
pub(super) fn read_folder_snapshot(bridge: &Bridge) -> Result<FolderSnapshot, ReviewError> {
    let raw = invoke(bridge, "getTreeSnapshot", vec![])?;
    let Some(map) = as_object(&raw) else {
        return Err(invalid_input());
    };
    let Some(tree_revision) = map.get("treeRevision").and_then(Value::as_u64) else {
        return Err(invalid_input());
    };
    let Some(nodes) = map.get("nodes").and_then(Value::as_array) else {
        return Err(invalid_input());
    };
    let mut folders = Vec::new();
    for node in nodes {
        let Some(node) = as_object(node) else {
            return Err(invalid_input());
        };
        if node.get("kind").and_then(Value::as_str) != Some("folder") {
            continue;
        }
        let (Some(id), Some(name)) = (
            node.get("id").and_then(Value::as_str),
            node.get("name").and_then(Value::as_str),
        ) else {
            return Err(invalid_input());
        };
        let parent_id = match node.get("parentId") {
            Some(Value::String(value)) => Some(value.clone()),
            _ => None,
        };
        folders.push(FolderRow {
            id: id.to_string(),
            parent_id,
            name: name.to_string(),
        });
    }
    let paths = folder_path_rows(&folders);
    Ok(FolderSnapshot {
        tree_revision,
        paths,
    })
}

/// Build full folder paths from flat nodes, skipping malformed chains.
pub(super) fn folder_path_rows(folders: &[FolderRow]) -> Vec<FolderPathRow> {
    use std::collections::HashMap;
    let by_id: HashMap<&str, &FolderRow> = folders
        .iter()
        .map(|folder| (folder.id.as_str(), folder))
        .collect();
    let mut rows = Vec::new();
    for folder in folders {
        let mut names: Vec<&str> = Vec::new();
        let mut seen = Vec::new();
        let mut current = Some(folder);
        let mut valid = true;
        while let Some(node) = current {
            if seen.contains(&node.id.as_str()) {
                valid = false;
                break;
            }
            seen.push(node.id.as_str());
            names.insert(0, node.name.as_str());
            match node.parent_id.as_deref() {
                None => break,
                Some(parent_id) => match by_id.get(parent_id) {
                    Some(parent) => current = Some(parent),
                    None => {
                        valid = false;
                        break;
                    }
                },
            }
        }
        if valid {
            rows.push(FolderPathRow {
                id: folder.id.clone(),
                path: names.join("/"),
            });
        }
    }
    rows.sort_by(|left, right| left.path.cmp(&right.path));
    rows
}

/// Split a slash-separated folder path; `None` means malformed.
pub(super) fn folder_path_segments(value: &str) -> Option<Vec<String>> {
    let trimmed = value.trim();
    if trimmed.is_empty() || trimmed == "/" {
        return Some(Vec::new());
    }
    let stripped = trimmed.trim_matches('/');
    if stripped.is_empty() {
        return Some(Vec::new());
    }
    let segments: Vec<String> = stripped
        .split('/')
        .map(|part| part.trim().to_string())
        .collect();
    if segments
        .iter()
        .any(|segment| segment.is_empty() || segment == "." || segment == "..")
    {
        return None;
    }
    Some(segments)
}

pub(super) struct Page {
    pub(super) items: Vec<Value>,
    pub(super) next_cursor: Option<String>,
}

/// Page through a stable list using the reference fingerprint cursor.
pub(super) fn page(
    items: &[Value],
    limit: u64,
    cursor: Option<&str>,
    identity: Value,
) -> Result<Page, ReviewError> {
    let fingerprint = sha256_hex(compact(&identity).as_bytes());
    let mut offset = 0usize;
    if let Some(cursor) = cursor.filter(|value| !value.is_empty()) {
        let state = base64url_decode(cursor)
            .and_then(|bytes| serde_json::from_slice::<Value>(&bytes).ok())
            .ok_or_else(|| ReviewError::new("INVALID_CURSOR", "Invalid pagination cursor"))?;
        let Some(state) = as_object(&state) else {
            return Err(ReviewError::new(
                "INVALID_CURSOR",
                "Invalid pagination cursor",
            ));
        };
        if state.get("fingerprint").and_then(Value::as_str) != Some(fingerprint.as_str()) {
            return Err(ReviewError::new(
                "INVALID_CURSOR",
                "Pagination cursor is stale or invalid",
            ));
        }
        let parsed = state
            .get("offset")
            .and_then(Value::as_u64)
            .and_then(|value| usize::try_from(value).ok())
            .filter(|value| *value <= items.len());
        match parsed {
            Some(value) => offset = value,
            None => {
                return Err(ReviewError::new(
                    "INVALID_CURSOR",
                    "Pagination cursor is stale or invalid",
                ))
            }
        }
    }
    let end = offset.saturating_add(limit as usize).min(items.len());
    let page_items = items[offset..end].to_vec();
    let next = end;
    let next_cursor = if next < items.len() {
        Some(base64url_encode(
            format!("{{\"fingerprint\":\"{fingerprint}\",\"offset\":{next}}}").as_bytes(),
        ))
    } else {
        None
    };
    Ok(Page {
        items: page_items,
        next_cursor,
    })
}

pub(super) fn with_page(mut result: Map<String, Value>, page: Page) -> Map<String, Value> {
    result.insert("items".to_string(), Value::Array(page.items));
    if let Some(next) = page.next_cursor {
        result.insert("nextCursor".to_string(), Value::String(next));
    }
    result
}

pub(super) fn read_range(content: &str, from: u64, to: u64) -> Result<String, ReviewError> {
    let length = utf16_len(content);
    let invalid = || ReviewError::with_details("INVALID_RANGE", "Invalid UTF-16 range", json!({}));
    let from = usize::try_from(from).map_err(|_| invalid())?;
    let to = usize::try_from(to).map_err(|_| invalid())?;
    if to < from || to > length || !utf16_boundary(content, from) || !utf16_boundary(content, to) {
        return Err(invalid());
    }
    if to - from > MAX_RANGE_UNITS {
        return Err(ReviewError::with_details(
            "LIMIT_EXCEEDED",
            "Range exceeds 100000 UTF-16 code units",
            json!({}),
        ));
    }
    utf16_slice(content, from, to)
        .ok_or_else(|| ReviewError::new("INVALID_RANGE", "Invalid UTF-16 range"))
}

pub(super) struct MatchRow {
    pub(super) from: usize,
    pub(super) to: usize,
    pub(super) text: String,
    pub(super) context_from: usize,
    pub(super) context_to: usize,
    pub(super) context: String,
}

/// Find literal, non-overlapping matches with bounded context.
pub(super) fn find_matches(
    content: &str,
    query: &str,
    case_sensitive: bool,
    limit: u64,
    cursor: usize,
) -> (Vec<MatchRow>, Option<usize>) {
    let Some(byte_cursor) = crate::json::utf16_to_byte(content, cursor) else {
        return (Vec::new(), None);
    };
    let mut pattern = String::new();
    if !case_sensitive {
        pattern.push_str("(?i)");
    }
    pattern.push_str(&regex::escape(query));
    let Ok(expression) = regex::Regex::new(&pattern) else {
        return (Vec::new(), None);
    };
    let mut rows = Vec::new();
    let mut next_cursor = None;
    for found in expression.find_iter(&content[byte_cursor..]) {
        let start = byte_cursor + found.start();
        let end = byte_cursor + found.end();
        let from = crate::json::byte_to_utf16(content, start);
        let to = crate::json::byte_to_utf16(content, end);
        let mut context_from = from.saturating_sub(80);
        let mut context_to = (to + 80).min(utf16_len(content));
        if !utf16_boundary(content, context_from) {
            context_from -= 1;
        }
        if !utf16_boundary(content, context_to) {
            context_to += 1;
        }
        let context = utf16_slice(content, context_from, context_to).unwrap_or_default();
        rows.push(MatchRow {
            from,
            to,
            text: found.as_str().to_string(),
            context_from,
            context_to,
            context,
        });
        if rows.len() as u64 >= limit {
            next_cursor = Some(to);
            break;
        }
    }
    (rows, next_cursor)
}

pub(super) fn agent_comment(value: &Value) -> Result<Value, ReviewError> {
    let Some(comment) = as_object(value) else {
        return Err(invalid_input());
    };
    let Some(id) = comment.get("id").and_then(Value::as_str) else {
        return Err(invalid_input());
    };
    let anchor = comment.get("anchor").cloned().unwrap_or(Value::Null);
    let resolved = matches!(comment.get("resolved"), Some(Value::Object(_)));
    let stale = comment
        .get("stale")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let mut shaped = Map::new();
    shaped.insert("id".to_string(), Value::String(id.to_string()));
    shaped.insert(
        "docId".to_string(),
        Value::String(
            comment
                .get("docId")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_string(),
        ),
    );
    shaped.insert(
        "quote".to_string(),
        Value::String(
            comment
                .get("quote")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_string(),
        ),
    );
    shaped.insert(
        "body".to_string(),
        Value::String(
            comment
                .get("body")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_string(),
        ),
    );
    shaped.insert("anchor".to_string(), anchor);
    shaped.insert("resolved".to_string(), Value::Bool(resolved));
    shaped.insert(
        "status".to_string(),
        Value::String(
            comment
                .get("status")
                .and_then(Value::as_str)
                .unwrap_or("unknown")
                .to_string(),
        ),
    );
    shaped.insert("stale".to_string(), Value::Bool(stale));
    Ok(Value::Object(shaped))
}

/// Read the collaboration instructions for a document.
pub(super) fn read_preferences(
    bridge: &Bridge,
    doc_id: &str,
) -> Result<Option<Value>, ReviewError> {
    let global = invoke(
        bridge,
        "readInstructions",
        vec![Value::String("global".into())],
    )?;
    let document = if doc_id.is_empty() {
        Value::Null
    } else {
        invoke(
            bridge,
            "readInstructions",
            vec![
                Value::String("document".into()),
                Value::String(doc_id.to_string()),
            ],
        )?
    };
    let global = as_object(&global).cloned();
    let document = as_object(&document).cloned();
    let mut parts: Vec<String> = Vec::new();
    if let Some(content) = global
        .as_ref()
        .and_then(|map| map.get("content"))
        .and_then(Value::as_str)
    {
        if !content.is_empty() {
            parts.push(content.to_string());
        }
    }
    if let Some(content) = document
        .as_ref()
        .and_then(|map| map.get("content"))
        .and_then(Value::as_str)
    {
        if !content.is_empty() {
            parts.push(content.to_string());
        }
    }
    Ok(Some(json!({ "instructions": parts.join("\n\n") })))
}
