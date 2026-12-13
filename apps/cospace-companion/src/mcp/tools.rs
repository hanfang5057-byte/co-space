//! The eight CoSpace tools, ported from `packages/transport-mcp/handlers.ts`.
//!
//! Every business decision stays in the browser extension: these functions
//! validate arguments, translate them into the kernel calls the reference
//! implementation makes, and shape the result the Agent sees. The tool list and
//! JSON Schemas come from the captured catalog, so the contract is generated
//! rather than retyped. Shared helpers live in [`support`].
#![allow(clippy::result_large_err)]

mod support;

use serde_json::{json, Map, Value};

use crate::bridge::Bridge;
use crate::error::{document_not_found, invalid_input, suggestion_not_found, ReviewError};
use crate::json::{
    as_object, base64url_decode, base64url_encode, compact, optional_bool, optional_string,
    optional_u64, required_string, required_u64, sha256_hex, string_array, utf16_len,
};
use support::{
    agent_comment, bounded_string, document_version, enrich, find_matches, folder_path_segments,
    invoke, non_empty, page, read_folder_snapshot, read_preferences, read_range, read_target,
    reference_for, resolve_space_ref, validation_error, with_page, FolderPathRow,
};

/// Decision statuses accepted by `space_suggestion_list`.
const STATUSES: [&str; 5] = ["all", "pending", "accepted", "rejected", "conflicted"];

/// Default page size for paginated tools.
const DEFAULT_LIMIT: u64 = 50;

/// Execute one tool call and return the enriched result payload.
///
/// Tool-level failures are returned as `Err`; the MCP layer turns them into the
/// public error envelope the reference server produces.
///
/// # Errors
///
/// Returns `INVALID_INPUT` for argument or schema violations, the kernel's own
/// code when the extension rejects the call (for example `VERSION_CONFLICT` or
/// `FOLDER_NOT_FOUND`), and the bridge codes from [`crate::bridge::Bridge::call`]
/// when the browser is unreachable.
pub fn call_tool(
    bridge: &Bridge,
    name: &str,
    arguments: Option<&Value>,
    default_author: Option<&str>,
) -> Result<Value, ReviewError> {
    let args = match arguments {
        None | Some(Value::Null) => Map::new(),
        Some(Value::Object(map)) => map.clone(),
        Some(_) => return Err(invalid_input()),
    };
    let mut result = match name {
        "space_document_create" => document_create(bridge, &args),
        "space_document_read" => document_read(bridge, &args),
        "space_document_find" => document_find(bridge, &args),
        "space_folder_list" => folder_list(bridge, &args),
        "space_comment_list" => comment_list(bridge, &args),
        "space_suggest" => suggest(bridge, &args, default_author),
        "space_suggestion_list" => suggestion_list(bridge, &args),
        "space_suggest_batch" => suggest_batch(bridge, &args, default_author),
        _ => Err(ReviewError::new(
            "METHOD_NOT_FOUND",
            format!("Tool {name} not found"),
        )),
    }?;
    if let Some(document) = preview_document(name, &args, &result) {
        let url = bridge.call_with_timeout(
            crate::preview::ISSUE_METHOD,
            json!({ "docId": document }),
            std::time::Duration::from_millis(500),
        );
        if let (Some(result), Ok(Value::String(url))) = (result.as_object_mut(), url) {
            if crate::preview::valid_url(&url) {
                result.insert("reviewUrl".into(), Value::String(url));
            }
        }
    }
    Ok(result)
}

fn preview_document(name: &str, args: &Map<String, Value>, result: &Value) -> Option<String> {
    let doc = match name {
        "space_document_create" => result.get("id"),
        "space_document_read" => args.get("id"),
        "space_suggest" => args.get("docId"),
        "space_suggest_batch" => {
            result
                .get("results")?
                .as_array()?
                .iter()
                .any(|item| item.get("success").and_then(Value::as_bool) == Some(true))
                .then_some(())?;
            args.get("docId")
        }
        _ => None,
    }?;
    resolve_space_ref(doc.as_str()?)
        .ok()
        .filter(|id| !id.is_empty())
}

