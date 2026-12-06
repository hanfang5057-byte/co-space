# Repository Guidelines

## Architecture

- `packages/review-core/` owns host- and storage-independent review rules and use cases. It must not depend on browsers, DSH, UI, transports, storage implementations, or perform I/O.
- `packages/storage-sqlite/` and `packages/storage-indexeddb/` own backend schemas, transactions, mapping, and persistence. Both implement the same kernel storage port and pass the shared contract tests.
- `packages/adapter-contract/` defines the shared Review API and change events. DSH and browser adapters handle host authentication, transport, lifecycle, and capabilities; keep business decisions in the kernel.
- DSH MCP tools, authenticated HTTP/SSE routes, and SQLite profile run in the DSH plugin process; do not start a second DSH service. The browser extension is a separate path: its MCP Companion uses a user-private local IPC bridge to the extension, not a second review kernel.
- The kernel owns persisted resource IDs. CoSpace generates operation IDs for normal Agent writes; callers may provide a stable ID to replay an uncertain write. Persist results transactionally. Suggestions require user acceptance; send comments only after explicit user action.
- Keep DSH profiles single-writer. DSH routes use `ctx.webServer.register` with `auth: 'required'` and forward the admitted peer to host identity lookup. DSH and browser data profiles remain separate.
- Keep legacy discovery, backup, validation, conflict checks, and imports in dedicated migration scripts. Never overwrite or delete source data; migrations must be safe to retry.
- Local Server is retired from this workspace. Treat Local Server, Desktop, and Rust documents as historical unless explicitly marked current.

## Development and release

Use Node.js 22.22.2 or later. Run `npm install`, `npm run check`, `npm run build:dsh`, `npm run build:browser-extension`, and `npm run verify:dsh-package`. Run `npm run check:theme` after shared UI style changes. Build the browser Companion with `npm run build:browser-companion` when its entry point changes. Do not edit generated bundles or `dist/` by hand, or publish from the private workspace root. Keep product version surfaces aligned; do not describe an unreleased version as published. Preserve user data and previously published packages.

Use **squash merge** when merging pull requests into this repository. Do not create merge commits or use rebase merge for PRs.

## Diagnostics

Use `packages/diagnostics/` and `docs/29-unified-diagnostics-logging-plan.md`. Emit named events with stable error codes, validated fields, and `faultDomain` (`core`, `edge`, `external`, or `unknown`). Never log document/comment content, suggestions, prompts, tool arguments/results, credentials, cookies, local paths, full URLs, or raw exception messages/stacks. Use safe error mapping; validate correlation IDs and never treat them as authorization. Log operation IDs only when they pass shared UUID validation. Logging must be bounded and best-effort, and must not affect requests or transactions.

DSH uses its host logger. Browser diagnostics stay in a bounded memory buffer until the user chooses to copy/export validated events. MCP stdout is reserved for protocol frames; diagnostics use stderr where available. Do not claim host or platform support without testing it in that host/platform.
