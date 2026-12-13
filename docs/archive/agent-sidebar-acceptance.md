# Agent 侧边栏本机审阅验收记录

> **历史归档。** 归档于 2026-12-13。记录当初的验收计划与宿主限制；现行行为见
> [Rust Companion 的 Review links 说明](../../apps/cospace-companion/README.md#review-links)，
> 自动覆盖见 [`scripts/e2e-companion.mts`](../../scripts/e2e-companion.mts)。

## 验收计划

- 在 Linux Chromium 中，用不同回环源的 iframe 模拟只会打开 URL 的 Agent 侧边栏。验证直接打开编辑器、编辑和评论同步、接受及拒绝建议、刷新后继续操作。
- 验证近期文档打开扩展审阅页。侧边栏与扩展审阅页交替编辑时，两端均自动刷新，包括扩展审阅页位于后台的情况。验证链接也可在普通浏览器标签页打开并导出 Markdown 和 Word，外源网页直接发起的写请求被拒绝。
- 验证 MCP 工具目录保持一致，关浏览器后 HTTP 端口关闭，重启后可取得当前链接。

## 当前测试覆盖

- `scripts/e2e-companion.mts` 在临时 HOME 和浏览器 profile 中加载扩展、注册 Native Messaging Host，并覆盖：
  - 通过 MCP 创建、读取文档并取得 `reviewUrl`；
  - 独立标签页渲染共享审阅页；
  - 扩展弹窗的近期文档打开扩展审阅页；
  - 不同回环源 iframe 中的 URL-only 侧边栏加载完整编辑器；
  - Host 重启前后的离线与重连路径。
- Rust Companion 的 `tests/host_bridge.rs`、`tests/contract.rs` 覆盖 Host 握手、MCP 中转、技能资源与错误信封。
- 扩展构建与打包由 `npm run build:browser-extension` 和发布工作流验证。

## 宿主限制

Agent 宿主需要允许侧边栏加载回环地址并执行页面脚本。具体 Agent 产品的嵌入行为仍按宿主单独验证，仓库测试不能替代该宿主内的实机确认。