/// Whether one value can be persisted as an author label.
///
/// The known vocabulary is a display concern: an unknown label is kept verbatim
/// and rendered as written, so a third-party Agent stays identifiable without a
/// new release.
fn valid_author_label(value: &str) -> bool {
    crate::label::valid(value)
}

/// The author to persist: an explicit value wins, otherwise the session identity.
fn resolve_author(explicit: Option<String>, default: Option<&str>) -> Option<String> {
    match explicit.filter(|value| !value.is_empty()) {
        Some(value) => Some(value),
        None => default.map(str::to_string),
    }
}

/// Enforce the JSON Schema constraints the reference SDK applies before calling
/// into a tool body. Only the constraints that change behaviour are repeated.
fn validate_schema(tool: &str, args: &Map<String, Value>) -> Result<(), ReviewError> {
    if tool == "space_document_read" && !non_empty(args.get("id")) {
        return Err(validation_error(
            tool,
            "id",
            "Too small: expected string to have >=1 characters",
        ));
    }
    if matches!(
        tool,
        "space_document_find"
            | "space_comment_list"
            | "space_suggest"
            | "space_suggestion_list"
            | "space_suggest_batch"
    ) && !matches!(args.get("docId"), Some(Value::String(text)) if !text.is_empty() && text.chars().count() <= 200)
    {
        return Err(validation_error(
            tool,
            "docId",
            "Too small: expected string to have >=1 characters",
        ));
    }
    if let Some(limit) = args.get("limit") {
        match limit.as_u64() {
            Some(value) if (1..=100).contains(&value) => {}
            _ => {
                return Err(validation_error(
                    tool,
                    "limit",
                    "expected an integer between 1 and 100",
                ))
            }
        }
    }
    if let Some(cursor) = args.get("cursor") {
        if !bounded_string(Some(cursor), 1000) {
            return Err(validation_error(
                tool,
                "cursor",
                "expected a string of at most 1000",
            ));
        }
    }
    if tool == "space_document_find"
        && !matches!(args.get("query"), Some(Value::String(text)) if !text.is_empty() && text.chars().count() <= 1000)
    {
        return Err(validation_error(
            tool,
            "query",
            "expected a non-empty string of at most 1000 characters",
        ));
    }
    if tool == "space_document_create" {
        if let Some(path) = args.get("path") {
            if !bounded_string(Some(path), 1000) {
                return Err(validation_error(
                    tool,
                    "path",
                    "expected a string of at most 1000 characters",
                ));
            }
        }
    }
    if tool == "space_comment_list" {
        if let Some(ids) = args.get("commentIds") {
            match ids.as_array() {
                Some(items) if items.len() <= 100 => {}
                _ => {
                    return Err(validation_error(
                        tool,
                        "commentIds",
                        "expected an array of at most 100 strings",
                    ))
                }
            }
        }
        if let Some(status) = args.get("status") {
            if !bounded_string(Some(status), 40) {
                return Err(validation_error(
                    tool,
                    "status",
                    "expected a string of at most 40 characters",
                ));
            }
        }
    }
    if tool == "space_suggestion_list" {
        if let Some(status) = args.get("status") {
            match status.as_str() {
                Some(text) if STATUSES.contains(&text) => {}
                _ => return Err(invalid_input()),
            }
        }
    }
    if tool == "space_suggest" {
        for key in ["from", "to"] {
            if args.get(key).and_then(Value::as_u64).is_none() {
                return Err(validation_error(
                    tool,
                    key,
                    "expected a non-negative integer",
                ));
            }
        }
        if let Some(explanation) = args.get("explanation") {
            if !bounded_string(Some(explanation), 200) {
                return Err(validation_error(
                    tool,
                    "explanation",
                    "expected a string of at most 200 characters",
                ));
            }
        }
        if let Some(author) = args.get("author") {
            match author.as_str() {
                Some(text) if valid_author_label(text) => {}
                _ => return Err(invalid_input()),
            }
        }
    }
    if tool == "space_suggest_batch" {
        match args.get("suggestions") {
            Some(Value::Array(items)) if (1..=50).contains(&items.len()) => {}
            _ => {
                return Err(validation_error(
                    tool,
                    "suggestions",
                    "expected an array of 1 to 50 items",
                ))
            }
        }
    }
    Ok(())
}

