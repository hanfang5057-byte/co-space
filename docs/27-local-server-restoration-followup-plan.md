# Local Server 恢复后的修复与生命周期方案

> **已退役的历史计划：** Local Server 已不属于当前产品 workspace；下文的 MCP daemon、npx 安装和 WorkBuddy 步骤不再是当前指引。保留此文仅为历史决策记录。当前 DSH 方案见 [32](32-dsh-plugin-in-process-architecture.md)。

> 历史计划：本页关于 MCP 默认 30 分钟退出和退役流程的描述已被 [生命周期方案](31-daemon-lifecycle-update-proposal.md) 取代。

状态：共享 daemon 已在功能分支落地，待迁移与宿主验收。Local Server 与 DSH 共用数据目录；Desktop 保持独立。自动升级不恢复旧后台更新器，采用 WorkBuddy 的 npx 启动和空闲生命周期。

## 入口和更新触发

WorkBuddy 的 MCP 配置以 npx 为入口：

```json
{
  "mcpServers": {
    "cospace": {
      "command": "npx",
      "args": ["-y", "--prefer-online", "@hanfang5057/co-space@latest", "mcp"]
    }
  }
}
```

该配置是目标方案，新版尚未发布。`--prefer-online` 是 npx/npm 参数，必须放在包名之前。它要求 npm 优先检查远端元数据；只有重新执行 npx 才能触发，不能更新已运行的 MCP 或 daemon，不能保证镜像立即同步、离线可启动或获取到最新版本。WorkBuddy 自带 npm 10.9.7 的本地假 registry 验收已覆盖缓存 A→远端 latest=B，npx 实际启动 B。参考 [npm 配置](https://docs.npmjs.com/cli/v11/using-npm/config/#prefer-online)和 [npx 参数规则](https://docs.npmjs.com/cli/v11/commands/npx/)。registry、代理和镜像同步都会影响结果；不保证离线回退。

WorkBuddy 官方 Connector 文档确认 `runtime: { "type": "node", "version": ">=22.22.2" }` 自 v5.0.0 提供，stdio MCP 通过 `npx` 启动时 WorkBuddy 可准备 Node/npm，不要求用户另装系统 Node。用户当前安装的 WorkBuddy 是 5.11.3。安装器输出该 `runtime` 字段，并从 WorkBuddy 管理的 Node 环境运行安装脚本；Unix shell 安装入口不再限 macOS。需在真实宿主确认 npx 的实际 Node/npm 版本和连接体验。保留用户对 registry 和代理的配置，不强制覆盖。

## 生命周期

现状：`packages/local-runtime/src/mcp-client.js` 在 MCP 连接存在时每 20 秒发心跳；浏览器页面同样发心跳。现有心跳代表连接存活，不能代表用户正在执行实际操作。daemon 不会因空闲而退出，新包启动时发现不同版本 daemon 会报 `LOCAL_SERVER_VERSION_MISMATCH`。

目标过程：

1. WorkBuddy 启动 MCP 时执行 npx，解析所选版本；CLI 创建或连接该 profile 的 daemon。只允许兼容的协议、数据布局和同一版本组合。进程和版本状态使用已有 profile 锁与身份校验协调。
2. MCP 按最近一次真实工具请求计空闲，建议初始默认 30 分钟、可配置；MCP ping、会话心跳不重置空闲。开始请求时登记进行中，完成响应后更新空闲时间。包括排队、错误、取消与初始化的计数规则要在实现中明确测试；不能在有进行中请求或响应未送达时退出。
3. MCP 空闲到期后，先停止接收新请求、完成已接收请求、关闭 MCP 会话并退出自身；保留 stdio 作为协议通道，诊断仅写 stderr。竞争窗口中晚到的请求须有明确失败或完成结果，不能静默丢弃，也不能自动重放有副作用的写操作。
4. 每个 Agent 的 MCP 会话独立计时。daemon 在没有活跃 MCP、没有审阅页面、没有未完成请求且持续空闲一段时间后（建议初始默认 5 分钟、可配置），通过自身受控关闭路径停止、结束 SSE、关闭 SQLite 并清除属于自己的 endpoint；不得仅凭 PID 发送信号或由一个 Agent 终止其他 Agent 的工作。心跳/健康探测不重置业务空闲，页面会话与业务空闲分开计算。
5. 打开的审阅页面在首版保持 daemon 存活，避免自动关闭丢失未保存草稿；页面关闭或失效后才开始 daemon 空闲计时。这意味着打开的页面可能推迟升级，状态中应明确原因。只有未来具备可靠的页面脏状态和恢复机制后，才考虑对空闲页面自动关闭。
6. 下一次实际触发 WorkBuddy 重新启动 MCP 时，npx 再解析包版本。若 daemon 已退出，新版本直接启动；若旧 daemon 因其他 Agent 或页面仍活跃，新客户端不能盲连不兼容版本，也不能强杀。先明确报告当前版本及阻塞原因，并在可安全切换时重新连接；对旧协议或未知服务 fail closed。是否支持同协议跨版本临时连接必须基于版本化兼容契约和测试，不能仅因协议号相同就假设安全。

关键前置：尚未证实目标 WorkBuddy 在 stdio MCP 主动退出后，会在下一次工具调用时重新运行 npx。官方 Connector 文档没有承诺此重连时机。若 WorkBuddy 只在应用启动、连接重试或新会话时启动 MCP，生命周期只能保证该事件发生时检查更新，不能保证“下一次工具调用”自动更新；文档已明确该限制，真实宿主测试仍是发布门槛。

## 停止与版本切换

手动 `service stop` / `restart` 属于辅助诊断入口，不是普通用户安装或更新前置。CLI 默认在审阅页仍打开时拒绝关闭，用户关闭页面后再操作；开发 watcher 可在无活跃 MCP 和未完成请求时通过认证控制接口关闭页面并重启，开发文档要求改动前保存草稿。由 daemon 原子检查会话、进行中请求和 stopping 状态，先拒绝新操作，再有序结束 SSE 和 SQLite；不向 PID 发送停止信号。MCP 活跃时不强制中断。旧版或无法判断的 daemon 保持 fail closed，给出对应版本的安全退出说明。

新版本获取与当前 daemon 切换是两个环节：npx 选到新包后由新 CLI 协调，同版本复用；旧版空闲且身份、协议可确认时安全停止并启动新版本；活动时不覆盖正在使用的运行时。任一启动失败要提供可操作的错误；旧数据保留。数据库布局变化须先备份并校验，不能假定二进制回退等于数据回退。对于已发布旧 Local Server，在独立环境验证旧版退出及旧数据升级，不自动对 Desktop 数据操作。

## 审阅性能

- `getDocumentSummaries` 改为独立轻量 SQL，仅读取 ID、正文版本、UI revision、待审数和时间，不读取或解析所有正文。现有主页需要标题；首次及确有变化时仍通过 `listDocuments` 获取完整列表，不能把不含标题的摘要直接替换主页数据。断线轮询先取摘要，只有摘要变化时再拉完整列表；按现有 revision 保留防抖与事件顺序。
- 评估恢复 Rust 阶段文档标题缓存，缓存按 `ui_revision` 和 SQLite `data_version` 失效，并覆盖跨连接修改、删除、重建和并发情况。若复杂性高，可先以摘要优化为主，测量后再决定标题缓存。
- 恢复 `review_operations` 按文档的表达式索引与删除查询。对已有 v4 数据以幂等、事务性方式添加派生索引；JSON 无效数据不应导致删除失败或误删其他文档。不更改正文、建议、评论及幂等语义，也不因派生索引升级数据布局版本。先确认目标 Node 内置 SQLite 支持表达式索引和 JSON 函数。
- 使用有大量文档与操作记录的合成数据验证查询计划、读入内容量及延迟，和当前实现对比；不能仅凭单元测试宣称性能提升。

## WorkBuddy、发布和 DSH

保留现有安装器的配置归属检查、用户修改保护、原子写入、备份与失败恢复。按真实 WorkBuddy 配置能力生成 npx 参数及 Skill；安装失败时不破坏其他 MCP/Skill。优先提供清晰的手动 MCP 配置，自动安装器只有真实 WorkBuddy 环境通过后才作为可用入口。旧安装器写入的 `@latest` 目前不等于本分支：在新包发布和验证前不开放或宣称该入口已更新。

建立 Local Server npm 发布流程，校验包内容、隔离加载、npx CLI、Node 版本及 registry 版本；正式发布后再更新 WorkBuddy、站点和中英文文档。DSH 保留共享 Node 核心、独立数据、宿主 `auth: required` 和 peer 转发；用户已确认当前 DSH 宿主验收完成，不将此前 Rust 包的验收记录冒充当前 Node 包的验收。

## 验收与顺序

1. 基线：记录当前数据布局、协议、MCP 工具列表和 SSE/UI 行为；保留现有工作区改动并验证 DSH/Local Server 共用一个 daemon。
2. 先验证 WorkBuddy 的 MCP 重连与 npx 执行时机、Node/npm 可用性、`--prefer-online` 在真实版本的在线/离线/缓存表现，再定是否启用 MCP 空闲退出。
3. 验证空闲计时、心跳不重置业务空闲、长请求、并发写入、多个 Agent、打开/关闭/崩溃页面、SSE、版本冲突、未保存草稿、进程崩溃和重新启动，不丢失状态或静默重试写入。
4. 验证从包 A 更新到 B、同版本、缓存命中、registry 不可达、镜像延迟、包下载失败、Node 不兼容、旧协议和数据布局变更；严格区分 npx 获取的版本与实际 daemon 版本。
5. 完成轻量摘要和索引，执行迁移/数据一致性、查询计划及性能对比；按需增加标题缓存。确认 Local Server 和 DSH 的共同核心行为及其他进程更新时的缓存失效。
6. 重新验收 SSE（认证、变更、断线重连、多个页面、退出恢复）、MCP 十工具及事务、浏览器编辑/审阅、Local Server/DSH 旧数据恢复。DSH 真实宿主验收已由用户确认完成；自动测试、真实宿主及平台结果分别记录，不用一项代替另一项。
7. 待发布流水线及目标环境均通过，才更新安装入口和发行说明。保持 Desktop 数据独立；不新增 Desktop 数据导入功能。

## 当前实现与验收记录

- 已实现 MCP 30 分钟工具空闲退出、daemon 5 分钟空闲退出、活动 MCP/页面阻止 daemon 退出、旧版 daemon 空闲时安全切换、活动时拒绝切换。生命周期使用短时隔离 profile 验收；测试覆盖真实工具活动刷新计时、会话关闭、数据保留和版本切换。
- 已实现 metadata-only `getDocumentSummaries`、轮询按摘要变化决定是否读取正文，以及 v4 表达式索引。120 篇合成文档、每篇约 264 KB 的一次性本机测量：摘要中位数约 4.1 ms，完整列表约 49.9 ms；查询计划确认删除使用 `review_operations_document_idx`。这是本机合成数据结果，不代表目标系统延迟。
- 已验证 npm 10.9.7 的 `--prefer-online`：本地假 registry 先提供 A，再切换 `latest` 到 B，npx 从同一缓存执行了 B。WorkBuddy 管理 Node 22.22.2；指定 DSH `dsh-v0.2.3-alpha.3` 官方源码树后，完整 `npm run check` 为 177 通过、0 失败、0 跳过；四项 DSH 接缝检查全部通过。用户确认 DSH 真实宿主验收已完成。DSH 包边界和产物检查通过；Local Server `0.3.0-dev.0` tarball 在隔离目录安装后，CLI 能用独立临时 profile 正常报告服务状态。
- 已恢复 WorkBuddy Node runtime 配置，安装器不再仅限 macOS；Linux 安装路径用独立 HOME 和 WorkBuddy Node 布局作模拟验收。WorkBuddy 5.11.3 官方文档表明其 runtime 功能自 v5.0.0 可用，用户不需另装系统 Node/npm。
- 已新增 Local Server npm 发布工作流，但未设置 release intent、未配置 npm trusted publisher、未发布包。本次 registry 查询中 `@hanfang5057/co-space@latest` 仍为旧版 `0.1.15`，不能把本分支命令描述为已经可安装。
- 待实际 WorkBuddy 验收 stdio 子进程空闲退出后会否在下一次工具调用自动重启；官方文档未承诺这一点。其他目标平台仅在实际验证后声明支持。
