# Phase 4：业务状态治理与 Document Session Controller 整改报告

基线：`main` 的 Phase 3 验收提交 `df0202f3cee190c3ffc8a6f6cd4b3a4e1ad21fd3`

分支：`feat/phase-4-document-session-governance`

实现提交：`a50ee1f`（本报告单独提交；最新 HEAD 见 `git log`）

验收返修提交：`58ea0e5`（第一轮验收审计基线 `82aa1a5`）

最终收尾实现提交：`38afab9`（最终审计基准 `521b70b`，最新验证结果见第 0 节；本报告单独提交，最新 HEAD 以 `git log` 为准）

范围：Review UI 客户端业务状态、文档会话生命周期、保存与评论/建议操作编排、Review API 变更事件同步、React 桥接、架构门禁与测试。未修改 Review API 契约、Schema Registry/Dispatcher、Typed Service Port、Canonical Domain Model、Domain Invariants/Decoder、SQLite/IndexedDB 存储与迁移、Rust Companion、MCP 协议、DSH/Extension 运行时架构，未引入新的状态管理框架或持久化格式。

## 0. 最终收尾（Phase 4 最终验收，审计基准 521b70b）

- 审计基准：`521b70b9b7c94ca34740ca04d49734f0816e3904`
- 最终收尾实现提交：`38afab9` `fix(review-ui): isolate intent owners and verify send replay`
- 范围：保留现有 Controller、State、React Bridge、Intent 管理与 Host/Kernel/存储；不改公共协议，不新增框架或任务队列，不启动 Phase 5。

### 0.1 问题复现证据（在 521b70b 上先失败）

1. **不同类型 Intent Owner 数字碰撞（P1）。** 新增 `test/document-session-remediation.test.ts` 用例 “a draft owner and an operation owner with the same number cannot clear each other intent”：打开 A → 第一个编辑草稿 `draftId=1` 保存超时（intent owner 旧实现为数字 1，operationId=`op-1`）→ 切 B → 第一个普通业务 decide 得到 `operationToken=1` 并明确拒绝 `VERSION_CONFLICT` → 重开 A 恢复同一保存意图。基线失败：`op-3 !== op-1`；原因是 `rejectIntentsOwnedBy(1)` 误删了保存草稿的 intent。
2. **发送结果不确定与重试语义（P2）。** 在 `test/document-session-host-integration.test.ts` 通过真实 `ReviewKernel` 持久化、真实 `createHostApi` 与 `ConversationBridge.send` 适配层验证，基线观察：
   - “lost send response with a failed reload …” 失败：第一轮新建会话并已完成发送但客户端响应丢失、随后 reload 失败；旧控制器重试生成新 `requestId`，Host 查不到旧 send 记录而再次 `resolveTarget` 创建第二个会话，测试期望的 `sent` 结果实际为 `undefined`。
   - “lost send response confirmed by successful reload …” 失败：第一轮响应丢失但 reload 已取得权威 `sent` 快照，旧控制器仍抛出 `REQUEST_FAILED` 并设置业务 `lastError`，而非视为已确认送达。
   - “confirmed unknown delivery …” 基线与修复后均通过：已确认服务端 `unknown` 后继续按 Phase 3 使用**新 operationId** 显式重试并允许重新提示 Host。
   - 新增更强用例 “lost response whose host outcome is confirmed unknown …”：客户端响应丢失但服务端已落盘 unknown、reload 失败时，重试必须复用原 operationId 仅重放 unknown（不再提示/不再建会话），待客户端确认 unknown 后下一次显式重试才换新 operationId。
3. **宿主全局属性访问绕过（P2）。** 新增 `test/document-session-architecture.test.ts` 用例 “host globals remain rejected through globalThis property and computed access”：`globalThis.document`、`globalThis.localStorage`、`globalThis.indexedDB`、`globalThis.window`、`globalThis['navigator']` 在基线返回 `[]`，预期 5 个违例；原 TypeChecker 检查只覆盖裸标识符，属性名被跳过。

### 0.2 修复位置与语义

1. **Intent Owner 判别联合。** `packages/review-ui/src/document-session-controller.ts` 将 `IntentRecord.owner`/`IntentClaim.owner` 从 `number` 改为：
   `{kind:'draft'; draftId:number} | {kind:'operation'; token:number}`；新增 `draftIntentOwner`/`operationIntentOwner`/`sameIntentOwner`。`claimIntent`、`releaseIntent`、`rejectIntent`、`rejectIntentsOwnedBy` 只比较同一判别类型且完全相等的所有权；保存草稿仍需 draftId，普通业务操作仍需 operationToken。跨文档 intent 仍以 operation key + docId + 指纹保留，仅 dispose 清理，未引入通用调度或持久化队列。
2. **发送意图与 Host 幂等链对齐。**
   - `sendComments` 现在通过同一 `claimIntent` 机制为发送意图记录 operationId，指纹包含 docId、规范化 mode、当前 session 与本次评论集合；**服务端尚未确认的同一发送重试复用该 operationId**，Host `findSend(operationId)` 能复用已记录 session、`prepareSend.replay` 能直接重放结果，`resolveTarget` 不再被调用第二次，prompt 不会重复。
   - 发送响应丢失时先执行 `refreshAfterMutation`：若权威快照显示所选评论已从初始 `pending/failed` 变为服务端确认状态（`sent`、`sending`、`unknown`、`processed` 或已删除），释放发送 intent 且不把传输失败报告为业务失败；否则保留原 operationId 并抛出失败，等待显式重试。若 reload 也失败，则保留原 operationId、记录业务错误与 `syncError`，客户端快照仍为旧 pending，显式重试仍安全复用原 operationId。
   - 发送响应成功返回 `unknown` 时释放 intent——服务端已经确认 unknown；下一次显式重试按 Phase 3 生成新 operationId 并允许重新提示。响应丢失但服务端已确认 unknown 的重试先重放得到 `unknown`，之后的下一次显式重试才生成新 ID。
   - 真实测试使用现有 `createHostApi`/`ReviewKernel`/SQLite 或 IndexedDB 服务与 `ConversationBridge` 请求映射，未修改 Host API、Review Kernel、持久化或公共协议。
