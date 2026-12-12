//! The one Agent label shape, shared with the TypeScript side.
//!
//! Bounds and the anchoring pattern come from `packages/agents/agents.json`
//! through [`crate::label_generated`]; this module owns the byte-level check so
//! the host, the MCP tools and the session identity cannot drift apart.

use crate::label_generated::{AGENT_LABEL_MAX_LEN, AGENT_LABEL_MIN_LEN};

/// Whether `value` can be persisted or announced as an Agent label.
///
/// The rule is exactly `^[a-z][a-z0-9-]{1,31}$`: lowercase ASCII, digits and
/// dashes, starting with a letter, no trailing dash, and never empty.
pub fn valid(value: &str) -> bool {
    let length_ok = (AGENT_LABEL_MIN_LEN..=AGENT_LABEL_MAX_LEN).contains(&value.len());
    let starts_ok = value
        .chars()
        .next()
        .is_some_and(|first| first.is_ascii_lowercase());
    let shape_ok = value
        .bytes()
        .all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit() || byte == b'-');
    length_ok && starts_ok && shape_ok && !value.ends_with('-')
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn accepts_known_and_third_party_labels() {
        for label in ["agent", "claude-code", "workbuddy", "cursor-nightly", "a1"] {
            assert!(valid(label), "{label}");
        }
    }

    #[test]
    fn rejects_anything_outside_the_shared_shape() {
        for label in [
            "",
            "a",
            "Claude",
            "1password",
            "trailing-",
            "with space",
            "a_b",
        ] {
            assert!(!valid(label), "{label}");
        }
        let too_long = "a".repeat(AGENT_LABEL_MAX_LEN + 1);
        assert!(!valid(&too_long));
    }
}
