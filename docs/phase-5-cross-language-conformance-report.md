# Phase 5：跨语言实现与行为一致性治理验收报告

基线：`main` 的 Phase 4 验收提交 `4fc83b8`（`feat(review-ui): add Phase 4 document session governance (#275)`）

分支：`feat/phase-5-cross-language-conformance`

初始实现提交：`dcb4420`（`feat(mcp): unify cross-language contract and conformance`）

最终审计返修提交：`73ce016`（`fix(mcp): close cross-language conformance audit gaps`）

本报告单独提交；最新 HEAD 以 `git log` 为准。未合并、未打标签、未发布。

范围：MCP 工具公共契约、TypeScript/Rust 工具行为一致性、共享 Conformance 测试、跨语言防退化门禁、CI、文档与验证。未修改 Phase 1 Review API / Dispatcher、Phase 2 Typed Service Port、Phase 3 Domain Model / Invariants / Decoder / SQLite / IndexedDB、Phase 4 Document Session Controller / React UI、DSH 宿主或 Rust 原生运行架构。

## 0A. 最终审计返修（P1-01、P1-02、P1-03、P2 两项）

审计返修在原有 Phase 5 架构上做最小修改，没有新增 workspace package、npm/Cargo
依赖、通用生成框架或运行时桥接，也没有改动 Phase 1–4 的业务模块边界。

### 0A.1 P1-01 Unicode 字符串长度一致性

- **复现与根因：** 先扩展共享 conformance fixture，再用真实入口运行：
  `09-unicode-length-boundaries.json` 在修复前的运行失败于 DSH native 接受
  超长输入（例如 1001 个 `😀` 的 `path`、201 个 `😀` 的 `operationId`）。补上
  DSH 共享校验后，真实 Kernel 仍拒绝 schema 已接受的 200 个 `😀` 的
  `explanation`，暴露 `packages/review-core/src/suggestions.ts` 按 UTF-16
  `.length` 检查 200，而 Zod/JSON Schema 按 Unicode 码点。
- **统一规范：** 公共字符串上限统一按 Unicode code point（Unicode scalar
  value）计数；组合字符各自计数，不按 grapheme cluster；仅 `from`/`to`/anchor/
  suggestion range 使用 UTF-16 code unit，切分 surrogate pair 仍非法。Zod、
  generated JSON Schema、Rust `chars().count()`/`bounded_text` 与 Kernel
  `normalizeExplanation` 使用同一单位。
- **覆盖：** 新建 fixture 对 `docId`、`operationId`、`path`、`query`、
  `commentIds[]` item、`explanation`、`suggestionId` 字符串、batch
  `expected`/`replacement`、author 的 max/max+1、组合字符及 emoji（非 BMP）
  做有效/无效两侧断言；并验证合法值可真正进入业务执行（例如 200 个 emoji
  的 explanation 成功创建 pending suggestion，100000 个 emoji 的 batch
  replacement 成功落库）。同时消除 `limit` 上冗余的
  `nonNegativeInteger.min(1)` 双诊断，保留 `limit>=1` 与 `<=100` 约束。

### 0A.2 P1-02 JSON 数值校验与执行一致性

- **复现与根因：** 新 fixture `10-numeric-json-wire.json` 使用真实 Rust wire
  原始 JSON 词法（不经过 JavaScript `JSON.stringify` 重写）。修复前
  `space_folder_list {"limit":1.0}` / `1e0`、`space_document_read` 的
  `version:0.0` / `from:0.0` / `to:1e0`、`space_suggest` 的 `baseVersion:0.0`
  等虽通过 Rust `check_integer`，随后在 `json.rs` 的
  `required_u64`/`optional_u64` 因 `as_u64()` 对 f64 `1.0` 返回 `None` 而变成
  `INVALID_INPUT`。
- **修复：** `json::integer_value`/`integer_text` 成为校验和执行共享的 JSON
  数字语义：接受 `1`、`1.0`、`1e0`、`0.0`、`-0.0` 及 safe integer 范围内的
  有限整值，拒绝负数、分数、非有限值及 `>9007199254740991`；`required_u64`、
  `optional_u64` 与 `tools.rs` 的 `suggestionId` 数值转换共用它
  （`1.0`/`1e0` → `"1"`）。`check_integer` 使用同一判定，并保留 Zod 的实际
  诊断（如 `limit: -1.0` 的单一 minimum、`suggestionId` union 的 `Invalid
input`、超 safe 且超上限的合并诊断）。
- **覆盖与状态：** 原始 wire fixture 验证接受后能实际读取文档范围/创建建议、
  拒绝不会改变文档/建议计数；Rust 单元测试直接覆盖 `integer_value`、
  `integer_text`、`required_u64`/`optional_u64` 的数值词法；错误分类与既有
  safety/schema 约束未被放宽。

### 0A.3 P1-03 真实 DSH Native Tool Adapter 纳入 Conformance

- **核实：** `adapters/dsh/server/native-tools.ts` 直接把 `args` 交给共享
  `spec.execute`；仓库中没有证据表明外部 DSH 宿主会对 `parameters` 执行完整
  Zod 约束（现有 host 测试仅验证注册的 schema/可序列化与渲染）。因此不能依赖
  宿主二次校验。修复前直接执行真实 DSH native tool 时，`limit:0`、`limit:101`、
  空 `operationId`、非法 author、非法 `status`、非数组 `commentIds`、batch
  item 多余字段等会被接受或绕过，直接测试在修复前失败。
