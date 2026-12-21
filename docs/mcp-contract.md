# Cross-language MCP contract and conformance

## Runtime paths and ownership

- **Production TypeScript MCP path:** the DSH plugin registers native Agent
  tools through `createToolSpecs` (`packages/transport-mcp/handlers.ts`), backed
  by `createKernelReviewToolService` (`kernel-service.ts`) and the shared
  `ReviewKernel` on SQLite. The plugin runs in the DSH process.
- **Production browser MCP path:** the native Rust
  `apps/cospace-companion` binary serves `mcp` over stdio. Tool calls cross the
  versioned private bridge envelope to the browser extension process, where the
  same shared `ReviewKernel` runs on IndexedDB. The binary has no Node.js
  runtime and never opens a second kernel.
- **`createMcpServer` and TypeScript contract tests:** the TypeScript MCP facade
  remains for cross-language contract generation and conformance tests only.
  There is no Node.js Companion runtime or installer. Shared browser/companion
  constants live in `apps/browser-extension/native-host-config.ts`.
- **DSH native tools:** `adapters/dsh/server/native-tools.ts` registers each
  shared tool from `createToolSpecs`. The shared spec wrapper validates the
  canonical Zod object before any tool body, so DSH does not rely on the host
  to provide a second schema validator. DSH transports failures as thrown
  `Error("<code>: <message>")` text rather than MCP `isError`/JSON-RPC, and has
  no host-supplied session author or optional review links unless a host adds
  them. Its business acceptance range and state transitions are the same.
- **Business authority:** document, comment, suggestion, tree, instruction,
  version, revision, transaction and replay rules stay in
  `packages/review-core`. Review API request/result shapes stay in
  `packages/adapter-contract`. Error-code safety and fault domains stay in
  `packages/diagnostics`.

## Authoritative and derived files

| Kind                        | Path                                                   | Role                                                                                                                                      |
| --------------------------- | ------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------- |
| Authoritative               | `packages/agent-contract/src/index.ts`                 | Tool names, shared guidance and Skill source                                                                                              |
| Authoritative               | `packages/transport-mcp/tool-contract.ts`              | Public MCP input schemas, descriptions, defaults, bounds, output shapes, annotations and session-author normalization                     |
| Authoritative               | `packages/transport-mcp/kernel-bridge.ts`              | Bridge version, positional argument bound and accepted method list                                                                        |
| Authoritative               | `packages/diagnostics/src/index.ts`                    | Safe error codes and fault domains                                                                                                        |
| Derived, committed          | `apps/cospace-companion/contract/mcp-contract.json`    | Protocol revisions, initialized catalog, behavior metadata, bridge contract and output schemas                                            |
| Derived, committed          | `apps/cospace-companion/src/mcp_contract_generated.rs` | Rust constants embedded by the Companion (protocols, defaults, bounds, bridge version, tool names)                                        |
| Derived, committed          | `apps/cospace-companion/contract/error-codes.json`     | Rust error-code safety tables                                                                                                             |
| Reviewed fixed wire fixture | `apps/cospace-companion/contract/contract.json`        | Reviewed MCP transcript covering initialize, tools, resources, success, input errors and bridge failures; replayed by `tests/contract.rs` |
| Shared conformance data     | `apps/cospace-companion/contract/conformance/*.json`   | Language-neutral seeded scenarios and independent expectations                                                                            |

`npm run generate:mcp-contract` deterministically renders both derived MCP
contract files from the TypeScript authority and the live TypeScript server
catalog. `npm run check:mcp-contract` fails on any stale or hand-edited derived
file. Do not edit the generated JSON or `mcp_contract_generated.rs` by hand.

## Shared behavior specification

Both implementations must provide the same observable behavior while keeping
their own runtime/transport/concurrency code.

### Common rules

- Tool names and registration order are those in the canonical catalog. Public
  input objects allow and ignore unknown top-level keys as before; batch items
  are strict.