3. **架构门禁宿主根识别。** `scripts/lib/document-session-architecture.mts` 继续使用 `createTypeScriptSourceProgram` + TypeChecker，新增宿主根识别 `globalThis/window/self/global`（解析符号须为未声明或 lib 声明），检查属性访问、字符串/模板计算属性访问以及从宿主根解构的属性名；同时验证本地 `const globalThis = {document:'local'}` 可合法遮蔽，不误报。未开发通用静态分析平台。

### 0.3 最终验证结果

- 专项：`document-session-controller.test.ts` 21 pass、`document-session-state.test.ts` 7 pass、`document-session-remediation.test.ts` 17 pass、`document-session-host-integration.test.ts` 6 pass、`document-session-architecture.test.ts` 5 pass、`document-session-react.test.ts` 2 pass；`npm run check:scope -- review-ui` **164 tests / 164 pass / 0 fail**。
- `npm run check`：**EXIT:0**，667 tests / 660 pass / 0 fail / 7 skipped（最终工作树，实现提交 `38afab9`）。
- `npm run check:coverage`：**EXIT:0**，667 tests / 660 pass / 0 fail / 7 skipped；review-core 87.82%（floor 81.70%）、storage-indexeddb 82.45%（floor 80.80%）、storage-sqlite 73.90%（floor 73.80%）、transport-http 68.30%（floor 62.70%）、transport-mcp 78.85%（floor 74.20%）
- `npm run precheck`、`npm run lint`、Prettier、`npm run verify:architecture`、`npm run build:browser-extension`、`npm run build:dsh`：均通过。
- Companion E2E 使用兼容 Chrome for Testing：`COSPACE_E2E_CHROME="/Users/hanfang/Library/Caches/ms-playwright/chromium-1234/chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing" npm run e2e:companion`：**EXIT:0**，`status=passed`，identity sha=`38afab9b32a91c65ed4d62fb8d69ff9d1348bd4f`，全部 36 项断言通过（包括发送与离线恢复场景）。

### 0.4 复杂度与剩余边界

- 返修后行数：`document-session-state.ts` 772、`document-session-controller.ts` 991、`use-space-review.ts` 523、`scripts/lib/document-session-architecture.mts` 255；`document-session-remediation.test.ts` 674、`document-session-host-integration.test.ts` 808、`document-session-architecture.test.ts` 193。新增代码集中于判别联合/所有权 helper、发送 intent 对齐与门禁识别，无新模块、无新依赖、无新调度器。
- 客户端发送响应丢失且 reload 也失败时，无法凭客户端旧 pending 快照判断服务端结果；当前保留原 operationId 交由 Host 重放，不自动重发，符合显式重试规则。
- Host 在 `resolveTarget` 已创建 Session 但尚未 `prepareSend`/记录 operationId 的崩溃窗口，现有服务端没有可关联的持久化 send 记录；受“不修改公共协议/Host API/持久化”范围限制未改，仍属于服务端实现边界。
- 架构门禁识别显式 `globalThis`/宿主根属性、计算属性和解构；任意动态反射（例如运行期拼接字符串再通过反射读取）不在此静态检查能力范围，未扩展为通用分析平台。

## 0A. 验收返修（第一轮，审计基准 82aa1a5）

- 审计基线：`82aa1a56f7671c9f7e7d5c51c584af1c6c6746cd`
- 返修实现提交：`58ea0e5` `fix(review-ui): harden Phase 4 session ownership, sync and watermarks`
- 说明：第 1–15 节保留首轮 Phase 4 实现与验收记录；本节记录返修问题复现、修复与最新验证，冲突处以本节为准。

### 0A.1 复现证据与修复

在修改生产代码前先新增 `test/document-session-remediation.test.ts`，在审计基线 `82aa1a5` 上首次运行 **12 项测试中 11 项失败**，复现了以下问题：

1. **合法状态转换违反自身不变量（P1-1）。** `finishDraftSaveFailure(showError: true)` 产生 `status='error'` 且 `error!=null`；随后正常继续编辑时 `updateDraftState` 把状态改为 `unsaved/idle` 却保留 `save.error`，`sessionStateViolations` 报 `a save error requires the error save state`。`reconcileDraft` 的干净草稿采纳远端快照分支也把 `status` 改为 `idle` 而保留旧 `error`。
   - 修复位置：`packages/review-ui/src/document-session-state.ts` 的 `updateDraftState`、`reconcileDraft`（现在离开 error 状态时同步清空 `save.error`）。
   - 测试覆盖：显式失败后直接编辑、撤销回基础内容、失败后收到远端更新（脏/干净草稿）、失败后重试保存、`clearDraftSaveError` 后继续编辑；状态不变量保持严格不放宽。
2. **上层异步操作缺少完整归属保护（P1-2）。** 基线中 `switchToReview` 只比较 `docId` 且忽略 `saveDraft` 的 boolean：A→B→A 后旧保存结束会关闭新 A 的草稿。`discardEditDraftAndReload` 的 catch 也没有 generation/draftId 保护，旧 reload 失败可能把错误写到新会话。
   - 修复位置：`document-session-controller.ts` 增加 `SessionOwner`/`DraftOwner` + `currentOwner`/`ownsSession`/`ownsDraft` 共享检查；`runSaveLoop`/`switchToReview`/`discardEditDraftAndReload`/`decide`/`addComment`/`deleteComment`/`sendComments` 在每个 `await` 后验证 document + sessionGeneration + draftId/操作 token。`switchToReview` 检查 `saveDraft` 的 false 返回值，保存失败不关闭草稿；刷新失败不撤销本地模式切换与已提交保存。
   - `runSaveLoop` 的 `showError` 改为每次保存 loop 自己的字段，避免旧循环使用新循环的全局错误显示状态；旧循环不再清空新循环的 `activeSave`。
   - React 桥接：`addComment`/`sendComments` 捕获 `sessionGeneration` 并在 await 后同时比对文档与代际；`deleteComment` 只在当前代际返回成功后允许 UI 清理确认框；`SpaceDocumentView` 检查 `persistEdit` 返回 boolean，false 时拒绝导航/卸载；`SpaceReviewSurface` 删除确认只在成功时关闭。React 测试验证 Strict Mode 订阅释放和旧操作不会触达新 UI 状态。