- **修复位置：** 在共享 `createToolSpecs` 包装层、任何业务 handler 之前，用
  canonical `z.object(spec.inputSchema)` 执行验证；MCP SDK 仍先做自己的
  `isError` 校验，DSH native 入口因此也先校验再执行。错误以已知
  `INVALID_INPUT` 进入 DSH 的既有 `toToolDefinition` 错误映射，抛出
  `INVALID_INPUT: Input validation error: Invalid arguments for tool ...: path:
reason`；schema 多 issue 的格式化与 TypeScript MCP SDK 一致。
- **真实三方 conformance：** Runner 现在对每个共享场景分别创建独立 SQLite
  Kernel 并执行 TypeScript MCP、Rust MCP、DSH native adapter 三条真实链路；
  DSH 抛错传输、默认 author `agent`（无 session identity）与缺失可选 host
  links 被显式归一化，所有业务 payload/state/错误分类均独立断言；每个
  schema/error 步骤都验证失败前后业务状态未变。新增
  `test/mcp-audit-remediation.test.ts` 用真实
  `createHarness('SQLite')` + `createToolSpecs` + `toToolDefinition` 直接
  覆盖所列 P1-03 非法参数，并断言文档/建议数不变。

### 0A.4 P2 修复

- **P2-01 Runner 上下文与不透明 Cursor：** 原 runner 将 TypeScript 的归一化
  payload 写入 Rust 的 `$steps`，会把 TS 的 cursor/生成 ID 泄漏给另一实现。
  现每个 Harness 独立保存自己的原始 success payload（用于后继 `$steps`
  resolution），比较时仅对非公共 `nextCursor` token 字节做 masking；分页
  `items`/total/顺序/nextCursor 有无仍严格比较，cursor 跨 runtime 互换不作
  承诺。另修复 runner stdout 分块 UTF-8 解码（`StringDecoder`），避免大
  emoji 响应在 Node chunk 边界被错误替换为 U+FFFD；新增 cursor masking
  单元断言，所有分页 fixture 通过三条路径。
- **P2-02 Schema → Rust Validator 防漂移门禁：** 在 Rust
  `mcp::tools::validate::schema_drift_tests` 中直接读取生成的
  `mcp-contract.json` catalog input schemas，递归派生有效输入和字段类型/
  必填/数组/strict object/枚举/字符串码点边界/整数 safe/float 边界 probes，
  对每个工具运行真实 `validate_schema`。如果新增字段、改类型/枚举/上下限、
  删除必填或放宽 strict object 而 validator 未同步，测试即失败。执行了一次
  受控 mutation 验证：临时给 `space_document_create.inputSchema.properties`
  增加 `driftProbe`（未提交），测试明确失败
  `space_document_create wrong type at driftProbe`（退出 101）；随后
  `npm run generate:mcp-contract` 恢复生成物、生成物与备份逐字节一致、测试
  通过。未引入任何新通用生成器。

### 0A.5 最终验证（返修提交 `73ce016`）

环境同第 0 节（本机 Node `v26.15.0`，CI workflow 仍固定 Node 24）；完整检查
使用工作区 npm cache。所有命令均在最终代码上执行：

| 命令                                                                                   | 结果                                                                                                                                                                                                                                                    |
| -------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `npm run check`                                                                        | **EXIT 0**；**689 tests：682 pass、0 fail、7 skipped**（含 `mcp-audit-remediation` 4 项、conformance 13 项、`mcp-contract` 3 项、typed-service 架构 8 项等完整 Node 集合）。                                                                            |
| `npm run check:coverage`                                                               | **EXIT 0**；review-core **87.97%**（797/906，floor 81.70%）、storage-indexeddb **82.45%**（498/604，80.80%）、storage-sqlite **74.21%**（590/795，73.80%）、transport-http **68.00%**（153/225，62.70%）、transport-mcp **87.83%**（303/345，74.20%）。 |
| `npm run typecheck` / `npm run lint` / `npm run format:check`                          | **EXIT 0**。                                                                                                                                                                                                                                            |
| `npm run check:mcp-contract`                                                           | **EXIT 0**；8 tools / 5 protocol revisions / bridge current；生成物未漂移。                                                                                                                                                                             |
| `npm run check:companion-contract` / `check:companion-codes` / `check:companion-skill` | **EXIT 0**；30 exchanges、72 safe codes、embedded skill/version 均 current。                                                                                                                                                                            |
| `npm run test:companion`（完整 `cargo test --locked`，51 lib unit + integration）      | **EXIT 0**；**89 passed**（含新增 3 个 Rust unit：整数语义/读取、schema-derived drift）。                                                                                                                                                               |
| `cargo clippy --locked --all-targets -- -D warnings` / `cargo fmt --check`             | **EXIT 0**。                                                                                                                                                                                                                                            |
| `npm run verify:dsh-package`                                                           | **EXIT 0**；DSH client/plugin/market、架构与包内容校验通过。                                                                                                                                                                                            |
| `npm run build:browser-extension` + store 模式包校验                                   | **EXIT 0**；25 files verified。                                                                                                                                                                                                                         |
| `npm run pack:check --prefix apps/agent-co-space`                                      | **EXIT 0**。                                                                                                                                                                                                                                            |
| `npm run build:companion`（release）                                                   | **EXIT 0**；macOS arm64 release 3.3 MiB；未引入 Node 运行时。                                                                                                                                                                                           |
| `COSPACE_E2E_CHROME=.../Google Chrome for Testing ... npm run e2e:companion`           | **EXIT 0**；真实 Chrome for Testing + 验证后的 unpacked extension + Native Messaging Host + Rust Companion；**37/37 assertions passed**，identity sha=`73ce016631335896a82a2dfbfb352ffbdcc0e6cc`，含 MCP/文档/Popup/Sidebar/建议决定/离线重连。         |
| `git diff --check`                                                                     | **EXIT 0**。                                                                                                                                                                                                                                            |

