# 浏览器 Companion 功能重塑方案

本文盘点 `apps/cospace-companion` 今天承担的全部功能，指出结构性缺口，给出"保留 / 增加 / 减少"的取舍与分阶段落地顺序。与 `docs/companion-self-update-design.md` 互补：那篇定自更新机制，本篇定功能边界。

## 1. 定位与边界

一句话：**Companion 是"浏览器内核"到"Agent"之间的本地传输与宿主，不承担业务判断。**

四条不变原则：

1. 一个二进制承担两个角色（`mcp` stdio 服务 / `host` Native Messaging 宿主），不拆包、不引入 Node 运行时。
2. 业务规则全部在扩展侧的 review kernel；Companion 只做参数校验、转发、结果整形。
3. 本地只有用户私有 IPC，不出网（除自更新下载）。
4. 不写别人的配置：只登记自己的 Native Messaging manifest，Agent 配置只打印不落盘。

## 2. 现状盘点

### 2.1 四张对外面

| 面 | 内容 | 位置 |
| --- | --- | --- |
| CLI（9 条，其中 `repair-host` 是 `install-host` 的别名） | `mcp` / `host <origin>` / `install-host` / `repair-host` / `uninstall-host` / `doctor [--json]` / `show-skill` / `version` / `help` | `src/main.rs` |
| MCP | 8 个工具 + `initialize`（只读 `protocolVersion`）+ `skills/list`、`resources/read` 与 CLI `show-skill` 三处 skill 出口（同一常量） | `src/mcp/` |
| Bridge | `ping`、`update.status` / `update.check` / `update.start`、任意内核方法的 `mcp-request` 转发、`bridge-in-use` 与 `update-switching` 两个裸通知 | `src/host.rs` |
| 安装/更新 | 4 个浏览器（chrome/edge/brave/chromium）manifest 登记、稳定可执行文件、扩展 ID 白名单；自更新 11 个阶段 + 锁 + 状态文件 + 握手确认 | `src/install.rs`、`src/update/` |

### 2.2 运行时事实

- **并发**：每个 agent 各起一个 `mcp` 进程；host 每连接一线程，回包按请求 id + `owner` 路由（`host.rs`）。多 agent 并发是既有能力，不是新增。
- **限制**：Native Message 1 MiB、Bridge 上行 900 KiB、单次调用 15 s、待回包等待 60 s、建连 5 s、心跳 60 s、扩展侧陈旧窗口 3 min。
- **profile**：仅 `COSPACE_BROWSER_PROFILE` 环境变量，在 `src/paths.rs` 做白名单清洗。
- **观测**：无结构化日志；`doctor` 只看本地注册事实，明确不声称浏览器已连接。

### 2.3 内核可达面（关键数字）

8 个工具实际只打到 **6 个内核方法**：`createDocument`、`readReviewDocument`、`getTreeSnapshot`、`propose`、`proposeWithComment`、`readInstructions`。

内核另有且今天 Agent 完全够不到的能力：`createFolder`、`moveNode`、`deleteFolder`、`deleteDocument`、`listSpaces`、`decide`（建议决策）。

Bridge 是**通用转发**（`dispatchKernelBridgeCall`），所以补工具不需要动 host，只需校验 + schema + 契约快照。

### 2.4 更新机制盘点（检查 vs 应用）

| 类型 | 触发方 | 频率 / 条件 | 现状 |
| --- | --- | --- | --- |
| 检查 | Companion 内部定时器 | 起服务时查一次；此后每 **24 h** 一次，检查失败时 **1 h** 重试（`CHECK_INTERVAL` / `FAILURE_RETRY_INTERVAL`） | 已有，但时钟挂在 host 进程上：浏览器没启动过就没有这个定时器，也没有常驻 daemon |
| 检查 | 扩展 popup | 打开时一次；进行中每 2.5 s 轮询 | 已有 |
| 检查 | 扩展 popup「检查更新」 | 用户手动强制 | 已有 |
| 应用 | 扩展 popup 按钮 | 需 bridge 通 + `capabilities.start` + 身份为 `popup.html` + `available\|retryable` | **唯一已实现的执行入口** |
| 应用 | 重跑安装脚本 | 用户手动，全量重装（含 skill） | 已有，但会覆盖安装目录 |
| 应用 | `update --install` | 拟增（A4） | 无 |

