# CoSpace Local Server

CoSpace Local Server provides a Node.js stdio MCP server and a local browser review app. The stable release is available on npm as `agent-co-space` under the `latest` tag. WorkBuddy 5.0.0 and later can prepare the required Node runtime when the MCP entry includes `runtime: { "type": "node", "version": ">=22.22.2" }`; users do not need a separate system Node/npm installation for that path. Running the Local Server CLI directly from a terminal still requires a compatible Node.js installation.

The stdio MCP server embeds the `cospace-review` Skill and serves it through the MCP Skills extension (SEP-2640). MCP clients that implement this extension can discover and read the Skill from the server. CoSpace document operations remain MCP tools; the extension does not expose user documents as resources. The WorkBuddy installer also installs a local copy of the Skill. On each fresh MCP launch, Local Server quietly updates that copy only when it still matches the hash recorded by the installer; edited, untracked, or linked files are left untouched. WorkBuddy may need to restart or open a new session to reload a Skill it has already read.

## Install for WorkBuddy

To install the WorkBuddy MCP entry and `cospace-review` Skill from the stable release, send WorkBuddy this instruction:

```text
Run `npx -y --prefer-online agent-co-space@latest install --agent workbuddy` to install CoSpace for WorkBuddy. Preserve unrelated MCP configuration. If an existing CoSpace entry or Skill was customized, stop and report the conflict. After installation, tell me to restart WorkBuddy and verify that both the CoSpace MCP tools and `cospace-review` Skill are available in a new session.
```

The installer backs up an existing MCP configuration before changing it, preserves other MCP entries, and refuses to replace an unrecognized CoSpace entry or a user-edited Skill. Installation confirms configuration and Skill files were written; it does not verify MCP connectivity.

### Manual WorkBuddy setup

```json
{
  "mcpServers": {
    "cospace": {
      "command": "npx",
      "args": ["-y", "--prefer-online", "agent-co-space@latest", "mcp"],
      "runtime": { "type": "node", "version": ">=22.22.2" }
    }
  }
}
```

WorkBuddy 5.0+ prepares the Node runtime for this stdio MCP, so users do not need to install system Node.js or npm. `--prefer-online` must precede the package name; it checks registry metadata when npx starts and does not update an already running process.

### Preview a release candidate

To preview a release candidate, run `npx -y --prefer-online agent-co-space@rc install --agent workbuddy`, then edit `~/.workbuddy/mcp.json` and change the `mcpServers.cospace.args` package selector from `agent-co-space@latest` to `agent-co-space@rc`. Restart WorkBuddy after changing the MCP configuration. Stable installs use `latest`.

## Runtime and data

An MCP process normally follows its host's stdio connection and does not exit merely because no tool requests arrive. An explicit nonzero `COSPACE_MCP_IDLE_TIMEOUT_MS` retains the optional idle timeout. The daemon exits after five minutes without MCP sessions, review pages, or in-flight requests; set `COSPACE_DAEMON_IDLE_TIMEOUT_MS=0` to disable that timeout. Session leases recover from crashed clients, but cannot guarantee recovery of unsaved browser drafts after a page reload or browser crash. A long-running MCP process does not check for new packages until the host starts a fresh process.

`service start`, `service open`, `service status`, `service stop`, `service restart`, and `service upgrade` manage the background server. Stopping preserves data. `service upgrade` stops the service, migrates the data layout with a `VACUUM INTO` backup next to the database, and reports the backup path; the next start launches the service again.

The daemon remembers its last successful loopback port in the runtime profile and prefers it on the next start, so review links remain stable across ordinary restarts. If another process has claimed that port, the daemon selects an available port and remembers the new one. Use `service status` or `service open` to obtain the current review URL after a port conflict.

