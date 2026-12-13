# CoSpace 技术架构审计报告

> **历史归档。** 归档于 2026-12-13。报告和源码引用对应原审计基线。后续处理结果见[归档索引](README.md#审计与处置记录)。

审计日期 2026-12-12 · 本地 `dev` · 提交 `859f165` · 审计开始时工作区干净，领先本地记录的 `origin/dev` 5 个提交。结论适用于这份源码，不能据此判断线上版本。

## 一、决策摘要

**建议保留共享评审内核、双存储和独立 Rust 连接器，先修复数据保护和外部调用的一致性。** 当前架构适合个人本地工作区。DSH 和浏览器各自拥有数据与事务，评审规则复用，离线编辑无需再运维一个服务。当前没有证据支持把两端合并成一个常驻服务，也没有跨设备同步或多人并发合并的基础。

运行架构有四项高优先级问题。浏览器目录写入可能丢弃无法识别的记录，历史操作可能让空工作区也无法备份，同一发送请求并发重试可能重复调用宿主，Companion 的部分输入和并发资源缺少前置上限。前三项已用隔离数据复现，第四项来自源码检查。**建议下一次相关产品发布前处理这四项，或明确记录接受风险的条件。** 这是审计建议，当前 CI 没有这些发布门槛。

**补充审计发现第 5 项 P1**。扩展发布 ZIP 缺少弹窗依赖的主题文件。应在下次扩展发布前修正，并直接验收解压后的发布包。全文共 15 项发现，含 5 项 P1、8 项 P2、2 项 P3。技术选型与工程配置详见第六、七节。

| 编号 | 优先级 | 影响范围 | 证据 | 核心验收条件 |
|---|---|---|---|---|
| A1 | P1 | 浏览器数据完整性 | 异常记录注入实验 | 无法解释的记录阻止整笔目录写入，原数据可导出 |
| A2 | P1 | 浏览器备份、两端历史数据 | 内核与存储实验 | 历史增长后仍能完整恢复，删除及重试语义有明确约定 |
| A3 | P1 | DSH 评论发送 | Host API 并发实验 | 同一操作只有一次宿主调用资格 |
| A4 | P1 | Rust 进程可用性 | 静态检查 | 读取、连接、在途请求和等待均有上限 |
| A5 | P2 | 双存储行为 | 对照实验 | 删除文档后两端均查不到活动协作说明 |
| A6 | P2 | 大工作区响应时间 | 本机微基准、静态检查 | 单文档操作成本与无关正文总量脱钩 |
| A7 | P2 | 兼容性、发布 | 工作流与测试核对 | 发布候选覆盖实际 Rust 与浏览器组合 |
| A8 | P3 | 维护成本 | 源码结构 | 按状态和生命周期拆分，保持公开契约 |

P1 表示存在数据损失、恢复失败、重复外部动作或进程资源失控的具体路径。P2 表示已确认的局部偏差或随规模、版本变化扩大的风险。P3 表示可随功能演进逐步处理。优先级综合后果与触发条件，没有生产发生率数据。

## 二、系统边界和合理性

```mermaid
flowchart TB
  subgraph DSH["DSH 插件进程和宿主界面"]
    UI1["共享 UI · DSH 适配器"] --> HTTP["认证 HTTP / Host API"]
    HTTP --> K1["ReviewKernel"]
    T["DSH MCP 工具"] --> K1
    K1 --> S["SQLite · 单写者"]
    S -->|提交后通知| E["ChangeFeed / SSE"]
    E --> UI1
    HTTP -->|用户触发发送| P["宿主会话"]
  end
  subgraph Browser["浏览器配置文件"]
    UI2["共享 UI · 扩展适配器"] --> W["MV3 后台工作线程"]
    W --> K2["ReviewKernel"]
    K2 --> I["IndexedDB"]
    I -->|提交后通知| W
    W -->|变更消息| UI2
  end
  A["外部 Agent"] <-->|stdio| M["Rust MCP 进程"]
  M <-->|本机 IPC| H["Rust Native Host 进程"]
  H <-->|Native Messaging| W
```

两处内核框表示同一套代码在不同环境中的实例。Rust 两个进程使用同一可执行文件。图中的箭头表示调用或通知，未画出所有返回值。

| 设计维度 | 判断与依据 | 建议保留的约束 |
|---|---|---|
| 领域与依赖 | [内核](https://github.com/hanfang5057-byte/co-space/blob/859f16541f5feabbe4c794a029ddf89f17199784/packages/review-core/src/kernel.ts)组织文档、树、建议、评论和协作说明的事务。[边界脚本](https://github.com/hanfang5057-byte/co-space/blob/859f16541f5feabbe4c794a029ddf89f17199784/scripts/verify-adapter-boundaries.mts)解析导入图并限制包依赖，另有若干源码正则断言。 | 业务规则由内核裁决。宿主能力通过契约提供。对关键行为增加运行时测试，减少对源码拼写的依赖。 |
| DSH 生命周期 | [local-space.ts](https://github.com/hanfang5057-byte/co-space/blob/859f16541f5feabbe4c794a029ddf89f17199784/adapters/dsh/server/local-space.ts#L90)合并并发打开请求，取得配置目录所有权，再打开 SQLite、恢复中断发送并建立事件流。[入口](https://github.com/hanfang5057-byte/co-space/blob/859f16541f5feabbe4c794a029ddf89f17199784/adapters/dsh/index.ts#L172)为 HTTP、SSE 注册认证并检查所有者，用户查询转交宿主身份。 | 维持进程内运行和单写者。无 peer 的兼容路径依赖宿主准入语义，升级宿主时复测所有者、非所有者及缺失身份。 |
| 浏览器与离线 | [manifest](https://github.com/hanfang5057-byte/co-space/blob/859f16541f5feabbe4c794a029ddf89f17199784/apps/browser-extension/manifest.json)声明 nativeMessaging、alarms、storage。[后台](https://github.com/hanfang5057-byte/co-space/blob/859f16541f5feabbe4c794a029ddf89f17199784/apps/browser-extension/background.ts#L605)区分本地操作、已确认的桥接占用及远端请求。 | 本地可用性与 Agent 可达性分开验证。多浏览器互斥不提供跨配置文件数据同步。 |
| 用户控制 | [共享界面](https://github.com/hanfang5057-byte/co-space/blob/859f16541f5feabbe4c794a029ddf89f17199784/packages/review-ui/src/SpaceApp.tsx#L1040)按能力选择发送或复制处理提示。[Host API](https://github.com/hanfang5057-byte/co-space/blob/859f16541f5feabbe4c794a029ddf89f17199784/packages/host-api/src/index.ts#L129)发送引用和指令，未确认结果记为 unknown。建议决策通过内核单独执行。 | 保留显式发送、用户接受建议、结果未知时禁止静默重发。A3 说明它们还需要事务保障。 |
| 变更与恢复 | [同步逻辑](https://github.com/hanfang5057-byte/co-space/blob/859f16541f5feabbe4c794a029ddf89f17199784/packages/review-ui/src/document-change-sync.ts#L223)依据修订号刷新，并提供列表重读和定时回退。[SQLite 迁移](https://github.com/hanfang5057-byte/co-space/blob/859f16541f5feabbe4c794a029ddf89f17199784/packages/storage-sqlite/src/kernel-migration.ts#L94)校验备份完整性和行数。[浏览器恢复](https://github.com/hanfang5057-byte/co-space/blob/859f16541f5feabbe4c794a029ddf89f17199784/packages/storage-indexeddb/index.ts#L374)在同一事务内确认目标为空再导入。 | 变更通知只负责提醒，持久状态为准。延续[数据升级规则](../data-upgrades.md)，原地升级前验证备份，跨目录导入保持独立。 |
| 更新与诊断 | [更新清单](https://github.com/hanfang5057-byte/co-space/blob/859f16541f5feabbe4c794a029ddf89f17199784/apps/cospace-companion/src/update/manifest.rs#L166)校验签名、有效期及回退下限，[发布流程](https://github.com/hanfang5057-byte/co-space/blob/859f16541f5feabbe4c794a029ddf89f17199784/.github/workflows/build-companion.yml#L129)检查签名配置。[诊断包](https://github.com/hanfang5057-byte/co-space/blob/859f16541f5feabbe4c794a029ddf89f17199784/packages/diagnostics/src/index.ts)统一事件字段和错误分类。 | 保留签名、分阶段切换和恢复机制。容量诊断只增加数量、字节区间、耗时和稳定错误码，不记录内容、路径或原始异常。 |

## 三、重点发现

### A1 · 浏览器目录改动会永久丢弃解析失败的文档

[IndexedDB 树事务](https://github.com/hanfang5057-byte/co-space/blob/859f16541f5feabbe4c794a029ddf89f17199784/packages/storage-indexeddb/index.ts#L534)对全部原始文档执行 canonical 并过滤 null，随后清空文档和文件夹仓库，再写回过滤后的树。事务可以原子地提交一个已不完整的集合。只读列表也会隐藏异常项，用户可能没有异常提示。

在全新 fake-indexeddb 中先创建正常文档，再直接放入一条仅含 id 和 body 的模拟残缺记录。导出确认两条都在。通过内核新建另一篇正常文档后，导出只剩两篇正常文档，残缺记录消失。触发前提是库中已有不符合当前解析规则的数据，未发现正常创建必然生成这种记录，也没有证据表明用户已丢失数据。

**修复建议**　在执行变更前逐项校验原始记录和引用关系，解析失败则中止事务并提示恢复，保留不依赖正常解析的原始导出路径。后续改为按差异写入。回归测试应覆盖新建、移动、删除，逐项比较失败前后四个仓库、树修订号和变更事件，确保均未改变。

### A2 · 操作历史保留已删正文，可能耗尽浏览器备份额度

[创建文档](https://github.com/hanfang5057-byte/co-space/blob/859f16541f5feabbe4c794a029ddf89f17199784/packages/review-core/src/kernel.ts#L395)的请求与返回值均包含正文。[IndexedDB](https://github.com/hanfang5057-byte/co-space/blob/859f16541f5feabbe4c794a029ddf89f17199784/packages/storage-indexeddb/index.ts#L561)以完整请求 JSON 作为 fingerprint，并保存结果。[SQLite](https://github.com/hanfang5057-byte/co-space/blob/859f16541f5feabbe4c794a029ddf89f17199784/packages/storage-sqlite/src/review-storage.ts#L32)对请求取摘要，但[结果仍完整保存](https://github.com/hanfang5057-byte/co-space/blob/859f16541f5feabbe4c794a029ddf89f17199784/packages/storage-sqlite/src/review-storage.ts#L344)。删除活动文档不会同步清除历史创建结果。浏览器[导出](https://github.com/hanfang5057-byte/co-space/blob/859f16541f5feabbe4c794a029ddf89f17199784/packages/storage-indexeddb/index.ts#L339)一次读出四个仓库、序列化并编码后才检查 32 MiB 上限。

**实测**　在全新模拟库执行 90 次创建后立即删除，每篇为标题加 200,000 个 ASCII 字符，每次使用独立操作 ID。最终活动文档为 0，导出仍报 `RESULT_TOO_LARGE`。另一次单文档实验确认删除后导出的 JSON 仍含旧正文。实验走内核接口，未测不同 Agent 的单次输入限制。[扩展说明](https://github.com/hanfang5057-byte/co-space/blob/859f16541f5feabbe4c794a029ddf89f17199784/apps/browser-extension/README.md#L219)已告知容量和未加密属性，尚需明确历史内容的保留范围。用户迁移前仅清理文档可能无效。

**修复顺序**

1. 先给现存大库提供分块导出、完整性校验和空库恢复，提供导出前容量估计。分块期间固定快照或校验修订，任何分块缺失都不得部分导入。
2. 定义删除、历史留存与重放承诺。请求摘要只能消除请求副本，结果仍需按操作设计最小可重放记录。若改为有限重放期，旧 ID 应返回明确过期状态，避免被当成新写入。未经兼容性决策不得清空操作表。
3. 新旧格式用可重试迁移衔接，先验证备份。验收包含上述空库、超过 32 MiB 的活动库、旧版备份、恢复后同 ID 重试与不同输入冲突。

### A3 · 写入去重没有覆盖宿主发送

[Host API](https://github.com/hanfang5057-byte/co-space/blob/859f16541f5feabbe4c794a029ddf89f17199784/packages/host-api/src/index.ts#L91)和[内核 prepareSend](https://github.com/hanfang5057-byte/co-space/blob/859f16541f5feabbe4c794a029ddf89f17199784/packages/review-core/src/kernel.ts#L339)在事务前查找既有发送。[首次准备结果](https://github.com/hanfang5057-byte/co-space/blob/859f16541f5feabbe4c794a029ddf89f17199784/packages/review-core/src/comments.ts#L376)包含 replay=false。两个请求都可能先读到“无记录”，第二个事务随后直接重放第一次保存的结果。两个调用方都会进入 prompt。

用内存 SQLite、新建文档和一条待处理评论，固定会话及 operationId，使用 Promise.all 同时调用两次 sendComments。模拟 prompt 返回 accepted=true，计数为 **2**，两个响应均为 sent，修订号分别为 3 和 4。模拟 IndexedDB 配合同一 Host API 也有相同结果。产品影响主要在 DSH，未连接真实会话，宿主是否另行去重未知。

**修复建议**　让事务返回“本次新建或重放”的元信息，元信息由当次事务产生，不存入可重放的业务结果。只有首次取得资格的调用可以发起 prompt。重复请求读取持久状态。自动新建会话同样需按操作合并。跨进程崩溃仍保留 unknown 和人工核对路径。验收覆盖同时请求、顺序重试、会话创建竞争、宿主已接收但本地落盘失败及重启，断言 prompt 次数和最终状态。

### A4 · Rust 消息上限和超时未覆盖整个读取过程

[stdio 入口](https://github.com/hanfang5057-byte/co-space/blob/859f16541f5feabbe4c794a029ddf89f17199784/apps/cospace-companion/src/mcp/mod.rs#L100)使用 lines，[Host](https://github.com/hanfang5057-byte/co-space/blob/859f16541f5feabbe4c794a029ddf89f17199784/apps/cospace-companion/src/host.rs#L654)和[桥接客户端](https://github.com/hanfang5057-byte/co-space/blob/859f16541f5feabbe4c794a029ddf89f17199784/apps/cospace-companion/src/bridge.rs#L117)先读完整行，后续才解析或检查大小。[连接分派](https://github.com/hanfang5057-byte/co-space/blob/859f16541f5feabbe4c794a029ddf89f17199784/apps/cospace-companion/src/host.rs#L309)逐连接创建线程，等待浏览器响应有 60 秒期限，但不覆盖前面的读行等待。待回复表的重复 ID 检查与插入分两次加锁，未见总量控制。

**修复建议**　复用按字节限长的读帧函数，在分配大缓冲区和解析之前拒绝超限输入。设置连接预算、在途预算及读写期限，将 ID 占用与容量检查合为一次加锁操作。用本地模拟传输验证边界长度、取消、超时、重复 ID 和断连后的资源回收。此项为工程可靠性评估，未进行资源耗尽测试。

### A5 · 文档级协作说明的生命周期不一致

[内核删除](https://github.com/hanfang5057-byte/co-space/blob/859f16541f5feabbe4c794a029ddf89f17199784/packages/review-core/src/kernel.ts#L486)仅在 tree.instructions 存在时移除对应项。SQLite 将整个状态交给回调。[IndexedDB 树对象](https://github.com/hanfang5057-byte/co-space/blob/859f16541f5feabbe4c794a029ddf89f17199784/packages/storage-indexeddb/index.ts#L538)没有该字段，协作说明单独存放在 meta，删除时没有清理。

实测创建文档、保存版本 1 的文档说明、删除文档后按原 ID 查询，SQLite 返回 null，IndexedDB 仍返回版本 1 和内容。这里指活动说明查询，区别于 A2 的历史留存。建议将文档删除所需的关联清理声明为存储契约的必选行为，IndexedDB 在同一事务内删除对应 meta 键。加入[双后端契约测试](https://github.com/hanfang5057-byte/co-space/blob/859f16541f5feabbe4c794a029ddf89f17199784/test/review-storage-contract.test.ts)，验证全局说明、其他文档及回滚不受影响，并定义对不存在文档保存说明的行为。

### A6 · 全量快照使单篇编辑成本随整个空间增长

[SQLite 存储](https://github.com/hanfang5057-byte/co-space/blob/859f16541f5feabbe4c794a029ddf89f17199784/packages/storage-sqlite/src/review-storage.ts#L288)把完整状态保存在一行 JSON 中。单篇读取也要解析并验证整个空间，单篇写入另有事务前后读取及整行序列化。树写入还会为每篇文档查找对应节点。[发送查询](https://github.com/hanfang5057-byte/co-space/blob/859f16541f5feabbe4c794a029ddf89f17199784/packages/review-core/src/kernel.ts#L324)扫描全部文档和评论。浏览器单篇事务能按键访问，但目录操作存在 A1 所述的全量重写。小空间下快照实现简单，规模增长后同步 SQLite 工作会占用 DSH 插件进程的执行时间。

**本机微基准**　macOS arm64，Node 26.15.0，SQLite 内存库。每篇正文 16 KiB ASCII，无评论和建议，每档预置等量文档和树节点。对首篇分别执行 readDocument、使用不同操作 ID 的 transactDocument 改标题，每项预热 2 次，取随后 21 次中位数。

| 文档数 | 正文总量 | 单篇读 | 单篇写 |
|---:|---:|---:|---:|
| 10 | 160 KiB | 0.07 ms | 0.22 ms |
| 100 | 1.56 MiB | 0.65 ms | 1.97 ms |
| 500 | 7.81 MiB | 3.05 ms | 11.71 ms |

从 10 到 500 篇，单篇写耗时约增至 53 倍。该结果用于说明增长趋势，不包含磁盘同步、界面渲染和网络，也不能用作产品容量承诺。

**建议**　先记录分档的读写 P95、事件循环延迟和峰值内存，加入真实文件、长正文、多评论样本。近期消除重复状态读取，以 Map 索引节点，按操作定位发送记录。若实盘数据超过交互预算，再把文档、目录元数据和操作结果分开存储，保持同一事务及单写者。迁移按[升级规范](../data-upgrades.md)验证旧库、备份和重放一致性。验收时固定目标文档大小，放大其他文档，比较读写开销与实际读写字节数。

### A7 · 契约测试覆盖良好，发布组合仍有验证缺口

[CI](https://github.com/hanfang5057-byte/co-space/blob/859f16541f5feabbe4c794a029ddf89f17199784/.github/workflows/ci.yml#L72)同时运行扩展构建、旧 Node 包检查、契约生成校验和 Rust 测试。[smoke-mcp.mts](https://github.com/hanfang5057-byte/co-space/blob/859f16541f5feabbe4c794a029ddf89f17199784/apps/browser-extension/scripts/smoke-mcp.mts#L20)启动旧 Node Host 并模拟扩展。[Rust 测试](https://github.com/hanfang5057-byte/co-space/tree/859f16541f5feabbe4c794a029ddf89f17199784/apps/cospace-companion/tests/)另有真实进程及桥接、契约回放、更新阶段测试。以上组合有助于协议迁移，但无法直接证明商店扩展、系统注册、实际 Rust 安装包、浏览器重启和版本切换能够一起工作。

本次 check:copy 提示本地站点 latest.txt 为 0.3.5，发布标记为 0.3.6。该提示只说明本地下载资源和发布意图有差异，可能处于正常发布准备阶段。没有核对线上资源或签名密钥配置。

**建议**　将旧冒烟测试明确命名为参考实现检查。发布候选使用临时浏览器配置文件跑“安装 → 协议协商 → 创建 → UI 接受建议 → 回读 → 离线编辑 → 重连”，再覆盖双浏览器争用、更新中断与恢复。按平台区分编译、进程测试和真实宿主验收。站点部署核对目标已发布版本、签名及下载包摘要，保留 dev 到 main 的快照推广流程。旧参考实现只有在契约样本有独立来源后才适合移除。

### A8 · 共享 UI 与兼容代码的维护边界

[SpaceApp.tsx](https://github.com/hanfang5057-byte/co-space/blob/859f16541f5feabbe4c794a029ddf89f17199784/packages/review-ui/src/SpaceApp.tsx)有 4,676 行，其中 useSpaceReview 同时组织编辑保存、建议决策、评论发送和宿主能力，文件还包含备份菜单、偏好、评审表面和文档视图。双端共享降低了重复开发成本，也使单个状态变动影响两个宿主。SQLite 目录仍包含旧服务与仓储，边界脚本已限制产品直接引用。不能根据文件存在推断线上有两套运行内核。

**建议**　优先按编辑保存与冲突恢复、显式发送、文档导航三个独立生命周期拆出逻辑，保留 Review API 入口和共享视图。先补切换文档时保存返回、外部变更与草稿并存、重复点击发送的行为测试。盘点旧 SQLite 模块的迁移、脚本及测试调用后再决定保留范围。避免同时改造存储格式和 UI 状态。

## 四、实施顺序与验证责任

| 顺序 | 涉及模块 | 可独立交付的结果 |
|---|---|---|
| 1 | storage-indexeddb、review-core | 先将 A1、A5 变成失败测试，再实现事务中止和关联清理。此阶段不删除已有异常数据。 |
| 2 | host-api、两套存储、Companion | A3 增加事务结果来源，A4 单独修改 Rust 资源控制。两项互不依赖，分别验收。 |
| 3 | 存储、扩展备份 UI、产品文档 | A2 先解决现存大库可导出与可恢复，再确定删除、保留期限和协议兼容规则。 |
| 4 | CI、安装与分发 | A7 将真实宿主验证纳入相关产品发布候选，并标明哪些平台只做编译检查。 |
| 5 | 存储、共享 UI | 依据 A6 实盘数据决定是否升级结构，A8 随功能改动小步拆分。 |

若未来要支持多人或跨设备协作，应单独定义身份、授权、冲突合并、删除传播与离线重放。当前 operationId、修订号和本机互斥解决的是单配置文件内的重试及并发问题，直接跨端复制数据库无法提供这些语义。

## 五、审计方法、复现和限制

审阅了工作区清单、架构约束、两条运行链路、数据迁移、备份恢复、共享 UI、诊断、Companion 桥接与更新、契约和发布工作流。站点和旧 Node 实现仅检查与分发、兼容有关的部分。历史设计文档中的候选服务未计入运行架构。

| 本地验证 | 结果 |
|---|---|
| `npm run check` | 通过。含架构边界、类型、lint、格式等。内核 16/16，根测试 338 通过、6 跳过、0 失败。站点版本提示见 A7。 |
| `COSPACE_DSH_INSTALL="$PWD/../deepseek-harness/apps/cli" node --test test/dsh-seams.test.ts` | 指定相邻 DSH 0.3.0-alpha.1 源码后补测 6/6 通过。验证依赖和接口，未启动 DSH。 |
| `npm run test:companion` | 本机 Cargo 1.100.1，各组共 65 项通过，0 失败。 |
| `npm run check:companion-contract`、`npm run check:companion-skill` | 均通过。 |
| 额外实验 | 仅使用内存 SQLite、fake-indexeddb 和模拟宿主回调。未读取或修改用户文档，未向真实会话发送消息。 |

### 复现关键行为

在本提交的仓库根目录、依赖已安装的环境执行下列命令。仅访问隔离的内存库。输出依次展示异常记录是否仍在、两端删除后的说明及宿主回调次数、空库备份结果。此脚本用于复核审计观察，修复后应将预期行为固化到正式测试。

```sh
node --input-type=module <<'JS'
import { ReviewKernel } from '@cospace/review-core'
import { createHostApi } from './packages/host-api/src/index.ts'
import { SqliteReviewStorage } from './packages/storage-sqlite/src/review-storage.ts'
import { IndexedDbReviewStorage } from './packages/storage-indexeddb/index.ts'
import { IDBFactory } from 'fake-indexeddb'

const browser = (indexedDB = new IDBFactory()) => new IndexedDbReviewStorage({ indexedDB })
const create = (kernel, baseTreeRevision, content = 'hello world') =>
  kernel.createDocument({ content, baseTreeRevision, operationId: 'new' + baseTreeRevision })
const remove = (kernel, docId, baseTreeRevision) =>
  kernel.deleteDocument({ docId, baseTreeRevision, operationId: 'del' + baseTreeRevision })

const factory = new IDBFactory()
const storage = browser(factory)
const kernel = new ReviewKernel(storage)
await create(kernel, 0)
const open = factory.open('cospace-review-prototype')
await new Promise((resolve, reject) => {
  open.onsuccess = resolve
  open.onerror = reject
})
const tx = open.result.transaction('documents', 'readwrite')
tx.objectStore('documents').add({ id: 'old', body: 'recoverable' })
await new Promise((resolve, reject) => {
  tx.oncomplete = resolve
  tx.onabort = reject
})
open.result.close()
const hasOld = async () => JSON.parse(await storage.exportBackupText())
  .stores.documents.some(row => row.id === 'old')
console.log(await hasOld())
await create(kernel, 1)
console.log(await hasOld())

for (const db of [new SqliteReviewStorage(':memory:'), browser()]) {
  const k = new ReviewKernel(db)
  const { id: docId } = await create(k, 0)
  await k.saveInstructions({ docId, scope: 'document', baseVersion: 0,
    content: 'marker', operationId: 'save' })
  await remove(k, docId, 1)
  console.log(db.constructor.name, await k.readInstructions('document', docId),
    (await db.exportBackupText?.())?.includes('hello world'))
  const { id } = await create(k, 2)
  const c = await k.createComment({ docId: id, quote: 'world', body: 'revise',
    anchor: { from: 6, to: 11, version: 0 }, operationId: 'comment' })
  let calls = 0
  const api = createHostApi({ kernel: k, prompt: async () => {
    calls++
    return { accepted: true }
  } })
  const send = () => api.dispatch('sendComments', { docId: id, commentIds: [c.id],
    sessionId: 'session', operationId: 'send' })
  console.log(await Promise.all([send(), send()]), calls)
  db.close?.()
}

const large = browser()
const k = new ReviewKernel(large)
for (let i = 0; i < 90; i++) {
  const { id } = await create(k, 2 * i, '# t\n' + 'a'.repeat(200000))
  await remove(k, id, 2 * i + 1)
}
console.log((await large.listDocuments()).length)
try { console.log((await large.exportBackupText()).length) }
catch (error) { console.log(error.code) }
JS
```

**限制**　本次未运行真实 Chrome、Edge 或 DSH 交互，未验证 Windows、Linux、签名发布、在线更新和生产数据规模。模拟 IndexedDB 无法反映浏览器配额、调度和工作线程回收。未进行第三方依赖逐项安全评估或外部服务审计。本报告只记录发现与建议，未修改产品逻辑。

## 六、技术路线复核

判断依据为本地优先、双宿主共享评审行为、宿主身份和配置文件隔离、浏览器离线可用、终端用户无需安装 Node，以及现有构建与迁移成本。若产品目标发生变化，应重新评估以下结论。

| 路线 | 结论 | 主要代价及重新选型的条件 |
|---|---|---|
| TypeScript 领域内核 + 端口适配器 | **保留**。两端直接使用同一代码，文档偏移与浏览器 UTF-16 语义一致。 | 同步 SQLite 与异步 IndexedDB 共用泛型端口，类型推断及回放语义复杂。先统一事务结果和契约。仅在多个非 JS 宿主需要独立执行规则且实测核心计算构成瓶颈时，再评估 Rust/WASM 内核。当前 A6 的成本主要在存储。 |
| DSH 进程内运行 + 同步 SQLite | **保留进程边界，逐步调整持久化粒度**。适合单写者和原子重放。 | 评估分表后再决定是否需要专用工作线程。若采用线程，应由同一写者持有数据库，处理队列上限、关闭和异常恢复。另起服务会增加身份、端口和进程管理成本。 |
| MV3 工作线程 + IndexedDB | **保留**。已能在无连接器时进行本地操作。 | 先解决树事务与恢复。只有出现持续的大文件随机读写需求，且原型证明收益能覆盖多文件原子性、迁移及备份成本时，才试验 OPFS 或 SQLite WASM。 |
| Rust 双角色二进制 + 本地 IPC | **保留**。符合终端免 Node 和浏览器接入需求。 | 成本在跨平台安装、更新与两种语言的协议一致性。优先完善 A4、A7。把公共方法、字段和错误码逐步收敛到可生成的契约，保留独立的业务样例，避免生成器和测试共享同一个错误。暂不增加异步运行时。 |
| React + Milkdown/ProseMirror + markdown-it | **保留，重点管理两个解析路径**。[编辑器](https://github.com/hanfang5057-byte/co-space/blob/859f16541f5feabbe4c794a029ddf89f17199784/packages/review-ui/src/markdown-editor.tsx)和[Markdown 处理](https://github.com/hanfang5057-byte/co-space/blob/859f16541f5feabbe4c794a029ddf89f17199784/packages/review-ui/src/markdown.ts)分别负责结构化编辑、渲染与定位。 | 最大成本是同一段源码经两条路径后，选区、建议和评论锚点仍需对应。建立共享样本覆盖表格、嵌套列表、代码块、换行、组合字符与 emoji，比较编辑前后源码区间和接受建议的结果。只有持续出现无法修正的解析差异才考虑统一语法树。 |
| HTTP/SSE + 扩展消息 + stdio | **按宿主分别保留**。单向变更提醒与命令请求分开，已有断线重读能力。 | 统一事件顺序、重放和丢失后的刷新测试。当前需求不需要为统一传输引入 WebSocket 或中转服务。若引入跨设备协作，先建立独立同步协议。 |
| npm workspaces + esbuild + 原生测试工具 | **保留基础工具，补齐隔离和验证**。干净安装及两种产品构建均成功。DSH 复用宿主 React，扩展自行打包，产物需求有实际差异。 | 暂无证据需要更换包管理器、引入大型构建编排工具或重写前端。先治理依赖归属、共享输出和制品校验。以干净构建用时、重复步骤占比及缓存命中率决定是否引入任务缓存。 |

## 七、工程配置审计

| 编号 | 优先级 | 发现 | 证据 |
|---|---|---|---|
| E1 | P1 | 商店 ZIP 遗漏弹窗主题依赖 | 干净构建并解压核对 |
| E2 | P2 | 生成后再校验会掩盖提交中的过期文件 | 人工漂移对照实验 |
| E3 | P2 | 内核纯度和跨包类型边界检查不完整 | 隔离样例和现有导入 |
| E4 | P2 | 工作区依赖声明与实际解析来源不完全匹配 | 清单和导入对照 |
| E5 | P2 | 多个构建命令共享可覆盖的中间路径 | 源码检查 |
| E6 | P2 | 配置变更触发、运行时和最低版本验证存在空白 | 工作流检查、本机编译 |
| E7 | P3 | 扩展两个入口重复内联头像 | 等参数对照构建 |

### E1 · 开发目录和发布 ZIP 的文件集合不同

[构建脚本](https://github.com/hanfang5057-byte/co-space/blob/859f16541f5feabbe4c794a029ddf89f17199784/apps/browser-extension/scripts/build.mts#L15)复制 popup-tokens.css 到 unpacked，[弹窗 HTML](https://github.com/hanfang5057-byte/co-space/blob/859f16541f5feabbe4c794a029ddf89f17199784/apps/browser-extension/popup.html#L7)明确引用该文件，[ui.css](https://github.com/hanfang5057-byte/co-space/blob/859f16541f5feabbe4c794a029ddf89f17199784/apps/browser-extension/ui.css#L1)依靠其中定义的主题变量。但[压缩白名单](https://github.com/hanfang5057-byte/co-space/blob/859f16541f5feabbe4c794a029ddf89f17199784/apps/browser-extension/scripts/package.mts#L16)漏掉了它。[发布工作流](https://github.com/hanfang5057-byte/co-space/blob/859f16541f5feabbe4c794a029ddf89f17199784/.github/workflows/publish-browser-extension.yml#L75)检查 ZIP 完整性及版本号，未核对页面引用。

本次干净构建生成的 unpacked 中有 1,086 字节的主题文件，ZIP 共 15 个文件，包含 popup.html 和 ui.css，缺少 popup-tokens.css。由此可确认发布包存在失效引用，依赖这些变量的颜色等声明可能失效。未核对商店线上包或实机渲染。

**整改与验收**　先补齐白名单。发布前在临时目录解压最终 ZIP，检查两个 HTML 的本地脚本、样式、图标、CSS 资源及清单入口均可解析，同时检查开发 key 已移除。保留显式允许的文件集合，避免整个开发目录被直接上传。用解压目录加载浏览器，验证默认主题变量非空，分别检查浅色、深色及连接异常页面。

### E2 · 生成与验证需要分开

[根脚本](https://github.com/hanfang5057-byte/co-space/blob/859f16541f5feabbe4c794a029ddf89f17199784/package.json)的 precheck 对 Agent 清单和弹窗令牌先生成再检查，语言生成器也会重写受 Git 管理的映射。[CI](https://github.com/hanfang5057-byte/co-space/blob/859f16541f5feabbe4c794a029ddf89f17199784/.github/workflows/ci.yml#L53)执行这些步骤后未检查受跟踪文件差异。在隔离副本向 popup-tokens.css 末尾添加一行测试注释，直接运行 check:popup-tokens 返回 1，按 precheck 顺序生成再检查返回 0。该实验表明过期提交可以在检查过程中被修正，无法证明提交本身一致。

**整改与验收**　开发者生成命令保留写入能力。CI 先执行只读检查，语言映射可生成到临时目录比对，或在生成后对指定受控文件执行 git diff --exit-code。分别修改 Agent、主题和语言源但不更新派生文件时，CI 均应失败。仅构建目录中的未跟踪输出不应影响结果。

### E3 · 严格类型配置仍允许混用宿主环境

[tsconfig.json](https://github.com/hanfang5057-byte/co-space/blob/859f16541f5feabbe4c794a029ddf89f17199784/tsconfig.json)已启用 strict、noUncheckedIndexedAccess、NodeNext、erasableSyntaxOnly 等，有利于 Node 直接运行 TS。全仓同时引入 DOM、Node、Chrome 类型，内核因此也能看到宿主全局对象。[边界检查](https://github.com/hanfang5057-byte/co-space/blob/859f16541f5feabbe4c794a029ddf89f17199784/scripts/verify-adapter-boundaries.mts#L211)主要判定工作区包和产品路径，esbuild 还会擦除纯类型导入。

在隔离副本的 review-core/src 增加仅引用 node:fs 的测试模块，不执行文件读写，verify:architecture 仍通过。现有 [markdown-editor.tsx](https://github.com/hanfang5057-byte/co-space/blob/859f16541f5feabbe4c794a029ddf89f17199784/packages/review-ui/src/markdown-editor.tsx#L28)、[MarkdownReview.tsx](https://github.com/hanfang5057-byte/co-space/blob/859f16541f5feabbe4c794a029ddf89f17199784/packages/review-ui/src/MarkdownReview.tsx#L2)等直接引用 review-core/src/model.ts 的类型。它们没有把内核运行时代码打进 UI，但形成了对私有源码布局的依赖。

**整改与验收**　保留根配置作为严格基线，为内核、Node 工具、浏览器页面与工作线程分别设置 lib 和 types，明确共享平台原语的来源。用 TypeScript AST 或 ESLint 对内核限制 Node 内建模块、宿主全局和未授权第三方依赖，单独约定类型依赖。由公开入口导出稳定类型。用正反样例覆盖类型导入、动态导入和全局访问，不能以降低 strict 或扩大 any 解决问题。

### E4 · 部分包依赖根目录或传递依赖提供模块

[review-ui 清单](https://github.com/hanfang5057-byte/co-space/blob/859f16541f5feabbe4c794a029ddf89f17199784/packages/review-ui/package.json)声明了 Crepe，但编辑器直接导入 @milkdown/core、@milkdown/kit、@milkdown/utils。markdown-it 和 react 由根开发依赖提供。[review-core 清单](https://github.com/hanfang5057-byte/co-space/blob/859f16541f5feabbe4c794a029ddf89f17199784/packages/review-core/package.json)将 @cospace/id 列为开发依赖，[tree.ts](https://github.com/hanfang5057-byte/co-space/blob/859f16541f5feabbe4c794a029ddf89f17199784/packages/review-core/src/tree.ts#L2)在运行时代码中导入它。当前私有工作区用锁文件安装并整体打包可以成功，但依赖提升布局变化、升级或隔离构建时可能暴露缺失声明。

**整改与验收**　对直接使用的运行时模块明确归属，宿主提供的 React 通过 peer 约定及本地开发依赖表达，继续保留[禁止重复打包 React 的构建断言](https://github.com/hanfang5057-byte/co-space/blob/859f16541f5feabbe4c794a029ddf89f17199784/scripts/build-client.mts#L26)。对非 workspace 的扩展、站点与旧参考包明确根构建工具的所有权。引入只读的导入与清单比对，区分类型、运行时、宿主提供及构建期依赖。调整清单后验证干净安装、两端打包及 React 单实例。

### E5 · 中间文件和产品目录存在并行写入冲突

[DSH 客户端构建](https://github.com/hanfang5057-byte/co-space/blob/859f16541f5feabbe4c794a029ddf89f17199784/scripts/build-client.mts#L7)在根目录用固定的 .space-client-build.cjs 和 .css，读取后删除，再由产品脚本消费 client.js。根 check 与 verify:dsh-package 都会启动客户端构建。[扩展构建](https://github.com/hanfang5057-byte/co-space/blob/859f16541f5feabbe4c794a029ddf89f17199784/apps/browser-extension/scripts/build.mts#L8)清空 unpacked，[语言生成](https://github.com/hanfang5057-byte/co-space/blob/859f16541f5feabbe4c794a029ddf89f17199784/scripts/generate-locales.mjs#L14)默认写到同一目录。并发执行可能互删文件或产生不一致快照。此次验证按产品串行进行，未在用户工作区制造冲突。

**整改与验收**　DSH 优先采用 esbuild 的内存输出，按构建实例生成临时目录，全部成功后再替换最终文件。同一产品输出串行化，语言生成将目录显式传入。检查模式尽量只读。用隔离目录同时执行检查与打包，重复比较产物清单和内容摘要，确保失败不损坏上一份可用产物。

### E6 · 补齐工具链和 CI 的验证范围

- **Node**　[根清单](https://github.com/hanfang5057-byte/co-space/blob/859f16541f5feabbe4c794a029ddf89f17199784/package.json)允许 22.22.2 及以上，.nvmrc 和常规 CI 使用 24。[DSH 清单](https://github.com/hanfang5057-byte/co-space/blob/859f16541f5feabbe4c794a029ddf89f17199784/adapters/dsh/package.json)要求 ^24.22.3 或 >=26.13.1，[服务端构建](https://github.com/hanfang5057-byte/co-space/blob/859f16541f5feabbe4c794a029ddf89f17199784/scripts/build-dsh.mts#L23)面向 Node 24。工作区工具与 DSH 运行时可以有不同下限。应在开发说明中分别列出，给 DSH 路径增加满足宿主下限的检查，保留 Node 22 的工具兼容任务。当前本机只验证了 Node 26.15.0。
- **Rust**　[Cargo.toml](https://github.com/hanfang5057-byte/co-space/blob/859f16541f5feabbe4c794a029ddf89f17199784/apps/cospace-companion/Cargo.toml)声明 1.85，仓库跟踪 Cargo.lock。本机 1.85.0 携带 --locked 的全目标类型检查通过。[常规 CI](https://github.com/hanfang5057-byte/co-space/blob/859f16541f5feabbe4c794a029ddf89f17199784/.github/workflows/ci.yml#L86)使用 stable，[发布编译](https://github.com/hanfang5057-byte/co-space/blob/859f16541f5feabbe4c794a029ddf89f17199784/.github/workflows/build-companion.yml#L79)未显式使用 --locked。建议保留 stable 测试，另设最低版本检查，发布使用锁定依赖并记录 rustc、Cargo 和目标三元组。--all-targets 覆盖当前平台的 crate 目标，不能代表跨操作系统测试。
- **触发条件**　[push 路径过滤](https://github.com/hanfang5057-byte/co-space/blob/859f16541f5feabbe4c794a029ddf89f17199784/.github/workflows/ci.yml#L9)没有覆盖 tsconfig.json、eslint.config.mjs、.prettierrc.json、types/** 等。仅改这些文件并直接推送 dev 时可能没有常规 CI，PR 触发不受同一过滤限制。建议补齐或改为仅忽略纯文档路径，测试配置独立提交的触发结果。
- **静态检查范围**　[ESLint](https://github.com/hanfang5057-byte/co-space/blob/859f16541f5feabbe4c794a029ddf89f17199784/eslint.config.mjs)及根格式命令聚焦 TS 系列，checkJs 关闭，部分 .mjs 发布和生成脚本没有同等检查。测试文件整体豁免 no-floating-promises 也会覆盖普通异步调用。建议先覆盖发布与生成脚本，逐步把例外收窄到测试注册，保留现有严格性。
- **平台验收**　[周度兼容任务](https://github.com/hanfang5057-byte/co-space/blob/859f16541f5feabbe4c794a029ddf89f17199784/.github/workflows/ci-platforms.yml)的 Windows Native Host 验证仍指向旧 Node 实现。应补充 Rust 二进制在 Windows、macOS 的进程、注册和升级恢复测试。Linux 上交叉编译可作为快速反馈，平台运行情况应分开报告。

### E7 · 先优化重复资源，再评估编辑器拆包

在同一干净副本，按扩展构建参数执行两次 esbuild 内存构建，仅将 PNG loader 从 dataurl 改为 file，两个入口共用同一输出目录及资源名，使用 fflate 级别 9 压缩并按文件名去重。ESM 弹窗与 IIFE 工作台的格式保持不变。

| 指标 | 当前内联 | 独立 PNG 实验 | 降幅 |
|---|---:|---:|---:|
| popup.js | 741,851 B | 296,397 B | 60.0% |
| review.bundle.js | 1,821,713 B | 1,300,352 B | 28.6% |
| 两个入口的 JS、CSS 和 PNG 合并压缩 | 1,297,463 B | 936,518 B | 27.8% |

该实验包含两个入口的 esbuild 输出，未包含后台、语言包、清单等完整发布文件。结果反映字节数，未实测启动时间。建议扩展优先共享带摘要的本地图片，构建清单同步纳入发布 ZIP，验证离线加载及头像路径。DSH 有单文件宿主加载约束，保持独立策略。后续采集弹窗冷启动、首次可编辑耗时及内存，再决定是否延迟加载编辑器。

## 八、补充验证与行动次序

本次从同一提交通过 git archive 导出临时副本，使用 npm 11.21.3 执行干净安装。未复用工作区 node_modules，未修改项目清单或上传制品。以下命令均成功，ZIP 对照检查另行发现 E1。

```sh
npm ci --no-audit --no-fund --prefer-offline
npm run build:browser-extension
npm run verify:dsh-package
cargo +1.85.0 check --locked --all-targets --manifest-path apps/cospace-companion/Cargo.toml
unzip -l apps/browser-extension/dist/cospace-browser-extension.zip
unzip -p apps/browser-extension/dist/cospace-browser-extension.zip popup.html
```

建议将 E1 和 A1 一起列入浏览器发布前检查。E2、E3、E6 可先改验证流程，再处理 E4、E5 的依赖和构建调整。E7 应在最终制品引用检查就绪后实施，避免引入另一处遗漏。以上为建议顺序，本次没有实施产品和流水线改动。
