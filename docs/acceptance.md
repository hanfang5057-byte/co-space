# Chromium 验收环境

在 macOS 使用支持无头模式的 Chrome for Testing。将环境变量
`COSPACE_E2E_CHROME` 指向可执行文件的绝对路径。以下命令使用同一个 PR、完整提交 SHA 和运行 ID。
每次验收指定独立 ID，保留这三个值可在终端中断后重复清理。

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
同一运行 ID 的写操作由 SQLite 互斥，重复启动返回 run_busy。锁文件留在用户私有临时目录供重试使用。
cleanup 只回收匹配的浏览器和目录，正常退出超时后会再次核对唯一进程标识并强制结束该临时浏览器。遇到 host_busy 等待退出后再试。
report 的 JSON 包含平台、场景、断言和脱敏证据索引。清理前将 lifecycle.json 与报告一起保存。
passed 仅表示当前操作成功，failed 表示断言失败，blocked 表示缺少环境或资源占用，
not_applicable 表示平台不适用。必跑场景只接受 passed。此入口不执行产品业务验收。
