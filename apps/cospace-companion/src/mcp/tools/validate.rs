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
    let Some(integer) = crate::json::integer_value(value) else {
        if number.as_i64().is_some_and(|integer| integer < 0) {
            return Err(validation_error(
                tool,
                path,
                &format!(
                    "Too small: expected number to be {}{minimum}",
                    if exclusive_minimum { ">" } else { ">=" }
                ),
            ));
        }
        if let Some(float) = number.as_f64() {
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
        }
        let reason = format!(
            "Too big: expected int to be <={}",
            contract::MAX_SAFE_INTEGER
        );
        return Err(if maximum < contract::MAX_SAFE_INTEGER {
            validation_error(
                tool,
                path,
                &format!("{reason}, {path}: Too big: expected number to be <={maximum}"),
            )
        } else {
            validation_error(tool, path, &reason)
        });
    };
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
    let pattern_valid = valid_author_label(text);
    let length = text.chars().count();
    if length > 32 {
        if !pattern_valid {
            return Err(validation_error(
                tool,
                path,
                &format!(
                    "Too big: expected string to have <=32 characters, {path}: Invalid string: must match pattern /{LABEL_PATTERN}/u",
                ),
            ));
        }
        return Err(validation_error(
            tool,
            path,
            "Too big: expected string to have <=32 characters",
        ));
    }
    if !pattern_valid {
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
                if let Err(error) = check_integer(
                    tool,
                    "suggestionId",
                    value,
                    0,
                    true,
                    contract::MAX_SAFE_INTEGER,
                ) {
                    // Zod's number|string union collapses a number that is not
                    // an integer into the generic union diagnostic.
                    if error
                        .message
                        .ends_with("Invalid input: expected int, received number")
                    {
                        return Err(validation_error(tool, "suggestionId", "Invalid input"));
                    }
                    return Err(error);
                }
            }
            _ => return Err(validation_error(tool, "suggestionId", "Invalid input")),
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

#[cfg(test)]
mod schema_drift_tests {
    use super::*;
    use crate::mcp::catalog::catalog;
    use serde_json::{json, Value};

    fn as_object(value: &Value) -> &Map<String, Value> {
        value
            .as_object()
            .expect("generated schema entry must be an object")
    }

    fn string_value(schema: &Map<String, Value>) -> String {
        if let Some(values) = schema.get("enum").and_then(Value::as_array) {
            return values[0].as_str().expect("string enum value").to_string();
        }
        if schema.get("pattern").is_some() {
            return "agent".to_string();
        }
        let min = schema.get("minLength").and_then(Value::as_u64).unwrap_or(0) as usize;
        "a".repeat(min)
    }

    fn valid_value(schema: &Value) -> Value {
        let schema = as_object(schema);
        if let Some(branches) = schema.get("anyOf").and_then(Value::as_array) {
            return valid_value(&branches[0]);
        }
        if let Some(values) = schema.get("enum").and_then(Value::as_array) {
            return values[0].clone();
        }
        match schema.get("type").and_then(Value::as_str) {
            Some("string") => Value::String(string_value(schema)),
            Some("integer" | "number") => {
                let minimum = schema
                    .get("exclusiveMinimum")
                    .and_then(Value::as_u64)
                    .map_or_else(
                        || schema.get("minimum").and_then(Value::as_u64).unwrap_or(0),
                        |value| value + 1,
                    );
                Value::from(minimum)
            }
            Some("boolean") => Value::Bool(false),
            Some("array") => {
                let items = schema.get("items").expect("array items schema");
                let min = schema.get("minItems").and_then(Value::as_u64).unwrap_or(0) as usize;
                Value::Array((0..min).map(|_| valid_value(items)).collect())
            }
            Some("object") => {
                let properties = schema
                    .get("properties")
                    .and_then(Value::as_object)
                    .expect("object properties");
                Value::Object(
                    properties
                        .iter()
                        .map(|(key, value)| (key.clone(), valid_value(value)))
                        .collect(),
                )
            }
            other => panic!("unsupported generated schema type: {other:?}"),
        }
    }