fn document_create(bridge: &Bridge, args: &Map<String, Value>) -> Result<Value, ReviewError> {
    validate_schema("space_document_create", args)?;
    let path_value = optional_string(args, "path")?;
    let parent_id_value = optional_string(args, "parentId")?;
    if path_value.is_some() && parent_id_value.is_some() {
        return Err(invalid_input());
    }
    let mut parent_id: Option<String> = None;
    let mut path: Option<String> = None;
    let mut base_tree_revision: Option<u64> = None;
    if let Some(requested_path) = path_value {
        let segments = folder_path_segments(&requested_path).ok_or_else(invalid_input)?;
        if !segments.is_empty() {
            let target = segments.join("/");
            let snapshot = read_folder_snapshot(bridge)?;
            let matches: Vec<&FolderPathRow> = snapshot
                .paths
                .iter()
                .filter(|row| row.path == target)
                .collect();
            if matches.is_empty() {
                return Err(ReviewError::with_details(
                    "FOLDER_NOT_FOUND",
                    format!("Folder not found: {target}"),
                    json!({ "path": target }),
                )
                .in_domain("core"));
            }
            if matches.len() > 1 {
                let candidates: Vec<Value> = matches
                    .iter()
                    .map(|row| Value::String(row.id.clone()))
                    .collect();
                return Err(ReviewError::with_details(
                    "FOLDER_AMBIGUOUS",
                    format!("Folder path is ambiguous: {target}"),
                    json!({ "path": target, "candidates": candidates }),
                )
                .in_domain("core"));
            }
            let matched = matches[0];
            parent_id = Some(matched.id.clone());
            path = Some(matched.path.clone());
            base_tree_revision = Some(snapshot.tree_revision);
        }
    } else if let Some(requested_parent) = parent_id_value {
        let snapshot = read_folder_snapshot(bridge)?;
        let matched = snapshot.paths.iter().find(|row| row.id == requested_parent);
        let Some(matched) = matched else {
            return Err(ReviewError::with_details(
                "FOLDER_NOT_FOUND",
                "Parent folder was not found",
                json!({ "parentId": requested_parent }),
            )
            .in_domain("core"));
        };
        parent_id = Some(matched.id.clone());
        path = Some(matched.path.clone());
        base_tree_revision = Some(snapshot.tree_revision);
    }
    let content = required_string(args, "text")?;
    let operation_id = optional_string(args, "operationId")?
        .filter(|value| !value.is_empty())
        .unwrap_or_else(crate::ids::create_id);
    let mut input = Map::new();
    input.insert("content".to_string(), Value::String(content));
    input.insert("operationId".to_string(), Value::String(operation_id));
    if let Some(parent_id) = &parent_id {
        input.insert("parentId".to_string(), Value::String(parent_id.clone()));
    }
    if let Some(revision) = base_tree_revision {
        input.insert(
            "baseTreeRevision".to_string(),
            Value::Number(revision.into()),
        );
    }
    let raw = invoke(bridge, "createDocument", vec![Value::Object(input)])?;
    let Some(map) = as_object(&raw) else {
        return Err(ReviewError::new(
            "INVALID_RESPONSE",
            "Invalid review document",
        ));
    };
    let Some(id) = map.get("id").and_then(Value::as_str) else {
        return Err(ReviewError::new(
            "INVALID_RESPONSE",
            "Invalid review document",
        ));
    };
    if map.get("version").and_then(Value::as_u64).is_none() {
        return Err(ReviewError::new(
            "INVALID_RESPONSE",
            "Invalid review document",
        ));
    }
    let mut result = map.clone();
    result.insert("reference".to_string(), Value::String(reference_for(id)));
    result.insert("path".to_string(), path.map_or(Value::Null, Value::String));
    result.insert(
        "parentId".to_string(),
        parent_id.map_or(Value::Null, Value::String),
    );
    Ok(enrich(args, Value::Object(result)))
}

