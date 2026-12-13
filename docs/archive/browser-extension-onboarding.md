# 浏览器扩展：极简连接流程设计（国内网络优先）

> **历史归档。** 归档于 2026-12-13。曾用于 Node/npm 安装流程的设计记录。当前安装步骤见 [Rust Companion 说明](../../apps/cospace-companion/README.md)。

> **方案更新：**本文记录的是以 Node/npm Companion 安装器为基础的早期方案，其中相关实现细节不再是当前目标。Rust Companion、Agent 安装指引、skill 与 EdgeOne Makers 静态资产分发的目标架构见[新方案](./rust-companion-domestic-distribution.md)。本文中关于用户卡点、扩展引导、浏览器注册覆盖、错误处理和隐私原则的调研仍可参考；执行前需按新方案重新核对。

> 目标：用户从商店装完扩展后，**≤ 2 个动作**（复制一次命令 → 终端粘贴）即可变成「已连接」。
> 现状是 9 步、5 个境外网络依赖、2 次人工信息传递（扩展 ID、助手自我识别），国内环境下的断点集中在网络与浏览器注册两处。

本文只覆盖浏览器扩展这条路径，不涉及 DSH 插件。

---

## 1. 现状审计：为什么门槛高

一次「连接 AI 助手」今天要跨过这些步骤：

| # | 步骤 | 谁来做 | 国内断点 | 证据 |
| --- | --- | --- | --- | --- |
| 1 | 装扩展 | 用户 | Chrome Web Store 在国内不可直接访问；Edge Add-ons 可访问 | — |
| 2 | 取 32 位扩展 ID | 用户手动复制 | 需要进 `chrome://extensions` 开发者模式 | `popup-entry.tsx:25`、`zh.json` `popup.prompt.text` |
| 3 | 复制长提示词 | 用户手动粘贴给助手 | 助手必须能执行 shell，GUI 类助手直接走不通 | `popup-entry.tsx:215-221` |
| 4 | 助手识别自己的名字 + 系统 | 模型推断 | 9 选 1，模型可能选错；不在名单里的国内助手直接失败 | `install/install.sh:33-37`、`skill-agents.ts:6-16` |
| 5 | 执行 `curl https://hanfang5057-byte.github.io/...` | 助手 | GitHub Pages 在部分网络不可达 / 高延迟，且 `curl` 无超时参数，会长时间挂住 | `install/install.sh`、`install.ps1` |
| 6 | 下载 Node 22.22.2 | 安装器 | `nodejs.org` 慢或不可达；即使本机已有合规 Node 也会白下 50 MB | `install/install.sh:67`、`install.ps1:48` |
| 7 | `npm view` + `npm install` | 安装器 | `registry.npmjs.org` 慢、易超时；依赖树约 46 MB（express / hono / zod / postject） | `install/install.sh:94,105` |
| 8 | 注册 Native Messaging Host | 安装器 | **只写 Google Chrome 目录**，Edge / Brave / Chromium 用户永远连不上，且没有任何提示 | `installer/native-host.ts:83,215-227,310-313` |
| 9 | 重启助手 → 回弹窗点「连接」 | 用户 | 弹窗最多 30 秒才刷新一次状态 | `background.ts:388` |

结论：**只要第 4、5、6、7、8 任一环节失败，用户看到的就是「未连接」，没有任何可执行的下一步。** 这不是文案问题，是链路问题。

---

## 2. 设计原则

1. **不让 AI 助手承担安装。** 助手能否执行 shell、是否问权限、模型是否认对名字，都不可控且不可诊断。安装由用户执行一次确定的命令，助手只负责「用」。
2. **安装器自己收集信息。** 扩展 ID、系统架构、已装助手、浏览器种类，全部本地探测，用户零填写。
3. **默认路径不依赖任何单一境外域名。** 每个资产至少两个源，短超时竞速，失败自动切换。
4. **失败必须给下一步。** 每个错误码对应一个按钮（重试 / 换镜像 / 修复注册 / 看手动配置）。
5. **保持 local-first 与最小权限。** 不新增 `host_permissions`，不扫描用户文档，不上传诊断。

