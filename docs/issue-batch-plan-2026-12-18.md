# CoSpace Issue 分批修复计划（2026-12-18 实时基线）

本计划以 2026-12-18 的 GitHub 实时状态为准：仓库 `hanfang5057-byte/co-space` 当前 **37 个开放 Issue**、**2 个开放 PR**，`main` 为 `008a4f2`（`fix: cross-platform verification and clean-env test prebuild (#279)`）。上一版 2026-12-14 计划记录 63 个开放 Issue，当前为 37 个；差异主要来自 12-15 至 12-16 的合并、关闭，以及 #268 移除自动化后的收口。上一版的统计、分支和进度均已过期，本版不沿用其结论。

## 0. 先看结论

1. **先收口在途 PR 和已合未关项**：#278、#280 两个 draft PR 先完成复核合并；#200 的代码已由 #254 合入并在 `main` 复核，做发布证据核对后关闭，不重新开发。
2. **安装/注册是 P1 主关键路径**：#241 → #242 → #204 → #205 → #206 必须串行，五单连续占用 `installer`、`native-host-registration`、`companion-assets`。
3. **`browser-test-profile` 是全局最紧资源**：批 2–6 的浏览器、扩展、官网、发布验收几乎都声明了它，后段实际并行度会降到 1。除非宿主能提供彼此隔离且被明确批准的多个 profile，否则不要并发。
4. **4 个 Issue 已失去代码基线**：#137、#178、#240、#243 依赖的 `scripts/agent/**`、`.agents/skills/**`、`docs/agent-automation.md` 和 `agent-*` 工作流已被 #268 删除，不能按原文修复；建议关闭，或在恢复自动化后重写。
5. **当前没有 `dev` 分支**：远端只有 `main` 和两个 `fix/*` 分支；PR 现在面向 `main`。旧队列 `mergeReadiness` 的 `base === 'dev'` 条件、`agent:ready`/`agent:deferred`/`release:pending`/`tracker` 标签在当前开放 Issue 上也不存在。本计划借用旧队列的排序语义，但不能直接运行旧的 `npm run agent`。

## 1. 实时状态

### 1.1 Issue 统计

| 分类 | 数量 | Issue | 处理方式 |
|---|---:|---|---|
| 在途 PR（非 Issue，不计入合计） | 2 | PR #278、#280 | 优先复核、合并 |
| 已合入待关闭 | 1 | #200 | 核对发布证据后关闭 |
| P1 可开发 | 11 | #170、#197、#199、#201、#206、#209、#210、#211、#212、#241、#242 | 按依赖和资源排入批 2–5 |
| P2 可开发 | 15 | #166、#168、#173、#174、#175、#176、#179、#198、#202、#203、#204、#205、#213、#244、#245 | 按依赖和资源排入批 2–6 |
| P3 可开发 | 3 | #186、#232、#246 | 空位承接或放到后段 |
| 已失效/需重写 | 4 | #137、#178、#240、#243 | 暂不开发，建议关闭或重开 |
| 人工追踪单 | 3 | #107、#187、#214 | 维护者按证据收尾 |
| **Issue 合计** | **37** | | 另含 2 个在途 PR |

### 1.2 PR 与 Issue 的实时关联

- **#200**：PR #254 已于 2026-12-16 合入；当前 `main` 的 Popup 文案、install 脚本说明和 `test/browser-popup.test.ts` 已包含“合并 mcpServers、保留其他服务、不自动改 `mcp.json`”的内容。Issue 仍开放，是在等发布晋级后的关闭动作。
- **#197**：PR #252 已关闭且**未合并**，需要按当前 `main` 重做。
- **#199**：PR #253 已关闭且**未合并**，需要按当前 `main` 重做。
- **#209/#210**：PR #271（候选溯源校验）只修复了发布链路的一部分，两个 Issue 的“候选文件必须是目标包、必须实际运行/桥接”等验收仍未完成。
- **#179**：Phase 6 的范围包含历史 Node 参考实现；当前 `apps/agent-co-space/` 已无安装器和 CLI，但仍保留版本常量、Native Host 配置和旧 wire-contract 参考实现。Issue 仍有效，范围已缩小。
- **#174、#168、#175、#176、#203**：Phase 2–6 改动了存储、文档会话、Review API、MCP 契约和工程简化，Issue 正文中的行号和文件可能漂移；开始前必须在 `main` 重新复现。
- **#278/#280**：均为 draft，均面向 `main`，未关联开放 Issue；属于独立集成 PR，旧队列的“关联 PR”路径不会自动选中它们，需要人工优先处理。

