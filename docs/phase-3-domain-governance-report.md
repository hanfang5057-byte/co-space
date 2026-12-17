# Phase 3：领域模型与共享数据校验治理报告（含第二轮返修与最终收尾）

原始基线：`main` 的 Phase 2 验收提交 `779fbd1`；Phase 3 初始实现提交 `4c489e3`

返修审计基准：`aa0506d9da50676ab1a1f6976070f148239cacd0`

最终收尾审计基准：`45dd9c9b3bae5825ef55663f96319d14cb50712a`

分支：`feat/phase-3-domain-model-governance`

范围：Review Kernel 领域模型、领域不变量、共享 Decoder、Storage Contract、SQLite/IndexedDB 边界、历史兼容及测试。未启动 Phase 4/5，未修改公共 Review API/MCP Schema、Rust Companion 或数据库技术选型。

## 0. 返修摘要（P1-01 / P1-02 / P1-03）

### 0.1 P1-01：历史发送快照不再是实时外键

**复现**（审计基准 `aa0506d`，先添加失败测试再改生产代码）：

- 创建 A、B 两条评论 → 批量发送 → `finishSend('sent')` → 删除 A → 重新读取。
- SQLite 与 IndexedDB 均失败：`ReviewDomainDecodeError: Unknown comment reference (document.comments[0].send.commentIds)`。
- 初次运行新增的 `test/domain-invariant-closure.test.ts` 为 **14/14 失败**，其中这是 2 项。

**根因**：Decoder 把 `send.commentIds` 当成了必须仍存在于当前文档的实时关系；但 `CommentSendState` 是某次发送的不可变历史快照，合法删除已发送评论不应让历史失效。

**整改**：

- `packages/review-core/src/domain-invariants.ts` 的文档不变量只检查快照自身的完整性：当前存活评论自己的 `send.commentIds` 必须仍包含自己，`commentIds` 与 `comments` 一一对应；不再要求所有 `commentIds` 对应存活评论。
- 保留完整 `commentIds`、`comments`、`operationId`、`sessionId`、`status` 与原文快照；删除评论不修改任何快照。
- 删除评论的业务入口保持不变；部分批次删除后，剩余成员仍可读取、重试或完成后续处理。
- 覆盖：批量发送后删除、失败批次删除一个收件人后重试剩余成员、部分处理后删除与重试、重放完成发送、重启重新打开。

### 0.2 P1-02：投递、处理与生命周期使用同一套合法组合

**复现**：

- 评论投递 `failed`/`unknown` → Agent 提交建议并关联评论 → 重新读取。
- SQLite 与 IndexedDB 均失败：`Delivery state conflicts with the comment lifecycle (document.comments[0].send)`。
- 重复完成发送/部分处理后重放还会把已 `processed` 的评论改回投递状态。
- 初次运行中失败/未知后处理与重放相关共 6 项失败。

**根因**：状态约束分散在 Decoder 内，使用了过窄的 `send.status -> comment.status` 映射；业务转换实际允许 Agent 独立处理已失败/结果未知的投递，而 `finishCommentSend` 重放盲目重写寿命状态。

**整改**：

- 新增唯一共享规则 `commentStateInvariantViolations`；Decoder、创建/发送/关联/恢复转换函数和写入前校验共同调用它。
- 规则：
  - 未处理评论的 `comment.status` 与其 send 结果一致：`sending`/`sent`/`failed`/`unknown`；无 send 时只允许 `pending` 或 `processed`。
  - 已 `processed` 的评论可以保留 `sent`、`failed`、`unknown` 或没有 send 的历史；**不能**同时仍为 `sending`。
  - `processing.processed` 与寿命 `processed` 必须同时出现；`needs_clarification` 属于 processing 独立事实，不再强制寿命为 pending，也不会覆盖投递结果。
  - 发送中的评论必须带发送中的 send；`sending`/`sent`/`failed` 必须带当前 session；只有 `unknown` 可缺 session；任何发送状态必须有 operationId。
  - 同一 operationId 的存活评论发送状态一致；快照的 ID 数量/集合/摘要一致性由 Decoder 保留。
- `finishCommentSend` 遇到已经 `processed` 的评论时只更新 send 状态/错误并保留 `processed`；重复 finish 不再降级部分已处理批次。
- 发送快照中的 `send.status` 永远保留，不由处理状态覆盖；`linkSuggestionsToComment`、`prepareCommentSend`、`createComment`、`recoverInterruptedCommentSends` 都在转换后通过同一个 `assertCommentStateInvariants`。

