# 09 · CoSpace Host Architecture

## Supported entry points

CoSpace has two active entry points: the DSH plugin and the standalone Node.js Local Server. Both use the shared JavaScript review core and MCP contract. The Local Server starts through `npx` in WorkBuddy or through its CLI, and provides the browser review application, local HTTP API, and stdio MCP bridge. DSH embeds the shared UI in its host and registers MCP and HTTP routes with DSH.

The Local Server daemon is the sole owner of the shared production data home used by Local Server and DSH. DSH connects through authenticated loopback RPC and forwards daemon change events through its authenticated host route; it never opens the database or starts a second writer. Its UI/API authentication, admitted-peer identity lookup, native agent registration, and comment delivery remain DSH-host responsibilities. `node scripts/migrate-data.mjs --from dsh` imports legacy DSH data offline with verified backups and all-or-nothing ID conflict handling. Desktop product code and the Rust production core were removed from this branch; already published releases and their user data are preserved.

The daemon/shared review core assigns IDs to persisted resources such as documents, folders, and comments. Callers provide an operation ID when a write must be retryable; the daemon commits the operation result and new resource in the same transaction so a replay returns the original ID. Host and UI layers may create operation IDs, but must not choose resource IDs.

## Dependency direction

```mermaid
flowchart LR
  WORKBUDDY[WorkBuddy] -->|stdio / npx| LOCAL[apps/local-server]
  LOCAL --> RUNTIME[packages/local-runtime]
  LOCAL --> MCP[packages/transport-mcp]
  LOCAL --> HTTP[packages/transport-http]
  LOCAL --> UI[packages/review-ui]
  DSH[DSH host] --> ADAPTER[adapters/dsh]
  ADAPTER --> HOSTAPI[packages/host-api]
  ADAPTER --> MCP
  ADAPTER --> HTTP
  ADAPTER --> UI
  MCP --> CORE[packages/review-core]
  HTTP --> CORE
  HOSTAPI --> CORE
  RUNTIME --> CORE
  UI --> CONTRACT[packages/adapter-contract]
```

Applications and host adapters depend inward on shared packages. Shared packages do not depend on a product, host SDK, or each other in a way that reverses this direction. The review core is the production authority for review rules, persistence, migrations, and conflict handling.

## Package responsibilities

| Package | Responsibility |
| --- | --- |
| `packages/review-core/` | Review semantics, SQLite persistence, migrations, and domain errors |
| `packages/local-runtime/` | Node.js local daemon, authenticated loopback API, MCP clients, sessions, SSE, and lifecycle |
| `packages/host-api/` | Host-neutral service facade and injected callbacks |
| `packages/adapter-contract/` | Versioned host capabilities and runtime negotiation |
| `packages/review-ui/` | Shared browser review surface and document synchronization |
| `packages/transport-mcp/` | Shared MCP tools, schemas, and execution handlers |
| `packages/transport-http/` | HTTP route handlers over core operations |
| `adapters/dsh/` | DSH registration, peer forwarding, host UI bridge, and plugin packaging |
| `apps/local-server/` | Local Server CLI, package installer, browser assets, and WorkBuddy Skill |
| `apps/site/` | Public install site |

`dist/` contains generated package builds and must not be edited by hand.

## Host boundaries

The local protocol is one explicit, monotonically increasing version. Increment it for every incompatible RPC, session, lifecycle, or data-layout change; `npm run verify:protocol-version` compares it with the change base and rejects a layout bump without a protocol bump or any version decrease. Every MCP session open/heartbeat/close and every agent RPC carries the expected protocol version, which the daemon checks before accepting the operation. Package SemVer may advance without changing the protocol when the contract remains compatible.

DSH owns plugin registration, host route admission, peer identity lookup, session/workspace integration, and plugin lifecycle. Browser-facing DSH routes use `ctx.webServer.register` with `auth: 'required'`; host admission occurs before route dispatch. The plugin forwards the admitted peer to host identity lookup and closes its SSE streams during unload.

Local Server owns its profile lock, service lifecycle, credentials, local HTTP routes, and browser session handling. It binds to loopback, validates request host/origin and tokens, and sends document changes over authenticated SSE. WorkBuddy launches the stdio process with npx; its `runtime` declaration supplies a managed Node runtime on supported WorkBuddy versions. MCP process and daemon idle timers do not terminate live tools or pages with possible drafts.

Shared UI receives a neutral adapter context and does not inspect DSH SDK objects, host identifiers, or transport implementations. Host operations are optional, capability-gated, and have an explicit fallback. Core behavior changes require prior user consent; no host adapter may silently accept suggestions or send comments.

## Removal and release boundary

The Desktop product and Rust workspace are not active build or release targets on this branch. Their historical plans remain in `docs/20-desktop-product-plan.md`, `docs/21-release-automation.md`, `docs/24-desktop-rust-native-migration-plan.md`, and `docs/25-rust-shared-core-architecture.md`; those records do not describe the current product or runtime.

The former standalone WorkBuddy Connector was also removed as an active adapter. Its historical plans in `docs/10-workbuddy-connector-development-plan.md` and `docs/17-workbuddy-agent-install-design.md` are not installation instructions. Current WorkBuddy installation is the Local Server stdio MCP configuration described in `apps/local-server/README.md`.

Keep the Local Server npm package, DSH plugin package, and site in sync. Do not describe the Local Server branch as installable from `@latest` until its explicit release intent is merged and the publish workflow verifies registry visibility. Preserve previously published packages and all user data.
