> **历史记录：** 本分支正在恢复 Node.js 核心和 Local Server，Desktop 和 Rust 产品实现已移除。本文中的现状与发布步骤不适用于本分支；发布前须重新制定并验证。

# Desktop Rust 原生化方案

状态：阶段一宿主层改造已实现，仍缺生产签名与发布通道验证。阶段二路线已选定为 Rust 唯一共享核心、DSH 使用 Node-API、Desktop 直接链接 Rust；43 项核心差分、macOS arm64 DSH alpha.3 真实宿主和 Desktop 无 Node 运行路径均已验证。阶段三生产路径的本地实现与 macOS arm64 验收已完成：DSH 常规打包携带平台原生模块，Desktop 默认构建 Rust daemon 与 MCP，不再打包 Node；本机 `.app` 与 DSH 隔离包 smoke 通过。2026-12-01 在 DSH 0.2.3-alpha.3 临时 profile 实测 `sidebar.panellist` 与 `main` 插槽、CLI 包升级/卸载；Desktop GUI 已实测锚定评论持久化、建议接受/拒绝，以及隔离签名 updater 从 0.2.1 升到 0.2.2 后的服务重启和更新前文档保留。还未发布；其他 DSH 客户端插槽、真实发布版本间升级、正式签名/HTTPS 通道、更新失败回滚和发布矩阵 CI 仍是发版门禁。Desktop UI 仍是 React/WebView，侧边栏不是原生控件；侧边栏原生化是独立 UI 工作。当前产品和发布事实以代码、[09 · 宿主与适配器架构](09-host-adapters-architecture.md)、[20 · Desktop 产品方案](20-desktop-product-plan.md) 和 [16 · 发布流程](16-release-process.md) 为准。

## 阶段一实施记录

