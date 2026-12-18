//! Tool catalog generated from the authoritative TypeScript MCP contract.
//!
//! `tools/list`, capabilities, and server instructions are derived from
//! `packages/transport-mcp/tool-contract.ts` by
//! `scripts/generate-mcp-contract.mts`. The generated artifact is embedded at
//! compile time; tests reject a stale artifact or a catalog/handler mismatch.
#![deny(missing_docs)]

use std::sync::OnceLock;

use serde_json::Value;

/// Generated contract containing the MCP capabilities, instructions, and tool schemas.
const CONTRACT_JSON: &str = include_str!("../../contract/mcp-contract.json");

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

#[cfg(test)]
fn published_tools_match(tools: &Value, handlers: &[&str]) -> bool {
    let Some(items) = tools.as_array() else {
        return false;
    };
    let names: Option<Vec<&str>> = items
        .iter()
        .map(|tool| tool.get("name").and_then(Value::as_str))
        .collect();
    names.is_some_and(|names| names == handlers)
}

/// Borrow the parsed catalog, parsing it on first use.
///
/// The catalog is compiled into the binary and validated by the contract test,
/// so a malformed value is a broken build rather than a runtime condition; the
/// only correct response is to fail fast with the parse error.
#[allow(clippy::panic)]
pub fn catalog() -> &'static Catalog {
    CATALOG.get_or_init(|| {
        let parsed: Value = serde_json::from_str(CONTRACT_JSON)
            .unwrap_or_else(|error| panic!("companion contract catalog is invalid: {error}"));
        let catalog = parsed
            .get("catalog")
            .unwrap_or_else(|| panic!("companion contract has no catalog"));
        let capabilities = catalog
            .get("capabilities")
            .cloned()
            .unwrap_or_else(|| panic!("companion contract catalog has no capabilities"));
        let instructions = catalog
            .get("instructions")
            .and_then(Value::as_str)
            .unwrap_or_else(|| panic!("companion contract catalog has no instructions"))
            .to_string();
        let tools = catalog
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
        assert_eq!(
            tools.iter().map(String::as_str).collect::<Vec<_>>(),
            crate::mcp_contract_generated::TOOL_NAMES
        );
        assert!(published_tools_match(
            &catalog().tools,
            crate::mcp_contract_generated::TOOL_NAMES
        ));
    }

    #[test]
    fn a_catalog_handler_mismatch_is_rejected() {
        let mut extra = catalog().tools.clone();
        extra
            .as_array_mut()
            .expect("catalog tools must be an array")
            .push(serde_json::json!({ "name": "space_new_unregistered" }));
        assert!(!published_tools_match(
            &extra,
            crate::mcp_contract_generated::TOOL_NAMES
        ));
        let mut missing = catalog().tools.clone();
        missing
            .as_array_mut()
            .expect("catalog tools must be an array")
            .pop();
        assert!(!published_tools_match(
            &missing,
            crate::mcp_contract_generated::TOOL_NAMES
        ));
        assert!(!published_tools_match(
            &catalog().tools,
            &["space_document_read"]
        ));
    }
}
