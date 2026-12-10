//! JSON and text helpers shared by the MCP tools.
//!
//! Browser documents are addressed by UTF-16 offsets, exactly like the
//! extension and the TypeScript kernel. Rust strings are UTF-8, so every range
//! operation converts through UTF-16 instead of treating byte offsets as
//! characters.
#![deny(missing_docs)]

use base64::alphabet;
use base64::engine::general_purpose::GeneralPurpose;
use base64::engine::general_purpose::NO_PAD;
use base64::Engine;
use serde_json::{Map, Value};
use sha2::{Digest, Sha256};

use crate::error::{invalid_input, ReviewError};

pub(crate) const BASE64URL: GeneralPurpose = GeneralPurpose::new(&alphabet::URL_SAFE, NO_PAD);

/// Read an object, rejecting arrays and null.
pub fn as_object(value: &Value) -> Option<&Map<String, Value>> {
    value.as_object()
}

/// Read a required non-empty string field.
///
/// # Errors
///
/// Returns `INVALID_INPUT` when the field is missing, empty, or not a string.
pub fn required_string(args: &Map<String, Value>, key: &str) -> Result<String, ReviewError> {
    match args.get(key) {
        Some(Value::String(text)) if !text.is_empty() => Ok(text.clone()),
        _ => Err(invalid_input()),
    }
}

/// Read an optional string field, rejecting other types.
///
/// # Errors
///
/// Returns `INVALID_INPUT` when the field is present and not a string.
pub fn optional_string(
    args: &Map<String, Value>,
    key: &str,
) -> Result<Option<String>, ReviewError> {
    match args.get(key) {
        None => Ok(None),
        Some(Value::String(text)) => Ok(Some(text.clone())),
        Some(_) => Err(invalid_input()),
    }
}

/// Read a required non-negative safe integer field.
///
/// # Errors
///
/// Returns `INVALID_INPUT` when the field is missing, not a number, negative,
/// fractional, or larger than `u64`.
pub fn required_u64(args: &Map<String, Value>, key: &str) -> Result<u64, ReviewError> {
    match args.get(key) {
        Some(Value::Number(number)) => number.as_u64().map_or_else(|| Err(invalid_input()), Ok),
        _ => Err(invalid_input()),
    }
}

/// Read an optional non-negative safe integer field.
///
/// # Errors
///
/// Returns `INVALID_INPUT` under the same conditions as [`required_u64`].
pub fn optional_u64(args: &Map<String, Value>, key: &str) -> Result<Option<u64>, ReviewError> {
    match args.get(key) {
        None => Ok(None),
        Some(_) => required_u64(args, key).map(Some),
    }
}

/// Read an optional boolean field.
///
/// # Errors
///
/// Returns `INVALID_INPUT` when the field is present and not a boolean.
pub fn optional_bool(args: &Map<String, Value>, key: &str) -> Result<Option<bool>, ReviewError> {
    match args.get(key) {
        None => Ok(None),
        Some(Value::Bool(value)) => Ok(Some(*value)),
        Some(_) => Err(invalid_input()),
    }
}

/// Read an array of strings.
///
/// # Errors
///
/// Returns `INVALID_INPUT` when the value is present, not an array, or contains
/// an element that is not a string.
pub fn string_array(value: Option<&Value>) -> Result<Option<Vec<String>>, ReviewError> {
    match value {
        None => Ok(None),
        Some(Value::Array(items)) => items
            .iter()
            .map(|item| match item {
                Value::String(text) => Ok(text.clone()),
                _ => Err(invalid_input()),
            })
            .collect::<Result<Vec<_>, _>>()
            .map(Some),
        Some(_) => Err(invalid_input()),
    }
}

/// Compact JSON text, matching `JSON.stringify(value)`.
pub fn compact(value: &Value) -> String {
    serde_json::to_string(value).unwrap_or_else(|_| "null".to_string())
}

/// SHA-256 of a byte slice as lowercase hex.
pub fn sha256_hex(bytes: &[u8]) -> String {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let digest = Sha256::digest(bytes);
    let mut hex = String::with_capacity(digest.len() * 2);
    for byte in digest {
        hex.push(HEX[(byte >> 4) as usize] as char);
        hex.push(HEX[(byte & 0x0f) as usize] as char);
    }
    hex
}

/// SHA-256 of a value's compact JSON text.
pub fn sha256_hex_of_json(value: &Value) -> String {
    sha256_hex(compact(value).as_bytes())
}

/// Encode bytes as unpadded base64url.
pub fn base64url_encode(bytes: &[u8]) -> String {
    BASE64URL.encode(bytes)
}

/// Decode unpadded base64url text.
pub fn base64url_decode(text: &str) -> Option<Vec<u8>> {
    BASE64URL.decode(text).ok()
}

/// UTF-16 code-unit length of a string.
pub fn utf16_len(text: &str) -> usize {
    text.encode_utf16().count()
}

/// Whether a UTF-16 offset does not split a surrogate pair.
pub fn utf16_boundary(text: &str, offset: usize) -> bool {
    let units: Vec<u16> = text.encode_utf16().collect();
    if offset == 0 || offset >= units.len() {
        return offset <= units.len();
    }
    !((0xd800..=0xdbff).contains(&units[offset - 1]) && (0xdc00..=0xdfff).contains(&units[offset]))
}

/// Slice a string by UTF-16 offsets, failing when the offsets are not valid.
pub fn utf16_slice(text: &str, from: usize, to: usize) -> Option<String> {
    let units: Vec<u16> = text.encode_utf16().collect();
    if from > to || to > units.len() || !utf16_boundary(text, from) || !utf16_boundary(text, to) {
        return None;
    }
    String::from_utf16(&units[from..to]).ok()
}

/// Convert a byte offset in a UTF-8 string to its UTF-16 code-unit offset.
pub fn byte_to_utf16(text: &str, byte_offset: usize) -> usize {
    text[..byte_offset].encode_utf16().count()
}

/// Convert a UTF-16 offset to a UTF-8 byte offset, or `None` when it splits a
/// surrogate pair or exceeds the string.
pub fn utf16_to_byte(text: &str, offset: usize) -> Option<usize> {
    if offset == 0 {
        return Some(0);
    }
    let mut units = 0;
    for (byte_index, character) in text.char_indices() {
        if units == offset {
            return Some(byte_index);
        }
        units += character.len_utf16();
        if units > offset {
            return None;
        }
    }
    if units == offset {
        Some(text.len())
    } else {
        None
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn utf16_offsets_treat_astral_characters_as_two_units() {
        let text = "a😀b";
        assert_eq!(utf16_len(text), 4);
        assert_eq!(utf16_slice(text, 0, 3), Some("a😀".to_string()));
        assert_eq!(utf16_slice(text, 1, 2), None);
        assert_eq!(utf16_slice(text, 1, 3), Some("😀".to_string()));
        assert_eq!(utf16_to_byte(text, 3), Some(5));
        assert_eq!(byte_to_utf16(text, 5), 3);
    }

    #[test]
    fn compact_json_matches_javascript_stringify() {
        assert_eq!(
            compact(&json!({"a": 1, "b": [true, null]})),
            r#"{"a":1,"b":[true,null]}"#
        );
    }

    #[test]
    fn base64url_round_trips_without_padding() {
        let encoded = base64url_encode(b"fingerprint");
        assert!(!encoded.contains('='));
        assert_eq!(base64url_decode(&encoded), Some(b"fingerprint".to_vec()));
    }
}
