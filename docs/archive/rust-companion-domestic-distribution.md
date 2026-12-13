# 浏览器 Companion：Rust 二进制与国内站点分发方案

> **历史归档。** 归档于 2026-12-13。文中的发布版本和部署状态是设计阶段快照。现行操作见[发布手册](../releasing.md)和 [EdgeOne Makers 部署手册](../edgeone-makers-deployment.md)。

> 状态：Phase 0–1 已完成并已验证，Companion Release 已发布；Phase 2（Makers 部署）等待域名。
>
> 已完成：`apps/cospace-companion/` 的 Rust 双模式二进制（`mcp` 与 Native Messaging Host），与参考实现的 28 组线上交换逐字段对齐（`contract/` 快照 + `tests/contract.rs` 回放）；浏览器注册覆盖 Chrome/Edge/Brave/Chromium 与 macOS/Linux/Windows；无 Node 安装脚本与版本化资产清单；站点下载卡与构建脚本。
>
> 已发布：`browser-companion-v0.3.4` 包含五个平台归档、`manifest.json`、`latest.json`、`latest.txt`、`SKILL.md` 及全部 `.sha256`；`fetch-companion-assets.mts` 已从该 Release 拉取并通过 `verify-companion-assets.mts` 逐项校验，站点构建与安装脚本也已在本地按发布布局跑通。
>
> 未完成：Makers 项目已由用户创建，域名未定，因此站点尚未部署；Makers 对二进制资产的大小、数量、响应头与缓存限制未实测。商店扩展尚未过审，商店 ID 未定，安装脚本要求显式 `--extension-id`。
>
> 本文记录目标架构与验证顺序；在 Makers 实测完成前，不宣称“国内站点已是生产默认下载源”。
>
> 本方案承接 [浏览器扩展极简连接流程设计](./browser-extension-onboarding.md)，并调整其默认安装路径：浏览器扩展仍单独安装；Agent 按用户给出的指引下载 Rust Companion 与 skill，完成 MCP/skill 配置；运行时不再要求本机 Node.js 或 npm。旧文档中“安装器下载 Node、npm install Companion”的路径不再作为本方案的目标流程。

## 1. 目标与边界

目标是让国内浏览器用户安装后，尽量只需把站点提供的安装指引交给 Agent，由 Agent 下载本机连接器和 skill 并完成配置。全球用户也应能安装；下载源不可用时应能切换到备选源。

本方案只替换浏览器扩展与 Agent 之间的本机连接层，不重写 CoSpace 审阅核心：

- 浏览器扩展继续运行审阅规则、Review API 适配器和 IndexedDB 存储。
- Rust Companion 提供 MCP stdio 服务和 Native Messaging Host，并通过本机 IPC 将 MCP 工具调用转发给扩展。
- skill 是独立静态文件，与二进制一起从站点下载、校验和安装。
- Agent 配置由安装指引驱动的 Agent/本机安装步骤写入。二进制本身不承担 JSON/TOML 配置编辑、助手探测或 skill 生命周期管理。
- DSH 插件仍沿用 DSH 内安装流程，不纳入此浏览器 Companion 下载链路。
- 浏览器扩展商店审核尚未通过。商店 ID、正式安装按钮和面向普通用户的商店链接，在审核通过前留空或显示待发布状态。

## 2. 目标用户流程

### 2.1 初次安装

1. 用户在安装站点安装浏览器扩展。扩展审核未通过期间，站点保留说明或等待状态，不虚构可用的正式商店安装入口。
2. 用户复制站点生成的 Agent 安装指引，交给自己的 Agent。指引说明 Agent 需要下载平台对应的二进制和 skill，安装到用户目录，配置 MCP 与 skill，并注册 Native Messaging Host。
3. Agent 探测操作系统和 CPU 架构，从站点的版本清单选择对应资产，下载后校验 SHA-256，再安装到稳定的用户级目录。
4. Agent 将 skill 文件安装到该 Agent 支持的 skill 目录；写入 MCP 配置，命令指向本机 Companion 的稳定路径；按浏览器要求注册 Native Messaging Host。写配置前备份已有配置，并只改动相关条目。
5. 用户重启 Agent（如该 Agent 要求），打开浏览器扩展页面检查连接状态并调用一个只读工具完成验收。

