//! CoSpace Companion: MCP stdio server and browser Native Messaging Host.
//!
//! The binary keeps every business decision in the browser extension. It owns
//! only the local transport between an Agent's MCP client and the extension:
//!
//! ```text
//! Agent ── MCP over stdio ──▶ mcp ── local socket ──▶ host ──▶ browser extension
//! ```
//!
//! `mcp` and `host` are the same executable in two modes. The browser launches
//! it with the extension origin as the first argument; the Agent config calls
//! it with `mcp`. The release and deployment runbooks are
//! `docs/releasing.md` and `docs/edgeone-makers-deployment.md`.
#![deny(missing_docs)]
#![deny(unsafe_code)]
#![deny(clippy::unwrap_used, clippy::expect_used, clippy::panic)]
#![cfg_attr(test, allow(clippy::unwrap_used, clippy::expect_used, clippy::panic))]
// `ReviewError` carries a code, message, details and domain so tool results can
// be rendered without re-validating anything. Boxing it would push allocation
// into every error path for no measurable gain in a process that handles one
// request at a time.
#![allow(clippy::result_large_err)]

pub mod agents;
pub mod bridge;
pub mod dev_session;
pub mod diagnostics;
pub mod doctor;
pub mod error;
pub mod framing;
pub mod host;
pub mod ids;
pub mod install;
pub mod json;
pub mod label;
mod label_generated;
pub mod mcp;
mod mcp_contract_generated;
pub mod paths;
mod preview;
mod preview_upgrade;
pub mod update;
pub mod version;
