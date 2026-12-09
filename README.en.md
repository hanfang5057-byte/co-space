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
| DSH plugin | Reference documents and review suggestions in DSH conversations | MCP tools, authenticated HTTP/SSE, and its SQLite profile run inside the DSH plugin process; requires DSH `0.2.3-alpha.2` or later (verified on `0.2.3-alpha.2`–`0.2.3-alpha.4`; later releases load as well). Install the stable release with `dsh plugin add dsh-plugin-space@0.3.0` (`0.2.5` supports only `0.2.3-alpha.3`). |
| Browser extension | Manage documents and review suggestions locally in a browser | Uses an independent IndexedDB profile, separate from DSH data. |

To discover the DSH plugin in its market, add the [market index](https://raw.githubusercontent.com/hanfang5057-byte/co-space/main/market/index.json) to DSH's Custom plugin indexes.

In DSH, the same review looks like this:

[![CoSpace open in DeepSeek Harness: the conversation proposes edits on the left, and the document marks each change in red and green for you to accept or reject.](assets/preview.png)](assets/preview.png)

## How it works

CoSpace stores documents as Markdown. Agents propose versioned text replacements to existing documents; you review and accept or reject each one. Users can create a blank document, and agents can create documents with initial content. Comments are user-authored context and are sent to an agent only after the user explicitly asks it to handle them.

DSH documents and review records are stored in local SQLite. The browser extension stores data in its own IndexedDB profile. Import legacy data only with the dedicated migration script, which preserves source data and validates the target.

## Architecture

The DSH plugin and browser extension share the pure business kernel and review UI. DSH composes MCP, authenticated HTTP/SSE, and its SQLite profile in one plugin process. The browser extension runs independently through its browser storage adapter.

Architecture boundaries are maintained in [`AGENTS.md`](AGENTS.md) and the TypeScript exports of each workspace package. The DSH adapter, shared kernel, storage, and transports live under `adapters/dsh/` and `packages/`.

## Development

Development requires Node.js 22.22.2 or later; the selected Node.js build must run on the target system.

```sh
npm install
npm run check
npm run build:dsh
npm run dev:dsh    # watch and rebuild the DSH plugin
npm run build:browser-extension
npm run dev:browser-extension
```

Use `npm run check` for type checking, linting, formatting, and the full test suite.

`npm run dev:dsh` reports whether a DSH profile loads `adapters/dsh/dist`; `--profile <name>` selects the profile, and `--install` installs the staged package when it is missing. See the [browser extension guide](apps/browser-extension/README.md) for extension development.

Build and verify each product from its own staging directory; the root workspace is private and must not be published. Executable release checks are maintained by npm scripts and GitHub Actions workflows.

## Project documentation

- [DSH plugin](adapters/dsh/README.md)
- [Browser extension documentation](apps/browser-extension/README.md)
- [Changelog](CHANGELOG.md)
- [License](LICENSE): MIT
