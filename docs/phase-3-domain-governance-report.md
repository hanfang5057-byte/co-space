# Phase 3：领域模型与共享数据校验治理报告

基线：`main` 的 Phase 2 验收提交 `779fbd1`（其前为 Phase 1 的 `098e0d3`）

分支：`feat/phase-3-domain-model-governance`

范围：Review Kernel 领域模型与解码、Storage Contract、SQLite/IndexedDB 边界、历史兼容、共享契约与防退化测试。未启动 Phase 4/5，未修改公共 Review API/MCP 请求响应 Schema、Rust Companion 或数据库技术选型。

## 1. 整改前核实的实际问题

| 基线位置                                                            | 核实到的问题                                                                                                                                                                                                                                                                                        |
| ------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `packages/review-core/src/model.ts:40-75`                           | `CommentSendState` 的七个字段全为可选；`ReviewComment` 同时允许 `body`/`text`、`anchor` 与 `from`/`to`/`docVersion`、camelCase 与 snake_case 上下文、顶层 `suggestionIds` 与 `processing.suggestionIds`、`requestId` 与 `send.operationId`。类型允许只凭 `{ status: 'sending' }` 表达进行中的发送。 |
| `packages/review-core/src/comments.ts:51-68,257-270,366-411`        | `createComment` 同时写入 `body` 和 `text`；链接建议时同时写两处 `suggestionIds` 与派生的 `processing.suggestions`；发送时同时写 `requestId` 和 `send.operationId`；读路径用 `                                                                                                                       |     | ` 在别名之间兜底。 |
| `packages/review-core/src/documents.ts:75-96`                       | 展示投影用 `comment.body                                                                                                                                                                                                                                                                            |     | comment.text       |     | ''`、`processing.suggestionIds |     | comment.suggestionIds` 等优先级猜测历史字段；派生展示状态与领域状态混在一起。 |
| `packages/storage-sqlite/src/kernel-records.ts:11-45`               | SQLite 只校验 comment 的 `id`/`status`，不校验 `docId`、`quote`、`body`、`anchor`、上下文、`suggestionIds` 或嵌套状态。                                                                                                                                                                             |
| `packages/storage-indexeddb/records.ts:22-46,55-107`                | IndexedDB 自建 `isComment`/`isSuggestion` 类型守卫：只检查部分可选字段，不校验嵌套 anchor、关系或状态组合；存储的原始嵌套值被直接作为 `ReviewDocument` 返回。                                                                                                                                       |
| `packages/storage-indexeddb/index.ts:118-124,105-113`               | `listDocuments` 过滤掉无法解析的行，`readDocument` 将损坏行与不存在都返回 `null`；SQLite 同一场景抛 `UNSUPPORTED_SCHEMA`，两个适配器语义不一致，且可能静默遗漏用户数据。                                                                                                                            |
| `packages/storage-sqlite/src/kernel-migration.ts:313-394`           | 历史转换产生 `resolved`/`stale`/`editable` 等派生字段，以及重复的 `requestId`、顶层 suggestion IDs 和 `processing.suggestions`；没有经过统一的领域校验。                                                                                                                                            |
| `packages/review-ui/src/use-document-session.ts:10`（及相邻消费方） | UI 直接以 Review Kernel 领域类型描述 Review API 返回值。API DTO 与内核领域模型边界在类型层被混用。                                                                                                                                                                                                  |

这些是基线源码中的可复现事实，不是对历史问题的假设。

## 2. 领域模型对照

