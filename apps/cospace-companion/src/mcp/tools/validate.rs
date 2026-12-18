//! Argument validation for the eight CoSpace tools.
//!
//! The TypeScript MCP SDK validates call arguments against the shared Zod
//! contract before a handler runs. Rust reproduces the same constraints and
//! diagnostic shape here so a malformed call is classified identically instead
//! of reaching the kernel or returning a different error envelope.
#![allow(clippy::result_large_err)]

use serde_json::{Map, Value};

use crate::error::{invalid_input, ReviewError};
use crate::mcp_contract_generated as contract;

use super::support::validation_error;

const STATUSES: [&str; 5] = ["all", "pending", "accepted", "rejected", "conflicted"];
const LABEL_PATTERN: &str = "^[a-z][a-z0-9-]{1,31}$";

/// Enforce the canonical JSON schema before a tool body runs.
pub(super) fn validate_schema(tool: &str, args: &Map<String, Value>) -> Result<(), ReviewError> {
    match tool {
        "space_document_create" => document_create(tool, args),
        "space_document_read" => document_read(tool, args),
        "space_document_find" => document_find(tool, args),
        "space_folder_list" => folder_list(tool, args),
        "space_comment_list" => comment_list(tool, args),
        "space_suggest" => suggest(tool, args),
        "space_suggestion_list" => suggestion_list(tool, args),
        "space_suggest_batch" => suggest_batch(tool, args),
        _ => Ok(()),
    }
}

fn received(value: Option<&Value>) -> &'static str {
    match value {
        None => "undefined",
        Some(Value::Null) => "null",
        Some(Value::Bool(_)) => "boolean",
        Some(Value::Number(_)) => "number",
        Some(Value::String(_)) => "string",
        Some(Value::Array(_)) => "array",
        Some(Value::Object(_)) => "object",
    }
}

fn string_error<'a>(
    tool: &str,
    path: &str,
    value: Option<&'a Value>,
    optional: bool,
) -> Result<Option<&'a str>, ReviewError> {
    match value {
        None if optional => Ok(None),
        Some(Value::String(text)) => Ok(Some(text)),
        Some(_) | None => Err(validation_error(
            tool,
            path,
            &format!(
                "Invalid input: expected string, received {}",
                received(value)
            ),
        )),
    }
}

fn required_string<'a>(
    tool: &str,
    args: &'a Map<String, Value>,
    key: &str,
) -> Result<&'a str, ReviewError> {
    string_error(tool, key, args.get(key), false)?.ok_or_else(invalid_input)
}

fn optional_string<'a>(
    tool: &str,
    args: &'a Map<String, Value>,
    key: &str,
) -> Result<Option<&'a str>, ReviewError> {
    string_error(tool, key, args.get(key), true)
}

fn check_string_bounds(
    tool: &str,
    path: &str,
    value: &str,
    min: usize,
    max: usize,
) -> Result<(), ReviewError> {
    let length = value.chars().count();
    if length < min {
        return Err(validation_error(
            tool,
            path,
            &format!("Too small: expected string to have >={min} characters"),
        ));
    }
    if length > max {
        return Err(validation_error(
            tool,
            path,
            &format!("Too big: expected string to have <={max} characters"),
        ));
    }
    Ok(())
}

fn required_bounded_string(
    tool: &str,
    args: &Map<String, Value>,
    key: &str,
    min: usize,
    max: usize,
) -> Result<(), ReviewError> {
    let value = required_string(tool, args, key)?;
    check_string_bounds(tool, key, value, min, max)
}

fn optional_bounded_string(
    tool: &str,
    args: &Map<String, Value>,
    key: &str,
    min: usize,
    max: usize,
) -> Result<(), ReviewError> {
    if let Some(value) = optional_string(tool, args, key)? {
        check_string_bounds(tool, key, value, min, max)?;
    }
    Ok(())
}

