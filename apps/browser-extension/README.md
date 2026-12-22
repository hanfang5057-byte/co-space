# CoSpace Browser Extension

CoSpace is an AI document collaboration workspace: your AI assistant suggests edits, and you decide which changes to keep.

The Chromium Manifest V3 extension owns its review data in IndexedDB and reuses
the shared `packages/review-ui` surface. It connects to the standalone
[Rust Companion](../cospace-companion/README.md) through Native Messaging. It is
independent from DSH.

## Current scope

When the Companion confirms that another browser owns the connection, close
that browser and retry. If the Companion is missing, unavailable or too old,
local documents remain usable. The store build offers first-time installation
only when the browser reports a missing Host registration and no previous setup
is known. For access, startup or connection errors, check the reported cause
and retry. Without a compatible Companion, the extension
cannot reliably detect a browser conflict. Each browser profile has its own
data and does not sync automatically. Installing another browser's extension
preserves valid existing CoSpace Native Messaging origins.
All browser extensions must also be updated: an older extension cannot enforce
the exclusive-use rule itself.

When an installed Companion advertises self-update support, popup settings can
check for a signed update and start it after the user clicks **Update now**.
The popup reports when an AI assistant must be closed, when the connector is
reconnecting, and when the new Host has confirmed the connection. Restart the
assistant after the update so it loads the updated MCP process. Older Hosts or
platforms without that capability continue to show the manual setup guidance.

- Chromium Manifest V3 extension; the React popup and review page share the
  React-based interface stack, and the review page bundles the shared
  `SpaceApp` and styles.
- IndexedDB stores documents, comments, suggestions, decisions and operation
  results; the extension service worker is the only writer.
- `chrome.storage` holds only two status records and is never synced:
  `local` keeps the last assistant connection (timestamp and reported name),
  `session` keeps the update reconnect window while the Companion restarts.
- The AI assistant reaches the extension through the Native Messaging host and a
  per-user Unix socket. The host runs only while the extension connects.
- The extension has no host permissions and does not read the current page; it
  reaches the Companion only through Native Messaging.
- Popup settings provide AI assistant setup instructions. The workbench's **数据备份**
  action exports and restores the local browser profile.

Browser storage belongs to the Chrome profile and is independent from DSH
data. The workbench can export a full JSON profile backup and restore it
into an empty CoSpace browser profile; backups are unencrypted and limited to
32 MB. Cross-browser registration and migration are not implemented. The
existing DSH package is not changed. The same build ships to Chrome Web Store
and Microsoft Edge Add-ons, and each browser profile keeps its own data; the
consolidated privacy notice for the extension and the DSH plugin is at
https://cospace.hakov.cn/privacy/browser-extension/.

## Try it (Chromium, developer mode)

1. Run `npm run build:browser-extension` and `npm run build:companion`.
2. Load `apps/browser-extension/dist/unpacked` as an unpacked extension and copy its extension ID.
3. From the repository root, run
   `apps/cospace-companion/target/release/cospace-companion install-host --agent <agent> --extension-id <extension-id>`.
   Use `cospace-companion.exe` on Windows. Merge the printed MCP entry into the
   assistant's configuration.
4. The extension opens the bridge automatically after installation. The popup
   shows bridge availability and provides a retry control.
5. Restart the AI assistant and connect the bridge from extension settings.
6. Open the extension review page. It uses the same shared Space interface.

Create the Chrome Web Store upload archive with `npm run build:browser-extension`
from the repository root. This writes
`apps/browser-extension/dist/cospace-browser-extension.zip`. The unpacked
development build keeps the manifest key for a stable local extension ID; the
upload archive removes that key because the Chrome Web Store rejects it. The ZIP
uses normalized timestamps so the same source produces the same archive bytes
on release reruns.
The release workflow prepares an extension candidate after running the
extension and Rust Companion together in Chrome for Testing, verifies the store
ZIP and records its SHA-256 sidecar and provenance in a draft GitHub Release.
Push the protected `extension-v<version>` tag to approve that candidate; the
release workflow verifies the tag, marker, manifest and asset attestations,
then makes the existing draft GitHub Release public without rebuilding it.

Chrome Web Store submission is manual: upload the exact
`cospace-browser-extension-v<version>.zip` from that public GitHub Release in
the Chrome Web Store Developer Dashboard. Store review and rollout are
controlled by Google. Set each extension version higher than the version
already submitted to the store. To build a local Dashboard upload from this
workspace, run `npm run build:browser-extension`; the ZIP path is shown above.

