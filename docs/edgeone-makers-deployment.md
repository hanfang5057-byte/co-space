# EdgeOne Makers 部署手册

本文只写「谁在什么时候做什么」。设计背景见 [rust-companion-domestic-distribution.md](./rust-companion-domestic-distribution.md) 第 10 节。

## 依赖顺序

必须先有 GitHub Release，Makers 才能取到二进制；域名确定后，扩展弹窗里的安装地址才能定稿。

1. **发布 Companion Release**（`browser-companion-v<version>`）——需要先把这个分支推到 GitHub 并手动触发工作流。
2. **创建 Makers 项目并绑定域名**。
3. **把域名写回仓库**（4 处），重建扩展，重新部署站点。
4. 商店扩展过审后填入 `STORE_EXTENSION_IDS`，重建扩展。

## 第 1 步：发布 Release

`workflow_dispatch` 要求工作流文件已在默认分支（`main`）上，所以首次发布走发布分支：

```bash
git branch -f release/companion-0.3.4 <reviewed-commit>
git push origin release/companion-0.3.4
gh run watch --workflow build-companion.yml
```

工作流文件进入 `main` 之后，也可以用 `gh workflow run build-companion.yml --ref main`。

成功后应能看到 tag `browser-companion-v0.3.4`，资产含五个平台归档、`manifest.json`、`latest.json`、`latest.txt`、`SKILL.md` 及各自的 `.sha256`。

本地可先自检（不发布，只验证产物）：

```bash
cargo build --release --manifest-path apps/cospace-companion/Cargo.toml
mkdir -p artifacts/companion/darwin-arm64 && cp apps/cospace-companion/target/release/cospace-companion artifacts/companion/darwin-arm64/
node scripts/build-companion-assets.mts && node scripts/verify-companion-assets.mts
rm -rf artifacts/companion apps/site/downloads
```

## 第 2 步：创建 Makers 项目

在 EdgeOne 控制台创建项目，按平台能力二选一：

**方式 A：连接 Git 仓库构建**（Makers 提供构建环境时）

| 配置项    | 值                                                                                                                                                                                          |
| --------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 仓库      | `hanfang5057-byte/co-space`                                                                                                                                                                 |
| 分支      | 发布分支（通常 `main`）                                                                                                                                                                     |
| 构建命令  | `npm ci && node scripts/fetch-companion-assets.mts && npm run build:browser-extension && node scripts/build-site.mts --base-url https://<最终域名>/ && node scripts/verify-site-install-command.mts --built --wait-for-registry` |
| 输出目录  | `apps/site/dist`                                                                                                                                                                            |
| Node 版本 | 24                                                                                                                                                                                          |

要求：构建环境能访问 `api.github.com` 与 `github.com` 的 Release 下载地址。若被墙或限流，改用方式 B，或给 `fetch-companion-assets.mts` 传 `--base https://<镜像>/<tag>`。

**构建环境变量（必需）**：从 Companion 0.3.6 起，Release 里带 `update.json` 与 `update.sig`，`fetch-companion-assets.mts` 会强制验签，因此构建环境必须提供下面两个变量，缺一个就让构建失败：

| 变量                            | 取值                                         |
| ------------------------------- | -------------------------------------------- |
| `COSPACE_UPDATE_KEY_ID`         | 与 GitHub Actions Variables 中的同名变量一致 |
| `COSPACE_UPDATE_PUBLIC_KEY_HEX` | 同上                                         |

两者都是公开信息（公钥被编译进每个发行版二进制，key id 写在签名信封里），不是 secret；私钥只存在于 GitHub Secrets，**不要**放进构建环境。缺变量时的报错是 `configure COSPACE_UPDATE_PUBLIC_KEY_HEX and COSPACE_UPDATE_KEY_ID to verify signed Companion updates`——看到它先去补环境变量，不要去改构建命令。

**方式 B：上传构建产物**（Makers 只托管静态文件时）

同样需要上面那两个环境变量；验签失败时 `fetch-companion-assets.mts` 不会写出 `apps/site/downloads`。

```bash
npm ci
node scripts/fetch-companion-assets.mts
npm run build:browser-extension
node scripts/build-site.mts --base-url https://<最终域名>/
node scripts/verify-site-install-command.mts --built --wait-for-registry
# 上传 apps/site/dist 整个目录
```

`build-site` 默认向 npm 查询 `dsh-plugin-space` 的最新稳定版，并用它渲染安装命令；只有显式传
`--offline` 才回退到 `release/npm-version.json`。因此普通部署命令不会再把旧版本号带上线。
`build:browser-extension` 不是可选项：站点会把 `apps/browser-extension/dist/cospace-browser-extension.zip`
发布为商店审核期间的下载包，缺少它时安装板块只显示「从源码构建」。

两种方式都必须保证 `apps/site/dist/downloads/` 下的非 HTML 文件（`.tar.gz`、`.zip`、`.json`、`.txt`、`.sha256`、`SKILL.md`）原样发布，且不强制改写 `Content-Type`——安装脚本按二进制下载。

## 第 3 步：把域名写回仓库

站点地址在四处出现，用一条命令同一次改完：

```bash
npm run set:site-base -- https://<最终域名>
npm run generate:locales
npm run check:site-base
npm run build:browser-extension      # 弹窗文案与地址进包
npm run build:site
```

`set:site-base` 会改 `scripts/build-site.mts` 的 `DEFAULT_SITE_BASE_URL`、两个安装脚本的回退值、以及 `packages/locales/extension/{en,zh}.json` 里弹窗提示中的安装命令；`check:site-base` 校验四处一致。

**扩展必须重新构建并重新提交商店**：已安装的旧扩展仍指向旧地址，站点换域名无法改变它。

## 第 4 步：验收

```bash
BASE=https://<最终域名>
curl -fsS "$BASE/downloads/browser-companion/latest.txt"
curl -fsS "$BASE/downloads/browser-companion/latest.json" | head -20
curl -fsSI "$BASE/install/install.sh"
node scripts/verify-companion-assets.mts --base "$BASE/downloads/browser-companion"
```

再在一台干净环境跑一次真实安装：

```bash
curl -fsSL "$BASE/install/install.sh" | sh -s -- --extension-id <32 位扩展 ID>
~/.cospace-companion/bin/cospace-companion doctor
```

`doctor` 的 `ready` 应为 `true`，且只列出实际安装过的浏览器。

## 已知未验证项

Makers 侧以下限制尚未实测，首次部署时逐项确认：

- 单文件大小上限（归档约 750 KB–1.6 MB）；
- 单次发布文件数量上限；
- 二进制响应的 `Content-Type` / `Content-Disposition`；
- 静态资源的缓存与回源行为；
- 构建时长与网络出口（能否访问 GitHub Release）；
- 是否原样发布 `dist/downloads` 下的非 HTML 文件。

GitHub Pages 已下线，不再是备用源；任一项不满足时，先在 Makers 侧调整配置，而不是恢复第二个部署目标。
