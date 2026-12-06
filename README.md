# 智联文档空间（CoSpace）

让 Agent 帮你起草和修改文档，同时由你决定哪些修改真正生效。

[English](README.en.md) | 中文

CoSpace 面向 Agent 与个人文档协作。Agent 可以读取你指定的文档、创建新文档，或对已有内容提出带版本和位置的修改建议。已有文档只有在用户接受建议后才会改变；冲突修改会被拒绝，避免覆盖彼此的工作。

[![CoSpace 文档审阅](assets/preview.png)](assets/preview.png)

*在本地审阅 Agent 的修改建议。*

## 开始使用

CoSpace 提供两个产品入口，当前可用状态和安装方式见[官网](https://hanfang5057-byte.github.io/co-space/)：

| 入口 | 适用场景 | 安装与状态 |
| --- | --- | --- |
| DSH 插件 | 在 DSH 对话中引用文档并审阅建议 | DSH 宿主内运行 MCP 工具、认证 HTTP/SSE 和 SQLite profile；目标宿主 DSH `0.2.3-alpha.4`（`0.3.0-rc.1` 起支持，稳定版 `0.2.5` 仅支持 `0.2.3-alpha.3`）。稳定版安装：`dsh plugin add dsh-plugin-space@0.2.5`；RC 版本为 `0.3.0-rc.1`（npm `rc` 标签）。 |
| 浏览器扩展 | 在浏览器中本地管理文档和审阅建议 | 使用扩展自身的 IndexedDB profile，与 DSH 数据相互独立。 |

如需从插件市场发现 DSH 插件，可将[市场索引](https://raw.githubusercontent.com/hanfang5057-byte/co-space/main/market/index.json)添加到 DSH 的 Custom plugin indexes。

在 DSH 中，同一套审阅是这样：

[![在 DeepSeek Harness 中打开 CoSpace：左侧对话提出修改建议，右侧正文用红绿高亮标出增删改，可逐条接受或拒绝。](assets/preview.png)](assets/preview.png)

## 工作方式

CoSpace 将文档保存为 Markdown。Agent 对已有文档提交有版本约束的文本替换建议；你可以逐条接受或拒绝。新文档可以由用户创建空白文档，也可以由 Agent 创建并提供初始正文。评论属于用户上下文，只有在用户明确触发处理后才交给 Agent。

DSH 文档和审阅记录保存在本机 SQLite；浏览器扩展数据保存在独立 IndexedDB profile。历史数据导入只能通过专用迁移脚本执行，脚本会保留源数据并校验目标。

## 架构

DSH 插件与浏览器扩展共享纯业务内核及审阅 UI。DSH 的 MCP、认证 HTTP/SSE 和 SQLite profile 在同一插件进程中组合；浏览器扩展通过自己的浏览器存储适配器独立运行。

详细边界和审阅语义见[系统架构](docs/09-host-adapters-architecture.md)、[DSH 进程内架构](docs/32-dsh-plugin-in-process-architecture.md)和[审阅内核说明](docs/07-review-core.md)。

## 本地开发

开发需要 Node.js 22.22.2 或更高版本；目标系统必须能运行所选 Node.js 构建。

```sh
npm install
npm run test:fast
npm run check
npm run build:dsh
npm run dev:dsh    # 监听并重建 DSH 插件
npm run build:browser-extension
npm run dev:browser-extension
```

`test:fast` 适合日常开发；`check` 运行完整测试和数据迁移测试。

DSH 调试需要将 DSH profile 链接到 `dist/dsh-plugin`；具体见 [DSH 接入说明](docs/04-dsh-integration.md)。浏览器扩展开发命令见 [扩展说明](apps/browser-extension/README.md)。

更多构建和发布命令见[统一发布流程](docs/16-release-process.md)。发布包和安装器应从各自的暂存目录构建、验证；根目录 workspace 是私有的，不可直接发布。

## 项目文档

- [DSH 插件说明](adapters/dsh/README.md)
- [浏览器扩展说明](apps/browser-extension/README.md)
- [产品计划](PLAN.md)
- [许可证](LICENSE)：MIT