3. **业务提交成功与后续同步失败混淆（P1-3）。** 基线 `addComment`/`deleteComment`/无快照 `decide` 在 mutation 已提交后 `await reload`，refresh 失败进入 `runOperation` catch，把操作标为失败并可能清除 operationId，导致 UI 重试重复提交。
   - 修复位置：快照新增 `syncError` 与 `selectSyncError`；`reload` 对 ready 文档刷新失败记录 `syncError` 后抛出；新增 `refreshAfterMutation(owner)` 只吸收同步失败。mutation 方法在服务端确认成功后先 `releaseIntent`，再刷新；刷新失败仍返回 `created` / `true` / `result`，不再设置业务 `lastError`。成功加载/变更响应、成功 mutation 快照或后续成功 reload 会清空 `syncError`；`dismissError` 同时清除业务错误与同步错误。
   - UI：React hook 单独暴露 `syncError`，`SpaceApp`/`SpaceSidebar` 用独立 alert 显示“已保存但刷新失败”的本地化消息（新增 `error.syncFailed`，更新 `packages/locales/chrome-message-map.json` 并重新生成），不会把已提交评论显示为失败；`syncError` 与 `error` 分离。
   - 测试：Controller 覆盖 createComment/deleteComment/decide 成功 + reload 失败、再次 reload 恢复且不重复 mutation/评论；React 浏览器测试验证已提交评论清空草稿、`error` 为空而 `syncError` 独立可见；真实 Kernel+Host API 集成测试验证提交成功但刷新失败后无重复评论。
4. **operationId 生命周期与所有权缺口（P1-4）。** `runOperation` catch 直接 `intentIds.delete(key)`，旧会话请求的 catch 可删除新会话同 key 的 intent；文档切换直接清空 `intentIds` 丢失不确定结果的身份；`INVALID_RESPONSE` 被列为明确拒绝错误，但响应解析失败不代表服务端事务未提交。
   - 修复位置：intent 记录升级为以 **操作 key + docId + 归一化请求参数 fingerprint** 为 map key 的 `IntentRecord`，并绑定 owner（operation token 或 draftId）；`claimIntent` 重试同一业务意图复用原 operationId，`releaseIntent`/`rejectIntent`/`rejectIntentsOwnedBy` 全部按 owner 校验，旧请求不能释放/拒绝新 owner 的身份。文档切换、重新打开文档不再清空 intent 记录；只有 dispose 清理。`INVALID_RESPONSE` 从明确拒绝集合移除（保留传输失败/超时的保守保留），明确拒绝仅保留可证明未提交错误；保存草稿也纳入同一 intent/owner 机制（`save:<docId>`，fingerprint 含 docId/baseVersion/content，owner=draftId）。
   - 测试：`INVALID_RESPONSE` 后重试复用 ID；旧会话失败不影响新会话 intent；不确定决定跨文档切换并返回同一文档重试复用 ID；真实 Kernel 模拟响应丢失后重试同一 operationId 幂等重放、不产生重复评论。
5. **保存成功后的权威版本水位（P1-5）。** 基线 `finishDraftSaveSuccess` 只更新草稿 baseVersion，不推进已加载文档快照；后续读取返回保存前的 version/revision 可回退已确认基线；`finishDraftSaveSuccess` 无条件清空 `remote`/`dismissedRemoteVersion`，可能丢失比保存结果更新的远端冲突。
   - 修复位置：`DocumentSessionSnapshot` 新增单调 `versionWatermark`（不变量：非负、>= loaded document.version、>= draft.baseVersion）。`acceptDocumentSnapshot`/`acceptMutationSnapshot` 拒绝 `version < watermark` 的旧快照；`resetDraftFromDocument` 拒绝旧版本。`finishDraftSaveSuccess` 接受更新后的 `content`/可选 `revision`，以权威 `updateDocument` 返回内容更新 loaded document snapshot（当保存版本不低于已加载版本），并按版本保留 `remote`/`dismissedRemoteVersion`（仅当保存版本 >= 冲突版本才清除）；`acceptMutationSnapshot`/reload 响应同样推进/校验水位。`version`、`revision`、`treeRevision` 仍严格分离，仅 document.version 用于该水位，document.revision 用于快照单调性，treeRevision 留在目录树同步模块。
   - 测试：保存成功后旧版本刷新被拒绝且状态保持已保存内容；保存响应晚于已收到的新远端版本时保留 remote 冲突与 watermark；保存期间继续编辑仍为 dirty 且保留远端冲突；保存成功后立即 `switchToReview` 关闭草稿并显示已保存内容；保存失败后远端更新/重试状态合法。
6. **架构门禁治理（P2）。** `scripts/lib/document-session-architecture.mts` 不再依赖源码正则/文件级声明集合：
   - 依赖白名单仍基于 AST `moduleDependencies`（Controller/state 禁止 React、storage、kernel、host runtime）。
   - 宿主全局访问检测改为通过 `createTypeScriptSourceProgram` + TypeChecker 解析符号，区分当前作用域本地声明与 `lib.dom`/`@types/chrome` 全局；测试新增“同一文件一个函数本地 `document` 不得遮蔽另一个函数全局 `document`”。
   - 移除 `createDocumentChangeSync(`/`review.request(` 等源码正则断言，改为检查模块依赖是否包含共享 change sync、typed adapter contract、state 转换模块，以及 state 导出不变量函数；行为与类型测试提供主要约束。
7. **复杂度控制（P2）。** 新增少量共享归属/意图辅助函数替代每个方法重复判断；没有新增包、框架、持久化队列或协议字段。返修后 `document-session-state.ts` 772 行、`document-session-controller.ts` 936 行、`use-space-review.ts` 523 行；新增 `test/document-session-remediation.test.ts` 16 项回归测试。

### 0A.2 返修后实际验证

