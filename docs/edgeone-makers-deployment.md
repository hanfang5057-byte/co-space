# EdgeOne Makers 部署手册

站点发布 Rust Companion 的版本化归档、扩展 ZIP 和安装指引。版本准备和产品发布流程见[发布手册](releasing.md)，终端用户安装见 [Rust Companion 说明](../apps/cospace-companion/README.md)。

## 1. 准备发布产物

先按[发布手册](releasing.md)准备候选，再为同一提交打 `companion-v<version>` tag，由 `Release: Companion` 发布准备好的 GitHub Release。新版本使用该 tag；历史版本仍可用 `browser-companion-v<version>` 重新下载。Release 包含五个平台的归档、SHA-256 校验文件、安装清单、skill 和签名更新元数据。

Makers 使用 [fetch-companion-assets.mts](../scripts/fetch-companion-assets.mts) 下载已发布 Companion Release 的资产（默认选择 GitHub 上最高的已发布稳定版本，不会读取尚未发布的版本标记；需要固定版本或镜像时使用 `--tag`/`--version`/`--base`）。默认访问 GitHub API 和 Release 下载地址。网络出口受限时，可在有网络的环境构建后上传静态产物，或用 `--base https://<镜像>/<tag>` 指向包含同一套 Release 文件的镜像。缺少已发布资产或离线时构建失败，现网保持上一次成功部署。

## 部署入口与平台配置核实

仓库内没有 EdgeOne Makers 项目配置或部署凭据，因此无法从代码读取并确认线上项目的关联分支、构建镜像和缓存规则；这些平台配置标记为**待核实**，不得根据文件 `Last-Modified` 推断部署者。

仓库通过 `Deploy: Site` workflow 触发 Makers 部署，并且只在网站自身内容可能变化时触发：推送到 `main` 且修改站点构建输入（`apps/site/**`、`assets/**`、`install/**`、`packages/brand/**`、`package.json`/`package-lock.json`、Companion 下载与站点构建脚本），或同一仓库的 `Release: Companion` 成功发布（站点托管 Companion 下载树和安装脚本），或从 `refs/heads/main` 手动重试。DSH 和浏览器扩展发版不触发站点重建：DSH 版本号 PR 不再修改站点文件，页面在浏览器中从 npm registry 读取最新稳定版并刷新安装命令，静态构建只保留兜底版本；站点也不再托管浏览器扩展 ZIP，页面只链接 Chrome 应用商店、Microsoft Edge Add-ons（审核中）和公开 GitHub Releases。推送路径中的 `package-lock.json` 只作粗过滤；调用 hook 前会对比 `before...after`，仅确认是 DSH/扩展版本元数据同步的推送会跳过部署，依赖解析、站点脚本或其他构建输入变化仍会部署。自动入口仍校验 Companion 的规范发布 tag（`companion-v*`）是 annotated tag 且指向该运行提交；其他来源一律拒绝。Makers 项目应关闭每次 `main` 推送自动部署（或配置等价的路径过滤），统一由该 workflow 调用部署钩子，避免产品发版重复编译；切换前须人工确认 Makers 已关闭全量 push 自动部署且部署钩子仍绑定生产 `main`（仓库配置无法证明这两项外部设置）。首次配置需在 Makers 项目创建绑定生产 `main` 的部署钩子，并把完整 URL 保存为 GitHub 仓库 secret `EDGEONE_DEPLOY_HOOK_URL`；secret 缺失时 workflow 会失败并明确报错。钩子返回 2xx 只表示 Makers 已受理，生产是否更新仍以部署后的 `site-release.json` 和页面回读为准。

已明确的两种交付路径：

- **Git 构建**：Makers 连接本仓库，选择已包含对应发行版下载树的分支，使用 Node 24 执行下方构建命令，输出目录为 `apps/site/dist`。部署后的 `site-release.json` 必须记录该次来源提交 `sourceCommit`。
- **手动上传静态产物**：在可信检出的已准备发行版分支上本地执行同一构建命令，再上传整个 `apps/site/dist`。不要只替换页面或部分下载文件；回退也必须恢复完整目录。

## 2. 配置域名

先在 Makers 项目绑定站点域名。域名变更时，在仓库根目录运行以下命令，然后按下一节重建并部署。

```sh
npm run set:site-base -- https://<最终域名>
npm run generate:locales
npm run check:site-base
```