### 0A.6 返修代码规模、隔离边界与剩余风险

- 返修 diff（`98acfed..73ce016`）：+1,792 / -100 行；主要增量是 Rust 完整
  schema-derived 测试（约 400 行）、两个共享 fixtures（679 行）、P1 回归
  test/runner 与 Rust 数值/诊断对齐；无新 package、无新依赖、无新 Bridge/
  WASM/FFI、Rust 仍无 Node.js。
- **架构保护：** Phase 1 Review API/Dispatcher、Phase 2 `ReviewToolService`
  端口、Phase 3 Canonical Domain Model/Invariants/Decoder/SQLite/IndexedDB、
  Phase 4 Document Session Controller/React UI 均未重构；仅修复 Kernel
  `normalizeExplanation` 的码点计数与共享边界校验。
- **未改变/已知边界：** Phase 4 Host 发送崩溃窗口等既有技术债仍未处理；
  cursor 仍不承诺跨 runtime 互换（仅非公共字节比较被 mask，业务结果严格
  比较）；`reviewUrl`/`documentLink` 仍是宿主可选 enrichment；本机无 Node 24，
  CI 固定 Node 24；独立交叉目标 C 编译器在本机仍不可用，未声称 Linux/Windows
  交叉编译通过。外部真实 DSH 桌面进程仍未被本仓库自动化启动；DSH 证据是
  其真实插件注册路径/真实 `ToolDefinition` execute/SQLite Kernel 的进程内
  调用链与包验证。
- **状态：** 返修提交 `73ce016631335896a82a2dfbfb352ffbdcc0e6cc`；等待人工
  终审，未合并、未发布、未开启 Phase 6。

## 0. 初始实现验证结果（`dcb4420`，历史记录）

环境：macOS 15/26 宿主（darwin arm64），Node `v26.15.0`（满足仓库 `>=22.22.2`；本机没有 Node 24），Rust `1.100.1` / Cargo `1.100.1`。因为工作区外 `~/.npm` 缓存由其他用户创建，完整检查使用工作区内 `npm_config_cache=.cache/npm-check`；`acceptance` 生命周期测试需要 macOS `ps`。这两项是环境前置条件，未修改测试来放宽。

| 命令                                                                                   | 结果                                                                                                                                                                                                                                         |
| -------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `npm run check`                                                                        | **EXIT 0**；包含 `typecheck`、ESLint、Prettier、`check:install-commands`、`precheck`、全部 Node 测试、`check:copy`。682 tests：675 pass、0 fail、7 skipped（既有平台/宿主条件跳过）。                                                        |
| `npm run check:coverage`                                                               | **EXIT 0**；同一 Node 测试集与覆盖率门禁通过：review-core **87.94%**（floor 81.70%）、storage-indexeddb **82.45%**（80.80%）、storage-sqlite **74.18%**（73.80%）、transport-http **68.30%**（62.70%）、transport-mcp **86.79%**（74.20%）。 |
| `npm run precheck`                                                                     | **EXIT 0**；agents、popup tokens、locales、site-base、companion codes、mcp-contract、node-floor、架构边界全部通过。                                                                                                                          |
| `npm run check:mcp-contract`                                                           | **EXIT 0**；8 tools、5 protocol revisions、bridge contract 与生成文件一致。                                                                                                                                                                  |
| `npm run check:companion-contract` / `check:companion-codes` / `check:companion-skill` | **EXIT 0**；30 条历史 wire 交换、72 safe error codes、skill/version 均一致。                                                                                                                                                                 |
| `npm run test:companion` / `cargo test --locked`                                       | **EXIT 0**；48 unit + 38 integration/doc test（共 86 passed）。                                                                                                                                                                              |
| `cargo clippy --locked --all-targets -- -D warnings` / `cargo fmt --check`             | **EXIT 0**。                                                                                                                                                                                                                                 |
| `npm run check:knip`                                                                   | **EXIT 0**（report-only；无新增依赖/包）。                                                                                                                                                                                                   |
| `npm run verify:dsh-package`                                                           | **EXIT 0**；重新构建 DSH client、plugin、market，架构校验、包内容校验与 `npm pack --dry-run` 通过。                                                                                                                                          |
| `npm run build:browser-extension` + `verify-extension-package.mts <unpacked> --store`  | **EXIT 0**；25 files verified，store 模式通过。                                                                                                                                                                                              |
| `npm run pack:check --prefix apps/agent-co-space`                                      | **EXIT 0**；历史参考包可构建/可打包，未指向用户安装。                                                                                                                                                                                        |
| `npm run build:companion`                                                              | **EXIT 0**；release binary 3,501,056 bytes（约 3.3 MiB），native arm64 Mach-O。                                                                                                                                                              |
| `COSPACE_E2E_CHROME=.../Google Chrome for Testing ... npm run e2e:companion`           | **EXIT 0**；真实 Chrome for Testing + 解包验证后的 extension + Native Messaging Host + Rust Companion；sha=`dcb4420575604efe838f0e56f7e02abd211a91c7`，**37/37 assertions passed**，含 MCP/文档、Popup、Sidebar、建议与决定、离线/重连。     |
| `git diff --check`                                                                     | **EXIT 0**。                                                                                                                                                                                                                                 |

