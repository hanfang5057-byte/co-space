> **历史记录：** 本文描述的 Rust workspace 已不属于当前实现。当前 review-core 与存储边界见 [09](09-host-adapters-architecture.md)。

# Rust 共享核心工程架构设计

状态：Rust 已成为唯一核心，旧 JavaScript 核心、JavaScript Local Runtime 和差分套件已删除。DSH 通过 Node-API 加载 Rust 核心，Desktop daemon 与 MCP 直接链接 Rust。DSH `0.2.3-alpha.3` 隔离 profile 已通过宿主 API 与认证测试；本轮另验证了 DSH `main`/`sidebar.panellist` 插槽、临时包升级和卸载；macOS arm64 隔离包和无系统 Node `.app` smoke 已通过，GUI 评论持久化与建议接受/拒绝也已通过。返回文档首页时统计没有及时更新的问题已修复并在新包复验。临时签名 updater 通过 loopback HTTP 测试通道完成 macOS arm64 0.2.1→0.2.2 安装、重启和更新前文档读取验证；危险 HTTP 选项和一次性密钥只用于测试包。正式签名/HTTPS 发布通道及安装失败回滚仍待验收。其他 DSH 客户端插槽、真实发布版本间升级、跨平台 CI 和非 macOS 安装仍待验收。本文记录实现边界和未完成门禁，不代表已发布。Desktop 与 DSH 保持独立数据目录。

## 设计出发点

1. 文档、建议、评论、协作指令和持久化只有一套权威实现。宿主与传输做身份、权限、协议和用户交互，不复制业务判断。
2. 审阅事务是完整性边界：跨文档记录、建议、评论、幂等记录和修订号的相关修改应在一个 SQLite 事务中完成。用户决定接受或拒绝；评论仅由明确的用户操作触发发送。
3. 不为语言、进程或目录本身增加边界：先定义稳定的领域操作与错误，再按实际需要拆包。SQLite 实现可以直接隶属共享核心，不必为假想的多数据库抽象引入庞大接口。
4. Desktop 和 DSH 共享实现，不共享进程或数据。两者各自组合依赖；共享包不得反向引用任何宿主、Tauri 或 DSH。
5. 旧数据库、旧协议、文本的 UTF-16 坐标和用户可见行为都是兼容性要求。无法证明兼容时不切换生产实现。

## ADR-001：共享核心采用 Rust crate + DSH Node-API

- **状态：** 已采纳（2026-12-01）。
- **背景：** Desktop 要在无 Node 的环境提供本机服务与 MCP；DSH 的宿主 API、插件生命周期和 HTTP 准入仍由 Node 宿主掌握。两端必须共用唯一的审阅规则和 SQLite 行为。
- **备选：** Rust crate 由 Desktop 直接链接、DSH 通过 Node-API 调用；或把核心编译成 WASM，再分别接入两种宿主。
- **决定：** 核心以 Rust crate 实现。Desktop daemon 直接链接并持有核心服务；独立 Rust MCP 依赖核心的文本偏移工具，并通过本地 HTTP RPC 调用 daemon 中的服务。DSH 使用包内 Node-API 模块和薄 JS 适配器。
- **理由：** 现有 Rust 核心已覆盖 SQLite 事务与迁移，43 项差分验证通过；Desktop 可直接链接，避免额外跨语言运行时；Node-API 可保留 DSH 插件 API 形状，不依赖远程下载。
- **代价与约束：** DSH npm 包需包含目标平台原生模块，并在实际宿主进程验证签名；Rust/Node-API 的跨平台构建进入发布矩阵。WASM 不作为迁移路线。

## 当前实现状态

仓库根已建立 Cargo workspace，包含 `crates/review-core`、`crates/local-runtime`、`crates/transport-mcp` 和 `bindings/node`。DSH 的默认 `apply` 创建 Rust Node-API 服务，Desktop 默认构建打包 Rust daemon 与 MCP。旧 JS 核心和 JavaScript Local Runtime 已移除。

