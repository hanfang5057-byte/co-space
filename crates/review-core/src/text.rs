//! Utilities for offsets and lengths measured in JavaScript UTF-16 code units.

pub fn utf16_len(text: &str) -> usize {
    text.encode_utf16().count()
}

/// Convert a UTF-16 boundary to a Rust byte boundary; reject surrogate splits.
pub fn byte_offset(text: &str, offset: usize) -> Option<usize> {
    let mut units = 0;
    for (byte, character) in text.char_indices() {
        if units == offset {
            return Some(byte);
        }
        units += character.len_utf16();
        if units > offset {
            return None;
        }
    }
    (units == offset).then_some(text.len())
}

/// ECMAScript whitespace differs from Rust's Unicode `trim` (e.g. U+0085).
pub fn js_trim(text: &str) -> &str {
    text.trim_matches(|c: char| matches!(c, '\u{0009}'..='\u{000d}' | '\u{0020}' | '\u{00a0}' | '\u{1680}' | '\u{2000}'..='\u{200a}' | '\u{2028}' | '\u{2029}' | '\u{202f}' | '\u{205f}' | '\u{3000}' | '\u{feff}'))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn utf16_boundaries_reject_split_surrogates() {
        let text = "中😀A";
        assert_eq!(utf16_len(text), 4);
        assert_eq!(byte_offset(text, 1), Some(3));
        assert_eq!(byte_offset(text, 2), None);
        assert_eq!(byte_offset(text, 3), Some(7));
        assert_eq!(byte_offset(text, 5), None);
    }
    #[test]
    fn trim_matches_ecmascript_not_unicode_whitespace() {
        assert_eq!(js_trim("\u{feff} text \u{00a0}"), "text");
        assert_eq!(js_trim("\u{0085}text\u{0085}"), "\u{0085}text\u{0085}");
    }
}
