# Wave 0+1 实施设计

> **历史归档。** 归档于 2026-12-13。Wave 0/1 的设计与验收条件保留供追溯。现行数据规则见[数据升级手册](../data-upgrades.md)。

- 归属：[audit-remediation-plan.md](audit-remediation-plan.md) 的 Wave 0 与 Wave 1
- 状态：**已实施（2026-12-13）**，结果与偏差见 [audit-remediation-plan.md](audit-remediation-plan.md) 第十节
- 覆盖：A1、A5、A2 止血、N1、N2、N7；Wave 0 的验收基建

## 0. 已确认的决策

| 编号 | 决策 | 对设计的影响 |
|---|---|---|
| D-A1 | 备份恢复时**保留**无法解析的原始行并计 `preserved` | 放宽 `validateBackup` 对 documents 的 canonical 断言；恢复返回值增加 `preserved`；需要一条“清理”出口，否则保留行会永久阻塞写入 |
| D-门禁 | P1 门禁阻断，其余先提示 | G1–G8 作为合并/发布阻断；G9–G13 只记录 |
| D-A2 | 墓碑 + 最小记录，永久 | Wave 4 实施；Wave 1 只做导出前估价与可操作报错，不动留存语义 |
| D-unknown | 增加显式“重新发送” | Wave 2 实施；Wave 1 不碰发送路径 |
| D-E7 | 与发布校验同批 | 从 Wave 6 移到 Wave 5，与 E1 残余一起做 |

本设计新增两条技术决策：

- **D-错误码**：A1 复用 `UNSUPPORTED_SCHEMA`，**不新增** `STORAGE_CORRUPT`。理由：新增码要同时改 `packages/diagnostics` 的 safe/core 列表、`apps/cospace-companion/contract/error-codes.json`（`generate-companion-codes`）以及 Rust `error.rs` 的两张表，否则 `cargo test` 的契约断言会红；对一个 P1 数据保护修复，这个跨语言成本不划算。区分信息放在 `details` 与本地化文案里。
- **D-修订号**：`baseTreeRevision` 未传时**不做前置校验**（与 SQLite 现状一致），修 IndexedDB 而不是加调用方默认值。理由：端口签名本来就是可选；让两个后端语义一致，比在每个入口补默认值更靠近根因。

## 1. Wave 0 · 验收基建

### 1.1 依赖与基线

```sh
git archive HEAD | tar -x -C /tmp/cospace-baseline
cd /tmp/cospace-baseline && npm ci
npm run check            # 记录：类型/lint/格式/内核/根测试/拷贝检查
```

把输出版本、Node 版本、通过数与耗时记入[修复与验收计划](audit-remediation-plan.md)第十节。本机当前 `node_modules` 是 `--omit=dev` 的部分安装，因此**必须在干净副本上做**，不能以本地结果代替。

### 1.2 `npm test` 自足（N4）

`package.json` 增加：

```json
"pretest": "npm run build:client"
```

理由：根测试里 `test/host.test.ts` 直接读 `adapters/dsh/client.js`（gitignored 生成物），干净检出下 `npm test` 会 ENOENT；陈旧产物则会把断言失败伪装成产品缺陷。`npm run check` 已由 `precheck` 构建，不受影响。

副作用：`npm test` 多约 0.2 s esbuild，可接受。替代方案（测试内按需构建）会让测试耦合构建脚本，不取。

### 1.3 测试夹具 `test/support/`

三个文件，均为测试专用、不进入产品包：

**`test/support/storage.ts`**

```ts
export interface StorageHarness {
  readonly name: 'SQLite' | 'IndexedDB';
  readonly storage: ReviewStorage;
  snapshot(): Promise<unknown>;   // 四仓库/状态行的稳定快照，去掉时间戳
  close(): Promise<void>;
}
export function forEachBackend(run: (harness: StorageHarness) => Promise<void>): void;
```

- `snapshot()`：IndexedDB 直接 `getAll` 四个仓库并按 id 排序；SQLite 读 `review_kernel_state.payload`（解析后排序）+ `review_kernel_operations` 全行。**不调用 `exportBackupText`**，避免 `exportedAt` 让快照不稳定。
- `forEachBackend` 复用现有 `for (const name of ['SQLite','IndexedDB'])` 结构，避免每个用例重复样板。

