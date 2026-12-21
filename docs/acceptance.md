# Chromium 验收环境

在 macOS 使用支持无头模式的 Chrome for Testing。将环境变量
`COSPACE_E2E_CHROME` 指向可执行文件的绝对路径。以下命令使用同一个 PR、完整提交 SHA 和运行 ID。
每次验收指定独立 ID，保留这三个值可在终端中断后重复清理。
不针对 PR 的本地或定时运行把 PR 写为 0。

自动验收优先使用 `npm run -s acceptance -- …` 或 `npm run e2e:companion`：macOS 启动分支
已自动传入 `--use-mock-keychain`，无需额外设置。确需手动启动可视化 Chrome for Testing 时，
使用独立测试 profile 和临时 `--user-data-dir`，并同样传入 `--use-mock-keychain`，不要复用
日常 Chrome 配置：

```sh
"/Applications/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing" \
  --user-data-dir="$(mktemp -d /tmp/cospace-chrome-testing.XXXXXX)" \
  --use-mock-keychain
```

若弹窗提示「找不到用于储存 Chromium 的钥匙串」，点「取消」，关闭该实例后用上面的参数
重新启动测试 profile；不要点「还原为默认」，也不要修改系统钥匙串或日常 Chrome 配置。
模拟钥匙串只用于隔离测试实例，不用于验证真实钥匙串行为。

```sh
npm run -s acceptance -- doctor
sha=$(git rev-parse HEAD)
for op in prepare start inspect; do
  npm run -s acceptance -- "$op" 181 "$sha" smoke-1 || break
done
npm run -s acceptance -- cleanup 181 "$sha" smoke-1
```

prepare 返回私有目录和预留 IPC 路径。场景脚本应将构建写入该目录的 build，
使用 home、profile 和 tmp 子目录。start 由 Chromium 分配调试端口，inspect 核对浏览器端点。
设置 `COSPACE_E2E_EXTENSION` 为绝对扩展目录时，start 以该目录加载扩展；路径缺失或无效时返回
blocked。stop 停止匹配的临时浏览器并保留同一目录供再次 start，cleanup 在停止后删除目录。
同一运行 ID 的写操作由 SQLite 互斥，重复启动返回 run_busy。锁文件留在用户私有临时目录供重试使用。
cleanup 只回收匹配的浏览器和目录，正常退出超时后会再次核对唯一进程标识并强制结束该临时浏览器。遇到 host_busy 等待退出后再试。
report 是场景验收报告，必须先有通过校验的 `scenario.json`：缺少报告返回 blocked
`scenario_missing`，不会把浏览器探活当作验收。JSON 中的 `scenario` 保留已校验的场景标签
（如 `mcp`、`mcp+offline` 或 `all`），`scope` 为 `scenario`，并包含平台、断言和脱敏证据索引；
清理前将 lifecycle.json 与报告一起保存。场景脚本在私有目录写入经过校验的 scenario.json 后，
report 一并包含其中的步骤断言、状态和证据摘要，并校验所选场景的必跑断言、重复项、状态一致性
与摘要是否被篡改；状态为 failed 或 blocked 时 report 同样以非零退出。
passed 仅表示当前操作成功，failed 表示断言失败，blocked 表示缺少环境或资源占用，
not_applicable 表示平台不适用。必跑场景只接受 passed。此入口不执行产品业务验收。
生命周期探活使用 `start` / `inspect` 的结果，不构成场景验收。

## 场景目录

运行 `npm run -s acceptance -- catalog` 只打印场景目录，不启动浏览器也不读取身份：
JSON 列出扩展的标准场景（`mcp`、`popup`、`sidebar`、`suggestions`、`offline`）、
探索式 page 操作和 DSH 车道。批量验收用它确定候选必跑场景，再按 Issue 的用户路径
选定断言；目录本身不构成验收证据。

## 扩展与 Companion 场景

`npm run e2e:companion` 复用上述私有环境运行完整场景，默认依次覆盖 MCP 创建与回读、
Popup 打开文档、侧栏双向同步、建议处理和离线重连。每一项自行创建所需文档，可用
`--scenario mcp`（或逗号分隔多个场景）及 `COSPACE_E2E_SCENARIO` 单独运行。
断言失败返回 1，缺少浏览器等环境阻塞返回 2，清理失败返回 3；stdout 的
`e2e-report:` 行给出包含场景断言和脱敏证据索引的 JSON 报告，不包含文档内容。
可用 `COSPACE_E2E_PR`、`COSPACE_E2E_SHA` 和 `COSPACE_E2E_RUN` 固定验收身份；
清理失败时按输出提示用同一身份重试 acceptance cleanup。

## 探索式浏览器验收

Agent 可以连接一个已经运行、身份由 PR、SHA 与运行 ID 唯一确定的实例，使用
`page` 子命令观察和操作页面。start 时可把 `COSPACE_E2E_EXTENSION` 指向扩展目录
（必要时安装 Native Messaging Host），实例只在该私有浏览器中加载这个扩展；不会连接
日常浏览器或任意调试端口。

