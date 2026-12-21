# Chrome Web Store listing draft

Updated December 13, 2026 for the 0.1.6 release candidate. Confirm the data-use declarations and privacy statements against the Chrome Web Store Dashboard before submission.

## Basic details

- Product name: **CoSpace · AI 文档协作**
- English name: **CoSpace · AI Document Workspace**
- Short description: **在浏览器中整理文档并与 AI 助手协作；逐条查看修改建议，由你决定是否采纳。**
- Category: **Productivity**
- Language: **Chinese (Simplified)**
- Single purpose: **Review documents and decide which edits suggested by an AI assistant to keep.**
- Support URL: `https://github.com/hanfang5057-byte/co-space/issues`
- Privacy policy URL: `https://cospace.hakov.cn/privacy/browser-extension/`
- English privacy section: `https://cospace.hakov.cn/privacy/browser-extension/#privacy-en`
- Extension ID: `jockepmekohomfpoeckifgcmigffigak`

## Full description

CoSpace 是一款本地优先的 AI 文档协作工作台。你可以在浏览器中整理文档、添加评论，并通过本机 MCP Companion 将指定文档交给已配置的 AI 助手。助手提出的修改会作为建议显示；你逐条查看并决定是否采纳。

**主要功能**

- 在独立的浏览器工作台管理文档和文件夹。
- 为文档片段添加评论，并查看 AI 助手提出的修改建议。
- 逐条采纳或拒绝建议；AI 助手不会替你作决定。
- 在助手支持的侧栏或浏览器工作台中审阅同一份文档，两处的修改会同步。
- 在工作台中导出完整 JSON 备份，并恢复到空的 CoSpace 浏览器资料库。
- 通过 Chrome Native Messaging 连接用户安装的本机 MCP Companion。

文档、评论和修改建议保存在当前 Chrome 用户资料的 IndexedDB 中，与 CoSpace DSH 插件数据分开。扩展不会自动读取当前网页。连接 MCP Companion 后，你配置的 AI 助手可通过 MCP 工具访问你指定处理的 CoSpace 文档及评论。完整数据使用范围见隐私说明；同一份隐私说明也覆盖 Microsoft Edge Add-ons 版本与 CoSpace DSH 插件，Chrome 与 Edge 的资料库彼此独立。

**系统要求**

- Chrome 浏览器。
- AI 助手连接需要安装本机 MCP Companion；安装器提供一个单文件可执行程序，不需要 Node.js 或 npm。
- 本机连接器支持 macOS、Linux 和 Windows，并为已安装的 Chrome、Edge、Brave、Chromium 注册 Native Messaging Host。

重要资料请定期导出备份。备份 JSON 未加密，单个文件上限为 32 MB；卸载扩展或清除 Chrome 扩展数据可能删除本机资料。

### English (United States)

- Product name: **CoSpace · AI Document Workspace**
- Short description: **Work on documents with an AI assistant. Choose which suggested edits to keep.**

CoSpace is a local-first workspace for collaborating with an AI assistant on documents. Organize documents and folders in Chrome, add comments to specific passages, and connect the local MCP Companion to share selected documents with an assistant you configure. Suggested edits appear in the document for you to review. You decide which changes to keep.

**Features**

- Organize documents and folders in a dedicated browser workspace.
- Comment on specific passages and see related suggested edits.
- Keep or reject each suggestion yourself; the AI assistant never makes that decision for you.
- Review the same document in the browser workspace and in a compatible assistant sidebar. Edits stay in sync while both are open.
- Export a complete JSON backup and restore it to an empty CoSpace browser profile.
- Connect the separately installed MCP Companion through Chrome Native Messaging.

Documents, comments, and suggestions are stored in IndexedDB in your current Chrome profile, separately from CoSpace DSH data. The extension does not automatically read the active webpage. After you connect the MCP Companion, your configured AI assistant can use MCP tools to access the CoSpace documents and comments involved in its requested operations. See the privacy policy for details; the same notice covers the Microsoft Edge Add-ons build and the CoSpace DSH plugin, and Chrome and Edge keep separate profiles.

**Requirements and data notes**