### 0.3 P1-03：写入事务闭环

**复现**（同一 `domain-invariant-closure` 初跑 4 项 + 2 项节点测试）：

- 合法创建文档/评论后，`transactDocument` mutator 将评论状态改成缺少 send 的 `sending`；旧实现正常成功持久化、增加 revision 并记录操作。
- `transactTree` mutator 产生非法 processing；旧实现接受并保存。
- 直接改坏树节点 parentId；旧实现接受。
- 断言 `assert.rejects(..., INVALID_DOMAIN_STATE)` 当时失败为 `Missing expected rejection`（6 项，两个适配器各 3 项）。

**根因**：读路径调用共享 Decoder，但事务 mutator 之后直接序列化对象；没有共享的严格写入校验，导致非法对象、revision、幂等操作记录和成功事件可能一起提交。

**整改**：

- `packages/review-core/src/domain-decoder.ts` 增加 canonical 模式：`decodeCanonicalReviewDocument` / `decodeCanonicalReviewTreeNode` 拒绝历史 alias 和缺失的必需规范字段，不回退归一化。
- `packages/review-core/src/domain-write-validation.ts` 增加 `assertWritableReviewDocument`、`assertWritableReviewTreeNode`、`assertWritableReviewTree`；通过共享解析与共享不变量检查，失败抛 `ReviewDomainInvariantError`，错误码 `INVALID_DOMAIN_STATE`（`faultDomain: core`，仅含无内容路径）。
- SQLite `review-storage.ts` 引入共享严格校验；IndexedDB `index.ts` 同样接入。最终校验顺序由本轮 `0.4` 收紧为“完成 revision/treeRevision 与 placement 后再校验最终对象”。
- SQLite `kernel-state.ts` 的迁移安装路径在写入前也校验 canonical 树（历史解码先走共享兼容 Decoder，再走当前规范写入校验）。
- 校验失败由现有 SQLite/IndexedDB 事务机制回滚：不增加 revision/treeRevision、不写操作幂等记录、不触发 `onCommit`、mutation 不返回成功；同一个 operationId 可用合法 mutation 重试。
- Storage Contract 升级为 v6，明确上述写入保证和历史快照语义。

### 0.4 P2-01：最终持久化对象在 revision/treeRevision 完成后才校验

**复现**（审计基准 `45dd9c9`，先添加失败测试再改生产代码）：

- 文档：先让事务把 revision 从 `MAX_SAFE_INTEGER - 1` 正常推进到 `MAX_SAFE_INTEGER`，下一次事务递增即生成 `9007199254740992`。旧实现接受并持久化；SQLite 与 IndexedDB 的 `assert.rejects(..., INVALID_DOMAIN_STATE)` 都失败为 `Missing expected rejection`（2 项）。
- 树：将已存 `treeRevision` 置于安全整数边界后执行常规树事务。旧实现同样写入越界值并成功返回（2 项）。
- 另外审计发现：IndexedDB 树事务忽略 mutator 设置的 `treeRevision`；`stored()` 把缺失 `revision` 一律写成 `0`（Decoder 语义是 `version`）；IndexedDB 写 folder 时会把空 `createdAt/updatedAt` 替换成当前时间；SQLite scoped 树事务的 `#syncScopedTree` 会在校验后读取并修改移动文档的 `parentId/sortOrder`。这些都是“校验后修改已持久化语义”的同类风险。

**根因**：`transactDocument` 的严格校验发生在 revision 递增前；`transactTree` 在 `treeRevision` 递增前校验且旧树不变量没有检查 `treeRevision`；部分存储格式转换在字段上引入了默认值。

**整改**：

1. 读取并解析。
2. 执行业务 mutator。
3. SQLite/IndexedDB 文档事务先计算并写入 `document.revision = (revision ?? version ?? 0) + 1`；树事务先应用 placement、执行 `tree.treeRevision += 1`（两端都以 mutator 后的 `tree.treeRevision` 为准），迁移安装先完成历史解析。
4. 对最终 canonical 文档/树（含 `treeRevision` 与全部 loaded nodes）执行严格校验；`assertWritableReviewTree` 现在校验 `treeRevision` 为非负安全整数。
5. 校验后再写行、写操作幂等记录/过期记录、更新 metadata；最后才 `onCommit` 发布事件。
6. 校验之后不再修改领域字段：SQLite scoped 移动不再在 `#syncScopedTree` 中改文档；placement 归并全部在验证前完成；IndexedDB folder 行不再回填时间戳；`stored()` 保留缺失 revision 而不是伪造 `0`。

