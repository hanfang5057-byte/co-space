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
| DSH 插件 | 在 DSH 对话中引用文档并审阅建议 | npm 包 `dsh-plugin-space`；目标宿主为 DSH `0.2.3-alpha.3`；Node 核心恢复版尚待真实宿主验收。 |
| Local Server | 为支持 stdio MCP 的 Agent 提供浏览器审阅工作台 | 稳定版已在 npm 发布（`agent-co-space`）。WorkBuddy 安装：`npx -y --prefer-online agent-co-space@latest install --agent workbuddy`（可让 WorkBuddy 执行）。[安装指南](apps/local-server/README.md) |

如需从插件市场发现 DSH 插件，可将[市场索引](https://raw.githubusercontent.com/hanfang5057-byte/co-space/main/market/index.json)添加到 DSH 的 Custom plugin indexes。

在 DSH 中，同一套审阅是这样：

[![在 DeepSeek Harness 中打开 CoSpace：左侧对话提出修改建议，右侧正文用红绿高亮标出增删改，可逐条接受或拒绝。](assets/preview.png)](assets/preview.png)

## 工作方式

CoSpace 将文档保存为 Markdown。Agent 对已有文档提交有版本约束的文本替换建议；你可以逐条接受或拒绝。新文档可以由用户创建空白文档，也可以由 Agent 创建并提供初始正文。评论属于用户上下文，只有在用户明确触发处理后才交给 Agent。

文档和审阅记录保存在本机 SQLite。0.2.5 稳定版的 DSH 与 Local Server 使用独立数据目录；0.2.6 预览版默认共享 `~/.cospace/webapp`，由 Local Server daemon 统一管理。旧 DSH 数据需要先备份并运行[专用迁移脚本](apps/local-server/README.md)。MCP 工具针对指定文档操作，不提供文档枚举。

## 架构

0.2.6 预览版的 DSH 插件和 Local Server 使用同一套 Node.js 审阅核心与共享 daemon；DSH 通过经过认证的本地接口连接 daemon，不直接访问共享数据库。

详细边界、新增入口流程和审阅语义见[Node Local Server 恢复说明](docs/26-node-local-server-restoration.md)和[审阅内核说明](docs/07-review-core.md)。

## 本地开发

开发需要 Node.js 22.22.2 或更高版本；目标系统必须能运行所选 Node.js 构建。

```sh
npm install
npm run test:fast
npm run check
npm run build:dsh
npm run dev:dsh    # 监听并重建 DSH 插件
npm run dev:local  # 启动并监听 Local Server
```

`test:fast` 适合日常开发；`check` 运行完整测试，包括本地服务和数据迁移测试。

Local Server 使用独立的临时调试数据目录；MCP 接入和自定义目录见 [Local Server 说明](apps/local-server/README.md)。DSH 调试需要将 DSH profile 链接到 `dist/dsh-plugin`；具体见 [DSH 接入说明](docs/04-dsh-integration.md)。

更多构建和发布命令见[统一发布流程](docs/16-release-process.md)。发布包和安装器应从各自的暂存目录构建、验证；根目录 workspace 是私有的，不可直接发布。

## 项目文档

- [DSH 插件说明](adapters/dsh/README.md)
- [Local Server 说明](apps/local-server/README.md)
- [产品计划](PLAN.md)
- [许可证](LICENSE)：MIT