**依赖核查**：本计划引用的已关闭前置 #108、#136、#165、#169、#182–#184、#189–#196、#207、#208 均为 `COMPLETED`，没有以 `NOT_PLANNED` 关闭的依赖；因此依赖门按“已完成”处理，而不是按“已关闭”猜测。

### 1.3 规则来源与当前偏差

用户指定的 `docs/agent-automation.md` 和 `scripts/agent/queue.mts` 在当前 `main` 上**不存在**。两者是在 PR #268（`chore: remove automated PR delivery workflow`）中被删除的；本计划从 #268 的删除 diff 恢复了原始内容，并按其中的规则排序：

- **队列排序**：有 PR 的任务优先；同优先级按 Issue 号从小到大；`agent:deferred` 后置；`Blocked by` 未完成、`assigned`、`needs-human`、`do-not-merge`、`agent:blocked`、`release:pending`、`tracker` 不进入普通开发队列。
- **独占资源**：Issue 正文的 `Exclusive-Resources` 是硬约束；同一资源在同一轮只能有一个写入者。
- **写入面**：Issue 正文的 `Write-Scope` 用于判断是否重叠；同一文件或同一目录不得并行写入。
- **返修上限**：单个 Issue 在一个批次内最多两次返修；达到两次后置为 `agent:deferred` 并报告阻塞。基础设施失败只允许重跑已完成的匹配 CI，三次基础设施报告后停止自动推进。
- **人审**：受保护路径必须由维护者复核；旧流程由 `Check human approval` 环境门禁承担，该工作流也已随 #268 删除，当前以 `CODEOWNERS` + 人工复核 + 人工合并为准。
- **合并就绪**：四项必跑技术检查（`Verify workspace (ubuntu-latest, Node 24)`、`Verify Rust Companion (ubuntu-latest)`、`Minimum Rust version (1.85)`、`DSH on its declared Node floor`）必须为 `SUCCESS`；缺失、跳过、`NEUTRAL` 都不能算通过。

**当前不能直接运行旧自动化**：
- 没有 `dev` 分支，旧 `mergeReadiness` 会以 `base` 阻止所有面向 `main` 的 PR。
- 当前 37 个开放 Issue 只有 `area:*` 标签，没有 `agent:ready`、`agent:deferred`、`release:pending`、`tracker` 等队列标签；旧 `plan()` 会直接过滤掉它们。
- `scripts/agent/**`、`agent-*` 工作流和 `.agents/skills/**` 均已删除。

因此，下面是一份**人工批次计划**：沿用旧规则的优先级、依赖、独占资源和返修上限，但不依赖旧标签和旧 CLI。如果团队要恢复自动化，应先单独完成分支模型、标签、工作流和基线的迁移，不要在本计划中夹带恢复。

## 2. 批次总览

| 批次 | 目标 | 包含 Issue | 轮次 | 最大并行 | 主要独占资源 |
|---|---|---|---:|---:|---|
| 批 1 | 收口在途 PR 与已合未关项 | PR #278、#280；#200、#232 | 1 | 3 | 无（只读/文档） |
| 批 2 | P1 止损：安装并发、诊断、DSH 候选、官网、协议、IDB | #241、#197、#209；#242、#199、#203；#204、#201、#244 | 3 | 3 | installer、native-host、browser、release-ci、dsh-host、review-protocol |
| 批 3 | 安装归档/签名/全周期、备份、滚动、协议清理、旧 Node 移除 | #205、#202；#206、#174、#198；#175、#245；#179、#168 | 4 | 3 | installer、companion-assets、browser、native-host、review-protocol、dsh-host |
| 批 4 | 治理门禁、官网联合验收、SemVer | #166、#212、#246；#170、#173 | 2 | 3 | workspace-tooling、extension-locales、site-build、release-ci |
| 批 5 | 发布绑定与定向变异回归 | #210；#211；#213 | 3 | 1 | release-ci、browser、companion-assets、native-host、review-protocol |
| 批 6 | 最终复扫与真实客户端 | #176；#186 | 2 | 1 | workspace-tooling、browser、dsh-host、native-host、shared-desktop |

批次是**顺序门**：上一批占用的写入面和独占资源释放后，下一批才整体开始。文档类任务和只读核对可以在空位提前做，但不能改变批次顺序。