`assertTreeRevision` 为共享安全整数守卫；除两处事务外也用于 IndexedDB 显式 unreadable-row 修复路径的 `treeRevision + 1`，避免唯一额外的目录修订入口溢出。迁移安装路径改用 `assertWritableReviewTree`，同时校验树关系与 `treeRevision`。数据库物理结构未改。

**回归证据**（SQLite 与 IndexedDB 同跑，文件 `test/domain-invariant-closure.test.ts`）：

- `revision = MAX_SAFE_INTEGER` 为合法边界；下一次递增被拒，revision/title/所有 store/operations/change 事件保持与拒绝前逐字节一致。
- `treeRevision` 边界同样先允许合法推进到 `MAX_SAFE_INTEGER`，下一事务被拒；SQLite/IndexedDB 的 tree、document、snapshot、changes 全部不变。
- 上一轮三个 P1 的 26 项测试继续全部通过。

### 0.5 P2-02：Historical Decoder 与 Canonical Write Validator 共用解析器但明确分模式

**复现**（先于代码修复）：

- `decodeCanonicalReviewDocument` 对显式 `contextBefore: ''` / `contextAfter: ''` 的评论仍返回历史推导出的 `contextAfter: 'def'`，而不是输入的空串（core 1 项失败）。
- 规范文档的 `parentId: ''` 被 `parentId || null` 静默归一为 `null`，没有拒绝（core 1 项）。
- 同样的显式空 context 写入 SQLite/IndexedDB 后，再读得到 `'def'`；写入前业务值 `''` 与读取后不一致（2 项）。
- 当时 `decodeCanonicalReviewDocument` 只是先检查字段集合，最后仍调用历史兼容 `decodeReviewDocument`，因此上下文推导、空 parentId 归一等仍是活的写入绕过路径。

**根因**：canonical 入口没有让共享 Decoder 进入不执行历史兼容分支的解析模式；“字段存在”和“字段缺失但被补全”仍可能产生不同语义。

**整改**：

- `domain-decoder.ts` 使用共享的 `DecodeMode = 'historical' | 'canonical'`，沿 document → comment → processing/send → send summary → tree node 逐层传递。历史入口与规范入口调用同一解析原语、同一类型规则、同一 `domain-invariants.ts`；没有第二套完整 Decoder。
- canonical 模式：只接受规范字段集合；必需字段缺失直接拒绝；不使用 `text`/flat anchor/snake 上下文/顶层 suggestionIds/requestId 别名；不默认 processing.status；不在 send summary 中推导 `stale`；不在 comment 中推导 context；空 `parentId` 直接拒绝而不能被归一。
- historical 模式继续接受有依据的历史别名与缺省；但上下文推导现在只在 context 字段真正缺席（`undefined`）时发生。显式空字符串是值，不是历史缺省；这样规范写入的 `''` 才能经共享 Decoder 原样读回。旧 SQLite 迁移仍按已验证的坐标窗口恢复 context。
- 合法可选字段的明确规则：`ReviewComment` 的 `send` 可缺省；`Suggestion` 的 `before/after/author/explanation/createdAt` 可缺省；`ReviewDocument.revision` 缺省含义与 `version` 相同（沿用已存在的模型语义），`parentId` 缺省为 `null`、`sortOrder` 为 `0`、时间戳为 `null`。这些是同义的规范可选表示，不是用历史别名掩盖必需字段缺失。`version` 等必需字段缺失在 canonical 模式拒绝。
- tree node canonical 模式要求完整字段与类型；缺省 `sortOrder/createdAt/updatedAt` 不再被默认补全；空白 parent 被拒绝。
- 写入验证在 canonical 模式完成，`INVALID_DOMAIN_STATE` 仍由事务边界统一回滚。

**往返一致性测试**：

