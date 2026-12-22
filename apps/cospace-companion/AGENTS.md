# Rust Companion guidelines

`apps/cospace-companion` is the user's local connector: it runs on their machine, talks to browsers and Agents, and must fail closed rather than panic or leak data.

## Safety and error handling

- Treat every byte from a socket, stdin, a file, the browser, or the environment as untrusted. Validate at the boundary into typed `serde` values before business logic; never unwrap untrusted data. Map failures to `ReviewError` with an existing safe code, user-facing message, structured details, and fault domain. A new error code must be added to the safe-code/fault-domain tables and captured contract.
- Do not add `anyhow`, `thiserror`, or a second public error envelope. `Display`/`Debug` must not expose document content, prompts, credentials, local paths, or raw exception text.
- Keep `#![deny(missing_docs)]` and `#![deny(unsafe_code)]`. A genuinely required FFI exception needs a narrow `#[allow(unsafe_code)]` with a `SAFETY` comment. Never use `unsafe` as a shortcut.
- Keep panicking shortcuts denied (`clippy::unwrap_used`, `clippy::expect_used`, `clippy::panic`) outside `#[cfg(test)]`; build-time invariants validated by tests are the only exception and need a message naming the invariant.
- Keep `edition = "2021"` and `Cargo.toml`'s `rust-version` as the real minimum. Raise it only in a dedicated change that updates the build workflow and README together.
- Formatting and lints are enforced: `cargo fmt` and `cargo clippy --all-targets` must be clean. Fix code rather than silencing a lint; the crate-wide `result_large_err` allow is the only current exception.

## Boundaries, limits, and I/O

- Read each channel's limit from one named constant (MCP line size, Native Messaging frame, bridge response, page size, range size) and enforce it before allocating. Never trust a peer-supplied length.
- Document offsets are UTF-16 code units; use the helpers in `json.rs`, reject offsets that split a surrogate pair, and keep protocol numbers on the shared JSON integer semantics.
- Bound every wait on another process or peer with a deadline. Prefer bounded receives, set socket timeouts where supported, cap in-flight work per client, and clean up on disconnect.
- Files written for the OS (manifests, sockets, installed binaries) use atomic replace, owner-only permissions where supported, and absolute paths. The binary never edits a user's Agent configuration, skill directory, or browser data; it registers only its own Native Messaging manifest and reports state.
- Reserve stdout for protocol frames; write diagnostics to stderr. Keep the Rust Companion free of Node.js and do not add a second business kernel: business rules stay in `review-core`, and Rust validates, forwards, and shapes.

## Verification and generated inputs

- Before committing run `npm run check:scope -- companion` (format, lint, tests). Cross-check targets you cannot execute (`cargo check --target x86_64-unknown-linux-gnu` and `--target x86_64-pc-windows-gnu`) and do not claim untested platform support.
- Cross-language contract data is generated from the TypeScript authority: run `npm run generate:mcp-contract` after tool/schema/error changes and `npm run check:companion-contract` after changing the reviewed fixture or contract inputs. Keep `npm run check:companion-skill` current after skill or version-marker changes. `contract/contract.json` is a reviewed fixed transcript; update it deliberately and review the diff, never by building a Node Companion. Keep `initialize.serverInfo.version` as `<companion-version>` so version bumps do not rewrite the fixture; the Rust replay asserts the compiled version strictly. `contract/conformance/` scenarios are shared behavior fixtures; extend them when behavior changes.
- Add a unit test for pure logic and an integration test for anything crossing a process or socket boundary. Keep dependencies minimal (standard library first, no async runtime); do not add a crate for a single function. Avoid broad reformatting of untouched modules.