fn check_integer(
    tool: &str,
    path: &str,
    value: &Value,
    minimum: u64,
    exclusive_minimum: bool,
    maximum: u64,
) -> Result<u64, ReviewError> {
    let Value::Number(number) = value else {
        return Err(validation_error(
            tool,
            path,
            &format!(
                "Invalid input: expected number, received {}",
                received(Some(value))
            ),
        ));
    };
    let integer = if let Some(integer) = number.as_u64() {
        integer
    } else if let Some(integer) = number.as_i64() {
        if integer < 0 {
            return Err(validation_error(
                tool,
                path,
                &format!(
                    "Too small: expected number to be {}{minimum}",
                    if exclusive_minimum { ">" } else { ">=" }
                ),
            ));
        }
        u64::try_from(integer).map_err(|_| invalid_input())?
    } else {
        let Some(float) = number.as_f64() else {
            return Err(invalid_input());
        };
        if !float.is_finite() || float.fract() != 0.0 {
            return Err(validation_error(
                tool,
                path,
                "Invalid input: expected int, received number",
            ));
        }
        if float < 0.0 {
            return Err(validation_error(
                tool,
                path,
                &format!(
                    "Too small: expected number to be {}{minimum}",
                    if exclusive_minimum { ">" } else { ">=" }
                ),
            ));
        }
        if float > contract::MAX_SAFE_INTEGER as f64 {
            return Err(validation_error(
                tool,
                path,
                &format!(
                    "Too big: expected int to be <={}",
                    contract::MAX_SAFE_INTEGER
                ),
            ));
        }
        float as u64
    };
    if integer > contract::MAX_SAFE_INTEGER {
        return Err(validation_error(
            tool,
            path,
            &format!(
                "Too big: expected int to be <={}",
                contract::MAX_SAFE_INTEGER
            ),
        ));
    }
    if integer > maximum {
        return Err(validation_error(
            tool,
            path,
            &format!("Too big: expected number to be <={maximum}"),
        ));
    }
    if (exclusive_minimum && integer <= minimum) || (!exclusive_minimum && integer < minimum) {
        return Err(validation_error(
            tool,
            path,
            &format!(
                "Too small: expected number to be {}{minimum}",
                if exclusive_minimum { ">" } else { ">=" }
            ),
        ));
    }
    Ok(integer)
}

fn required_integer(
    tool: &str,
    args: &Map<String, Value>,
    key: &str,
    minimum: u64,
    exclusive_minimum: bool,
    maximum: u64,
) -> Result<(), ReviewError> {
    let Some(value) = args.get(key) else {
        return Err(validation_error(
            tool,
            key,
            "Invalid input: expected number, received undefined",
        ));
    };
    check_integer(tool, key, value, minimum, exclusive_minimum, maximum).map(|_| ())
}

fn optional_integer(
    tool: &str,
    args: &Map<String, Value>,
    key: &str,
    minimum: u64,
    exclusive_minimum: bool,
    maximum: u64,
) -> Result<(), ReviewError> {
    if let Some(value) = args.get(key) {
        check_integer(tool, key, value, minimum, exclusive_minimum, maximum)?;
    }
    Ok(())
}

fn optional_boolean(tool: &str, args: &Map<String, Value>, key: &str) -> Result<(), ReviewError> {
    match args.get(key) {
        None | Some(Value::Bool(_)) => Ok(()),
        Some(value) => Err(validation_error(
            tool,
            key,
            &format!(
                "Invalid input: expected boolean, received {}",
                received(Some(value))
            ),
        )),
    }
}

fn validate_id(tool: &str, args: &Map<String, Value>, key: &str) -> Result<(), ReviewError> {
    required_bounded_string(tool, args, key, 1, contract::MAX_ID_LENGTH)
}

fn validate_optional_id(
    tool: &str,
    args: &Map<String, Value>,
    key: &str,
) -> Result<(), ReviewError> {
    optional_bounded_string(tool, args, key, 1, contract::MAX_ID_LENGTH)
}

fn validate_limit(tool: &str, args: &Map<String, Value>) -> Result<(), ReviewError> {
    optional_integer(
        tool,
        args,
        "limit",
        contract::MIN_LIMIT,
        false,
        contract::MAX_LIMIT,
    )
}

fn validate_cursor(tool: &str, args: &Map<String, Value>) -> Result<(), ReviewError> {
    optional_bounded_string(tool, args, "cursor", 0, contract::MAX_CURSOR_LENGTH)
}

fn validate_author(tool: &str, path: &str, value: Option<&Value>) -> Result<(), ReviewError> {
    let Some(value) = value else { return Ok(()) };
    let text = string_error(tool, path, Some(value), true)?.ok_or_else(invalid_input)?;
    check_string_bounds(tool, path, text, 0, 32)?;
    if !valid_author_label(text) {
        return Err(validation_error(
            tool,
            path,
            &format!("Invalid string: must match pattern /{LABEL_PATTERN}/u"),
        ));
    }
    Ok(())
}