| 业务事实                             | 整改前                                                                | 整改后（Review Kernel 唯一内部表示）                                |
| ------------------------------------ | --------------------------------------------------------------------- | ------------------------------------------------------------------- |
| 评论正文                             | `body?` + `text?`                                                     | `ReviewComment.body: string`                                        |
| 评论选区                             | `anchor?` + `from?`/`to?`/`docVersion?`                               | `ReviewComment.anchor: CommentAnchor`（`from`、`to`、`version`）    |
| 选区上下文                           | `contextBefore?`/`contextAfter?` + `context_before?`/`context_after?` | `contextBefore: string`、`contextAfter: string`                     |
| 评论与建议关联                       | 顶层 `suggestionIds?` + `processing.suggestionIds?`                   | `processing.suggestionIds`（`processed` 至少一项）                  |
| 发送操作标识                         | `requestId?` + `send.operationId?`                                    | `send.operationId`                                                  |
| 派生的建议状态列表                   | `processing.suggestions?` 持久化                                      | 不持久化；展示时由 `document.suggestions` 计算                      |
| 派生的 `stale`/`resolved`/`editable` | 持久化的派生字段                                                      | 不持久化；由权威内容计算                                            |
| 发送状态                             | 全可选对象                                                            | 以 `status` 判别的联合：`sending`/`sent`/`failed`/`unknown`         |
| 处理状态                             | 内联可选对象                                                          | 以 `status` 判别的联合：`pending`/`processed`/`needs_clarification` |
| 文档、建议、树节点                   | 适配器各自做部分类型守卫                                              | 同一共享 decoder 校验并归一化                                       |

`Suggestion` 的非状态展示元数据（如 `before`/`after`/`author`/`explanation`）仍允许缺省；解码时按真实生产者语义处理，不为不存在的状态臆造字段。`ReviewComment` 的 `docId`、`quote`、`anchor`、`context`、`processing` 和 `createdAt` 均已成为必填规范字段。

## 3. 被消除的重复字段及语义

- **`body` / `text`**：同一个用户评论文本。领域只保留 `body`；API/展示投影仍输出兼容的 `text`。
- **`anchor` / `from` + `to` + `docVersion`**：同一个评论选区。领域只保留 `CommentAnchor`；旧字段只作为解码输入。
- **camelCase / snake_case 上下文**：同一个选区上下文。领域只保留 `contextBefore` / `contextAfter`。
- **顶层 `suggestionIds` / `processing.suggestionIds`**：同一个评论-建议关联。领域只保留 `processing.suggestionIds`。
- **`requestId` / `send.operationId`**：同一个发送操作身份。领域只保留 `send.operationId`；旧数据无 send 记录时归一为显式 `unknown` 恢复状态，而不是重新变成可发送。
- **`processing.suggestions`**：建议状态的陈旧快照，由 `document.suggestions` 派生；展示时计算，不再写入领域持久记录。
- **`resolved` / `stale` / `editable`**：纯派生的展示状态，展示时根据文档内容与规则计算。
- **IndexedDB 顶层 `body`**：仅是文档存储容器列名。它保留在适配器格式转换中（`records.ts`），转换后与 SQLite 一样进入 `decodeReviewDocument`。

**没有合并的“重复”**：`CommentSendSummary` 也保存 `quote`/`body`/`anchor`/`stale`，但它是发送请求的不可变快照，用于重放时保证发送内容不随文档后续编辑漂移，语义上不同于评论当前位置。

## 4. 保留的独立状态维度及约束

三个维度各有所有者，不能压成一个枚举：

| 维度                            | 所有者           | 语义                                                                                              |
| ------------------------------- | ---------------- | ------------------------------------------------------------------------------------------------- |
| `ReviewComment.status`          | 评论生命周期汇总 | 用户可见的审阅阶段（pending → sending/sent/failed/unknown → processed）；兼容既有 API/UI 消费。   |
| `CommentSendState.status`       | 一次消息投递操作 | `sending`/`sent`/`failed`/`unknown`；拥有 operationId、sessionId、commentIds 与发送快照。         |
| `CommentProcessingState.status` | Agent 处理结果   | `pending`/`processed`/`needs_clarification`；拥有 suggestionIds、reason、operationId、updatedAt。 |

共享 decoder 校验的组合包括：

- `sending`/`sent`/`failed` 必须带当前 session；只有 `unknown` 允许 session 缺失；任何发送状态都必须有 operationId。
- 发送中的评论必须带 `sending` 的 send；`sent` 评论可以升级为 `processed`，此时 send 仍为 `sent`；processed 评论必须有非空 processing suggestions。
- `processed` 评论的 processing 必须为 `processed`；`needs_clarification` 只允许出现在 pending 评论（历史真实组合）。
- 同一 operationId 的多个评论必须拥有完全一致的发送状态与选择集合。
- processing 的 suggestionIds 必须存在且唯一；send 的 commentIds 必须对应当前文档内评论，并有等长、同集合的发送快照。

