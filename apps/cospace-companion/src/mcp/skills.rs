//! The built-in CoSpace skill served over the MCP Skills extension.
//!
//! The reference server publishes one skill from the shared Agent contract. The
//! same generated file is shipped beside the binary for installers, and embedded
//! here so `resources/read`, `skills/list` and a plain `show-skill` all work
//! offline. `npm run check:companion-skill` keeps the embedded copy identical to
//! the generated contract.
#![deny(missing_docs)]

use serde_json::{json, Value};

use crate::json::sha256_hex;

/// Generated skill content, kept in sync with `packages/agent-contract`.
pub const SKILL_MARKDOWN: &str = include_str!("../../skill/cospace-review/SKILL.md");

/// Cheap slug used to build the skill URI.
pub const SKILL_NAME: &str = "cospace-review";

/// Canonical skill file URI.
pub fn skill_uri() -> String {
    format!("skill://{SKILL_NAME}/SKILL.md")
}

/// Skill folder URI prefix.
pub fn skill_directory_uri() -> String {
    format!("skill://{SKILL_NAME}/")
}

/// Parse the YAML frontmatter the Agent contract emits.
fn frontmatter() -> (String, String) {
    let mut name = String::new();
    let mut description = String::new();
    let mut in_frontmatter = false;
    for line in SKILL_MARKDOWN.lines() {
        if line.trim() == "---" {
            if in_frontmatter {
                break;
            }
            in_frontmatter = true;
            continue;
        }
        if !in_frontmatter {
            continue;
        }
        if let Some(value) = line.strip_prefix("name:") {
            name = value.trim().to_string();
        } else if let Some(value) = line.strip_prefix("description:") {
            description = value.trim().to_string();
        }
    }
    (name, description)
}

/// `sha256:`-prefixed digest of the embedded skill.
pub fn skill_digest() -> String {
    format!("sha256:{}", sha256_hex(SKILL_MARKDOWN.as_bytes()))
}

/// Size of the embedded skill in bytes.
pub fn skill_size() -> usize {
    SKILL_MARKDOWN.len()
}

/// The single skill entry used by `skills/list` and `skills/get`.
pub fn skill_entry() -> Value {
    let (name, description) = frontmatter();
    let uri = skill_uri();
    json!({
        "uri": uri,
        "frontmatter": { "name": name, "description": description },
        "resources": [{
            "uri": uri,
            "digest": skill_digest(),
            "size": skill_size(),
        }],
    })
}

/// Result of `skills/list`.
pub fn list_result() -> Value {
    json!({ "skills": [skill_entry()] })
}

/// Result of `skills/get` for the built-in skill, or `None` for another URI.
pub fn get_result(uri: &str) -> Option<Value> {
    if uri != skill_uri() {
        return None;
    }
    Some(json!({ "skill": skill_entry() }))
}

/// Result of `resources/list`.
pub fn resources_list() -> Value {
    let (name, description) = frontmatter();
    json!({
        "resources": [{
            "uri": skill_uri(),
            "name": name,
            "description": description,
            "mimeType": "text/markdown",
            "size": skill_size(),
        }],
    })
}

/// Result of `resources/read` for the built-in skill, or `None` for another URI.
pub fn resource_read(uri: &str) -> Option<Value> {
    if uri != skill_uri() {
        return None;
    }
    Some(json!({
        "contents": [{
            "uri": skill_uri(),
            "mimeType": "text/markdown",
            "text": SKILL_MARKDOWN,
        }],
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn frontmatter_matches_the_generated_contract() {
        let (name, description) = frontmatter();
        assert_eq!(name, "cospace-review");
        assert!(description.starts_with("Review CoSpace documents"));
    }

    #[test]
    fn digest_is_stable_and_prefixed() {
        assert_eq!(skill_digest().len(), "sha256:".len() + 64);
        assert!(skill_digest().starts_with("sha256:"));
    }
}