fn document_create(tool: &str, args: &Map<String, Value>) -> Result<(), ReviewError> {
    required_string(tool, args, "text").map(|_| ())?;
    optional_bounded_string(tool, args, "path", 0, contract::MAX_PATH_LENGTH)?;
    validate_optional_id(tool, args, "parentId")?;
    validate_optional_id(tool, args, "operationId")
}

fn document_read(tool: &str, args: &Map<String, Value>) -> Result<(), ReviewError> {
    validate_id(tool, args, "id")?;
    optional_integer(tool, args, "from", 0, false, contract::MAX_SAFE_INTEGER)?;
    optional_integer(tool, args, "to", 0, false, contract::MAX_SAFE_INTEGER)?;
    optional_integer(tool, args, "version", 0, false, contract::MAX_SAFE_INTEGER)
}

fn document_find(tool: &str, args: &Map<String, Value>) -> Result<(), ReviewError> {
    validate_id(tool, args, "docId")?;
    required_integer(tool, args, "version", 0, false, contract::MAX_SAFE_INTEGER)?;
    required_bounded_string(tool, args, "query", 1, contract::MAX_QUERY_LENGTH)?;
    optional_boolean(tool, args, "caseSensitive")?;
    validate_limit(tool, args)?;
    validate_cursor(tool, args)
}

fn folder_list(tool: &str, args: &Map<String, Value>) -> Result<(), ReviewError> {
    validate_limit(tool, args)?;
    validate_cursor(tool, args)
}

fn comment_list(tool: &str, args: &Map<String, Value>) -> Result<(), ReviewError> {
    validate_id(tool, args, "docId")?;
    if let Some(value) = args.get("commentIds") {
        let Value::Array(items) = value else {
            return Err(validation_error(
                tool,
                "commentIds",
                &format!(
                    "Invalid input: expected array, received {}",
                    received(Some(value))
                ),
            ));
        };
        if items.len() > contract::MAX_COMMENT_IDS {
            return Err(validation_error(
                tool,
                "commentIds",
                &format!(
                    "Too big: expected array to have <={} items",
                    contract::MAX_COMMENT_IDS
                ),
            ));
        }
        for (index, item) in items.iter().enumerate() {
            let path = format!("commentIds.{index}");
            let text = string_error(tool, &path, Some(item), false)?.ok_or_else(invalid_input)?;
            check_string_bounds(tool, &path, text, 1, contract::MAX_ID_LENGTH)?;
        }
    }
    optional_bounded_string(tool, args, "status", 0, contract::MAX_COMMENT_STATUS_LENGTH)?;
    validate_limit(tool, args)?;
    validate_cursor(tool, args)
}

fn suggest(tool: &str, args: &Map<String, Value>) -> Result<(), ReviewError> {
    validate_id(tool, args, "docId")?;
    required_integer(
        tool,
        args,
        "baseVersion",
        0,
        false,
        contract::MAX_SAFE_INTEGER,
    )?;
    required_integer(tool, args, "from", 0, false, contract::MAX_SAFE_INTEGER)?;
    required_integer(tool, args, "to", 0, false, contract::MAX_SAFE_INTEGER)?;
    required_string(tool, args, "expected").map(|_| ())?;
    required_string(tool, args, "replacement").map(|_| ())?;
    optional_bounded_string(
        tool,
        args,
        "explanation",
        0,
        contract::MAX_EXPLANATION_LENGTH,
    )?;
    validate_author(tool, "author", args.get("author"))?;
    validate_optional_id(tool, args, "commentId")?;
    validate_optional_id(tool, args, "operationId")
}

fn suggestion_list(tool: &str, args: &Map<String, Value>) -> Result<(), ReviewError> {
    validate_id(tool, args, "docId")?;
    if let Some(value) = args.get("status") {
        let status = string_error(tool, "status", Some(value), true)?.ok_or_else(invalid_input)?;
        if !STATUSES.contains(&status) {
            return Err(validation_error(
                tool,
                "status",
                "Invalid option: expected one of \"all\"|\"pending\"|\"accepted\"|\"rejected\"|\"conflicted\"",
            ));
        }
    }
    if let Some(value) = args.get("suggestionId") {
        match value {
            Value::String(text) => {
                check_string_bounds(tool, "suggestionId", text, 1, contract::MAX_ID_LENGTH)?
            }
            Value::Number(_) => {
                check_integer(
                    tool,
                    "suggestionId",
                    value,
                    0,
                    true,
                    contract::MAX_SAFE_INTEGER,
                )?;
            }
            _ => {
                return Err(validation_error(
                    tool,
                    "suggestionId",
                    "Invalid input: expected number or string",
                ))
            }
        }
    }
    Ok(())
}

