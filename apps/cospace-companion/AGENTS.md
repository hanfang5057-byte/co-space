# Rust Companion guidelines

Apply these whenever modifying `apps/cospace-companion`. That crate is the product's local connector: it runs on a user's machine, talks to a browser and an Agent, and must fail closed rather than panic or leak data.

## Configuration

- Keep `edition = "2021"` and make the declared `rust-version` the real minimum. Raise it only in a dedicated change that updates the build workflow and the README together.
- `cargo fmt` owns formatting and `cargo clippy --all-targets` owns lints; both must be clean. Fix the code instead of silencing a lint. When a lint is genuinely wrong for this crate, allow it narrowly and say why in a comment — the crate-wide `result_large_err` allow is the only current example.
- Keep `#![deny(missing_docs)]` on the crate root and document every public item with `///`; document each module's contract with `//!`.
- Keep `unsafe` out of the crate: `#![deny(unsafe_code)]`, with a narrow `#[allow(unsafe_code)]` around a documented FFI call and a `SAFETY` comment. Do not add an `unsafe` block to avoid a safe API.
- Deny the panicking shortcuts (`clippy::unwrap_used`, `clippy::expect_used`, `clippy::panic`) on the library and binary targets; allow them only inside `#[cfg(test)]` code.

## Type design

- Model protocol values with `struct`/`enum` plus `serde` derives. Validate at the boundary and convert into typed values before logic; do not pass `serde_json::Value` deep into code when a typed shape is possible.
- Use newtypes or validated constructors for identifiers and versions when a bare `String` would allow a mix-up.
- Take `&str`/`&[T]` parameters and return owned values; use `impl Into<String>` only at API edges.
- Keep the error type cheap to pass by value. If a lint complains about its size, justify the allow rather than boxing every error path.

## Error handling and panics

- Return `Result` from every fallible operation. `unwrap`, `expect` and `panic!` are reserved for build-time invariants (embedded data validated by tests) and for tests, and every occurrence needs a message that names the invariant.
- Never unwrap data from a socket, stdin, a file, an environment variable or the browser. Map it to `ReviewError` with an existing safe code.
- `ReviewError` is the only failure shape that may reach an Agent: stable code, user-facing message, structured details, fault domain. Adding a new code means adding it to the safe-code and fault-domain lists deliberately, and updating the captured contract.
- Keep `Display`/`Debug` free of document content, prompts, credentials, local paths and raw exception text; diagnostics carry stable codes.
- Do not add `anyhow` or `thiserror`. One error type keeps the public envelope consistent across every tool.

## Boundaries and limits

- Treat every byte read from a socket, stdin or a file as untrusted: bound the length before parsing, reject unknown shapes, and never trust a length prefix from the peer.
- Keep each channel's limit in one named constant (MCP line size, Native Messaging frame, bridge response, page size, range size) and enforce it before allocating.
- Document offsets are UTF-16 code units because the extension uses them; convert through the helpers in `json.rs` and reject offsets that split a surrogate pair.
- Files written for the OS (manifests, sockets, installed binaries) use atomic replace (temporary file plus rename), owner-only permissions where the platform supports them, and absolute paths.
- The binary never edits a user's Agent configuration, skill directory or browser data. It registers only its own Native Messaging manifest and reports state.

## Concurrency and timeouts

- Every wait on another process has a deadline. Prefer a bounded `recv_timeout` over an unbounded `recv`, and set socket timeouts where the transport supports them, so a dead peer cannot pin a thread.
- Bound per-connection work: one in-flight request per client, a cap on pending replies, and cleanup when a client disconnects.
- Reserve stdout for protocol frames; write diagnostics to stderr.

## Coding conventions

- `lower_snake_case` for functions, modules and locals, `UpperCamelCase` for types, `SCREAMING_SNAKE_CASE` for constants; avoid abbreviations except established ones (`mcp`, `id`, `url`).
- Prefer explicit imports; the `interprocess` prelude is the documented exception.
- Split a module before it grows past roughly 800 lines, and keep each tool's validation, bridge call and result shaping together.
- Group imports as `std`, external crates, then `crate`; let `cargo fmt` settle the rest.
- Prefer `is_some_and`, `let ... else` and early returns over nested `match`/`if` chains that only unwrap one shape.

## Verification and scope

- Before committing run `cargo fmt --check`, `cargo clippy --all-targets`, and `cargo test` (or `npm run test:companion`).
- Cross-check targets you cannot execute: `cargo check --target x86_64-unknown-linux-gnu` and `cargo check --target x86_64-pc-windows-gnu`. Do not claim platform support that has not at least compiled, and say which platforms were only cross-checked.
- Keep generated inputs current: `npm run check:companion-contract` after touching tools, schemas or error envelopes, and `npm run check:companion-skill` after touching the skill or the version marker.
- Add a test for every behaviour change: a unit test for pure logic, an integration test for anything crossing a process or socket boundary.
- Keep dependencies minimal and justified: standard library first, then small maintained crates. Do not add a crate for one function, and do not add an async runtime to this crate.
- Avoid broad reformatting of untouched modules; keep the diff focused.