结论：**检查是自动的，应用永远是用户触发的**——没有任何后台静默替换二进制的路径，这是有意的。

另外两个容易被忽略的对象：

- **扩展自身**：走浏览器商店，扩展侧只给出 `UPDATE_EXTENSION` 提示，不参与二进制更新。
- **skill**：`update/mod.rs` 明确"不碰 Agent 配置与 skill"。安装器把 skill 写到 Agent 目录并按版本校验、且**保留用户改过的版本**；二进制里另有一份内嵌副本供 MCP `resources/read` / `skills/list`。于是自更新后，磁盘那份可能落后于内嵌那份——见 P8。

## 3. 问题

| 编号 | 问题 | 影响 |
| --- | --- | --- |
| P1 | 会话身份只有随机 `instanceId` + 版本；`initialize` 把 `clientInfo` 丢掉 | 面板只能说"2 个会话"，不能说"Cursor 还是 0.3.5"；`versionMismatch` 无法定位到人 |
| P2 | 没有统一健康口：扩展只能拼 `ping` + 心跳 + `update.status` | 诊断要三段拼；`doctor` 与扩展两套事实，容易出现"命令行正常、面板没连" |
| P3 | 浏览器侧不可用（未安装 / 协议不匹配 / 扩展坏）时没有命令行自更新或自检路径 | 用户只能重跑安装脚本；协议不匹配恰恰是最需要自更新的时刻 |
| P4 | 工具面窄于内核面（6 个方法 / 8 个工具），缺整理类动作 | Agent 能写文档不能建文件夹、不能移动；复杂任务退化成一堆文档 |
| P5 | 双通道冗余：`update.status` 与 `update.check` 语义重叠；`bridge-in-use` 裸消息与 `exclusiveAccess` 字段表达同一件事；心跳无条件每 60 s | 契约更难维护，状态机更难对齐 |
| P6 | 无日志、无诊断包 | "未响应"只能靠猜：超时、崩溃、权限、socket 残留无法区分 |
| P7 | profile 只能靠环境变量 | 同机多 profile（工作/个人）要在每个 Agent 配置里塞 env，易漏 |
| P8 | skill 双份来源会漂移：磁盘副本随安装器、内嵌副本随二进制 | 自更新成功后，Agent 若读磁盘 skill 就是旧指令；反过来安装器又故意不覆盖用户编辑，无法简单对齐 |

## 4. 方案

### 4.1 保留

一个二进制两角色、通用 bridge 转发（新增工具零传输成本）、`doctor` 只报事实不臆断连接、自更新 11 阶段状态机、4 浏览器登记。

### 4.2 增加

| 编号 | 功能 | 状态 | 说明 |
| --- | --- | --- | --- |
| A1 | Agent 身份 | **现在** | `mcp --agent <id>`（白名单，未识别记 `unknown`）+ `initialize` 的 `clientInfo.name` 兜底；心跳加**可选** `agent`；`install-host` 按探测到的 Agent 目录打印多段 snippet。界面只在一处消费它：配置页「助手会话」列表；主界面固定「AI 助手」+ 聚合态，不点名、不报总数 |
| A3 | `doctor` 直连 bridge | **现在** | 复用现有 `ping` 回答"桥接是否可用"，**不新增 bridge 方法**；会话表等 A2 再说 |
| A7 | 失败路径一行诊断 | **现在** | 只在失败分支往 stderr 打 `code`（超时/崩溃/权限/协议不匹配），不落文件、不带参数与路径；`--bundle` 不做 |
| A2 | `health.report` | 待证 | 只有体检面板真要做时才开口子；扩展今天已能用 `ping` + 心跳 + `update.status` 拼出结论 |
| A4 | 命令行更新 | 待证 | 只保留 `update --check` 的形态；`--install` 与"重跑安装脚本"重复，还要与 host 抢锁，暂不做 |
| A5 | `--profile` 参数 | 待证 | 多 profile 需求未出现，环境变量够用 |
| A6 | 建文件夹 / 移动 | 待证 | 扩大写面；bridge 是通用转发，等出现真实 Agent 任务再补 |
| A8 | skill 漂移检测 | 待证 | 先靠重跑安装器；真出现"Agent 读旧指令"再报摘要 |