- `npm run check`：**通过（EXIT:0）**，661 tests / 654 pass / 0 fail / 7 skipped（包含 TypeChecker、ESLint、Prettier、install commands、全部 Node 测试、check:copy）。
- `npm run check:scope -- review-ui`：158 tests，全部通过（0 fail）。
- 专项测试：`document-session-remediation.test.ts` 16 pass、`document-session-controller.test.ts` 21 pass、`document-session-state.test.ts` 7 pass、`document-session-architecture.test.ts` 4 pass、`document-session-host-integration.test.ts` 2 pass、`document-session-react.test.ts` 2 pass；现有 `space-review-send.test.ts` 4 pass、`space-review-document-switch.test.ts` 1 pass。
- `npm run verify:architecture`、`npm run check:locales`、`npm run lint`、`npm run format:check`：通过。
- `npm run build:browser-extension`、`npm run build:dsh`：通过。
- `npm run test:companion`：通过（Rust 各 crate 0 failed）。
- **Companion E2E 使用兼容 Chrome for Testing**：`COSPACE_E2E_CHROME="/Users/hanfang/Library/Caches/ms-playwright/chromium-1234/chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing" npm run e2e:companion`：通过（EXIT:0，`e2e-report` status=`passed`，identity sha=`58ea0e5f025f5729d0ad75072f13fb41a0fd1071`，全部断言通过：MCP 创建/读取、Popup 打开、Sidebar 双向同步、建议与决定、离线与重连）。
- `npm run check:coverage`：通过（EXIT:0），661 tests / 654 pass / 0 fail / 7 skipped；分支覆盖率：review-core 87.82%（floor 81.70%）、storage-indexeddb 82.18%（floor 80.80%）、storage-sqlite 74.09%（floor 73.80%）、transport-http 68.30%（floor 62.70%）、transport-mcp 79.46%（floor 74.20%）。

### 0A.3 剩余风险

- 未修改 Review API/MCP 协议、Kernel 领域规则、存储或 Companion 实现；保留下来的设计边界与首轮报告第 14 节一致（无 OT/CRDT，冲突走“保留我的/加载最新”，发送 unknown 不自动重发）。
- 同步失败不是立即无限自动重试：由既有 change-feed fallback/事件或显式 reload 重新同步；`syncError` 保留到下一次成功快照或用户关闭提示。
- 旧请求的异步 `switchToReview`/保存/刷新在后端仍可能已提交（例如已发出的 update），客户端按 generation/draftId 忽略其 UI 与状态结果；这是现有网络语义，未引入服务端补偿事务。

## 1. 整改前实际问题及源码位置

审计对象：`packages/review-ui/src/use-document-session.ts`、`use-document-editing.ts`、`use-comment-sending.ts`、`use-space-review.ts`、`use-document-change-sync.ts`、`SpaceApp.tsx`、`SpaceSidebar.tsx`、`document-change-sync.ts`、`ReviewControls.tsx`、`SpaceReviewSurface.tsx`，以及 DSH/Chrome Extension 装配入口和现有测试。

实际确认的问题：

1. **同一文档事实由多个 Hook 分开持有并互相回调同步。** `use-document-session.ts` 持有 `doc`/`comments`/`revisionRef`/`snapshot` ref 和加载序列；`use-document-editing.ts` 另持 `EditSession` ref 与 `editing`、`editDirty`、`remoteVersion`、`editRevision`、`editSaveState`、`editInitialContent` 等独立状态；`use-space-review.ts` 用 `editingRef` 在两个 Hook 间回调（`onDocumentLoaded`、`onContentChanged`），并在 `docId` effect 中再次 `reset`/`reload`。同一草稿状态同时存在于 ref 字段、React state 和编辑器实例中。
2. **存在绕过唯一修改入口的写出口。** `use-document-session.ts` 直接返回 `setDoc`、`setComments`、`publish` 和 `revisionRef`；`use-space-review.ts` 把 `setDoc`/`setComments` 继续暴露给组件，组件或后续 Hook 可以绕过加载/编辑/保存编排直接写入权威快照。
3. **业务状态由多个 `useEffect` 与 ref 生命周期拼接。** 文档切换、初始化、编辑重置、自动保存计时器、保存状态复位、空闲 `busyRef`、`sendingRef` 分散在多个 Hook 和组件 effect 中。`use-document-session.ts` 的 `activeDocIdRef`、`loadSequence`、`revisionRef` 与 `use-space-review.ts` 的 `currentDocIdRef`/`editingRef` 共同维持时序，没有一个会话所有者。
4. **操作幂等身份生命周期错误。** `use-document-editing.ts` 每次保存尝试都在调用处调用 `requestId()`；`use-space-review.ts` 的 `decide`/`createComment`/`deleteComment` 和 `use-comment-sending.ts` 的每次发送也一样。请求结果未知（传输错误/超时）后，用户重试同一意图会得到新的 `operationId`，丢失 kernel 已建立的重放语义。
5. **异步竞态只在局部被修补。** `useDocumentSession.reload` 原有 `loadSequence`、`activeDocIdRef`、`revisionRef` 守卫，`useDocumentEditing` 原有 `editSessionRef` 身份守卫（现有测试“a save that outlives its document…”已证明保存响应不会污染下一个文档）；这些正确语义被保留。但：
   - 自动保存计时器与 `switchToReview`/草稿守卫的 `persistEdit` 可能并发进入同一 `session.saving` 循环，在等待同一 Promise 返回后都可能继续发起下一次保存，存在重复提交窗口。
   - `use-comment-sending.ts` 的 `sendingRef` 是 Hook 级而不是文档会话级；旧文档发送未结束时新文档的发送也被阻塞；`finally` 中旧文档的 `reload(docId)`、`setActiveComment(null)` 在切换文档后仍会触达新界面状态。
   - 变更事件同步由 `useDocumentChangeSync` 在 `SpaceApp`/`SpaceSidebar` 单独挂载，`reload` 与事件同步分别经由 `revisionRef` 与 `reload` 回调交通，草稿、保存、事件响应没有同一会话归属令牌。
6. **快照可被外部原地修改。** 宿主/Decoder 返回的对象直接进入 React state 并通过 `doc`/`comments` 暴露；没有运行时只读快照（freeze）和 type-level 只读约束。
7. **业务核心难以独立测试。** 文档切换、保存竞态、草稿保护、发送未知结果等核心行为只能在 React + 浏览器 DOM 中验证；没有 React-independent Controller 或纯状态转换测试。

审计确认**不存在**的问题没有被夸大：原 `reload` 已有请求序列与文档身份守卫；原编辑会话已能在远端刷新时保护脏草稿，并已有文档切换保存竞态回归测试。本次整改保留这些产品语义并把它提升为统一、可测试的会话不变量。

## 2. 整改前后状态所有权对照