- `crates/review-core`：文档、建议（含接受/拒绝时的位移与冲突标记）、评论及处理状态、协作指令、v4 存储、v1–v3 迁移、幂等记录与变更事件；通过 `SpaceService` 暴露宿主无关操作。
- `crates/local-runtime`：每个数据目录一个核心 actor，提供本机回环 HTTP 的 UI/MCP 表面、会话准入、更新排空和 daemon；身份、授权与进程生命周期仍归宿主。
- `crates/transport-mcp`：按共享工具契约实现 MCP stdio（10 个工具），参数校验与错误映射与 JS 契约同源。
- `bindings/node`：Node-API 薄绑定及 `services.cjs` 适配器，DSH 从包内按平台/架构加载；不自动下载二进制。
- Desktop 本地运行时使用单线程核心 actor 独占 SQLite 连接（`Rc`/`RefCell` 限制跨线程共享），用容量为 128 的同步消息队列提供背压；DSH 则在宿主线程通过同步 Node-API 调用独立的服务实例，不经过 Desktop actor。`ScopedTransaction` 在作用域异常退出时自动回滚，并以 savepoint 支持嵌套批处理。接受/拒绝决策和建议状态筛选在领域逻辑内用枚举表示，UTF-16 偏移转换显式返回边界错误，核心错误用枚举承载后再映射到兼容 JSON。
- 2026-12-01 安装 Clippy 后，对 review-core、local-runtime、transport-mcp 与 Node-API 运行 `cargo clippy --all-targets -- -D warnings`；修正排序方式、评论锚点参数结构和迁移 schema 元组类型后通过。
- `adapters/dsh/index.js` 的默认 `apply` 加载包内 Node-API 模块；测试接缝 `activate(ctx, config, createServices)` 允许测试提供内存/临时服务工厂，不包含旧 JS 核心。DSH 0.2.3-alpha.3 隔离 profile 已验证包加载、工具、认证、`main`/`sidebar.panellist` 插槽及临时包升级卸载；其他插槽和真实发布版本间升级仍待验证。
- Desktop 默认构建 Rust daemon 和 MCP；macOS arm64 `.app` 已验证不带 Node 可执行文件，且在受限 PATH 的隔离 HOME 中创建、读取文档。

## 目标目录

以下是目标形态，不代表当前目录已有相应实现。保留 npm workspace、现有 UI、DSH 插件和 Desktop 产品入口；在仓库根增加 Cargo workspace，以清楚管理 Rust 公共依赖和构建。

