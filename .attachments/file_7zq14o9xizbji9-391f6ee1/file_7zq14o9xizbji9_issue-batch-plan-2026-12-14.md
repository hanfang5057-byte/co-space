# CoSpace Issue 分批整改计划

更新于 2026-12-15（北京时间）。GitHub 共有 **63 个未关闭 Issue**，其中 **39 项待处理、21 项已合并待发布、3 项人工追踪**。第 1–4 批保留原记录，第 5–12 批重新编排。复审依据见[历史 PR 审查报告](merged-pr-review-2026-12-15.md)。

## 下一步

1. **先接续 #169 和 #165**。#169 正在开发，#165 的 PR #239 已要求修改。两项都声明了 `test/**`，错开写入。#232 只改验收文档，可与 #169 同轮。
2. **优先修复队列与安装**。第 6 批拆成两轮，#240 与 #243 共用队列测试，#241 与 #242 共用安装资源。#244 先隔离快照，再由 #209 验证实际候选包。
3. **发布前重验**。新增 #240–#246，补充 #193、#206、#209、#210、#211。原 R1 只记录当时的 macOS 结果，不覆盖并发安装、Windows 卸载或后续候选包。

| 当前状态 | 数量 | 处理方式 |
|---|---:|---|
| `agent:in-progress` / `agent:pr-open` | 1 + 1 | 沿用在途工作和已有 PR |
| `agent:ready` | 21 | 按优先级和资源派发 |
| `agent:deferred` | 16 | 前置已满足的有 #172、#185、#186、#202、#209，其他 11 项等待前置 |
| `release:pending` | 21 | 第 1–4 批 16 项，另有 5 项见已合并清单 |
| `tracker` | 3 | 维护者按证据收尾 |

## 执行与勾选规则

- 批次和轮次是建议顺序。任务行所列「前置」来自 GitHub 的 `Blocked by`。前置进入 `release:pending` 或以完成原因关闭后，再按实时状态核对领取资格。文档没有改变 GitHub 依赖或标签。
- 每批由一个协调器按[批次协议](agent-automation.md)调度。按宿主可用容量、在途任务、写入路径和独占资源决定并发数。轮内可并行，轮间有冲突的任务错开，空位可提前承接无冲突且满足前置的任务。优先级沿用 Issue 正文。
- 每单独立 worktree、`codex/issue-N` 分支和面向 `dev` 的 PR。只由维护者串行合并。更新到最新 `dev` 后复验，提示合并前执行 `node scripts/agent/batch.mts readiness P`，仅在 `ready: true` 时提示。#243 完成前额外人工核对四项必跑技术检查均为 SUCCESS。
- 任务勾选代表已合并到 `dev`。验收与发布分别记录，按[发布手册](releasing.md)核对候选 SHA、产物摘要、平台、宿主版本及检查结果。缺失、跳过或失败均记录阻塞，完成计划不会自动发布。

## 阶段 1 · 线上止损与验收基础（12 项）

### 第 1 批 · 修复指引与隔离环境