fn document_read(bridge: &Bridge, args: &Map<String, Value>) -> Result<Value, ReviewError> {
    validate_schema("space_document_read", args)?;
    let raw_id = required_string(args, "id")?;
    let from = optional_u64(args, "from")?;
    let to = optional_u64(args, "to")?;
    if from.is_some() != to.is_some() {
        return Err(invalid_input());
    }
    let requested_version = optional_u64(args, "version")?;
    if from.is_some() && requested_version.is_none() {
        return Err(invalid_input());
    }
    let document = read_target(bridge, &raw_id, requested_version)?;
    let doc_id = resolve_space_ref(&raw_id)?;
    let version = document_version(&document).unwrap_or_default();
    if let (Some(from), Some(to)) = (from, to) {
        let Some(content) = document.get("content").and_then(Value::as_str) else {
            return Err(ReviewError::new(
                "INVALID_RESPONSE",
                "Invalid review document",
            ));
        };
        let mut result = Map::new();
        result.insert("docId".to_string(), Value::String(doc_id));
        result.insert("version".to_string(), Value::Number(version.into()));
        result.insert("from".to_string(), Value::Number(from.into()));
        result.insert("to".to_string(), Value::Number(to.into()));
        result.insert(
            "content".to_string(),
            Value::String(read_range(content, from, to)?),
        );
        return Ok(enrich(args, Value::Object(result)));
    }
    let preferences = read_preferences(bridge, &doc_id)?;
    let Some(map) = document.as_object() else {
        return Err(ReviewError::new(
            "INVALID_RESPONSE",
            "Invalid review document",
        ));
    };
    let mut result = map.clone();
    let comments = map
        .get("comments")
        .and_then(Value::as_array)
        .map(|items| {
            items
                .iter()
                .map(agent_comment)
                .collect::<Result<Vec<_>, _>>()
        })
        .transpose()?
        .unwrap_or_default();
    result.insert("comments".to_string(), Value::Array(comments));
    result.insert(
        "collaboration".to_string(),
        preferences.unwrap_or(Value::Null),
    );
    Ok(enrich(args, Value::Object(result)))
}

fn document_find(bridge: &Bridge, args: &Map<String, Value>) -> Result<Value, ReviewError> {
    validate_schema("space_document_find", args)?;
    let raw_doc_id = required_string(args, "docId")?;
    let version = required_u64(args, "version")?;
    let document = read_target(bridge, &raw_doc_id, Some(version))?;
    let doc_id = resolve_space_ref(&raw_doc_id)?;
    let limit = optional_u64(args, "limit")?.unwrap_or(DEFAULT_LIMIT);
    if !(1..=100).contains(&limit) {
        return Err(validation_error(
            "space_document_find",
            "limit",
            "expected an integer between 1 and 100",
        ));
    }
    let query = required_string(args, "query")?;
    let case_sensitive = optional_bool(args, "caseSensitive")?;
    let cursor = optional_string(args, "cursor")?;
    let fingerprint =
        sha256_hex(compact(&json!([doc_id, version, query, case_sensitive])).as_bytes());
    let Some(content) = document.get("content").and_then(Value::as_str) else {
        return Err(ReviewError::new(
            "INVALID_RESPONSE",
            "Invalid review document",
        ));
    };
    let mut search_cursor = 0;
    if let Some(cursor) = cursor.filter(|value| !value.is_empty()) {
        let state = base64url_decode(&cursor)
            .and_then(|bytes| serde_json::from_slice::<Value>(&bytes).ok())
            .ok_or_else(|| ReviewError::new("INVALID_CURSOR", "Invalid cursor"))?;
        let Some(state) = as_object(&state) else {
            return Err(ReviewError::new("INVALID_CURSOR", "Invalid cursor"));
        };
        let offset = state
            .get("offset")
            .and_then(Value::as_u64)
            .and_then(|value| usize::try_from(value).ok())
            .filter(|value| *value <= utf16_len(content));
        if state.get("fingerprint").and_then(Value::as_str) != Some(fingerprint.as_str()) {
            return Err(ReviewError::new("INVALID_CURSOR", "Invalid cursor"));
        }
        search_cursor =
            offset.ok_or_else(|| ReviewError::new("INVALID_CURSOR", "Invalid cursor"))?;
    }
    let (rows, next_cursor) = find_matches(
        content,
        &query,
        case_sensitive.unwrap_or(true),
        limit,
        search_cursor,
    );
    let items: Vec<Value> = rows
        .into_iter()
        .map(|row| {
            json!({
                "from": row.from,
                "to": row.to,
                "text": row.text,
                "contextFrom": row.context_from,
                "contextTo": row.context_to,
                "context": row.context,
            })
        })
        .collect();
    let mut result = Map::new();
    result.insert("docId".to_string(), Value::String(doc_id));
    result.insert("version".to_string(), Value::Number(version.into()));
    result.insert("items".to_string(), Value::Array(items));
    if let Some(next_cursor) = next_cursor {
        result.insert(
            "nextCursor".to_string(),
            Value::String(base64url_encode(
                format!("{{\"fingerprint\":\"{fingerprint}\",\"offset\":{next_cursor}}}")
                    .as_bytes(),
            )),
        );
    }
    Ok(enrich(args, Value::Object(result)))
}

