# Chromium 验收环境

在 macOS 使用支持无头模式的 Chrome for Testing。将环境变量
`COSPACE_E2E_CHROME` 指向可执行文件的绝对路径。以下命令使用同一个 PR、完整提交 SHA 和运行 ID。
每次验收指定独立 ID，保留这三个值可在终端中断后重复清理。
不针对 PR 的本地或定时运行把 PR 写为 0。

```sh
npm run -s acceptance -- doctor
sha=$(git rev-parse HEAD)
for op in prepare start inspect report; do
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
report 的 JSON 包含平台、场景、断言和脱敏证据索引。清理前将 lifecycle.json 与报告一起保存。
场景脚本在私有目录写入经过校验的 scenario.json 后，report 一并包含其中的步骤断言、
状态和证据摘要；状态为 failed 或 blocked 时 report 同样以非零退出。
passed 仅表示当前操作成功，failed 表示断言失败，blocked 表示缺少环境或资源占用，
not_applicable 表示平台不适用。必跑场景只接受 passed。此入口不执行产品业务验收。

## 扩展与 Companion 场景

`npm run e2e:companion` 复用上述私有环境运行完整场景，默认依次覆盖 MCP 创建与回读、
Popup 打开文档、侧栏双向同步、建议处理和离线重连。每一项自行创建所需文档，可用
`--scenario mcp`（或逗号分隔多个场景）及 `COSPACE_E2E_SCENARIO` 单独运行。
断言失败返回 1，缺少浏览器等环境阻塞返回 2，清理失败返回 3；stdout 的
`e2e-report:` 行给出包含场景断言和脱敏证据索引的 JSON 报告，不包含文档内容。
可用 `COSPACE_E2E_PR`、`COSPACE_E2E_SHA` 和 `COSPACE_E2E_RUN` 固定验收身份；
清理失败时按输出提示用同一身份重试 acceptance cleanup。

## DSH 真实宿主

在 macOS 把 `COSPACE_DSH_INSTALL` 指向已安装开发依赖、能运行
`node --import tsx/esm apps/cli/src/bin.ts web --help` 的 DSH 源码根目录。
在 CoSpace 仓库安装依赖后执行以下命令。验收取当前 HEAD 的 Git 归档，在私有目录中
运行 `verify:dsh-package`，不会包含未提交的改动。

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