    fn set_path(root: &mut Value, path: &[String], replacement: Option<Value>) {
        let (head, tail) = path.split_first().expect("probe path");
        match root {
            Value::Object(map) if tail.is_empty() => match replacement {
                Some(value) => {
                    map.insert(head.clone(), value);
                }
                None => {
                    map.remove(head);
                }
            },
            Value::Object(map) => set_path(
                map.get_mut(head).expect("probe path exists"),
                tail,
                replacement,
            ),
            Value::Array(items) if tail.is_empty() => {
                let index: usize = head.parse().expect("array probe index");
                match replacement {
                    Some(value) => items[index] = value,
                    None => {
                        items.remove(index);
                    }
                }
            }
            Value::Array(items) => {
                let index: usize = head.parse().expect("array probe index");
                set_path(&mut items[index], tail, replacement);
            }
            _ => panic!("probe path traverses a scalar"),
        }
    }

    fn accepts(tool: &str, root: &Value) -> bool {
        validate_schema(tool, as_object(root)).is_ok()
    }

    fn mutation(
        tool: &str,
        root: &Value,
        path: &[String],
        replacement: Option<Value>,
        expected_valid: bool,
        label: &str,
    ) {
        let mut candidate = root.clone();
        set_path(&mut candidate, path, replacement);
        assert_eq!(
            accepts(tool, &candidate),
            expected_valid,
            "{tool} {label} at {}",
            path.join(".")
        );
    }