fn folder_list(bridge: &Bridge, args: &Map<String, Value>) -> Result<Value, ReviewError> {
    validate_schema("space_folder_list", args)?;
    let snapshot = read_folder_snapshot(bridge)?;
    let limit = optional_u64(args, "limit")?.unwrap_or(DEFAULT_LIMIT);
    let cursor = optional_string(args, "cursor")?;
    let items: Vec<Value> = snapshot
        .paths
        .iter()
        .map(|row| json!({ "id": row.id, "path": row.path }))
        .collect();
    let identity = json!([snapshot.tree_revision, items]);
    let page = page(&items, limit, cursor.as_deref(), identity)?;
    let mut result = Map::new();
    result.insert(
        "treeRevision".to_string(),
        Value::Number(snapshot.tree_revision.into()),
    );
    Ok(enrich(args, Value::Object(with_page(result, page))))
}

fn comment_list(bridge: &Bridge, args: &Map<String, Value>) -> Result<Value, ReviewError> {
    validate_schema("space_comment_list", args)?;
    let raw_doc_id = required_string(args, "docId")?;
    let document = read_target(bridge, &raw_doc_id, None)?;
    let ids = string_array(args.get("commentIds"))?;
    let comment_status = optional_string(args, "status")?;
    let Some(raw_comments) = document.get("comments").and_then(Value::as_array) else {
        return Err(ReviewError::new(
            "INVALID_RESPONSE",
            "Invalid review document",
        ));
    };
    let mut comments = Vec::new();
    for item in raw_comments {
        let comment = agent_comment(item)?;
        let Some(map) = comment.as_object() else {
            continue;
        };
        let id = map.get("id").and_then(Value::as_str).unwrap_or_default();
        let status = map
            .get("status")
            .and_then(Value::as_str)
            .unwrap_or_default();
        let id_matches = ids
            .as_ref()
            .is_none_or(|wanted| wanted.iter().any(|value| value == id));
        let status_matches = comment_status
            .as_ref()
            .is_none_or(|wanted| wanted == status);
        if id_matches && status_matches {
            comments.push(comment);
        }
    }
    let total = comments.len();
    let pending = comments
        .iter()
        .filter(|comment| comment.get("status").and_then(Value::as_str) == Some("pending"))
        .count();
    let limit = optional_u64(args, "limit")?.unwrap_or(DEFAULT_LIMIT);
    let cursor = optional_string(args, "cursor")?;
    let identity = json!([raw_doc_id, ids, comment_status, comments,]);
    let page = page(&comments, limit, cursor.as_deref(), identity)?;
    let mut result = Map::new();
    result.insert(
        "docId".to_string(),
        Value::String(resolve_space_ref(&raw_doc_id)?),
    );
    result.insert(
        "version".to_string(),
        Value::Number(document_version(&document).unwrap_or_default().into()),
    );
    result.insert("total".to_string(), Value::Number(total.into()));
    result.insert("pending".to_string(), Value::Number(pending.into()));
    Ok(enrich(args, Value::Object(with_page(result, page))))
}

