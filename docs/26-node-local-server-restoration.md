# Node Local Server restoration

> **已退役的历史记录：** Node Local Server 已从当前 workspace、CI、构建和发布流程移除。本文中的 daemon、CLI、WorkBuddy 安装、日志和验收步骤均不适用于当前版本。已发布 npm 包和用户数据不会因本仓库移除源码而被删除。当前入口和架构见 [09](09-host-adapters-architecture.md) 与 [32](32-dsh-plugin-in-process-architecture.md)。

> 下方所有段落均为历史记录，不能作为当前架构、命令或平台支持证据。

Protocol 9 removes MCP session registration and heartbeat. MCP clients discover the daemon when a request needs it; an open review page still has a lease to protect unsaved work during replacement. Agent profiles isolate data, daemon ownership, credentials and logs. Migrate former shared data only with the dedicated offline import script.

## Agent isolation acceptance

On 2026-12-05, Linux x64 with Node 24.23.0 passed `npm install`, `npm run check`, `npm run build:local`, and `npm run verify:dsh-package`. With the local DSH 0.2.3-alpha.3 source selected, the complete test suite passed 319 tests without skips. A separate clean temporary DSH web profile loaded the staged plugin: unauthenticated API access returned 401, admitted access returned a tree snapshot, and the daemon opened the default DSH profile under the temporary home. The temporary host and daemon were stopped afterward. Isolated integration tests also exercised simultaneous Agent daemons, distinct credentials, document isolation, and completing an in-flight write before stopping and reopening the service. Windows was not tested in this run.

This branch restores a Node.js Local Server and shared JavaScript review core. It is a development version, not a published replacement. Each Agent uses its own data profile and detached loopback daemon. DSH packages the same runtime and connects to its own daemon through authenticated loopback RPC.

Local Server uses `~/.cospace/agents/workbuddy` by default; `COSPACE_AGENT` selects another stable Agent identifier and `COSPACE_WEB_HOME` selects the parent of the Agent directories. DSH defaults to its own `dsh` profile. The daemon checks Host, Origin and tokens, retains separate UI and RPC credentials, and serves authenticated SSE. Open review pages protect drafts during replacement. Direct terminal use requires Node.js 22.22.2 or later.

Runtime builds are installed under a content-addressed directory using an atomic rename under the profile start lock. A newer package replaces an older daemon after outstanding requests complete; open review pages defer replacement. A newer compatible daemon is never automatically downgraded. The development watcher starts and replaces its daemon after successful rebuilds, waits for review pages to close, and stops the daemon on exit.

The daemon remains running after clients disconnect. MCP follows the host stdio connection and rediscovers a failed daemon when a request needs it. A data-layout upgrade remains explicit when multiple installed builds require it, with a pre-migration backup.

Path-valued settings stay fail-closed. An unset `COSPACE_WEB_HOME` or `COSPACE_DEV_HOME` selects the product default; a value that is set must be an absolute path, without shell expansion, relative resolution or surrounding whitespace, or startup fails with `INVALID_INPUT` before any directory, credential or process is created. `cospace-local service status` and the diagnostics summary report the active profile, mode and build, so two data stores can be told apart without reading paths out of logs.

The Node core supports the v4 database layout and has migration tests for older schemas. A compatibility fixture based on the previous Rust v4 schema verifies preservation of documents, suggestions, comments and collaboration settings; it is not a real user database or a full recovery test. Back up data before testing. Never run old and new implementations against the same data simultaneously. Desktop data is separate; no automatic import or merge is provided.

The former background update discovery and download service remains removed. A fresh npx launch checks the selected package; a long-running host does not automatically discover a new version. The restored Local Server is not released by this branch; preserve previously published packages and data.

Before release, verify at least Node 22.22.2 on each target system, including WorkBuddy's managed runtime where supported; validate old Local Server and Rust-produced databases with documents, suggestions, comments, collaboration settings and recovery; and test actual npx installation, reconnect, multiple Agents, SSE and restart. DSH host acceptance has been confirmed by the user. Configure npm trusted publishing for the Local Server workflow and publish the package before updating public installation instructions.

### Startup ownership and upgrade boundary

Each data profile has a dedicated SQLite ownership database (`.cospace-service-lock.sqlite`). A daemon holds a write transaction on it from before opening shared data until after closing the service and its diagnostic writer. Startup coordination uses a separate SQLite lock in the runtime profile. These lock databases are persistent coordination files, not review data: do not delete, replace, copy, or restore them while any CoSpace process may be running. They rely on local filesystem SQLite locking; network or synced filesystems with unreliable locking are unsupported. A process crash releases the operating-system locks. A startup timeout alone does not imply that the candidate daemon has stopped.

Protocol 5 adds daemon-owned exclusion and authenticated instance discovery. Protocol 4 and older binaries cannot honor the new ownership lock. Before the first upgrade, close all old DSH hosts, MCP clients and local daemons, and make sure no old launcher remains in progress; do not concurrently cold-start an old and new version against the same profile. Once all launchers use protocol 5, a version switch rejects active sessions and drains the old daemon before the replacement starts. The new protocol cannot retroactively enforce exclusion on old binaries. Target-platform and clean-profile DSH acceptance require separate actual runs; unit or Linux tests alone do not establish those results.

Protocol 6 makes folder creation use daemon-generated IDs and operation-ID replay. Protocol 5 and older clients do not provide the required create operation ID and are RPC-incompatible with this contract.

Protocol 8 removes the separate release/retire lifecycle; incompatible older clients must disconnect before a protocol 8 service can replace the prior service.