### 4.3 减少 / 合并

| 编号 | 动作 | 说明 |
| --- | --- | --- |
| R1 | 合并 `update.status` 与 `update.check` 为 `update.status { force }` | 管理协议升 v2 时做，v1 保留兼容 |
| R2 | 取消 `bridge-in-use` 裸消息，统一为 `BRIDGE_IN_USE` 错误码 + `exclusiveAccess` 字段 | 单一语义；扩展侧现已同时处理两条路径 |
| R3 | 心跳从"每 60 s 无条件"改为"启动 + 变更 + 5 min 保活"，扩展陈旧窗口同步放宽到 6 min | 稳态零噪音；多 agent 时更明显 |
| R4 | 取消 `update-switching` 裸通知，统一为 `operation.phase === 'switching'` 状态轮询 + 一条 `bridge.restarting` 错误码 | 同一件事两条路；裸通知只在端口临死前的快路径上有价值，用错误码同样能覆盖 |
| R5 | 删除 `repair-host` 别名（CLI 9 → 8） | 与 `install-host` 是同一实现：`main.rs` 两个分支调同一个 `install_host(&args[1..])`，函数连命令名都收不到。文档只留 `install-host` |

### 4.4 故意不做

- **N1 建议决策**（`decide`）：接受/拒绝是用户动作，Agent 永远没有这个工具。
- **N2 删除**（`deleteDocument` / `deleteFolder`）：破坏性，且没有确认回路；需要时由用户在审阅界面完成。
- **N3 跨 profile 聚合**：Companion 只看当前 profile，避免一个进程同时碰多个数据面。

### 4.5 精简原则（为什么只做三件小事）

1. **新增必须替掉一条现有路径**，或证明没有它就无法排障；否则进 backlog。A4 就是被这条砍到只剩 `--check` 的：它想覆盖的场景，"重跑安装脚本"已经是一条命令。
2. **CLI 只保留三类动作**：安装（`install-host` / `uninstall-host`）、运行（`mcp` / `host`）、诊断（`doctor` / `version`）。不新增运维类命令。
3. **检查自动、应用手动**：不引入后台静默替换，也不需要常驻 daemon。
4. **身份只做标签**，不进任何状态判定（`versionMismatch` / `restartNeeded` 仍只按版本算）。
5. **能删命令就不加别名**（R5）。别名看着无害，但每个都要文档、帮助文本和测试成本，收益是零。

## 5. 分阶段

**P0（一个 PR，三件小事）**：A1 + A3 + A7，外加 R5 的纯删除。

验收：`mcp --agent cursor` 后，popup 与 `doctor --json` 都能看到 `cursor`；不带参数时行为与今天逐字节一致；`doctor` 在浏览器未打开时明确说"bridge 不可用"，而不是猜；失败分支 stderr 出现稳定 `code`。契约快照与 `check:companion-contract`、`check:companion-skill` 通过。

**待证（不排期，满足条件才做）**：

| 项 | 触发条件 |
| --- | --- |
| A2 `health.report` | 决定做体检面板，且需要"一次调用拿全量" |
| A4 `update --check` | 排障中反复需要"不打开浏览器确认版本" |
| A5 `--profile` | 出现真实的多 profile 用户诉求 |
| A6 建文件夹 / 移动 | 真实 Agent 任务因缺这两步而退化 |
| A8 skill 漂移 | 出现"Agent 读到旧指令"的实际反馈 |
| R1–R4 | 管理协议升 v2 时一次性做；不单独排期 |

## 6. 兼容与迁移

