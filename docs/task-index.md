# Find code and tests by task

Start with one row. Run the indicated module with `npm run check:scope -- MODULE`. See the [selector](../scripts/check-scope.mts) or run `npm run check:scope -- --list` for current names.

| Task | Read first | Follow across layers | Example test | MODULE |
| --- | --- | --- | --- | --- |
| Send comments | [User action](../packages/review-ui/src/use-comment-sending.ts) | Trace the [kernel](../packages/review-core/src/kernel.ts) and [host API](../packages/host-api/src/index.ts) for retry and delivery state | [Concurrent sends](../test/host-send-concurrency.test.ts) | `sending` |
| Upgrade storage | [Upgrade rules](data-upgrades.md) | Check backup before [SQLite migration](../packages/storage-sqlite/src/kernel-migration.ts) and the [IndexedDB boundary](../packages/storage-indexeddb/idb.ts) for shared format changes | [Open existing data](../test/kernel-state-autoupgrade.test.ts) | `migration` |
| MCP calls | [Handlers](../packages/transport-mcp/handlers.ts) | Trace [kernel mapping](../packages/transport-mcp/kernel-bridge.ts) and [DSH registration](../adapters/dsh/index.ts). Compare browser tool behavior below | [Host parity](../test/mcp-host-parity.test.ts) | `transport-mcp` |
| Browser bridge | [Extension background](../apps/browser-extension/background.ts) | Follow Native Messaging through the [Rust host](../apps/cospace-companion/src/host.rs) and [private IPC](../apps/cospace-companion/src/bridge.rs) to stdio MCP | [Protocol](../test/browser-bridge-protocol.test.ts) | `browser-extension`, also `companion` for Rust |
| Review UI | [Review surface](../packages/review-ui/src/SpaceReviewSurface.tsx) | Check [Markdown rendering](../packages/review-ui/src/MarkdownReview.tsx) and [adapter](../packages/review-ui/src/space-adapter.ts) behavior in both hosts | [Markdown review](../test/markdown-review.test.ts) | `review-ui` |
| Site | [Site](../apps/site/Site.tsx) | Check [copy](../apps/site/copy.tsx) against [downloads](../apps/site/companion-downloads.ts), then run `npm run build:site` | [Downloads](../test/site-companion-downloads.test.ts) | `site` |

DSH opens SQLite in the [plugin process](../adapters/dsh/server/local-space.ts). Browser data stays in a separate extension IndexedDB profile. Rust Companion bridges to that extension. The old Node Companion only supplies contract fixtures.

## Two traces

- Duplicate sends — start at the explicit click in the sending hook, compare [UI send tests](../test/space-review-send.test.ts) with the concurrent host test, then inspect kernel state transitions before retrying. Run `npm run check:scope -- sending`.
- Old profile fails to open — identify the owning host first. For DSH follow local-space into SQLite, compare backup and conversion order with the open test, then run `npm run check:scope -- migration`. For browser persistence follow IndexedDB and add `npm run check:scope -- storage`.