- Text limits count Unicode code points (Unicode scalar values), matching the
  published JSON Schema and JavaScript Zod's `codePointLength` semantics. A
  non-BMP emoji is one code point; a combining mark is a separate code point;
  graphemes are not counted as one user-perceived character. Rust uses
  `chars().count()` and the kernel's suggestion explanation check uses the same
  code-point count. Limits apply independently to each string field (for
  example `author` 32, `explanation` 200, `commentIds[]` items 200, batch
  `expected`/`replacement` 100000, `query` 1000). This is deliberately separate
  from document offsets (`from`, `to`, comment anchors, suggestion ranges),
  which are UTF-16 code units; offsets that split a surrogate pair are invalid.
- JSON has one number type: `1`, `1.0`, and `1e0` all denote integer `1` in the
  JavaScript TypeScript path. Rust validation and execution share
  `json::integer_value`/`required_u64`/`optional_u64` semantics: finite
  integral numbers in the JavaScript safe-integer range are accepted and
  consumed as the same integer; fractions, negative integers, and values above
  `9007199254740991` are schema errors. `-0.0` denotes zero and remains subject
  to the field's minimum (`limit` requires >=1; `suggestionId` requires >0;
  version/range fields allow zero). Numeric `suggestionId` converts to the
  canonical decimal integer string (`1.0`/`1e0` -> `"1"`); the string branch
  keeps its 1..200 code-point rule. Error reasons follow the TypeScript Zod
  diagnostics, including union errors (`suggestionId`) and combined
  integer-plus-maximum errors.
- No implicit Unicode normalization is performed for content, folder names or
  literal search queries (composed and decomposed forms stay distinct).
- Public document references are `space:<percent-encoded id>`; bare ids are also
  accepted. Invalid percent-encoding is `INVALID_INPUT`.
- Defaults: paginated tools use `limit = 50` with `1..100`;
  `space_document_find` defaults `caseSensitive = true`;
  `space_suggestion_list` defaults `status = "all"`. Absent `operationId` values
  generate a fresh compact id. An explicit `author` wins; otherwise a host that
  provides a session identity uses its normalized label (`^[a-z][a-z0-9-]{1,31}$`),
  and the kernel's `agent` fallback applies when no identity is available. The
  Rust Companion uses `--agent` or normalized MCP `clientInfo.name`; the legacy
  TypeScript MCP entry opts into the same MCP client identity; DSH native tools
  do not invent one.
- `space_folder_list` paths are exact, case-sensitive folder names joined by
  `/`, sorted by Unicode code-point order (not host locale collation). Equal
  paths retain stable tree order.
- `space_document_find` performs non-overlapping literal matches in source
  order. Case-insensitive matching is Unicode simple case-insensitive literal
  matching; it does not expand multi-character folds such as `ß` to `ss`.
  Results are UTF-16 offsets with bounded context (`80` code units each side,
  adjusted to valid boundaries).
- `space_comment_list` filters by exact IDs and exact non-empty status; an
  omitted or empty `status` is a wildcard. `total` and `pending` count the
  filtered set before pagination; items retain document order.
- `space_suggestion_list` filters history by status and optional ID; an empty
  public list returns `suggestions: []`. Missing targets and history lookup
  follow the kernel's typed service results.
- `space_suggest` and `space_suggest_batch` delegate all range, overlap, anchor,
  comment-linking, atomic batch and replay/conflict rules to the kernel via the
  typed service or kernel bridge. A failed batch leaves document, comment and
  suggestion state unchanged. `space_suggest_batch` returns per-item generated
  or caller-supplied `operationId` values.
- `space_document_read` returns the full document plus joined collaboration
  instructions when no range is requested. A verified range returns only
  `docId`, `version`, `from`, `to`, `content` and the common reference; it does
  not read collaboration instructions.

### Pagination cursor scope

Cursors are opaque snapshot fingerprints scoped to one list/search identity and
the runtime/profile that issued them. Invalid, malformed or stale cursors fail
with `INVALID_CURSOR`. Cross-runtime cursor interchange is not a public promise.
Each conformance implementation stores its own raw step result and cursor;
later fixture steps resolve `$steps` from that implementation's own context.
Differential assertions mask only the non-public `nextCursor` token bytes while
still comparing paged `items`, totals, ordering, and cursor presence/absence.