- `packages/review-core/test/domain-decoder.test.ts`：显式空 context 的 canonical 与 historical 读回一致；缺失 context 的历史推导仍保留；`parentId: ''`、缺失 processing.status 被拒；`revision` 安全整数边界；可选文档字段缺省的规范默认；必需 `version` 缺失即使有 revision 也拒绝。
- `test/domain-invariant-closure.test.ts`：两个存储后端上写入 title `''`、显式空 context、`createdAt: null`、省略 parentId/sortOrder/createdAt/updatedAt 的规范文档，写后读取、重复落盘、关闭并重新打开后业务语义一致；anchor 不变；重复读取/写入没有非预期变化。
- 历史持久化行仍通过兼容 Decoder 读取并归一化；共享存储契约、迁移、备份、真实浏览器 IndexedDB 测试继续通过。

## 1. 原始整改前核实的实际问题

- `packages/review-core/src/model.ts`（基线 `779fbd1`）：`CommentSendState` 七个字段全部可选；`ReviewComment` 同时允许 `body`/`text`、`anchor` 与 `from`/`to`/`docVersion`、camelCase/snake_case 上下文、顶层 `suggestionIds` 与 `processing.suggestionIds`、`requestId` 与 `send.operationId`。
- `packages/review-core/src/comments.ts`：构造评论时同时写入 `body`/`text`；链接建议时同时写两处 suggestion 引用与派生 `processing.suggestions`；发送时同时写 `requestId`/`send.operationId`；读取路径用 `||` 在历史字段之间猜优先级。
- `packages/storage-sqlite/src/kernel-records.ts` 原先只检查评论的 `id`/`status`；`packages/storage-indexeddb/records.ts` 原先只做部分字段检查，不校验嵌套 anchor、关系和状态。两处规则不一致，且 IndexedDB 的 `listDocuments` 会过滤无法解码的行，SQLite 会报错。
- `packages/storage-sqlite/src/kernel-migration.ts` 原先会输出 `resolved`/`stale`/`editable` 与重复 alias，未经统一领域不变量校验。
- `packages/review-ui/src/use-document-session.ts` 等原先把 Review Kernel 领域类型作为 Review API 返回类型使用，混用了内部模型与公共 DTO。

## 2. 领域模型对照

| 业务事实                      | 整改前                                  | 整改后（唯一领域表示）                                |
| ----------------------------- | --------------------------------------- | ----------------------------------------------------- |
| 评论正文                      | `body?` + `text?`                       | `ReviewComment.body: string`                          |
| 评论选区                      | `anchor?` + `from?`/`to?`/`docVersion?` | `ReviewComment.anchor: CommentAnchor`                 |
| 选区上下文                    | `contextBefore?`/`After?` + snake_case  | `contextBefore: string`、`contextAfter: string`       |
| 评论与建议关联                | 两处 `suggestionIds?`                   | `processing.suggestionIds`                            |
| 发送操作标识                  | `requestId?` + `send.operationId?`      | `send.operationId`                                    |
| 派生建议状态                  | `processing.suggestions?` 持久化        | 不持久化；展示时从文档建议计算                        |
| `stale`/`resolved`/`editable` | 持久化派生字段                          | 不持久化；展示时计算                                  |
| 发送状态                      | 全可选对象                              | `status` 判别联合 `sending`/`sent`/`failed`/`unknown` |
| 处理状态                      | 内联可选对象                            | 判别联合 `pending`/`processed`/`needs_clarification`  |
| 文档/建议/树节点              | 适配器各自守卫                          | 共享 Decoder + 共享不变量 + 写入校验                  |

`CommentSendSummary` 保留 `quote`/`body`/`anchor`/`stale` 是**不可变发送快照**，不是评论当前状态的重复表达。

## 3. 被消除的重复字段及业务语义

- `body`/`text`：同一个用户评论文本；领域只留 `body`，API 展示层仍生成 `text`。
- `anchor` 与 `from`/`to`/`docVersion`：同一个评论选区；旧字段仅作为兼容解码输入。
- camelCase/snake_case 上下文：同一个选区上下文；领域只留 camelCase。
- 顶层 `suggestionIds` 与 `processing.suggestionIds`：同一个关联集合；领域只留后者。
- `requestId` 与 `send.operationId`：同一个发送身份；领域只留后者，旧 `requestId` 只作为兼容输入。
- `processing.suggestions`：由权威 `document.suggestions` 派生的陈旧展示快照，不再持久化。
- `resolved`/`stale`/`editable`：展示派生值。
- IndexedDB 顶层 `body`：仅是文档容器列；适配器格式转换后进入共享 Decoder。

