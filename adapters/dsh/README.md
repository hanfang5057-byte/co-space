# CoSpace: AI document collaboration for DSH

CoSpace helps you work on Markdown documents with an AI assistant in DeepSeek Harness. The assistant proposes changes; you review each suggestion and decide whether to keep it. Comments stay with the document and are shared with the assistant only when you ask.

![CoSpace open in DeepSeek Harness: the AI assistant proposes edits on the left, while the document on the right marks each change in red and green for you to decide whether to keep](https://raw.githubusercontent.com/hanfang5057-byte/co-space/main/assets/preview.png)

## Install

- **DSH Desktop / Web**: open **Plugins**, choose **Add plugin**, enter `dsh-plugin-space`, then enable it. A **CoSpace** entry appears in the sidebar.
- **CLI**: check the [website](https://cospace.hakov.cn/) or npm for the current stable release and run `dsh plugin add dsh-plugin-space@<version>`. Version 0.3.5 is installable with `dsh plugin add dsh-plugin-space@0.3.5` once it is published.

Requires DSH `0.2.3-alpha.2` or later, with Node.js `24.22.3+` in the 24.x line or `26.13.1+` in the 26.x line, matching the host's engine range. Verified on `0.2.3-alpha.2` through `0.3.0-rc.1`; later releases load the same build without a separate declaration. Hosts at or below `0.2.3-alpha.1` remain rejected, because the review API depends on authenticated routes and an admitted Peer. New versions are distributed through npm; existing GitHub Releases retain their historical tarballs.

Upgrading from a plugin release below 0.3.x: a 0.3.x host rejects a plugin whose `engines.dsh` does not accept the host version, and a profile pinned to `^0.1.9` never resolves to 0.3.x. DSH then prints `dsh: skipping profile bundle "dsh-plugin-space": …` at startup and the CoSpace panel is missing or blank, with no other error. Reinstall the current stable release into that profile with `dsh plugin --profile <profile> add dsh-plugin-space@<version>`, replacing `<version>` with the published version.

In the first day after a release, an install that uses the floating `latest` tag can fail with `ERR_PNPM_TARBALL_EXTRACT`: pnpm's release-age policy resolves such a tag to the oldest published version instead of the new one. Install the exact published version instead of retrying.

## Use

- Open **CoSpace** in the sidebar to create a document, read the text, and decide each pending suggestion.
- Use the composer's **+** menu to reference one or more CoSpace documents as `space:<docId>`.
- MCP results for a specific document include a DSH resource link (`dsh-resource://space/<id>`) that opens the document in the CoSpace sidebar.
- Select text in a document to leave a comment; **Ask the AI assistant to handle comments** sends only the document reference and a short instruction.

## Development

Run `npm run dev:dsh` at the workspace root to watch and rebuild `adapters/dsh/dist`. The watcher reports whether a DSH profile loads that build; `--profile <name>` selects the profile, and `--install` installs the staged package into it when it is missing, through `dsh plugin add` or a direct profile link when no CLI can be found. Restart DSH after a new install and reload the plugin after later rebuilds. DSH uses an isolated `cospace-dsh-dev` data profile by default; `COSPACE_DEV_HOME` selects an explicit development profile.

## Data

Documents, suggestions, comments, and comment-handling results are stored by the DSH plugin in its profile (`~/.cospace/agents/dsh/review.sqlite`, or `COSPACE_WEB_HOME`). MCP tools, authenticated HTTP/SSE routes and SQLite storage are composed in the DSH plugin process; there is no daemon hop. A profile written by an earlier release is converted the first time it is opened: the plugin keeps and verifies a backup next to the database, adds the current state, and leaves every source row in place, so upgrading never blocks access to existing documents. `npm run migrate:review-kernel-state -- --home /absolute/path/to/profile` performs the same conversion offline for an operator who needs to inspect or repeat it. Suggested edits take effect only after you accept them. Comments are sent to the AI assistant only after you explicitly ask. Privacy: the plugin keeps that data in the local profile, never uploads documents to CoSpace servers, and sends content to the AI assistant only when you ask it to act. It cannot read browser pages. The consolidated privacy notice for the plugin and the browser extension is at https://cospace.hakov.cn/privacy/browser-extension/.

## Links

- [Source and documentation](https://github.com/hanfang5057-byte/co-space)
- [Plugin index](https://cospace.hakov.cn/market/index.json) — refreshed on every release; [dsh.so](https://www.dsh.so/) is the broader discovery market
- [Security policy](https://github.com/hanfang5057-byte/co-space/blob/main/SECURITY.md)
