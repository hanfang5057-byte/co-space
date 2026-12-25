# CoSpace Companion (Rust)

A single-file local connector that lets an AI assistant work on CoSpace documents
held by the CoSpace browser extension. It replaces the previous Node.js
companion: no Node.js, npm, or installer runtime is downloaded, and the whole
program is one ~1.6 MB binary per platform.

The binary has two modes:

```text
Agent ── MCP over stdio ──▶ cospace-companion mcp ── local socket ──▶
cospace-companion host ── Native Messaging ──▶ browser extension
```

- `mcp` is the MCP stdio server an assistant starts.
- `host` is the same executable launched by Chrome, Edge, Brave or Chromium with
  the extension origin as its first argument.

All review decisions stay in the extension and its IndexedDB profile. The
companion validates arguments, forwards kernel calls, and shapes results; it
never stores documents.

## Install

The supported path is the installer on the CoSpace site, run by the assistant the
user is connecting:

```sh
# macOS or Linux
curl -fsSL <site>/install/install.sh | sh -s -- --extension-id <32 letters a-p>
```

```powershell
# Windows PowerShell
& ([scriptblock]::Create((Invoke-RestMethod '<site>/install/install.ps1'))) -ExtensionId '<32 letters a-p>'
```

The installer:

1. Resolves the published version from `latest.txt` and downloads the archive for
   this OS and CPU.
2. Verifies the archive against its published SHA-256 sidecar and refuses a
   mismatch before extracting anything.