这些约束由类型（判别联合）与共享 decoder（关系不变量）共同表达；本轮没有重写 Phase 4 的状态机或 UI Session Controller，现有发送/恢复函数仍是状态转换入口。

## 5. 权威所有权

- **Review Kernel**：拥有 `ReviewDocument`、`ReviewComment`、`Suggestion`、`CommentAnchor`、`CommentSendState`、`CommentProcessingState`、`ReviewTreeNode` 及业务不变量；拥有唯一 `decodeReviewDocument` 解码链。
- **Review API Contract**：继续拥有公共请求/响应/事件 Schema；新增导出 `ReviewComment`、`ReviewSuggestion` 别名以明确它是 DTO 类型，公共协议字段未更改。UI 消费该 DTO。
- **MCP Service Port**：接口未改动。
- **Storage Contract v5**：声明所有持久化领域数据必须经共享 decoder，损坏行读取必须报 `UNSUPPORTED_SCHEMA`，不再从列表静默消失。
- **SQLite / IndexedDB Adapter**：只负责存储容器与事务。IDB 把 `body` 映射为 `content`；SQLite 解析 JSON 包装后调用同一个 decoder。领域状态/字段规则不再在适配器中维护。
- **Host API**：只在展示/投影层生成历史兼容字段（`text`、`requestId`、顶层 `suggestionIds`、`processing.suggestions`）。

## 6. 历史兼容与迁移方案

未修改 SQLite 物理表、`review_kernel_layout` 或 IndexedDB 数据库版本，因此不需要强行升级数据库：

1. 历史数据在读取时由单一 `domain-decoder` 兼容解析。
2. 缺失 `docId` 只有在与所属文档匹配时才补全；存在但不同则拒绝。
3. 缺失 `revision` 使用 `version`；缺失 `version` 时可从历史 `revision` 回填。version 与 revision 同时存在时保持各自独立语义。
4. 上下文 aliases 只有一致时才接受；两套字段冲突时让整个解码失败，不采用 `a || b`、不按顺序覆盖。
5. 旧顶层 `suggestionIds` 与嵌套值相同时接受，不同则失败。
6. 只有 `requestId` 没有 send 记录的历史评论转成 `unknown` 发送状态；保留操作身份，不静默重新发送。
7. SQLite 的旧表迁移（`kernel-migration.ts`）最终也把对象交给同一个 decoder；解码错误映射为 `DATA_MIGRATION_INVALID`，原表与已验证备份不动。
8. 下一次成功写入时持久化规范形状；重复解码/写入幂等。
9. 无法解码的行不会被读取列表跳过，也不会被当作不存在；备份仍逐字保留这些行，现有“备份后显式清理不可读记录”的恢复通道保留。

**回退限制**：新写入的规范数据保留 `body`、`anchor`、`send.operationId`、`processing.suggestionIds` 等旧读者能读取的字段，降级后普通审阅仍可打开；但旧版本 `finishCommentSend` 依赖 `requestId`，若回退时存在新建的进行中发送，旧版本无法识别该操作的完成/恢复。回退前应停止并处理进行中的发送，或升级回 Phase 3。该限制来自消除 `requestId` 重复事实，已在方案中显式保留为兼容边界。

## 7. 共享校验与契约测试

- `packages/review-core/test/domain-decoder.test.ts`：合法解析、字段类型/枚举/缺失、嵌套数组/对象、历史别名归一化、冲突字段拒绝、幂等性、内容无损、三类状态组合、requestId 恢复、tree node 判别联合。
- `test/domain-storage-contract.test.ts`（每个用例在 SQLite 与 IndexedDB 上运行）：同一业务操作序列产生一致的规范状态与 API 投影；同一历史行归一化一致；相同非法数据在两个适配器都以 `UNSUPPORTED_SCHEMA` 拒绝（docId、text/body 冲突、嵌套 anchor、suggestionIds 类型、缺失 session）；写入后重新打开；存储包装层冲突与异常传播。
- `test/domain-storage-browser.test.ts`：真实 Chromium IndexedDB 上两个连接并发写同一 revision，只有一个成功、另一个 `VERSION_CONFLICT`；失败的事务回滚内容、版本、revision；重新打开后数据一致。
- 既有 `test/review-storage-contract.test.ts` 及 `storage` 模块继续覆盖：创建/读取、持久化前后等价、操作幂等、删除回滚、版本冲突、树 revision、写入原子性等公共存储语义；`test/profile-backup.test.ts`、`test/kernel-state-autoupgrade.test.ts`、`test/review-kernel-state-migration.test.ts` 覆盖备份、重复升级、失败回滚、旧格式升级与重新打开。

