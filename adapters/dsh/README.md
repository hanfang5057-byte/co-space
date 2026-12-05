# CoSpace for DSH

Review agent-proposed Markdown edits in DeepSeek Harness: the agent proposes changes, and you accept or reject each suggestion. Comments stay in the document, and the agent reads them only when you ask it to.

![CoSpace open in DeepSeek Harness: the agent conversation proposes edits on the left, while the document on the right marks each change in red and green for you to accept or reject](https://raw.githubusercontent.com/hanfang5057-byte/co-space/main/assets/preview.png)

## Install

- **DSH Desktop / Web**: open **Plugins**, choose **Add plugin**, enter `dsh-plugin-space`, then enable it. A **CoSpace** entry appears in the sidebar.
- **CLI**: `dsh plugin add dsh-plugin-space@0.2.6-rc.2`

Verified with DSH `0.2.3-alpha.3` and Node.js `24.22.3+` in the 24.x line or `26.3.0+` in the 26.x line. This includes DSH's bundled Node.js `26.3.0`. Other DSH versions require compatibility verification first. New versions are distributed through npm; existing GitHub Releases retain their historical tarballs.

In the first day after a release, an install that uses the floating `latest` tag can fail with `ERR_PNPM_TARBALL_EXTRACT`: pnpm's release-age policy resolves such a tag to the oldest published version instead of the new one. Install the exact version above instead of retrying.

## Use

- Open **CoSpace** in the sidebar to create a document, read the text, and decide each pending suggestion.
- Use the composer's **+** menu to reference one or more CoSpace documents as `space:<docId>`.
- MCP results for a specific document include a DSH resource link (`dsh-resource://space/<id>`) that opens the document in the CoSpace sidebar.
- Select text in a document to leave a comment; **Ask the agent to handle comments** sends only the document reference and a short instruction.

## Development

Run `npm run dev:dsh` at the workspace root to watch and rebuild `dist/dsh-plugin`, including the shared Local Server runtime. Debug builds show a `-dev` suffix beside the version. Link the DSH development profile to that staged package, not the workspace root; reload the plugin in DSH when needed. A workspace-linked debug package and `npm run dev:local` use the same isolated `cospace-local-dev` data and daemon profile by default. Set `COSPACE_DEV_HOME` in both processes to share a custom debug profile. Installed DSH and Local Server packages continue to use the normal profile. See the [integration guide](https://github.com/hanfang5057-byte/co-space/blob/main/docs/04-dsh-integration.md) for the linking boundary.

## Data

Documents, suggestions, comments, and comment-handling results are stored by the shared Local Server daemon in `~/.cospace/webapp/review.sqlite` (or the directory selected by `COSPACE_WEB_HOME`). Before first use after upgrade, stop DSH and Local Server, then run `node scripts/migrate-data.mjs --from dsh --source <legacy-home>`; the default source is `$DSH_HOME/space`. The migration preserves the source and creates verified backups. If any IDs conflict, it rolls back without changing target rows; resolve the conflict before retrying. Agent-proposed edits do not change accepted content until the user accepts them. Comment text is not sent in the prompt; the agent reads it through the document tools after an explicit user action.

## Links

- [Source and documentation](https://github.com/hanfang5057-byte/co-space)
- [Plugin index](https://raw.githubusercontent.com/hanfang5057-byte/co-space/main/market/index.json)
- [Review model and limits](https://github.com/hanfang5057-byte/co-space/tree/main/docs)
- [Security policy](https://github.com/hanfang5057-byte/co-space/blob/main/SECURITY.md)