---

## 3. 目标流程

```
[商店安装] → 自动打开欢迎页
   │
   ├─ 屏 1：已生成一条命令（系统/架构/扩展 ID 都已填好）
   │        [复制安装命令]      →  用户 1 次点击
   │        （次选）让 AI 助手执行  /  手动配置
   │
   ├─ 屏 2：粘贴到终端回车（用户 1 次粘贴）
   │        安装器：复用已有 Node 或下载 runtime →
   │                安装 Companion → 注册 Chrome/Edge/Brave →
   │                探测已装助手并写入 MCP + skill
   │        弹窗每 2 秒轮询，自动变绿
   │
   └─ 屏 3：已连接 · Cursor、Claude Code
            重启 Cursor 后即可使用 → 打开工作台
```

用户动作：**复制 1 次 + 粘贴 1 次**（外加一次重启助手）。
不再需要：找扩展 ID、让助手识别自己、复制长提示词、手动改 MCP 配置。

### 3.1 屏 1 文案（`packages/locales/extension/zh.json`）

```
标题：还差一步，连接你的 AI 助手
步骤：① 运行安装命令   ② 重启助手   ③ 完成
主按钮：复制安装命令
副标题：已按 macOS · Apple 芯片 生成 · 无需填写扩展 ID
说明：命令会安装本机连接器（约 30 秒），自动配置检测到的 AI 助手，
      并为 Chrome / Edge 注册浏览器桥接。不会上传你的文档。
次链接：让 AI 助手帮我装 ›     手动配置 ›
```

### 3.2 状态机与错误映射

| 状态 | 触发 | 主文案 | 主按钮 |
| --- | --- | --- | --- |
| `awaiting-install` | 桥接从未连上 | 还差一步，连接你的 AI 助手 | 复制安装命令 |
| `waiting` | 已复制，90 秒内未连上 | 等待连接… 在终端粘贴并回车 | 重新复制 |
| `no-agent` | 安装器未探测到助手 | 没发现受支持的 AI 助手 | 查看支持列表 |
| `browser-not-registered` | 当前浏览器未注册 | 检测到 Edge，但桥接只注册了 Chrome | 复制修复命令 |
| `id-mismatch` | Host 拒绝当前扩展 ID | 当前扩展未注册 | 复制带 ID 的命令 |
| `network-failed` | 安装器报下载失败 | 网络超时，已尝试国内镜像 | 复制镜像版命令 |
| `online` | 握手成功 | 已连接 · {agents} | 打开工作台 |

错误码 → 文案的映射放在 `packages/locales/extension/{zh,en}.json`，不在 Go/TS 里拼中文（遵循仓库国际化约定，改完跑 `npm run generate:locales`）。

---

## 4. 实施方案

### P0：让它「一次成功」（约 1 周，5 个文件）

#### 4.1 多源下载层（`install/install.sh`、`install/install.ps1`）

新增一个 shell 函数 `fetch <asset> <dest>`，按 `COSPACE_MIRROR=cn|global`（默认 `cn`）选择源，**并发探测 + 首个 200 获胜**：

| 资产 | 主源（国内） | 备源 | 兜底 |
| --- | --- | --- | --- |
| `install.sh` / `install.ps1` | CloudBase 静态托管默认域名（无需备案） | `cdn.jsdelivr.net` | GitHub Pages |
| Node runtime | `npmmirror.com/mirrors/node/v22.22.2/`（含 `SHASUMS256.txt`） | `nodejs.org/dist/` | 复用本机 Node |
| Companion 包 | `registry.npmmirror.com` | `registry.npmjs.org` | tarball 直链 |
| 版本清单 `latest.json` | 同静态托管 | jsDelivr | 跳过检查 |

必须加的 curl 参数（今天的脚本一个都没有，网络一抖就静默挂死）：