## 4. 独立状态维度、统一不变量与转换审计

| 维度                            | 所有者           | 语义                                                                                            |
| ------------------------------- | ---------------- | ----------------------------------------------------------------------------------------------- |
| `ReviewComment.status`          | 评论生命周期汇总 | `pending`/`sending`/`sent`/`failed`/`unknown`/`processed`，兼容 API/UI 汇总展示                 |
| `CommentSendState.status`       | 一次投递操作     | `sending`/`sent`/`failed`/`unknown`，拥有 operationId、sessionId、commentIds、快照              |
| `CommentProcessingState.status` | Agent 处理       | `pending`/`processed`/`needs_clarification`，拥有 suggestionIds、reason、operationId、updatedAt |

合法与非法组合由 `domain-invariants.ts` 的 `commentStateInvariantViolations` 唯一维护；关键规则：

- 投递与 Agent 处理相互独立：`processed + sent`、`processed + failed`、`processed + unknown`、`processed + 无 send` 均合法；`processed + sending` 非法。
- 未处理评论的寿命状态必须等于其 send 状态；无 send 时只允许 `pending` 或 `processed`。
- `processing.processed` 与 `comment.status=processed` 必须同真同假；`needs_clarification` 不再被硬编码为只能搭配 pending。
- `sending`/`sent`/`failed` 的 send 必须带 session；`unknown` 允许 session 缺失；所有 send 必须有 operationId。
- 发送快照的 `commentIds` 必须含所属存活评论自身、与 `comments` 等长且同 ID；不同存活评论共享同一 operationId 时必须具有完全一致的快照；删除其他历史收件人不使其失效。
- processing suggestionIds 必须存在、唯一；`processed` processing 至少一个 suggestion。

状态生产者审计覆盖：`createComment`、`prepareCommentSend`、`finishCommentSend`、`linkSuggestionsToComment`、`recoverInterruptedCommentSends`、`recoverInterruptedSends`、历史迁移、重复 finish/proposal 重放，以及部分批次的处理/删除/重试。所有生产者输出均通过共享状态不变量，不再在 Decoder 中另写一套映射。

## 5. 权威所有权

- **Review Kernel**：拥有领域模型、`domain-invariants.ts`、`domain-decoder.ts`、`domain-write-validation.ts`；业务转换、Decoder 与写入前校验共享不变量。
- **Review API Contract**：拥有公共请求/响应/事件 Schema 与 DTO 类型；公共协议字段未修改，仅导出 `ReviewComment`/`ReviewSuggestion` DTO 类型别名。Review UI 消费这些 DTO 类型。
- **MCP Service Port**：接口未修改。
- **Storage Contract v6**：所有持久化领域对象必须先经共享 Decoder；事务 mutator 后必须通过严格写入校验；非法写入以 `INVALID_DOMAIN_STATE` 回滚。
- **SQLite / IndexedDB Adapter**：拥有事务、存储容器格式与迁移机制。SQLite 解析包装 JSON，IndexedDB 做 `body -> content` 容器转换；两者不拥有领域合法性规则。
- **Host API**：只在输出展示层保留兼容 alias。

## 6. 历史数据兼容与迁移

未修改 SQLite 物理表、`review_kernel_layout` 或 IndexedDB 数据库版本；兼容读取、规范写入：

1. 历史数据由同一个 `domain-decoder` 解析并归一化；历史 alias 冲突时显式失败。
2. 缺失 `docId` 仅在可归属于当前文档时补齐；错误归属拒绝。
3. 缺失 `revision`/`version` 只在历史兼容路径按已有事实回填；当前写入校验不运行 alias 归一化。
4. 旧顶层 suggestionIds 与 processing 内值一致时接受，冲突失败。
5. 只有 `requestId` 没有 send 记录时转换为显式 `unknown` 恢复状态，保留 operationId 且不静默重发。
6. SQLite 旧表转换最终也经过共享 Decoder，错误映射为 `DATA_MIGRATION_INVALID`；源表与已验证备份保留。
7. 历史未迁移/不可读行仍被备份逐字保留；读取列表不静默跳过，显式修复流程仍可清理。
8. 本次全量迁移/备份/自动升级测试通过，未发现用户内容、建议、评论、关联关系丢失。

