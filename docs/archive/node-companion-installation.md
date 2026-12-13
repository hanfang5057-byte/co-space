# CoSpace MCP Companion (legacy Node.js reference)

> **Historical archive.** The commands and release details below describe the former Node.js package. For current installation and distribution, see the [Rust Companion README](../../apps/cospace-companion/README.md) and [release runbook](../releasing.md).

> **The user-facing companion is now the Rust build.** Install it with the
> instructions in [`apps/cospace-companion/README.md`](../../apps/cospace-companion/README.md);
> it is a single binary with no Node.js, npm, or private runtime.
>
> This package remains in the workspace during the transition because it is the
> behavioural reference the Rust implementation is verified against:
> `scripts/companion-contract.mts` records its MCP responses, and
> `apps/cospace-companion/tests/contract.rs` replays them. Do not point new users
> at the Node installer.
>
> It is **no longer published to npm**: `0.3.4` is the last published version and
> the package is deprecated on the registry. The version marker still advances the
> Rust crate version, which is why the release tooling is shared.

The rest of this file documents the legacy Node.js package for maintainers.

## Legacy package

The CoSpace MCP Companion connects an AI assistant to CoSpace (智联文档空间), an AI document collaboration workspace. CoSpace stores documents in the browser; you decide whether to keep each suggested edit. This package supplies the MCP server and Chrome Native Messaging Host installer. It does not run a document service or local website.

## Install

1. Install and load the CoSpace browser extension. Copy its ID from the extension settings page.
2. Run the one-line installer for your OS. It downloads a private Node.js runtime and the Companion, then installs the required skill, configures MCP, and registers the Chrome bridge for the selected Agent.

```sh
# macOS or Linux
curl -fsSL https://hanfang5057-byte.github.io/co-space/install/install.sh | bash -s -- --agent <agent> --extension-id <extension-id>
```

```powershell
# Windows PowerShell
& ([scriptblock]::Create((Invoke-RestMethod 'https://hanfang5057-byte.github.io/co-space/install/install.ps1'))) -Agent '<agent>' -ExtensionId '<extension-id>'
```

Supported Agent names: `workbuddy`, `claude-code`, `codex`, `cursor`, `gemini-cli`, `github-copilot`, `cline`, `windsurf`, and `opencode`. Restart the Agent after setup.

To remove the CoSpace setup from all supported Agents, use the matching bootstrap with `--uninstall` on macOS/Linux or `-Uninstall` on Windows:

```sh
curl -fsSL https://hanfang5057-byte.github.io/co-space/install/install.sh | bash -s -- --uninstall
```

```powershell
& ([scriptblock]::Create((Invoke-RestMethod 'https://hanfang5057-byte.github.io/co-space/install/install.ps1'))) -Uninstall
```

Uninstall removes only CoSpace-owned MCP entries, unchanged managed skills, Chrome registration, and Companion runtimes. An unrecognized MCP entry is left alone and keeps the runtime in place.

The installer downloads Node.js 22.22.2 into a CoSpace-owned user directory; no system Node.js or npm is required. MCP configuration and the Native Messaging Host use that shared runtime. Companion and host launchers are versioned so updates do not overwrite a running process; obsolete host versions are removed after registration switches to the new one. On Windows, the Native Messaging Host is a SEA launcher that uses the shared runtime to start the host script. Chrome registrations are per-user on macOS, Linux, and Windows. The bridge uses a user-only local socket on Unix and a named pipe on Windows.

## Commands

- `cospace-agent-space mcp`: start the MCP stdio process.
- `cospace-agent-space setup --agent <agent> --extension-id <id>`: configure MCP, install the required skill, and register the Chrome bridge in one operation.
- `cospace-agent-space uninstall`: remove CoSpace-owned setup across supported Agents.
- `cospace-agent-space install-host <id>`: install/replace this package's per-user host registration.
- `cospace-agent-space uninstall-host`: remove the matching registration and installed runtime without changing browser data.
- `cospace-agent-space install-skill --agent <agent|all>`: install or update the skill for one or all supported Agents.
- `cospace-agent-space install-skill --path <absolute directory>`: install or update the skill in an AI assistant's directory.
- `cospace-agent-space update-skill --agent <agent|all>`: explicitly update one or all supported Agent skills.
- `cospace-agent-space uninstall-skill --agent <agent|all>`: remove only unchanged CoSpace-managed skills.
- `cospace-agent-space show-skill`: print the generated skill for manual installation.
- `cospace-agent-space doctor`: report local registration/runtime and supported Agent skill states (does not prove Chrome is connected).

Supported Agent names are `workbuddy`, `claude-code`, `codex`, `cursor`, `gemini-cli`, `github-copilot`, `cline`, `windsurf`, and `opencode`. The skill is generated from the shared Agent contract and included in this Companion package. Re-running `install-skill` or `update-skill` updates only a skill whose install marker still matches its current contents. Starting a newer Companion also updates unchanged, CoSpace-managed skills for any supported Agent; restart the Agent to reload changed instructions. Edited or unmanaged files are left untouched. `--agent all` writes once to each distinct global skills directory.

This package has an independent release intent at
`release/agent-co-space-version.json`. Use
`npm run bump:browser-companion` to advance its patch version, or
`npm run version:browser-companion -- <version>` to set one explicitly. Merging
that marker to `main` triggers `.github/workflows/publish-local-server.yml`,
which publishes this package to npm with Trusted Publishing and verifies the
registry result. Check npm before sharing an install command; a version marker
alone does not mean publication completed.

The bootstrap scripts are versioned with the Companion. They install the latest
published Companion version and keep the pinned Node.js runtime in a CoSpace-owned
per-user directory. Re-running the appropriate script upgrades the selected
Agent's MCP entry, refreshes only an unchanged managed skill, and updates the
Chrome host registration.

## Build and verify locally

From the repository root, run `npm run build:browser-companion`, then
`npm run pack:check --prefix apps/agent-co-space`. The package keeps its MCP
runtime and Native Messaging Host inside `dist/`; the native host installer
copies the host to a stable per-user path before writing Chrome's registration.
