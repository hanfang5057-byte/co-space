# CoSpace

Let an AI assistant help draft and revise documents. You decide which suggested changes to keep.

English | [中文](README.md)

CoSpace is an AI document collaboration workspace. Your AI assistant can read documents you select, create new documents, or propose versioned edits to specific passages. Existing documents change only when you accept a suggestion. Conflicting edits are rejected to protect your work.

[![The CoSpace browser workbench marks each AI edit inline, with a card to accept or reject it](assets/extension-workbench-en.png)](assets/extension-workbench-en.png)

_Review suggested edits from your AI assistant in the browser workbench and decide which to keep._

## Get started

CoSpace has two product entry points. Check the [website](https://cospace.hakov.cn/en/) ([中文](https://cospace.hakov.cn/)) for current availability and installation instructions:

| Entry point       | Use case                                                                                  | Installation and status                                                                                                                                                                                                                                                                                                         |
| ----------------- | ----------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| DSH plugin        | Reference documents in DSH conversations, then decide whether to keep each suggested edit | MCP tools, authenticated HTTP/SSE, and its SQLite profile run inside the DSH plugin process; requires DSH `0.2.3-alpha.2` or later (verified on `0.2.3-alpha.2`–`0.3.0-rc.1`; later releases load as well). Install the current stable release with `dsh plugin add dsh-plugin-space@<version>` (replace `<version>` with the version shown by the [website](https://cospace.hakov.cn/en/) or npm; `0.2.5` supports only `0.2.3-alpha.3`). |
| Browser extension | Manage documents locally and decide which suggested edits to keep                         | Uses an independent IndexedDB profile, separate from DSH data. First use: copy the setup instruction from the extension popup and hand it to your assistant, which installs a single-file local connector (no Node.js).                                                                                                         |

Upgrading from a plugin release below 0.3.x: a 0.3.x host rejects a plugin whose `engines.dsh` does not accept the host version, and a profile pinned to `^0.1.9` never resolves to 0.3.x. The confirmable symptom is `dsh: skipping profile bundle "dsh-plugin-space": …` in the startup output, with the CoSpace panel missing or blank. Reinstall the current stable release into that profile with `dsh plugin --profile <profile> add dsh-plugin-space@<version>` (replace `<version>` with the published version).

To discover the DSH plugin in a market, add [dsh.so](https://www.dsh.so/) (`https://cdn.dsh.so/market/index.json`) — broad coverage with install verification. This project also publishes [its own index](https://cospace.hakov.cn/market/index.json), refreshed on every release, which you can add alongside it for the newest version and metadata; both sources coexist and search merges them.

In DSH, the same review looks like this:

[![CoSpace open in DeepSeek Harness: the conversation proposes edits on the left, and the document marks each change in red and green for you to accept or reject.](assets/preview.png)](assets/preview.png)

## How it works

CoSpace stores documents as Markdown. Your AI assistant can propose versioned text replacements to existing documents; you decide whether to accept or reject each one. You can create a blank document, or ask the assistant to draft a new one. Comments stay with the document and are shared with the assistant only after you ask it to handle them.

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

The browser's local connector is written in Rust and needs Rust 1.85 or newer:

```sh
npm run build:companion
npm run test:companion
```

Use `npm run check` for type checking, linting, formatting, and the full test suite.

`npm run dev:dsh` reports whether a DSH profile loads `adapters/dsh/dist`; `--profile <name>` selects the profile, and `--install` installs the staged package when it is missing. See the [browser extension guide](apps/browser-extension/README.md) for extension development.

Build and verify each product from its own staging directory; the root workspace is private and must not be published. Executable release checks are maintained by npm scripts and GitHub Actions workflows.

## Project documentation

- [DSH plugin](adapters/dsh/README.md)
- [Browser extension documentation](apps/browser-extension/README.md)
- [Local connector (Rust Companion)](apps/cospace-companion/README.md)
- [Changelog](CHANGELOG.md)
- [License](LICENSE): MIT
