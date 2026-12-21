# CoSpace

让 AI 助手帮你起草和修改文档，由你逐条决定是否采纳。

[English](README.en.md) | 中文

CoSpace 是一款 AI 文档协作工具。你可以让 AI 助手读取指定文档、创建新文档，或对已有内容提出带版本和位置的修改建议。已有文档只有在你采纳建议后才会改变；冲突修改会被拒绝，避免覆盖已有内容。

[![CoSpace 浏览器工作台：AI 建议逐条标出，右侧卡片可直接采纳或拒绝](assets/extension-workbench-zh.png)](assets/extension-workbench-zh.png)

_在浏览器工作台里查看 AI 助手提出的修改建议，并逐条决定是否采纳。_

## 开始使用

CoSpace 提供两个产品入口，当前可用状态和安装方式见[官网](https://cospace.hakov.cn/)（[English](https://cospace.hakov.cn/en/)）：

| 入口       | 适用场景                                                        | 安装与状态                                                                                                                                                                                                                                              |
| ---------- | --------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| DSH 插件   | 在 DSH 对话中引用文档，让 AI 助手提出修改建议，由你决定是否采纳 | DSH 宿主内运行 MCP 工具、认证 HTTP/SSE 和 SQLite profile；支持 DSH `0.2.3-alpha.2` 及以上（`0.2.3-alpha.2`–`0.3.0-rc.1` 已实测，后续版本同样加载）。安装当前已发布稳定版：`dsh plugin add dsh-plugin-space@<version>`（将 `<version>` 替换为[官网](https://cospace.hakov.cn/)或 npm 显示的版本；旧稳定版 `0.2.5` 仅支持 `0.2.3-alpha.3`）。 |
| 浏览器扩展 | 在浏览器中本地管理文档和建议，由你逐条决定是否采纳              | 使用扩展自身的 IndexedDB profile，与 DSH 数据相互独立。首次使用：在扩展弹窗复制配置说明，交给 AI 助手安装本机连接器（单文件，不需要 Node.js）。                                                                                                         |

从 0.3.x 之前的插件版本升级：0.3.x 宿主会拒绝 `engines.dsh` 不接受自身版本的插件，而 profile 里固定为 `^0.1.9` 的声明不会解析到 0.3.x。可以确认的症状是启动输出出现 `dsh: skipping profile bundle "dsh-plugin-space": …`，CoSpace 面板缺失或空白。此时在该 profile 里重新安装当前稳定版：`dsh plugin --profile <profile> add dsh-plugin-space@<version>`（将 `<version>` 替换为已发布版本）。

想在插件市场里发现它，推荐添加 [dsh.so](https://www.dsh.so/) 的索引（`https://cdn.dsh.so/market/index.json`，覆盖面广、带安装验证）。本项目另外维护一份[自己的市场索引](https://cospace.hakov.cn/market/index.json)，随发布即时更新，需要最新版本与元数据时一并添加即可；两者可以同时存在，搜索结果会合并去重。

在 DSH 中，同一套审阅是这样：

[![在 DeepSeek Harness 中打开 CoSpace：左侧对话提出修改建议，右侧正文用红绿高亮标出增删改，由用户逐条决定是否采纳。](assets/preview.png)](assets/preview.png)

## 工作方式

CoSpace 将文档保存为 Markdown。AI 助手对已有文档提交有版本约束的文本替换建议；你可以逐条采纳或拒绝。新文档可以由你创建空白文档，也可以让 AI 助手创建并撰写初稿。评论属于你的上下文，只有在你明确发起处理后才会交给 AI 助手。

DSH 文档和审阅记录保存在本机 SQLite；浏览器扩展数据保存在独立 IndexedDB profile。历史数据导入只能通过专用迁移脚本执行，脚本会保留源数据并校验目标。

## 架构

DSH 插件与浏览器扩展共享纯业务内核及审阅 UI。DSH 的 MCP、认证 HTTP/SSE 和 SQLite profile 在同一插件进程中组合；浏览器扩展通过自己的浏览器存储适配器独立运行。

架构边界以 [`AGENTS.md`](AGENTS.md) 和各 workspace 包的 TypeScript 导出为准；DSH 适配器、共享内核、存储和传输分别位于 `adapters/dsh/` 与 `packages/`。

## 本地开发

开发需要 Node.js 22.22.2 或更高版本；目标系统必须能运行所选 Node.js 构建。

```sh
npm install
npm run check
npm run build:dsh
npm run dev:dsh    # 监听并重建 DSH 插件
npm run build:browser-extension
npm run dev:browser-extension
```

浏览器本机连接器用 Rust 编写，需要 Rust 1.85 或更高版本：

```sh
npm run build:companion
npm run test:companion
```

`npm run check` 运行类型检查、lint、格式检查及完整测试。

`npm run dev:dsh` 会检查 DSH profile 是否加载 `adapters/dsh/dist`：`--profile <name>` 指定 profile，缺失时用 `--install` 安装。浏览器扩展开发命令见 [扩展说明](apps/browser-extension/README.md)。

发布包和安装器应从各自的暂存目录构建、验证；根目录 workspace 是私有的，不可直接发布。可执行发布检查由 npm scripts 和 GitHub Actions 工作流维护。

## 项目文档

- [DSH 插件说明](adapters/dsh/README.md)
- [浏览器扩展说明](apps/browser-extension/README.md)
- [本机连接器（Rust Companion）](apps/cospace-companion/README.md)
- [变更记录](CHANGELOG.md)
- [许可证](LICENSE)：MIT