- 已完成：Tauri 原生 WorkBuddy 检测和配置。MCP JSONC 更新保留注释与其他服务器条目；只覆盖可识别的 CoSpace 配置；Skill 写入带校验标记、权限限制和备份。
- 已完成：服务健康状态和更新排空通过受信任的 Tauri 命令调用；Desktop UI 不再经 Node WebApp HTTP 路由调用 `/local/service-status` 与 `/local/update`。
- 已完成：Rust 原生管理本地服务进程、互斥锁、健康检查、版本化运行时资源校验、崩溃状态恢复、SQLite 数据导入与升级前备份；健康检查通过后才写入运行版本标记。删除 Desktop 包中的 Node WebApp host bundle，保留 Node 核心服务及既有 MCP SDK。
- 已完成：WorkBuddy 配置、服务状态和更新排空由 Tauri/Rust 命令处理；UI 与 MCP 共用同一核心服务的活动会话/排空状态，关闭 WebView 不会结束核心服务。MCP 仍可在无窗口模式启动。
- 本地调试验收：macOS arm64 Debug `.app` 构建成功；隔离 profile 首次启动进入工作台，服务页显示 0.2.1、兼容且健康；独立 `--mcp` stdio 完成 initialize 与 `tools/list`。两个并发 MCP 进程连接同一隔离 profile 时，均完成初始化且仅保留一个核心 daemon。打包资源不包含 `server.bundle.cjs`。完整检查 187 项通过、Rust 测试 10 项通过；新增进程级回归使用隔离 fixture 验证双启动复用 daemon、更新 begin/status/cancel/finish 排空、daemon 崩溃重启、`0600` 凭据权限，以及启动失败时的错误码、daemon 日志和锁清理。打包共享核心 smoke 验证 HTTP、UI/API 认证、一个 UI 会话与两个并发 MCP 客户端共用一个 daemon 及 10 个工具；架构边界检查与 DSH 隔离包检查通过。
- macOS arm64 Release 对照测量：基线为阶段一改动前提交 `dc4d9a1`，与当前代码均用 Node 26.3.0 构建 0.2.1 `.app`，每种配置使用 5 个隔离 profile。未压缩应用目录为 158.41 MiB → 159.23 MiB（增加 0.82 MiB，约 0.5%）；启动到 UI 建立会话的中位数为 514.3 ms → 615.1 ms（增加 100.8 ms，约 19.6%）；等待会话建立后静置 5 秒，CoSpace 主进程、其子进程及核心 daemon 的进程树 RSS 中位数为 258.1 MiB → 172.4 MiB（减少 85.7 MiB，约 33.2%）。无窗口 MCP 从启动到 `tools/list` 的中位数为 326.9 ms → 340.2 ms（增加 13.3 ms，约 4.1%）；核心 daemon RSS 为 63.0 MiB → 63.1 MiB，基本不变。测量为本机重复样本，不含未归属到应用进程树的系统 WebKit/GPU 进程；Release 包为本地 ad-hoc 签名，未公证，不能代替正式发布资产数据。
- 后续调试：用户报告 `npm run dev:desktop` 白屏。watch 模式现保留 `build/webapp` 资源，避免启动竞态清空页面。Tauri CLI 实际开发地址是 `http://127.0.0.1:<port>`；导航守卫先前没有放行该地址，导致整个 WebView 内容区空白。Debug 构建现允许 loopback dev origin；生产构建仍只允许可信服务 origin。原生 WebView 诊断确认 `127.0.0.1:1430` 导航和 `56749` 本地服务页面均 Finished，Tauri bridge 可用，React 已渲染 `.webapp-shell`，JS/CSS 请求正常且未捕获 JS 错误。诊断代码已移除；自动化环境仍无法直接截图原生窗口。
- Linux x64 模拟构建探查：在 Ubuntu 22.04 x64 QEMU 容器中，`npm ci`、`npm run check`（187 项）、Desktop Tauri 资源准备和共享核心 smoke 均通过；`GOMAXPROCS=1` 后，之前失败的 JS 架构边界检查也通过。Tauri Release 编译进入 Rust crate 构建后，链接阶段 GCC 在 QEMU 下 SIGSEGV；将 `CARGO_BUILD_JOBS=1` 后仍可复现。因此未产出或安装 `.deb`/AppImage，也未做 Linux UI 冒烟。这只说明当前模拟构建路径不可靠，不能据此判定 Linux 目标机通过或产品代码有缺陷。
- Linux ARM64 构建/安装 smoke：在 Colima ARM64 Ubuntu 22.04 环境中，`npm run check`（187 项）、Desktop Tauri 资源准备与共享核心 smoke 通过；Release 构建生成 51.65 MiB 的 `CoSpace_0.2.1_arm64.deb`，`dpkg -i` 安装成功，隔离 profile 的已安装 MCP launcher `initialize`/退出 smoke 通过。该容器没有图形会话，因此没有启动 Linux GUI，也不替代实际 ARM64 桌面设备验收。
- 验收范围决定：用户确认阶段一可以暂缓 Linux 与 Windows 目标机验证；这两项标记为“暂缓”，不宣称通过。项目当前 macOS 发布策略为 ad-hoc 代码签名且不公证，正式 Developer ID 签名/公证不作为阶段一门槛；正式更新资产仍由受保护发布工作流生成并验签。
- 未在本机验收：macOS 上真实更新下载安装，以及同一启动故障注入下迁移前后的诊断效果对照。当前机器 `security find-identity -v -p codesigning` 返回 0 个有效签名身份；WorkBuddy 配置逻辑有 fixture 回归测试，但没有写入用户实际配置；`review-core` 和 DSH 运行时代码未由此次原生化改动修改。
- 阶段一尚未完全验收：macOS arm64 本机的体积、启动和 RSS 对照，以及 Rust 生命周期回归已完成；仍缺真实更新安装与故障诊断对照。Linux/Windows 目标机验证按用户决定暂缓；正式 Developer ID 签名/公证不属于项目当前发布策略。当前 `.app` 体积增加约 0.5%，UI 建立会话慢约 101 ms，MCP 启动到 `tools/list` 慢约 13 ms，而进程树空闲 RSS 下降约 33%；这些本机数据用于说明实际收益与代价，不能外推为其他平台或正式发布包结果。原生化侧边栏应作为独立 UI 工作评估和排期，不应算作当前阶段一已交付。

## 阶段二实施记录（路线已选定）

