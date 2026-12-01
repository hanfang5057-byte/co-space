//! JSON boundary helpers for matching JavaScript's UTF-16 string handling.

/// Replace escaped, unpaired UTF-16 surrogates with U+FFFD before parsing JSON.
/// JavaScript accepts these escapes; Rust strings cannot represent them.
pub fn normalize_unpaired_surrogates(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut output = String::with_capacity(input.len());
    let mut copied = 0;
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] != b'"' {
            i += 1;
            continue;
        }
        i += 1;
        while i < bytes.len() && bytes[i] != b'"' {
            if bytes[i] != b'\\' {
                i += 1;
                continue;
            }
            if i + 1 >= bytes.len() {
                i += 1;
                continue;
            }
            if bytes[i + 1] != b'u' {
                i += 2;
                continue;
            }
            let Some(unit) = hex_unit(bytes, i + 2) else {
                i += 2;
                continue;
            };
            if (0xD800..=0xDBFF).contains(&unit) {
                if let Some(low) = hex_unit(bytes, i + 8).filter(|v| (0xDC00..=0xDFFF).contains(v))
                {
                    let _ = low;
                    i += 12;
                    continue;
                }
                output.push_str(&input[copied..i]);
                output.push_str("\\uFFFD");
                i += 6;
                copied = i;
                continue;
            }
            if (0xDC00..=0xDFFF).contains(&unit) {
                output.push_str(&input[copied..i]);
                output.push_str("\\uFFFD");
                i += 6;
                copied = i;
                continue;
            }
            i += 6;
        }
        i += usize::from(i < bytes.len());
    }
    output.push_str(&input[copied..]);
    output
}

fn hex_unit(bytes: &[u8], start: usize) -> Option<u16> {
    let digits = bytes.get(start..start + 4)?;
    digits.iter().try_fold(0u16, |value, byte| {
        let digit = match byte {
            b'0'..=b'9' => byte - b'0',
            b'a'..=b'f' => byte - b'a' + 10,
            b'A'..=b'F' => byte - b'A' + 10,
            _ => return None,
        };
        Some(value * 16 + u16::from(digit))
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn normalizes_only_unpaired_surrogate_escapes_in_strings() {
        let input = r#"{"high":"\uD800","low":"\uDC00","pair":"\uD83D\uDE00","literal":"\\uD800"}"#;
        let normalized = normalize_unpaired_surrogates(input);
        assert_eq!(
            normalized,
            r#"{"high":"\uFFFD","low":"\uFFFD","pair":"\uD83D\uDE00","literal":"\\uD800"}"#
        );
        let value: serde_json::Value = serde_json::from_str(&normalized).unwrap();
        assert_eq!(value["high"], "�");
        assert_eq!(value["low"], "�");
        assert_eq!(value["pair"], "😀");
        assert_eq!(value["literal"], r#"\uD800"#);
    }
}