## 3. 分批明细

### 批 1 · 收口在途 PR 与已合未关项

**目标**：先把已有工作和已合并结果收干净，避免后续批次在旧 PR 上反复 rebase；同时固定新的 `main` 基线。

| 轮次 | 项目 | 优先级 | 动作 | 依赖 | 资源/冲突 |
|---|---|---|---|---|---|
| R1 | PR #278 | — | 转 ready、完成四项必跑、人工复核后合并 | 无 | 触碰 Popup、扩展 locales、`scripts/check-pr-scope.mts`、`test/check-pr-scope.test.ts`；与 #200 的验收面重叠，必须先合 |
| R1 | PR #280 | — | 转 ready、完成四项必跑、人工复核后合并 | 无 | 触碰 `scripts/lib/architecture-dependencies.mts`、`scripts/verify-adapter-boundaries.mts`、架构测试；与 #170/#176/#213 的测试面重叠，必须先合 |
| R1 | #200 | P1 | 只读核对 #254 内容已在 `main`；核对 #269 晋级快照后关闭 | #254 已合 | 不写代码；复核 `test/browser-popup.test.ts` 与中英文提示词 |
| R1 | #232 | P3 | 更新 `docs/acceptance.md` 的 macOS 模拟钥匙串说明 | 无 | 仅文档；可与两个 PR 并行 |

**受保护路径/人审**：
- #278：`.github/actions/companion-round-trip/action.yml`、`scripts/check-pr-scope.mts`、`test/check-pr-scope.test.ts`。
- #280：`scripts/lib/architecture-dependencies.mts`、`scripts/verify-adapter-boundaries.mts`、`test/architecture-dependencies.test.ts`。
- #200、#232：无受保护路径；但 #200 关闭前必须核对发布证据，不以“代码已合并”代替晋级确认。

**出口**：两个 PR 合并；`main` 更新后所有后续分支重新基于新 `main`；#200 关闭或留下明确的发布阻塞记录；#232 文档合入。

### 批 2 · P1 止损

**目标**：先修会造成数据损坏或误报成功的 P1：并发安装回滚、诊断弹窗、DSH 候选包、官网复制、IndexedDB 升级。三条车道（安装、浏览器、DSH/发布）在本批内可以并行。

| 轮次 | Issue | 优先级 | 动作 | 依赖 | 独占资源/冲突 |
|---|---|---|---|---|---|
| R1 | #241 | P1 | 并发安装失败回滚不得覆盖另一轮成功安装 | 无 | installer + native-host；安装车道起点 |
| R1 | #197 | P1 | 阻断状态下真实打开诊断弹窗并验证脱敏 | PR #252 关闭未合，重做 | browser-profile；浏览器车道起点 |
| R1 | #209 | P1 | DSH 候选 npm 包必须在真实宿主加载后才能发布 | #207、#184 已关闭 | dsh-host + release-ci；与安装/浏览器车道不冲突 |
| R2 | #242 | P1 | Windows 卸载保留额外值/子键并区分读取失败 | 等 #241 释放 `install/install.ps1` | installer + native-host；与 #241 同文件，必须串行 |
| R2 | #199 | P1 | 构建后双语页面验证复制与下载入口 | #207 已关闭；等 #209 释放 release-ci、#197 释放 browser | site-build + browser + release-ci |
| R2 | #203 | P2 | HTTP/SSE/MCP 故障路径与存储回放 | 无阻断依赖；本轮先占用 review-protocol | review-protocol |
| R3 | #204 | P2 | 解压前约束归档并暂存验证可执行文件 | 等 #242 释放 installer | installer + companion-assets |
| R3 | #201 | P1 | 真实 Chromium 验证 IndexedDB 升级、中断、跨标签恢复 | 等 #199 释放 browser、#203 释放 review-protocol | browser + review-protocol |
| R3 | #244 | P2 | 隔离指定 SHA 的 workspace 依赖 | 等 #209 释放 dsh-host | dsh-host |

**受保护路径/人审**：
- #241、#242、#204：`install/**`、`apps/cospace-companion/src/install.rs`。
- #197：`packages/review-ui/**`、`test/browser-diagnostics-surface.test.ts`、`apps/browser-extension/review-entry.tsx`（无 CODEOWNERS 保护，但属于行为修复，仍需独立复审）。
- #199：`scripts/verify-site-install-command.mts`、`.github/workflows/ci.yml`。
- #209：`.github/workflows/publish-dsh.yml`、`scripts/verify-dsh-package.mts`、`docs/releasing.md`、`scripts/lib/release-acceptance.mts`、`test/check-scope.test.ts`。
- #203：`packages/transport-http/http-handler.ts`、`packages/transport-mcp/**`。
- #201：`scripts/e2e-companion.mts`。
- #204：`scripts/verify-companion-assets.mts`。