**`test/support/indexeddb.ts`**

```ts
export async function seedRawDocument(factory: IDBFactory, row: unknown): Promise<void>;
export async function readStores(factory: IDBFactory): Promise<Record<'documents'|'folders'|'meta'|'operations', unknown[]>>;
```

`seedRawDocument` 打开 `cospace-review-prototype` 并直接 `add` 一条任意形状的记录，用于构造“当前规则解析不了的历史行”。

**`test/support/send.ts`**：原计划在 Wave 0 落地，实际推迟到 Wave 2 与 A3 一起写——没有用例的夹具只会变成死代码。G4/G5 的断言不变。

### 1.4 `scripts/bench-storage.mts`

- 参数：`--documents 10,100,500,750,1000,2000 --size 16384 --rounds 21 --json`
- 输出：每档 `readDocument` / `transactDocument` / `sendComments` 的 P50/P95、事件循环最大间隔、每次操作的 `JSON.parse`/`JSON.stringify` 字节数（对全局函数包计数）。
- 固定夹具（无评论/建议），结果写 `artifacts/` 或 stdout（`--json` 供 CI 比较）。
- Wave 1 只需能跑出与 A6 核实一致的数量级；G11 的门槛在 Wave 6 才启用。

### 1.5 `scripts/verify-extension-package.mts`

输入解压后的目录，断言：

1. 两页 `href|src` 的本地引用全部存在，`..` 直接失败，`#`/`//host`/`scheme:` 跳过；
2. manifest 无 `key`，`version` 与 `release/browser-extension-version.json` 一致；
3. 无 `*.map`、`*.ts(x)`、`*.mts`；
4. `popup-tokens.css :root` 覆盖 `ui.css` 中全部 `var(--cospace-*)`；
5. `ui.css` 暗色块内 `--popup-*` 集合与浅色 `:root` 相等。

Wave 5 把它接进发布流水线；Wave 0 先让它在本地可跑（`node scripts/verify-extension-package.mts apps/browser-extension/dist/unpacked`）。

### 1.6 退出条件

- 干净副本 `npm run check` 绿，数字入库；
- `npm test` 在无 `client.js` 的副本里也能通过；
- 三个夹具与两个脚本合并，`npm run verify:architecture` 不受影响（脚本不得被产品导入）。

## 2. Wave 1 · 存储完整性

### 2.0 改动面

| 文件 | 改动 | 所属 |
|---|---|---|
| `packages/storage-indexeddb/index.ts` | 前置校验、删除级联、修订号语义、undefined 结果、估价、恢复保留、修复、完整性查询 | A1/A5/A2/N1/N2/N7 |
| `packages/storage-indexeddb/backup.ts`（新） | 从 `index.ts` 抽出备份相关纯函数（`validateBackup`、`estimate` 规格），避免主文件继续膨胀 | 结构 |
| `packages/storage-sqlite/src/review-storage.ts` | 删除级联、说明存在性、undefined 结果 | A5/N7 |
| `packages/review-core/src/model.ts` | 端口注释：删除级联、说明存在性、修订号语义、结果可序列化 | 契约 |
| `packages/review-core/src/storage-contract.ts` | `version: 2` + 必选行为说明 | 契约 |
| `packages/review-core/src/kernel.ts` | 保留现有说明清理作为内存后端的兜底，加注释 | A5 |
| `packages/review-ui/src/locale.ts` | `UNSUPPORTED_SCHEMA` → `error.storageCorrupt` | UI |
| `packages/review-ui/src/SpaceApp.tsx` | 备份对话框：完整性警告、恢复 `preserved` 提示、修复动作；adapter 类型扩展 | UI |
| `apps/browser-extension/background.ts` | 新增 `backup-integrity`、`backup-repair` 消息 | UI |
| `packages/locales/review/{en,zh}.json` | 新增 8 个键（见 2.8） | i18n |
| `docs/data-upgrades.md` | 记录“恢复可保留不可解析行、清理必须显式” | 文档 |