用户需要理解的是“把安装指引交给 Agent，并在必要时确认本机命令执行”。Agent 配置格式、安装目录和浏览器注册细节由安装指引处理；不能假定所有 Agent 都能无确认执行任意 shell 命令，必须提供手动配置和修复说明作为兜底。

### 2.2 后续使用

Agent 通过 MCP stdio 启动本机 Companion。Companion 连接 Native Messaging Host/本机 IPC 桥接，扩展执行实际审阅操作并返回结构化结果。审阅数据继续留在浏览器端；不经 EdgeOne 站点或下载服务传输。

### 2.3 卸载与修复

提供可复制的卸载/修复指引：移除对应 Agent 的 MCP/skill 条目、Native Messaging Host 注册和本机 Companion 文件；修复操作可重新下载当前兼容版本并重建注册。卸载应只删除本方案自己管理的文件和配置项，不删除用户文档或扩展数据。

## 3. 运行时架构

```text
AI Agent
  │ MCP over stdio
  ▼
Rust Companion（二进制）
  │ 本机 IPC：Unix domain socket / Windows named pipe
  ▼
Native Messaging Host（二进制的 host 模式或配套进程）
  │ Chrome/Chromium Native Messaging
  ▼
浏览器扩展
  ├─ MCP 工具调用映射到 Review API
  ├─ 审阅规则：现有 TypeScript review-core 与适配器
  └─ 数据：浏览器 IndexedDB
```

实现时优先评估**一个 Rust 可执行文件提供 `mcp` 与 `host` 两种模式**：Agent 的 MCP 配置调用 `... companion mcp`，浏览器 Native Messaging manifest 调用 `... companion host`。这可减少每个平台需要发布的文件数。若 Native Messaging、进程生命周期或平台注册验证显示双模式不合适，再拆成 MCP 与 Host 两个可执行文件；无论拆分与否，安装包都不应依赖 Node/npm。

Rust 边界需要兼容现有行为：

- MCP initialize、capabilities、tools/list、tools/call、stdio JSON-RPC framing 和协议版本协商。
- 当前 8 个工具的稳定名称、描述、输入 JSON Schema、annotations、结果形状和公开错误信封。
- Native Messaging 的长度前缀 framing、扩展 origin 校验、握手、请求 ID、超时、错误映射和关闭行为。
- macOS/Linux Unix socket 权限及清理；Windows 命名管道、Native Messaging 注册表和子进程参数。
- 协议与工具版本要能诊断不匹配，但不得记录文档正文、提示词、工具参数/结果或本地敏感路径。

不要把 `review-core`、SQLite/IndexedDB 存储、浏览器 UI 或业务决策迁进 Rust。扩展仍是审阅逻辑与浏览器数据的唯一执行端。

## 4. Rust 改写范围与成本判断

现有实现的主要边界是 `packages/transport-mcp/server.ts`、`packages/transport-mcp/handlers.ts`、`apps/browser-extension/mcp-entry.mts` 与 `apps/browser-extension/native-host/host.mts`。工具处理逻辑约 700 行，MCP/IPC/Host 入口是数百行级别；此外还有工具契约与端到端 smoke 测试。

`apps/agent-co-space/package.json` 中部分依赖属于旧安装器或构建路径，而不是未来 Rust 运行时：`jsonc-parser`、`smol-toml` 服务于 Agent 配置编辑；`postject` 服务于 Node SEA 打包；`markdown-it` 不在 MCP/Host 主调用链。运行时真正需要替代的是 MCP server、schema/参数校验和标准库能力。Rust 可执行文件会静态/原生链接所需代码，不再通过 npm 下载依赖树。