**验证出口**：安装并发用例（#241）、Windows 卸载/注册用例（#242，缺 Windows 环境则标 blocked，不能记通过）、诊断弹窗 Chromium 用例（#197）、官网构建后复制用例（#199）、传输故障与回放用例（#203）、真实 Chromium IDB 用例（#201）、隔离 DSH 验收（#244）、DSH 发布 dry run（#209）。

### 批 3 · 安装归档、备份与协议清理

**目标**：把安装链路从“能装”推进到“可验证、可回滚、可签名”，同时完成备份恢复、滚动可见性、协议清理和旧 Node Companion 移除。

| 轮次 | Issue | 优先级 | 动作 | 依赖 | 独占资源/冲突 |
|---|---|---|---|---|---|
| R1 | #205 | P2 | 首装校验签名发布清单并说明信任边界 | 等 #204 释放 installer/assets | installer + companion-assets + release-ci |
| R1 | #202 | P2 | 打包扩展验证导出、跨 Profile 导入与失败恢复 | #108 已关闭；等 #201 释放 browser | browser + review-protocol + native-host |
| R2 | #206 | P1 | 用候选归档和最终脚本跑原生安装全周期 | #204 完成；#189/#190/#191/#193/#194 已关闭；建议等 #205 | installer + assets + native-host + agent-config + release-ci |
| R2 | #174 | P2 | 隔离仅供历史数据构造的旧 SQLite 服务实现 | #169 已关闭；等 #244 释放 dsh-host | review-protocol + dsh-host |
| R2 | #198 | P2 | 验证工作台与侧栏真实滚动和工具栏可见性 | 等 #202 释放 browser | browser |
| R3 | #175 | P2 | 核查旧 Local Server 错误码并清理无引用协议 | #165 已关闭；等 #174 释放 review-protocol | review-protocol + extension-locales + companion-contract |
| R3 | #245 | P2 | 拒绝零断言、失败断言与通过结论矛盾的场景报告 | 等 #206 释放 native-host、#202 释放 browser | browser + native-host |
| R4 | #179 | P2 | 移除旧 Node Companion 参考实现并保留 Rust 协议回归 | #175 完成；等 #205/#206 释放 release-ci/assets | workspace-tooling + companion-contract + companion-assets + release-ci + review-protocol |
| R4 | #168 | P2 | 迁移旧 URL 导航测试到实际 DSH 与浏览器入口 | 等 #174 释放 dsh-host、#245 释放 browser | browser + dsh-host |

**软依赖说明**：#206 的 `Blocked by` 只列到 #204，但其验收要消费 #205 产生的最终脚本和签名清单；本计划把 #205 放在 #206 前，属于有意为之的优先级倒置，需在 #206 的描述中确认，或把 #205 正式补进依赖。

**受保护路径/人审**：
- #205：`install/**`、`scripts/verify-companion-assets.mts`、`.github/workflows/build-companion.yml`、`docs/edgeone-makers-deployment.md`。
- #206：`scripts/**` 中的 `check-*`/`verify-*`/`lib`、`.github/workflows/build-companion.yml`。
- #174：`scripts/verify-adapter-boundaries.mts`。
- #175：`apps/cospace-companion/contract/**`、`packages/transport-mcp/**`、`packages/diagnostics/**`。
- #245：`scripts/lib/companion-e2e-report.mts`、`scripts/e2e-companion.mts`。
- #179：`release/**`、`.github/**`、`package.json`/`package-lock.json`、`AGENTS.md`、`apps/cospace-companion/contract/**`、`apps/cospace-companion/tests/contract.rs`、`apps/agent-co-space/native-host-config.ts`。
- #168：`packages/review-ui/src/document-navigation.ts`、`adapters/dsh/client/index.tsx`、`apps/browser-extension/review-entry.tsx`（无 CODEOWNERS 保护，需独立复审）。

**注意**：#179 的写入范围仍列有已删除的 `scripts/agent/pr-guard.mts`；#170 也列有同一路径。开工时先从范围中移除，避免把已删除文件当成待改文件。

