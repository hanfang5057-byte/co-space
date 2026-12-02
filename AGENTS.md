# Repository Guidelines

## Architecture

`packages/review-core/` is the single production review core for DSH and Local Server. `packages/local-runtime/` owns the Node.js local daemon and MCP client; `apps/local-server/` owns its CLI and browser entry; `adapters/dsh/` owns DSH integration. `packages/host-api/`, `packages/review-ui/`, `packages/transport-http/` and `packages/transport-mcp/` provide shared capabilities. Host adapters depend inward on shared packages. Local Server and DSH use separate data homes. Preserve SSE document change notifications, transactional persistence, conflict detection, and user-controlled acceptance of suggestions. Send comments only after an explicit user action.

Node.js 22.22.2 or later is required. Run `npm install`, `npm run check`, `npm run build:local`, and `npm run verify:dsh-package`. The Local Server restoration is not released. npx uses `--prefer-online` to check for package updates on each fresh launch; MCP and daemon idle lifecycle replace the retired background updater. Verify clean-profile DSH and target-platform compatibility before claiming support. Never edit generated `dist/` artifacts by hand or publish from the private workspace root.

DSH browser HTTP routes must use `ctx.webServer.register` with `auth: 'required'`; pass the admitted peer through to host identity lookup. Keep existing user data, reject unknown or incompatible database layouts, and preserve backup and recovery coverage. Do not expose credentials or private document content in logs.

Shared review UI styles follow `docs/19-web-theme-contract.md` and `node scripts/check-theme.mjs`. Keep distribution surfaces aligned without describing unreleased artifacts as published. Desktop and Rust plans are historical on this branch; preserve previously published packages and user data.