因此这是**范围受限的边界层重写**，不是核心重写。成本主要来自行为兼容、跨平台桥接和长期维护 TS/Rust 两份工具契约，而非依赖数量。建议通过共享 JSON Schema/契约 fixture 或协议级 golden tests 降低漂移；具体做法在 spike 后确定。

## 5. 资产与版本清单

每次发布生成不可变版本目录，例如：

```text
/downloads/browser-companion/vX.Y.Z/
  manifest.json
  cospace-companion-darwin-arm64[.zip]
  cospace-companion-darwin-x64[.zip]
  cospace-companion-linux-x64[.tar.gz]
  cospace-companion-linux-arm64[.tar.gz]
  cospace-companion-windows-x64[.zip]
  skills/cospace-review/SKILL.md
```

文件名和平台矩阵以实际 CI 构建与验收结果为准；首发可缩小支持矩阵，但页面必须明确展示未支持的平台，不可猜测兼容。版本清单至少包含版本号、平台/架构、相对下载路径、SHA-256、压缩格式、二进制入口模式和最低扩展/桥接协议版本。安装只跟随明确的稳定版本；`latest` 清单用于发现更新，已发布版本资产不可覆盖。

二进制和 skill 作为静态站点资产统一发布，不需要 npm registry，也不需要单独建设对象存储。站点与资产均经 HTTPS 提供。下载后校验清单中的散列；发布侧应生成校验和并在 CI 校验资产清单完整性。后续可增加签名验证，但密钥管理和跨平台签名策略需单独设计，不能把 SHA-256 描述成发布者身份认证。

## 6. React 站点与腾讯云 EdgeOne Makers

目标部署形态是将 React 静态站点和下载资产放进同一个 Git 项目，由 EdgeOne Makers 构建/托管：

- React 应用仍按仓库现有方式构建为静态站点。
- Rust CI 产出的版本化压缩包、skill 文件和版本清单被复制到站点的静态公开目录，随同一部署产物发布。
- 页面、清单和下载链接使用同一站点源，避免浏览器访问 GitHub/npm 才能安装。
- 资产用不可变版本 URL，短缓存或可重验证的 `latest` 清单用于版本发现；新版本发布后不覆盖旧版，便于回滚和排障。
- 国内用户默认使用 EdgeOne Makers 站点；国际用户也使用站点主源。下载失败时安装指引可尝试配置的备用镜像（例如 GitHub Release），并允许用户显式选择国内/全球源。备用地址必须在落地前实际测试连通性、重定向、跨平台下载和缓存行为。
- Git 部署不等于无限制文件托管。实施前要验证 Makers 当前构建产物/单文件/总量限制、文件类型、下载响应头、缓存和大文件下载是否满足二进制资产；超限时再选择 CDN/对象存储。本文不预设这些限制已满足。

发布流水线建议：Rust 多平台构建 → 生成压缩包和 SHA-256 → 生成/校验 manifest → 将版本资产复制到站点静态资产目录 → 构建站点 → 部署 Makers → 对部署后的站点、清单和每个平台下载链接做 HTTP 验收。若 Makers 不支持由 GitHub Actions 直接部署，可采用其支持的 Git 自动部署流程；不在用户机器上动态从 GitHub 拉取源码作为生产下载路径。

## 7. 安全、隐私与可靠性

- 下载只使用 HTTPS；按平台映射静态资产路径，不接受 manifest 中任意外部可执行 URL，避免清单被篡改后诱导下载其他主机文件。
- 校验 SHA-256、压缩包路径和目标文件权限；安装到用户目录，不要求管理员权限。
- 对已有配置先备份，按 Agent 的格式安全编辑，只新增/更新 CoSpace 项；失败时保留备份并给出可操作错误信息。
- Native Messaging `allowed_origins` 只允许正式扩展 ID；开发版/侧载 ID 走显式安装参数。扩展审核通过前不硬编码未确认的商店 ID。
- Rust MCP stdout 只写 MCP 帧，诊断使用 stderr；日志有界、尽力而为，不含用户文档、工具内容、凭据、Cookie 或完整本地路径。
- 下载、解压、注册、MCP 启动和扩展握手各有超时与明确错误提示；错误提示提供重试、切换源、手动修复路径。
- 下载站点只分发代码/skill，不接收 MCP 请求，不代理审阅正文，不引入云端中继。用户数据仍在本机浏览器内。