### 2.1 A1 · 事务前置校验（IndexedDB）

**校验时机**：`transactTree` 的 `apply()` 内、调用 `mutate(tree)` **之前**。失败即 `tx.abort()`，`clear()` 不会执行。

**单遍扫描**（替代现在的 `map(canonical).filter(...)`）：

```
let invalidDocuments = 0
for (const row of dr.result) {
  const doc = canonical(row)
  if (doc === null) { invalidDocuments++; continue }
  documents.push(doc); oldDocuments.set(doc.id, doc)
}
if (invalidDocuments > 0) fail('UNSUPPORTED_SCHEMA', '在库中发现无法解析的文档，已停止写入', { documents: invalidDocuments })
```

**校验清单**（全部在 `mutate` 之前）：

| 对象 | 规则 | 说明 |
|---|---|---|
| documents | 每行 `canonical !== null` | 计数不记内容 |
| folders | `id`/`name` 为非空字符串；`parentId` 为 `string \| null`；`sortOrder` 为数字 | 现在完全不校验 |
| 文件夹图 | 父引用存在、无环 | 复用 `validateBackup`（`index.ts:190-216`）的算法 |
| document.parentId | 为空或指向存在的 folder | 现有 `validateBackup` 同样覆盖 |
| `meta.treeRevision` | 缺失视为 0；存在则必须是非负安全整数 | 防止静默把修订号归零，让陈旧客户端通过 |

**错误形状**：`Object.assign(new Error(message), { code: 'UNSUPPORTED_SCHEMA', faultDomain: 'core', details: { documents, folders } })`。`details` 只放计数。模块内的 `fail(code, message)` 增加可选第三参 `details`，现有调用不受影响。

**读取侧保持宽容**：`listDocuments`/`readTree`/`readDocument` 继续过滤而不是抛错——抛错会让整个面板不可用。代价是异常行仍不可见，由备份对话框的完整性提示弥补（2.8）。

**SQLite**：`#state()` 已用 `isKernelState` 全量校验并在失败时抛错，事务随之回滚，**不需要**新增校验。契约测试要断言这一“只读不写”的语义，而不是要求它逐行报告。

### 2.2 A5 · 删除文档时级联清理说明

**IndexedDB** `transactTree`：写完新树后，对 `oldDocuments` 与 `next` 的差集执行

```
for (const id of oldDocuments.keys()) if (!next.has(id)) meta.delete(`instructions:doc:${id}`)
```

meta 已在同一事务的仓库列表里（`index.ts:509`），无需扩范围。

**SQLite** `transactTree`：在 `apply` 内、`mutate` 之前记录 `beforeIds`，之后对差集执行 `delete state.instructions['doc:' + id]`。

**内核**：保留 `kernel.ts:492` 的 `if (tree.instructions)` 清理，作为 `MemoryReviewStorage`（内核单测）与其它实现的兜底；注释写明“存储层负最终责任”。

**契约语义**（写入 `storage-contract.ts` 与 `model.ts` 注释）：*删除文档的事务必须在同一提交内移除该文档的文档级协作说明；全局说明与其他文档不受影响。*

### 2.3 A5b · 为不存在的文档保存说明

两端都改为 `DOCUMENT_NOT_FOUND`，但**必须在重放检查之后**：已记录的操作重放仍返回缓存结果，否则恢复旧备份后重试会误报。

- IndexedDB `transactInstructions`：事务仓库增加 `documents`；`scope === 'document'` 时增加 `documents.get(input.docId)` 请求，`ready` 目标从 `operation ? 2 : 1` 变为 `operation ? 3 : 2`；全局说明保持原计数。
- SQLite `transactInstructions`：在 `apply(state)` 开头检查 `state.documents.some(...)`。

### 2.4 N1 · 省略修订号即不做前置校验

`packages/storage-indexeddb/index.ts` 的 `transactTree`：

```
if (expectedRevision !== undefined && expectedRevision !== revision) fail('TREE_CONFLICT', ...)
```

与 SQLite（`review-storage.ts:429`）对齐。现有唯一依赖 `TREE_CONFLICT` 的用例（`test/document-tree.test.ts:128`）显式传 `0`，不受影响。