- [x] [#189](https://github.com/hanfang5057-byte/co-space/issues/189) **P0** 修正无效 repair-host 指引并在注册冲突现场给出恢复步骤
- [x] [#192](https://github.com/hanfang5057-byte/co-space/issues/192) **P0** 隔离扩展开发环境与正式 Host、WorkBuddy 配置及 Skill
- [x] [#181](https://github.com/hanfang5057-byte/co-space/issues/181) 统一验收 CLI、隔离环境和资源回收
- [x] [#207](https://github.com/hanfang5057-byte/co-space/issues/207) 关键验收缺失、跳过或零用例时阻止对应发布

### 第 2 批 · 安装回滚与数据保护

- [x] [#190](https://github.com/hanfang5057-byte/co-space/issues/190) **P0** 安装注册失败时恢复旧入口并报告各阶段结果
- [x] [#108](https://github.com/hanfang5057-byte/co-space/issues/108) 浏览器分块备份恢复时校验清单和 SHA-256
- [x] [#184](https://github.com/hanfang5057-byte/co-space/issues/184) 在独立 Profile 中验收真实 DSH 插件（前置 [#181](https://github.com/hanfang5057-byte/co-space/issues/181)）
- [x] [#167](https://github.com/hanfang5057-byte/co-space/issues/167) 建立 Popup 状态矩阵和截图回归测试

### 第 3 批 · 卸载恢复与真实宿主

- [x] [#191](https://github.com/hanfang5057-byte/co-space/issues/191) **P0** 卸载区分未安装、外部注册和删除失败，避免误报已清理
- [x] [#182](https://github.com/hanfang5057-byte/co-space/issues/182) 拆分扩展与 Rust Companion 端到端场景并采集证据（前置 [#181](https://github.com/hanfang5057-byte/co-space/issues/181)）
- [x] [#183](https://github.com/hanfang5057-byte/co-space/issues/183) 支持 Agent 在隔离浏览器中探索式验收（前置 [#181](https://github.com/hanfang5057-byte/co-space/issues/181)）
- [x] [#160](https://github.com/hanfang5057-byte/co-space/issues/160) 浏览器扩展：补齐 Ardot 管理页「本机连接器未配置」状态并实现安装引导

### 阶段验收

- [x] **R1 · 第 3 批后，安装紧急修复**。用真实候选包人工验证首装、开发版冲突、失败回滚、卸载和重装。确认正式注册、用户配置和 Skill 未被开发流程改写。（2026-12-15 验收：macOS arm64 本地构建候选 0.3.8，安装流程 88/88 断言；Chrome for Testing 隔离开发 Host、真实 WorkBuddy 切换/恢复通过；恢复失败残留有 Rust 单测；Windows 暂未确认，已同意跳过）

## 阶段 2 · 已完成的产品行为修复（4 项）

### 第 4 批 · 保护 Skill 与验证真实交互

- [x] [#194](https://github.com/hanfang5057-byte/co-space/issues/194) 保护自定义 Skill，备份失败必须停止替换
- [x] [#195](https://github.com/hanfang5057-byte/co-space/issues/195) 验证并修正 doctor 的 IPC ping 与 status 路由
- [x] [#196](https://github.com/hanfang5057-byte/co-space/issues/196) 从真实发送按钮验证评论确认、去重与失败重试
- [x] [#171](https://github.com/hanfang5057-byte/co-space/issues/171) 清除 Popup 在线管理页旧配置区域及废弃状态模型（前置 [#167](https://github.com/hanfang5057-byte/co-space/issues/167)、[#160](https://github.com/hanfang5057-byte/co-space/issues/160)）

## 阶段 3 · 在途任务、复审修复与产品验收（24 项）

### 第 5 批 · 接续在途工作与返工（3 项）

- [ ] [#169](https://github.com/hanfang5057-byte/co-space/issues/169) 第 1 轮 · P1 **进行中** 将文档树、变更同步等 SQLite 业务测试迁至 ReviewKernel（沿用当前 worktree，不重复领取）
- [ ] [#232](https://github.com/hanfang5057-byte/co-space/issues/232) 第 1 轮 · P3 记录 macOS Chrome for Testing 的模拟钥匙串规则

- [ ] [#165](https://github.com/hanfang5057-byte/co-space/issues/165) 第 2 轮 · P1 **返工** 引入 Knip 双模式扫描和 TypeScript 未使用检查（在 [PR #239](https://github.com/hanfang5057-byte/co-space/pull/239) 返工，处理重复导出、引用来源及动态成员标记，重新测试和复审）

若 PR #239 等待 CI 或复审，释放开发槽位后可提前启动第 6 批。先检查 #169 是否仍占用测试目录。

### 第 6 批 · 修复交付队列、安装回滚和卸载（8 项）

- [ ] [#240](https://github.com/hanfang5057-byte/co-space/issues/240) 第 1 轮 · P1 **新增** 修复人工合并后队首自动同步报 ambiguous-pr 并返回新 SHA（复现 #226 合并后的失败，核对同步后的 SHA）
- [ ] [#241](https://github.com/hanfang5057-byte/co-space/issues/241) 第 1 轮 · P1 **新增** 防止并发安装失败回滚覆盖另一轮成功安装（覆盖先启动的安装失败、后启动的安装已成功）
- [ ] [#244](https://github.com/hanfang5057-byte/co-space/issues/244) 第 1 轮 · P2 **新增** 隔离指定 SHA 的 workspace 依赖，防止混入本地修改（检查实际打包输入来自目标提交）
- [ ] [#197](https://github.com/hanfang5057-byte/co-space/issues/197) 第 1 轮 · P1 服务被阻断时实际打开诊断弹窗并验证脱敏

- [ ] [#243](https://github.com/hanfang5057-byte/co-space/issues/243) 第 2 轮 · P2 **新增** 合并就绪判定必须要求四项必跑技术检查明确成功（必跑项 SKIPPED、NEUTRAL 均须阻断）
- [ ] [#242](https://github.com/hanfang5057-byte/co-space/issues/242) 第 2 轮 · P1 **新增** Windows 保留含额外值或子键的注册并区分读取失败（Windows 实机核对附加值、子键和不可读注册）
- [ ] [#209](https://github.com/hanfang5057-byte/co-space/issues/209) 第 2 轮 · P1 **补充** DSH 在真实受支持宿主验证候选 npm 包后才能发布（前置 [#207](https://github.com/hanfang5057-byte/co-space/issues/207)、[#184](https://github.com/hanfang5057-byte/co-space/issues/184)。用普通文本假包反证，确认宿主加载候选 tgz）
- [ ] [#201](https://github.com/hanfang5057-byte/co-space/issues/201) 第 2 轮 · P1 用真实 Chromium 验证 IndexedDB 升级、中断及跨标签恢复

**回归检查**：用隔离仓库复现队首同步和必跑项跳过，用临时安装目录复现双安装竞争。Windows 没有实测结果时将 #242 标为待验证，不能沿用 R1 的跳过决定。

### 第 7 批 · 安装失败反馈、连接状态和验收证据（7 项）

- [ ] [#193](https://github.com/hanfang5057-byte/co-space/issues/193) 第 1 轮 · P1 **补充** Skill 下载、校验与写入失败统一返回非零及部分安装摘要（保留用户编辑，区分保护性跳过和实际失败）
- [ ] [#199](https://github.com/hanfang5057-byte/co-space/issues/199) 第 1 轮 · P1 在构建后的双语页面验证安装命令复制和下载入口
- [ ] [#203](https://github.com/hanfang5057-byte/co-space/issues/203) 第 1 轮 · P2 补齐 HTTP、SSE 和 MCP 故障路径及存储回放验证

- [ ] [#204](https://github.com/hanfang5057-byte/co-space/issues/204) 第 2 轮 · P2 解压前约束归档内容并暂存验证可执行文件
- [ ] [#245](https://github.com/hanfang5057-byte/co-space/issues/245) 第 2 轮 · P2 **新增** 拒绝零断言、失败断言与通过结论矛盾的场景报告（同时核验断言集合与证据摘要）
- [ ] [#246](https://github.com/hanfang5057-byte/co-space/issues/246) 第 2 轮 · P3 **新增** 修正 SemVer 数字预发布标识的前导零和精度问题（保留稳定版和预发布版排序回归）

- [ ] [#172](https://github.com/hanfang5057-byte/co-space/issues/172) 第 3 轮 · P1 修复 Agent 复制反馈、提示词选择与连接状态残留（前置 [#171](https://github.com/hanfang5057-byte/co-space/issues/171)）

#172 与 #200 修改同一组 Popup 文件，建议合并 #172 后再验证复制内容。#245 的成功、失败和零断言样本供 #185 复用。

### 第 8 批 · 打通安装、数据恢复与真机验收（6 项）

- [ ] [#200](https://github.com/hanfang5057-byte/co-space/issues/200) 第 1 轮 · P1 验证 Popup 实际复制的安装与配置提示词并补齐 MCP 接入步骤

- [ ] [#202](https://github.com/hanfang5057-byte/co-space/issues/202) 第 2 轮 · P2 用打包扩展验证导出、跨 Profile 导入与失败恢复（前置 [#108](https://github.com/hanfang5057-byte/co-space/issues/108)）
- [ ] [#205](https://github.com/hanfang5057-byte/co-space/issues/205) 第 2 轮 · P2 首装校验签名发布清单并说明安装入口信任边界

- [ ] [#198](https://github.com/hanfang5057-byte/co-space/issues/198) 第 3 轮 · P2 验证工作台与侧栏真实滚动和工具栏可见性
- [ ] [#206](https://github.com/hanfang5057-byte/co-space/issues/206) 第 3 轮 · P1 **补充** 用候选归档及最终脚本执行原生安装全周期测试（前置 [#189](https://github.com/hanfang5057-byte/co-space/issues/189)、[#190](https://github.com/hanfang5057-byte/co-space/issues/190)、[#191](https://github.com/hanfang5057-byte/co-space/issues/191)、[#193](https://github.com/hanfang5057-byte/co-space/issues/193)、[#194](https://github.com/hanfang5057-byte/co-space/issues/194)、[#204](https://github.com/hanfang5057-byte/co-space/issues/204)。加入 #241 并发回滚和 #242 Windows 注册保留场景）

- [ ] [#185](https://github.com/hanfang5057-byte/co-space/issues/185) 第 4 轮 · P1 让批量 PR 验收 Skill 调度真机场景并汇总合并建议（前置 [#182](https://github.com/hanfang5057-byte/co-space/issues/182)、[#183](https://github.com/hanfang5057-byte/co-space/issues/183)）

**建议顺序**：#205 的首装校验先进入最终脚本，再由 #206 验收。#241、#242 是 #206 新增场景的修复来源，未验证时记录缺口。

- [ ] **R2 · 安装体验与数据保护**。核对三平台首装、升级、并发失败、卸载和重装。验证 doctor、MCP 回读、发送确认、诊断弹窗、滚动、两处复制内容及跨 Profile 恢复。确认 DSH 缺宿主或假包时阻断发布。

## 阶段 4 · 发布流程与跨产品验证（5 项）

### 第 9 批 · 发布验证与故障回归（5 项）

- [ ] [#210](https://github.com/hanfang5057-byte/co-space/issues/210) 第 1 轮 · P1 **补充** Companion 发布绑定同一提交的 CI、原生安装结果与实际桥接（前置 [#206](https://github.com/hanfang5057-byte/co-space/issues/206)、[#207](https://github.com/hanfang5057-byte/co-space/issues/207)、[#208](https://github.com/hanfang5057-byte/co-space/issues/208)、[#195](https://github.com/hanfang5057-byte/co-space/issues/195)。拒绝文本假包，实际运行候选程序并验证桥接）

- [ ] [#211](https://github.com/hanfang5057-byte/co-space/issues/211) 第 2 轮 · P1 **补充** 扩展商店上传复用已验收 ZIP，明确 PR、dev 和发布检查范围（前置 [#207](https://github.com/hanfang5057-byte/co-space/issues/207)、[#200](https://github.com/hanfang5057-byte/co-space/issues/200)。补齐四条验收脚本路径单独变更时的 E2E 触发测试）

- [ ] [#212](https://github.com/hanfang5057-byte/co-space/issues/212) 第 3 轮 · P1 官网脚本与发行资产联合验收并核对上线版本（前置 [#199](https://github.com/hanfang5057-byte/co-space/issues/199)、[#206](https://github.com/hanfang5057-byte/co-space/issues/206)）

- [ ] [#186](https://github.com/hanfang5057-byte/co-space/issues/186) 第 4 轮 · P3 验证 Codex 与 WorkBuddy 真实客户端的安装配置和 MCP 调用（前置 [#182](https://github.com/hanfang5057-byte/co-space/issues/182)、[#183](https://github.com/hanfang5057-byte/co-space/issues/183)）

- [ ] [#213](https://github.com/hanfang5057-byte/co-space/issues/213) 第 5 轮 · P2 将五个已复现的漏检样本纳入定向变异回归（前置 [#196](https://github.com/hanfang5057-byte/co-space/issues/196)、[#197](https://github.com/hanfang5057-byte/co-space/issues/197)、[#198](https://github.com/hanfang5057-byte/co-space/issues/198)、[#199](https://github.com/hanfang5057-byte/co-space/issues/199)、[#200](https://github.com/hanfang5057-byte/co-space/issues/200)）

#209 与 #210 共享发布验收脚本和测试。#210 与 #211 共享 CI，按顺序合并并在最新 dev 复验。#186 需要独占桌面，缺少真实客户端时保留待验状态。

- [ ] **R3 · 发布流程与供应链**。分别演练 Companion、DSH、扩展和官网的成功与失败路径。核对签名、候选包摘要、实际加载来源、商店 ZIP 和部署回读，五个故障样本须分别触发对应断言。

## 阶段 5 · 历史代码与工程治理（10 项）

### 第 10 批 · 建立增量检查并迁移旧入口测试（5 项）

- [ ] [#166](https://github.com/hanfang5057-byte/co-space/issues/166) 第 1 轮 · P2 自动检测未使用的 CSS 选择器和双语翻译键

- [ ] [#170](https://github.com/hanfang5057-byte/co-space/issues/170) 第 2 轮 · P1 建立残留增量门禁、只减不增的基线和 CI 自动报警（前置 [#165](https://github.com/hanfang5057-byte/co-space/issues/165)、[#166](https://github.com/hanfang5057-byte/co-space/issues/166)）

- [ ] [#168](https://github.com/hanfang5057-byte/co-space/issues/168) 第 3 轮 · P2 迁移旧 URL 导航测试到实际 DSH 与浏览器入口
- [ ] [#178](https://github.com/hanfang5057-byte/co-space/issues/178) 第 3 轮 · P2 扩展已合并分支与 Worktree 的安全清理范围并汇总批次清理结果

- [ ] [#137](https://github.com/hanfang5057-byte/co-space/issues/137) 第 4 轮 · P3 基于批次报告汇总交付质量与返工情况（前置 [#136](https://github.com/hanfang5057-byte/co-space/issues/136)）

#166 和 #170 都声明了 scripts/** 与 test/**，按顺序实施。#137 与 #178 共用批次报告，先完成清理结果记录，再汇总返工。

### 第 11 批 · 清理旧实现与历史协议（3 项）

- [ ] [#173](https://github.com/hanfang5057-byte/co-space/issues/173) 第 1 轮 · P2 清理共享工作台旧导航、导出及协作样式和双语文案（前置 [#166](https://github.com/hanfang5057-byte/co-space/issues/166)）

- [ ] [#174](https://github.com/hanfang5057-byte/co-space/issues/174) 第 2 轮 · P2 隔离仅供历史数据构造的旧 SQLite 服务实现（前置 [#169](https://github.com/hanfang5057-byte/co-space/issues/169)）

- [ ] [#175](https://github.com/hanfang5057-byte/co-space/issues/175) 第 3 轮 · P2 核查旧 Local Server 错误码并清理无引用协议和辅助导出（前置 [#165](https://github.com/hanfang5057-byte/co-space/issues/165)）

#173 和 #175 共享 UI 与翻译目录，#174 和 #175 共享存储与协议资源，逐项复验。

### 第 12 批 · 移除旧 Companion 并复扫（2 项）

- [ ] [#179](https://github.com/hanfang5057-byte/co-space/issues/179) 第 1 轮 · P2 移除旧 Node.js Companion 参考实现并保留 Rust 协议回归测试（前置 [#175](https://github.com/hanfang5057-byte/co-space/issues/175)）

- [ ] [#176](https://github.com/hanfang5057-byte/co-space/issues/176) 第 2 轮 · P2 全仓复扫、清零历史残留基线并固化长期检查规范（前置 [#170](https://github.com/hanfang5057-byte/co-space/issues/170)、[#172](https://github.com/hanfang5057-byte/co-space/issues/172)、[#173](https://github.com/hanfang5057-byte/co-space/issues/173)、[#168](https://github.com/hanfang5057-byte/co-space/issues/168)、[#174](https://github.com/hanfang5057-byte/co-space/issues/174)、[#175](https://github.com/hanfang5057-byte/co-space/issues/175)）

先合并 #179，再运行 #176，使最终扫描覆盖移除旧 Node.js Companion 后的仓库。

- [ ] **R4 · 治理收尾**。确认固定协议夹具及 Rust 回归通过，全仓复扫没有未解释残留。按产品影响决定是否另行发布。

## 其他已合并待发布项（5 项）

第 1–4 批之外的合并记录按同一口径勾选。#208 从原第 7 批移至此处，#233 的并发能力以 #237 的后续调整为准。

- [x] [#149](https://github.com/hanfang5057-byte/co-space/issues/149) [Agent] 建立按目标分支串行交付的 PR 队列（[PR #180](https://github.com/hanfang5057-byte/co-space/pull/180)）
- [x] [#150](https://github.com/hanfang5057-byte/co-space/issues/150) [Agent] 自动同步队首 PR 与 dev，并按变更影响增量复审（[PR #188](https://github.com/hanfang5057-byte/co-space/pull/188)）
- [x] [#151](https://github.com/hanfang5057-byte/co-space/issues/151) [Agent] 统一 PR 可合并判定，人工合并后自动推进下一项（[PR #215](https://github.com/hanfang5057-byte/co-space/pull/215)）
- [x] [#208](https://github.com/hanfang5057-byte/co-space/issues/208) [平台] 修复 macOS 临时目录误判并明确原生测试阻断策略（[PR #229](https://github.com/hanfang5057-byte/co-space/pull/229)）
- [x] [#233](https://github.com/hanfang5057-byte/co-space/issues/233) [Agent] 让 cospace-batch 按依赖和优先级并行开发，保持串行交付（[PR #235](https://github.com/hanfang5057-byte/co-space/pull/235)）

- [ ] **发布核对**。逐项核对上述 5 项与第 1–4 批 16 项的晋级快照和发布结果。仅在成功晋级后确认对应 Issue 已关闭。

## 人工维护的追踪单

按各追踪单自身的验收条件核对证据，由维护者手动收尾。

- [ ] [#107](https://github.com/hanfang5057-byte/co-space/issues/107) CoSpace 审计未完成事项总追踪
- [ ] [#187](https://github.com/hanfang5057-byte/co-space/issues/187) CoSpace 批量 PR 真机验收能力（macOS）
- [ ] [#214](https://github.com/hanfang5057-byte/co-space/issues/214) CoSpace 安装、全仓测试有效性与发布流程整改（2026-12-14）