```text
/
├── Cargo.toml                         # Rust workspace，集中工具链与依赖版本
├── Cargo.lock                         # 应用及插件共同固定 Rust 依赖
├── package.json                       # npm workspace，保留 JS/UI 构建
├── crates/
│   ├── review-core/                   # 唯一审阅核心：领域操作 + SQLite
│   │   ├── src/
│   │   │   ├── lib.rs                 # 显式公开稳定的核心接口
│   │   │   ├── service.rs             # 文档、建议、评论等用例与事务边界
│   │   │   ├── document.rs            # 文档、版本与修订
│   │   │   ├── suggestion.rs          # 范围、重叠、接受/拒绝与变换
│   │   │   ├── comment.rs             # 评论与处理、发送状态
│   │   │   ├── collaboration.rs       # 文档与全局协作指令
│   │   │   ├── text.rs                # UTF-16 边界及安全切片
│   │   │   ├── error.rs               # 稳定错误码及结构化详情
│   │   │   └── storage/
│   │   │       ├── mod.rs            # 连接、事务、幂等与设置
│   │   │       ├── schema.rs          # 结构约束与完整性
│   │   │       └── migrations.rs      # 旧版数据迁移和兼容性门禁
│   │   └── tests/                     # 核心行为、事务和迁移测试
│   ├── host-service/                  # 宿主无关的用例编排及共享 API
│   │   └── src/                       # 与宿主交互用窄接口；不接管用户决定
│   ├── transport-http/                # HTTP 协议及错误映射；不做宿主准入
│   └── transport-mcp/                 # MCP 工具、schema、协议与权限映射
├── bindings/
│   └── node/                          # Node-API 薄绑定，调用 review-core/服务
│       ├── Cargo.toml
│       ├── src/lib.rs                 # 对象生命周期、类型/错误转换
│       └── js/                        # 平台选择、加载失败诊断，禁止自动下载
├── packages/
│   ├── review-ui/                     # 现有共享 React UI 和主题契约
│   ├── adapter-contract/              # 宿主能力和边界契约
│   ├── agent-contract/                # Agent 指引和工具契约源
│   └── ...                            # JS 包逐步替换，非立即删除
├── adapters/dsh/                      # DSH 适配：宿主注册、鉴权、会话及打包
│   ├── server/                        # 使用 bindings/node，不实现审阅规则
│   └── client/                        # 消费共享 UI
├── apps/desktop/
│   ├── src/                           # Desktop UI 与前端桥接
│   └── src-tauri/                     # Tauri 宿主、生命周期及无窗口入口
│       └── src/
│           ├── main.rs
│           ├── runtime/               # 服务实例、互斥、会话、升级排空
│           ├── platform/              # 配置、备份、WorkBuddy、系统能力
│           └── commands/              # Tauri 命令，仅适配/鉴权/映射
├── contracts/                         # 与语言无关的共享契约及例子
│   ├── host-api/                      # 请求、响应、错误和兼容规则
│   └── mcp/                           # 工具定义及契约测试样例
├── test/
│   ├── conformance/                   # Rust 核心、Node-API、HTTP、MCP 和宿主产品集成
│   ├── fixtures/                      # 脱敏旧数据库及操作序列
│   └── integration/                   # DSH、Desktop、MCP、并发与升级
├── scripts/                           # 构建、打包、跨平台验证
├── docs/                              # ADR、架构、数据及发布说明
└── dist/                              # 构建产物，禁止手工编辑
```

目录表达职责，而非要求立即创建每个文件。Rust `review-core` 与各 transport 的职责已经落地；共享 crate 保持宿主无关，只有 Node-API binding 接触 DSH 的 JavaScript 服务层。

## 依赖和运行方式

```text
DSH 插件 -> JS Node-API 加载器 -> Node 绑定 -> 共享 Rust 服务/核心 -> SQLite
Desktop UI -> Desktop 宿主 -> 本地服务 -> 共享 Rust 服务/核心 -> SQLite
Desktop MCP stdio -> 本地服务 -> 同一个 Desktop 核心实例
```

依赖方向始终从产品和传输指向共享服务/核心。Node 绑定只负责类型、资源释放和错误转换，不拥有业务状态机。DSH 宿主仍负责其 HTTP 路由准入：经 `ctx.webServer.register` 的 `auth: 'required'`；绑定不能替代宿主安全边界。

Desktop 以**每个数据目录一个本地服务实例**运行：UI 和多个无窗口 MCP 客户端通过受认证的本机协议访问同一个独立 Rust daemon，daemon 直接链接核心；MCP 是独立 stdio 可执行文件。Tauri 宿主负责安装、启动和协调 daemon，保留互斥、版本匹配、健康检查、崩溃恢复、活动会话和更新排空；协议不兼容时明确失败，不另启竞争进程。

SQLite 的读写使用标准事务。Desktop 将阻塞调用交给核心 actor；DSH 的 Node-API 调用同步执行，应关注大型操作对宿主线程的影响。`SpaceService` 内部的文档投影/标题缓存和有界内存事件缓冲分别由私有模块负责；Desktop 事件流通过变更通知唤醒并以游标恢复，重启或缓冲区溢出时可重取。DSH 宿主发送评论采用 prepare/发送/finish 流程，外部操作不能纳入 SQLite 事务；不确定结果保持 unknown，不自动重复发送。

## 契约与安全