## 8. 分阶段实施与验收

### Phase 0：Rust 协议 spike

在不替换现有实现的前提下验证：Rust MCP stdio initialize/tools/list/tools/call；一个只读工具完整经过 MCP → 本机 IPC → Host → 扩展 → 返回结果；macOS 至少一个架构先跑通。确认 Native Messaging 长度帧、进程退出、stderr/stdout 隔离和扩展 origin 校验。

**通过条件：**现有浏览器扩展无需迁移审阅逻辑即可被 Rust Companion 调用；现有 MCP 客户端能发现工具并获得与 TS 一致的结果/错误。

### Phase 1：契约兼容与平台构建

迁移全部 8 个工具定义和校验；补充协议 fixture，逐项对照 TS 参考实现；构建首发平台矩阵。验证 macOS、Windows、Linux 的本机 IPC、Native Messaging 注册、进程清理和升级/卸载。继续保留 TS 版本作为行为参考，直到平台验收完成。

**通过条件：**全部工具契约一致；每个平台安装、连接、只读验收、重启 Agent 后重连、修复、卸载均通过；无 Node/npm 运行时依赖。

### Phase 2：EdgeOne Makers 静态资产部署

先部署一个含测试文件的预发布版本，检查 Makers 能否与 React 项目一起交付压缩包和 skill；测试中国网络及海外网络下站点访问、下载速度、缓存更新、错误重试、SHA-256 校验。确认额度/限制后再确定最终资产布局。

**通过条件：**用户从部署站点获得页面、manifest、所有目标平台资产和 skill；无需访问 GitHub 或 npm 即可完成国内安装；备用源可单独验证。

### Phase 3：正式接入与维护

在扩展商店审核通过、固定扩展 ID 确认、站点下载验收和平台签名/安全策略确定后，发布正式安装指引。将 Rust 资产与扩展版本、桥接协议版本和 skill 版本纳入同一发布记录；先小范围发布，再扩大覆盖。设置回滚到前一版 manifest/资产目录的办法。

## 9. 仍需决策或验证的事项

1. Rust MCP crate 与协议版本；先 spike 验证，不预先锁定实现库。
2. 一个双模式二进制还是两个二进制；优先验证单二进制方案。
3. 首发 OS/架构矩阵与各平台签名/隔离提示的处理方式。
4. 各 Agent 配置和 skill 的正式安装目录、自动检测能力、需要重启的行为及权限确认体验。
5. EdgeOne Makers 对二进制静态资产的大小、数量、响应头和缓存限制，以及其 Git 自动部署触发方式。
6. 国际备用源的选择、优先级与故障切换策略；国内 EdgeOne 主源不能被误当成全球可达的保证。
7. 扩展商店 ID、审核通过后的页面链接与开发版扩展 ID 覆盖流程。


## 10. 本地与 Makers 构建步骤

实现对应代码：`scripts/build-companion-assets.mts`（生成资产与清单）、`scripts/verify-companion-assets.mts`（校验本地目录或线上 URL）、`scripts/fetch-companion-assets.mts`（从 GitHub Release 拉取）、`scripts/build-site.mts`（复制 `apps/site/downloads` 到站点产物）。

### 10.1 本地构建

```bash
# 1. 按目标平台构建 crate，并把二进制放到 artifacts/companion/<os>-<arch>/
cargo build --release --manifest-path apps/cospace-companion/Cargo.toml --target aarch64-apple-darwin
mkdir -p artifacts/companion/darwin-arm64
cp target/aarch64-apple-darwin/release/cospace-companion artifacts/companion/darwin-arm64/

# 2. 生成 apps/site/downloads/browser-companion/<version>/ 与 latest.{json,txt}
node scripts/build-companion-assets.mts          # npm run build:companion-assets
node scripts/verify-companion-assets.mts         # npm run verify:companion-assets

# 3. 构建站点（存在 downloads 时一并复制；不存在时页面显示“尚未发布”）
node scripts/build-site.mts                      # npm run build:site
```

