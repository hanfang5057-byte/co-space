# EdgeOne Makers 部署手册

站点发布 Rust Companion 的版本化归档、扩展 ZIP 和安装指引。版本准备和产品发布流程见[发布手册](releasing.md)，终端用户安装见 [Rust Companion 说明](../apps/cospace-companion/README.md)。

## 1. 准备发布产物

先发布与 [Companion 版本标记](../release/agent-co-space-version.json)一致的 `browser-companion-v<version>` GitHub Release。按[发布手册](releasing.md#product-publishers)运行 [Build browser Companion assets](../.github/workflows/build-companion.yml)，并在 Actions 中确认成功。Release 包含五个平台的归档、SHA-256 校验文件、安装清单、skill 和签名更新元数据。

Makers 使用 [fetch-companion-assets.mts](../scripts/fetch-companion-assets.mts) 下载与当前版本标记一致的资产。默认访问 GitHub API 和 Release 下载地址。网络出口受限时，可在有网络的环境构建后上传静态产物，或用 `--base https://<镜像>/<tag>` 指向包含同一套 Release 文件的镜像。

## 2. 配置域名

先在 Makers 项目绑定站点域名。域名变更时，在仓库根目录运行以下命令，然后按下一节重建并部署。

```sh
npm run set:site-base -- https://<最终域名>
npm run generate:locales
npm run check:site-base
```

[站点地址同步脚本](../scripts/set-site-base.mts)更新站点构建默认值、安装脚本回退地址、扩展两种语言的安装指引和站点两种语言的元数据。域名进入扩展的安装指引后，已有用户通过下一次扩展更新获得新地址。扩展提交按[商店发布流程](releasing.md#product-publishers)执行。

## 3. 构建并发布站点

Makers 连接 Git 仓库时，选择已经准备好对应 Release 的分支，设置 Node.js 24，执行下方构建命令，输出目录填写 `apps/site/dist`。静态托管模式在本地执行相同命令，再上传整个输出目录。

部署当前签名发行版时，将 `COSPACE_UPDATE_KEY_ID` 和
`COSPACE_UPDATE_PUBLIC_KEY_HEX` 设置为与 Companion 发布工作流一致的公开值。签名私钥只配置在 GitHub Actions Secrets。完整设置见 [Companion 签名说明](../apps/cospace-companion/README.md#release-signing-configuration)。

```sh
npm ci
node scripts/fetch-companion-assets.mts
npm run build:browser-extension
npm run build:site:release -- --base-url https://<最终域名>/
node scripts/verify-companion-assets.mts --dir apps/site/dist/downloads/browser-companion
node scripts/verify-site-install-command.mts --built --wait-for-registry
```

发布构建在替换 `apps/site/dist` 前验证五个平台归档、校验文件、版本指针和 skill。开发预览用 `npm run build:site`，没有下载目录时可以生成待发布页面。站点默认从 npm 获取 `dsh-plugin-space` 的稳定版本，用于中英文安装命令。仅本地离线检查时可传 `--offline`，用仓库版本标记生成。扩展构建提供站点使用的 ZIP，缺少 ZIP 时站点显示从源码构建的入口。

部署时原样保留 `apps/site/dist/downloads/` 下的归档、校验文件、JSON、签名及 skill。保持同一版本路径的资产内容不可变。Makers 的文件大小、文件数、响应头和缓存行为以实际部署验收为准。

## 4. 验收部署

将 `BASE` 设为实际发布地址，再验证安装入口及 Companion 资产。

```sh
BASE=https://<最终域名>
curl -fsS "$BASE/downloads/browser-companion/latest.txt"
curl -fsS "$BASE/downloads/browser-companion/latest.json"
curl -fsSI "$BASE/install/install.sh"
curl -fsSI "$BASE/install/install.ps1"
node scripts/verify-companion-assets.mts --base "$BASE/downloads/browser-companion"
```

打开站点的中文和英文入口，检查 DSH 安装命令、扩展下载和 Agent 安装说明。再在干净浏览器配置中走一次 [Rust Companion 安装流程](../apps/cospace-companion/README.md#install)，用 `cospace-companion doctor --json` 核对注册状态，并在扩展弹窗验证桥接可用。商店扩展 ID 可用后，按 [Companion 命令与浏览器注册说明](../apps/cospace-companion/README.md#commands)维护。
