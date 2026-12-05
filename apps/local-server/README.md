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

An MCP process follows its host's stdio connection and the daemon remains running after clients disconnect. Review page sessions protect open drafts during service replacement. A long-running MCP process does not check for new packages until the host starts a fresh process.

`service start`, `service open`, `service status`, `service stop`, `service restart`, and `service upgrade` manage the background server. Stopping preserves data. `service upgrade` stops the service, migrates the data layout with a `VACUUM INTO` backup next to the database, and reports the backup path; the next start launches the service again.

The daemon remembers its last successful loopback port in the runtime profile and prefers it on the next start, so review links remain stable across ordinary restarts. If another process has claimed that port, the daemon selects an available port and remembers the new one. Use `service status` or `service open` to obtain the current review URL after a port conflict.

Each Agent has its own profile and daemon. A newer package replaces an older daemon after active requests finish; open review pages defer replacement to protect drafts. A newer compatible daemon is never downgraded automatically. Development builds can opt in to replace an older staged build. Data-layout upgrades retain the existing backup and compatibility checks.

Version skew and protocol compatibility are separate. A newer daemon with the supported protocol remains usable: MCP tool calls continue, and the server tells the Agent to advise the user to upgrade the package. An incompatible protocol blocks MCP tool calls locally and returns upgrade/restart guidance without forwarding document operations to that daemon. The review UI shows a blocking compatibility state as well. A daemon data layout newer than the package is a separate safety block.

Data defaults to `~/.cospace/agents/workbuddy`; set `COSPACE_AGENT` to a stable lowercase identifier for another Agent. DSH defaults to its own `~/.cospace/agents/dsh` profile. `COSPACE_WEB_HOME` selects a parent directory, with a separate subdirectory for each Agent. If an older build stored data directly at that path, stop it and import explicitly using `node scripts/migrate-data.mjs --from shared --source <old-directory> --agent workbuddy`; the source is retained. Use `--from dsh --agent dsh` for legacy DSH data. The script takes backups and aborts on ID conflicts.

## Development

From the workspace, run `npm install` and `npm run build:local`, then use `node apps/local-server/bin/cospace-local.js mcp` as the Agent command. This direct terminal path requires Node.js 22.22.2 or later.

Run `npm run dev:local` from the repository root to build and start the development daemon and watch for changes. Successful rebuilds replace the daemon after active requests finish and review pages close. Stopping the watcher stops the daemon; if a review page is open, close it and stop the daemon explicitly. MCP remains owned by its host.

Development documents default to `cospace-workbuddy-dev` in the system temporary directory; DSH uses `cospace-dsh-dev`. Set `COSPACE_AGENT` for another Agent or `COSPACE_DEV_HOME` to an explicit isolated development directory. The version label shows a `-dev` suffix. To open the review page, run `npm run dev:local:web`; `COSPACE_DEV_NO_OPEN=1` prints the URL without opening it.

To add the local MCP entry to WorkBuddy while starting the watcher, run `npm run dev:local:workbuddy` (equivalent to `npm run dev:local -- --workbuddy`). It adds `cospace-local-dev` to `~/.workbuddy/mcp.json`, preserving other entries and backing up an existing config before the first change. If the same entry is already present and matches, it leaves the file untouched. If that name is already used by a different configuration, startup stops and asks you to resolve the conflict. Restart WorkBuddy and open a new session to connect. The development MCP connects to the daemon managed by the watcher; the watcher recovers a failed daemon and applies staged builds after review pages close. When using `COSPACE_DEV_HOME`, the command carries that value into the MCP entry. To connect another Agent manually, configure its MCP command as `node` with the absolute path to `scripts/dev-local.mjs` and argument `mcp`; keep the watcher running to stage source changes. After stopping the daemon, run `node scripts/dev-local.mjs clean` to remove saved development runtime builds and the staged-build pointer without deleting documents; use the same `COSPACE_DEV_HOME` when customized.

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