`build-site` 会把 `install/install.sh`、`install/install.ps1` 一并发布到 `dist/install/`（`.sh` 保持 0755），并把文件里的占位符 `__COSPACE_SITE_BASE__` 替换成本次构建解析出的站点地址（不带结尾斜杠），因此部署到 EdgeOne Makers 后，扩展弹窗指向的 `/install/install.sh` 都存在且默认指向站点本身。仓库里的 `install/` 源文件保留占位符，供 `npm run check:site-base` 校验。

skill 默认取 `apps/cospace-companion/skill/cospace-review/SKILL.md`（Rust 二进制用 `include_str!` 嵌入的同一份文件，由 `npm run sync:companion-skill` 从 Agent 契约生成）；需要旧 Node 版本时可用 `--skills apps/agent-co-space/dist/skills` 覆盖。

支持 `<os>-<arch>`：`darwin-arm64`、`darwin-x64`、`linux-x64`、`linux-arm64`、`windows-x64`。缺少某个平台目录时只跳过该平台（矩阵未补齐是合法状态）；一个平台都没有则失败。macOS/Linux 打 `.tar.gz`（ustar，成员 `cospace-companion`，mode 0755，`tar -xzf … -C dest` 直接得到 `dest/cospace-companion`），Windows 打 `.zip`（根目录 `cospace-companion.exe`）。归档使用固定 1980-01-01 时间戳、固定顺序与固定属主，重复构建 SHA-256 不变。

除 `manifest.json` 外，版本目录同时产出给无 JSON 解析器的安装脚本使用的纯文本文件：`browser-companion/latest.txt`（仅一行版本号加换行）和每个归档、skill 的 `<文件名>.sha256`（coreutils 格式：`小写 hex` + 两个空格 + basename + 换行）。`verify-companion-assets.mts` 会同时核对清单、归档内容（入口名与权限）、`latest.txt` 和这些 sidecar。

### 10.2 GitHub Release（供 Makers 消费）

`.github/workflows/build-companion.yml` 矩阵构建五个目标，第二个 job 运行 `node scripts/build-companion-assets.mts` 与 `node scripts/verify-companion-assets.mts`，然后发布 tag `browser-companion-v<version>`（版本取自 `release/agent-co-space-version.json`）。Release 资产包括各平台归档、其 `.sha256` sidecar、`manifest.json`、`latest.json`、`latest.txt`、`SKILL.md` 与 `SKILL.md.sha256`（Release 资产名不能含 `/`，skill 以 basename 发布）。已发布版本与 Release 不可覆盖，重发需先提升版本号。

### 10.3 EdgeOne Makers

- 构建命令：`npm ci && node scripts/fetch-companion-assets.mts && node scripts/build-site.mts`
- 输出目录：`apps/site/dist`
- 站点基址：`build-site.mts` 默认用 `https://cospace.hakov.cn/` 生成复制给 Agent 的清单地址；需要临时指向别处时用 `node scripts/build-site.mts --base-url https://<域名>/`（或环境变量 `COSPACE_SITE_BASE_URL` / `COSPACE_SITE_BASE`）覆盖。
- 网络约束：Makers 构建环境必须能访问发布源（默认 `api.github.com` 与 `github.com` 的 Release 下载地址）。不可达或限流时，用 `--base https://<镜像>/<tag>` 指向镜像，或把已生成的 `apps/site/downloads` 提交进仓库/由 CDN 提供；`fetch-companion-assets.mts --check` 只检查资产是否齐备，不写文件。
- 发布后验收：`node scripts/verify-companion-assets.mts --base https://<域名>/downloads/browser-companion`，逐项核对 `latest.json`、`latest.txt`、清单、sidecar、归档摘要与归档入口。
- **换域名要同时重建扩展**：浏览器扩展弹窗里的安装提示仍硬编码站点地址（`packages/locales/extension/{en,zh}.json`），`npm run check:site-base` 要求它与 `scripts/build-site.mts` 的 `DEFAULT_SITE_BASE_URL` 一致。切换 Makers 域名时必须改这一处、重建并重新提交扩展；只改站点构建的 `--base-url` / `COSPACE_SITE_BASE` 只会影响页面生成的指引与新部署站点的 `install/*` 默认值，无法改动已装扩展中的旧地址。
> 具体操作顺序、控制台配置与验收命令见 [EdgeOne Makers 部署手册](../edgeone-makers-deployment.md)。