The extension has its own version intent, independent from both DSH and the
MCP Companion: `release/browser-extension-version.json`. After the first
Dashboard submission, set the next version higher than the submitted store
version with `npm run version:browser-extension -- <version>`; this initializes
the marker and synchronizes the extension manifest, private package metadata
and generated runtime module. Later, run `npm run bump:browser-extension` to
advance its patch version, or use the version command to set it explicitly.
Check it with `npm run check:browser-extension-version`. The marker on `main`
selects the version built by the manual candidate-preparation workflow. Pushing
the protected `extension-v<version>` tag approves that exact prepared ZIP and
publishes its GitHub Release; upload the ZIP to Chrome Web Store manually. The
Companion has a separate version marker at
`release/cospace-companion-version.json` and uses the same candidate-then-tag
flow for its GitHub Release binaries. See the
[release runbook](../../docs/releasing.md).

### Upgrade compatibility

The extension and MCP Companion / Native Host may be upgraded independently.
The bridge handshake advertises a supported protocol range and selects the
newest protocol both sides support. The extension also sends the legacy
`protocolVersion` field, so a newly released extension can still connect to an
older Host that implements the current protocol. A new Host accepts legacy
single-version handshakes from older extensions when that protocol remains in
its supported range.

When the ranges do not overlap, popup settings identify the component to
update. `UPDATE_EXTENSION` means the installed extension is too old;
`UPDATE_COMPANION` means the locally installed MCP Companion / Native Host is
too old. Re-run the install command shown in popup settings to refresh the
Host and the CoSpace skill. Restart the Agent after updating the Companion.
The extension's generated range comes from the Rust Host's
`apps/cospace-companion/src/version.rs`. After changing that range, run
`npm run sync:browser-extension-version`. Keep the old protocol in the Companion's
supported range for at least one release after introducing a breaking
protocol, so users can update either side first. Remove a protocol only in a
later release after the compatibility window.

## Debug the unpacked extension

The unpacked build identifies itself by its development manifest key. Its
popup shows connection diagnostics and retry controls without offering the
production installer, updater or production Agent configuration prompts. An
unconfigured Agent instead copies a development-only prompt that points at the
watcher-managed launcher. Loading the unpacked extension into your regular
browser uses the watcher-managed debug Host instead of the release Host
registration.

Run `npm run dev:browser-extension` from the repository root while debugging.
It watches the extension sources and its shared UI, contract, diagnostics,
kernel, IndexedDB storage, MCP sources and Rust Companion, then rebuilds the
debug extension package at `apps/browser-extension/dist/dev-unpacked` and the
Rust Companion at `apps/cospace-companion/target/release`. The debug build keeps
the release version in `manifest.json` but shows `-dev` in the popup and review
UI version label; the production `dist/unpacked` and store ZIP inputs are not
overwritten.

Load `apps/browser-extension/dist/dev-unpacked` in Chrome. The debug build
connects only to the debug-only Native Messaging host
`com.cospace.review_bridge.dev`. While the watcher runs, it registers that
debug-only host for the Chromium profiles that already exist on this computer
(Chrome, Chromium, Edge and Brave), and removes those debug registrations when
it stops. The release registration `com.cospace.review_bridge` is never
modified, so a debug extension can never reach the release Host and a release
extension can never reach the debug Host.

The first build prints this checkout's private development HOME under
`/tmp/cospace-dev-<checkout id>` (kept short for Unix socket limits and reused
across watcher restarts so existing WorkBuddy configuration stays on the same
endpoint). If you prefer a fully isolated browser profile, use Chrome for
Testing with that HOME and a separate user data directory.

```sh
DEV_HOME=/tmp/cospace-dev-XXXXXX
CHROME=/path/to/chrome
HOME="$DEV_HOME" "$CHROME" --user-data-dir="$DEV_HOME/chrome" --load-extension="$PWD/apps/browser-extension/dist/dev-unpacked"
```

The Host and test MCP launcher share an isolated IPC endpoint. The watcher
prepares isolated development MCP configuration for all four known Agents under
`$DEV_HOME` (`.claude.json`, `.codex/config.toml`, `.cursor/mcp.json`,
`.workbuddy/mcp.json`) and the Skill under `$DEV_HOME/.workbuddy`; running a test
Agent with `HOME=$DEV_HOME` uses those files without touching daily
configuration. Rebuilds only add or refresh the owned `cospace-browser-test`
entry and keep other settings the test client writes to those files. A TOML
layout that cannot safely take an appended table (for example an inline
`mcp_servers` table) is rejected with guidance to use the isolated profile. The
popup prompt prefers that isolated profile.