不改 `review-api.ts`：`deleteDocument` 的默认值保留（无害），`createDocument` 等不再需要补默认值——由后端语义兜底。契约测试新增一条“省略修订号时两个后端行为一致”。

### 2.5 N7 · 事务结果不可为 `undefined`

`packages/storage-sqlite/src/review-storage.ts`：`JSON.stringify(result)` → `JSON.stringify(result ?? null)`，并在端口注释里写明“事务结果必须可 JSON 序列化；`undefined` 会被存为 `null`”。IndexedDB 走结构化克隆，行为本来就一致，加一条注释即可。

### 2.6 A2 止血 · 导出前估价

**新增** `IndexedDbReviewStorage.estimateBackup(): Promise<{ bytes; documents; folders; operations; historyBytes }>`：

- 用 `openCursor` 逐条累加 `new TextEncoder().encode(JSON.stringify(record)).byteLength`，外加每仓库固定开销（键名与括号，取 64 字节/仓库）；
- 另外计入 160 字节的归档信封（`format`/`formatVersion`/`databaseVersion`/时间戳/键名），使小库的估算不至于系统偏低；
- **不构造全量字符串**，峰值内存约为“最大单条记录”而不是“整个空间”；
- 估算误差主要来自分隔符与转义；目标 ≤5%，测试按 5% 断言，超出则调整每仓库固定开销常量。

**`exportBackupText`** 开头调用估价：

```
const estimate = await this.estimateBackup()
if (estimate.bytes > MAX_BACKUP_BYTES)
  fail('RESULT_TOO_LARGE', '资料超过单个备份文件上限', {
    estimatedBytes: estimate.bytes,
    historyBytes: estimate.historyBytes,
  })
```

保留末尾对实际字节数的检查（估价只负责“早失败 + 可解释”）。

**UI**：捕获 `RESULT_TOO_LARGE` 时，若 `details.estimatedBytes` 存在，显示 `backup.tooLargeEstimate`（带 `{size}` 与 `{history}` 两个占位符），否则退回 `backup.tooLarge`。`details` 读取要经过类型守卫（错误来自边界，按 `unknown` 处理）。

### 2.7 备份恢复保留不可解析行（N2）

`validateBackup` 的 documents 循环改为：

```
for (const value of entries.documents) {
  const document = canonical(value)
  if (!document) { preserved++; continue }          // 保留原始行
  if (document.parentId != null && !folders.has(document.parentId))
    fail('INVALID_INPUT', 'The backup contains a document with a missing parent.')
}
```

即：**canonical 失败保留，引用/图结构问题仍然拒绝**。理由：前者是“规则变更留下的历史行”，可以原样留着等修复；后者说明备份本身被改坏，静默接受会让树结构不可信。

`restoreBackupText` 返回 `{ documents, folders, preserved }`；写入时保留行原样 `add`，不经过 `stored()`。

### 2.8 诊断、本地化、UI 接线

**诊断**：复用 `UNSUPPORTED_SCHEMA`（已在 safe/core 两表），不改 Rust 契约。

**locale.ts**：`ERROR_KEYS` 增加 `UNSUPPORTED_SCHEMA: 'error.storageCorrupt'`。

**新键（en/zh 同步，随后 `npm run generate:locales`）**：

| 键 | zh 示例 |
|---|---|
| `error.storageCorrupt` | 存储中有无法解析的内容，已停止写入。请先导出备份。 |
| `backup.integrityWarning` | 检测到 {documents} 条无法解析的记录，编辑已被阻止。 |
| `backup.tooLargeEstimate` | 资料约 {size} MB（其中操作历史 {history} MB），超过单个备份文件 32 MB 上限。 |
| `backup.restoredWithPreserved` | 已恢复 {documents} 份文档和 {folders} 个文件夹；另有 {preserved} 条记录无法解析，已原样保留。 |
| `backup.repair` | 清理无法解析的记录 |
| `backup.repairHint` | 请先导出备份；清理会删除这些记录，无法撤销。 |
| `backup.repairConfirm` | 确认删除 {count} 条无法解析的记录？ |
| `backup.repaired` | 已清理 {count} 条记录。 |

