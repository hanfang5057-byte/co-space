# Chrome Web Store listing draft

Keep this copy aligned with the shipped build. Confirm the data-use declarations and privacy statements against the Chrome Web Store Dashboard before submission.

## Basic details

- Product name: **CoSpace Review**
- Short description: **在浏览器本地管理文档与评论，让 Agent 提交修改建议，由你逐条审阅并决定是否接受。**
- Category: **Productivity**
- Language: **Chinese (Simplified)**
- Support URL: `https://github.com/hanfang5057-byte/co-space/issues`
- Privacy policy URL: `https://hanfang5057-byte.github.io/co-space/privacy/browser-extension/`
- Extension ID: fill from the Chrome Web Store listing after it is created.

## Full description

CoSpace Review 是一个本地优先的文档审阅工作台。你可以在浏览器中整理文档、添加评论，并通过本机 MCP Companion 将指定文档交给已配置的 Agent。Agent 提交的修改会作为建议显示；你逐条审阅并决定是否接受。

**主要功能**

- 在独立的浏览器工作台管理文档和文件夹。
- 为文档片段添加评论，并查看关联的修改建议。
- 逐条接受或拒绝建议；Agent 不会替你作出审阅决定。
- 在工作台中导出完整 JSON 备份，并恢复到空的 CoSpace 浏览器资料库。
- 通过 Chrome Native Messaging 连接用户安装的本机 MCP Companion。

审阅资料保存在当前 Chrome 用户资料的 IndexedDB 中，与 CoSpace DSH 插件数据分开。扩展不会自动读取当前网页。连接 MCP Companion 后，用户配置的 Agent 可通过 MCP 工具访问其请求处理的 CoSpace 文档及评论。完整数据使用范围见隐私说明。

**系统要求**

- Chrome 浏览器。
- Agent 桥接需要 Node.js 22.22.2 或更新版本，以及本机 MCP Companion。
- Native Messaging Host 安装程序目前支持 Linux 和 macOS。其他浏览器和 Windows 桥接暂未提供。

重要资料请定期导出备份。备份 JSON 未加密，单个文件上限为 32 MB；卸载扩展或清除 Chrome 扩展数据可能删除本机资料。

## Permission justification

- `nativeMessaging`: Connects to the separately installed, user-local CoSpace MCP Companion so a user-configured Agent can access CoSpace review data. The extension does not declare broad host access or read the active webpage.

## Store assets to capture from a real Chrome build

- Upload the 128 px icon from `apps/browser-extension/icons/icon128.png`.
- Capture a screenshot of the actual extension review page in Chrome, showing a sample document and pending suggestions.
- Capture a second screenshot of the workbench data-backup dialog. Capture bridge status in the popup screenshot. Use synthetic content only; do not use DSH or desktop screenshots.
- Confirm screenshots meet the current Dashboard dimensions and contain no real user data.

## Data-use declaration checklist

- Declare document/comment content and user activity only as required by the Dashboard questionnaire; explain local storage and user-initiated MCP transfer.
- Confirm the public privacy notice URL loads after the Pages deployment.
- Review the final listing, data-use declarations, icon, screenshots, support route, and availability region before submission.
