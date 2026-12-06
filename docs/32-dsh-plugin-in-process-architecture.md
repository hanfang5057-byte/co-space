# 32 · DSH plugin and in-process MCP architecture

Status: implemented in the current workspace; host acceptance is still required. The Local Server application, JavaScript runtime, daemon client, build scripts, and release workflow have been removed from the workspace. Existing published packages and user data are preserved. The browser extension remains a separate product entry point.

## Runtime model

DSH is the runtime owner. Plugin activation registers native MCP tools, authenticated web routes, the review card, and host effects. It does not start a daemon, open a private listener, or forward calls over a private RPC protocol.

```mermaid
flowchart LR
  HOST[DSH host process] --> PLUGIN[DSH plugin]
  PLUGIN --> MCP[native MCP tool registry]
  PLUGIN --> HTTP[auth required HTTP and SSE routes]
  MCP --> SPACE[in-process review services]
  HTTP --> SPACE
  SPACE --> SQLITE[SQLite profile]
  PLUGIN --> UI[shared review UI]
  EXT[browser extension] --> KERNEL[shared review-core rules]
  PLUGIN --> KERNEL
  UI --> KERNEL
```

The local SQLite profile opens on first use. A process-level SQLite write lock is held for the plugin lifetime; competing writers fail with `SERVICE_ALREADY_RUNNING`. This is not an independent daemon: MCP and page requests reach the same in-process services. DSH HTTP routes use `ctx.webServer.register` with `auth: 'required'`; the admitted peer is forwarded to host identity lookup. SSE is produced in-process and closed during plugin disposal.

## Current code ownership

| Area | Current owner |
| --- | --- |
| DSH lifecycle, tool and route registration | `adapters/dsh/index.js` |
| Lazy profile opening and lock lifetime | `adapters/dsh/server/local-space.js`, `packages/profile/` |
| MCP wire tools and response mapping | `packages/transport-mcp/`, called from DSH tool registration |
| Authenticated HTTP and SSE mapping | `packages/transport-http/` and DSH host routes |
| SQLite schema, migration, transactions, persistence | `packages/storage-sqlite/` |
| Browser extension lifecycle and IndexedDB | `apps/browser-extension/`, `packages/storage-indexeddb/` |
| Shared review rules and UI | `packages/review-core/`, `packages/review-ui/` |

## Business core and storage status

`review-core` is host- and storage-implementation-independent. It owns the shared validation and decision rules and must own all review use cases. SQLite and IndexedDB are storage mechanisms; their adapters own backend-specific schema, transactions, mapping, and persistence. The kernel must not branch on storage type.

The boundary is implemented in the current workspace: review use cases and their API dispatch live in `review-core`; SQLite and IndexedDB implement the same injected storage port and pass the shared storage contract tests. The pure kernel suite checks domain rules without a host or database, while integration tests check both storage adapters and product entry points.

## Lifecycle and data protection

- Activation registers host surfaces and performs no profile I/O.
- The first tool or page request lazily opens the selected DSH profile.
- A failed open is not cached; a user can retry after resolving the cause.
- A single writer lock protects the profile until plugin disposal. Disposal closes SSE streams and databases before releasing the lock.
- Preserve transactions, idempotent operation replay, conflict detection, user-controlled suggestion acceptance, and comments sent only after an explicit user action.
- Legacy discovery, backup, validation, conflict checks, and imports remain isolated in dedicated migration scripts (`scripts/migrate-data.mjs` and `scripts/migrate-review-kernel-state.mjs`). Never overwrite or delete source data.

## Verification and release boundary

The workspace checks are `npm run check`, `npm run build:dsh`, `npm run verify:dsh-package`, and `npm run build:browser-extension`. Tests verify lazy open, competing profile ownership, release/reopen behavior, required route authentication, peer forwarding, migration preservation, and kernel rules. A clean real DSH host and target-platform run is still required before claiming host or platform acceptance.

The retired Local Server is not built or released by this repository. Historical Local Server and daemon plans are archived references only; current architecture is in [09](09-host-adapters-architecture.md). Diagnostics follow [29](29-unified-diagnostics-logging-plan.md).
