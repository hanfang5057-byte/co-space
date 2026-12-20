# Repository Guidelines

Find the relevant module and focused tests in the [task index](docs/task-index.md). Read `DESIGN.md` for the long-term design intent and tradeoffs that must not be changed to fit an implementation. Read [the Rust Companion guidelines](apps/cospace-companion/AGENTS.md) before changing that crate, even from the repository root.

## Architecture essentials

- `packages/review-core/` owns host- and storage-independent review rules and use cases. It must not depend on browsers, DSH, UI, transports, storage implementations, or I/O.
- `packages/storage-sqlite/` and `packages/storage-indexeddb/` own their schemas, transactions, mapping, and persistence. Both implement the same kernel storage port and pass the shared contract tests. DSH runs its tools, authenticated HTTP/SSE routes, and SQLite profile in the single-writer plugin process; do not start a second DSH service. The browser extension uses its own IndexedDB profile, and its Rust MCP Companion only bridges through private local IPC (never a second review kernel).
- `packages/adapter-contract/` owns the shared Review API and change events. `packages/host-api/` is the authoritative dispatcher. Hosts own authentication, transport, lifecycle, capabilities, and host-specific link enrichment; business decisions stay in the kernel.
- MCP tools must go through the typed service port or a declared private kernel bridge, never construct or bypass `ReviewKernel`. The public tool schemas, descriptions, defaults, bounds, output shapes, and error domains have single authorities in `packages/transport-mcp/tool-contract.ts` and `packages/diagnostics`; shared behavior fixtures live in `apps/cospace-companion/contract/conformance/`.
- Do not hand-edit generated contract, locale, agent-label, or token outputs. Run the owning generator (`npm run generate:mcp-contract`, `npm run generate:locales`, `npm run generate:agents`, `npm run generate:popup-tokens`, `npm run sync:companion-codes` as applicable); `npm run check` verifies generated files are current.
- `apps/agent-co-space/` holds the shared Companion version/native-host constants imported by the browser extension and the minimal legacy Node harness used only to capture the historical wire contract (`scripts/companion-contract.mts`). It ships no installer or CLI; do not point users at it. Local Server and Desktop implementations are not part of the workspace; do not infer current product behavior from external historical material.

## Behaviour and data safety

- Suggestions are proposals: they require explicit user acceptance before changing a document. Comments are sent only after explicit user action. An uncertain send outcome is never silently retried or re-sent; retries keep the operation identity until the outcome is known.
- Persisted review data is untrusted on read. Validate at the boundary and keep one shared domain decoder/invariant implementation. Document and tree transactions validate the final canonical state and commit domain data, operation replay records, and change events atomically.
- A stored format change converts where the data lives, on open, with a verified backup. Conversion is additive, retry-safe, and fails closed. Never overwrite or delete source data or silently skip unreadable records. Discovery, backup, validation, conflict checks, and imports across homes remain explicit user-run scripts; see `docs/data-upgrades.md`.
- Never log document/comment content, suggestions, prompts, tool arguments/results, credentials, cookies, local paths, full URLs, or raw exception text. Use `packages/diagnostics` named events, stable safe error codes, validated fields, and `faultDomain`.
- UI copy belongs in the canonical catalogs `packages/locales/review/{en,zh}.json` and `packages/locales/extension/{en,zh}.json`; keep both languages in parity and generate derived files. Hosts own locale selection; do not add a separate language preference or switch.

## Development and verification

- Use Node.js 22.22.2 or later and Rust 1.85 or newer. Install dependencies only when needed (`npm ci` for a clean install). Treat JSON, HTTP, environment variables, and browser storage as untrusted and validate them before business logic.
- Follow test-driven development (TDD) for new features, behavior changes, and bug fixes. Before changing production code, write or update a focused test and confirm it fails for the expected reason (Red). For bugs, the test must reproduce the defect. Make the smallest change that passes the test (Green), then refactor as needed while keeping tests green (Refactor). Rerun the focused test and the affected module tests.
- Choose checks from the files changed. `npm run check` is the full workspace gate (its npm lifecycle runs `precheck` first); `npm run check:scope -- <module>` and `npm run check:case -- <test-file> [case]` are the focused entries. A skipped or unmatched selected case fails. Use `npm run check:coverage` with Node 24 to reproduce CI coverage floors.
- Build verification: `npm run verify:dsh-package` builds and validates the DSH package (do not also run `build:dsh` for the same pass); `npm run build:browser-extension`; `npm run build:companion` and `npm run test:companion` for Rust. Run `npm run check:companion-skill` and `npm run check:companion-contract` when the skill, version marker, or tool contract changes. Build outputs belong to their owning product; never edit generated bundles or build directories by hand.
- Keep changes focused. Preserve behavioral guarantees and coverage thresholds. Change assertions only when the intended behavior warrants it. For fixes, check other paths subject to the same constraint. Put enforceable constraints in code, tests, or CI; keep temporary plans in `docs/` only while they are needed, then remove them.

### Branches, review, and releases

- `main` is the only long-lived branch. Create a short-lived `feat/...` or `fix/...` branch, open a PR to `main` with the checks actually run, and squash-merge after required CI passes. Never push directly to protected `main`.
- Auto-merge is opt-in per PR and never creates or moves release tags. Follow [the release runbook](docs/releasing.md) before changing a version or publishing. A release candidate is prepared on `main`, approved by its protected product tag, and published without rebuilding or changing its bytes. Never edit a protected tag or replace candidate bytes in place; fix forward with a new version.
- Use ordinary Git credentials and manual PRs for this repository. Do not add repository-specific bots, delivery state, labels, or automatic test-and-repair workflows.