- Chrome is required.
- Connecting an AI assistant requires the local MCP Companion; the installer downloads a single-file executable and needs no Node.js or npm.
- The local connector supports macOS, Linux and Windows, and registers the Native Messaging Host for every installed Chrome, Edge, Brave or Chromium.
- JSON backups are not encrypted and are limited to 32 MB per file. Uninstalling the extension or clearing Chrome extension data may remove local data; export important documents regularly.

## Permission justification

- `nativeMessaging`: Connects to the separately installed, user-local CoSpace MCP Companion so the AI assistant configured by the user can access selected CoSpace documents and comments. The extension does not declare broad host access or read the active webpage.
- `alarms`: Schedules local reconnection attempts so the browser and assistant can resume their connection after the browser goes idle or the connector restarts.
- `storage`: Keeps two small local status records so the popup and toolbar show the right connection state. `storage.local` holds one record — a timestamp plus the name of the assistant that last connected through the user's own local MCP Companion, written at most once a minute — so the popup can tell "configured but currently idle" apart from "never configured" after the user closes their assistant. `storage.session` holds one timestamp at most 30 seconds ahead while the Companion restarts to update itself, so the toolbar shows "reconnecting" rather than "disconnected" if the MV3 service worker is suspended in that window; it is erased when the browser closes. `storage.sync` is not used. Documents, comments and suggestions stay in IndexedDB, which needs no permission.

`storage` is new in 0.1.6: the published 0.1.5 requested only `nativeMessaging` and `alarms`. Both records serve features added in this release (assistant status in the popup, in-place connector self-update), so the justification must not describe `storage` as document storage — review checks the claim against the code, and the documents are in IndexedDB.

Dashboard justification for `storage` (plain text, paste as one block; the field limit is 1,000 characters and this is 934):

> Only two small status records are stored; documents and comments live in IndexedDB, which needs no permission.
>
> chrome.storage.local keeps one record: a timestamp and the name of the assistant that last connected through the user's own local MCP Companion, written at most once a minute. The popup uses it to tell "configured, now idle" from "never configured": a closed or remote assistant cannot be detected, so the full setup guide would otherwise reappear every time the user closes their assistant.
>
> chrome.storage.session keeps one timestamp at most 30 seconds ahead while the Companion restarts to update itself. The MV3 service worker can be suspended in that window; without it the toolbar would show "disconnected" instead of "reconnecting". It is erased when the browser closes.
>
> storage.sync is unused, so nothing is uploaded to Google or any server. The extension has no host permissions and never reads the active page.

## Store assets to capture from a real Chrome build

- Upload the 128 px icon from `apps/browser-extension/icons/icon128.png`.
- The 1280×800 review screenshots for this release are `artifacts/chrome-web-store/cospace-0.1.6-review-zh.png` and `cospace-0.1.6-review-en.png`, captured from the unpacked extension in Chromium with sample content, three pending suggestions, and one user comment.
- Capture a second screenshot of the workbench data-backup dialog. Capture bridge status in the popup screenshot. Use synthetic content only; do not use DSH or desktop screenshots.
- Confirm screenshots meet the current Dashboard dimensions and contain no real user data.

## Data-use declaration checklist

- Disclose that document text, comments, suggestions, review decisions and the last assistant session are handled locally. CoSpace does not upload this data to its servers. When a user asks a connected assistant to work on a document, that assistant and its provider may process the content under their own privacy terms.
- Confirm the `storage` justification still matches the code before each submission: `storage.local` holds the `cospace.lastSession` record and `storage.session` the update reconnect timestamp, `storage.sync` is unused, and no document or page content enters `chrome.storage`.
- The candidate preparation workflow requires the Rust Companion and extension end-to-end check in Chrome for Testing, then verifies the store ZIP before storing the release candidate.
- Confirm the public privacy notice URL (https://cospace.hakov.cn/privacy/browser-extension/) loads after the site deployment.
- Review the final listing, data-use declarations, icon, screenshots, support route, and availability region before submission.

## Version history

| Version | Date | Changes | Status |
| --- | --- | --- | --- |
| 0.1.6 | 2026-12-13 | Live review in a compatible assistant sidebar, synchronized workbench edits, and clearer connection status; adds the `storage` permission for local connection status. | Draft |

Chrome Web Store submission is manual: download `cospace-browser-extension-v<version>.zip` from the public GitHub Release and upload it in the Chrome Web Store Developer Dashboard. Confirm the current item status and highest uploaded version before submitting.