**验证出口**：签名清单三平台离线复验（#205）、双 Profile 备份恢复（#202）、原生安装全周期（#206，含 #241/#242 的故障样本）、存储/迁移/覆盖率（#174）、浏览器滚动行为（#198）、诊断/传输/语言包/Rust 契约（#175）、场景报告反例（#245）、旧 Node 引用扫描与 Rust 契约回归（#179）、两宿主导航测试（#168）。

### 批 4 · 治理门禁与站点联合验收

**目标**：建立只减不增的残留门禁，清理旧 UI/文案，完成官网与发行资产的联合验收，并顺手修掉 SemVer 预发布比较。

| 轮次 | Issue | 优先级 | 动作 | 依赖 | 独占资源/冲突 |
|---|---|---|---|---|---|
| R1 | #166 | P2 | 检测未使用 CSS 选择器和双语翻译键 | 无 | workspace-tooling + extension-locales |
| R1 | #212 | P1 | 官网脚本与发行资产联合验收并核对上线版本 | #199、#206 完成 | site-build + companion-assets + installer |
| R1 | #246 | P3 | 修正 SemVer 数字预发布的前导零和精度 | 无 | release-ci；作为空位任务提前 |
| R2 | #170 | P1 | 建立残留增量门禁、只减不增基线和 CI 报警 | #166 完成 | workspace-tooling + release-ci |
| R2 | #173 | P2 | 清理共享工作台旧导航、导出、协作样式和双语文案 | #166 完成 | browser + extension-locales + dsh-host |

**受保护路径/人审**：
- #166：`scripts/check-theme.mts`、`scripts/check-locales.mjs`、`package.json`/`package-lock.json`。
- #212：`scripts/verify-site-install-command.mts`、`scripts/verify-companion-assets.mts`、`docs/edgeone-makers-deployment.md`。
- #170：`scripts/**` 中的 `check-*`/`verify-*`、`.github/workflows/ci.yml`、`package.json`。
- #246：`scripts/compare-semver.mts`、`test/semver-order.test.ts`（无 CODEOWNERS 保护）。
- #173：`packages/review-ui/**`、`packages/locales/**`（无 CODEOWNERS 保护，需独立复审）。

**验证出口**：`check:theme`/`check:locales`/`check:scope -- tooling`（#166）；`build:site:release` + 资产验证 + 只读上线核对（#212）；`test/semver-order.test.ts` 与 CLI 退出码（#246）；`check:residue` + `npm run check` + CI 反例（#170）；两宿主双语/暗色/窄屏/编辑器/导出菜单回归（#173）。

### 批 5 · 发布绑定与定向变异回归

**目标**：把候选产物、CI、原生安装、实际桥接和商店 ZIP 绑定到同一提交；再用五个已复现漏检样本建立定向变异回归。该批几乎全部共享 `release-ci`、`browser-test-profile`、`companion-assets`、`native-host-registration`，只能串行。

| 轮次 | Issue | 优先级 | 动作 | 依赖 | 独占资源/冲突 |
|---|---|---|---|---|---|
| R1 | #210 | P1 | Companion 发布绑定同一提交的 CI、原生安装和实际桥接 | #206、#207、#208、#195 完成 | assets + release-ci + native-host + browser + review-protocol |
| R2 | #211 | P1 | 扩展商店上传复用已验收 ZIP，明确 PR/main/发布检查范围 | #200、#207 完成；等 #210 | browser + release-ci + native-host + assets + review-protocol |
| R3 | #213 | P2 | 把五个已复现漏检样本纳入定向变异回归 | #196、#197、#198、#199、#200 完成；等 #211 | browser + site-build + extension-locales + release-ci + workspace-tooling |

**受保护路径/人审**：
- #210：`.github/workflows/build-companion.yml`、`.github/workflows/ci.yml`、`.github/actions/companion-round-trip/**`、`docs/releasing.md`、`scripts/lib/release-acceptance.mts`、`test/check-scope.test.ts`。
- #211：`.github/workflows/ci.yml`、`.github/workflows/e2e-companion.yml`、`.github/workflows/publish-browser-extension.yml`、`.github/actions/companion-round-trip/**`、`scripts/check-pr-scope.mts`、`test/check-pr-scope.test.ts`。
- #213：`scripts/check-scope.mts`、`.github/workflows/**`。

