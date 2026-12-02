# CoSpace (智联文档空间)

Let agents help draft and revise documents while you decide which changes take effect.

English | [中文](README.md)

CoSpace is a workspace for agents and personal documents. An agent can read documents you name, create a new document, or propose versioned edits at specific text ranges. Existing documents change only after you accept a suggestion. Overlapping edits are rejected to protect concurrent work.

[![CoSpace Desktop: the document workbench and agent connection on the left, with a comment highlighted in the document and its card floating on the right.](assets/preview-desktop.png)](assets/preview-desktop.png)

*Desktop: the workbench in its own window, with comments left inline on the text.*

## Get started

CoSpace has two product entry points. Check the [website](https://hanfang5057-byte.github.io/co-space/) for current availability and installation instructions:

| Entry point | Use case | Installation and status |
| --- | --- | --- |
| DSH plugin | Reference documents and review suggestions in DSH conversations | npm package `dsh-plugin-space`; add it from DSH's Plugins page or run `dsh plugin add dsh-plugin-space`. The Rust native package has been verified with DSH `0.2.3-alpha.3` and Node.js 24.22.3+ in the 24.x line or 26.3.0+ in the 26.x line (including DSH's bundled version); other DSH versions require compatibility verification first. |
| Desktop | Provide a local document workbench to agents that support stdio MCP | Released: macOS (Apple silicon only) and Linux (deb/AppImage) installers are available from [Releases](https://github.com/hanfang5057-byte/co-space/releases); Intel Macs are unsupported. See the [website](https://hanfang5057-byte.github.io/co-space/) and [Desktop documentation](apps/desktop/README.md) for installation and migration. The legacy Local Server is no longer distributed; Desktop imports its data on first launch. |

To discover the DSH plugin in its market, add the [market index](https://raw.githubusercontent.com/hanfang5057-byte/co-space/main/market/index.json) to DSH's Custom plugin indexes.

In DSH, the same review looks like this:

[![CoSpace open in DeepSeek Harness: the conversation proposes edits on the left, and the document marks each change in red and green for you to accept or reject.](assets/preview.png)](assets/preview.png)

## How it works

CoSpace stores documents as Markdown. Agents propose versioned text replacements to existing documents; you review and accept or reject each one. Users can create a blank document, and agents can create documents with initial content. Comments are user-authored context and are sent to an agent only after the user explicitly asks it to handle them.

Documents and review records are stored in local SQLite. The DSH plugin and Desktop use separate data directories. MCP tools operate on explicitly named documents and do not enumerate documents.

## Architecture

One Rust review core serves DSH and Desktop. DSH calls it through Node-API; Desktop links it directly. The products keep separate runtimes and data homes, and integrate with the core through their host adapters.

See [system architecture](docs/09-host-adapters-architecture.md), the [adapter integration guide](docs/14-adapter-integration.md), and the [review core notes](docs/07-review-core.md) for detailed boundaries, integration steps, and review semantics.

## Development

Development requires Node.js 22.22.2 or later; desktop development and packaging require Node.js 24+, Rust, and the target platform's build dependencies.

```sh
npm install
npm run test:fast
npm run check
npm run build:dsh
```

Use `test:fast` during development; `check` runs the full suite, including local service, migration, and update coordination tests.

See the [unified release process](docs/16-release-process.md) for build and release commands. Build and verify each product from its own staging directory; the root workspace is private and must not be published.

## Project documentation

- [DSH plugin](adapters/dsh/README.md)
- [Desktop documentation](apps/desktop/README.md)
- [Product plan](PLAN.md)
- [License](LICENSE): MIT