- **仍待验证（Makers 侧）**：构建产物的单文件大小上限、文件数量上限、二进制下载的响应头（`Content-Type`/`Content-Disposition`）、缓存与回源行为、构建时长与网络出口、以及是否会把 `apps/site/dist/downloads` 下的非 HTML 文件原样发布。在这些限制确认前，不把 Makers 当作唯一源，保留 GitHub Release 作为备用镜像。

## 11. 代码规范与审计结论

Rust 侧规范写入 `AGENTS.md` 的「Rust best practices」，与 TypeScript 一节对应；`apps/cospace-companion` 按该规范做了一次逐文件审计。强制约束（编译期生效）：

- `#![deny(unsafe_code)]`：唯一的 `unsafe` 是 Windows 上取随机数的 `ProcessPrng` FFI，带 `SAFETY` 注释并单独 `#[allow]`。
- `#![deny(clippy::unwrap_used, clippy::expect_used, clippy::panic)]`：库与二进制目标不允许 panic 快捷方式，仅 `#[cfg(test)]` 放开。唯一的运行期 `panic!` 是内嵌的 `contract/catalog.json` 解析失败（构建期不变量，由契约测试保证），已单独 `#[allow]` 并说明。
- `#![deny(missing_docs)]`：每个公开项与模块都有文档；公开的 `Result` API 都写了 `# Errors` 契约。

审计中修掉的实质问题：

- 浏览器回应等待改为有界：host 侧 `recv_timeout(60s)`，超时清理 pending 并回 `EXTENSION_OFFLINE`；bridge 侧在 Unix 上额外设置 socket 读超时。此前扩展崩溃时线程会一直挂住。
- 不可信数值不再直接 `as usize`：分页 cursor、`from`/`to` 范围都走 `usize::try_from`，失败映射为 `INVALID_CURSOR` / `INVALID_RANGE`（32 位目标上不会静默截断）。
- 去掉静默兜底：manifest 序列化错误改为向上返回；`doctor` 的 `current_exe` 失败显示 `<unresolved>` 而不是空串；仅剩的 `render_json` 兜底注明「`Value` 序列化不会失败」。
- `doctor` 的就绪判定删掉冗余布尔（`(installed || registered) && registered && launcher_present` 等价于后两项），避免误读。
- 逐字节 `format!` 拼 SHA-256 十六进制改为查表，去掉每字节一次分配。
- `tools.rs` 从 1250 行拆成 `tools.rs`（719 行：校验与 8 个工具）与 `tools/support.rs`（556 行：桥调用、文档校验、引用、分页、UTF-16 范围、搜索、评论整形），符合「模块超过约 800 行就拆」的约定。

已知偏差（有意保留）：

- `install.rs` 的 `register`/`unregister` 在 Unix 上恒成功却保留 `Result` 与 `&self`，以便调用点不必 `cfg` 分支；已就地注释。
- pedantic 级 clippy 仍有 `must_use` 与文档反引号类提示；仓库只要求默认 `cargo clippy --all-targets` 零告警，pedantic 作为参考而不阻断。
- Windows 与 Linux 目标只做了交叉编译检查（`cargo check --target …`），未在真机运行；macOS arm64 为实际构建与测试平台。