交叉编译检查尝试：`cargo check --target x86_64-unknown-linux-gnu` 与
`cargo check --target x86_64-pc-windows-gnu` 均因本机缺少对应交叉 C 编译器
（`x86_64-linux-gnu-gcc` / `x86_64-w64-mingw32-gcc`，serde/依赖 build script）
未能执行；未声称这两个目标已在本机编译。原生 macOS arm64 编译、release
构建、链接与完整测试通过；平台支持范围未由本次修改扩大。

## 1. 整改前确认的问题

基于 Phase 4 代码（`4fc83b8`）的源码审计和真实实现探针：

1. **公共契约不是单一权威来源。** TypeScript `handlers.ts` 内联 Zod Schema/描述；
   Rust 手工重复实现校验规则与默认值；Rust 的 `catalog.json` 是从历史
   TypeScript Companion 抓取的结果，而非由唯一契约源确定性生成。
2. **Schema 覆盖与错误分类漂移。** Rust 校验层遗漏了多项已公开约束：
   `operationId` 空串、`commentIds` 内空串、`suggestionId=0`/空串、
   `space_suggestion_list.status` 枚举、batch item 的多余字段/文本长度/author
   等。部分 Schema 违规在 Rust 被转成公共错误 envelope，而不是 SDK 的
   `Input validation error` 文本；参数类型错误未统一校验。
3. **评论空状态语义差异。** `status: ""` 在 TypeScript 被归一化为 wildcard
   （返回全部评论），在 Rust 被当作字面空状态（返回空列表）。
4. **文件夹排序差异。** TypeScript 使用宿主 `localeCompare`（受 locale/ICU
   影响），Rust 使用 Unicode 码点字典序；中文、大小写、重音及 emoji 路径顺序
   可观察不同。
5. **会话作者默认差异。** Rust Companion 按公开工具描述使用 `--agent` 或
   已归一化的 MCP `clientInfo.name` 作为默认作者；TypeScript MCP 入口没有
   使用客户端会话身份，导致同一输入落库 `author` 不同（`agent` vs 会话标签）。
6. **协议版本声明漂移。** TypeScript MCP SDK 已支持 5 个协议 revision
   （含 `2024-10-07`），Rust 只声明 4 个。
7. **已有跨语言测试覆盖不足。** `contract.rs` 将捕获的 TypeScript 对话重放到
   Rust stub bridge，验证 wire 形状；没有让两种实现分别经过真实 Review
   Kernel/SQLite 执行业务写、重放、回滚、Unicode 搜索和边界状态并比较领域事实。

基线探针（修改前）实际观察到：`folder-list-order`、`comment-empty-status`、
`create-empty-op`、`suggestion-invalid-status`、`suggestion-id-zero`、
`suggestion-id-empty`、`comment-ids-invalid`、`suggest-invalid-author`、
`batch-invalid-item-field`、`batch-empty`、`default-session-author` 均不同；
具体值见 `/tmp` 探针运行记录（未作为仓库测试依赖）。其中空文本创建经复核在
两种实现都因语义校验返回 `INVALID_INPUT`；架构决定保留该既有行为，新增回归
用例固定它，而不是扩大输入范围。

## 2. 真实 TypeScript / Rust 运行链路

- **生产 TypeScript MCP：** DSH 插件（`adapters/dsh/index.ts`）在 DSH 进程内
  用 `createToolSpecs` 注册 native tools，经 `createKernelReviewToolService` /
  `ReviewToolService` 调用共享 `ReviewKernel` 与 SQLite。认证 HTTP/SSE 与
  SQLite profile 仍在同一 DSH 插件进程。
- **生产浏览器 MCP：** `apps/cospace-companion` 的 Rust 原生可执行文件以
  `mcp` stdio 模式运行，以版本化 socket envelope 访问浏览器 extension 的
  Native Messaging/private bridge；`dispatchKernelBridgeCall` 把请求映射到
  extension 进程中的同一个共享 `ReviewKernel`（IndexedDB 存储）。Companion
  不携带 Node.js，不启动第二个 Kernel。
- **历史/参考路径：** `createMcpServer` 是 MCP facade；`apps/agent-co-space/`
  是历史 Node.js 参考实现，保留用于 wire 契约捕获与测试，不被指向用户安装。
  它复用同一工具契约，不是第二套权威业务实现。浏览器 Popup/Sidebar/独立
  Review 页面走 Review API + Controller/UI，不经 MCP。
- **业务职责：** Review Kernel 拥有领域数据、版本/revision、建议处理、评论
  状态、树、指令、幂等/重放、原子事务；SQLite/IndexedDB 拥有 schema、
  transaction 与持久化；TypeScript DSH/浏览器宿主拥有进程/认证/传输/能力与
  显式适配；Rust Companion 拥有原生生命周期、stdio/Native Messaging/本地 IPC。

## 3. 公共工具实现与所有权矩阵