- 核心接口为类型化操作：输入、输出、错误码及可重试性明确。编号、时间、UUID 由核心或注入接口统一生成；差分测试可注入固定时钟和随机源。
- 范围均以 UTF-16 code unit 表达，禁止切开代理对；不要把 Rust 的字节偏移或 Unicode 标量偏移直接写入数据库或返回协议。
- 跨端共享的 MCP 工具名、参数和 Agent 指引以 JS 工具定义及 Agent 契约生成机器可读文件，`scripts/build-rust-mcp-contract.mjs --check` 验证 Rust 使用的工具清单未漂移；Rust MCP 行为与错误映射仍需通过跨宿主集成测试验证。
- 接受/拒绝建议及发送评论的授权必须在可验证的宿主 API/命令边界执行，Agent MCP 仅暴露获准的操作；核心继续维护领域约束，不能假设调用方都是 UI。
- Node-API 稳定 ABI 不代表所有 DSH 版本、系统架构、代码签名和打包方案都已受支持。按实际支持矩阵提供预编译产物，离线安装不得依赖动态下载；不支持的平台明确报错。需要在干净 DSH profile 与宿主自带 Node 中验证。
- 可观测性记录错误码、协议版本、耗时和生命周期状态，不记录凭据、文档或评论内容。持久化错误、锁等待超时和版本不兼容要有明确、可诊断的错误。

## 数据升级与回退

先在复制的数据库上验证 schema、约束、外键、触发器、事务、幂等记录及迁移。正式切换需要升级前可恢复备份、旧版本并发阻断、布局版本校验和故障注入。只有验证旧程序能够安全读取并写入目标布局，才允许直接回退；否则必须恢复升级前备份或使用经过验证的回退迁移，并明确升级后的新写入如何处理，绝不让旧程序继续写入不兼容布局。DSH 与 Desktop 分别演练其现有独立数据目录和升级路径。

## 验证与迁移顺序

1. 固化 API、错误码、MCP 和现有 SQLite 行为基准；记录可注入的时间/随机值及应忽略的非确定字段。
2. 隔离原型验证：Rust 读旧数据、写事务及冲突锁；真实 DSH 加载 Node-API；验证 Desktop 无窗口进程与平台分发。不使用真实用户数据。
3. 迁移期间在复制数据库和脱敏操作序列上完成 43 项 JS/Rust 差分验证，覆盖创建、读取、建议、重叠、同位置插入顺序、UTF-16、用户决策、评论、协作指令、幂等与错误；验证完成后按授权删除 JS oracle 和差分套件。
4. 已完成 Rust 核心实现并切换生产入口；旧 JS 实现已从仓库删除，避免继续维护第二套领域规则。
5. 验证 DSH、Desktop 使用同一个构建版本的核心；覆盖跨平台包安装、无窗口 MCP、UI/MCP 并发、锁、备份、回滚、断电及崩溃恢复。测量产物体积、启动、空闲内存和维护成本。
6. 默认路径已切换。发版前仍需矩阵 CI、真实 DSH 客户端插件槽与升级/卸载、Desktop 评论 UI、签名资产和真实升级回退验收；跨平台未验收前不扩展支持声明。

本设计不包含侧边栏原生化，也不改变现有 React/WebView UI。迁移期 Rust/JS 差分验证曾作为切换门槛，完成后旧实现与差分套件均已删除。

## 本地构建和验证方式

常规构建现在直接使用 Rust。下列命令在本机生成产物并做隔离 smoke，不会发布 npm 包或桌面安装器：

```sh
npm run prepare:tauri --workspace @cospace/desktop
node apps/desktop/scripts/build-tauri.mjs
npm run smoke --workspace @cospace/desktop
node scripts/smoke-rust-desktop.mjs
npm run build:dsh
npm run verify:dsh-package
```

烟雾测试为应用创建隔离的数据目录和 HOME，限制子进程 PATH，检查安装包没有 Node 可执行文件，并通过打包后的应用 MCP 入口创建、读取文档和确认 Rust 服务健康状态。2026-12-01 在隔离 HOME 中验证了 macOS arm64 GUI 的工作台、编辑、锚定评论持久化及建议接受/拒绝；首次使用默认 HOME 时遇到旧服务实现冲突，未停止用户后台服务。跨平台安装、正式发布通道升级及失败回滚仍未覆盖。