- 已建立 Cargo workspace：`crates/review-core`、`crates/local-runtime`、`crates/transport-mcp`、`bindings/node`；覆盖文档、建议、评论、协作指令、v4 存储与 v1–v3 迁移、变更事件、本机 HTTP/MCP 表面和 Node-API 绑定。
- 切换前执行的 `npm run test:rust-conformance` 完成并通过 43 项 JS/Rust 差分，覆盖服务级随机操作、评论处理与协作指令、冲突分支、同一数据库交替读写和宿主层映射；此后按用户授权删除 JS 核心与差分套件。当前同名命令运行 Rust crate 测试、构建和产品集成测试，不再执行 JS/Rust 差分。
- 已处理此前记录的兼容边界：Rust JSON 边界将孤立代理项按 JS/SQLite 语义归一为 U+FFFD；错误 `details` 的有无与 JS 一致，已有 Node-API/HTTP 回归覆盖；Node-API 现在将 JS 按本机 `Intl.Collator` 排好的评论 ID 顺序传给 Rust，避免 ICU 版本差异改变旧幂等指纹。Rust 独立 HTTP/MCP 入口仍按操作系统 locale 排序，目标宿主和旧记录回放继续作为切换门禁（详见 [25](25-rust-shared-core-architecture.md)）。本轮 Node-API 回归验证了孤立代理项读回、复杂字符排序和幂等重放。
- 决策：Rust crate 是唯一生产核心；Desktop 直接调用，DSH 通过 Node-API 绑定调用。选 Node-API 是因为 DSH 保留现有 JS 宿主接口，桌面不需要跨语言桥接；WASM 不作为目标路线。
- Rust crate 与 Node-API 绑定已成为本地默认构建路径。DSH 隔离 npm 包会加载本机原生模块；发布工作流已配置 macOS arm64、Linux x64、Windows x64 模块矩阵。Desktop 默认资源包含 Rust daemon 和 MCP，不含 Node；macOS arm64 `.app` 在 PATH 无 Node 的隔离 HOME 中完成 MCP 文档创建/读取。
- Desktop Tauri 生产入口只启动 Rust daemon/MCP，不查找或回退到旁置 Node 可执行文件。旧 JavaScript 核心、Local Runtime 与差分套件现已从仓库删除；相关 Host/MCP 测试通过 Rust Node-API 执行。
- Desktop 从旧版 JS daemon 升级时会先持有启动锁，再用本地 RPC 凭据请求旧 daemon 安全退出；旧 daemon 忙碌、协议不兼容、凭据缺失或退出状态不明时拒绝启动 Rust，不会强杀或删除用户数据。进程级升级测试验证了空闲旧 daemon 退出后由 Rust 接管。
- 本机包 smoke 验证认证 UI/API、两个并发 MCP 会话共用 daemon 和 10 个工具；本机 `.app` 34.57 MiB，Rust MCP 无系统 Node smoke 通过。macOS arm64 还完成了临时密钥签名的 loopback updater 安装和数据保留验证；这些本地证据不代表矩阵 CI 或正式签名/HTTPS 通道验收完成。
- 阶段三本地生产路径切换及 macOS arm64 验收已完成，但尚未发布。临时 DSH profile 验证了 `sidebar.panellist` 与 `main` 插槽；将测试 tarball 从 0.2.0 更新至合成 0.2.1，再卸载并确认插件入口消失。Desktop 临时文档的锚定评论创建和重开持久化、建议接受/拒绝及 SQLite 状态通过。验收还修复了返回首页后文档/待处理数未刷新的问题。其他 DSH 客户端插槽、真实版本间升级、正式签名 updater 及失败恢复仍待验证。当前分支没有 GitHub Actions 运行记录；发布矩阵门禁需在远端 PR/CI 验证。

## 目标与边界

- Desktop 优先使用 Tauri/Rust 承担桌面生命周期、系统集成、本地服务、MCP stdio 入口和进程管理。
- DSH 与 Desktop 继续调用同一份审阅核心实现，保持相同的文档、建议、冲突、评论和持久化语义；不维护两份独立业务规则。
- 分阶段减少 Node 在 Desktop 的职责，最终评估并争取移除随包 Node 二进制。
- 不改变数据目录、既有 SQLite 数据、MCP 工具契约及用户决策规则；迁移需要兼容已有数据和旧版本升级路径。
- 不把共享包反向依赖到 `apps/desktop` 或 DSH。平台能力通过窄接口注入共享核心。

这是一项架构迁移，不等同于把 JavaScript 文件逐行翻译成 Rust。若 Rust 重新实现审阅规则，就必须证明它仍是唯一共享核心的等价实现；否则会形成 Desktop 与 DSH 的行为分叉。

## 当前基线

Desktop 的 Tauri 壳、服务、文件/系统操作、MCP 入口和生命周期管理由 Rust 承担。Rust daemon 直接链接共享 `review-core`，经本机回环 HTTP 为 React/WebView 提供 API；独立 Rust MCP 可执行文件连接同一服务并提供 stdio。`prepare-tauri.mjs` 只复制 Rust daemon、MCP 与 UI 资源，应用包不包含 Node 可执行文件或 Node 服务/MCP bundle。旧 JS 核心与 Local Runtime 已从仓库删除；升级路径只保留对已运行旧 daemon 的安全停止逻辑。

