# 09 · Host, kernel, and storage boundaries

本文描述当前 JavaScript 架构：DSH 插件和浏览器扩展是两个独立入口，共享审阅 UI 与纯业务内核。Node Local Server 已从当前 workspace 移除；其历史文档仅作存档，不是构建、运行或发布说明。

## 内核边界

`packages/review-core/` 是无端、无存储实现概念的业务内核。它负责审阅规则、建议状态迁移、冲突与重基、评论锚点、文档树不变量、协作指令验证和用例决策。它不得依赖 DSH、浏览器、UI、HTTP、MCP、Node、SQLite 或 IndexedDB。内核通过注入的存储端口读写持久状态；不能按后端类型分支。

SQLite 和 IndexedDB 是独立存储适配器，只负责各自 schema、事务、ID 映射及持久化。两者实现同一内核存储端口，并运行同一套存储契约测试。宿主适配器负责认证、传输格式、宿主生命周期和响应呈现，不复制业务判断。

共享页面只依赖 `packages/adapter-contract/src/review-api.js` 定义的 `ReviewApi`：版本化请求方法清单和结构化变更事件。宿主提供 `reviewApi.request()` 与可选的 `reviewApi.subscribeChanges()`，负责把请求送入内核并把宿主事件转换为契约事件；共享 UI 的刷新控制器只消费该接口，不识别 DSH HTTP/SSE 或浏览器扩展消息。内核和页面彼此不导入、不直接持有对方运行时对象。

## 当前结构

```mermaid
flowchart LR
  DSH[DSH 宿主进程] --> DSHADAPTER[DSH 插件]
  DSHADAPTER --> MCP[内嵌 MCP handler]
  DSHADAPTER --> HTTP[宿主认证 HTTP/SSE]
  DSHADAPTER --> SQLITE[SQLite 存储适配器]
  BROWSER[浏览器扩展] --> BG[扩展 service worker]
  BG --> BRIDGE[浏览器存储桥接]
  BRIDGE --> IDB[IndexedDB 存储适配器]
  DSHADAPTER --> KERNEL[review-core]
  BG --> KERNEL
  SQLITE --> KERNEL
  IDB --> KERNEL
  DSHADAPTER --> UI[共享 review-ui]
  BG --> UI
```

DSH 的 MCP 工具、webServer 路由、SQLite profile 和 SSE 由同一个插件进程组合，不再调用 Local Server 或启动 daemon 子进程。DSH 路由必须使用 `ctx.webServer.register` 的 `auth: 'required'`，并把已准入 peer 传给 host identity lookup。profile 懒打开，单写者锁覆盖插件生命周期。

当前内核规则与 use case 集中在 `review-core`；SQLite 与 IndexedDB 使用同一 storage port 和共享契约测试。`npm run check:kernel` 运行不依赖宿主和数据库的内核规则测试。`npm run check` 另运行跨适配器与产品入口的集成测试。

## 职责

| 模块 | 职责 |
| --- | --- |
| `packages/review-core/` | 宿主和存储实现无关的业务规则与用例 |
| `packages/storage-sqlite/` | SQLite schema、迁移、事务、映射、持久化 |
| `packages/storage-indexeddb/` | IndexedDB schema、事务、映射、持久化 |
| `packages/profile/` | DSH 数据 profile 解析与单写者生命周期锁 |
| `adapters/dsh/` | DSH MCP、认证路由、宿主身份、生命周期、打包 |
| `apps/browser-extension/` | 浏览器 API、bridge、service worker 与扩展打包 |
| `packages/transport-http/`, `packages/transport-mcp/` | 协议 schema 和无业务决策的传输映射 |
| `packages/host-api/`, `packages/adapter-contract/` | 宿主能力边界和中立契约 |
| `packages/review-ui/` | 共享审阅 UI 和呈现状态 |

## 数据与诊断

DSH 和浏览器扩展拥有相互独立的数据 profile。保留事务持久化、冲突检测、用户主动接受建议、文档变更通知；评论只能在用户明确操作后发送。遗留数据发现、备份、校验、冲突检测和导入只允许由专用迁移脚本执行，禁止覆盖或删除源数据。

旧规范化 SQLite profile 首次接入新内核状态时，必须先停止 DSH，再用 `npm run migrate:review-kernel-state -- --home <absolute-profile-path>` 执行显式迁移；脚本建立并校验备份，保留旧表和来源文件，重复执行安全。不要让普通插件启动隐式转换数据。

诊断遵循 [统一诊断与日志方案](29-unified-diagnostics-logging-plan.md)：使用稳定错误码和 `faultDomain` 区分 core、edge、external、unknown；不得输出正文、提示、凭据、本地路径或原始异常。DSH 使用宿主 logger；浏览器诊断默认留在有界内存缓冲，只有用户显式导出时才输出重新校验的结构化事件。

`dist/` 是生成产物，不得手工编辑。历史 Local Server、Desktop 和 Rust 文档不能作为当前实现或发布状态的依据。保留已发布包及用户数据；不声称未实际验证的平台兼容性。