- 心跳新增字段一律可选；旧扩展按未知字段忽略，新扩展对缺失字段降级显示。
- `--agent`（以及将来若做的 `--profile`）缺省时行为与今天完全一致。
- 任何 wire 变化后跑 `npm run check:companion-contract` 与 `npm run check:companion-skill`；新增文案进两份 locale 并 `npm run generate:locales`。
- 管理协议升 v2 必须同时保留 v1 解析一个发布周期，`managementProtocolVersion` 已为此设计。

## 7. 风险与未决

- **身份是自声明**：`--agent` 与 `clientInfo` 都可伪造，只能做标签，不能做鉴权；UI 不得让标签参与状态判定。
- **A2 的返回体积（若做）**：会话数 × 浏览器数可能撑大；沿用 900 KiB 上限，必要时分页。
- **A4 与 host 的并发更新（若做 `--install`）**：两侧都会写 update 状态与锁，需要确认 CLI 与 host 互斥（复用 `update::begin_update`）。
- **A4 绕过 popup 的权限边界（若做 `--install`）**：`update.start` 现在要求 `sender.url === popup.html`，就是为了不让任意进程/Agent 触发更新。CLI 天然是用户主动执行，但仍需约束：TTY 交互时打印确认，非 TTY 必须显式 `--yes`，且依旧走签名/摘要校验。
- **R3 的陈旧窗口**：放宽到 6 min 后，"刚重启就消失"的感知变慢，需要 UI 用"最近心跳"而非"是否在线"表达。

## 8. 实施状态

`0.3.6` 这一版落地了 P0 全部内容，并按"不留包袱"的要求把管理面一次性收敛：

| 项 | 状态 | 说明 |
| --- | --- | --- |
| A1 身份 | 已实现 | `mcp --agent <id>`；`install-host --agent <id>` 把它写进打印的配置片段；`install.sh --agent` 透传；缺省时用 `initialize` 的 `clientInfo.name`；标签一律归一化（`Claude Code` → `claude-code`），不授予任何权限 |
| A3 健康 | 已实现 | `doctor` 直连 bridge 调 `ping` + `status`，2 秒超时；`--json` 增 `runtime` 段；不新增 bridge 方法 |
| A7 诊断 | 已实现 | `src/diagnostics.rs` 统一 `CoSpace <CODE>: <detail>` 一行输出 |
| R5 别名 | 已实现 | 删除 `repair-host`（CLI 9 → 8） |
| R1/R2/R4 收敛 | 已实现 | 管理面只留 `ping`/`status`/`start`；`update.status|check` 合并；两个裸通知并为 `lifecycle` 事件；心跳改走 `runtime.status` → `mcp-status`；管理协议版本号整体删除 |
| Agent 词表单源 | 已实现 | `packages/agents/agents.json` 是唯一清单：生成头像映射（TS）与标签形状常量（TS/Rust），并校验两份 catalog 的 `agent.<id>` 与头像资源；`check:agents` 在 precheck 中 |
| 署名统一 | 已实现 | `author` 从闭合枚举放开为 label（`[a-z][a-z0-9-]{1,31}`）；缺省取会话身份；内核不再把未知 label 归零；review UI 未知 label 原样显示。契约已重录 |
| 设置引导三态 | 已实现 | 连接器不在线 → 安装；连接器在线但无会话 → **只配置 MCP**（跑已安装的 `install-host`，不下载）；版本落后 → 升级；判定逻辑在 `popup-model.ts` 并有单测 |
| 会话列表 UI | 已实现 | 配置页「连接状态 / 助手会话」两段；主界面固定「AI 助手」+ 聚合态 + 「N 个会话待重启」提示 |
| A2 `health.report` | 未做 | 等体检面板需求 |
| A4 `update --check` | 未做 | 等排障需求 |
| A5 `--profile` | 未做 | 等真实多 profile 诉求 |
| A6 整理类工具 | 未做 | 等真实 Agent 任务 |
| A8 skill 漂移 | 未做 | 先靠重跑安装器 |

界面只做了这次协议变更带来的部分（状态模块、会话清单、文档行顺序）。画板 `13:391` 里 V2.1 的整体视觉重塑（七屏排版、字号阶梯、暖色令牌）尚未落到 `ui.css`，属于独立的一次视觉改造。