[站点地址同步脚本](../scripts/set-site-base.mts)更新站点构建默认值、安装脚本回退地址、扩展两种语言的安装指引和站点两种语言的元数据。域名进入扩展的安装指引后，已有用户通过下一次扩展更新获得新地址。扩展提交按[商店发布流程](releasing.md#product-publishers)执行。

## 3. 构建并发布站点

Makers 连接 Git 仓库时，选择已经准备好对应 Release 的分支，设置 Node.js 24，执行下方构建命令，输出目录填写 `apps/site/dist`。站点由 `Deploy: Site` 在站点路径变更、Companion 发布成功或手动重试时调用 Makers 部署钩子触发；不要让平台对每次 `main` 推送自动重建。静态托管模式在本地执行相同命令，再上传整个输出目录。

部署当前签名发行版时，将 `COSPACE_UPDATE_KEY_ID` 和
`COSPACE_UPDATE_PUBLIC_KEY_HEX` 设置为与 Companion 发布工作流一致的公开值。签名私钥只配置在 GitHub Actions Secrets。完整设置见 [Companion 签名说明](../apps/cospace-companion/README.md#release-signing-configuration)。

```sh
npm ci
node scripts/fetch-companion-assets.mts
npm run build:site:release -- --base-url https://<最终域名>/
node scripts/verify-companion-assets.mts --dir apps/site/dist/downloads/browser-companion
node scripts/verify-site-install-command.mts --built --wait-for-registry --rehearse
```

Windows 上 `--rehearse` 会通过真实 PowerShell 安装器写入当前用户 HKCU 的浏览器注册表，禁止在日常账号直接运行。只能在一次性 GitHub-hosted Windows runner（CI 自动识别），或在明确的一次性 Windows 账号中设置 `COSPACE_REHEARSAL_DISPOSABLE_WINDOWS=1` 后运行；演练开始前发现已有 CoSpace 注册、卸载失败、安装目录残留或注册表未清理都会让演练失败。

发布构建写入 `site-release.json`，绑定来源提交、DSH 版本、扩展版本（当前恒为 `null`，站点不再托管扩展 ZIP）、Companion 版本及 `manifest.json`/`latest.json` 摘要、两种安装脚本摘要和两份页面摘要；发布构建要求完整 40 位提交（Git 检出自动读取，离线环境可用 `COSPACE_SITE_COMMIT` 显式指定）。发布构建在替换 `apps/site/dist` 前验证五个平台归档、校验文件、版本指针和 skill。脚本单改后也必须重新走候选包构建与摘要绑定；构建或 `verify-site-install-command.mts --built` 会在安装脚本摘要、版本或内嵌的归档/Skill 摘要不匹配时阻断。`--rehearse` 会在隔离用户目录中直接执行最终 `apps/site/dist/install/` 里的安装脚本，从本地只读服务安装同一份候选包并核对已安装版本，同时确认版本不符、缺少归档和损坏摘要都在写入前阻断；这台机器没有可用候选包或安装器失败时必须在上线前修复。开发预览可用 `npm run dev:site`（构建到独立临时目录后启动本地静态服务并监听站点源文件变更，默认 `http://127.0.0.1:4173/`，可用 `--port`/`--host` 调整；预览构建跳过本地 Companion 下载树，不要求先准备完整发行资产，也不会覆盖 `apps/site/dist` 或保留失败构建），也可手动 `npm run build:site`，没有下载目录时可以生成待发布页面。发布构建默认使用 npm 已发布的最新稳定版作为静态兜底，不会把 `release/npm-version.json` 中尚未发布的版本写成可复制命令；页面加载后在浏览器中从 npm registry 获取最新稳定版并更新安装命令，因此版本号 PR 不需要重建站点。仅本地离线检查时可传 `--offline` 固定仓库版本标记；CI 传 `--registry-latest` 校验构建结果。`--wait-for-registry` 会确认静态兜底版本已发布，页面在浏览器中刷新最新版本。页面只保留 DSH 安装命令、Chrome 应用商店入口、Microsoft Edge Add-ons（审核中）和公开 GitHub Releases 的 ZIP 备用入口（不绑定待发版本号，避免指向尚未公开的资产）；Companion 资产和安装脚本仍随站点发布供扩展弹窗使用，不再在页面展示 Agent 指令或手动下载列表。

部署时原样保留 `apps/site/dist/downloads/` 下的归档、校验文件、JSON、签名及 skill。保持同一版本路径的资产内容不可变。Makers 的文件大小、文件数、响应头和缓存行为以实际部署验收为准。

## 4. 验收部署

上线前已在第 3 节用最终站点目录里的脚本和同一份候选包完成隔离安装；部署后将 `BASE` 设为实际发布地址，只执行只读 GET 核对最终页面、双语入口、版本指针、安装脚本摘要和 Companion 资产；以下命令不会修改生产配置或重发历史资产。

```sh
BASE=https://<最终域名>
node scripts/verify-site-install-command.mts --base "$BASE" --wait-for-registry
node scripts/verify-companion-assets.mts --base "$BASE/downloads/browser-companion"
curl -fsS "$BASE/site-release.json"
curl -fsS "$BASE/downloads/browser-companion/latest.txt"
curl -fsS "$BASE/downloads/browser-companion/latest.json"
curl -fsSI "$BASE/install/install.sh"
curl -fsSI "$BASE/install/install.ps1"
```

`verify-site-install-command.mts --base` 会读取实际服务的 `/` 与 `/en/`、`site-release.json`、两种安装脚本、扩展 ZIP 摘要（存在时）、Companion 清单/归档和安装脚本内嵌摘要，并把 DSH/扩展/Companion 版本和 `latest.txt`/`latest.json` 指针逐项对齐；`--wait-for-registry` 会额外确认 npm 最新稳定版可解析，并确认静态兜底版本已在 npm 发布，页面在浏览器中刷新最新版本。出现缓存混版时会指出具体路径与期望/实际值。页面不再展示 Companion 下载列表或 Agent 指令链接，站点也不再发布扩展 ZIP；Companion 发布资产仍须完整存在并通过相同的字节校验。保存 `site-release.json` 中的 `sourceCommit` 作为上线回读记录。

打开站点的中文和英文入口，核对 DSH 安装命令、Chrome 应用商店入口和简短的 ZIP 备用链接。浏览器扩展如果走商店分发，另外在干净浏览器配置中验证扩展安装与弹窗桥接状态；Companion 安装本身不再留到上线后补验，安装步骤由扩展弹窗提供。商店扩展 ID 可用后，按 [Companion 命令与浏览器注册说明](../apps/cospace-companion/README.md#commands)维护。

### 缓存混版与回退演练

在部署前保留一份已通过本地验收的完整 `apps/site/dist` 快照及其 `site-release.json`。回退只能整目录恢复上一个已验证快照，禁止只回退页面、脚本或单个下载文件。

本地演练：用任意静态服务器托管一个快照副本，运行 `node scripts/verify-site-install-command.mts --base http://127.0.0.1:<port>/`（不传 `--wait-for-registry`，离线固定版本可验收）。随后模拟 CDN 缓存混版（例如仅把 `downloads/browser-companion/latest.txt` 改为旧版本，或仅把英文页面换成另一 DSH 版本），命令必须失败并报告具体文件与版本差异；再恢复整个上一份已验证快照，命令重新通过。之后按同样方式检查真实部署地址。

## 首装信任边界与离线复验

发布任务以 Ed25519 对原始 `manifest.json` 字节签名，生成 64 字节的 `manifest.sig`。它覆盖版本、平台、归档及 Skill 摘要。用于自动更新的 `update.json` 没有 Skill 摘要，不能代替首装清单。

从独立可信的仓库检出版本获取验证器和公钥，使用 Node.js 22.22.2 或更高版本及已安装的项目依赖。在断网环境中，把下列参数换为本地镜像目录及独立确认的版本号。

```sh
node scripts/verify-companion-assets.mts --dir "$MIRROR" --version "$VERSION"
```

站点构建也执行验签，将已验证的版本、归档名、归档和 Skill 摘要写入两份安装脚本。客户端只需系统 SHA-256 工具，Unix 还需要 curl、tar、awk。脚本先核对归档再解包执行，Skill 在写入前单独核对。Skill 校验失败不会撤销已完成的二进制安装。缺工具、缺签名、未知公钥或摘要不符均不能凭同源校验文件放行。未经构建的脚本模板不含可信摘要，不能用于安装。

远程执行命令仍信任站点提供的脚本。脚本本身被替换或整套旧脚本与资产被回放时，这层保护无效。需要独立核验时，从可信检出版本用本地镜像构建站点，使用本地生成的脚本并显式指定版本。更换下载镜像不会更换脚本内的可信摘要。

兼容例外只限已发布的 0.3.7，验证器固定其原始清单的 SHA-256。其他未签名版本拒绝安装。旧版本必须使用匹配版本的可信脚本。轮换前独立核对新公钥，评审更新验证器内置公钥，协调更新发布与部署环境的 `COSPACE_UPDATE_PUBLIC_KEY_HEX`、密钥 ID 和签名端私钥。环境公钥覆盖默认值，只能由可信维护者配置，不能从镜像自动导入。先用隔离测试密钥演练新密钥通过、旧密钥拒绝，再切换并重新生成安装入口。历史验证按版本保留对应可信检出和公钥，不修改既有发行资产。
