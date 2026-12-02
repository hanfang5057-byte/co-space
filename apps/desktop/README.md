# CoSpace Desktop

Tauri 桌面入口使用 Rust 本地服务和 MCP、共享审阅 UI。安装包不需要 Node.js；Agent 使用 stdio MCP。用户数据默认位于 `~/.cospace/desktop`，可通过 `COSPACE_DESKTOP_HOME` 指定。首次启动可选择导入旧 Local Server 数据或创建新空间。导入前需停止旧服务，源文件会保留；新旧空间不会同步。DSH 数据保持独立。

[![CoSpace 桌面端：左侧文档工作台与 Agent 接入，右侧文档中高亮标出评论位置并浮出评论卡片。](../../assets/preview-desktop.png)](../../assets/preview-desktop.png)

## 安装

桌面端已正式发布：从 [GitHub Releases](https://github.com/hanfang5057-byte/co-space/releases/latest) 下载对应平台安装包——macOS Apple 芯片 `.dmg`，Linux amd64 `.deb` / `.AppImage`，附件含 `SHA256SUMS` 与各平台签名。Intel Mac 不在支持范围内。AppImage 可通过内置更新通道自动升级；deb 建议使用系统包管理器升级。macOS 安装包为 ad-hoc 签名且未公证，首次启动如被 Gatekeeper 拦截，右键应用选择打开。Windows 暂停发布，本地调试构建仍可用。

WorkBuddy 接入使用已安装的 CoSpace 程序和 `--mcp` 参数，AppImage 不会把临时挂载目录写进配置。移动或卸载应用后需在桌面应用内重新接入。接入会保留其他 MCP 条目；同名配置或 Skill 无法确认归属时会停止并提示检查。

## 开发

桌面端开发和打包需要 Node.js 24 或更高版本、Rust 工具链及相应平台依赖；Node.js 用于前端构建和开发工具，不是安装包运行依赖。在仓库根目录执行 `npm ci` 安装依赖，再运行 `npm run doctor:desktop` 检查 Tauri CLI、Cargo workspace 和本机平台工具链；macOS 还需要 Xcode Command Line Tools。若 Rust 已安装但当前 shell 找不到 Cargo，先运行 `source "$HOME/.cargo/env"`，再从同一终端启动开发命令。运行 `npm run dev:desktop` 启动开发版，运行 `npm run smoke --workspace apps/desktop` 验证 Rust HTTP 服务、UI 会话认证及并发 MCP stdio 客户端。开发版会监视桌面 UI，改动后重新构建并整页刷新；Rust daemon/MCP 或共享包改动需要重新构建并重启。启动时会安全停止空闲的旧版本服务；若 Agent 或审阅页面仍连接，会提示先断开。`npm run package:desktop:local` 会按当前操作系统构建本机调试包并启动它：Apple 芯片 macOS 打开 `.app`，Windows 打开 NSIS 安装器，Linux 启动 AppImage。Intel Mac 不受支持。Linux 本地调试不构建 deb；正式构建矩阵包括 macOS arm64 和 Linux deb/AppImage。

## 发布

每个新版本须按 [release process](../../docs/16-release-process.md) 在验收通过后发布。`Stage signed desktop release` 由 `desktop-vX.Y.Z` 标签触发，也可在该标签上重跑；受保护的 `desktop-release` 环境配置和审批以仓库实际设置为准。工作流构建并验证安装包与 updater 签名，创建或续传草稿，资产齐全后发布 Release，并继续验证和推广更新清单。开发构建默认没有可信更新公钥，不能用于发布更新；正式构建由流水线注入持久化的 `COSPACE_UPDATER_PUBLIC_KEY` 和安全保管的 `TAURI_SIGNING_PRIVATE_KEY`，并在发布前验签。
