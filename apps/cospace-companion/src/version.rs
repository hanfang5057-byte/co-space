//! Release identity of the running binary.
//!
//! The version is injected by `build.rs` from the shared release marker so a
//! published asset always reports the version it was built from.
#![deny(missing_docs)]

/// Stable semver reported by the bridge handshake and MCP `serverInfo`.
pub const COMPANION_VERSION: &str = env!("COSPACE_COMPANION_VERSION");

/// Bridge protocol implemented by this binary. Raise it only together with the
/// extension's supported range, keeping the previous version in range for at
/// least one release.
pub const BRIDGE_PROTOCOL_VERSION: u32 = 1;
/// Oldest bridge protocol this binary still serves.
pub const BRIDGE_PROTOCOL_MIN_SUPPORTED: u32 = 1;
/// Newest bridge protocol this binary serves.
pub const BRIDGE_PROTOCOL_MAX_SUPPORTED: u32 = 1;

/// MCP protocol revisions the reference server answers, oldest first.
pub const SUPPORTED_MCP_PROTOCOLS: [&str; 4] =
    ["2024-11-05", "2025-03-26", "2025-06-18", "2025-11-25"];

/// Pick the MCP revision to answer with.
///
/// A revision both peers know is echoed; an unknown revision falls back to the
/// newest revision this binary implements, matching the reference SDK.
pub fn negotiate_mcp_protocol(requested: Option<&str>) -> &'static str {
    match requested {
        Some(version) => SUPPORTED_MCP_PROTOCOLS
            .iter()
            .find(|known| **known == version)
            .copied()
            .unwrap_or_else(|| SUPPORTED_MCP_PROTOCOLS[SUPPORTED_MCP_PROTOCOLS.len() - 1]),
        None => SUPPORTED_MCP_PROTOCOLS[SUPPORTED_MCP_PROTOCOLS.len() - 1],
    }
}

/// Pick the bridge protocol shared with an extension's advertised range.
///
/// # Errors
///
/// Returns `UPDATE_EXTENSION` when the extension only speaks older protocols, or
/// `UPDATE_COMPANION` when this binary only speaks older protocols; the popup
/// uses the string to tell the user which side to update.
pub fn negotiate_bridge_protocol(min: u32, max: u32) -> Result<u32, &'static str> {
    let lowest = min.max(BRIDGE_PROTOCOL_MIN_SUPPORTED);
    let highest = max.min(BRIDGE_PROTOCOL_MAX_SUPPORTED);
    if lowest <= highest {
        return Ok(highest);
    }
    if max < BRIDGE_PROTOCOL_MIN_SUPPORTED {
        Err("UPDATE_EXTENSION")
    } else {
        Err("UPDATE_COMPANION")
    }
}