3. Installs to `~/.cospace-companion/versions/<version>/` (macOS),
   `${XDG_DATA_HOME:-~/.local/share}/cospace-companion/versions/<version>/` (Linux), or
   `%LOCALAPPDATA%\CoSpace\companion\versions\<version>\` (Windows) and links
   `bin/cospace-companion`.
4. Runs `install-host`, which registers every Chromium-based browser that is
   actually installed.
5. Installs the CoSpace skill for assistants already present on the computer.
6. Prints the `mcpServers` snippet for the assistant to merge.

The extension sees its own id at runtime, so the popup always shows the exact
`--extension-id` value the user needs.

## Release signing configuration

The Companion release workflow requires the repository variables
`COSPACE_UPDATE_KEY_ID` and `COSPACE_UPDATE_PUBLIC_KEY_HEX` (a 32-byte Ed25519
public key encoded as lowercase hex), plus the repository secret
`COSPACE_UPDATE_PRIVATE_KEY_PEM`. The private key must be kept outside the
repository. The workflow refuses to sign if the private key does not match the
public key embedded in the binaries. Its workflow run number supplies the
monotonically increasing release sequence; avoid resetting that sequence when
moving or replacing the workflow. The site build needs the same two public
variables to verify signed assets before exposing the update metadata; it never
needs the private key.

Development builds with no trust variables compile without an update key and
report update checking as unavailable. Configure both trust variables together
when testing a signed development build. Signed manifests currently expire after
180 days, so maintainers must publish fresh signed metadata with a higher
sequence before expiry. The popup uses the installed Host's advertised update
capabilities to show the actions available on that installation.

## Commands

| Command                                                                  | Purpose                                                                                                                                                                                              |
| ------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `cospace-companion mcp`                                                  | Run the MCP stdio server.                                                                                                                                                                            |
| `cospace-companion host <origin>`                                        | Run the browser Native Messaging Host (normally started by the browser).                                                                                                                             |
| `cospace-companion install-host [--browser list] [--extension-id id]...` | Register the host with installed browsers and print the MCP snippet.                                                                                                                                 |
| `cospace-companion uninstall-host [--browser list]`                      | Remove only CoSpace-owned registrations.                                                                                                                                                             |
| `cospace-companion doctor [--json]`                                      | Report installed browsers, manifests, launcher path, bridge endpoint and, when a host answers, its version, protocol, extension handshake state and update state. Exit 1 when nothing is registered. |
| `cospace-companion show-skill`                                           | Print the bundled CoSpace review skill.                                                                                                                                                              |
| `cospace-companion version`                                              | Print the version.                                                                                                                                                                                   |

`doctor --json` reports `runtime.state`, which distinguishes `host-offline`, `timeout`,
`protocol-mismatch`, `extension-offline`, `extension-protocol-mismatch`, `extension-error`,
`connected`, `host-error` and `invalid-response`. `runtime.errorCode` describes a failed host
probe; `runtime.extensionErrorCode` records a failed extension handshake.

`install-host` registers only browsers it can detect:

| Platform | Detection                                                                  | Manifest                                                                                                                                                            |
| -------- | -------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| macOS    | `/Applications/<Browser>.app`, `~/Applications`, browser support directory | `~/Library/Application Support/<Browser>/NativeMessagingHosts/com.cospace.review_bridge.json`                                                                       |
| Linux    | `$XDG_CONFIG_HOME/<browser>` or the browser executable on `PATH`           | `$XDG_CONFIG_HOME/<browser>/NativeMessagingHosts/com.cospace.review_bridge.json`                                                                                    |
| Windows  | `%LOCALAPPDATA%`/`%PROGRAMFILES%` executable or the browser's `HKCU` key   | `%LOCALAPPDATA%\CoSpace\NativeMessagingHosts\com.cospace.review_bridge.json` plus `HKCU\Software\<Vendor>\<Browser>\NativeMessagingHosts\com.cospace.review_bridge` |

Store extension ids are not published yet, so `--extension-id` is required; the
list lives in `install::STORE_EXTENSION_IDS` and can be filled once the store
listing is approved without changing any other code.

## MCP configuration

`install-host` prints this; merge it and keep other servers:

```json
{
  "mcpServers": {
    "cospace": {
      "command": "<install root>/bin/cospace-companion",
      "args": ["mcp", "--agent", "claude-code"]
    }
  }
}
```

`install-host` accepts the same `--agent` label and writes it into the printed
`mcpServers` snippet, so the setup prompt can hand an Agent a ready-to-merge
entry instead of a bare `["mcp"]`.

`--agent` is optional. It labels the session in the popup's settings list and in
`doctor`; the value is self-declared, validated (`[a-z][a-z0-9-]{1,31}`) and
grants nothing. When it is omitted, the name the client sends in MCP
`initialize` is used instead.

The server exposes the same eight tools, the same JSON Schemas, and the same
CoSpace skill as the shared TypeScript contract. `contract/mcp-contract.json`
and `src/mcp_contract_generated.rs` are generated by
`npm run generate:mcp-contract` from `packages/transport-mcp/tool-contract.ts`;
do not edit them by hand. `contract/conformance/` holds shared scenarios run by
`npm run check:scope -- transport-mcp` against both the real TypeScript and Rust
MCP paths. `contract/contract.json` is the reviewed fixed wire-contract fixture
replayed by `tests/contract.rs`; it covers initialize, tools/list, resources,
successful responses, input errors and bridge failures without building or
executing a Node Companion.

## Bridge protocol

The extension and host speak versioned JSON lines over a per-user endpoint:

- Unix: `~/.cospace-browser-bridge/<profile>/bridge.sock` (0700 directory, 0600 socket).
- Windows: the named pipe `\\.\pipe\cospace-browser-<profile>`.

`COSPACE_BROWSER_PROFILE` selects a profile and is sanitised to
`[A-Za-z0-9_-]`, defaulting to `default`. The handshake negotiates
`minSupportedProtocolVersion`–`maxSupportedProtocolVersion`; an incompatible
range returns `UPDATE_EXTENSION` or `UPDATE_COMPANION` so the popup can say which
part is old. The handshake also exchanges `buildKind` (`debug` or `release`);
mismatched builds return `ENVIRONMENT_MISMATCH` instead of connecting.

Development launchers set `COSPACE_DEV_SESSION` to a heartbeat file written and
removed by `npm run dev:browser-extension`. Host and MCP processes refuse to
start without a fresh lease, exit when the lease disappears or its owner PID
changes, and report themselves as debug Hosts for the handshake. The debug
extension uses the separate Native Messaging host name
`com.cospace.review_bridge.dev`, which the watcher registers only while it runs.

The extension uses `ping` for the handshake and `status` and `start` for
updates. It announces preview support with `previewReady` and forwards
committed document changes to the Host. The Host sends `mcp-request` for bridge
calls, `mcp-status` for Agent sessions, and `lifecycle` for bridge ownership
and update restarts.

## Review links

Successful document creation, reads, and suggestion submissions can include a
`reviewUrl`. Open it in a browser tab or in an Agent sidebar that can display
loopback pages. It opens the shared single-document editor with document
editing, suggestion decisions, comments, preferences, and export. Recent
documents in the extension popup open the extension review page.

The Native Messaging Host listens on `127.0.0.1` and streams document changes
from the extension. Any local client with the review link can use the HTTP
review service. Each link carries a random Host locator for its browser profile
and host kind (development or release), and the Host rejects preview routes
that do not match its own locator. That keeps a link to one profile's documents
from following a recycled loopback port to another profile or Host. The locator
identifies a Host and profile; it is not an authorization boundary.

The Host remembers its port and locator across restarts. An older preview port
record without a locator is upgraded once at Host startup and keeps its port.
If the saved port is unavailable, the Host chooses a new one but keeps the
locator; read the document again to obtain its current address. Stable links
are not live sessions: when the Host restarts, an already open page's event
stream closes and the page shows its closed state. Reload or reopen the link
after the Host returns. Links from versions without a locator are not carried
over. The MCP tool catalog stays the same across standalone and embedded
review.

## Build and test

Requires Rust 1.85 or newer.

```sh
npm run build:companion    # cargo build --release --manifest-path apps/cospace-companion/Cargo.toml
npm run test:companion     # cargo test --manifest-path apps/cospace-companion/Cargo.toml
npm run check:companion-skill       # embedded skill + version match the repo markers
npm run check:companion-contract    # reviewed wire fixture is valid and current
npm run check:mcp-contract          # generated cross-language contract is current
```

Tests cover:

- `tests/contract.rs` — replays all reviewed fixed fixture exchanges against the
  Rust binary with a stub browser and compares every public payload, including
  paging cursors, version conflicts, validation errors, skill resources and
  bridge failures.
- `tests/host_bridge.rs` — plays the browser: Native Messaging framing,
  handshake, a relayed kernel call, session announcements, and clean shutdown.
- `tests/cli.rs` — isolated-HOME install/doctor/uninstall round trip.
- Unit tests for UTF-16 slicing, id generation, error mapping, browser list
  parsing and the skill digest.

Platforms are cross-checked with `cargo check --target x86_64-unknown-linux-gnu`
and `--target x86_64-pc-windows-gnu`; release assets are built on native runners
by `.github/workflows/build-companion.yml`.

## Troubleshooting

- `doctor` exits 1 and lists browsers as `not registered`: run `install-host` with
  the id from the popup. Browser profile resets drop the registration.
- The popup says the connector is offline: make sure the assistant was restarted
  after setup, and that the assistant's MCP config still points at an existing
  binary (`doctor` prints the path it expects).
- `BROWSER_PROTOCOL_MISMATCH` or `UPDATE_*`: the extension and companion protocol
  ranges do not overlap; install the newer companion, or update the extension.
- A stale socket from a crashed host is removed automatically; if a live host
  owns it, the new host exits with code 4 instead of fighting over the socket.

## Layout

```text
apps/cospace-companion/
  src/main.rs        CLI verbs and host-mode detection
  src/mcp/           JSON-RPC loop, tool catalog, eight tools, skill resources
  src/bridge.rs      local socket client with timeout and size limits
  src/host.rs        Native Messaging host and request relay
  src/install.rs     browser detection, manifests, Windows registry
  src/doctor.rs      local diagnostics
  src/error.rs       public error envelope and fault domains
  contract/          reviewed fixed wire fixture and generated contract
  contract/conformance/ shared cross-language behavior scenarios
  skill/             embedded CoSpace skill (generated)
  tests/             contract, host relay, CLI
```