| 工具                    | TypeScript 执行职责                                                                       | Rust 执行职责                                                            | 权威业务所有者                                                 |
| ----------------------- | ----------------------------------------------------------------------------------------- | ------------------------------------------------------------------------ | -------------------------------------------------------------- |
| `space_document_create` | 契约参数归一化、路径/parent 互斥校验、reference/enrichment；经 `ReviewToolService` 写文档 | 同一校验、路径解析、bridge 转发、结果形状；经 `createDocument` 调 Kernel | Review Kernel；文件夹路径/树不变式在 Kernel，工具层仅解析/映射 |
| `space_document_read`   | 解析 `space:` ref、读取文档/协作指令、UTF-16 range 校验、视图 shaping                     | 同一解析/range/视图 shaping；bridge 调用读取文档/指令                    | Review Kernel 文档/评论/建议/协作数据与权限无关规则            |
| `space_document_find`   | UTF-16 源位置字面量搜索、上下文窗口、cursor/fingerprint                                   | 独立 Rust regex 实现相同规范；bridge 读取文档                            | 工具层搜索规范 + Kernel 文档内容/版本                          |
| `space_folder_list`     | 读取树 snapshot、生成相对路径、码点排序、分页                                             | 同一路径/排序/分页规范；bridge 读取树                                    | Kernel 树数据/顺序；工具层展示排序与分页                       |
| `space_comment_list`    | 评论状态/ID 过滤、分页、`agent` 视图映射                                                  | 同一过滤/分页/shaping 规范；bridge 读取文档                              | Kernel 评论、处理状态与关联                                    |
| `space_suggest`         | Schema/参数校验、作者/操作 ID 归一化、comment 关联分支；经 service 调 Kernel              | 同一校验/作者默认/操作 ID/bridge 映射                                    | Review Kernel（范围/重叠/anchor/元数据/幂等）                  |
| `space_suggestion_list` | 状态/ID 过滤、结果 shaping；经 service 读取历史                                           | 同一枚举/ID/状态处理；bridge `listSuggestions`                           | Review Kernel 建议历史与状态                                   |
| `space_suggest_batch`   | 严格 batch item 校验、作者/操作 ID 归一化、原子提交；经 service 调 Kernel                 | 同一严格校验/默认/bridge 映射；调用 `proposeBatchWithComment`            | Review Kernel 批量原子事务、冲突与重放                         |

## 4. 权威跨语言契约及派生关系

- **权威源：**
  - `packages/agent-contract/src/index.ts`：工具名称集合、共享 Agent guidance、Skill 内容。
  - `packages/transport-mcp/tool-contract.ts`：工具描述、输入 Zod Schema、类型/必需/可选/边界/默认值语义、输出 Schema、annotations、会话作者归一化、公共错误分类的契约输入。
  - `packages/transport-mcp/kernel-bridge.ts`：bridge version、位置参数上限、显式方法表。
  - `packages/diagnostics/src/index.ts`：safe error codes / fault domains。
  - `packages/adapter-contract/`：Review API 请求/结果契约（未改）。
- **派生文件（不可手改）：**
  - `apps/cospace-companion/contract/mcp-contract.json`（生成物：协议 revision、实际 TS server 发布的 catalog、默认值、边界、tool output schemas、错误 envelope 元数据、bridge contract）。
  - `apps/cospace-companion/src/mcp_contract_generated.rs`（由同一 JSON/TS 契约生成并嵌入 Rust 的协议 revision、默认值、边界、bridge version/args、tool names 常量）。
  - `apps/cospace-companion/contract/error-codes.json`（既有 diagnostics 生成链）。
- **历史兼容 fixture：** `apps/cospace-companion/contract/contract.json` 仍是从构建的历史 TypeScript reference Companion 捕获的 wire transcript，由 `tests/contract.rs` 重放；它不覆盖权威工具 Schema/行为，新增了 `2024-10-07` 协议交换与 session author 参数后为 30 exchanges / 17 bridge calls。
- **删除的重复派生文件：** `contract/catalog.json`（418 行）删除，由生成的 `mcp-contract.json.catalog` 取代。
- **生成/漂移：** `npm run generate:mcp-contract` 确定性生成上述 JSON/Rust 文件；`npm run check:mcp-contract` 只比较不写；手改任一生成文件均失败。`test/mcp-contract.test.ts` 还验证生成确定性、契约 schema/output/defaults/bridge 与负向漂移。

## 5. 已统一的行为规范

完整可执行规范见 `docs/mcp-contract.md`，测试 fixtures 即其可执行副本：

- 输入：顶层保持原有未知字段忽略语义；batch item 严格；文本长度按 Unicode
  标量计数；range/offset 一律 UTF-16 code unit，拒绝切开 surrogate pair；
  不隐式做 Unicode normalization。
- 默认值与归一化：`limit=50`、1..100；搜索默认 `caseSensitive=true`；
  建议历史默认 `status="all"`；缺席 operationId 生成紧凑 ID；显式 author
  优先，否则仅在宿主提供会话身份时使用归一化会话标签，否则 Kernel 归一化
  为 `agent`。
- 引用：`space:<percent-encoded id>` 与裸 ID 等价，非法编码为 `INVALID_INPUT`。
- 搜索/排序：字面量、不重叠、源顺序；Unicode simple case-insensitive；
  文件夹路径按 Unicode 码点稳定排序，空结果不含 `nextCursor`。
- 评论：ID/状态过滤先于分页，`total`/`pending` 为过滤后计数；空/省略 status
  是 wildcard。
- 建议：历史状态过滤、空结果、唯一 ID lookup；单条/批量写入由 Kernel 执行
  anchor/overlap/version/operationId/comment-link 与原子回滚规则。
- 协作指令：完整读取合并 global/document；range 读取不附带协作指令。
- 错误：Schema 违规使用 SDK 风格 plain-text `isError`（tool/path/reason 一致）；
  领域/语义/桥错误使用公共错误 envelope；未知工具为 JSON-RPC `-32602`。