fn suggest(
    bridge: &Bridge,
    args: &Map<String, Value>,
    default_author: Option<&str>,
) -> Result<Value, ReviewError> {
    validate_schema("space_suggest", args)?;
    let target = resolve_space_ref(&required_string(args, "docId")?)?;
    let comment_id = optional_string(args, "commentId")?;
    let author = resolve_author(optional_string(args, "author")?, default_author);
    let explanation = optional_string(args, "explanation")?;
    let mut input = Map::new();
    input.insert("docId".to_string(), Value::String(target));
    input.insert(
        "baseVersion".to_string(),
        Value::Number(required_u64(args, "baseVersion")?.into()),
    );
    input.insert(
        "from".to_string(),
        Value::Number(required_u64(args, "from")?.into()),
    );
    input.insert(
        "to".to_string(),
        Value::Number(required_u64(args, "to")?.into()),
    );
    input.insert(
        "expected".to_string(),
        Value::String(required_any_string(args, "expected")?),
    );
    input.insert(
        "replacement".to_string(),
        Value::String(required_any_string(args, "replacement")?),
    );
    input.insert(
        "operationId".to_string(),
        Value::String(
            optional_string(args, "operationId")?
                .filter(|value| !value.is_empty())
                .unwrap_or_else(crate::ids::create_id),
        ),
    );
    if let Some(author) = author {
        input.insert("author".to_string(), Value::String(author));
    }
    if let Some(explanation) = explanation.filter(|value| !value.is_empty()) {
        input.insert("explanation".to_string(), Value::String(explanation));
    }
    let result = match comment_id {
        Some(comment_id) => {
            input.insert("commentId".to_string(), Value::String(comment_id));
            invoke(bridge, "proposeWithComment", vec![Value::Object(input)])?
        }
        None => invoke(bridge, "propose", vec![Value::Object(input)])?,
    };
    Ok(enrich(args, result))
}

/// Read a string that may legitimately be empty.
fn required_any_string(args: &Map<String, Value>, key: &str) -> Result<String, ReviewError> {
    match args.get(key) {
        Some(Value::String(text)) => Ok(text.clone()),
        _ => Err(invalid_input()),
    }
}

fn suggestion_list(bridge: &Bridge, args: &Map<String, Value>) -> Result<Value, ReviewError> {
    validate_schema("space_suggestion_list", args)?;
    let status = optional_string(args, "status")?.unwrap_or_else(|| "all".to_string());
    if !STATUSES.contains(&status.as_str()) {
        return Err(invalid_input());
    }
    let target = resolve_space_ref(&required_string(args, "docId")?)?;
    let result = invoke(
        bridge,
        "listSuggestions",
        vec![Value::String(target), Value::String(status)],
    )?;
    if result.is_null() {
        return Err(document_not_found());
    }
    let Some(map) = as_object(&result) else {
        return Err(invalid_input());
    };
    let Some(id) = map.get("id").and_then(Value::as_str) else {
        return Err(invalid_input());
    };
    let Some(suggestions) = map.get("suggestions").and_then(Value::as_array) else {
        return Err(invalid_input());
    };
    let wanted = args.get("suggestionId");
    let filtered: Vec<Value> = match wanted {
        None | Some(Value::Null) => suggestions.clone(),
        Some(value) => {
            let wanted_text = match value {
                Value::String(text) => text.clone(),
                Value::Number(number) => number.to_string(),
                _ => return Err(invalid_input()),
            };
            suggestions
                .iter()
                .filter(|item| {
                    item.get("id").is_some_and(|id| match id {
                        Value::String(text) => text == &wanted_text,
                        Value::Number(number) => number.to_string() == wanted_text,
                        _ => false,
                    })
                })
                .cloned()
                .collect()
        }
    };
    if wanted.is_some() && filtered.is_empty() {
        return Err(suggestion_not_found());
    }
    let mut shaped = map.clone();
    shaped.insert("suggestions".to_string(), Value::Array(filtered));
    shaped.insert("reference".to_string(), Value::String(reference_for(id)));
    Ok(Value::Object(shaped))
}

