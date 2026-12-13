# 审计修复与验收计划

> **历史归档。** 归档于 2026-12-13。保留原批次、门禁和验收记录。文中的待办反映当时状态，后续进展见[归档索引](README.md#审计与处置记录)。

- **审计报告**：[architecture-audit-2026-12-12.md](architecture-audit-2026-12-12.md)，基线 `859f165`
- **核对日期**：2026-12-13，核对基线 `771ea72`（`dev`，比审计基线多一次扩展打包修复）
- **核对方式**：源码定位 + 隔离实验（内存 SQLite、fake-indexeddb、模拟宿主、真实扩展构建）+ CI 运行日志 + `git archive` 干净副本
- **范围**：15 项发现逐条复核；不在本次范围内的是第三方依赖安全评估、线上制品与真实商店包

## 一、结论摘要

15 项发现全部复核**成立**，无一项误报。其中 **E1 已被 `771ea72` 修复并通过验证**，但修复留下四处边界缺口。核对还暴露 9 项报告未列的问题（第九节），其中 “Rust 待回复表覆盖” 与 “备份可导出但不可恢复” 两项与 P1 同级，建议并入对应批次而不是另开计划。

| 编号 | 报告 | 核对结论 | 处置建议 |
|---|---|---|---|
| A1 | P1 | 成立（另：备份不可恢复） | 维持 P1，Wave 1 |
| A2 | P1 | 成立（触发比报告更容易） | 维持 P1，止血提前到 Wave 1，完整方案 Wave 4 |
| A3 | P1 | 成立（闸门位置与报告不同） | 维持 P1，Wave 2 |
| A4 | P1 | 成立（比报告更严重） | 维持 P1，Wave 3（可与 Wave 1 并行） |
| A5 | P2 | 成立 | 与 A1 合并为一次契约变更 |
| A6 | P2 | 成立（写路径比报告严重） | Wave 6，先测后改 |
| A7 | P2 | 部分成立（行号与 `check:copy` 有误） | Wave 5 |
| A8 | P3 | 成立 | Wave 6，排在 A6 之后 |
| E1 | P1 | **已修复**，残余缺口 | Wave 5 收口 |
| E2 | P2 | 成立（机制是 npm `precheck`） | Wave 5 |
| E3 | P2 | 成立（公共出口已存在） | Wave 6 |
| E4 | P2 | 成立（范围比报告更广） | Wave 6 |
| E5 | P2 | 成立（`build-client` 并发 5/5 失败） | Wave 6 |
| E6 | P2 | 成立（漏项更多） | Wave 5 |
| E7 | P3 | 成立（数值精确复现） | Wave 5，与 E1 校验同批 |

**对报告的 8 处事实修正**（细节见第三节）：

1. **A3 的闸门不在 Host API**：`findSend` 只用于复用 `sessionId`，真正决定是否 prompt 的是 `host-api:125` 读到的 `prepared.replay`，而它由内核在**事务外**的 `findSend` 决定（`kernel.ts:340`）。根因是 `replay:false` 被当作业务结果持久化。
2. **A2 不需要删除就能触发**：IndexedDB 对请求与结果各存一份正文，单篇 200 KB 文档约 **84 次编辑**即超 32 MiB，活动文档一直只有 1 篇。报告给的“创建→删除”只是更容易复现的写法。
3. **A4 比报告严重**：三条行通道里，MCP stdio 与 Host 本地 socket 的**入站行完全没有长度上限**；`MAX_BRIDGE_MESSAGE`（900 KiB）检查的是解析后重编码的**出站**消息。写方向也没有期限，且 `write_native` 持有全局 stdout 锁。Native Messaging 帧通道（`host.rs:442-451`）是正确实现，不能一并改坏。
4. **A5 另有同族偏差**：`dispatchReviewApi('createDocument')` 不补 `baseTreeRevision`，SQLite 接受、IndexedDB 抛 `TREE_CONFLICT`（`review-api.ts:62-70`）。同一根因：契约测试只测存储、不测内核语义跑双后端。
5. **A6 的写路径是 3 次全量解析**，不是 2 次；一次宿主发送是 **9 次解析 + 2 次整行重写 + 3 次全量深拷贝**，500 篇时端到端约 102 ms，比编辑更早越过人可感知阈值。
6. **A7 的 `ci.yml:72` 只是扩展构建**，Rust 在独立 job；`check:copy` 的版本提示是 `console.warn`，永不失败，且干净检出下不产生该提示（依赖 gitignore 的下载目录）。
7. **A8 的三个行为测试全部缺失**（切换文档保存返回、外部变更与草稿并存、重复点击发送），且 `reload()` 与 `editSessionRef` 互相写入，是拆分的真实阻碍。
8. **E3 的“公开类型出口”已经存在**（`packages/review-core/index.ts:39` `export type * from './src/model.ts'`）；问题在消费者用了私有源码路径，不在缺少导出。

## 二、核对基线与环境

| 项 | 记录 |
|---|---|
| 代码差异 | `859f165..771ea72` 仅 `apps/browser-extension/scripts/package.mts` +19 与审计文档；A1–E7 涉及的产品代码未变 |
| CI | `dev` 在 `771ea72` 的 CI 通过（run 48972483946，1m48s） |
| 依赖 | 本机 `node_modules` 为 `--omit=dev` 的部分安装（缺 `typescript`、`eslint`、`prettier`、`@types/*`、`fflate`，且缺 `@cospace/id` 链接）。核对时补齐了 `@cospace/id` 链接与 `fflate@0.8.4`，未改 `package.json`/`package-lock.json` |
| 内核测试 | `npm run check:kernel` 16/16 通过 |
| 根测试 | `node --test test/*.test.ts` 344 项，补齐 `fflate` 后全部通过；此前的 1 项失败是缺模块，不是产品缺陷 |
| 未执行 | 本机未跑完整 `npm run check`（缺 devDependencies），因此类型/lint/格式结论以 CI 与干净副本为准 |

**一处自我更正**：本文初稿曾把“干净检出缺 `adapters/dsh/client.js` 会导致 `npm run check` 失败”记为缺陷。CI 日志显示 `npm run check` 会先触发 npm 的 `precheck` 生命周期（含 `build:client`），因此不是缺陷——但这正是 E2 的机制：**检查过程会先改写受跟踪文件，再声称文件正确**。

## 三、逐条核对

### A1 · 浏览器目录改动会永久丢弃解析失败的文档

- **核对**：成立。`packages/storage-indexeddb/index.ts:534-546` 仍是 `getAll → canonical → filter(null) → clear → put`；`listDocuments`/`readTree`/`readDocument` 同样静默过滤。
- **复现**：注入 `{id:'broken-no-title', body}` 与“缺 comments/suggestions”两种行后，任意一次成功的目录写（新建、建文件夹、移动、删除都算）之后，原始导出里这两行消失，`onCommit` 没有 deleted 记录。`canonical` 对未知评论状态（如 `'open'`）整篇判废，因此跨版本枚举漂移就足以触发。
- **补充**：`restoreBackupText` 经 `validateBackup`（`index.ts:190-221`）对坏行返回 `INVALID_INPUT`，所以“原始导出”救不回坏行——报告的“保留原始导出路径”只完成一半。
- **修复**：写入前校验（复用 `validateBackup` 的 folder 父引用/环/doc parent 算法）；在 `mutate` 之前 `fail('UNSUPPORTED_SCHEMA')`，`clear` 就不会执行；备份导入保留 canonical 失败行并回报 `preserved`；因为保留行会阻塞写入，同一批必须提供**显式清理入口**（先导出、再确认、只删无法解析的行）。错误码复用 `UNSUPPORTED_SCHEMA`，避免为新增码改动 Rust 的错误码契约。细节见 [audit-wave-0-1-implementation.md](audit-wave-0-1-implementation.md)。
- **验收**：① 三种坏行 × 五种目录操作 → 四仓库字节不变、`treeRevision` 不变、无 commit 事件、错误码稳定；② 正常库全绿且事件递进不变；③ 坏行在原始导出中仍存在；④ abort 后重开库与操作前一致；⑤ SQLite 同语义（它已在读时 `UNSUPPORTED_SCHEMA`，断言只读不写）。
- **工作量**：M（fail-closed 子集 0.5–1d；按差异写入另算，见 A6）。

### A2 · 操作历史保留已删正文，可能耗尽浏览器备份额度

- **核对**：成立。IndexedDB 以完整请求 JSON 作 fingerprint 并保存结果（`index.ts:562`、`:466`），SQLite 请求取摘要、结果完整保存（`review-storage.ts:32`、`:344`）；两端都没有任何 `operations` 清理（全仓无 delete/prune）；导出在 `JSON.stringify` + `TextEncoder.encode` 之后才检查 32 MiB（`index.ts:358`）。
- **复现**：90 次“创建+删除”后活动文档 0，`operations` 36,039,103 B，导出 `RESULT_TOO_LARGE`；只清空 `operations` 后同一份数据导出 212 B。单篇 200 KB 反复编辑，第 84 次即超限，全程只有 1 篇活文档。
- **补充**：旧 `space-repository.ts:528-530` 曾按文档删历史，内核迁移（`review-storage.ts` 聚合状态）丢掉了这条语义；迁移还让旧表与内核表各存一份正文。
- **修复**（分三级，不可跳级）：
  - **止血（S）**：导出前用游标逐条估价，不构造全量字符串；超限时错误 details 带 `estimatedBytes`，文案指向“分块导出”；文档说明历史留存范围。
  - **语义（M，需契约升版；已定：墓碑 + 最小记录永久保留）**：IndexedDB fingerprint 改摘要（旧行惰性升级）；删除文档时同事务清除其操作结果，留墓碑 `{id, digest, docId, expiredAt}`，旧 ID 重放返回 `OPERATION_EXPIRED` 而不是新写入。
  - **完整（L）**：备份格式 v2 分块（逐片摘要 + 总清单），读取兼容 v1；空库单事务恢复；可重试迁移；UI 改为多文件下载。
- **验收**：① 空库导出/恢复；② 40 MiB 单篇分块导出并逐字节恢复；③ v1 旧备份可读，超限有明确错误；④ 恢复后同 ID 重试返回原文档、计数不变；⑤ 同 ID 不同输入 `OPERATION_ID_CONFLICT`；⑥ 删除级联后导出不含该正文、墓碑返回 `OPERATION_EXPIRED`；⑦ 90 篇场景不再 `RESULT_TOO_LARGE`；⑧ 分片缺失/篡改 → `BACKUP_INCOMPLETE` 且目标库为空；⑨ 上述 ④–⑥ 双后端同名跑。
- **工作量**：止血 S；语义 M；完整 L（跨 5 个包 + 备份协议）。

### A3 · 写入去重没有覆盖宿主发送

- **核对**：成立，机制与报告不同。`host-api:92` 的 `findSend` 只取 `sessionId`；闸门是 `:125` 的 `prepared.replay`。内核 `prepareSend` 在事务前读 `prior`（`kernel.ts:340`），而 `prepareCommentSend` 返回 `replay:false`（`comments.ts:376`）被存储当业务结果持久化，重放时原样返回 `false`。
- **复现**：`Promise.all` 两次同 `operationId` → prompt 2 次，两响应 `sent`，revision 3/4，库中结果 `{replay:false,…}`。顺序重试 prompt 仍 1 次；并发无 `sessionId` 时是 1 次 prompt + `OPERATION_ID_CONFLICT` + 一个收不到消息的新会话。
- **补充**：`unknown` 状态没有回到 `pending` 的入口，且 `canEdit=false`，用户实际只能删评论。已定：Wave 2 增加显式“重新发送”（用户确认后以新 operationId 重发，旧记录保留）。
- **修复**：`transactDocument` 增加可选出参 `outcome?: { replayed: boolean }`，由存储的重放分支置位；`comments.ts` 两处返回值删掉 `replay`；`kernel.ts:339-349` 改用 `outcome.replayed`，`findSend` 只保留实时状态；Host API 无需改。建议加 `Map<operationId, Promise>` 做同进程 in-flight 合并，消掉并发建两个会话。
- **验收**：① 并发同 ID → prompt 1 次、revision 只 +2、持久化结果不含 `replay`；② 顺序重试 prompt 不增；③ 会话创建竞争 resolve 1 次；④ 宿主已接收但落盘失败 → `unknown` 且同 ID 重试不重发；⑤ 重启后 `recoverInterruptedSends` → `unknown`，重试 0 prompt；⑥ 双后端断言 `outcome.replayed`。
- **工作量**：核心 S（约 40 行）；含全部验收 M（0.5–1d）。

### A4 · Rust 消息上限和超时未覆盖整个读取过程

- **核对**：成立且更严重。`mcp/mod.rs:105` 用 `lines()`；`host.rs:667` 与 `bridge.rs:119` 先 `read_line` 再检查；入站行**无任何上限**。`MAX_BRIDGE_MESSAGE`（900 KiB）检查的是 `compact(&message)` 的出站结果。60 秒只包住 `recv_timeout`（`host.rs:767`），超时后 `break` 关闭整条连接，且按 `id` 删除可能删掉别的连接的条目。
- **补充**：① `write_native`/`write_line` 无写期限，`write_native` 持全局 stdout 锁，浏览器不读时会级联阻塞所有客户端；② 待回复表检查与插入分两次加锁，`insert` 静默覆盖同 ID 旧条目，导致旧请求 60 秒空等、浏览器回复被丢弃；③ 连接数与在途数无上限；④ `bridge.rs:121` 把读超时映射成 `INVALID_RESPONSE`，与同文件 `:55-58` 承诺的 `EXTENSION_OFFLINE` 矛盾。
- **修复**：新增共享 `framing.rs`（`read_line_bounded`：`take(limit+1)` 超限即返回并关闭连接），三条通道统一调用；常量表 `MAX_MCP_LINE_BYTES`、`MAX_BRIDGE_LINE_BYTES`、`MAX_PENDING_REPLIES`、`MAX_BRIDGE_CLIENTS`、读写期限；`reserve_reply` 把“就绪/容量/重复/插入”合成一个临界区；超时清理改按 owner；`bridge.rs` 区分超时与坏帧。保留 Native Messaging 帧通道现状。
- **验收**：`limit±1` 边界（三条通道）、超限连接关闭、慢速滴字节在期限内断开、重复 ID 并发只转发一条、断连后 pending 归零且线程数回落、写阻塞不拖累其他客户端、100 轮后 RSS/线程有界；期限常量可注入以免用例跑分钟级。
- **工作量**：M（0.5–1d 实现 + 0.5–1d 测试），成本主要在跨平台期限能力与测试可见性。

### A5 · 文档级协作说明的生命周期不一致

- **核对**：成立。内核 `kernel.ts:492` 仅 `if (tree.instructions)` 时清理；SQLite 把完整 `KernelState` 交给回调，清理生效；IndexedDB 的树对象没有该字段（`index.ts:538-542`），说明单独存 meta，从不清理。
- **复现**：删除文档后 SQLite `readInstructions` 返回 null，IndexedDB 仍返回 v1 内容；`saveInstructions` 对不存在文档两端都静默接受并留下孤儿键。
- **修复**：IndexedDB `transactTree` 用前后差集 `meta.delete('instructions:doc:'+id)`（键前缀是 `instructions:doc:`，内核用的是 `doc:`）；SQLite 同样在存储层做差集，使不变量不依赖内核；契约注释写明“删除文档必须同事务删除其文档级说明”；`saveInstructions` 对不存在文档统一 `DOCUMENT_NOT_FOUND`。
- **验收**：① 删除后两端均查不到；② 其他文档与全局说明不变；③ meta 中无残留键；④ 导出不含该说明；⑤ 删除失败（修订冲突、评论占用）时说明保留；⑥ 保存到不存在文档被拒；⑦ 删除重放不二次清理。
- **工作量**：S（0.3–0.5d）；与 A1 同窗口，建议合并。

### A6 · 全量快照使单篇编辑成本随整个空间增长

- **核对**：成立。`review_kernel_state` 单行 JSON（`kernel-state.ts:27`），`#state()` 全量 `JSON.parse` + `isKernelState` 全量校验（`review-storage.ts:288-300`）。
- **实测**（Linux x86_64 / Node 24.23，内存库，16 KiB/篇）：10 篇读 0.14 ms、写 0.48 ms；100 篇 1.06 / 4.98 ms；500 篇 6.14 / **29.97 ms**。与报告同形（10→500 读 43×、写 62×），绝对值高 1.6–2.6×。
- **补充**：单篇写是 **3 次全量解析**（`before` 读、事务内读、`after` 读）+ 1 次整行序列化；500 篇一次写解析 25.1 MB、序列化 8.38 MB。一次 `sendComments` 是 9 次解析 + 2 次重写 + 3 次深拷贝，端到端 102 ms。`transactTree` 的 O(D×N) 节点查找 500 篇仅 0.78 ms，不是主因。750 篇时单次写阻塞事件循环 52 ms，2000 篇 137 ms。
- **修复**：阶段 1（不改格式）：去掉 `before`/`after` 重复读取（3 次解析降为 1 次）、实例内缓存已解析状态并以 `PRAGMA data_version` 失效、`Map` 索引文档与发送、删掉 host 与 kernel 重复的 `findSend`。阶段 2（分表）触发条件：实盘 payload > 16 MiB，或阶段 1 后写 P95 > 30 ms，或需要多读者。
- **验收**：解析次数断言（500 篇下 `transactDocument`/`transactTree` ≤ 1 次全量解析）；500 篇读 P95 ≤ 8 ms、写 ≤ 15 ms、发送 ≤ 40 ms；固定 500 篇放大正文时写耗时满足 `a + b·总字节` 且 `b` 不随篇数增长；分表迁移幂等、留可验证备份、双后端契约全绿。
- **工作量**：阶段 1 S–M（1–2d）；阶段 2 L（1–2 周）。

### A7 · 契约测试覆盖良好，发布组合仍有验证缺口

- **核对**：部分成立。`ci.yml:72` 是扩展构建，Rust 在独立 `companion` job（`:86-106`）；`smoke-mcp` 确实用旧 Node 实现，且脚本自答帧却打印“extension reply: passed”；`check:copy` 是 `console.warn`，永不失败，干净检出无该目录。
- **补充**：全仓无 Playwright/Puppeteer；唯一的浏览器自动化是 `test/markdown-editor-refresh.test.ts` 用本机 Chrome 加载单页 bundle，不装扩展；Rust 的 27 个测试全在 Linux 跑，`cli.rs` 6 个用例中 4 个 `#[cfg(unix)]`；`install.rs:26` 的商店 ID 列表为空。
- **修复**：新增 `e2e-companion.yml`（临时 HOME + `--load-extension` + CDP），覆盖“安装 → 协商 → 创建 → 接受建议 → 回读 → 离线编辑 → 重连”，复用 manifest `key` 派生的固定扩展 ID；把 `smoke-mcp` 输出改为“reference (Node) host smoke passed”。
- **验收**：去掉 `nativeMessaging` 权限、换错扩展 ID、改 `BRIDGE_PROTOCOL_VERSION`、删包内被引用资源，四种破坏各自让 e2e 或打包失败。
- **工作量**：M（workflow + 驱动约 150 行），flaky 治理是主要成本。

### A8 · 共享 UI 与兼容代码的维护边界

- **核对**：成立。`SpaceApp.tsx` 恰 4,676 行；`useSpaceReview` 616 行、17 个 `useState`、返回 52+ 字段，还负责加载/重载与评论增删（报告漏了这两块）。
- **补充**：三个行为测试全部缺失；`reload()` 读写 `editSessionRef`，而 `persistEdit` 保存后又 `reload()`，形成双向依赖，是拆分的真实阻碍；4 个测试对 `SpaceApp.tsx` 源码做正则断言，移动代码会先弄坏它们；`collaboration-store.ts` 是无人引用的孤儿文件。
- **修复**：先补三个行为测试 → 抽 `useDocumentSession`（基座）→ `useDocumentEditing` → `useCommentSending`；`ReviewController` 字段与 `REVIEW_API_METHODS` 不变；`busy` 改为各 slice 独立再由组合层聚合。
- **验收**：编辑中切换文档时 `updateDocument` 恰好 1 次且先于新 `readDocument`；脏草稿 + 外部变更不覆盖草稿并能选择保留/放弃；连击发送 prompt 计数为 1；`SpaceApp.tsx` ≤ 3500 行、每个新 hook ≤ 400 行、metafile 无环。
- **工作量**：补测试 S–M；拆三个 slice M（2–4d）。

### E1 · 商店 ZIP 遗漏弹窗主题依赖（已修复）

- **核对**：**已修复并验证**。`package.mts:22-28` 解析两页 `href|src`，`:47-51` 与白名单取并集，`:55-61` 剥离开发 key。
- **实测**：重新构建后 ZIP 16 个文件、`popup-tokens.css` 在内、两页每个本地引用均可解析、manifest 无 `key`、无 `.map/.ts/.mts`、两次构建 sha256 一致（`b0de2497…`）；`ui.css` 使用的 12 个 `--cospace-*` 全部有定义。
- **残余缺口**：① `../` 引用会被打进入口名（实测 `../shared/escape.css` 进入 ZIP，zip-slip）；② `#anchor`、`mailto:`、`//host/x` 会让打包硬失败；③ 只扫 HTML，扫不到 JS/CSS 里的资源（正是 E7 的失败模式）；④ 发布工作流仍不校验页面引用。
- **修复**：打包时拒绝 `..`、过滤 `#`/非 http scheme；加 deny 列表（`*.map`、`*.ts(x)`）；发布 step 解压后跑同一套引用断言。
- **验收**：`..` 引用必失败；锚点/外链不再让打包失败；删包内任一被引用文件必失败；发布包与本地包同 hash。
- **工作量**：S（0.5d）。

### E2 · 生成与验证需要分开

- **核对**：成立。机制是 npm 的 `precheck`：`npm run check` 先执行 `generate:locales`、`generate:agents`、`generate:popup-tokens` 再检查，CI 之后没有 `git diff --exit-code`。
- **复现**：在 `popup-tokens.css` 末尾加注释 → `check:popup-tokens` 失败；按 precheck 顺序生成后再检查 → 通过；`git diff --exit-code` 能抓住。`check:locales` 本身**不校验** `chrome-message-map.json`（全文件 0 次引用）。
- **补充**：发布工作流先 `check`（会重写派生文件）再打包再打 tag，若提交里派生文件过期，tag 上的树无法重建出所发布的 ZIP。
- **修复**：CI 在 `npm run check` 之后对 5 个派生文件跑白名单 `git diff --exit-code`；`check:locales` 补映射比对；`precheck` 去掉三个 `generate:*`，另设开发者用的 `generate`；发布流水线在打包前加同一断言。
- **验收**：改 token/agent/语言 key 而不更新派生文件 → CI 必失败；只改文案值不要求失败；连续两遍生成无 diff；只有未跟踪构建输出时不失败。
- **工作量**：CI 断言 S；`check:locales` + `--map-out` + precheck 拆分 M（半天）。

### E3 · 严格类型配置仍允许混用宿主环境

- **核对**：成立。单根 `tsconfig.json` 同时开 `lib: DOM` 与 `types: [node, react, chrome]`；边界脚本的正则只覆盖 host-api/transport-\*/review-ui，**review-core 不在范围内**；导入图只查 `@cospace/*`，bare 非 workspace 包直接跳过。
- **复现**：在 `review-core/src` 加 `import 'node:fs'`、`document.title`、`chrome.runtime.id`、`import { z } from 'zod'`，`verify:architecture` 全部通过；把 UI 的 type-only 私有导入改成值导入才失败。
- **补充**：公共类型出口已存在；UI 私有路径依赖 4 处 type-only + 4 处值/混合（diagnostics、brand、adapter-contract、locales）。
- **修复**：按包拆 tsconfig（review-core `lib: ES2023`、`types: []`；review-ui 不含 chrome/node；scripts 用 node）；UI 改从 `@cospace/review-core` 导类型；边界脚本增加 review-core 规则（禁 `node:*`、宿主全局、未声明 bare import）。
- **验收**：上述四个反例必须失败；`tsc -p packages/review-core` 对 `node:fs`/`document`/`chrome` 报错；UI 对私有路径值与类型导入都失败。
- **工作量**：M（半天到一天）。

### E4 · 部分包依赖根目录或传递依赖提供模块

- **核对**：成立且更广。`review-core` 运行时用 devDependency `@cospace/id`（`tree.ts:2,61,78`）；`host-api`、`storage-indexeddb` 运行时导入 `@cospace/review-core` 却未声明；`review-ui` 直接用 `@milkdown/{core,kit,utils}`、`markdown-it`、`react`；`apps/browser-extension`、`apps/site` 不在 workspace 列表且几乎无依赖声明；`transport-mcp` 用相对路径依赖 agents/diagnostics。
- **修复**：按包补 dependencies/peerDependencies（React 作为宿主 peer）；`@cospace/id` 移到 review-core dependencies；扩展与站点要么入 workspace、要么显式声明根构建工具归属；新增 `scripts/check-package-imports.mts` 用 esbuild metafile 比对清单。
- **验收**：从清单删 `markdown-it` 后校验必失败；`@cospace/id` 放回 devDeps 必失败；`npm ci --install-strategy=nested` 下各包可构建；DSH 客户端仍只有一份 React。
- **工作量**：S–M。

### E5 · 中间文件和产品目录存在并行写入冲突

- **核对**：成立。`build-client.mts:7` 在仓库根用固定的 `.space-client-build.cjs/.css`，读后删除；两个构建并发 5 次，**5 次都有一个进程 ENOENT 失败**。
- **补充**：扩展构建并发 3 次未复现失败，但 `rm -rf unpacked` + 重建与 `generate:locales` 默认写同一目录的结构性风险存在；`build-dsh` 直接复制 `client.js`，中途失败会把截断文件带进发布包。
- **修复**：esbuild `write:false` 内存输出 + 同目录临时名 rename；扩展构建到 `.unpacked-<pid>` 再原子替换；`generate-locales` 参数化输出并加 `--map-out`；`build-dsh` 同法；必要时复用 `dev-browser-extension.mts` 的锁模式。
- **验收**：两个 `build-client` 并发均 exit 0 且产物一致；构建中 `kill -9` 不损坏上一份产物；`check` 结束后派生文件无 diff。
- **工作量**：M（约 1d）。

### E6 · 补齐工具链和 CI 的验证范围

- **核对**：五个子项全部成立，且漏项更多。Node：根 22.22.2、CI 24、DSH 要求 ^24.22.3 || >=26.13.1，但**没有任务验证 DSH 的 Node 下限**；Rust：`rust-version = 1.85`、CI 用 stable、发布 `build-companion.yml:79` 缺 `--locked` 且不跑测试、无 MSRV 任务；触发：push `paths` 漏 `tsconfig.json`、`eslint.config.mjs`、`.prettierrc.json`、`types/**`、`.nvmrc`、`release/npm-version.json`、`market/**`；静态检查：`.mjs/.cjs` 未覆盖，`no-floating-promises` 整体豁免测试目录；平台：Windows 仍验旧 Node 实现。
- **修复**：`check-node-floor` 脚本 + 一个 24.22.3 的 DSH job；MSRV job（1.85.0 `--locked`）；发布加 `--locked` 与 `rustc -Vv` 记录并在发布前跑测试；补齐触发路径；ESLint 扩到 `mjs/cjs` 并把豁免收窄到 `node:test` 注册；`ci-platforms` 增 Rust 注册往返（前提是把 `cli.rs` 的 unix gating 改掉）。
- **验收**：只改 `tsconfig.json` 也触发 CI；1.86 API 让 MSRV job 红而 stable 绿；改 `Cargo.lock` 使发布构建失败；`generate-locales.mjs` 里未处理的 await 让 lint 失败。
- **工作量**：Node/Rust/触发 S；静态检查 M；平台 M（接近 L 下沿）。

### E7 · 扩展两个入口重复内联头像

- **核对**：成立，数值精确复现。两入口各内联 6 张 Agent 头像（review 多一张 user-default），sum 391 KB → base64 约 966 KB；改 `file` loader 后 popup 741,851→296,397（-60.0%）、review 1,821,713→1,300,352（-28.6%）。
- **风险**：若只改 loader 不改打包，PNG 不会进 ZIP——`package.mts` 只扫 HTML，扫不到 JS 里的 `./assets/*.png`，等于重演 E1。
- **建议**：与 E1 的发布校验同一批落地；DSH 保持 dataurl（单文件宿主约束）。
- **工作量**：S–M（约半天）。

## 四、修复批次

原则：**先让“不丢数据、不重复发消息、不被一行输入拖垮”成立，再谈规模与结构**；每个批次都能独立合并、独立回滚。与审计报告第四节的顺序基本一致，差别有三：A2 的“止血”提前到 Wave 1（因为编辑路径即可触发，且它是 A1 唯一的意外恢复来源）、A7 并入发布批次而非独立阶段、A5 与 A1 合并为同一次契约变更。

| 批次 | 覆盖 | 依赖 | 估算 |
|---|---|---|---|
| Wave 0 | 验收基建 | — | 0.5–1d |
| Wave 1 | A1 + A5 + N1 + A2 止血 | Wave 0 | 3–4d |
| Wave 2 | A3 | Wave 1（共用契约窗口） | 0.5–1d |
| Wave 3 | A4 + N3 | 无（可与 Wave 1 并行） | 1–2d |
| Wave 4 | A2 完整 | Wave 1 | 1–2 周 |
| Wave 5 | E1 残余 + E2 + A7 + E6 + E7 | Wave 0 | 3–5d |
| Wave 6 | A6 阶段 1、E3、E4、E5；A8 排后 | Wave 5 | 4–6d（A6 阶段 2 另计 1–2 周） |

第 8 节的决策已于 2026-12-13 确认。Wave 0 与 Wave 1 已按 [audit-wave-0-1-implementation.md](audit-wave-0-1-implementation.md) 实施完成（见第十节），其余批次不依赖额外决策。

### Wave 0 · 验收基建（已完成）
- `npm test` 增加 `pretest`（`build:client`）；已用“删掉 `client.js` 再跑 pretest”验证可自愈。
- 新增夹具 `test/support/storage.ts`（双后端、快照、坏行注入）与 `test/support/indexeddb.ts`（原始仓库读取）；并发发送夹具留到 Wave 2 与 A3 一起落地，避免死代码。
- 新增 `scripts/bench-storage.mts`（分档读写与事件循环阻塞）与 `scripts/verify-extension-package.mts`（页面引用、开发 key、非发布文件、主题变量、暗色集合；`--store` 模式校验解压后的 ZIP）。
- **退出条件**：`npm run check` 绿；基准可跑；ZIP `--store` 校验通过。

### Wave 1 · 存储完整性（已完成）
- 涉及 `packages/storage-indexeddb`、`packages/storage-sqlite`、`packages/review-core`（`model.ts`/`storage-contract.ts`/`kernel.ts`）、`packages/diagnostics`、`packages/review-ui`、`apps/browser-extension`。
- 契约：`REVIEW_STORAGE_CONTRACT` 1 → 2，写明“树写前不变量校验、删除级联清理、发送资格由事务产生”（`transactDocument` 的可选出参不改方法表）。
- 删除语义一次定清：文档级说明、操作结果、墓碑。**先提供可恢复路径，再允许清理历史**——否则 A2 会切断 A1 目前唯一的意外恢复来源。
- **退出条件**：门禁 G1–G3 通过。

### Wave 2 · 外部副作用（A3）
- 涉及 `review-core/src/{model,comments,kernel}.ts`、两套存储、`packages/host-api`。
- 与 Wave 1 共用同一次契约升版窗口，避免连续两次破坏性改动。
- **退出条件**：门禁 G4–G5 通过。

### Wave 3 · Rust 资源控制（A4，可与 Wave 1 并行）
- 新增 `src/framing.rs`，改 `mcp/mod.rs`、`host.rs`、`bridge.rs`，新增 `tests/host_limits.rs`；若新增错误码，同步 `check:companion-contract` 与 `check:companion-skill`。
- **退出条件**：门禁 G6 通过；`cargo fmt/clippy/test` 干净；Windows 目标至少交叉编译。

### Wave 4 · 备份与留存（A2 完整）
- 依赖 Wave 1 的删除级联与恢复路径；契约 2 → 3（留存与过期语义）。
- 顺序：摘要化 fingerprint → 结果最小化（先确认 MCP/UI 是否读回放结果里的 `content`）→ 分块导出/恢复 → 可重试迁移。
- **退出条件**：门禁 G7 通过；`docs/data-upgrades.md` 写明清空/缩减规则。

### Wave 5 · 发布可信度（E1 残余 + E2 + A7 + E6 + E7）
- 打包路径包含性 + deny 列表；发布 step 解压校验；CI 派生文件 diff 断言；`check:locales` 补映射；CI 触发路径；MSRV 与 `--locked`；e2e 冒烟；E7 的资源外置与打包清单**同一批**落地（只改 loader 会漏图）。
- **退出条件**：门禁 G8–G10 通过；下一次扩展/Companion 发布走新门禁。

### Wave 6 · 规模与结构（A6 阶段 1、E3、E4、E5；A8、A6 阶段 2 排后）
- 先做 A6 阶段 1（消除重复解析）与 E5（构建隔离），因为二者互相独立且收益可测；再做 E3/E4 的边界与清单治理。
- A8 拆分母文件排在其行为测试之后。
- **退出条件**：门禁 G11–G13。

## 五、验收门禁

每条门禁都必须**能失败**：括号里是“故意破坏应失败”的验证方式。所有命令在干净副本上执行。

已定：**G1–G8 阻断合并/发布，G9–G13 先只记录**；等基准与检查稳定后再逐条改为阻断。G1–G8 现均由测试或脚本覆盖（G6 的 RSS 上界一项仍为人工观察），G9–G13 的落地情况见下表与 Wave 记录。

| 门禁 | 内容 | 命令 | 通过判据（含负向验证） |
|---|---|---|---|
| G1 | A1 事务 fail-closed | `node --test test/review-storage-contract.test.ts` | 坏行存在时五种目录写全部抛稳定码；四仓库与 `treeRevision` 前后一致；无 commit 事件（删掉校验 → 必失败） |
| G2 | A5 删除级联 | 同上 | 两端删除后文档级说明为 null、其他说明不变、meta 无残留（移除 IDB 的 `meta.delete` → 必失败） |
| G3 | A2 止血：估价与可恢复导入 | `node --test test/profile-backup.test.ts` | 含坏行备份可导入并回报 `preserved`；超限导出返回 `estimatedBytes`（把估价放回序列化之后 → 断言字节数暴涨，用例必失败） |
| G4 | A3 并发发送 | `node --test test/host-send-concurrency.test.ts` | 并发同 ID prompt 恰好 1 次、revision +2，顺序重试不再写（恢复旧 `replay` 判定 → prompt 变 2） |
| G5 | A3 失败与重启 | 同上 | 落盘失败 → `unknown`；重启后重试 0 prompt；`OPERATION_ID_CONFLICT` 保持 |
| G6 | A4 通道限额 | `cargo test --manifest-path apps/cospace-companion/Cargo.toml` | MCP（`tests/mcp_limits.rs`）、客户端（`tests/host_limits.rs`）、桥接回包（`tests/bridge_limits.rs`）`limit+1` 被拒；重复 ID 只转发一条；超时映射 `EXTENSION_OFFLINE`（去掉 `take` → 必挂）。断连 100 轮的 RSS 上界仍靠人工观察，未自动化 |
| G7 | A2 备份与留存 | `node --test test/profile-backup.test.ts test/review-storage-contract.test.ts` | 分块导出超过单文件上限、拼接摘要与 manifest 一致、恢复回同一资料；缺片/乱序 `INVALID_INPUT`；墓碑返回 `OPERATION_EXPIRED`；单文件 v1 备份仍可导入 |
| G8 | E1 打包引用 | `npm run build:browser-extension` + `verify-extension-package --store` | 文件集合与允许集合一致（当前 23 个，含共享图片）、引用全解析、无 `key`/`*.map`；`../` 引用必失败（删 `popup-tokens.css` → 必失败） |
| G9 | E2 派生文件 | `npm run check` 后 `git diff --exit-code -- <5 个文件>` | 干净树 0 差异；改 token/agent/key 不更新派生 → 必失败 |
| G10 | A7/E6 发布组合 | `gh workflow run e2e-companion.yml` | 安装→协商→创建→回读→离线→重连全绿；破坏权限或协议版本 → 必失败。建议的接受动作由内核与 UI 测试覆盖，e2e 暂不驱动 UI 决策 |
| G11 | A6 性能 | `node scripts/bench-storage.mts --documents 100,500 --size 16384 --rounds 15` | 记录为主：本机 500 篇（16 KiB）读 7.0 ms、写 31.6 ms；解析次数 3→1/写（回退 → 必超）。阈值尚未纳入 CI |
| G12 | E3 内核纯度 | `npm run verify:architecture` + `tsc -p packages/review-core` | 四个反例全失败（`node:fs`/`document`/`chrome`/未声明 bare） |
| G13 | E4/E5 构建 | `npm ci --install-strategy=nested` + 并发构建 | 已在本机验证：嵌套安装后 `build:client`/`build:browser-extension` 成功，两个并发 `build-client` 均 exit 0，扩展包两次构建 sha256 一致 |

## 六、契约与数据格式

| 变更 | 版本 | 内容 | 兼容策略 |
|---|---|---|---|
| 存储契约 | 1 → 2 | 树写前不变量校验；删除文档级联清理说明；发送资格由事务产生（可选 `outcome` 出参） | 方法表不变，`assertReviewStorage` 无需改；两套存储同批实现 |
| 存储契约 | 2 → 3 | 删除文档级联清理操作结果；墓碑与 `OPERATION_EXPIRED` | `review_kernel_operations` 旧行保留可读，按需惰性升级 |
| 备份格式 | 1 → 2 | 分块 + 逐片摘要 + 清单；读取兼容 v1 | 单文件 v1 仍可导入（≤32 MiB）；导出在阈值内可继续产 v1 |
| 指纹 | 字符串 → 摘要 | IndexedDB 请求指纹改 sha256（`{v:2,len,digest}`） | 旧行按原字符串比较，命中回放时惰性改写 |

数据迁移遵循 `docs/data-upgrades.md`：在数据所在处打开时转换、转换前验证备份、可重试、绝不删源数据。A2 的压缩迁移必须分批且可中断续跑，不得在打开库时同步全量重写。

## 七、风险接受与暂缓

| 项 | 处置 | 条件 |
|---|---|---|
| E7 | Wave 5（已定） | 只影响体积/启动；必须与 E1 发布校验同批，否则重演引用遗漏 |
| A6 阶段 2（分表） | 暂缓 | 触发条件：实盘 > 16 MiB 或阶段 1 后写 P95 > 30 ms；迁移成本按 `data-upgrades.md` 另立计划 |
| A8 拆分 | 随功能演进 | 先补三个行为测试，再动结构；不与存储格式变更同批 |
| A2 结果最小化 | Wave 4（已定） | 随墓碑一起做；动手前确认 MCP/UI 是否读取回放结果中的 `content`，若读取则改为可选字段 |
| A5 存量孤儿说明 | 不清理 | 按仓库“不删源数据”规则只止损；如需清理，走与 A1 相同的“先导出、再确认”流程 |
| 商店扩展自动化 | 阻塞于上架 | `install.rs:26` 的商店 ID 为空，审核通过前只能以 manifest `key` 派生 ID 近似 |

若某项 P1 被推迟到下个发布周期之后，需要记录：影响面（哪些用户操作会触发）、现有缓解（导出/删除/重试）、以及复发检测手段（诊断事件计数）。仅“已知问题”四个字不构成接受。

## 八、已确认的决策（2026-12-13）

| 问题 | 决定 | 影响 |
|---|---|---|
| A2 留存策略 | 墓碑 + 最小记录，永久 | 契约 2→3 按此定形；Wave 4 |
| A1 恢复语义 | 保留不可解析行并计 `preserved` | 需配套显式清理入口，否则恢复后无法编辑；Wave 1 |
| 门禁强度 | G1–G8 阻断，G9–G13 先提示 | Wave 0/1 的门禁按阻断实现 |
| `unknown` 出口 | 增加显式“重新发送” | 以新 operationId 重发，旧记录保留；Wave 2 |
| E7 时机 | 与发布校验同批 | 从 Wave 6 移到 Wave 5 |
| A5 存量孤儿 | 不清理，只止损 | 按“不删源数据”规则；需清理时走 A1 的导出-确认流程 |

Wave 0 与 Wave 1 的细化设计（校验顺序、错误形状、恢复/清理流程、测试清单、交付切分）见 [audit-wave-0-1-implementation.md](audit-wave-0-1-implementation.md)，已实施并通过门禁 G1–G3、G8。

## 九、核对中发现的报告外问题

| 编号 | 严重度 | 问题 | 建议归属 |
|---|---|---|---|
| N1 | P2 | `dispatchReviewApi('createDocument')` 不补 `baseTreeRevision`：SQLite 成功、IndexedDB `TREE_CONFLICT` | Wave 1（与 A5 同根因） |
| N2 | P1 | 含坏行的备份被 `validateBackup` 拒绝，导出无法恢复（A1 的恢复路径缺口） | Wave 1（G3） |
| N3 | P1 | Rust 待回复表 `insert` 静默覆盖同 ID 条目，导致旧请求空等 60 s、浏览器回复被丢弃；`bridge.rs` 超时映射为 `INVALID_RESPONSE` 与文档矛盾；`try_clone` 失败时静默丢弃所有回复 | Wave 3（并入 A4） |
| N4 | P2 | `npm test` 不自足：干净检出缺 `adapters/dsh/client.js`，需先构建；陈旧产物还会造成断言假失败 | Wave 0 |
| N5 | P2 | 发布流程在 `check` 之后打包并给同 SHA 打 tag；派生文件过期时 tag 无法重建所发布的 ZIP | Wave 5（E2） |
| N6 | P3 | 未跟踪的 `apps/desktop`（约 9 GB，含 `src-tauri/target`）落在根 `tsconfig` 的 `apps/**/*` 与 `npm pack` 收录范围内：前者未经 tsc 实跑确认影响，后者实测一次 `pack` 输出触发 `ENOBUFS` | Wave 0（记录）/ E3（排除） |
| N7 | P3 | `transactDocument` 的 `mutate` 返回 `undefined` 时 SQLite 绑定报 `TypeError`（契约尖角） | Wave 1（顺带） |
| N8 | P3 | `unknown` 状态无回到 `pending` 的入口且 `canEdit=false`，用户只能删评论 | Wave 2（产品决策） |
| N9 | P3 | `packages/storage-sqlite/src/collaboration-store.ts` 无任何引用 | Wave 6（A8 盘点） |

## 十、附：本次核对记录

- 内核：`npm run check:kernel` → 16/16。
- 根测试：`node --test test/*.test.ts` → 344 项全绿（补齐 `fflate` 后；此前唯一失败是缺模块）。
- 扩展：`npm run build:browser-extension` → ZIP 16 文件，sha256 `b0de2497b8723e0917933af1328c0f8c854c5aae9ea0d6a794349bc3cf582835`，两次构建一致。
- 存储实验：内存 SQLite + fake-indexeddb，覆盖 A1 坏行、A2 90 篇/200 KB 编辑阈值、A3 并发发送、A5 删除级联。
- 性能：Linux x86_64（i7-12700F）/ Node 24.23.0 / 内存库，16 KiB/篇，10/100/500/750/1000/2000 篇分档；数字见 A6。
- Rust：未编译（静态核实），结论以源码与常量表为准。
- 未执行：真实 Chrome/Edge、真实 DSH 会话、Windows/macOS 运行、商店线上包、完整 `npm run check`。

### Wave 0/1 实施记录（2026-12-13）

| 项 | 结果 |
|---|---|
| `npm run check`（含 precheck） | 通过；361 项测试（原 344，新增 17） |
| `npm run test:kernel` | 16/16 |
| 扩展包 | `npm run build:browser-extension` → 16 个文件；解压后 `verify-extension-package --store` 通过 |
| 增量测试 | `review-storage-contract` +12（双后端 × 6 个契约用例）、`profile-backup` +5 |
| 基准（10/100/500 篇，16 KiB） | 读 0.13 / 1.13 / 7.21 ms；写 0.84 / 7.16 / 44.79 ms（写含一次读，共 5 次全量解析） |
| 新增文件 | `packages/storage-indexeddb/{records,backup,errors}.ts`、`test/support/{storage,indexeddb}.ts`、`test/profile-backup.test.ts`、`scripts/{bench-storage,verify-extension-package}.mts` |

与 Wave 0/1 设计的偏差：`test/support/send.ts` 延后到 Wave 2（当前无用例会成为死代码）；基准脚本去掉了“事件循环阻塞”列，因为 SQLite 同步执行时它与写耗时等价，保留会误导。

### Wave 2–6 实施记录（2026-12-13）

| 批次 | 状态 | 落地内容 |
|---|---|---|
| Wave 2 · A3 | 完成 | `transactDocument` 出参 `outcome`、`prepareSend` 用事务结果、去掉持久化的 `replay`、Host 合并同操作在途请求、unknown 可显式重发（UI 提示条） |
| Wave 3 · A4 | 完成 | `framing.rs` 三条通道限长、连接/在途上限、读写期限、`reserve_reply` 单临界区、超时按 owner 清理、超时映射 `EXTENSION_OFFLINE`；`tests/host_limits.rs` |
| Wave 4 · A2 | 完成 | 指纹摘要、删除级联墓碑（`OPERATION_EXPIRED`）、双后端清理、分块导出/恢复（parts + manifest；单文件与 v1 备份仍兼容） |
| Wave 5 · E1/E2/E6/E7 | 完成（A7 除外） | 图片外置（popup.js -60%）、打包拒绝 `..`/非发布文件、`verify-extension-package` 进 CI 与发布流、CI 生成物 diff 门禁、`check:locales` 校验消息映射、MSRV job、发布 `--locked` + 测试 + build-info、`check-node-floor`；E6 补：手写 JS 纳入 lint、DSH 24.22.3 下限 job |
| Wave 5 · E6 | 完成 | 手写 JS 进 lint、DSH 24.22.3 下限 job、测试目录浮动 Promise 收窄、`ci-platforms` 增加 macOS/Windows 的 `cargo test`（macOS 先观察，Windows 为门禁） |
| Wave 5 · A7 | 完成 | `scripts/e2e-companion.mts` + 夜间 `e2e-companion.yml`：临时 HOME、Chrome for Testing、安装宿主 → MCP 协商 → 写入 → 读回 → 杀浏览器断言 `EXTENSION_OFFLINE` → 重连再读 |
| Wave 6 · A8 | 完成 | 三个行为测试（双击发送、切换文档保存、停止监听后的迟到变更）+ `useCommentSending`/`useDocumentEditing`/`useDocumentSession` 拆出，`SpaceApp` 减少约 340 行 |
| Wave 6 · A6/E3/E4/E5 | 完成（A6 阶段 2 除外） | 写路径解析 3→1 次（500 篇写 44.8→31.6 ms）、构建内存输出与原子替换（并发构建 5/5 失败 → 0 失败）、依赖按包声明、内核纯度规则 + 内核独立 `tsconfig`（`lib: ES2023`、`types: []`，`document` 已是类型错误） |

新增门禁结果：G1–G7、G9、G12 已由测试/脚本覆盖；G8 由 `verify-extension-package` 覆盖；G10 由夜间 `End-to-end Companion` 覆盖（需要 Chrome for Testing，品牌版 Chrome 会忽略 `--load-extension`）；G11 的基准脚本可用但阈值尚未纳入 CI。

A2 的分块备份是同一份 JSON 的纯文本切片：`exportBackupChunks` 按部分大小切片并生成带逐片摘要的 manifest，`restoreBackupParts` 按顺序合并后走同一套校验与空库单事务恢复。单文件导出仍是默认路径，v1 备份可直接导入。

### 剩余工作

| 项 | 规模 | 说明 |
|---|---|---|
| A6 阶段 2 | L | 分表；触发条件见 A6 |

## 十一、验收记录（2026-12-13）

在 `fix/audit-remediation` 分支上按 Wave 0–6 分批提交，最终全量验证：

| 检查 | 命令 | 结果 |
|---|---|---|
| 工作区 | `npm run check` | 376/376 通过（含 3 个浏览器行为测试、内核纯度反例、存储契约与备份用例） |
| Rust | `cargo fmt --check`、`cargo clippy --all-targets -- -D warnings`、`cargo test` | 干净；74 项通过 |
| 扩展包 | `npm run build:browser-extension` + `verify-extension-package --store` | 23 个文件（含 7 个共享图片），引用全部解析 |
| 端到端 | `COSPACE_E2E_CHROME=… node scripts/e2e-companion.mts` | 安装→协商→创建→回读→离线→重连全部通过 |
| 构建隔离 | 两个并发 `build-client`；`npm ci --install-strategy=nested` 后构建 | 均 exit 0；嵌套安装下 `build:client` 与 `build:browser-extension` 成功 |

已知残留（均为计划内选择，不是遗漏）：

- **A6 阶段 2（分表）**：按触发条件（真实资料达到单表容量/解析瓶颈）再启动。
- **G6 的断连 RSS 上界**：通道限额、重复 ID、超时映射已自动化；100 轮断连后的 RSS 仍为人工观察。
- **G10 的“接受”动作**：e2e 覆盖安装、协商、创建、回读、离线、重连；建议接受由内核与 UI 测试覆盖，未在 e2e 中驱动 UI 决策。
- **E6 的 `.mjs` 规则**：手写 JS 已纳入 lint，但只启用不需要类型信息的规则。