```sh
export COSPACE_E2E_CHROME=/absolute/path/to/chrome-for-testing
export COSPACE_E2E_EXTENSION=/absolute/path/to/unpacked-extension
sha=$(git rev-parse HEAD)
npm run -s acceptance -- prepare 183 "$sha" explore-1
npm run -s acceptance -- start 183 "$sha" explore-1

# open 支持 popup、review 与不含真实数据的 synthetic 页面
npm run -s acceptance -- page 183 "$sha" explore-1 '{"op":"open","kind":"popup"}'
npm run -s acceptance -- page 183 "$sha" explore-1 '{"op":"locate","kind":"popup"}'
npm run -s acceptance -- page 183 "$sha" explore-1 '{"op":"state","target":"<目标 ID>"}'
npm run -s acceptance -- page 183 "$sha" explore-1 '{"op":"click","target":"<目标 ID>","selector":"#apply"}'
npm run -s acceptance -- page 183 "$sha" explore-1 '{"op":"type","target":"<目标 ID>","selector":"#name","text":"CoSpace synthetic"}'
npm run -s acceptance -- page 183 "$sha" explore-1 '{"op":"wait","target":"<目标 ID>","text":"Submitted: CoSpace synthetic","timeoutMs":2000}'
npm run -s acceptance -- page 183 "$sha" explore-1 '{"op":"screenshot","target":"<目标 ID>","name":"synthetic"}'
```

`locate` 只识别该实例内的扩展 Popup 和评审页（扩展评审页或本机 `/review/` 页面），
返回目标 ID；open 返回新目标 ID。其余操作只接受该实例当前拥有的目标 ID，跨实例或
谎报的 ID 返回 failed/instance_mismatch；目标已消失返回 target_missing；等待超时返回
timeout；浏览器不可用返回 host_unavailable。命令不会接受调试端口或任意 URL，因此
不能把操作转发到另一个运行实例。

每个 page 结果包含本次身份、场景 `exploration`、断言和（截图时）脱敏文件名与 SHA-256。
截图写入该实例私有目录的 `screenshot-*.png`，文件权限仅为当前用户可读；cleanup 会一并回收。
state 返回有界页面文本与控件摘要，只能用于合成数据；不要把真实文档、评论或私人页面内容
写进报告、日志或提交记录。示例脚本打印的结果只保留操作名、状态、原因和截图摘要，不打印页面文本。

以下示例可在基线与 PR 构建上分别重复执行；每次使用不同的运行 ID，并把被验收构建的完整
SHA 传入，结果 JSON 中的 `sha` 即对应那次构建：

```sh
node scripts/explore-example.mts 183 "$baseline_sha" baseline-1 > "/tmp/explore-$baseline_sha.json"
node scripts/explore-example.mts 183 "$pr_sha" pr-1 > "/tmp/explore-$pr_sha.json"
npm run -s acceptance -- cleanup 183 "$baseline_sha" baseline-1
npm run -s acceptance -- cleanup 183 "$pr_sha" pr-1
```

## DSH 真实宿主

在 macOS 把 `COSPACE_DSH_INSTALL` 指向已安装开发依赖、能运行
`node --import tsx/esm apps/cli/src/bin.ts web --help` 的 DSH 源码根目录。
在 CoSpace 仓库安装依赖后执行以下命令。验收取当前 HEAD 的 Git 归档，在私有目录中
按归档的 `package-lock.json` 执行 `npm ci --ignore-scripts --prefer-offline` 安装依赖，
不链接原 checkout 的 `node_modules`；先校验所有 workspace 包真实路径都落在快照内，
再运行 `verify:dsh-package` 并在同一次真实构建中输出 esbuild metafile，随后校验客户端与
服务端输入全部来自快照，宿主加载的正是这次构建的 `adapters/dsh/dist`，不会包含未提交的
工作区改动。缺依赖、断链或路径越界会返回 blocked，失败后自动清理可重试。

```sh
sha=$(git rev-parse HEAD)
npm run -s acceptance -- dsh 184 "$sha" smoke-1
```

脚本只将构建的 adapters/dsh/dist 链接到临时 Web Profile。使用宿主提供的本地登录入口，
通过认证路由创建、编辑和回读合成文档，关闭宿主后用同一 Profile 重启并再次回读。
JSON 记录 SHA、宿主版本和各阶段断言，不记录登录链接、Cookie 或文档内容。
缺少宿主、版本不符或同一运行正在执行会返回 blocked。正常退出自动回收。
强制中断后用 `npm run -s acceptance -- cleanup-dsh 184 "$sha" smoke-1` 清理，
若返回 host_busy，等待宿主退出后重试。为其他宿主场景选用不同的运行 ID。

## 扩展备份跨档案验收

配置上述 `COSPACE_E2E_CHROME` 并确保有 `unzip`，在仓库根目录运行

```sh
npm run build:browser-extension
node scripts/e2e-profile-backup.mts
```

脚本从构建的 ZIP 加载扩展，用临时源档案生成含 Unicode 正文、文件夹和批注的文档，
从界面下载后通过目标档案的文件选择控件恢复。单文件场景只选择唯一的数据文件，
多分片场景连同清单逆序选择。脚本对比重启前后的全部备份存储内容，验证重复导入被拒绝，
并检查缺块、同长度篡改和收到首块后中断均未写入。任一场景失败时返回非零。
