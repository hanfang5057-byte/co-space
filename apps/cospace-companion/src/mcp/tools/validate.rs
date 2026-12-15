//! Argument validation for the eight CoSpace tools.
//!
//! The reference SDK rejects malformed arguments before a tool body runs. Only
//! the constraints that change observable behaviour are reproduced here, so a
//! schema mismatch fails with the same field and message.

use serde_json::{Map, Value};

use crate::error::{invalid_input, ReviewError};

use super::support::{bounded_string, non_empty, validation_error};

/// Decision statuses accepted by `space_suggestion_list`.
const STATUSES: [&str; 5] = ["all", "pending", "accepted", "rejected", "conflicted"];

/// Enforce the JSON Schema constraints the reference SDK applies before calling
/// into a tool body. Only the constraints that change behaviour are repeated.
pub(super) fn validate_schema(tool: &str, args: &Map<String, Value>) -> Result<(), ReviewError> {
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

/// Whether one value can be persisted as an author label.
///
/// The known vocabulary is a display concern: an unknown label is kept verbatim
/// and rendered as written, so a third-party Agent stays identifiable without a
/// new release.
pub(super) fn valid_author_label(value: &str) -> bool {
    crate::label::valid(value)
}