Hosts share one data home, so service upgrades are monotonic: a host joins a newer compatible service and reports that its plugin is behind (upgrade the plugin, never downgrade the service). A newer host stages its build and continues using a compatible busy service; after all clients leave, the ordinary idle timeout applies and a later compatible launch can use the staged build. A build with the same version never replaces a running service, and a data-layout upgrade is explicit whenever more than one runtime build is installed, because it would strand the older ones. `COSPACE_DAEMON_ALLOW_DOWNGRADE=1` or `service start --allow-downgrade` permits an explicit downgrade for troubleshooting or CI only.

Version skew and protocol compatibility are separate. A newer daemon with the supported protocol remains usable: MCP tool calls continue, and the server tells the Agent to advise the user to upgrade the package. An incompatible protocol blocks MCP tool calls locally and returns upgrade/restart guidance without forwarding document operations to that daemon. The review UI shows a blocking compatibility state as well. A daemon data layout newer than the package is a separate safety block.

Data defaults to `~/.cospace/webapp`; `COSPACE_WEB_HOME` selects the shared profile used by Local Server and DSH. The daemon is the sole database writer; DSH connects through authenticated loopback RPC. Before first use with legacy DSH data, stop both products and run `node scripts/migrate-data.mjs --from dsh`; source data is preserved and ID conflicts abort the import.

## Development

From the workspace, run `npm install` and `npm run build:local`, then use `node apps/local-server/bin/cospace-local.js mcp` as the Agent command. This direct terminal path requires Node.js 22.22.2 or later.

Run `npm run dev:local` from the repository root. It builds the server, opens the local review page, watches source changes and restarts after a successful rebuild. Refresh the browser after a rebuild; save any unsaved edits first. A connected MCP Agent delays restart until it disconnects. The process reports the review URL and daemon log; Ctrl-C stops watching and attempts to stop the daemon.

Development documents default to `cospace-local-dev` in the system temporary directory. The version label shows a `-dev` suffix. A DSH plugin linked from this workspace's `dist/dsh-plugin` uses the same development data and runtime profiles by default; set `COSPACE_DEV_HOME` to the same custom path in both processes when needed. Production Local Server and DSH profiles remain separate from this debug profile. A debug path may not resolve to a production profile (including a custom DSH `home`). Documents remain after the watcher stops. `COSPACE_DEV_NO_OPEN=1` disables opening a browser.

To add the local MCP entry to WorkBuddy while starting the watcher, run `npm run dev:local:workbuddy` (equivalent to `npm run dev:local -- --workbuddy`). It adds `cospace-local-dev` to `~/.workbuddy/mcp.json`, preserving other entries and backing up an existing config before the first change. If the same entry is already present and matches, it leaves the file untouched. If that name is already used by a different configuration, startup stops and asks you to resolve the conflict. Restart WorkBuddy and open a new session to connect. When using `COSPACE_DEV_HOME`, the command carries that value into the MCP entry. To connect another Agent manually, configure its MCP command as `node` with the absolute path to `scripts/dev-local.mjs` and argument `mcp`; keep the watcher running. After stopping the watcher and disconnecting Agents, run `node scripts/dev-local.mjs clean` to remove saved development runtime builds without deleting documents; use the same `COSPACE_DEV_HOME` when customized.

### Local diagnostics

`cospace-local diagnostics` prints a local, read-only service summary. Run
`cospace-local diagnostics export /path/to/report.json.gz` to create a gzip
JSON report from the current profile's structured daemon logs. The destination
must not already exist. The summary reports `logFilePresent` separately from
`logStatus`: a file may exist while the active writer is unavailable, and an
offline or older service reports the writer status as unknown. Inspect the report before sharing it; it is never sent
automatically. Legacy `daemon.log`, browser diagnostics and DSH host logs are
not included. Logs are best effort and cannot prove whether a write committed.

To enable additional stream lifecycle events for a short investigation, run
`cospace-local diagnostics debug 5` (1–30 minutes) and reproduce the problem.
The setting expires automatically; `cospace-local diagnostics debug off` disables
it. The same privacy rules apply. The daemon picks up a change within five
seconds. A missing or unreachable daemon is reported without starting it.