`npm run build:dsh` 在本机编译 Node-API 模块并生成当前平台的完整 DSH 包；正式发布工作流先收集 macOS arm64、Linux x64 和 Windows x64 模块，再将矩阵打进同一个 npm tarball。`npm run verify:dsh-package` 在隔离目录加载包，避免 workspace 源码或根目录依赖掩盖缺失文件。`npm run test:rust-dsh-host` 可在设置 `COSPACE_DSH_CLI` 等变量后，用临时 DSH profile 安装该生产包并做真实宿主测试。

迁移阶段的 `npm run test:rust-conformance` 曾执行 43 项 JS/Rust 差分用例。旧 JS oracle 删除后，此命令已改为运行 Rust crate 测试、构建各 Rust 可执行文件、构建 DSH 包，并执行保留的产品集成测试；**当前命令不再与 JS 核心作差分**。

迁移阶段的 43 项差分验证曾覆盖：

- 文档创建/读取、标题推导、UTF-16 范围、重叠拒绝、接受与拒绝两种顺序、同位置插入、失败回滚。
- 评论创建、锚点解析与上下文回填、批量处理、链接与完成处理、发送准备/重试/中断恢复、删除。
- 协作指令的读取、保存、幂等重放、版本冲突和 12,000 UTF-16 单元上限；变更游标的 reset 与缓冲语义。
- v1/v2/v3 迁移、并发初始化、备份门禁和旧数据不可改写。
- 服务级随机差分：三组固定种子各在 5 个多语言文档上执行最多 180 个随机操作（建议、批量建议、决策、直接编辑、无效范围、过期版本），逐项比较返回值、错误码与落库行。
- 外部推进版本导致的 `conflicted` 分支：两份数据库从相同种子字节启动，比较接受触发者与冲突标记。
- 同一数据库在 JS 与 Rust 之间交替读写：建议、评论、决策、发送恢复和直接编辑跨实现交接后内容、修订号与行状态一致，并校验 `integrity_check`、外键和布局版本。
- 宿主层对照：Desktop Rust `/cospace-api` 与 DSH JS host-api 对同一标题集合生成相同 id、正文与标题，并覆盖 100 code-unit 截断边界、空白标题和 `updateDocument` 映射。
- HTTP 准入、会话排空、服务重启后的事件游标恢复、MCP stdio 与 Rust UI 共享同一核心；Node-API 绑定隔离 profile 并保留错误。

`npm run test:rust-desktop-manager` 验证 Desktop 原生服务管理：双启动复用、更新排空、崩溃重启、凭据权限和失败诊断。Desktop 的 Rust 单元测试还通过 8 个独立进程同时创建凭据，验证所有进程读取同一个完整文件；该证据目前仅覆盖 macOS 本机文件系统。

## 已知限制与发布门禁

以下事项尚未完成，任何一项都不能被“对照测试通过”替代：