```sh
curl -fsSL --connect-timeout 8 --max-time 300 \
     --speed-limit 2048 --speed-time 30 \
     --retry 3 --retry-delay 1 -o "$DEST" "$URL"
```

- `--speed-limit/--speed-time`：30 秒内低于 2 KB/s 就放弃换源，这是国内最实用的参数。
- 输出要**可诊断**：每一步打印「使用源 / 已用秒数 / 目标文件大小」，支持人员一眼看出卡在哪。
- 失败时打印 3 行可复制的手动命令，而不是 `exit 1`。

#### 4.2 跳过 Node 下载

```sh
if command -v node >/dev/null 2>&1 && \
   [ "$(node -p 'process.versions.node' | cut -d. -f1)" -ge 22 ]; then
  NODE=$(command -v node)   # 省掉 50 MB 下载
fi
```
（版本比较需按 SemVer 逐段比，`22.22.2` 以下不接受；不满足才下载。）

#### 4.3 浏览器注册矩阵（`installer/native-host.ts`）

`allowed_origins` 接受数组，一次可登记多个扩展 ID；注册位置按浏览器逐个写：

| 浏览器 | macOS | Linux | Windows |
| --- | --- | --- | --- |
| Chrome | `~/Library/Application Support/Google/Chrome/NativeMessagingHosts` | `~/.config/google-chrome/...` | `HKCU\Software\Google\Chrome\NativeMessagingHosts` |
| Edge | `~/Library/Application Support/Microsoft Edge/...` | `~/.config/microsoft-edge/...` | `HKCU\Software\Microsoft\Edge\...` |
| Brave | `~/Library/Application Support/BraveSoftware/Brave-Browser/...` | `~/.config/BraveSoftware/Brave-Browser/...` | `HKCU\Software\BraveSoftware\Brave-Browser\...` |
| Chromium | `~/Library/Application Support/Chromium/...` | `~/.config/chromium/...` | `HKCU\Software\Chromium\...` |

规则：**只给本机实际存在的浏览器写**（目录或其可执行文件存在），避免在没装 Edge 的机器上留垃圾；至少保证 Chrome 一档。
加 `--browser chrome,edge,all` 覆盖参数，并新增 `cospace-agent-space repair-host` 子命令——用户报「连不上」时只需重跑这一条。

#### 4.4 内置商店扩展 ID（`native-host-config.ts`）

```ts
/** 商店分发的固定扩展 ID；侧载/开发版由 --extension-id 覆盖。 */
export const STORE_EXTENSION_IDS = {
  chrome: '待发布后回填',
  edge: '待发布后回填',
} as const;
```

- 安装器的 `--extension-id` 变为**可选**，默认取 `Object.values(STORE_EXTENSION_IDS)`。
- 扩展侧：`const knownStoreIds = [...]`；`chrome.runtime.id` 命中则生成**不含** `--extension-id` 的命令，未命中（侧载）才带。
- 这一步单独就能砍掉「去 `chrome://extensions` 复制 32 位 ID」这个动作。

> 备选（不建议）：安装器扫描浏览器 profile 的 `Extensions/*/manifest.json` 反查 ID。可行但涉及读用户浏览器数据，与 local-first 叙事冲突，仅在商店 ID 尚未回填的过渡期考虑。

#### 4.5 安装器自动配置助手（`installer/agent-config.ts`）

新增 `detectAgents(): SkillAgent[]`，按「配置目录存在 / CLI 在 PATH / macOS 应用存在」三选一判定：

| 助手 | 探测信号 |
| --- | --- |
| claude-code | `~/.claude.json` 或 `claude` 在 PATH |
| cursor | `~/.cursor` 或 `/Applications/Cursor.app` |
| codex | `~/.codex/config.toml` |
| gemini-cli | `~/.gemini` |
| github-copilot | `~/.copilot` 或 `code` 在 PATH |
| windsurf / cline / opencode / workbuddy | 见 `agent-config.ts` 现有路径表 |