| 业务状态                                              | 整改前所有者/入口                                                                                       | 整改后唯一所有者                                                                                    | 说明                                                                                   |
| ----------------------------------------------------- | ------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------- |
| 当前文档、comments、suggestions、version/revision     | `use-document-session`（另暴露 setDoc/setComments），`use-space-review` 再镜像 `comments`/`suggestions` | `DocumentSessionController` 的 `load` 快照                                                          | 仍来自 Review Kernel 权威响应；Controller 只保存不可变只读快照，不与 Kernel 规则竞争   |
| 文档加载请求序列、当前文档身份                        | `useDocumentSession.loadSequence/activeDocIdRef` + `useSpaceReview.currentDocIdRef`                     | Controller `sessionGeneration` + `loadRequestId`                                                    | 一次会话切换/一次读取请求一个令牌；旧响应按令牌拒绝                                    |
| 编辑草稿、草稿基础版本、基础内容                      | `useDocumentEditing` 的 `EditSession` ref + 多个 useState + 编辑器实例                                  | Controller `draft`（判别联合）                                                                      | 编辑器实例/光标仍是 UI 状态；草稿内容通过 `updateDraft(content)` 进入唯一入口          |
| 草稿的远端更新/冲突                                   | `remoteVersion` state + `dismissedRemoteVersion` ref                                                    | `draft.remote`、`draft.dismissedRemoteVersion`                                                      | 脏草稿不被静默覆盖；选择保留后忽略同一远端版本                                         |
| 保存中/已保存/未保存/失败、保存 operationId           | `editSaveState`、`editSaveError`、`revision` ref、每次新 `requestId()`                                  | Controller `draft.save` + `runSaveLoop` + `intentIds`                                               | 单一保存循环；失败保留草稿、同一未决内容复用 operationId、明确拒绝或内容变化开启新意图 |
| 保存/评论/建议/发送操作执行状态、错误                 | 多个 `busy` state/ref、组件 `error`/`message` state、`perform` 闭包                                     | Controller `operations.active`（按 key/token）与 `lastError`                                        | 独立操作可按 key 并行；重复同 key 请求合并；`busy`/错误文本由派生 Selector 计算        |
| Review API 变更事件订阅、重连/轮询/reset              | `useDocumentChangeSync` 独立 Hook + 回调/ref 拼装                                                       | Controller 持有 `createDocumentChangeSync`（注入 typed `review.request`/`review.subscribeChanges`） | 同一会话所有权处理事件、refresh、删除；React 只注入列表刷新/删除回调                   |
| 选择、缩放、弹窗、hover、滚动、评论输入草稿、DOM refs | React 组件/Hook                                                                                         | 保持 React/组件                                                                                     | 纯 UI 状态，不机械迁移                                                                 |
| 文档列表、目录树、协作指令、导出/偏好                 | `SpaceApp`、`useDocumentPreferences` 等                                                                 | 保持原模块                                                                                          | 不同生命周期，不纳入 Document Session Controller                                       |
| 评论/建议领域状态（投递、处理、冲突、版本）           | Review Kernel 响应事实                                                                                  | Review Kernel 仍是最终权威；Controller 仅缓存不可变快照                                             | 不在客户端复制领域转换规则                                                             |

## 3. Document Session Controller 职责与依赖边界

新增模块：

- `packages/review-ui/src/document-session-state.ts`：纯类型、状态转换、不变量校验、派生 Selector。
- `packages/review-ui/src/document-session-controller.ts`：`createDocumentSessionController`，负责会话/异步操作/保存循环/变更事件生命周期。

Controller 依赖白名单（由架构门禁强制）：

- `@cospace/adapter-contract`（仅类型）
- `@cospace/id`（默认 operationId 工厂，可注入测试）
- 同目录 `./document-session-state.ts`
- 同目录 `./document-change-sync.ts`（共享的 Review API 变更同步器）

Controller **不依赖**：React、ReactDOM、DOM/`window`/`document`、具体组件、Chrome Extension/DSH 运行时、SQLite/IndexedDB、Review Kernel 源码或存储实现。外部副作用只通过强类型 `ReviewApi['request']`、`ReviewApi['subscribeChanges']` 和按操作读取的窄环境端口 `DocumentSessionEnvironment`（当前 sessionId、发送/复制能力、`ConversationBridge`、剪贴板写入与复制提示格式化回调）完成。能力判断和翻译留在 React 桥接层；Controller 只消费解析好的布尔能力与抽象 `ConversationBridge` 方法。

公开接口：

```ts
getSnapshot(): DocumentSessionSnapshot
subscribe(listener: () => void): () => void
openDocument(docId: string | null): Promise<void>
reload(docId?: string): Promise<ReviewDocument | null>
startEditing(): boolean
updateDraft(content: string): void
saveDraft(options?: { showError?: boolean }): Promise<boolean>
switchToReview(): Promise<boolean>
discardEditDraftAndReload(): Promise<boolean>
keepEditDraft(): void
dismissEditSaveError(): void
settleSavedState(): void
decide(suggestionId, decision): Promise<unknown | null>
addComment(input): Promise<ReviewCommentResult | null>
deleteComment(commentId): Promise<boolean>
sendComments(mode?): Promise<unknown | null>
dismissError(): void
handleChangeEvent(event): Promise<void> | undefined
dispose(): void
```

Controller 不是全应用 Store：空间/目录树列表、标签页、主题、协作指令编辑、导出与偏好仍由各自模块所有。没有新增 Package、全局 Store、Event Bus 或工作流引擎。

## 4. 关键状态模型与状态转换

`DocumentSessionSnapshot` 是不可变、运行时冻结（`Object.freeze`）的只读快照，包含独立状态维度而非一个巨大枚举：

- 会话：`docId`、`sessionGeneration`、`loadRequestId`
- `load: DocumentLoadState`
  `idle | loading(docId) | ready(docId, document) | error(docId, error)`
- `draft: EditorDraftState`
  `closed | open`（`id`、`docId`、`baseVersion`、`baseContent`、`content`、`revision`、`save`、`remote`、`dismissedRemoteVersion`）
- `save: EditorSaveState`
  `status: idle | saving | saved | unsaved | error`、`operationId`、`submittedContent`、`error`
- `operations: { active: Record<operationKey, token> }`
- `lastError: SessionError | null`、`errorDismissed`

