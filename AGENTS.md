# Repository Guidelines

Find entry points and focused tests in the [task index](docs/task-index.md).

Read [the Rust Companion guidelines](apps/cospace-companion/AGENTS.md) before changing `apps/cospace-companion/`, including when working from the repository root.

## Architecture

- `packages/review-core/` owns host- and storage-independent review rules and use cases. It must not depend on browsers, DSH, UI, transports, storage implementations, or perform I/O.
- `packages/storage-sqlite/` and `packages/storage-indexeddb/` own backend schemas, transactions, mapping, and persistence. Both implement the same kernel storage port and pass the shared contract tests.
- `packages/adapter-contract/` defines the shared Review API and change events. DSH and browser adapters handle host authentication, transport, lifecycle, and capabilities; keep business decisions in the kernel.
- DSH MCP tools, authenticated HTTP/SSE routes, and SQLite profile run in the DSH plugin process; do not start a second DSH service. The browser extension is a separate path: its MCP Companion uses a user-private local IPC bridge to the extension, not a second review kernel.
- `packages/transport-mcp/tool-contract.ts` is the single authority for public MCP tool schemas, descriptions, defaults, bounds, output shapes, and annotations (tool names come from `packages/agent-contract`). Bridge and safe error-code tables stay in `kernel-bridge.ts` and `packages/diagnostics`. Generate Rust-consumed contract data only with `npm run generate:mcp-contract`; never hand-edit `apps/cospace-companion/contract/mcp-contract.json` or `src/mcp_contract_generated.rs`. Shared behavioral fixtures live in `apps/cospace-companion/contract/conformance/` and are executed against real TypeScript and Rust MCP paths; see `docs/mcp-contract.md`. MCP tools must call the typed service port or the explicit kernel bridge rather than construct or bypass `ReviewKernel`, and common public results do not include host-specific `reviewUrl`/`documentLink` enrichment.
- Tool string limits count Unicode code points (combining marks separately), not UTF-16 units; only document offsets/ranges are UTF-16. JSON integral numbers (`1`, `1.0`, `1e0`, `-0.0`) share one safe-integer meaning through Rust validation and execution. `createToolSpecs` validates canonical schemas before any tool body for DSH native tools too; schema failure must preempt state mutation. The Rust schema-derived drift test must remain green when adding/changing input fields, types, enums or bounds.
- The kernel owns persisted resource IDs. CoSpace generates operation IDs for normal Agent writes; callers may provide a stable ID to replay an uncertain write. Persist results transactionally. Suggestions require user acceptance; send comments only after explicit user action.
- Keep DSH profiles single-writer. DSH routes use `ctx.webServer.register` with `auth: 'required'` and forward the admitted peer to host identity lookup. DSH and browser data profiles remain separate.
- Data-format changes are converted where the data lives, on open, with a verified backup; a user must never need a command that only exists in this repository. Discovery, backup, validation, conflict checks, and imports across homes or products stay in the scripts. `docs/data-upgrades.md` is the reference. Never overwrite or delete source data; migrations must be safe to retry.
- The browser MCP Companion is the Rust binary in `apps/cospace-companion/`: one executable that serves both `mcp` (stdio) and the browser Native Messaging Host, with no Node.js runtime. `apps/agent-co-space/` is the legacy Node.js reference, kept only because `scripts/companion-contract.mts` captures its wire contract and `apps/cospace-companion/tests/contract.rs` replays it; do not point users at that installer. Local Server and Desktop implementations are still not part of the workspace, and do not infer active product behavior from external historical material.

## Development and release

Use Node.js 22.22.2 or later. Install dependencies only when needed; use `npm ci` for a clean install and `npm install` when intentionally changing dependencies. Choose validation and builds based on the files changed; do not build unrelated products by default. `npm run check` runs the full workspace checks. For targeted product validation:

- List test modules with `npm run check:scope -- --list`, then run `npm run check:scope -- <module>`. The runner builds the DSH client only for tests that read its bundle.
- Use `npm run check:case -- <test-file> [exact case name]` for Node tests and Rust integration tests. For Rust library unit tests, use `npm run check:case -- companion <full Rust test name>`. Copy the `Reproduce` line from failures. A selected case that is skipped or absent is a failed verification.
- Run the reproducer before implementing a behavior fix, then rerun it and the affected module after the change. `npm run check` verifies tracked generation outputs; run the relevant generator explicitly to update them.
- PR checks select `migration`, `sending`, and the packaged extension plus Companion round trip using the changed paths in `scripts/check-pr-scope.mts`. Use `npm run check:coverage` with Node 24 to reproduce the CI branch floors for the kernel, SQLite, IndexedDB, HTTP, and MCP. UI and native boundaries are exercised through the browser and Companion behavior tests.

