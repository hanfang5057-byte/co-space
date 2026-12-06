# 29 · Unified diagnostics and logging

Status: current diagnostics contract for the DSH plugin and browser extension. Historical Local Server file-log and CLI export instructions have been retired with that product. They do not describe current runtime behavior.

## Goals and fault ownership

Diagnostics should help identify the failing operation and layer without collecting user content. Events use an explicit allowlist, stable error codes, validated IDs, bounded fields, and best-effort sinks. Never pass arbitrary objects to a logger or rely on redaction alone.

`faultDomain` distinguishes `core` (shared business rules), `edge` (host adapter, browser bridge, HTTP/MCP, UI), `external` (OS, storage engine, network, host service), and `unknown`. `component` records where the event was observed; it does not imply fault ownership. Preserve a validated domain across controlled error envelopes. Unknown causes remain `unknown`.

Every event has a schema version, UTC timestamp, level, event name, component, host, runtime ID, and only the additional typed fields admitted by the shared vocabulary in `packages/diagnostics/`. Request IDs are generated randomly and validated across boundaries; they correlate activity but never authorize it. Existing operation IDs are logged only if they pass the shared UUID validator. Measure durations with a monotonic clock.

## Privacy and reliability

Never log document or comment content, suggestions, titles, prompts, tool arguments or results, request/response bodies, credentials, cookies, full URLs, local paths, or raw exception messages and stacks. Map errors through the shared safe-code function. SQLite lock contention uses stable SQLite codes, not database error text.

Logging is best effort: bounded queues, event sizes, and retention. Sink failures must not block requests, affect transactions, leak content, or stop the service. Debug output requires an explicit deadline no longer than 30 minutes and follows the same privacy rules.

## Current host surfaces

- **DSH plugin:** emit validated structured events through the DSH host logger. DSH MCP tools, HTTP routes, and SQLite profile share the plugin process. Browser routes remain registered with `auth: 'required'`; pass the admitted peer to host identity lookup. Never assume the host logger can be exported or read back unless a supported API proves it.
- **Browser extension:** keep diagnostic events in a bounded in-memory buffer. Copy/export happens only after explicit user action and revalidates every event. Do not silently attach legacy free text or complete host logs. Identify unavailable sources and preserve partial exports if a source cannot be read.
- **MCP:** stdout is reserved for protocol frames. If the host exposes a separate stderr logger, diagnostics go there; never mix human text into protocol output.

Report log-file presence separately from active writer state wherever a file sink exists. A file's existence does not prove the writer is active. On sink recovery, report dropped event counts without replaying sensitive payloads.

## User troubleshooting flow

1. Show a stable error code and safe next action at the point of failure.
2. Include the request ID when available so a developer can correlate the browser, host, and core events.
3. Let the user open a bounded local diagnostic view and choose which validated events to copy or export.
4. Name missing sources and limits in partial reports; do not infer a healthy writer from an existing log file.
5. The user reviews any export before sharing it. Nothing is uploaded automatically.

## Verification requirements

Test sensitive-data exclusion, malformed and hostile fields, forged correlation IDs, expected conflicts, transaction rollback, sink failures, recovery, queue bounds, and MCP protocol integrity. Test DSH authentication and admitted-peer forwarding. Do not claim platform compatibility without running the relevant host and platform. Disk-full tests may run only on an explicitly configured disposable filesystem with the existing safety guard.

Current event ownership and architecture are documented in [09](09-host-adapters-architecture.md) and [32](32-dsh-plugin-in-process-architecture.md). Previous Local Server test results are historical and are not evidence for current DSH or browser behavior.