纯转换函数（状态模块直接单测）：`openDocumentState`、`beginDocumentLoad`、`acceptDocumentSnapshot`、`failDocumentLoad`、`markDocumentDeleted`、`acceptMutationSnapshot`、`startEditingState`、`updateDraftState`、`beginDraftSave`、`finishDraftSaveSuccess`、`finishDraftSaveFailure`、`settleSavedState`、`keepDraftOverRemote`、`resetDraftFromDocument`、`beginOperationState`、`finishOperationState`、`setSessionErrorState`、`dismissSessionErrorState` 等。

派生 Selector：`selectDocument`、`selectComments`、`selectSuggestions`、`selectCanEdit`、`selectEditing`、`selectEditDirty`、`selectEditSaveState`、`selectEditSaveError`、`selectRemoteVersion`、`selectEditingContent`、`selectBusy`、`selectError`、`selectRevision`。

`sessionStateViolations` / `assertSessionInvariants` 拒绝非法组合（例如：未加载文档却打开草稿、草稿所属文档与当前文档不同、`loading` 与活跃草稿矛盾、saving 缺少 operationId/submittedContent、非 saving 仍持 submittedContent、错误状态无错误、已关闭会话仍有活跃操作）。Controller 每次发布前执行不变量校验；非法转换不能被发布。

## 5. 异步操作生命周期与竞态处理

- **文档加载/切换**：每次打开/切换文档递增 `sessionGeneration`，每次读取递增 `loadRequestId`；响应只有在文档身份、代际、请求序列仍匹配时才可提交。旧请求同时通过 `AbortController` 取消（仅作资源优化，不作为正确性唯一保障）。
- **同文档刷新合并**：后发刷新覆盖先发请求的响应权限；先发请求在已过期时会等待同一会话最新的刷新结果（不把旧内容回写），避免“更新/添加操作后立即继续操作”读到过期快照。
- **revision 水位**：接受加载或变更响应时若 `document.revision` 为安全整数且小于当前文档 revision，则拒绝，防止旧刷新回退已确认状态；`version` 仅用于保存基础版本，`revision` 仅用于内容快照新旧比较，`treeRevision` 仅由共享变更同步处理目录树，三者不混用、不跨维度比较。
- **保存**：`runSaveLoop` 是唯一保存所有者；并发 `saveDraft()` 合并到同一 Promise，序列最多存在一个进行中的 `updateDocument`；保存响应必须仍匹配文档代际、文档 ID 和草稿草稿 ID 才能提交。保存期间编辑的新内容保留并在成功后续写。
- **操作去重**：`decide:<suggestionId>`、`comment.create`、`comment.delete:<commentId>`、`send` 按操作 key 记录进行中 Promise；同 key 重复触发返回现有 Promise，不重复调用 API。不同评论/建议可并行，不设全局串行锁。
- **操作归属**：所有异步完成前检查 disposed/文档代际/文档 ID/操作 token；切换文档、远端删除或 dispose 后旧结果全部忽略，不修改当前状态、不触发对旧文档的 reload。
- **dispose**：`disposed` 守卫阻止任何后续发布；清除自动保存计时器、取消在途读取、停止变更订阅、释放监听器与在途表。订阅在 dispose 后返回 no-op。
- **operationId**：
  - `decide`、`createComment`、`deleteComment` 按业务意图键（payload/目标）保存未决 operationId；传输失败/未知结果重试复用同一 ID；明确拒绝（`INVALID_INPUT`、`VERSION_CONFLICT`、`DECISION_CONFLICT`、`COMMENT_*` 等）视为新意图。
  - 保存草稿在 `save.operationId` 保留同一内容意图的 ID，传输失败重试复用；内容变化或明确拒绝后新意图换新 ID。
  - 发送的重复点击合并到同一在途请求；`unknown` 状态不自动重发，下一次用户显式操作生成新的 operationId（符合 Phase 3 `prepareCommentSend` 的“unknown 只能由显式用户动作以新 operation ID 重试”语义）。
  - 客户端取消/Abort 仅表示本地取消，不据此推断服务端事务回滚。

## 6. 本地草稿与远端数据同步策略

- 草稿打开后，以 `{baseVersion, baseContent}` 对应保存基线；`content` 是编辑器持续上报的最新内容；`dirty` 由 `content !== baseContent` 派生，不单独持久化布尔标志。
- 远端刷新与任意已发布文档快照都走同一个 `reconcileDraft`：
  - 草稿未打开：直接更新权威快照。
  - 草稿打开且干净（非保存中）：采纳新的 `baseVersion/baseContent/content`，清远端冲突。
  - 草稿脏：保留本地 `content`；若远端版本不是已忽略版本，记录 `remote: {version, content}`，用户可选择 `keepEditDraft`（记录忽略版本）或 `discardEditDraftAndReload`（按权威快照重置草稿）。
  - 保存进行中收到自己刚保存内容的远端回显（`remote.content === save.submittedContent`）：不误报远端冲突。
- 保存成功：更新 `baseVersion/baseContent` 为新版本并把当前内容与提交内容比较；保存期间的新编辑仍是 dirty，保存循环继续写下一版本；随后触发刷新获取新 revision/comments/suggestions。
- 保存失败：草稿 `content`、草稿 ID、基础版本均保留，`save.status='error'`；仅显式保存（`showError`）把错误暴露给编辑错误对话框；自动保存失败不丢草稿也不会自动无限重试。
- 文档切换、远端删除、dispose 会关闭旧草稿，旧保存响应因草稿 ID/代际不匹配被忽略。
- 不引入 OT/CRDT 或自动合并；保留现有“保留我的/加载最新”产品交互。

## 7. API 响应与变更事件处理

- 使用 Phase 1 的 `ReviewApi` 契约及 `createReviewApi` 验证后的请求/响应；`decide` 返回的权威 `document` 仅在 revision 不回退时直接发布（`acceptMutationSnapshot`），否则触发重新读取；旧宿主不返回 snapshot 时回退 `reload`。
- 控制器通过共享 `createDocumentChangeSync` 消费 `ready` / `reset` / `changed` / `tree.changed`：
  - `ready`/`reset`：重新读取 summaries 与 tree snapshot 并刷新列表；重连/重置后恢复同步；
  - `changed`：按事件 revision 与当前文档 revision 水位判断是否需要 reload；重复事件/已应用 revision 不再 reload；
  - `tree.changed`：刷新目录树快照与列表；当前文档是否刷新仍由列表/摘要中的 revision 决定；
  - 不接受事件流暗含顺序/连续 cursor/exactly-once 的假设；未知或畸形事件由既有 `createReviewApi` 校验拦截；
  - 隐藏页面/连接状态/回退轮询/合并短时间刷新由既有 `createDocumentChangeSync` 处理，Controller 只是把 typed Review API request/subscribeChanges 注入并负责当前文档 reload；
  - `onDeleted` 使当前文档进入 `DOCUMENT_NOT_FOUND` 错误态、递增代际、关闭草稿并清空在途操作，然后通知宿主列表回调；列表刷新回调仍由页面/宿主提供。