- DSH development build: `npm run build:dsh`. Package verification: `npm run verify:dsh-package`, which builds DSH as part of verification; do not run both for the same verification pass.
- Browser extension: `npm run build:browser-extension`.
- Rust Companion: `npm run build:companion` and `npm run test:companion` (Rust 1.85 or newer); run `npm run check:companion-skill` and `npm run check:companion-contract` when the skill, version marker, or tool contract changes.
- Legacy MCP Companion: `npm run build:browser-companion`; run `npm run pack:check --prefix apps/agent-co-space` when validating its package.
- Site: `npm run build:site` when site sources change.
- Shared UI styles: `npm run check:theme`.

Build outputs are scoped to their owning product: the DSH package is `adapters/dsh/dist`, the site is `apps/site/dist`, the unpacked browser extension is `apps/browser-extension/dist/unpacked`, and release tarballs are under `artifacts/npm-packages`. Link a DSH development profile to `adapters/dsh/dist`; do not use the retired root `dist/dsh-plugin` path. Do not edit generated bundles or build output directories by hand, or publish from the private workspace root. Keep product version surfaces aligned; do not describe an unreleased version as published. Preserve user data and previously published packages. Put enforceable constraints in code, tests, or CI. Keep temporary plans in `docs/` only while the work needs them, and remove them after the decision is implemented. Keep product usage in the relevant `README.md`. The DSH package's `adapters/dsh/package-docs/` is product content and remains in use.

### Merging and publishing

- `main` is the only long-lived branch. Create short-lived `feat/...` or `fix/...`
  branches from `main`, open a PR to `main`, and squash-merge it after required
  CI passes. Never push directly to protected `main`.
- Auto-merge is opt-in per PR and only applies to code after required checks.
  Never use it to create or move release tags.
- Before changing a release version or publishing, follow the
  [release runbook](docs/releasing.md). Merging a version bump publishes nothing.
  Run the product's `Prepare` workflow on `main`, inspect its draft candidate,
  then create the protected product tag at that exact candidate commit.
  `dsh-v*` and `companion-v*` publish automatically; `extension-v*` approves the
  ZIP, and Chrome Web Store submission remains a separate manual step.
- Never edit a protected release tag or replace candidate bytes in place. Fix
  forward with a new version.

## TypeScript

- Keep NodeNext ESM resolution and the existing TypeScript strictness settings. Handle missing indexed values and narrow caught errors from `unknown`.
- Treat JSON, HTTP, environment variables, and browser storage as untrusted. Validate them at the boundary before passing them to business logic. Prefer existing validators. Avoid `any` and assertions that bypass validation.
- Prefer interfaces for object shapes and discriminated unions for multi-state objects. Document public types, their fields, and primary functions. Handle asynchronous failures and avoid mutating shared data.
- Before committing TypeScript changes, run `npm run typecheck`, `npm run lint`, and `npm run format:check`. Keep changes focused, preserve lint rules, and add dependencies only when necessary.

## Internationalization

- `packages/locales/review/{en,zh}.json` and `packages/locales/extension/{en,zh}.json` are the only editable UI translation catalogs. Add every new user-visible string to both languages; do not hardcode translated UI copy or duplicate it in a host-specific file.
- Keep keys stable and namespaced by source catalog. Keep placeholder names and order identical across `en` and `zh`; do not translate runtime values such as document names, commands, IDs, or versions.
- Run `npm run generate:locales` after catalog changes. It validates the catalogs and regenerates the Chrome message map and `_locales` files. Do not hand-edit generated locale files or `dist/` output.
- DSH selects the active language through its host locale service (`ctx.locale.register`/`bind`). The browser extension uses Chrome i18n (`chrome.i18n.getMessage`, `default_locale: en`, `_locales/en` and `_locales/zh_CN`). Do not add a separate browser locale detector, persisted language preference, or language switch.
- `npm run check:locales` validates locale key/placeholder parity and manifest localization. `npm run check` runs this check as part of precheck.

## Diagnostics

Use `packages/diagnostics/`. Emit named events with stable error codes, validated fields, and `faultDomain` (`core`, `edge`, `external`, or `unknown`). Never log document/comment content, suggestions, prompts, tool arguments/results, credentials, cookies, local paths, full URLs, or raw exception messages/stacks. Use safe error mapping; validate correlation IDs and never treat them as authorization. Log operation IDs only when they pass shared UUID validation. Logging must be bounded and best-effort, and must not affect requests or transactions.

DSH uses its host logger. Browser diagnostics stay in a bounded memory buffer until the user chooses to copy/export validated events. MCP stdout is reserved for protocol frames; diagnostics use stderr where available. Do not claim host or platform support without testing it in that host/platform.

## Local changes

- Use ordinary Git credentials, a normal branch, and focused local checks for your
  change. Commit and push that branch without any repository-specific bot,
  delivery state, evidence record, or label workflow.
- Open a pull request manually when review or a protected branch is needed.
  Describe what changed and which checks ran. CI supplies technical feedback;
  there is no automated test-and-repair or readiness bot.
- Maintainers review and merge manually, or opt a specific PR into auto-merge
  after required checks. Never bypass branch protection. Publishing remains a
  separate explicit candidate-and-tag workflow described in the
  [release runbook](docs/releasing.md).