## 8. 公共 Review API / MCP 兼容性证据

- `packages/adapter-contract/src/review-api-schema.ts` 的公共 Schema 与 `REVIEW_API_VERSION` 未改；仅补充导出 DTO 类型别名。
- `presentReviewDocument` 在输出层继续生成 `text`、`requestId`、顶层 `suggestionIds`、`processing.suggestions`、`resolved`、`stale`；`createComment` 的 Host API 输出同样补回历史可选派生字段。
- `review-ui` 改用 `@cospace/adapter-contract` 的 `ReviewDocument`/`ReviewComment`/`ReviewSuggestion` DTO 类型；不再把内核领域类型当作 API 响应类型。
- 实际运行：`transport-mcp` 23/23 通过（含 DSH 原生工具与 MCP facade 返回完全同一 payload、Review API 契约与校验、MCP kernel bridge）；`review-ui` 完整通过；`dsh` 96 通过（6 项因未安装 DSH 宿主的 seam 测试明确跳过）；真实 Chrome for Testing + 浏览器扩展 + Rust Companion 的 `npm run e2e:companion` 全部 5 个场景、37 项断言通过（MCP 建文档、popup、sidebar/扩展双向同步、suggestions、offline/reconnect）；`npm run check:companion-contract` 的 28 个记录交换保持最新。

## 9. 新增架构约束与负向测试

- `scripts/lib/domain-architecture.mts` 使用 TypeScript Compiler API/TypeChecker 与符号解析（不是函数名正则）检查当前持久化边界：
  - 不允许把任意值断言为 Review Kernel 模型类型；
  - 不允许在存储模块声明针对模型类型的本地类型谓词；
  - 必须实际调用共享 `decodeReviewDocument` / `decodeReviewTreeNode`（SQLite state envelope、IndexedDB record mapping）。
- 已接入 `scripts/verify-adapter-boundaries.mts`，即现有 `npm run verify:architecture` / `precheck`。
- `test/domain-architecture.test.ts` 覆盖正向与负向：添加域类型断言会被拒；改写守卫函数名仍被拒；移除 decoder 调用会被拒；合法的存储容器断言仍允许；真实源码通过。
- `test/domain-model-type-contract.test.ts`（纳入 typecheck）覆盖：缺失 session/operationId/error 约束、空/非法状态联合、processed 缺少 suggestion、pending 携带 suggestion、缺少 processing 字段、缺少 docId、历史 DTO 不能直接当领域类型、新增状态会触发状态映射缺失。

## 10. 实际执行结果

| 命令                                       | 结果                                                                                                                                                 |
| ------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| `npm run typecheck`                        | 通过                                                                                                                                                 |
| `npm run lint`                             | 通过                                                                                                                                                 |
| `npm run format:check`                     | 通过                                                                                                                                                 |
| `npm run verify:architecture`              | 通过（含领域共享 decoder 边界约束）                                                                                                                  |
| `npm run check:scope -- review-core`       | 34/34 通过                                                                                                                                           |
| `npm run check:scope -- storage`           | 通过（含 SQLite/IndexedDB、迁移、备份、真实浏览器 IndexedDB 测试）                                                                                   |
| `npm run check:scope -- transport-mcp`     | 23/23 通过                                                                                                                                           |
| `npm run check:scope -- transport-http`    | 28/28 通过                                                                                                                                           |
| `npm run check:scope -- dsh`               | 96 通过，6 项 DSH 宿主安装相关测试因环境无安装而跳过                                                                                                 |
| `npm run check:scope -- browser-extension` | 46 通过，1 项 packaged E2E 因默认未指定 Chrome for Testing 跳过；随后指定 Chrome for Testing 单独复跑通过                                            |
| `npm run build:browser-extension`          | 通过（生成 `dist/cospace-browser-extension.zip`）                                                                                                    |
| `npm run check:companion-contract`         | 通过，28 个记录交换最新                                                                                                                              |
| `npm run check:companion-skill`            | 通过                                                                                                                                                 |
| `npm run e2e:companion`                    | 通过，5 场景/37 断言                                                                                                                                 |
| `npm run check:coverage`                   | 通过；review-core 85.23%（652/765，floor 81.70），storage-indexeddb 81.92%（494/603，floor 80.80），storage-sqlite 73.99%（586/792，floor 73.80）    |
| `npm run check`                            | 通过（566 tests，559 passed，0 failed，7 skipped；本环境默认 `~/.npm` cache 有 root-owned 文件，命令以临时 `npm_config_cache` 运行，无仓库配置修改） |