关键入口包括：

- `apps/desktop/src-tauri/src/main.rs`：Tauri 应用、命令、原生迁移和 `--mcp` 启动入口。
- `apps/desktop/src-tauri/src/native_runtime.rs`：核心服务进程、端点、运行时资源、状态和更新协调。
- `apps/desktop/src-tauri/src/native_migration.rs`：原生 SQLite 导入、在线快照备份和版本标记。
- `apps/desktop/src/server/index.js`：仅用于开发/兼容入口；不随 Tauri 资源打包。
- `apps/desktop/src/mcp/index.js`：MCP 启动与本地服务连接。
- `crates/local-runtime/`、`crates/transport-mcp/`：Desktop Rust daemon、本机 HTTP 和 MCP 生命周期。
- `crates/review-core/`、`bindings/node/`、`packages/host-api/`、transports：共享 Rust 核心、DSH 绑定、宿主 API 与传输。

## 三阶段实施方案

### 阶段一：Rust 接管 Desktop 宿主，保留共享 JS 核心

**目标：** 先原生化系统和应用边界，不复制或改写审阅规则。Node 收敛为一个职责清楚的核心执行进程，继续加载现有共享核心；DSH 代码和发布路径不变。

**工作范围：**

1. 建立有版本号、可演进的 Rust 到核心进程内部 RPC 契约，覆盖 `host-api` 当前需要的操作、错误码、取消和超时。协议只监听本机或使用受控 stdio/本地 IPC，并复用最小权限和认证原则。
2. 由 Tauri/Rust 管理 Desktop 本地服务、应用生命周期、进程互斥、健康检查、端点和停机排空；前端静态资源优先由 Tauri 资源协议提供。避免继续让一个 Node 进程只做代理、另一个进程承载核心。
3. 将 WorkBuddy 配置文件读写、原子替换、权限设置、备份恢复和安装路径检测移入 Rust，保持“仅改 CoSpace 条目、保留其他内容、异常可恢复”的现有语义。
4. 明确 UI 与 MCP 对活动会话和升级排空的共同管理，继续允许无窗口 MCP 使用，且窗口关闭不得中断活动请求。
5. 逐步淘汰 Desktop 对 `server.bundle.cjs`、当前 Node 外层 daemon manager 和 shell 子进程工具的依赖；核心 worker 暂时仍由 Node 启动。

**阶段验收：**

- Desktop 的文件系统、配置、进程与更新协调由 Rust 管理；Node 只负责运行共享 JS 核心及其必要的 JS 适配层。
- MCP 工具定义、请求/响应、错误码、评论手动发送、建议接受/拒绝权限及数据行为与迁移前一致。
- Agent 无窗口连接、UI/MCP 并发、更新排空、崩溃重启、双启动、权限和升级恢复均有回归覆盖。
- DSH 构建、隔离加载和宿主集成保持不变；安装包、启动时间、空闲内存和故障诊断数据有迁移前后实测。

**决策门：** 若内部 RPC 让故障排查或生命周期更复杂，先收敛进程拓扑与错误可观测性，不继续扩大 Rust/JS 边界。

### 阶段二：让共享核心具备可移植的调用边界

**目标：** 从宿主 API、持久化和平台 I/O 中隔离核心业务接口，验证 DSH 和 Rust Desktop 可调用同一实现的技术路径。

**工作范围：**

1. 盘点 `review-core` 对 Node、SQLite、文件系统和时钟/随机数的依赖，画清业务规则与宿主能力边界；建立与当前 JS API 一一对应的核心契约。
2. 对核心的可移植性做小型技术验证，至少比较：
   - 以 Rust crate 作为唯一核心实现，DSH 通过稳定的 Node-API 绑定调用，Desktop 直接调用 Rust crate。
   - 将核心编译成共享 WASM 组件，由 DSH 的 JS 适配层和 Desktop Rust 宿主调用。
3. 验证 SQLite 事务、数据库锁、迁移、崩溃恢复和现有数据格式；明确由共享核心实现还是由宿主提供持久化端口。不得让两端各自实现业务判断。
4. 用既有 JS 实现作为行为基准，对文档创建/读取、建议应用、重叠检查、评论处理状态、协作指令、错误码和边界条件进行差分验证。
5. 核对 DSH 的 Node 版本、插件加载沙箱、平台/架构矩阵、原生模块准入及打包要求。不得仅因本地 Node 支持某机制，就假设线上 DSH 宿主可以加载。