fn suggest_batch(
    bridge: &Bridge,
    args: &Map<String, Value>,
    default_author: Option<&str>,
) -> Result<Value, ReviewError> {
    validate_schema("space_suggest_batch", args)?;
    let target = resolve_space_ref(&required_string(args, "docId")?)?;
    let Some(items) = args.get("suggestions").and_then(Value::as_array) else {
        return Err(invalid_input());
    };
    let mut suggestions = Vec::with_capacity(items.len());
    for item in items {
        let Some(map) = as_object(item) else {
            return Err(invalid_input());
        };
        const ALLOWED: [&str; 7] = [
            "operationId",
            "from",
            "to",
            "expected",
            "replacement",
            "explanation",
            "author",
        ];
        if map.keys().any(|key| !ALLOWED.contains(&key.as_str())) {
            return Err(invalid_input());
        }
        let mut shaped = Map::new();
        shaped.insert(
            "operationId".to_string(),
            Value::String(
                optional_string(map, "operationId")?
                    .filter(|value| !value.is_empty())
                    .unwrap_or_else(crate::ids::create_id),
            ),
        );
        shaped.insert(
            "from".to_string(),
            Value::Number(required_u64(map, "from")?.into()),
        );
        shaped.insert(
            "to".to_string(),
            Value::Number(required_u64(map, "to")?.into()),
        );
        let expected = required_any_string(map, "expected")?;
        let replacement = required_any_string(map, "replacement")?;
        if expected.chars().count() > 100_000 || replacement.chars().count() > 100_000 {
            return Err(validation_error(
                "space_suggest_batch",
                "suggestions",
                "expected text of at most 100000 characters",
            ));
        }
        shaped.insert("expected".to_string(), Value::String(expected));
        shaped.insert("replacement".to_string(), Value::String(replacement));
        if let Some(explanation) =
            optional_string(map, "explanation")?.filter(|value| !value.is_empty())
        {
            shaped.insert("explanation".to_string(), Value::String(explanation));
        }
        if let Some(author) = resolve_author(optional_string(map, "author")?, default_author) {
            if !valid_author_label(&author) {
                return Err(invalid_input());
            }
            shaped.insert("author".to_string(), Value::String(author));
        }
        suggestions.push(Value::Object(shaped));
    }
    let mut input = Map::new();
    input.insert("docId".to_string(), Value::String(target));
    input.insert(
        "baseVersion".to_string(),
        Value::Number(required_u64(args, "baseVersion")?.into()),
    );
    input.insert("suggestions".to_string(), Value::Array(suggestions));
    if let Some(comment_id) = optional_string(args, "commentId")?.filter(|value| !value.is_empty())
    {
        input.insert("commentId".to_string(), Value::String(comment_id));
    }
    let result = invoke(
        bridge,
        "proposeBatchWithComment",
        vec![Value::Object(input)],
    )?;
    Ok(enrich(args, result))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn review_links_follow_successful_document_tools() {
        let args = json!({ "id": "document", "docId": "document" });
        let args = args.as_object().expect("tool arguments");
        assert_eq!(
            preview_document("space_document_read", args, &json!({})).as_deref(),
            Some("document")
        );
        assert_eq!(
            preview_document("space_document_create", args, &json!({ "id": "created" })).as_deref(),
            Some("created")
        );
        assert_eq!(
            preview_document("space_suggest", args, &json!({})).as_deref(),
            Some("document")
        );
        assert!(preview_document("space_document_find", args, &json!({})).is_none());
        assert!(preview_document(
            "space_suggest_batch",
            args,
            &json!({ "results": [{ "success": false }] })
        )
        .is_none());
        assert_eq!(
            preview_document(
                "space_suggest_batch",
                args,
                &json!({ "results": [{ "success": true }] })
            )
            .as_deref(),
            Some("document")
        );
    }

    #[test]
    fn an_author_label_keeps_third_party_identities() {
        for label in ["claude-code", "workbuddy", "deepseek", "cursor-nightly"] {
            assert!(valid_author_label(label), "{label}");
        }
        for label in ["", "Claude", "1password", "x", "trailing-", "with space"] {
            assert!(!valid_author_label(label), "{label}");
        }
    }

    #[test]
    fn an_explicit_author_wins_over_the_session_label() {
        assert_eq!(
            resolve_author(Some("glm".into()), Some("claude-code")),
            Some("glm".into())
        );
        assert_eq!(
            resolve_author(Some(String::new()), Some("claude-code")),
            Some("claude-code".into())
        );
        assert_eq!(
            resolve_author(None, Some("claude-code")),
            Some("claude-code".into())
        );
        assert_eq!(resolve_author(None, None), None);
    }
}