**回退限制**：旧版本仍能读取新规范数据的大部分字段；但旧版本 `finishCommentSend` 依赖 `requestId`，若回退时存在 Phase 3 新建且进行中的发送，旧版本无法正确完成/恢复该操作。回退前应停止并处理进行中发送，或保持 Phase 3 版本。该限制继续存在并在本报告明确。

## 7. 共享测试与不变量闭环

- `packages/review-core/test/domain-decoder.test.ts`：合法/非法解码、历史 alias、冲突拒绝、幂等、内容保真、三类状态关系、requestId 恢复、tree node 判别联合、`processed` 可保留 `sent/failed/unknown`；canonical 显式空 context、缺失 context 的 historical 推导、parentId 空串拒绝、revision 安全整数边界、可选字段默认、canonical/历史双模式往返。
- `packages/review-core/test/domain-invariants.test.ts`：共享 `commentStateInvariantViolations` 的合法/非法组合、历史发送快照、文档关联不变量、树父引用/环/重复/placement 漂移、`treeRevision` 边界守卫。
- `test/domain-invariant-closure.test.ts`（32 项，SQLite + IndexedDB 各执行）：
  - 创建评论 → 批量发送 → 删除部分 → 重新读取；
  - failed / unknown 投递 → 提交建议并处理；
  - 批量发送 → 部分处理 → 部分删除 → 部分重试；
  - 失败批次删除一个收件人 → 只重试幸存成员；
  - 发送中断 → 新建连接重启 → 恢复 → 后续处理；
  - 提交建议 → accept/reject → 文档更新 → 评论重新定位；
  - 重复 proposal/delete/finish 操作幂等重放、部分已处理批次的重复 finish；
  - 持久化后重新打开；
  - 非法文档/tree/node mutator → `INVALID_DOMAIN_STATE`、快照不变、无 revision/operation/change 事件，并可用同一 operationId 合法重试；
  - 写入校验拒绝 legacy alias 和缺失 canonical 字段，不静默归一化。
  - 文档 revision 与 treeRevision 合法边界 → 下一事务越界 → `INVALID_DOMAIN_STATE`、snapshot/tree/document/version/operation/change 不变；
  - 规范 title 空串、显式空 context、`createdAt: null`、缺省可选文档字段 → 写入 → 读取 → 重复写入 → 重启重新打开，anchor/语义一致；
  - canonical 空 parentId 写入被拒，不能由历史归一化变成 `null`。
- `test/domain-storage-contract.test.ts`、`test/review-storage-contract.test.ts`：共享解码/拒绝、操作序列、批量原子性、版本冲突、幂等、重新打开；迁移与备份测试保持通过。
- `test/domain-storage-browser.test.ts`：真实 Chromium IndexedDB 两连接并发写 → 只一个成功、另一个 `VERSION_CONFLICT`；失败事务内容/version/revision 回滚；重新读取一致。

## 8. 公共 Review API / MCP 兼容性

- 公共 `review-api-schema.ts`、请求/响应/事件字段与 `REVIEW_API_VERSION` 未改。
- `presentReviewDocument` 继续在输出层生成 `text`、`requestId`、顶层 `suggestionIds`、`processing.suggestions`、`resolved`、`stale`；`createComment` Host 输出保留派生兼容字段。
- UI 消费 `@cospace/adapter-contract` 的 DTO 类型，而非内核领域类型。
- 实测：`transport-mcp` 23/23；`review-ui` 通过；`dsh` 96 通过/6 按环境跳过；真实 Chrome for Testing + 扩展 + Rust Companion `e2e:companion` 5 场景/37 断言通过；`check:companion-contract` 28 个交换保持最新。

## 9. 防退化机制

- `scripts/lib/domain-architecture.mts` 使用 TypeScript Compiler API/TypeChecker 符号解析：
  - 禁止存储边界把任意值断言为 Review Kernel 模型类型；
  - 禁止本地类型谓词代替共享 Decoder；
  - SQLite kernel record mapping 必须实际调用 `decodeReviewDocument`/`decodeReviewTreeNode`；
  - SQLite/IndexedDB `transactDocument`/`transactTree` 所在边界必须实际调用 `assertWritableReviewDocument`/`assertWritableReviewTree`；
  - SQLite 迁移安装路径必须调用严格写入校验；
  - 所有非历史存储模块必须登记到领域架构清单，未登记的新模块直接失败（历史 SQLite 旧服务仅有明确 allowlist）。
