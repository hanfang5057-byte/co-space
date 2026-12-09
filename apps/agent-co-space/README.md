# CoSpace MCP Companion

The CoSpace MCP Companion connects an AI assistant to CoSpace (智联文档空间), an AI document collaboration workspace. CoSpace stores documents in the browser; you decide whether to keep each suggested edit. This package supplies the MCP server and Chrome Native Messaging Host installer. It does not run a document service or local website.

## Install

1. Install and load the CoSpace browser extension. Copy its ID from the extension settings page.
2. Run `npx -y agent-co-space install-host <extension-id>` once for the current OS user.
3. Install the CoSpace skill into WorkBuddy, or choose a skill directory used by another AI assistant:

```sh
npx --prefer-online -y agent-co-space install-skill --agent workbuddy
# Or: npx --prefer-online -y agent-co-space install-skill --path <absolute skill directory>
```

4. Configure the MCP server in your AI assistant:

```json
{
  "mcpServers": {
    "cospace": {
      "command": "npx",
      "args": ["--prefer-online", "-y", "agent-co-space", "mcp"]
    }
  }
}
```

5. Keep the browser running and use the extension settings page to connect the bridge.

The Native Messaging Host is copied to `~/.cospace-browser-bridge/native-host` (or the equivalent home directory) so it does not depend on the temporary npx cache. The bridge uses a user-only local Unix socket on Unix systems. Native host registration currently supports Chrome on Linux and macOS; Windows and other browsers need their own registration adapters.

## Commands

- `cospace-agent-space mcp`: start the MCP stdio process.
- `cospace-agent-space install-host <id>`: install/replace this package's per-user host registration.
- `cospace-agent-space uninstall-host`: remove the matching registration and installed runtime without changing browser data.
- `cospace-agent-space install-skill --agent workbuddy`: install or update the WorkBuddy skill.
- `cospace-agent-space install-skill --path <absolute directory>`: install or update the skill in an AI assistant's directory.
- `cospace-agent-space update-skill ...`: explicit alias for `install-skill`.
- `cospace-agent-space uninstall-skill ...`: remove only an unchanged CoSpace-managed skill.
- `cospace-agent-space show-skill`: print the generated skill for manual installation.
- `cospace-agent-space doctor`: report local registration/runtime and WorkBuddy skill state (does not prove Chrome is connected).

The skill is generated from the shared Agent contract and included in this Companion package. Re-running `install-skill` updates only a skill whose install marker still matches its current contents. When a managed WorkBuddy skill is installed, starting a newer Companion also updates it if it remains unedited; restart WorkBuddy to reload changed instructions. Edited or unmanaged files are left untouched.

This package has an independent release intent at
`release/agent-co-space-version.json`. Use
`npm run bump:browser-companion` to advance its patch version, or
`npm run version:browser-companion -- <version>` to set one explicitly. Merging
that marker to `main` triggers `.github/workflows/publish-local-server.yml`,
which publishes this package to npm with Trusted Publishing and verifies the
registry result. Check npm before sharing an install command; a version marker
alone does not mean publication completed.

## Build and verify locally

From the repository root, run `npm run build:browser-companion`, then
`npm run pack:check --prefix apps/agent-co-space`. The package keeps its MCP
runtime and Native Messaging Host inside `dist/`; the native host installer
copies the host to a stable per-user path before writing Chrome's registration.
