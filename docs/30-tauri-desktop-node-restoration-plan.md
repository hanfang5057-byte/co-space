> **Historical plan:** Tauri Desktop and Local Server are not current workspace products. Current entry points are DSH and the browser extension; see [09](09-host-adapters-architecture.md).

# Tauri Desktop restoration plan (Node.js shared core)

## Decision

Restore CoSpace Desktop as a Tauri 2 application with the existing Node.js review core as its only production review implementation. Tauri/Rust is the native application shell and platform integration layer only; it must not contain or duplicate review-domain rules.

The desktop source is recoverable from Git. Commit `bba43da` contains the last complete Tauri desktop product before the product was removed. That implementation packaged a Node executable as a Tauri sidecar, ran the desktop HTTP/MCP entry points on Node, and called the then-shared JavaScript review packages. The code is a useful starting point, but its package versions, runtime packaging scripts, product endpoints, and assumptions predate the restored Local Server and current review UI. Restore selectively and adapt it to current package boundaries.

## Product and architecture boundaries

- DSH, Local Server, and Desktop use `packages/review-core/` as the one production review core.
- Desktop owns its own data home, runtime lifecycle, installer, app settings, and Agent setup. DSH and Local Server share the Local Server daemon data home.
- The Tauri shell owns windows, native dialogs, OS integration, secure command permissions, and launching or coordinating Node processes. It does not implement review semantics.
- A packaged Node runtime runs the same Node daemon and stdio MCP entry used by the current Local Server. It must not download Node or application code on first launch.
- The existing `packages/review-ui/` and `packages/transport-http/` are the UI and API integration points. Desktop-specific navigation, migration, Agent setup, diagnostics, and update UI stay in a thin Desktop adapter/shell.
- Keep stdio MCP available when the window is closed. Closing a window must not terminate an active Agent request. Coordinate upgrades and shutdown with active MCP and UI sessions.
- Keep loopback binding, per-install/profile credentials, Host/Origin checks, authenticated requests, least-privilege Tauri capabilities, and redacted diagnostics. Do not expose document content or credentials in logs.

## Restore versus reuse

| Area | Source and action |
|---|---|
| Tauri project, window configuration, icons, capability manifests, native command shell | Restore from `bba43da`, then review the permission surface and current Tauri dependencies. |
| Desktop layout, Agent connection guide, service/update screens, first-run migration flow | Restore the interaction structure and product copy selectively; update API routes and lifecycle behavior to current Local Runtime. |
| Review workbench and editor | Use current `packages/review-ui/` directly; do not restore the historical copy of the review UI. |
| Node daemon, MCP transport, HTTP API and persistence | Use current `packages/local-runtime/`, `packages/transport-mcp/`, `packages/transport-http/`, and `packages/review-core/`. Remove any stale duplicate bundles or old runtime implementations. |
| Historical desktop Node sidecar and esbuild packaging | Reuse the packaging approach, but rebuild the bundle from current workspace entries and pin/verify the bundled Node runtime for each target. |
| Agent setup and desktop migration | Recover the old product-edge implementation as a reference. Reconcile it with current installer behavior and explicit confirmation, backup, validation, and source-preservation requirements. |

## Implementation phases

### 1. Restore the shell and establish the current contract

Restore `apps/desktop` source from the last Node-core Tauri revision, while excluding generated `build/`, `dist/`, and Rust `target/` artifacts. Add the app back to the root workspace and lockfile. Replace historical imports and package scripts with current workspace package names and the current Node 22.22.2 minimum (or a separately pinned packaged runtime version).

Before feature work, write down the Desktop-to-Local-Runtime contract: daemon start/join/stop, MCP stdio launch, health/version check, UI session heartbeat, diagnostics export, and update drain. Keep this contract on existing authenticated interfaces where possible; add only narrow desktop endpoints if needed.

### 2. Make the current review workbench run in Tauri

Build the current shared review UI for Desktop and supply a Desktop adapter for export/save dialogs, clipboard, identity, document deep links, and document-change subscription. Verify the WebView can load assets and call the authenticated local API without weakening the loopback service checks. Reuse the current React workbench; port only Desktop navigation and native affordances.

### 3. Package Node, daemon, and stdio MCP

Bundle the daemon and MCP entry points from the current workspace and include a pinned Node executable for every supported OS/architecture. MCP configuration must use a stable installed launcher path and forward stdio without logging protocol output. Make runtime/app versions and protocol compatibility explicit. Exercise app-window and headless MCP startup against the same isolated Desktop data home.

### 4. Restore Desktop product flows

Bring back Agent setup, service status, diagnostics export, first-run setup, and update UI after their endpoints are aligned. Use explicit user action before writing Agent configuration or sending comments. Keep first-run data import opt-in: stop the old Local Server, take and verify a consistent backup, copy to the Desktop data home, validate records and SQLite integrity, preserve the source, and allow cancel/retry. Do not merge DSH data or create silently synchronized copies.

### 5. Updates, platform packaging, and release gates

Restore signed Tauri updating only after session drain, active-request handling, backup/recovery, and version compatibility are implemented against the Node daemon. Treat application replacement and database migration as separate recovery problems. Keep signing keys out of repository and PR builds.

Start with macOS arm64 as the development acceptance target because the prior product has the strongest local evidence there. Add Linux and Windows only after clean-machine package, startup, MCP, data-preservation, and upgrade checks. HarmonyOS PC is an exploratory target: do not claim Tauri support or ship a HarmonyOS build until the current HarmonyOS PC SDK, WebView, Rust target, Node runtime, package format, and MCP process model have been verified on target hardware. If the platform requires a native HarmonyOS shell, keep the Node daemon/core and MCP contract behind a platform adapter and replace only the shell/UI host as needed.

## Acceptance criteria

- DSH and Local Server builds continue to resolve the same `packages/review-core/`; Desktop introduces no second review implementation.
- A clean profile can launch the Desktop UI and a headless stdio MCP client without a system Node installation.
- UI and MCP operate concurrently on one Desktop data home; closing the window leaves active MCP work intact.
- Local service authentication, SSE change delivery, transactional writes, conflict detection, and user-controlled suggestion acceptance remain intact.
- Existing Local Server data is untouched until the user explicitly starts an import; failed or canceled import leaves the source usable.
- Agent configuration changes are scoped to CoSpace entries, recoverable on failure, and never overwrite conflicting user configuration silently.
- App upgrade waits for active sessions, preserves data, verifies the new daemon, and gives a recovery path when startup or migration fails.
- Supported-platform statements match completed target-machine checks; HarmonyOS remains unsupported/experimental until its separate feasibility gate passes.

## Immediate next work

1. Recover the shell source and icons/configuration from `bba43da` into a dedicated implementation branch without restoring historical generated artifacts.
2. Inventory each historical desktop endpoint against the current Local Server routes and mark it reuse, adaptation, or removal.
3. Build a minimal Tauri window using the current shared workbench and current Node daemon, then run isolated UI + stdio MCP smoke checks.
4. Only after that path works, restore migration, Agent setup, diagnostics, updater, and additional platform packaging.