The popup's Agent inventory reads the real home's configuration read-only
through the launcher's `COSPACE_AGENT_HOME` and counts only entries that point
at this session's development launcher, so release-only entries and the
generated isolated fixtures do not appear as configured. Reload the extension
and restart the test MCP after rebuilding.

The watcher owns the debug session lifecycle: it writes a heartbeat lease, and
the generated Host/MCP launchers require that lease. A debug extension accepts
only a debug Host (and a release extension rejects a debug Host), so the two
builds cannot cross-connect. When the watcher stops, the lease is removed and
the debug Host/MCP processes exit; the debug-only browser registration is
removed too, and starting them again requires a running watcher. The watcher
never stops other Hosts, modifies the release Host registration, or edits
personal MCP settings or Skills. If isolation fails, stop and fix the error.
Windows automatic setup is unavailable.

To connect a daily Agent profile instead, close it and run
`node scripts/configure-workbuddy-browser-mcp.mts --agent <claude-code|codex|cursor|workbuddy>`
while the watcher is ready. The `--workbuddy` flag remains as an alias. The
command reuses the stable development HOME and refuses to touch personal
configuration until the current watcher session has registered its Host and
published that session. It backs up the target config beside itself as
`<config>.cospace-debug/original`, adds only `cospace-browser-test`, preserves
release and third-party entries, and refuses a name collision. Restart the
Agent and confirm it appears online in the debug popup.

Stop the Agent, then run the matching
`node scripts/configure-workbuddy-browser-mcp.mts --agent <id> --restore`
(or legacy `--restore` for WorkBuddy). It verifies the config was not edited
concurrently and restores the original file, removing a file it created. If
either side changed, it refuses to overwrite and keeps the backup; remove only
the `cospace-browser-test` entry pointing at the printed launcher, preserve
release and third-party entries, then delete the backup directory after
verification.

### Trace a runtime failure

1. **Review page:** open the review tab's DevTools Console and reproduce the
   failure. The page emits sanitized `[CoSpace diagnostics]` records there.
   Open **排障信息** in the page to copy the bounded, page-local event report.
   It includes stable error codes and request IDs, but no page history, host
   logs, document content or raw exception text.
2. **Background/service worker:** open `chrome://extensions/`, find CoSpace,
   choose **Details**, then **Inspect views** → **service worker** (wording may
   vary by Chromium version). Keep that DevTools window open while reproducing;
   inspect its Console for extension message-handler and Native Messaging
   failures. Reload the extension after rebuilding, then reopen the worker
   inspector if Chrome stopped the worker.
3. **Native Messaging setup:** open popup settings and retry the bridge check.
   Run `cospace-companion doctor` with the installed binary
   to check that the per-user registration and installed runtime exist. `doctor`
   does not prove Chrome connected or that the MCP client is using the same OS
   user; verify the popup bridge status as well. Expand **Errors** on the
   CoSpace card at `chrome://extensions/` for host launch or registration
   failures.
4. **MCP request path:** confirm the bridge is connected, then reproduce from
   the Agent. Keep MCP protocol stdout clean; inspect the AI assistant's MCP server
   stderr/log panel for Companion startup errors. The bridge and extension
   service worker can be inspected separately using the steps above.

The diagnostics report is intentionally page-local. It cannot bundle service
worker, Native Messaging Host or AI assistant logs; collect those from their respective
DevTools/log panels and correlate with the report's request ID and timestamp.

Run `npm run check:browser-extension` for the targeted review synchronization
and Markdown decision tests followed by a packaged build, or
`npm run build:browser-extension` for just the package build. To investigate a
failed action, follow the runtime trace above. The report is held in the current
page only and clears when that page closes.

```json
{
  "mcpServers": {
    "cospace-browser": {
      "command": "/absolute/path/to/cospace-companion",
      "args": ["mcp"]
    }
  }
}
```

Keep Chrome open and connect the bridge from the extension popup before
using the MCP tools. The MCP entry and Native Messaging host must run as the
same OS user.

Release installs use the Rust Companion
([`apps/cospace-companion`](../cospace-companion/README.md)): one binary per
platform, no Node.js runtime, and per-user registration for every installed
Chrome, Edge, Brave and Chromium on macOS, Linux and Windows. Run
`cospace-companion uninstall-host` to remove the CoSpace registration without
touching browser review data.

Removing the extension or clearing Chrome site data removes its IndexedDB
review data. Export a full backup from the workbench's **数据备份** action before removing
the extension or clearing Chrome data. Restore never overwrites an existing
CoSpace browser profile. The JSON backup is unencrypted, has a 32 MB limit, and
should be kept in a secure location.
