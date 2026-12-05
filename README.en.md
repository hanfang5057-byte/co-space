# CoSpace (智联文档空间)

Let agents help draft and revise documents while you decide which changes take effect.

English | [中文](README.md)

CoSpace is a workspace for agents and personal documents. An agent can read documents you name, create a new document, or propose versioned edits at specific text ranges. Existing documents change only after you accept a suggestion. Overlapping edits are rejected to protect concurrent work.

[![CoSpace document review](assets/preview.png)](assets/preview.png)

*Review agent suggestions locally.*

## Get started

CoSpace has two product entry points. Check the [website](https://hanfang5057-byte.github.io/co-space/) for current availability and installation instructions:

| Entry point | Use case | Installation and status |
| --- | --- | --- |
| DSH plugin | Reference documents and review suggestions in DSH conversations | npm package `dsh-plugin-space`; the target host is DSH `0.2.3-alpha.3`; the restored Node core still requires real-host validation. |
| Local Server | Local browser review for agents supporting stdio MCP | The stable release is available on npm as `agent-co-space`. To install for WorkBuddy, ask WorkBuddy to run `npx -y --prefer-online agent-co-space@latest install --agent workbuddy`. [Installation guide](apps/local-server/README.md) |

To discover the DSH plugin in its market, add the [market index](https://raw.githubusercontent.com/hanfang5057-byte/co-space/main/market/index.json) to DSH's Custom plugin indexes.

In DSH, the same review looks like this:

[![CoSpace open in DeepSeek Harness: the conversation proposes edits on the left, and the document marks each change in red and green for you to accept or reject.](assets/preview.png)](assets/preview.png)

## How it works

CoSpace stores documents as Markdown. Agents propose versioned text replacements to existing documents; you review and accept or reject each one. Users can create a blank document, and agents can create documents with initial content. Comments are user-authored context and are sent to an agent only after the user explicitly asks it to handle them.

Documents and review records are stored in local SQLite. In the 0.2.5 stable release, DSH and Local Server use separate data directories. The 0.2.6 preview shares `~/.cospace/webapp` by default, managed by the Local Server daemon. Back up legacy DSH data and use the [dedicated migration script](apps/local-server/README.md) before importing it. MCP tools operate on explicitly named documents.

## Architecture

In the 0.2.6 preview, DSH and Local Server share one Node.js review core and daemon. DSH connects through an authenticated local interface rather than opening the shared database directly.

See [system architecture](docs/09-host-adapters-architecture.md), the [adapter integration guide](docs/14-adapter-integration.md), and the [review core notes](docs/07-review-core.md) for detailed boundaries, integration steps, and review semantics.

## Development

Development requires Node.js 22.22.2 or later; the selected Node.js build must run on the target system.

```sh
npm install
npm run test:fast
npm run check
npm run build:dsh
npm run dev:dsh    # watch and rebuild the DSH plugin
npm run dev:local  # run and watch Local Server
```

Use `test:fast` during development; `check` runs the full suite, including local service and migration tests.

Local Server uses a separate temporary development data directory; see the [Local Server guide](apps/local-server/README.md) for MCP setup and custom paths. For DSH, link the profile to `dist/dsh-plugin` as described in the [DSH integration guide](docs/04-dsh-integration.md).

See the [unified release process](docs/16-release-process.md) for build and release commands. Build and verify each product from its own staging directory; the root workspace is private and must not be published.

## Project documentation

- [DSH plugin](adapters/dsh/README.md)
- [Local Server documentation](apps/local-server/README.md)
- [Product plan](PLAN.md)
- [License](LICENSE): MIT
