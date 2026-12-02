# 09 · CoSpace System Architecture

This page records the current architecture. The normative adapter contract is [14 · Adapter Integration Contract](14-adapter-integration.md).

## Current dependency direction

```mermaid
flowchart LR
  HOST[DSH host] --> DSH[adapters/dsh]
  DESKTOP[Desktop Tauri] --> RUNTIME[Desktop daemon: crates/local-runtime]
  DESKTOP --> RMCP[Desktop stdio: crates/transport-mcp]
  DESKTOP --> CONTRACT[adapter-contract]
  DESKTOP --> UI[review-ui]
  DSH --> CONTRACT[adapter-contract]
  DSH --> HOSTAPI[host-api]
  HOSTAPI --> NODE[bindings/node]
  NODE --> CORE[crates/review-core]
  DSH --> UI[review-ui]
  DSH --> JMCP[packages/transport-mcp]
  JMCP --> NODE
  DSH --> HTTP[packages/transport-http]
  HTTP --> HOSTAPI
  RMCP -->|authenticated loopback RPC| RUNTIME
  RUNTIME --> CORE
  UI --> CONTRACT
```

The dependency direction is inward from each product edge. The Rust review core does not know which host is using it. DSH owns plugin registration, resource URI, account lookup, conversation/workspace integration, service lifecycle, and plugin packaging; it calls Rust through `bindings/node/`. Desktop owns its Tauri shell, Rust daemon/MCP launcher, updates and packaging; its daemon links the same Rust core directly. Desktop can configure WorkBuddy as an Agent client, but that is a Desktop feature, not a WorkBuddy host adapter. Shared UI receives a neutral adapter context and does not inspect DSH SDK objects or transport implementations.

## Package responsibilities

| Package | Responsibility |
| --- | --- |
| `crates/review-core/` | Authoritative review semantics, SQLite persistence, migrations, and domain errors |
| `packages/host-api/` | Shared service facade composed from review services and optional host callbacks |
| `packages/adapter-contract/` | Versioned host capability names, declaration validation, runtime capability intersection, TypeScript declarations |
| `packages/review-ui/` | Shared review surface; consumes the core API and optional adapter capabilities |
| `packages/transport-mcp/` | DSH host MCP registration and schemas over injected Rust services |
| `packages/transport-http/` | Host-independent HTTP handler over core operations |
| `adapters/dsh/` | DSH runtime composition, host bridge, capability declaration and distribution |
| `crates/local-runtime/` | Desktop Rust daemon, authenticated local HTTP API, sessions and lifecycle |
| `crates/transport-mcp/` | Desktop Rust MCP stdio transport |
| `bindings/node/` | DSH Node-API bridge to the shared Rust review core |
| `apps/desktop/` | Tauri desktop workbench and platform distribution |
| `apps/site/` | Public installation site |
| `dist/` | Generated package builds and final platform release artifacts; never edit by hand |

## Adapter removal record

The standalone WorkBuddy Connector was removed as an active product and adapter. Its implementation, build paths, website install flow, and current-product documentation are no longer part of the workspace. `docs/10-workbuddy-connector-development-plan.md` and `docs/17-workbuddy-agent-install-design.md` are retained as historical records and must not be treated as implementation or release plans. Desktop's WorkBuddy MCP/Skill setup remains under `apps/desktop/`; it is an Agent client integration owned by the Desktop product, not a separate entry in `adapters/`. Historical references do not participate in builds or runtime behavior.

The independent Local Server npm product and its JavaScript runtime have been retired. Desktop uses the Rust local runtime crate. Already published packages and user data remain available. Desktop development and platform acceptance are tracked in [20 · Desktop Product Plan](20-desktop-product-plan.md); the Rust migration is recorded in [24 · Desktop Rust Native Migration Plan](24-desktop-rust-native-migration-plan.md).

## Core boundary

`crates/review-core/` is the only production source of review behavior. DSH loads it through the Node-API binding; Desktop links it directly. The former JavaScript core and its differential suite have been removed.

## Local runtime protocol compatibility

Desktop's MCP client and daemon require the same app version and protocol. Protocol version 3 is shared by the Rust health response and packaged runtime metadata. Clients require an exact protocol match before connecting; an absent or different version fails with `LOCAL_SERVER_PROTOCOL_MISMATCH`. The local runtime profile directory retains its historical `local-server` component so a desktop process cannot bypass an existing profile lock.

Increment the protocol version whenever an existing RPC, session, authentication, endpoint or response contract changes incompatibly, including removals or changes to error semantics. Additive operations may retain the version only when both old clients and new clients can safely operate with the other side; otherwise increment it or explicitly negotiate the capability. Exercise matching, older, newer and missing protocol versions and the shared MCP behavior before releasing. A version mismatch must never silently start a second daemon over the same data home.

Review data and collaboration preferences share `review.sqlite` within each product's own data home. Document deletion removes its document-specific preferences in the same transaction as its review data; global preferences remain. A removable startup migration copies the former `collaboration.sqlite` into the new database transactionally, preserves the old file, and keeps existing destination rows when keys conflict. Stop older processes before upgrading: writes to the old database after the migration are not imported again. The migration module and its call site can be removed after the compatibility window ends.
