//! Tool catalog captured from the reference TypeScript companion.
//!
//! `tools/list` and the server `instructions` are generated data, not prose
//! written here: the fixture is captured from the reference server by
//! `scripts/companion-contract.mts`, and the contract test fails when this
//! binary drifts from it.
#![deny(missing_docs)]

use std::sync::OnceLock;

use serde_json::Value;

/// Captured catalog: MCP capabilities, instructions and the eight tool schemas.
const CATALOG_JSON: &str = include_str!("../../contract/catalog.json");

/// Parsed catalog shared by every request.
pub struct Catalog {
    /// Capability object returned by `initialize`.
    pub capabilities: Value,
    /// Server instructions returned by `initialize`.
    pub instructions: String,
    /// Tool definitions returned by `tools/list`.
    pub tools: Value,
}

static CATALOG: OnceLock<Catalog> = OnceLock::new();

/// Borrow the parsed catalog, parsing it on first use.
///
/// The catalog is compiled into the binary and validated by the contract test,
/// so a malformed value is a broken build rather than a runtime condition; the
/// only correct response is to fail fast with the parse error.
#[allow(clippy::panic)]
pub fn catalog() -> &'static Catalog {
    CATALOG.get_or_init(|| {
        let parsed: Value = serde_json::from_str(CATALOG_JSON)
            .unwrap_or_else(|error| panic!("companion contract catalog is invalid: {error}"));
        let capabilities = parsed
            .get("capabilities")
            .cloned()
            .unwrap_or_else(|| panic!("companion contract catalog has no capabilities"));
        let instructions = parsed
            .get("instructions")
            .and_then(Value::as_str)
            .unwrap_or_else(|| panic!("companion contract catalog has no instructions"))
            .to_string();
        let tools = parsed
            .get("tools")
            .cloned()
            .unwrap_or_else(|| panic!("companion contract catalog has no tools"));
        Catalog {
            capabilities,
            instructions,
            tools,
        }
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_catalog_exposes_eight_named_tools() {
        let tools = catalog()
            .tools
            .as_array()
            .expect("tools must be an array")
            .iter()
            .map(|tool| tool["name"].as_str().expect("tool name").to_string())
            .collect::<Vec<_>>();
        assert_eq!(tools.len(), 8);
        assert!(tools.contains(&"space_document_read".to_string()));
    }
}