**验证出口**：无生产凭据的发布 dry run、候选二进制实际运行与 MCP 桥接（#210）；已验收 ZIP 的摘要一致性与触发矩阵（#211）；五个故障样本分别触发断言、还原后全绿（#213）。

### 批 6 · 最终复扫与真实客户端

**目标**：在治理项和旧 Node 移除完成后做一次全仓复扫，清零临时基线；最后补 Codex/WorkBuddy 真实客户端证据。

| 轮次 | Issue | 优先级 | 动作 | 依赖 | 独占资源/冲突 |
|---|---|---|---|---|---|
| R1 | #176 | P2 | 全仓复扫、清零历史残留基线、固化长期检查规范 | #170、#173、#168、#174、#175 完成；建议等 #179、#213 | workspace-tooling + extension-locales + browser + dsh-host |
| R2 | #186 | P3 | 验证 Codex 与 WorkBuddy 真实客户端的安装配置和 MCP 调用 | #182、#183 已关闭；等 #211 释放 native-host/browser/protocol | native-host + shared-desktop + browser + agent-config + review-protocol |

**受保护路径/人审**：
- #176：`AGENTS.md`、`docs/task-index.md`、`scripts/**` 中的 `check-*`/`verify-*`。
- #186：`apps/cospace-companion/**`、`scripts/**` 验收场景；需遵循 `apps/cospace-companion/AGENTS.md`。

**条件**：#186 需要 macOS 上的真实 Codex/WorkBuddy 和共享桌面互斥；缺客户端、需登录或无法隔离时标记 blocked，不得用协议模拟结果代替，也不阻塞前五个批次。

## 4. 依赖与资源冲突

### 4.1 关键依赖链

```text
#166 ─→ #170 ─→ #176
  └───→ #173 ─→ #176

#175 ─→ #179 ─→ #176（建议顺序，非 GitHub 正式 Blocked by）

#204 ─→ #206 ─→ #210
             └──→ #212
#199 ───────→ #212

#200 ─→ #211

#197 ┐
#198 ├──→ #213
#199 │
#200 ┘

#170 / #173 / #168 / #174 / #175 ─→ #176
```

### 4.2 独占资源时间线（同一行内严格串行）

| 资源 | 顺序 |
|---|---|
| `installer` | #241 → #242 → #204 → #205 → #206 → #212 |
| `native-host-registration` | #241 → #242 → #202 → #206 → #245 → #210 → #211 → #186 |
| `browser-test-profile` | #197 → #199 → #201 → #202 → #198 → #245 → #168 → #173 → #210 → #211 → #213 → #176 → #186 |
| `release-ci` | #209 → #199 → #205 → #206 → #179 → #246 → #210 → #211 → #213 → #176 |
| `review-protocol` | #203 → #201 → #174 → #175 → #179 → #210 → #211 → #186 |
| `companion-assets` | #204 → #205 → #206 → #179 → #212 → #210 → #211 |
| `dsh-host` | #209 → #244 → #174 → #168 → #173 → #176 |
| `workspace-tooling` | #179 → #166 → #170 → #176 |
| `extension-locales` | #175 → #166 → #173 → #213 → #176 |
| `site-build` | #199 → #212 → #213 |
| `shared-desktop` | #186（单独占用） |

### 4.3 可并行度

- **建议槽位**：3 个开发槽 + 1 个只读复核/文档槽。
- **批 1**：最多 3（两个 PR 复核 + 文档）；没有代码写入冲突。
- **批 2**：最多 3；三条车道分别为安装（#241/#242/#204）、浏览器（#197/#199/#201）、DSH/协议（#209/#244/#203）。
- **批 3**：最多 3（R2：#206 ∥ #174 ∥ #198）；R1/R3/R4 为 2。
- **批 4**：最多 3（#166 ∥ #212 ∥ #246）；R2 为 2。
- **批 5、批 6**：实际为 1；`release-ci`、`browser-test-profile`、`native-host-registration` 被连续占用。
- **总瓶颈**：`browser-test-profile`。如果只能提供一份共享 profile，后段不要尝试并行；如果有多份隔离 profile，也必须先按 Issue 的 `Exclusive-Resources` 逐项解除，不能仅凭“目录不同”判定安全。

## 5. 受保护路径与人审

以下路径按当前 `.github/CODEOWNERS` 需要 `@hanfang5057-byte` 复核。旧自动审批工作流已删除，因此不再有“环境审批”作为兜底；所有合并都必须人工完成，代理不得批准、合并、开启 auto-merge 或发布。