    fn probe_constraints(
        tool: &str,
        root: &Value,
        path: &[String],
        schema: &Value,
        check_wrong_type: bool,
    ) {
        let schema = as_object(schema);
        if check_wrong_type {
            mutation(tool, root, path, Some(Value::Null), false, "wrong type");
        }
        if let Some(branches) = schema.get("anyOf").and_then(Value::as_array) {
            for branch in branches {
                let mut branch_root = root.clone();
                set_path(&mut branch_root, path, Some(valid_value(branch)));
                assert!(
                    accepts(tool, &branch_root),
                    "{tool} valid anyOf branch at {}",
                    path.join(".")
                );
                probe_constraints(tool, &branch_root, path, branch, false);
            }
            return;
        }
        let field_type = schema
            .get("type")
            .and_then(Value::as_str)
            .expect("generated schema type");
        match field_type {
            "string" => {
                if let Some(values) = schema.get("enum").and_then(Value::as_array) {
                    for value in values {
                        mutation(tool, root, path, Some(value.clone()), true, "enum member");
                    }
                    mutation(
                        tool,
                        root,
                        path,
                        Some(Value::String("__not_an_enum_member__".to_string())),
                        false,
                        "invalid enum member",
                    );
                    return;
                }
                if schema.get("pattern").is_some() {
                    mutation(
                        tool,
                        root,
                        path,
                        Some(Value::String("Invalid".to_string())),
                        false,
                        "invalid pattern",
                    );
                }
                let min = schema.get("minLength").and_then(Value::as_u64).unwrap_or(0) as usize;
                let max = schema
                    .get("maxLength")
                    .and_then(Value::as_u64)
                    .map(|v| v as usize);
                let pattern = schema.get("pattern").is_some();
                let repeat = |count: usize| {
                    Value::String(if pattern {
                        "a".repeat(count)
                    } else {
                        "😀".repeat(count)
                    })
                };
                if min > 0 {
                    mutation(tool, root, path, Some(repeat(min)), true, "string minimum");
                    mutation(
                        tool,
                        root,
                        path,
                        Some(repeat(min - 1)),
                        false,
                        "string below minimum",
                    );
                } else if !pattern {
                    mutation(
                        tool,
                        root,
                        path,
                        Some(Value::String(String::new())),
                        true,
                        "empty string minimum",
                    );
                }
                if let Some(max) = max {
                    mutation(tool, root, path, Some(repeat(max)), true, "string maximum");
                    mutation(
                        tool,
                        root,
                        path,
                        Some(repeat(max + 1)),
                        false,
                        "string above maximum",
                    );
                }
            }
            "integer" | "number" => {
                let minimum = schema
                    .get("exclusiveMinimum")
                    .and_then(Value::as_u64)
                    .map_or_else(
                        || schema.get("minimum").and_then(Value::as_u64).unwrap_or(0),
                        |value| value + 1,
                    );
                let maximum = schema
                    .get("maximum")
                    .and_then(Value::as_u64)
                    .unwrap_or(contract::MAX_SAFE_INTEGER);
                mutation(
                    tool,
                    root,
                    path,
                    Some(Value::from(minimum)),
                    true,
                    "integer minimum",
                );
                let float_min: Value =
                    serde_json::from_str(&format!("{minimum}.0")).expect("integral float JSON");
                mutation(
                    tool,
                    root,
                    path,
                    Some(float_min),
                    true,
                    "integral float minimum",
                );
                if minimum > 0 {
                    mutation(
                        tool,
                        root,
                        path,
                        Some(Value::from(minimum - 1)),
                        false,
                        "integer below minimum",
                    );
                }
                mutation(
                    tool,
                    root,
                    path,
                    Some(Value::from(maximum)),
                    true,
                    "integer maximum",
                );
                mutation(
                    tool,
                    root,
                    path,
                    Some(Value::from(maximum + 1)),
                    false,
                    "integer above maximum",
                );
                mutation(
                    tool,
                    root,
                    path,
                    Some(json!(1.5)),
                    false,
                    "fractional number",
                );
            }
            "boolean" => {
                mutation(tool, root, path, Some(Value::Bool(true)), true, "boolean");
                mutation(tool, root, path, Some(Value::Bool(false)), true, "boolean");
            }
            "array" => {
                let items = schema.get("items").expect("item schema");
                let min = schema.get("minItems").and_then(Value::as_u64).unwrap_or(0) as usize;
                let max = schema
                    .get("maxItems")
                    .and_then(Value::as_u64)
                    .map(|value| value as usize);
                if min > 0 {
                    let valid_min = Value::Array((0..min).map(|_| valid_value(items)).collect());
                    mutation(tool, root, path, Some(valid_min), true, "array minimum");
                    let below = Value::Array((0..min - 1).map(|_| valid_value(items)).collect());
                    mutation(tool, root, path, Some(below), false, "array below minimum");
                } else {
                    mutation(
                        tool,
                        root,
                        path,
                        Some(Value::Array(Vec::new())),
                        true,
                        "empty array",
                    );
                }
                if let Some(max) = max {
                    let valid_max = Value::Array((0..max).map(|_| valid_value(items)).collect());
                    mutation(tool, root, path, Some(valid_max), true, "array maximum");
                    let above = Value::Array((0..=max).map(|_| valid_value(items)).collect());
                    mutation(tool, root, path, Some(above), false, "array above maximum");
                }
                let count = min.max(1);
                let mut array_root = root.clone();
                set_path(
                    &mut array_root,
                    path,
                    Some(Value::Array(
                        (0..count).map(|_| valid_value(items)).collect(),
                    )),
                );
                assert!(
                    accepts(tool, &array_root),
                    "{tool} array item base at {}",
                    path.join(".")
                );
                let mut item_path = path.to_vec();
                item_path.push("0".to_string());
                probe_constraints(tool, &array_root, &item_path, items, true);
            }
            "object" => {
                let properties = schema
                    .get("properties")
                    .and_then(Value::as_object)
                    .expect("object properties");
                if let Some(required) = schema.get("required").and_then(Value::as_array) {
                    for key in required {
                        let key = key.as_str().expect("required property name");
                        let mut missing = path.to_vec();
                        missing.push(key.to_string());
                        mutation(
                            tool,
                            root,
                            &missing,
                            None,
                            false,
                            "required property absent",
                        );
                    }
                }
                if schema.get("additionalProperties") == Some(&Value::Bool(false)) {
                    let mut extra = path.to_vec();
                    extra.push("__not_in_schema__".to_string());
                    mutation(
                        tool,
                        root,
                        &extra,
                        Some(Value::Bool(true)),
                        false,
                        "strict object extra property",
                    );
                }
                for (key, property) in properties {
                    let mut child = path.to_vec();
                    child.push(key.clone());
                    probe_constraints(tool, root, &child, property, true);
                }
            }
            other => panic!("unsupported generated schema type: {other}"),
        }
    }

    #[test]
    fn generated_input_schema_field_types_enums_and_bounds_match_the_validator() {
        let tools = catalog().tools.as_array().expect("generated catalog tools");
        assert_eq!(tools.len(), 8);
        for tool in tools {
            let name = tool["name"].as_str().expect("tool name");
            let input_schema = as_object(&tool["inputSchema"]);
            let root = valid_value(&Value::Object(input_schema.clone()));
            assert!(accepts(name, &root), "{name}: derived valid input rejected");
            let properties = input_schema
                .get("properties")
                .and_then(Value::as_object)
                .expect("input properties");
            let required = input_schema
                .get("required")
                .and_then(Value::as_array)
                .cloned()
                .unwrap_or_default();
            for (key, property) in properties {
                let path = vec![key.clone()];
                if required.iter().any(|item| item.as_str() == Some(key)) {
                    mutation(
                        name,
                        &root,
                        &path,
                        None,
                        false,
                        "required top-level field absent",
                    );
                }
                probe_constraints(name, &root, &path, property, true);
            }
        }
    }
}