- 变更事件与本地保存/决定响应的重复更新通过 revision 水位和重新读取合并避免；API 响应不直接重新实现 Kernel 发送/处理状态转换。

## 8. React 调用方迁移

- 删除旧 `use-document-session.ts`、`use-document-editing.ts`、`use-comment-sending.ts`、`use-document-change-sync.ts`。
- `use-space-review.ts` 重写为轻量订阅桥接：每个挂载挂载创建 Controller，内部 `SessionStore` 实现 `subscribe/getSnapshot`，通过 React 19 `useSyncExternalStore` 订阅；Strict Mode 下清理旧 Controller 并重新创建，订阅/释放正确；文档 ID 变化调用 `openDocument`；卸载 `dispose`。
- React 只保留 UI 状态：`active`/`activeComment`、评论输入草稿、selection、zoom、message、DOM refs、滚动位置、编辑器实例。招标/加载/保存/错误展示的派生值来自 Controller 快照 Selector。
- `SpaceApp` 与 `SpaceSidebar` 都通过同一个 `useSpaceReview` 入口挂载，并传入 `changeSync: true`（页面另传 `onListRefresh`、删除回调、hidden 行为）；不再各自调用 `useDocumentChangeSync`。
- `MarkdownEditor` 的编辑回调传递最新 Markdown 内容，使保存/自动保存以 Controller 草稿内容为准；`editorRef` 仍由 UI 桥接持有（编辑器实例不是业务状态）。
- 预设的 `autoEditDocId` 仅自动进入一次编辑模式，语义保持不变；选择/缩放/弹窗等纯 UI 行为保持原组件实现。
- 可导出类型 `ReviewSendAdapter` 移到 `space-adapter.ts`，`SpaceReviewAdapter` 增加可选 `reviewApi`/hidden 能力，不改变 DSH/Chrome Extension 装配契约。`ReviewController` 类型仍由 `useSpaceReview` 的返回类型提供，组件 API 保持兼容。

## 9. 删除的重复业务状态与历史路径

- 删除 4 个旧 Hook、共 707 行：`use-document-session.ts` 121 行、`use-document-editing.ts` 336 行、`use-comment-sending.ts` 147 行、`use-document-change-sync.ts` 103 行。
- 删除重复状态：`doc`/`comments` 的独立 React state、`EditSession` ref 与六个编辑状态 state、`sendingRef`、`busyRef`、`revisionRef`、`editSessionRef`、`editingRef`、`activeDocIdRef` 都已移除；不再有 `setDoc`/`setComments` 外部写入路径。
- `use-space-review.ts` 从 295 行变为 510 行，但其内容只有 React UI 桥接与派生渲染，不含第二套业务状态；原 Hook 中的业务编排全部迁入 Controller/state。
- 测试辅助保持单一 `test/support/review-session-fixture.ts`；未保留废弃 Hook 的兼容层或并行实现。

## 10. 新增架构约束、门禁及负向测试

新增 `scripts/lib/document-session-architecture.mts` 并接入 `scripts/verify-adapter-boundaries.mts`（`npm run verify:architecture` / `npm run precheck`）：

- Controller 与 state 模块的**静态导入白名单**（AST/`moduleDependencies`，不依赖变量命名猜测模块边界）：拒绝 React、storage、kernel、host runtime 等任何不在白名单内的依赖。
- **宿主全局访问检测**：用 TypeScript AST 收集本地声明，拒绝 Controller/state 中解析到 `window`/`document`/`navigator`/`localStorage`/`indexedDB`/`chrome`/DOM 类型的未声明标识符；本地声明的同名变量不误报。
- 必需约束：必须经由 `createDocumentChangeSync` 消费共享变更同步、必须通过 typed `review.request`、必须存在 `review.subscribeChanges` 变更入口、必须导出不变量校验函数。
- TypeScript `readonly` + 运行时 `Object.freeze`（快照与文档、数组）；深度冻结避免历史网路对象被 UI 原地改写。

负向测试 `test/document-session-architecture.test.ts` 验证：真实模块通过；注入 React / SQLite / IndexedDB / Review Kernel 内部 / host runtime 导入会被拒绝；注入 `window.document`/`chrome` 全局访问被拒绝；本地同名声明不被误报；TypeScript `@ts-expect-error` 证明快照赋值在编译期被拒绝，运行时赋值抛 `TypeError`。

行为负向回归测试（不使用简单源码正则声称约束成立）：

- `test/document-session-controller.test.ts`（21 项）：A→B 最后完成 A、A→B→A 第一轮 A 最后完成、同文档刷新乱序、保存中继续编辑、保存期间远端更新、保存失败草稿保留、保存成功旧刷新不能回退、切换后旧保存/评论/决定响应被忽略、dispose 后 load/save 结果不发布、重复保存/决定/发送合并、不确定结果复用 operationId、明确拒绝新 operationId、发送 unknown 不误报失败且不自动重试、删除文档/远端删除、变更事件重复/新 revision/reset/tree.changed/解除订阅等。
- `test/document-session-state.test.ts`（7 项）：契约不变量拒绝非法组合、Selector 派生、草稿保护、保存状态与远端回显、只读快照冻结。
- `test/document-session-host-integration.test.ts`（1 项）：真实 `ReviewKernel` + Host API + `createReviewApi` + `createDocumentChangeSync`，两个 Controller 模拟页面与 Sidebar，多界面覆盖创建、打开、编辑保存、评论创建/删除、Agent 提交建议与接受、版本冲突草稿保护、发送并观察 sent、删除文档、关闭后重开。
- `test/document-session-react.test.ts`（1 项，Chromium）：React Strict Mode 下只保留一个订阅、用户发送只提交一次、卸载释放订阅。
- 现有 `test/space-review-send.test.ts`、`space-review-document-switch.test.ts` 等浏览器回归继续通过；`test/document-change-sync-surfaces.test.ts` 更新源码断言，验证页面与 Sidebar 都将 `changeSync` 交给同一 Controller。