`setup` 改成 `--agent auto|all|<name>`，默认 `auto`：

- 探测到 1 个 → 直接配置，打印「已连接 Cursor」。
- 探测到多个 → 全部配置，打印清单（写入前已有备份逻辑，保持不变）。
- 一个都没有 → **不报错退出**，打印「未发现受支持的 AI 助手」+ 6 个带链接的候选 + 「装好后重跑这条命令」。

这一步把「让助手识别自己名字」彻底删掉。

#### 4.6 弹窗改造（`popup-entry.tsx`）

1. `chrome.runtime.getPlatformInfo()` 取 OS/arch → 直接渲染「已按 macOS · Apple 芯片 生成」。
2. 主按钮「复制安装命令」，一个字符串，零占位符。
3. 复制后进入 `waiting`，**每 2 秒轮询一次**（现有 `chrome.alarms` 的 30 秒周期保留做兜底）。
4. 保留旧的长提示词能力，降级为「让 AI 助手帮我装 ›」（同一命令嵌入提示词），不占主位。
5. 手工兜底：可复制的 MCP JSON 片段 + 逐助手路径，给无法执行 shell 的用户。
6. `onInstalled` 时打开 `review.html?welcome=1`（今天只在装完时尝试连一次桥接，用户根本不知道要点扩展图标）。

#### 4.7 自包含安装包（P0.5，砍掉 npm）

现状：`npm install` 会解析依赖树、下载约 46 MB（`@modelcontextprotocol/server` 拖进 express 系）。
做法：`apps/agent-co-space/scripts/build.mts` 里把 `external: []` 全量打包成单个 `dist/cospace-agent-space.mjs`（MCP SDK 的 stdio + skills 是纯 JS，可行；需先 spike 验证动态加载）。
收益：安装 = **下载一个 tarball + 解压**，从「30+ 次 registry 请求」降到 2 次请求，国内失败率断崖式下降。
同时把 `postject`（仅 SEA 构建期使用）从 `dependencies` 移到 `devDependencies`。

#### 4.8 P0 内部排序

先做 **4.3 + 4.4 + 4.5**（浏览器注册、内置 ID、自动配置助手）：三者不依赖商店发版，当天就能在本地验证，合起来直接消掉现状 9 步里的 4 步。
再做 **4.1 + 4.2**（多源下载、跳过 Node 下载）：这是国内成功率的主开关。
最后做 **4.6 + 4.7**（弹窗与自包含包）：体验收尾与体积瘦身。

### P1：免终端（按需，约 3–5 天）

- 提供 `.command`（macOS/Linux）与 `.ps1`（Windows）下载，双击即装；页面提示「如被系统拦截，右键 → 打开」。
- 一键写入助手配置：Cursor 支持 `cursor://anysphere.cursor-deeplink/mcp/install?name=cospace&config=<base64>`，VS Code 支持 `vscode:mcp/install?<urlencoded-json>`（**两处都需实测当前版本**）。扩展在桥接就绪后即可渲染「一键添加到 Cursor」按钮。
- 价值：把「复制 + 粘贴」压到「一次点击」，但引入系统安全提示等新的不确定性，因此排在 P0 之后。

### P2：零安装（战略选项，2–3 周 + 后端）

```
扩展 ⇄(出站 WSS)⇄ 国内中继 ⇄(HTTPS/SSE)⇄ Agent
```
- 用户侧：弹窗点「生成连接码」→ 得到一个 `https://.../mcp/<token>` → 粘进助手的 MCP URL 字段。**零安装、跨浏览器、跨系统**。
- 代价：需要国内托管（默认域名可免备案，自定义域名要备案）、token 鉴权、滥用防护，以及**隐私口径的改写**——中继终结 TLS 后必然看得见正文，端到端加密在「助手是第三方 MCP 客户端」的前提下无法成立。
- 建议：作为独立决策，不要与 P0 混做。国内用户占比高的前提下，它是唯一能做到「真·零门槛」的路径，但会把 local-first 变成需要重新解释的信任模型。
- 细化设计（架构、MV3 保活、错误码、隐私收窄、国内部署、spike 清单）：[zero-install-relay.md](./zero-install-relay.md)。