- **目标版本 DSH 宿主验证仍有范围限制**：2026-12-01 在临时安装的 DSH 0.2.3-alpha.3、Node 26.3.0 和隔离 profile 中，生产 tarball 经 `dsh plugin add` 安装；真实宿主注册 10 个工具，完成创建、建议、认证后接受建议和读取，并拒绝无凭据及跨来源请求。本轮在 DSH Web 客户端实际看到 CoSpace 侧栏入口，打开 `main` 面板和文档编辑器；另外通过 CLI 将临时包从 0.2.0 更新到合成的 0.2.1，再卸载并确认客户端入口消失。尚未验证右侧边栏、对话文本卡片、浮层等其他客户端插槽，也未用两个真实发布版本测试升级。`npm run test:rust-dsh-host` 可用 `COSPACE_DSH_CLI`、`COSPACE_DSH_NODE_DIR` 和 `COSPACE_DSH_PNPM_DIR` 指向隔离目标环境复现宿主 API 测试。
- **不支持的旧版 DSH 有明确安全风险**：仅对一次性隔离 profile 授予精确版本豁免后，本机 DSH 0.2.2-rc.5 虽能注册工具，但 `/cospace-api` 的无凭据请求返回 200，未满足安全门禁。临时 profile 和豁免已删除；不能放宽 `engines.dsh` 或在该旧宿主使用插件。测试对这种情况必须失败。
- **DSH 运行时与签名**：生产 Node-API 模块已在 DSH 0.2.3-alpha.3 的真实插件进程内加载。较旧的 0.2.2-rc.5 虽可在 Electron 内加载，但无凭据 HTTP 认证不安全，已排除在最低版本之外；该安装包的独立 Node 二进制还曾因不同 Team ID 的库验证错误拒绝同一模块。仍需在发布矩阵的目标宿主进程验证签名和升级后的加载行为，不能只凭 Node-API ABI 推断通过系统验证。
- **桌面 GUI 与更新已做隔离端到端验证**：macOS arm64 release GUI 可进入工作台、打开文档、自动保存编辑并切回只读审阅。临时文档中的锚定评论持久化；两个临时建议分别接受、拒绝后 SQLite 状态正确。返回首页计数刷新问题已修复并复验。另用一次性密钥构建测试版 0.2.1，updater 只访问 `127.0.0.1` 的 HTTP 服务，签名下载通过，排空显示 0 个 Agent/其他审阅页/请求；安装 0.2.2 并重启后服务健康，更新前创建的 `Updater persistence probe` 文档仍可读取。此测试未使用正式发布私钥或 HTTPS 发布端点，也没有注入安装中途失败验证 CoSpace 级回滚。没有触发“处理评论”发送操作。
- **跨平台尚待 CI/目标机验收**：本机运行证据仅覆盖 macOS arm64。DSH 发布工作流配置了 macOS arm64、Linux x64 和 Windows x64 的原生模块矩阵，Desktop 发布矩阵覆盖 macOS arm64 与 Linux x64；当前分支在 GitHub Actions 没有运行记录。Windows Desktop 仍未纳入支持的发布目标。
- **数据库备份恢复通过；更新失败回滚尚未端到端注入**：旧核心创建数据 → Rust 写入 → 恢复升级前数据库备份 → 旧核心重新打开，内容和 SQLite 完整性正确。本轮 CoSpace 隔离签名更新从 0.2.1 升至 0.2.2 并验证更新前文档保留。依赖的 Tauri updater 2.14.1 另有应用包替换失败恢复代码及 `replace_bundle_restores_the_current_bundle_when_the_move_fails` 单元测试；尚未对 CoSpace 更新安装中途失败做故障注入。正式包仍使用正式更新端点，临时 HTTP/危险选项和临时密钥没有写入仓库。
- **现有 JS 初始化竞态**：一次 `npm run check` 的并发迁移测试出现 `DATA_LAYOUT_MISMATCH`，单测及完整检查重跑通过。JS 迁移逻辑在事务外两次检查布局表，可能在另一个进程建表时读到不一致的状态；这是待进一步确认和修复的现有路径问题。
- **非正常 UTF-16 输入**：Rust 的 Node-API、HTTP 和 conformance JSON 边界现在会把 JSON 中未配对的 UTF-16 代理项替换为 U+FFFD，再交给 Rust 解析；有效代理项对与普通的字面量 `\\uD800` 保持原样。本机回归已覆盖 Node-API 写入/读回和 JSON helper 的有效代理对、孤立高/低代理项及字面量转义。
- **排序细节**：Node-API 评论完成请求现在携带 Node `Intl.Collator` 排好的评论 ID 顺序，Rust 以此构造返回值和幂等指纹，因此该入口不依赖 Rust ICU 的数据版本。独立 HTTP/MCP 入口没有 JS 排序结果，仍按操作系统 locale 和 Rust ICU 排序；需要在目标平台复验已有历史幂等记录的重试行为。
- **性能与体积已有本机基线，仍非发布基准**：2026-12-01 macOS arm64 隔离 `.app` 原始大小为 JS 166,966,457 字节、Rust 36,228,462 字节（约减少 78.3%）。五次隔离 daemon 样本中，启动到健康检查中位数为 JS 35.9 ms、Rust 23.6 ms；Rust 首次冷样本为 609.6 ms。空闲 daemon RSS 中位数为 JS 71,360 KiB、Rust 9,568 KiB。release Node-API 同进程创建文档测试中，200 次、9 KiB 正文的中位数为 JS 24.8 ms、Rust 27.9 ms（Rust 慢约 13%）；小正文基本持平。测试使用本机 Node 26.3.0、单机和临时数据库，不包含完整 UI 进程、长时间负载、不同硬件及稳定发布构建，不能当作正式性能承诺。