- 归一化边界：`reference` 是公共结果；`reviewUrl`/`documentLink` 是宿主可选
  enrichment，不纳入跨语言共同行为；仅显式生成的 `operationId` 归一化，
  其他业务字段/顺序/ID/时间戳保持精确。
- Cursor：作为不透明快照 token，作用域为单次列表/搜索身份与产生它的 runtime/
  profile；不承诺跨实现或跨 profile 互换（测试不新增该承诺）。

## 6. 实际行为差异、修复依据与保留决策

1. **补齐 Rust Schema 校验（由 `tool-contract.ts` 统一约束）：**
   `validate.rs` 按 8 个工具逐项校验字符串边界、整数安全范围/非负/正数、
   枚举、布尔、数组长度、授权 label 格式、batch strict 字段和文本上限；
   保持 SDK Schema 错误与 handler/领域错误的两类输出。修复了空
   operationId、空 commentIds、status/suggestionId、batch item 多余字段等
   实际差异。依据：已公开 JSON Schema 与 TypeScript SDK 行为，以及 Kernel
   authoritative validation；未放宽任何既有约束。
2. **空 status wildcard：** Rust `space_comment_list` 仅在非空 status 时过滤，
   与 TypeScript 及已公开“optional filter”语义一致；空 status 输出全部评论。
3. **稳定文件夹排序：** TypeScript 改为 Unicode code-point comparator，
   与 Rust 稳定排序一致；消除 localeCompare 造成的环境相关顺序漂移。
4. **会话作者：** `normalizeMcpSessionAuthor` 与 Rust session-name 归一化规则
   一致；`createMcpServer` 增加显式 host opt-in `sessionIdentity`，历史
   browser MCP entry 开启，DSH native tool host 不伪造身份（Kernel fallback
   `agent`）。Conformance harness 按真实 browser MCP 配置开启；显式 author
   始终优先。依据：公开 `author` 描述与 Rust Companion 已发布行为。
5. **协议版本：** 生成契约从 TS SDK 的 `SUPPORTED_PROTOCOL_VERSIONS` 获取
   5 个 revision；Rust `version.rs` 使用生成常量，新增 `2024-10-07` 支持；
   两实现未知版本均回退最新 `2025-11-25`。Conformance 对全部 revision 逐一
   实际 initialize。
6. **空文本创建不扩大：** 探针发现两实现当时都以 `INVALID_INPUT` envelope
   拒绝 `text:""`；保留该兼容行为并新增共享回归断言。
7. **未更改：** Kernel 范围/重叠/幂等/事务规则、Review API、存储格式、
   Phase 4 Controller/异步竞态/草稿与发送语义、正式 UI 和 DSH 架构均未改。

## 7. 保留的独立实现及合理性

- 保留 Rust 原生进程、stdio MCP framing、Native Messaging Host、私有 socket
  bridge、健康检查/update/doctor/security 逻辑；不引入 Node、WASM、FFI 或额外
  Bridge 进程。
- 保留 TypeScript DSH 宿主/认证/HTTP/SSE/DSH packaging 与 Review Tool
  service adapter；保留浏览器宿主的 IndexedDB 与 UI/Controller。
- 工具层轻量实现保持独立：TS `findMatches` 与 Rust `find_matches` 分别用
  JS RegExp / Rust regex；TS 与 Rust 各自分页/过滤/shaping/错误映射。
  通过共享规范与真实行为 fixtures 约束可观察语义，不强行统一物理实现。
- 仅共享纯数据/约束/生成常量；没有新增跨语言运行时依赖，没有新增 Package。

## 8. 删除/收敛的重复实现

- 删除生成目录 `apps/cospace-companion/contract/catalog.json`（418 行），
  由权威源生成的 `mcp-contract.json` 取代。
- `handlers.ts` 中重复的内联工具描述/输入 Schema 收敛到
  `tool-contract.ts`，handler 仅绑定执行体。
- Rust 中重复的默认 limit、协议版本、bridge version/arg 上限与 catalog 解析
  改为引用生成契约；校验从部分复刻升级为完整共享约束。
- 未删除仍被生产、测试、兼容或分发使用的模块；`apps/agent-co-space` 与捕获
  contract 保留为历史 compatibility/reference，而非生产入口。

## 9. 共享 Conformance Fixture 结构与覆盖

`apps/cospace-companion/contract/conformance/*.json` 共 10 个语言无关文件、
2,500 行，含 10 个场景组（`create-read-folders`、`search-pagination`、
`comment-filters`、`suggestion-lifecycle-and-filters`、
`suggest-write-replay-atomicity`、`instructions-and-empty-results`、
`generated-operation-ids-and-protocol-errors`、
`text-and-schema-boundaries`、`unicode-length-boundaries`、
`numeric-json-wire`）和 13 个 test 入口（含 catalog、协议、ids 校验与每个
场景）。

每场景通过声明式 seed 在三个独立真实 Kernel 上建立业务基线，再按步骤调用
TypeScript MCP、Rust MCP 与 DSH native adapter；测试辅助解析 `$doc`/`$steps`
等模板，支持确定性重复文本、原始 JSON 数值词法、独立步骤上下文与
`generatedOperationIds` 显式归一化。每个步骤同时断言：

- 权威输出 Schema 与独立 `expect`（成功结果、错误 envelope、Schema 错误
  字段/原因、协议错误）；