**阶段验收：**

- 形成 ADR，选择并记录共享核心的目标实现与 DSH/Desktop 调用方式；若没有可接受的技术路径，保留当前 JS 核心并将 Node 移除列为暂缓。
- 事务和行为差分覆盖既有数据与关键边界；核心契约可由两种宿主共同消费。
- DSH npm 包仍将所需实现完整打包，不依赖私有 workspace 包、系统安装 Node 或未验证的动态下载。
- 对构建体积、启动时间、内存、跨平台支持、维护成本和发布复杂度作量化比较。

**决策记录：** 用户已明确授权 Rust 重构、切换默认生产路径并移除旧内核相关实现。JS 核心仅在迁移差分测试期间作为 oracle；切换完成后它和差分套件已删除，日常由 Rust 与产品集成测试守护领域行为。

### 阶段三：统一核心实现并移除 Desktop Node（本地实现完成，发布验收待完成）

**目标：** 让 Rust 成为 Desktop 的宿主、服务和 MCP 入口，并确保 DSH 继续复用同一核心。用户已明确授权切换生产路径并清理旧内核相关实现。

**工作范围：**

1. 依 ADR 实施唯一共享核心：若采用 Rust crate，DSH 通过受支持的 Node-API 绑定调用它、Desktop 直接调用；若采用 WASM，则两个宿主调用相同版本的核心组件。宿主层只提供文件、数据库、时钟、随机数和日志等必要能力，不复制领域规则。
2. 将 MCP stdio 协议实现、桌面本地服务、认证、会话、排空、数据路径、备份与迁移纳入 Rust Desktop；MCP 输入输出仍遵守共享能力契约。
3. 从 Tauri 资源与构建流程中移除内置 Node、Node server/MCP bundle 和依赖它们的 sidecar 配置；移除系统 Node 不应影响 DSH 自己的发行要求。
4. 保留并验证既有 SQLite 文件、运行时凭据、旧版 daemon 状态、用户自定义路径和桌面更新前后兼容。失败时保留原始数据与可恢复备份，禁止不兼容旧程序继续写入新格式。
5. 更新 CI 与发布资产验证，覆盖支持的平台架构、MCP stdio、安装/升级、冷启动、离线工作、无系统 Node 干净环境、签名和体积回归。

**阶段验收：**

- Desktop 安装包及 MCP 入口不再需要 Node；干净环境中不存在系统 Node 时仍可完整运行。
- DSH 与 Desktop 使用同一核心实现和契约，差分验证通过；DSH npm 包隔离安装与宿主实测通过。
- 数据迁移、旧版升级、并发会话、认证、崩溃恢复、备份回滚和评论/建议用户决策规则全部通过验收。
- 公开发布物、更新通道、安装指南、架构文档和支持矩阵已同步，且体积/运行收益经过实际产物测量。

## 跨阶段不变量

- `review-core` 是唯一审阅领域规则来源；共享包不依赖 Desktop、DSH 或 Tauri。
- 用户决定才会接受或拒绝建议；评论只在明确操作后发送。迁移不得放宽这些边界。
- SQLite 事务、重叠检查、恢复与数据布局兼容必须保留。核心行为改变需先获得明确同意，并单独评审迁移影响。
- DSH 和 Desktop 都必须有固定的核心契约与回归覆盖；每个宿主的传输可以不同，业务语义不能不同。
- 任何阶段都不得提前宣称已去除 Node、已支持新平台或已有发布收益；以干净构建产物和目标宿主验证为准。

## 建议顺序与范围控制

先完成阶段一并测量真实收益，再做阶段二技术验证。只有阶段二同时满足核心复用、DSH 宿主兼容和维护成本要求，且获得共享核心改造授权，才启动阶段三。若阶段一已消除多数宿主复杂度，而移除 Node 的实测收益不足以抵消跨平台绑定和核心迁移成本，可以停在阶段一；此时 Desktop 已更原生化，但 Node 仍作为共享 JS 核心运行时随包提供。

本方案仅定义迁移方向与验收条件，不批准具体核心重写，不承诺版本计划、发布日期或体积收益。实施前应复核当前分支代码、DSH 实际宿主能力和支持平台。