### Errors and host enrichment

- Input-schema rejection is the SDK's plain-text `isError` result
  (`Input validation error: Invalid arguments for tool <name>: <path>: <reason>`),
  with the same tool, field path and semantic reason in both languages.
  DSH native execution throws `INVALID_INPUT: Input validation error: ...` with
  the same field path/reason; host-specific error transport is allowed.
- Cross-field semantic rejections and all domain/bridge failures use the public
  error envelope `{ code, faultDomain, message, details }`; code safety and
  fault domains come from `packages/diagnostics`. Unknown tools are JSON-RPC
  `-32602` at the MCP boundary.
- `reference` is common output. `reviewUrl` and `documentLink` are optional
  host-specific enrichment (preview server or DSH resource link); they are not
  part of cross-language behavioral equality. The conformance harness compares
  common results after removing only those two optional fields. Host-specific
  text/timestamps/IDs are otherwise deterministic in fixtures.
- Generated operation IDs are randomized opaque values. Conformance normalizes
  only `operationId` fields explicitly marked as server-generated; every
  caller-supplied operation ID and every business result field stays exact.
  Step-context storage keeps the unnormalized raw payload per implementation so
  a later step using its own generated ID or cursor never sees a placeholder.

## Conformance execution and permanent gates

`test/support/mcp-conformance.ts` runs each shared scenario through three real
execution paths with independent seeded SQLite kernels:

1. through the real TypeScript MCP server with a real SQLite `ReviewKernel`;
2. through the real Rust Companion binary over stdio and its production local
   socket protocol to an independently seeded SQLite `ReviewKernel`;
3. through the actual DSH native `ToolDefinition` adapter wrapping the shared
   `createToolSpecs` execution entry.

It compares every normalized step observation (including schema/error
classification), validates successful payloads against the canonical output
schemas, checks independent authoritative expectations, and compares final
business state (tree, documents, comment/suggestion history, instructions,
versions and revisions). Each side has an independent baseline; side effects
never leak between implementations. DSH's thrown error transport, absent
session identity (`agent` fallback), and absent optional host links are
explicitly normalized; its prompt/state behavior is checked independently and
against the TypeScript path. All schema-invalid cases assert unchanged state.

Permanent gates:

- `npm run generate:mcp-contract` / `npm run check:mcp-contract`: deterministic
  generation and hand-edit/staleness detection.
- `test/mcp-contract.test.ts`: canonical schema/defaults/output/error/catalog
  ownership plus negative checks for generated-file, ordering, filtering,
  error-code, missing-field and differential drift.
- `test/mcp-conformance.test.ts`: tool catalog parity, protocol negotiation for
  every supported revision, and all shared scenarios against all three runtimes.
- `test/mcp-audit-remediation.test.ts`: focused P1 Unicode/numeric/DSH-native
  regressions, raw JSON lexeme preservation, DSH no-side-effect checks, and
  opaque-cursor comparison rules.
- Shared fixtures `09-unicode-length-boundaries.json` and
  `10-numeric-json-wire.json`: code-point maxima/minima, astral/combining
  characters, raw `1.0`/`1e0`/`-0.0` wire values, safe-integer boundaries and
  `suggestionId` numeric conversion.
- `test/typed-service-architecture.test.ts`: type-driven service port and
  no-direct-kernel bypass checks.
- Rust `mcp::catalog` and `mcp::tools` tests: published tool names must match
  both the generated contract and the Rust handler table.
- Rust `mcp::tools::validate::schema_drift_tests`: derives valid inputs and
  boundary/type/enum probes directly from the generated catalog input schemas;
  a new field, type, enum, bound, strict-object constraint or required field
  that the Rust validator does not cover fails the test. No generic code
  generator is introduced.
- Existing DSH, browser bridge, Rust Companion contract/limits, review API,
  storage and extension E2E suites continue to prove real host paths.

The full workspace gate (`npm run check`) runs the MCP contract check in
`precheck`, the cross-language conformance suite, and the existing integration
and architecture suites. CI also builds the Rust binary before the workspace
check.