说明：在普通沙箱中 `acceptance` 测试无法读取本机进程表导致环境性 `resource_error`；使用正常主机权限复跑后通过。DSH 的 6 个宿主编译期 seam 测试因无本地 DSH 安装而按测试自身条件跳过；未修改 DSH 宿主接口，同一轮 DSH 集成/路由/客户端测试通过。

## 11. 剩余风险与明确未处理

- 未启动 Phase 4/5，未新增完整状态机或 UI Session Controller，也不改变 MCP 服务实现路径。
- 旧的关系型 SQLite service 文件（`space-service.ts`、`review-core.ts` 等）仍保留历史测试用途和旧列读取断言；它们不属于当前产品内核路径，已由既有产品边界门禁禁止 adapter/app 引用。本次新领域门禁只覆盖当前 Kernel 持久化边界文件，不宣称覆盖未使用旧服务。
- `CommentProcessingState` 的 `needs_clarification.reason` 与 `failed.error` 可为 `null`，因为既有历史生产者和实际工具调用可能不提供文本；没有把展示文案臆造成领域必填事实。
- 真实浏览器验证运行在 macOS Chromium（Chrome for Testing）；未对其他浏览器/平台做真实 IndexedDB 并发验证。移动端/其他浏览器行为仍依赖 Web 标准一致性。
- 架构门禁是编译期静态边界，不是对所有动态构造路径的完整形式化证明；运行时仍以共享 decoder 与测试为最终防线。
- DSH 宿主 seam 的 6 项因本地无 DSH package 安装而跳过（测试自身限制），未宣称完成宿主 seam 复验。

## 12. 变更范围与提交

主要新增/改变文件：

- 领域与解码：`packages/review-core/src/model.ts`、`packages/review-core/src/domain-decoder.ts`、`packages/review-core/src/comments.ts`、`packages/review-core/src/documents.ts`、`packages/review-core/src/kernel.ts`、`packages/review-core/src/storage-contract.ts`、`packages/review-core/index.ts`
- 存储边界：`packages/storage-sqlite/src/kernel-records.ts`、`packages/storage-sqlite/src/kernel-state.ts`、`packages/storage-sqlite/src/kernel-migration.ts`、`packages/storage-sqlite/src/review-storage.ts`、`packages/storage-indexeddb/records.ts`、`packages/storage-indexeddb/index.ts`
- 合同/适配调用方：`packages/adapter-contract/src/review-api-schema.ts`、`packages/adapter-contract/src/review-api.ts`、`packages/adapter-contract/src/index.ts`、`packages/host-api/src/review-api.ts`、`packages/review-ui/src/*` 相关消费方
- 约束与测试：`scripts/lib/domain-architecture.mts`、`scripts/verify-adapter-boundaries.mts`、`scripts/check-scope.mts`、`test/domain-*.test.ts`、`packages/review-core/test/domain-decoder.test.ts`
- 文档：`docs/data-upgrades.md`、`docs/task-index.md`、`CHANGELOG.md`、本报告

分支：`feat/phase-3-domain-model-governance`

实现提交：`4c489e3239fae6685887351bca7f36bc9954a39b`

报告提交：本文件所在的分支 HEAD（由最终交付消息给出）
未合并到 `main`；等待独立审计。