- 已接入 `verify-adapter-boundaries.mts` / `npm run verify:architecture` / precheck。
- `test/domain-architecture.test.ts` 的正负向覆盖：域类型断言、本地类型谓词、移除 Decoder 调用、移除写入校验、未登记新模块均失败；存储容器类型断言与真实源码通过。
- `test/domain-model-type-contract.test.ts` 继续覆盖缺失状态字段、非法联合、非法组合、历史 DTO 直接赋值、状态穷尽性等编译期负向用例。

## 10. 实际执行结果

| 命令                                 | 结果                                                                                                                       |
| ------------------------------------ | -------------------------------------------------------------------------------------------------------------------------- |
| `npm run typecheck`                  | 通过                                                                                                                       |
| `npm run lint`                       | 通过                                                                                                                       |
| `npm run format:check`               | 通过                                                                                                                       |
| `npm run verify:architecture`        | 通过（含新增写入校验、模块清单、不变量边界）                                                                               |
| `npm run check:scope -- review-core` | 45/45 通过                                                                                                                 |
| `npm run check:scope -- storage`     | 123/123 通过（含新 closure、浏览器、迁移、备份）                                                                           |
| `npm run check:scope -- migration`   | 32/32 通过                                                                                                                 |
| `npm run check:companion-contract`   | 通过，28 个记录交换最新                                                                                                    |
| `npm run e2e:companion`              | 通过，5 场景/37 断言（返修后重新构建扩展并运行）                                                                           |
| `npm run check`                      | 通过：609 tests，602 passed，0 failed，7 skipped                                                                           |
| `npm run check:coverage`             | 通过：core 87.79%（791/901，floor 81.70），IndexedDB 82.45%（498/604，floor 80.80），SQLite 74.18%（589/794，floor 73.80） |

> 说明：本环境的默认 npm cache 存在 root-owned 文件，npm 相关命令使用临时 `npm_config_cache`；acceptance 测试需要本机进程枚举权限，在普通沙箱中会报环境性 `resource_error`，以正常主机权限执行。DSH 宿主 seam 测试因本机无 DSH 安装按测试自身条件跳过；这不代表代码失败。

## 11. 剩余风险与明确未处理

- 不启动 Phase 4/5；没有完整状态机/UI Session Controller 重构。
- 旧关系型 SQLite 服务与 migrations 仍保留历史列读取；只作为迁移测试/兼容源码存在，产品边界门禁禁止当前 adapter/app 引用，新领域门禁用明确历史 allowlist 区分，且所有非历史存储模块必须登记。
- `needs_clarification.reason` 与 `failed.error` 可为 `null`，来自真实历史/工具调用；不臆造必填文本。
- 真实浏览器并发验证仅在 macOS Chromium（Chrome for Testing）执行；其他平台依赖标准一致性。
- 回退限制见第 6 节。

## 12. 变更文件、分支与提交

本轮最终收尾新增/修改：

- 领域不变量：`packages/review-core/src/domain-invariants.ts`
- 写入校验：`packages/review-core/src/domain-write-validation.ts`
- 规范解码：`packages/review-core/src/domain-decoder.ts`
- 状态转换：`packages/review-core/src/comments.ts`
- 存储事务：`packages/storage-sqlite/src/review-storage.ts`、`packages/storage-sqlite/src/kernel-state.ts`、`packages/storage-indexeddb/index.ts`、`packages/storage-indexeddb/records.ts`
- 契约：`packages/review-core/src/storage-contract.ts`（v6）
- 测试：`test/domain-invariant-closure.test.ts`、`test/support/storage.ts`、`packages/review-core/test/domain-decoder.test.ts`、`packages/review-core/test/domain-invariants.test.ts`、相关 architecture 测试
- 架构：`scripts/lib/domain-architecture.mts`、`scripts/verify-adapter-boundaries.mts`
- 文档：`docs/data-upgrades.md`、本报告、`CHANGELOG.md`

分支：`feat/phase-3-domain-model-governance`

原始 Phase 3 实现提交：`4c489e3239fae6685887351bca7f36bc9954a39b`

返修实现提交：`69196bbbf416610c19807a6803134c724e36082c`

最终收尾实现提交：`738596153440d741d6cc5451aa18adaf2b581bdd`

报告提交：本文件所在分支 HEAD（最终交付消息给出）

未合并到 `main`；等待独立复验。