**UI（`SpaceProfileBackupDialog`）**：

- adapter 能力扩展：`profileBackup.integrity?(): Promise<{documents:number;folders:number}>`、`profileBackup.repair?(): Promise<{discarded:number}>`；恢复返回值增加可选 `preserved`。
- 打开对话框时调用 `integrity()`；`documents+folders > 0` 时显示警告块。
- “清理”按钮在本次对话框内**成功导出之前禁用**（`exportedInThisSession`），点击后二次确认，完成后刷新完整性并广播变更。
- 恢复完成后若 `preserved > 0`，显示 `backup.restoredWithPreserved`。

**background.ts**：新增 `backup-integrity` → `reviewStorage.inspectIntegrity()`；`backup-repair` → `reviewStorage.discardUnreadableDocuments()` 后 `broadcast({type:'review-change', event:{type:'reset'}})`。未知消息类型保持现有拒绝行为。

**存储侧两个新方法**（仅 `IndexedDbReviewStorage`，不进入共享端口）：

- `inspectIntegrity()`：复用校验逻辑返回 `{documents, folders}` 计数，不读内容。
- `discardUnreadableDocuments()`：重新校验，删除 canonical 失败的文档行，`meta.put({key:'treeRevision', value: revision + 1})`，并以 `{treeRevision, documentsChanged:[{id, revision:null, deleted:true}]}` 触发 `onCommit`，返回 `{discarded}`。**只删文档**；folder 结构问题不在清理范围（那属于备份损坏，应当修备份）。

### 2.9 Wave 1 明确不做

- 不做按差异写入（Wave 6 / A6）：因此坏行存在时写入一律拒绝，靠“导出 + 显式清理”解套；这是 D-A1 的直接后果，需要在发布说明里写清。
- 不动 operations 的留存与墓碑（Wave 4）。
- 不动发送路径（Wave 2）。
- 不新增 `STORAGE_CORRUPT` 错误码（见 D-错误码）。

## 3. 测试计划

### 3.1 `test/review-storage-contract.test.ts`（双后端）

| 用例 | 断言 |
|---|---|
| 无法解析的文档阻止树写入（IDB） | `createDocument`/`createFolder`/`moveNode`/`deleteDocument` 各自抛 `UNSUPPORTED_SCHEMA` 且 `details.documents >= 1`；四仓库快照与 `treeRevision` 不变；无 commit 事件 |
| 损坏的状态行阻止树写入（SQLite） | 直接改 `payload` 为非法 JSON → 写操作抛 `UNSUPPORTED_SCHEMA`，`payload` 字节不变 |
| 删除文档级联说明 | 删除后 `readInstructions('document', id) === null`；其他文档与 global 的 version 不变；IDB meta 无 `instructions:doc:<id>` |
| 删除失败时不清理 | 陈旧 `baseTreeRevision` → `TREE_CONFLICT`，说明仍在 |
| 为不存在的文档保存说明 | 抛 `DOCUMENT_NOT_FOUND`；已存在的孤立键不被返回 |
| 重放不受存在性影响 | 先保存再删除文档，用同一 operationId 重放 → 返回首次结果，不抛错 |
| 省略修订号 | 两端都不抛 `TREE_CONFLICT`（IDB 修复后） |
| `undefined` 结果 | 事务 mutate 返回 `undefined`，重放返回 `null`（SQLite 修复后不报绑定错误） |

### 3.2 `test/profile-backup.test.ts`（新，浏览器后端）

| 用例 | 断言 |
|---|---|
| 估价与真实导出 | `estimateBackup().bytes` 与实际导出字节差 ≤ 5%；空库 < 4 KiB |
| 超限早失败 | 构造 > 32 MiB 数据 → `RESULT_TOO_LARGE` 且 `details.estimatedBytes`、`historyBytes` 存在；失败前不产生全量导出字符串（用 `JSON.stringify` 计数断言调用次数） |
| 恢复保留坏行 | 备份含 1 条 canonical 失败行 → 恢复成功、`preserved === 1`、原始行仍在 `documents` 仓库、活文档可读 |
| 图结构损坏仍拒绝 | 文档 `parentId` 指向不存在 folder → `INVALID_INPUT`，库仍为空 |
| 完整性计数 | `inspectIntegrity()` 返回 `{documents:1, folders:0}`，不含内容字段 |
| 清理 | `discardUnreadableDocuments()` 删除 1 条、保留正常文档、`treeRevision` +1、触发一次 commit；再查完整性为 0 |
| 清理后可写 | 清理后 `createDocument` 成功 |