- TypeScript、Rust 与归一化 DSH 业务观察一致（宿主传输/默认 author/
  links 允许差异；非公共 cursor token 字节不要求相等）；
- 最终业务状态快照（tree/documents/comment/suggestion history/instructions）
  与独立 state assertions。

覆盖：全部 8 工具的正常/最小/空结果/不存在/非法参数/可选与默认/错误；
中文、emoji、组合字符、Kelvin/ß/İ 等大小写边界；搜索稳定顺序和上下文；
默认 limit 分页与 cursor 分页/过期/非法；评论状态与 ID 过滤、空 status；
建议历史过滤、单条/批量提交、comment 关联、operationId 重放/冲突、批量重叠
和缺 comment 的原子回滚；协作指令合并与 range 省略；UTF-16 surrogate 边界；
空 expected/replacement；JS safe integer 边界/负数/小数；未知工具 JSON-RPC。

## 10. 跨语言差分与真实 Kernel 状态验证

Runner `test/support/mcp-conformance.ts` 不使用预写 Mock 结果：每个场景同时启动
三个独立 SQLite `ReviewKernel`，分别由

1. 实际 TypeScript `createMcpServer` + `createKernelReviewToolService` 执行；
2. 实际 Rust Companion binary（`mcp` stdio）+ 真实本地 socket bridge +
   `dispatchKernelBridgeCall` + 第二个独立 Kernel 执行；
3. 实际 DSH `createToolSpecs` + `toToolDefinition` native adapter execute +
   第三个独立 Kernel 执行。

运行前后比较真实业务事实而非对象/日志：文档内容/版本/revision、树节点、
评论状态与处理关联、建议及状态、操作重放结果、最终状态快照。`npm run
check:case -- test/mcp-conformance.test.ts`：**13/13 pass**。独立断言与差分
比较同时存在；`npm run check` 中亦全部通过。

## 11. 真实宿主 / 分发验证

- DSH：`verify:dsh-package` 重建并验证 `adapters/dsh/dist`；现有真实
  `createDshLocalSpace`/SQLite/ReviewKernel/Review API/Dispatcher/Tool
  registration 集成与 `mcp-host-parity` 测试全部在 `npm run check` 中通过。
  未在本机另起 DSH GUI 进程；没有将 in-process 集成测试声称为外部 DSH
  桌面实例验证。
- Rust Companion：全量 `cargo test`、release build、native macOS arm64
  `otool -L` 仅见系统库（无 Node.js），并完成真实 stdio/CLI/Native Messaging
  contract/limits/doctor/update 测试。
- Chrome Extension：`build:browser-extension` + store 模式解包包验证通过；
  E2E 使用 Chrome for Testing 缓存、验证后的解包包、Native Messaging Host 与
  Rust Companion，37/37 assertions 通过（返修后 `sha=73ce016`）；包含离线
  `EXTENSION_OFFLINE` 与显式重连成功。

## 12. 公共协议兼容性证据

- 8 个工具名称、顺序、描述与输入 Schema 未变；新增契约生成与 test 对全部
  schema 逐项比对。
- Review API 契约/Dispatcher 兼容性测试、类型测试、HTTP 宿主边界测试全绿。
- 历史 Node reference bundle 重新构建并通过 `pack:check`；捕获 wire contract
  更新后 30 exchanges replay 通过。
- 协议已知 revision 全部可通过真实 initialize，未知 future revision 仍回退
  latest；新增 `2024-10-07` 是补齐已存在 TS 支持，不删除旧 revision。
- 会话作者 opt-in 只影响声明提供会话身份的 host；DSH native 行为保持；
  `space_folder_list` 顺序变为跨平台确定性码点序，不改变路径集合/IDs。
- 现有 Node 测试全部通过（675 pass / 7 既有条件 skip），Rust 全量通过。

## 13. 永久防退化门禁

- `npm run check:mcp-contract`（接入 `precheck`/`npm run check`）：检测
  派生 JSON、生成 Rust 常量漂移与手工修改；CI 还执行生成文件 diff 检查。
- `test/mcp-contract.test.ts`：契约 authority/schema/output/defaults/bridge/
  error 断言；负向验证生成物篡改、默认值变更、搜索顺序、评论过滤、公共错误
  码、输出字段缺失、真实差分都会被拒绝。
- `test/mcp-conformance.test.ts`：真实跨语言实现 + DSH native 入口 + 三独立真 Kernel 行为门禁；每个新增/
  修改工具必须有共享场景覆盖。
- Rust `mcp::catalog` / `mcp::tools` 测试：生成 catalog 工具集合必须同时等于
  `TOOL_NAMES` 与 Rust handler table；负向构造多余/缺失工具会失败。
- `test/typed-service-architecture.test.ts` + `scripts/lib/typed-service-architecture.mts`：
  类型驱动的 `ReviewToolService` 边界检查，新增 MCP 工具代码不得直接引用
  或构造 `ReviewKernel`（除明确 adapter 文件）；现有 Phase 1–4 架构门禁保留。
- CI：`verify` job 增加 `cargo build --locked ...` 与生成文件 diff 检查；
  `check-pr-scope` 将新生成器纳入 extension 范围。既有 release extension +
  Companion round-trip workflow/action 保留。

## 14. 工程规模、依赖、产物与复杂度

- Package 数量：**14 workspaces 不变**；npm dependencies 无新增，Cargo
  dependencies 无新增，无新 crate/包/运行时框架。