## 2026-12-01 七项验证结果

| 项目 | 本轮结果 | 证据和限制 |
| --- | --- | --- |
| 1. 核心行为一致 | **迁移期差分通过；当前 Rust 测试通过** | 切换前 43 项 JS/Rust 差分通过，随后删除 JS oracle。当前 `npm run test:rust-conformance` 运行 Rust 和产品集成测试；最近一次 `npm run check` 为 147 项通过。 |
| 2. DSH 实际宿主 | **macOS alpha.3 主流程和部分 UI 通过** | DSH 0.2.3-alpha.3 + Node 26.3.0；真实宿主注册 10 个工具、认证和文档操作通过；Web 客户端 `sidebar.panellist` 与 `main` 可见。临时 tarball 升级、卸载通过；未测其他客户端插槽或两个真实发布版本间升级。旧 DSH 0.2.2-rc.5 曾让未认证请求返回 200，仍不得放宽最低版本。 |
| 3. Desktop 实际使用 | **macOS arm64 GUI 核心流程及测试更新通过** | 默认 Release `.app` 无 Node；受限 PATH 下 MCP、文档创建/读取通过。GUI 评论持久化、建议接受/拒绝均通过。临时签名测试包 0.2.1→0.2.2 安装、服务重启、健康状态和更新前文档读取通过；正式发布签名/HTTPS 仍待测。 |
| 4. 数据升级与回退 | **数据库备份恢复及更新后读回通过；故障回滚注入待验** | 旧核心与 Rust 的数据库备份恢复隔离演练通过；签名测试 updater 更新前写入的文档在 0.2.2 重启后仍可打开。Tauri updater 2.14.1 有替换失败恢复代码及单测；CoSpace 安装中途失败回滚尚未注入。 |
| 5. 跨平台构建与分发 | **未运行本分支 CI** | 本地证据覆盖 macOS arm64；DSH 与 Desktop 的目标矩阵已配置，但本分支无 GitHub Actions 运行。Linux/Windows 包安装、签名与无系统 Node 运行仍未完成。 |
| 6. 性能与维护成本 | **基线已测，结果有利有弊** | macOS arm64 `.app` 体积减少约 78.3%，Rust daemon 空闲 RSS 约为 JS 的 13.4%；小文档操作相近，9 KiB 正文的 Rust Node-API 路径约慢 13%。样本量与宿主覆盖不足以作发布结论。准备脚本曾漏构建 MCP 二进制，已修正为分别选择两个 bin；完整跨平台签名维护成本仍未知。 |
| 7. 现有 JS 初始化竞态 | **本轮未复现** | `npm run check` 通过；独立 SQLite schema/migration 测试重复运行 20 次均通过。历史上出现过一次 `DATA_LAYOUT_MISMATCH`，原因未证实，不能据此断言竞态已不存在。 |

旧 JavaScript 核心、JavaScript Local Runtime、差分 oracle 和只服务于它们的测试已移除；Rust 单元与产品集成测试保留。迁移期 43 项差分通过是历史切换证据，不能在删除 oracle 后继续作为日常测试命令的描述。DSH 与 Desktop 的本地默认构建已切到 Rust，但未执行发布，不能据此宣称新 npm 包或安装器已发布。跨平台 CI、DSH 客户端槽与更新回退仍是发版门禁。