---

## 5. 国内网络 checklist

- [ ] 默认 `cn` 镜像；`COSPACE_MIRROR=global` 可覆盖；公司代理环境给 `HTTPS_PROXY` 提示。
- [ ] 所有下载带 `--connect-timeout` + `--speed-limit`，不允许无限等待。
- [ ] Node/npm 走 `npmmirror.com`，注意会 302，必须 `-L`。
- [ ] Windows 不假设有 `curl`；PowerShell 路径加 `-TimeoutSec 8`，必要时 `-ExecutionPolicy Bypass`。
- [ ] 无管理员权限：全部 per-user（现状已如此，保持）。
- [ ] 全程中文报错，每条错误后面跟一条可复制命令。
- [ ] 分发侧：Edge Add-ons 作为国内主推渠道；Chrome Web Store 不可达时提供 ZIP/侧载说明。
- [ ] 站点（`apps/site`）从「开发者安装」改为「安装扩展 → 连接助手」两步导览，与弹窗文案一致。

---

## 6. 安全与隐私

- 不新增扩展权限；继续只用 `nativeMessaging`。
- 安装器只在**探测到**的助手上写配置，写入前保留现有备份与精确编辑（现有 `backupConfig` + `applyEdits` 逻辑不放松）。
- 不扫描浏览器 profile、不读取文档、不上传诊断；`--extension-id` 只用于 `allowed_origins`。
- 自动写配置属于「用户主动运行安装器」的明确意图内，但仍要在终端打印将修改的文件路径。
- 若走 P2 中继：必须 E2E，且在中继不可见正文的前提下才允许沿用「资料仅保存在此浏览器」的说法。

---

## 7. 验收与指标

| 指标 | 现状 | 目标 |
| --- | --- | --- |
| 用户动作数（装完扩展 → 已连接） | 9 | ≤ 2 |
| 需要手工填写的字段 | 1（扩展 ID） | 0 |
| 依赖的境外域名（默认路径） | 3（Pages/nodejs.org/npmjs） | 0 |
| 扩展 ID 复制 | 必需 | 商店版免填 |
| 支持浏览器 | 仅 Chrome | Chrome / Edge / Brave / Chromium |
| 失败时可自愈 | 无 | 100% 有下一步按钮 |
| 中位连接耗时 | 未知，易 > 5 分钟 | ≤ 90 秒 |

---

## 8. 风险

1. **双扩展 ID 维护**：Chrome 与 Edge 商店 ID 不同，需在发版流程里同步回填 `STORE_EXTENSION_IDS`，否则新用户命令会缺 ID。
2. **自包含打包**：MCP SDK 若存在动态 `import()`，`external: []` 可能失败；需先做 spike，失败则退回「保留 npm 但换镜像」。
3. **自动写配置的边界**：误判助手已安装（例如残留空目录）会写出一份无用配置；用「目录 + 可执行文件」双信号降低概率。
4. **P2 的信任模型**：中继一旦存在，「本地优先」的叙事需要重写隐私说明并更新商店文案。
5. **商店审核**：`nativeMessaging` + 下载安装脚本的组合需在审核说明里讲清楚。

---

## 9. 待确认

1. 国内主分发渠道是否以 Edge Add-ons 为第一优先（决定文案与默认 ID）？
2. 是否接受新增一个国内静态托管端点（CloudBase 默认域名可免备案），还是继续只依赖 GitHub Pages + jsDelivr？
3. 目标用户是编程助手（Cursor / Claude Code / Codex）为主，还是也要覆盖 GUI 类助手（需要额外的「手动 JSON」路径与国内助手适配）？
4. P2 中继是否在规划内？如果在，P0 的投入应刻意做薄，避免与中继方案重复建设。