### 3.3 回归

- `test/browser-offline-access.test.ts`：扩展 `backup-integrity`/`backup-repair` 消息分发（不涉及 DOM）。
- `test/locales.test.ts` 与 `npm run check:locales`：新键双语言、占位符一致。
- `npm run check:kernel`：内存存储不受影响。
- `test/document-tree.test.ts`：现有 `TREE_CONFLICT` 用例仍成立。

## 4. 交付切分

两个 PR（仓库用 squash 合并，切片只为评审粒度）：

**PR 1 · 验收基建**：`pretest`、`test/support/*`、`scripts/bench-storage.mts`、`scripts/verify-extension-package.mts`、基线数字。不改产品行为。

**PR 2 · 存储完整性**，评审顺序：

1. 契约注释 + `storage-contract.ts` v2；
2. IndexedDB 前置校验（A1）+ locale/诊断接线；
3. 双后端删除级联（A5）；
4. 说明存在性（A5b）；
5. 修订号语义（N1）与 `undefined` 结果（N7）；
6. 估价（A2 止血）；
7. 恢复保留 + 清理（N2/D-A1）+ UI。

每一片都自带对应用例；PR 合并前 `npm run check` 与 `npm run test:companion`（错误码未变，理论上不受影响）通过。

## 5. 风险与回滚

| 风险 | 缓解 |
|---|---|
| 前置校验误杀合法历史行 | `canonical` 保持现有宽容度（`body`/`content`、`version`/`revision` 双向兼容）；先在生产等价的大库快照上跑 `inspectIntegrity()` 看真实计数 |
| 校验增加目录写成本 | 单遍扫描，与现有 canonical 同阶；A6 的基准脚本对比前后 |
| 修复动作误删 | 必须先导出；二次确认；只删 canonical 失败行；`treeRevision` 递增使客户端刷新 |
| 恢复保留导致“能导入但不能编辑” | UI 明确提示并提供清理入口；发布说明写明这是临时状态 |
| 估价低估导致仍付全量内存 | 保留末尾真实检查；估价只用于早失败，不替代校验 |
| 契约 v2 影响其它实现 | 只有两套存储；`assertReviewStorage` 只查方法名，无需改 |

回滚：PR 2 的每一片都可独立 revert；`storage-contract.ts` 版本号回退无数据影响（只是文档常量）。

## 6. 验收清单

- [ ] G1：五种目录写在坏行存在时全部拒绝，快照与修订号不变（双后端）
- [ ] G2：删除文档后其说明消失，global 与其他文档不变
- [ ] G3：含坏行的备份可恢复并报 `preserved`；超限导出带 `estimatedBytes`
- [ ] 契约 v2 的必选行为写进 `storage-contract.ts` 与 `model.ts`
- [ ] 新增文案 en/zh 齐备，`generate:locales` 无 diff
- [ ] `npm test` 在无 `client.js` 的副本中通过
- [ ] `npm run check` 与 `npm run verify:architecture` 绿
- [ ] 基线数字与 A6 分量记录入库

## 7. 对后续 Wave 的预留

- **Wave 2（A3）**：`transactDocument` 的可选出参 `outcome` 与本设计不冲突；`prepareSend` 去掉事务前 `findSend` 后，A5b 的“重放优先”顺序保持。
- **Wave 4（A2）**：`estimateBackup()` 是分块导出的天然入口（分片预算）；`discardUnreadableDocuments()` 与墓碑清理共用“差集 + 计数”骨架。
- **Wave 6（A6）**：前置校验的单遍扫描可以直接演化成差异写入；届时可放宽 fail-closed，坏行不再阻塞写入。