| 批次 | 受保护/高风险路径（涉及的 Issue） |
|---|---|
| 批 1 | `.github/**`（#278）、`scripts/check-*`（#278）、`scripts/lib/**`（#280）、`scripts/verify-*`（#280）、`test/architecture-dependencies.test.ts`（#280）、`test/check-pr-scope.test.ts`（#278） |
| 批 2 | `install/**`（#241/#242/#204）、`apps/cospace-companion/src/install.rs`（#242）、`.github/workflows/publish-dsh.yml`（#209）、`docs/releasing.md`（#209）、`scripts/verify-*`（#199/#204/#209）、`scripts/lib/**`（#209）、`scripts/e2e-companion.mts`（#201）、`scripts/check-*`（#209）、`packages/transport-http/http-handler.ts`（#203）、`test/check-scope.test.ts`（#209） |
| 批 3 | `install/**`（#205/#206）、`.github/workflows/build-companion.yml`（#205/#206）、`scripts/verify-*`（#205）、`scripts/e2e-companion.mts`（#202/#245）、`scripts/lib/**`（#245）、`apps/cospace-companion/contract/**`（#175/#179）、`release/**`（#179）、`AGENTS.md`（#179）、`package.json`/`package-lock.json`（#179）、`apps/cospace-companion/tests/contract.rs`（#179）、`apps/agent-co-space/native-host-config.ts`（#179） |
| 批 4 | `scripts/check-*`（#166/#170）、`package.json`/`package-lock.json`（#166/#170）、`.github/workflows/ci.yml`（#170）、`scripts/verify-*`（#212） |
| 批 5 | `.github/workflows/**`（#210/#211/#213）、`.github/actions/**`（#210/#211）、`docs/releasing.md`（#210）、`scripts/lib/**`（#210）、`scripts/check-pr-scope.mts`（#211）、`test/check-pr-scope.test.ts`（#211）、`scripts/check-scope.mts`（#213）、`test/check-scope.test.ts`（#210） |
| 批 6 | `AGENTS.md`（#176）、`scripts/check-*`/`verify-*`（#176）、`apps/cospace-companion/AGENTS.md`（#186） |

**人审要求**：
- 受保护路径的 PR 必须有维护者明确复核意见；不能只凭“CI 绿”合并。
- 行为修复必须附负例或 `Falsification`：故意破坏时非零退出，恢复后归零；文档/重构/依赖变更写“不适用”及原因。
- 数据安全相关（#174、#201、#202、#242、#241）必须给出备份、失败回滚、不可读记录保留的证据。
- 日志与证据不得包含文档正文、评论、建议、提示词、凭据、Cookie、本地路径、完整 URL 或原始异常。

## 6. 暂不纳入普通开发队列的 Issue

| Issue | 原因 | 建议 |
|---|---|---|
| #240 | 目标文件 `scripts/agent/batch.mts`、`scripts/agent/worktree.mts`、`.github/workflows/agent-batch-advance.yml`、`test/agent-*.test.ts` 已被 #268 删除；无法复现 `ambiguous-pr` | 关闭为已失效；若恢复自动化，按新实现重写验收 |
| #243 | 目标 `scripts/agent/queue.mts` 已删除，正文引用的 L277/L325 不存在 | 关闭为已失效；恢复自动化后重开 |
| #137 | 交付质量汇总依赖 `scripts/agent/**`、`docs/agent-automation.md`、`docs/agent-report-v1.json`，均已删除 | 关闭或转为新的只读报表需求 |
| #178 | 工作树清理依赖 `scripts/agent/worktree.mts`、`batch.mts`、`report.mts`、`docs/agent-automation.md`、`.agents/skills/cospace-batch/SKILL.md`，均已删除 | 关闭；如仍需清理，按当前 `main` 重新设计 |
| #107 | 审计总追踪单，子单 #108–#114 均已 `COMPLETED` 关闭，正文未更新 | 维护者核对后关闭 |
| #187 | macOS 真机验收追踪单，只剩 #186 未完成 | 保留，批 6 完成后关闭 |
| #214 | 2026-12-14 整改总追踪单，正文仍引用 `dev`、505 项测试和 0.3.7 证据 | 先按 `main` 重新基线，再由维护者逐项关闭 |
| #200 | 代码已合并，不属于开发项 | 批 1 核对发布证据后关闭，不重新开发 |

## 7. 执行规则

