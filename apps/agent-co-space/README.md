# @hanfang5057/agent-co-space

MCP companion for the CoSpace browser extension. The extension owns review data in browser IndexedDB; this package supplies the stdio MCP server and Chrome Native Messaging Host installer. It does not run a review daemon or local website.

## Install

1. Install and load the CoSpace browser extension. Copy its ID from the extension settings page.
2. Run `npx -y @hanfang5057/agent-co-space install-host <extension-id>` once for the current OS user.
3. Configure the Agent MCP server:

```json
{
  "mcpServers": {
    "cospace": {
      "command": "npx",
      "args": ["-y", "@hanfang5057/agent-co-space", "mcp"]
    }
  }
}
```

4. Keep the browser running and use the extension settings page to connect the bridge.

The Native Messaging Host is copied to `~/.cospace-browser-bridge/native-host` (or the equivalent home directory) so it does not depend on the temporary npx cache. The bridge uses a user-only local Unix socket on Unix systems. Native host registration currently supports Chrome on Linux and macOS; Windows and other browsers need their own registration adapters.

## Commands

- `cospace-agent-space mcp`: start the MCP stdio process.
- `cospace-agent-space install-host <id>`: install/replace this package's per-user host registration.
- `cospace-agent-space uninstall-host`: remove the matching registration and installed runtime without changing browser data.
- `cospace-agent-space doctor`: report local registration/runtime presence (does not prove Chrome is connected).

The package is not published yet; this branch verifies its artifacts locally. No registry publication or release workflow change was made.

## Build and verify locally

From the repository root, run `npm run build:browser-companion`, then
`npm run pack:check --prefix apps/agent-co-space`. The package keeps its MCP
runtime and Native Messaging Host inside `dist/`; the native host installer
copies the host to a stable per-user path before writing Chrome's registration.
