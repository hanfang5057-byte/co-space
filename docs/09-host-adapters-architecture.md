# 09 · CoSpace System Architecture

This page records the current architecture. The normative adapter contract is [14 · Adapter Integration Contract](14-adapter-integration.md).

## Current dependency direction

```mermaid
flowchart LR
  HOST[DSH host] --> DSH[adapters/dsh]
  DESKTOP[Desktop] --> RUNTIME[packages/local-runtime]
  DESKTOP --> CONTRACT[adapter-contract]
  DESKTOP --> UI[review-ui]
  DSH --> CONTRACT[adapter-contract]
  DSH --> HOSTAPI[host-api]
  RUNTIME --> HOSTAPI
  HOSTAPI --> CORE[review-core]
  DSH --> UI[review-ui]
  DSH --> MCP[transport-mcp]
  RUNTIME --> MCP
  DSH --> HTTP[transport-http]
  RUNTIME --> HTTP
  UI --> CONTRACT
  MCP --> CORE
  HTTP --> CORE
```

The dependency direction is inward from each product edge. The review core does not know which host is using it. DSH owns plugin registration, its resource URI, account lookup, conversation and workspace integration, service lifecycle, and plugin packaging. Desktop owns its Tauri shell, bundled Node runtime, MCP launcher, updates and packaging; the shared local runtime owns its daemon, HTTP/MCP services and endpoint protocol. Desktop can configure WorkBuddy as an Agent client, but that is a Desktop feature, not a WorkBuddy host adapter. The core owns document and review semantics. Shared UI receives a neutral adapter context and does not inspect DSH SDK objects or transport implementations.

## Package responsibilities

| Package | Responsibility |
| --- | --- |
| `packages/review-core/` | Space service, local SQLite persistence, review transactions and domain errors |
| `packages/host-api/` | Shared service facade composed from review services and optional host callbacks |
| `packages/adapter-contract/` | Versioned host capability names, declaration validation, runtime capability intersection, TypeScript declarations |
| `packages/review-ui/` | Shared review surface; consumes the core API and optional adapter capabilities |
| `packages/transport-mcp/` | Host-independent MCP facade over core operations |
| `packages/transport-http/` | Host-independent HTTP handler over core operations |
| `adapters/dsh/` | DSH runtime composition, host bridge, capability declaration and distribution |
| `packages/local-runtime/` | Local daemon, lifecycle and endpoint protocol |
| `apps/desktop/` | Tauri desktop workbench, bundled runtime and platform distribution |
| `apps/site/` | Public installation site |
| `dist/` | Generated package builds and final platform release artifacts; never edit by hand |

## Adapter removal record

The standalone WorkBuddy Connector was removed as an active product and adapter. Its implementation, build paths, website install flow, and current-product documentation are no longer part of the workspace. `docs/10-workbuddy-connector-development-plan.md` and `docs/17-workbuddy-agent-install-design.md` are retained as historical records and must not be treated as implementation or release plans. Desktop's WorkBuddy MCP/Skill setup remains under `apps/desktop/`; it is an Agent client integration owned by the Desktop product, not a separate entry in `adapters/`. Historical references do not participate in builds or runtime behavior.

The independent Local Server npm product has been retired from the workspace. Already published packages and user data remain available; the legacy website installer is retained until the desktop release and migration guidance are available. Desktop development and platform acceptance are tracked in [20 · Desktop Product Plan](20-desktop-product-plan.md); the proposed Rust-native migration that preserves the shared review core is tracked in [24 · Desktop Rust Native Migration Plan](24-desktop-rust-native-migration-plan.md).

## Core boundary

Do not modify the behavior of `packages/review-core/src/review-core.js` without the explicit prior consent required by the repository guidelines. Adapter separation is implemented at the composition, transport, contract, and UI boundaries; core review semantics stay unchanged.

## Local runtime protocol compatibility

Desktop's MCP proxy and daemon require the same app version and protocol. `LOCAL_PROTOCOL_VERSION` in `packages/local-runtime/src/paths.js` is the single source for the endpoint health response, installed runtime marker and bundled metadata. Clients require an exact protocol match before connecting; an absent or different version fails with `LOCAL_SERVER_PROTOCOL_MISMATCH`. The local runtime profile directory retains its historical `local-server` component so a desktop process cannot bypass an existing legacy profile's lock when pointed at the same data directory.

Increment the protocol version whenever an existing RPC, session, authentication, endpoint or response contract changes incompatibly, including removals or changes to error semantics. Additive operations may retain the version only when both old clients and new clients can safely operate with the other side; otherwise increment it or explicitly negotiate the capability. Exercise matching, older, newer and missing protocol versions and the shared MCP behavior before releasing. A version mismatch must never silently start a second daemon over the same data home.

Review data and collaboration preferences share `review.sqlite` within each product's own data home. Document deletion removes its document-specific preferences in the same transaction as its review data; global preferences remain. A removable startup migration copies the former `collaboration.sqlite` into the new database transactionally, preserves the old file, and keeps existing destination rows when keys conflict. Stop older processes before upgrading: writes to the old database after the migration are not imported again. The migration module and its call site can be removed after the compatibility window ends.