1. **分支与 PR**：当前 `main` 是唯一长期分支。每个 Issue 一个短分支（建议 `fix/issue-N-...` 或 `feat/issue-N-...`），一个面向 `main` 的非 draft PR，正文包含独立的 `Closes #N`、范围、风险、测试结果、受保护路径和 `Falsification`。
2. **先复现再修复**：Issue 正文中的 `dev 0e0d5bd` 行号仅作线索；开工时先在 `main 008a4f2` 或最新 `main` 复现，确认文件、行号和失败行为仍然存在。Phase 2–6 已改动 #168、#174、#175、#176、#179、#203 的相关代码，禁止照抄旧行号。
3. **排序**：已有 PR 优先；同优先级按 Issue 号从小到大；`Blocked by` 未完成不进入队列；`agent:deferred` 等价状态后置。P3 只作为空位填充（如 #232、#246），不得挤占 P1/P2 的独占资源；一旦造成等待就后移。当前没有旧标签，以上由协调者人工维护。
4. **不重叠**：同一 `Exclusive-Resources` 或同一 `Write-Scope` 文件/目录不得同轮并行。批 2–6 的安装、浏览器、发布、协议四条资源线按第 4.2 节串行。
5. **返修上限**：单个 Issue 在一个批次内最多两次返修；第二次失败后置为 deferred 并报告阻塞，不再自动重试。基础设施失败只重跑已完成的匹配 CI；三次基础设施报告后停止推进。
6. **检查选择**：先用 `npm run check:case -- <test-file> [case]` 复现和回归；再跑 `npm run check:scope -- <module>`；受保护路径、共享内核、存储、跨组件或高风险变更跑 `npm run check`；覆盖率用 Node 24 跑 `npm run check:coverage`。跳过或未匹配的选中用例按失败处理。
7. **合并就绪**：四项必跑检查必须为 `SUCCESS`；缺失、跳过、`NEUTRAL`、取消、超时均为阻塞。另需维护者复核、无未解决讨论、分支为最新 `main` 且无冲突。不得由代理批准、合并、开启 auto-merge 或发布。
8. **发布分离**：代码合并、候选包晋级、商店上传、官网部署、真实宿主验收分别记录；缺平台、缺宿主或缺证据时标记 blocked，不以合并代替发布验收。

## 8. 里程碑

| 里程碑 | 完成条件 |
|---|---|
| M1 · 批 1 | #278、#280 合并；#200 关闭或记录发布阻塞；#232 合入；所有后续分支基于新 `main` |
| M2 · 批 2 | 安装并发、Windows 卸载、诊断弹窗、官网复制、传输故障、真实 IDB、隔离 DSH、DSH 候选发布均有成功与失败证据 |
| M3 · 批 3 | 签名清单、双 Profile 备份、原生安装全周期、存储隔离、滚动行为、协议清理、旧 Node 移除、两宿主导航全部完成 |
| M4 · 批 4 | 残留门禁、官网联合验收、SemVer 修复完成；`check:residue` 进入 `npm run check` |
| M5 · 批 5 | Companion/扩展发布绑定同一 SHA 与候选摘要；五个漏检样本可独立触发断言 |
| M6 · 批 6 | 全仓复扫无未解释残留；Codex/WorkBuddy 真机证据完成或明确 blocked；三个 tracker 按证据关闭 |

## 9. 需要团队确认

1. **分支模型**：是否确认继续使用 `main` 单分支 + 短分支 PR，还是恢复 `dev`？若恢复，需要先补分支保护、发布晋级和队列基线，本计划的 PR 目标要整体改写。
2. **自动化是否恢复**：若要恢复 `npm run agent`、`agent-*` 标签和 `Check human approval`，应单独立项；本计划不把恢复自动化夹带进修复批次。
3. **#205 与 #206 的顺序**：是否把 #205 正式补进 #206 的 `Blocked by`，避免后续按优先级把 #206 提前。
4. **失效 Issue 处理**：#240、#243、#137、#178 是否直接关闭；若保留，需明确“恢复自动化后再评估”，不能继续占用批次。
5. **环境可用性**：#242 需要 Windows 隔离注册环境；#206 需要 macOS/Linux/Windows；#186 需要 macOS 的 Codex/WorkBuddy 和共享桌面。缺环境时计划中对应项保持 blocked，不记通过。
6. **#200 关闭依据**：确认 #269 晋级快照已包含 #254，再按发布手册关闭；若发布记录不完整，保留 Issue 并记录缺失证据。