- 生产代码（TS/Rust 相关文件）：约 3,880 行；相对基线 gross +942 / -133，
  净增约 809 行（主要来自完整 Rust 参数校验与契约源/生成常量；未新增业务
  架构层）。TS `handlers.ts` 683→562（-121）抵消了部分契约源外移。
- 测试代码：新增约 1,743 行（runner、conformance/contract 测试、负向架构
  测试）；共享 fixtures 1,821 行；生成脚本 260 行；生成契约 JSON 1,531 行。
- 生成物：`mcp-contract.json` 45,728 bytes / 1,531 行；Rust 生成常量 42 行；
  删除旧 `catalog.json` 418 行。
- 分发：extension ZIP 约 2.1 MiB、25 files；Rust release binary 3,501,056
  bytes；未新增 Node.js 运行时或 Bridge 进程。
- 复杂度控制：复用现有 `agent-contract`、`adapter-contract`、`transport-mcp`、
  companion contract/generator、Node/Rust test runner；没有新建通用生成平台、
  没有将内部 domain types 全部 JSON Schema 化；没有重构 Phase 1–4。

## 15. 剩余风险与明确未处理项

1. **Phase 4 Host 发送可靠性边界保留为技术债：** resolveTarget 已创建会话但
   send 尚未持久化的崩溃窗口、部分客户端通过评论状态推断发送结果而非严格
   operationId 绑定、多客户端并发发送的进一步验证；本阶段未改 Host 协议或
   Phase 4 语义，保留既有 unknown/显式重试行为。跨语言 MCP 改动未触碰这些路径。
2. Cursor 不承诺跨 runtime/profile 互换；若未来需要，需先设计共享 signing/
   state identity 公共协议，本阶段不新增承诺。
3. `reviewUrl`/`documentLink` 是宿主能力差异，输出 Schema 允许但跨语言共同
   行为比对排除；不是缺失业务字段。
4. 交叉编译本机受工具链限制；CI/平台发布仍需各自平台编译验证（未扩大支持
   面）。
5. Schema 错误文本保留 MCP SDK/Zod 风格，测试固定工具/路径/原因；未来 SDK
   升级若改变措辞，需要更新共享 fixtures 与 Rust validator 诊断，不改变
   公共语义分类。
6. 本机只有 Node v26.15.0，未本地复现 CI Node 24；CI workflow 仍固定 Node 24，
   代码未使用超出仓库 Node >=22.22.2 要求的本地 API。
7. 历史 Node.js `apps/agent-co-space` 未删除：仍用于 wire contract 捕获/
   reference compatibility；安装入口已明确不指向它，后续若迁移契约捕获
   才能单独评估删除。

## 16. 全局架构治理复核（Phase 1–5）

- **Phase 1 API 契约：** `adapter-contract` 仍是 Review API 唯一权威；运行时
  校验与 Dispatcher 未绕过，兼容性/架构测试全绿。
- **Phase 2 服务接口：** `ReviewToolService` 仍是 MCP 工具执行强类型端口；
  DSH/browser adapter 显式装配；新增静态门禁禁止 MCP 工具层直接引用/构造
  `ReviewKernel`，无动态业务反射/隐式 fallback。
- **Phase 3 领域模型：** `review-core` 保持唯一领域事实与不变量，SQLite /
  IndexedDB 共享 decoder/storage contract，历史数据迁移测试通过；本次未改
  数据库/存储格式。
- **Phase 4 客户端状态：** Document Session Controller/异步生命周期/草稿保护/
  版本/重试语义保持，相关测试通过；本次未触碰 React UI 或 Session Controller。
- **Phase 5 跨语言：** MCP 工具公共契约单一源、确定性派生、共享行为 fixtures、
  真实三入口/三独立 Kernel 差分、永久门禁与真实 E2E 形成闭环；Rust 保持原生。

### 当前模块职责与依赖方向

`agent-contract` → `transport-mcp/tool-contract` → 生成 MCP contract/常量 →
TypeScript MCP/Rust Companion；`transport-mcp/handlers/service` →
`ReviewToolService` → `kernel-service` 或 private `kernel-bridge` →
`ReviewKernel`（SQLite/IndexedDB）；`diagnostics` 提供错误码约束并生成
Companion error tables；`review-ui`/Document Session Controller 只消费契约化
服务，不拥有领域持久化事实。

### 权威业务事实与关键不变量

- 业务事实/规则所有权：Review Kernel、SQLite/IndexedDB schema/事务；
- 公共工具形状/默认值/输出/错误语义：`tool-contract.ts` + `diagnostics`；
- Review API：`adapter-contract`；Bridge wire/version/method：`kernel-bridge.ts`；
- 不得在工具层复刻或绕过领域规则；不得手改生成物；新增/修改工具必须同时
  更新权威契约、共享场景与各语言/宿主入口；Rust 不引入 Node 运行时。

## 17. 分支与提交

- 分支：`feat/phase-5-cross-language-conformance`（从 `main@4fc83b8` 创建）
- 初始实现提交：`dcb4420575604efe838f0e56f7e02abd211a91c7`
- 初始验收报告提交：`98acfed86b9a3a0736d64fcb40e1d3911569029b`
- 最终审计返修提交：`73ce016631335896a82a2dfbfb352ffbdcc0e6cc`
- 最终报告更新提交：本文件所在后续 docs-only 提交
- 用户原有的 4 个未跟踪 `docs/*-plan-*.md` / review 笔记未纳入本次提交、未修改。
- 未自行合并、未创建 PR、未打 release tag。