## 11. DSH 与 Chrome Extension 集成验证

- `npm run build:browser-extension`：通过，生成共享 review-ui/Service Worker bundle 及 `apps/browser-extension/dist/cospace-browser-extension.zip`。
- `npm run build:dsh`：通过，生成 `adapters/dsh/client.js`、`adapters/dsh/dist/index.js` 与 market 索引。
- `npm run test:companion`：通过（Rust Companion 测试套件全部通过；输出末尾各 crate `0 failed`）。
- 完整 `npm run check` 包含 DSH、Chrome Extension、transport HTTP/MCP、Review API、storage 等全部 Node 测试并通过。
- 双界面真实内核集成测试（上述 `document-session-host-integration`）通过；它不使用 Mock Review API，验证两个 Controller 共享真实 Kernel、Host API 与变更事件后的状态一致性。
- 真实浏览器 Companion E2E（首轮）：本机仅有 branded Google Chrome 时在 `environment.setup` 等待 bridge socket 超时。返修阶段已找到 Playwright 缓存的 Chrome for Testing 并重新执行通过，详见第 0A.2 节。

## 12. 实际执行命令与结果

- `npm run typecheck`：通过（含根项目与 review-core tsconfig）。
- `npm run lint`：通过。
- `npm run format:check`：通过。
- `npm run check:scope -- review-ui`：140 tests，0 fail。
- `npm run check:case -- test/document-session-state.test.ts`：7 pass。
- `npm run check:case -- test/document-session-controller.test.ts`：21 pass。
- `npm run check:case -- test/document-session-architecture.test.ts`：4 pass。
- `npm run check:case -- test/document-session-host-integration.test.ts`：1 pass。
- `npm run check:case -- test/document-session-react.test.ts`：1 pass（Chromium）。
- `npm run check:case -- test/space-review-send.test.ts`：4 pass（Chromium）。
- `npm run check:case -- test/space-review-document-switch.test.ts`：1 pass（Chromium）。
- `npm run check:scope -- review-api-architecture` 等架构测试包含于完整检查，通过。
- `npm run precheck`：通过（Agents、popup tokens、locales、site base、companion codes、node floor、`verify:architecture`）。
- `npm run verify:architecture`：通过。
- `npm run check`：**通过，退出码 0**；643 tests，636 pass，0 fail，7 skipped（环境条件跳过），以及 install-commands/check-copy 通过。
  - 注：在本会话默认 workspace-write 沙箱下，`test/acceptance.test.ts` 因 `ps` 系统调用被沙箱拒绝表现为 blocked，`test/npm-prefer-online.test.ts` 的 `npm pack` 测试临时目录写入失败；在 danger-full-access（仅放宽执行环境，不修改仓库）下这两个测试单独复跑均通过，最终完整检查在同一宽松环境退出 0，无源码相关失败。
- `npm run check:coverage`：通过，退出码 0；643 tests / 636 pass / 0 fail / 7 skipped；既有分支覆盖率门槛全部满足：review-core 87.82%（floor 81.70%）、storage-indexeddb 82.18%（floor 80.80%）、storage-sqlite 74.21%（floor 73.80%）、transport-http 68.30%（floor 62.70%）、transport-mcp 78.54%（floor 74.20%）。
- `npm run e2e:companion`（COSPACE_E2E_CHROME=本机 Google Chrome）：失败于 environment.setup/bridge socket timeout，缺少 Chrome for Testing 可加载 unpacked extension 的环境，详见第 11 节。

## 13. 代码规模、模块数量与复杂度变化

- `packages/review-ui/src` TS/TSX 模块数：45 → 43（删除 4 个旧 Hook，新增 2 个模块）。
- `packages/review-ui/src` TS/TSX 代码行数：10720 → 11732（+1012，+9.4%）。
  - 删除旧 Hook：707 行。
  - 新增 `document-session-controller.ts` 831 行、`document-session-state.ts` 682 行（合计 1513 行，含类型/转换/不变量/注释）。
  - 重写 `use-space-review.ts`：295 → 510 行（+215，React 订阅桥接）。
- 新增测试：`test/document-session-*.test.ts` 5 个文件共 1706 行、34 个测试用例，另新增 fixture 147 行与架构门禁库 155 行。
- 没有新增依赖、Package、全局 Store 或持久化结构。复杂度增加是显式的：用 2 个职责单一模块和冻结快照替换了 4 个互相引用的 Hook/多个可变 ref；状态维度保持独立，未构造笛卡尔积或巨大状态机。

## 14. 剩余风险与明确未处理的问题

1. 真实浏览器 Extension + Companion E2E 在当前机器因缺少 Chrome for Testing 未完成；DSH 的完整实际进程内自动化入口与 Extension 的 unit/contract tests 通过，live 浏览器端到端仍有环境待验证风险。
2. `npm run check:coverage` 的最终结果见第 12 节（实际执行输出）；未修改覆盖率阈值或既有基线。
3. 目录树（folder 树、`treeRevision`、树冲突重试）仍由 `SpaceApp` 现有列表/树模块所有，不在 Document Session Controller 范围；既有目录树/kernel 测试仍通过，未为本阶段引入新的跨树状态。
4. 远端文档删除现在通过 Controller 进入 `DOCUMENT_NOT_FOUND` 错误态而不是静默保留旧内容；页面仍可利用 `onDocumentDeleted` 导航回首页，Sidebar 显示错误，这是产品既有语义的显式化。
5. 保留现有产品语义：不做 OT/CRDT 自动合并；草稿远端冲突依靠“保留我的/加载最新”交互；发送 `unknown` 不做自动重试。
6. 变更事件不假设可靠顺序/连续 cursor/exactly-once；如果宿主省略 `revision` 字段，仍依赖 summaries/tree 刷新与请求序列，这与既有契约一致。

## 15. 分支与 Commit

- 分支：`feat/phase-4-document-session-governance`
- 基线：`df0202f3cee190c3ffc8a6f6cd4b3a4e1ad21fd3`（main，Phase 3）
- 实现提交：`a50ee1f` `feat(review-ui): add Phase 4 document session controller`
- 本报告提交：紧随实现提交的 docs 提交（最新 HEAD 以 `git log --oneline -1` 为准）