fn validate_batch_item(tool: &str, item: &Value, index: usize) -> Result<(), ReviewError> {
    let base = format!("suggestions.{index}");
    let Value::Object(map) = item else {
        return Err(validation_error(
            tool,
            &base,
            &format!(
                "Invalid input: expected object, received {}",
                received(Some(item))
            ),
        ));
    };
    for key in map.keys() {
        if ![
            "operationId",
            "from",
            "to",
            "expected",
            "replacement",
            "explanation",
            "author",
        ]
        .contains(&key.as_str())
        {
            return Err(validation_error(
                tool,
                &base,
                &format!("Unrecognized key: \"{key}\""),
            ));
        }
    }
    let operation_path = format!("{base}.operationId");
    if let Some(value) = map.get("operationId") {
        let text =
            string_error(tool, &operation_path, Some(value), true)?.ok_or_else(invalid_input)?;
        check_string_bounds(tool, &operation_path, text, 1, contract::MAX_ID_LENGTH)?;
    }
    for key in ["from", "to"] {
        let path = format!("{base}.{key}");
        let Some(value) = map.get(key) else {
            return Err(validation_error(
                tool,
                &path,
                "Invalid input: expected number, received undefined",
            ));
        };
        check_integer(tool, &path, value, 0, false, contract::MAX_SAFE_INTEGER)?;
    }
    for key in ["expected", "replacement"] {
        let path = format!("{base}.{key}");
        let Some(value) = map.get(key) else {
            return Err(validation_error(
                tool,
                &path,
                "Invalid input: expected string, received undefined",
            ));
        };
        let text = string_error(tool, &path, Some(value), false)?.ok_or_else(invalid_input)?;
        check_string_bounds(tool, &path, text, 0, contract::MAX_BATCH_TEXT_LENGTH)?;
    }
    let explanation_path = format!("{base}.explanation");
    if let Some(value) = map.get("explanation") {
        let text =
            string_error(tool, &explanation_path, Some(value), true)?.ok_or_else(invalid_input)?;
        check_string_bounds(
            tool,
            &explanation_path,
            text,
            0,
            contract::MAX_EXPLANATION_LENGTH,
        )?;
    }
    let author_path = format!("{base}.author");
    validate_author(tool, &author_path, map.get("author"))
}

fn suggest_batch(tool: &str, args: &Map<String, Value>) -> Result<(), ReviewError> {
    validate_id(tool, args, "docId")?;
    required_integer(
        tool,
        args,
        "baseVersion",
        0,
        false,
        contract::MAX_SAFE_INTEGER,
    )?;
    validate_optional_id(tool, args, "commentId")?;
    let Some(value) = args.get("suggestions") else {
        return Err(validation_error(
            tool,
            "suggestions",
            "Invalid input: expected array, received undefined",
        ));
    };
    let Value::Array(items) = value else {
        return Err(validation_error(
            tool,
            "suggestions",
            &format!(
                "Invalid input: expected array, received {}",
                received(Some(value))
            ),
        ));
    };
    if items.len() < contract::MIN_BATCH_ITEMS {
        return Err(validation_error(
            tool,
            "suggestions",
            &format!(
                "Too small: expected array to have >={} items",
                contract::MIN_BATCH_ITEMS
            ),
        ));
    }
    if items.len() > contract::MAX_BATCH_ITEMS {
        return Err(validation_error(
            tool,
            "suggestions",
            &format!(
                "Too big: expected array to have <={} items",
                contract::MAX_BATCH_ITEMS
            ),
        ));
    }
    for (index, item) in items.iter().enumerate() {
        validate_batch_item(tool, item, index)?;
    }
    Ok(())
}

fn bounded_text(value: &str, max: usize) -> bool {
    value.chars().count() <= max
}

/// Whether a value fits the shared Agent label shape.
///
/// The known vocabulary is a display concern: an unknown label is kept verbatim
/// and rendered as written, so a third-party Agent stays identifiable without a
/// new release.
pub(super) fn valid_author_label(value: &str) -> bool {
    bounded_text(value, 32) && crate::label::valid(value) && !value.is_empty()
}