验证命令：`cargo fmt --check`、`cargo clippy --all-targets`、`cargo test`（25 个测试）、`npm run check:companion-contract`、`npm run check:companion-skill`。

## 12. 两套 MCP 实现的一致性保证

DSH 插件用 TypeScript，浏览器扩展用 Rust。它们并不是两份独立实现，而是「一份 TypeScript 规范 + 一个 Rust 移植」，一致性靠四层机制维持，其中三层已经自动化：

| 层 | 保证内容 | 机制 | 位置 |
|---|---|---|---|
| 1. 工具规范 | 工具名、描述、输入 schema、校验顺序 | 两端 TypeScript 宿主都调用同一个 `createToolSpecs`；Rust 的 catalog 由该实现在构建时录制 | `packages/transport-mcp/handlers.ts` → `scripts/companion-contract.mts` → `apps/cospace-companion/contract/catalog.json` |
| 2. 线上契约 | 每个工具的请求/响应/错误信封逐字段一致 | 录制 28 组真实交换，Rust 用同一 stub 浏览器回放并比对 | `apps/cospace-companion/tests/contract.rs` |
| 3. 错误码与故障域 | 哪些码可以透给 Agent、归属 core/edge/external | `packages/diagnostics` 导出 `REVIEW_ERROR_CODES`，脚本生成 `contract/error-codes.json`，Rust 单测逐项比对 | `scripts/generate-companion-codes.mts`、`src/error.rs` |
| 4. Kernel 语义 | 文档/建议/评论的业务规则 | 两端各自实现 review-core 端口（SQLite / IndexedDB），由共享 kernel 契约测试保证；Rust 只转发，不实现规则 | `npm run check:kernel` |

另外，两个 TypeScript 宿主之间由 `test/mcp-host-parity.test.ts` 直接比对：同一 scenario 分别走 DSH native 工具与 MCP facade，逐字段 `deepEqual`，失败时连 `CODE: message` 文本也要求一致。这样第 1 层不只停留在「共用函数」，还有可执行的回归证据。

本次核对发现并修复的真实不一致：Rust 的 `SAFE_CODES` 只有 42 个码，TypeScript 有 70 个。浏览器 kernel 可能返回的 `EDIT_REQUIRES_UNANNOTATED_DOCUMENT`、`DATA_LAYOUT_MIGRATION_REQUIRED`、`ALREADY_EXISTS`、`PERMISSION_DENIED`、`STORAGE_FULL`、`IO_ERROR` 等会被 Rust 降级成 `INTERNAL`，而 DSH 会显示原始码——同一个失败在两个宿主上表现不同。现在四个码表与 TypeScript 完全一致，并由单测锁定。

CI 保障（此前 Rust 侧完全不在 CI 里）：

- `Verify workspace` 增加 `check:companion-codes`、`check:companion-skill`、`check:companion-contract`，TypeScript 侧改动导致 Rust 输入过期时直接失败。
- 新增 `Verify Rust Companion` job：`cargo fmt --check`、`cargo clippy -D warnings`、`cargo test`（含契约回放与码表比对）、`cargo check --target x86_64-pc-windows-gnu`。
- CI 触发路径补上 `apps/cospace-companion/**`，此前只改 Rust 不会触发 CI。

修改工具时的流程（缺一步就会在 CI 失败，不会静默漂移）：

1. 改 `packages/transport-mcp/handlers.ts` 或 `packages/agent-contract`；
2. `npm run capture:companion-contract` 重新录制，提交 `contract/`；
3. `npm run sync:companion-skill` 刷新内嵌 skill；
4. 改了错误码则 `npm run sync:companion-codes`；
5. 在 `apps/cospace-companion` 里补齐 Rust 行为并 `cargo test`。

仍无法自动保证的部分：两端存储后端不同（SQLite vs IndexedDB），服务层行为差异只能靠共享 kernel 契约测试与手工验收；Rust 的契约覆盖是「已录制行为」的回归，不构成任意输入下的等价性证明，因此新增工具或分支时要补录制用例。
