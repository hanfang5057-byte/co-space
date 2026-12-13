# 项目审计事项与验收

本清单跟踪[最初审计](archive/architecture-audit-2026-12-12.md)中的事项。2026 年 12 月 13 日的复核项已全部处理，下面记录实现位置、验证入口和仍需外部环境确认的边界。

## 已处理事项

1. **浏览器分块备份恢复校验。** 导出清单记录每个分片的字节数和 SHA-256、整份备份摘要。恢复时若选择清单，会在打开目标库前校验分片数量、大小、逐片摘要和整份摘要；内容被改成合法 JSON、缺片、多片、乱序或摘要不符都会返回 `BACKUP_INTEGRITY`，目标库不发生写入。不选清单的旧备份仍按拼接连结合并并做结构校验。[清单解析与摘要](../packages/storage-indexeddb/backup.ts) · [恢复校验](../packages/storage-indexeddb/backup-restore.ts) · [文件选择](../packages/review-ui/src/profile-backup.ts) · [回归测试](../test/profile-backup.test.ts) · [文件入口测试](../test/profile-backup-files.test.ts)
2. **SQLite 旧服务调用方。** 离线迁移脚本改用当前 `migrateDatabase` 初始化源/目标，不再实例化 `SpaceService`；MCP 能力与宿主一致性测试改用当前 `ReviewKernel` 和工具入口，stdio fixture 改用 DSH 的 local-space 适配器。`SpaceService` 只保留在历史数据库格式和错误路径的兼容测试中。[迁移脚本](../scripts/migrate-data.mts) · [MCP 能力测试](../test/mcp-capabilities.test.ts) · [宿主一致性测试](../test/mcp-host-parity.test.ts)
3. **旧 Node Companion 残留。** 技能发现与安装生命周期移入共享包，开发技能脚本和浏览器 MCP 入口不再引用旧应用目录；旧扩展 MCP 冒烟脚本已删除，扩展发布由 Rust Companion 端到端验收覆盖。`scripts/companion-contract.mts` 的历史契约捕获和 Rust 回放保持不变。[共享技能包](../packages/skill-install/src/index.ts) · [开发技能脚本](../scripts/dev-skill.mts) · [Rust 端到端验收](../scripts/e2e-companion.mts)
4. **大模块拆分。** Rust Companion 的宿主和工具模块已低于约 800 行指引；浏览器后台、IndexedDB 存储和 SQLite 迁移按职责拆出独立模块，见下节。
5. **目录变更与回放清理的读取范围。** 目录事务不再读取全部文档正文，删除和修复只定位受影响回放记录。固定数据集下的读量见下节。[IndexedDB 读范围测试](../test/indexeddb-directory-reads.test.ts) · [SQLite 读范围测试](../test/sqlite-directory-reads.test.ts)
6. **丢弃不可读文档时同步清理回放。** IndexedDB 修复入口与常规删除使用同一关联判定和过期语义：文档、目录位置和关联操作在同一事务内提交，无法归属的旧记录保留。注入清理失败时整体回滚，重试后一起完成。[实现](../packages/storage-indexeddb/index.ts) · [回滚与重试测试](../test/profile-backup.test.ts)
7. **侧边栏设计稿。** 现行行为和宿主限制归入 Companion 说明，历史验收计划归档并保留自动测试覆盖索引。[验收记录](archive/agent-sidebar-acceptance.md) · [Review links](../apps/cospace-companion/README.md#review-links)

## 大模块职责与拆分

| 模块 | 独立职责 | 本次处置 | 结果 |
| --- | --- | --- | --- |
| `apps/cospace-companion/src/host.rs` | 宿主连接、帧读取与转发 | 提取 `host/protocol.rs`（消息校验与响应）和 `host/socket.rs`（平台监听、清理、来源校验） | 721 行 |
| `apps/cospace-companion/src/mcp/tools.rs` | 八个 MCP 工具的参数校验与执行 | 提取 `mcp/tools/validate.rs` | 705 行 |
| `apps/browser-extension/background.ts` | 扩展 service worker、桥接与备份会话 | 提取 `messages.ts`（运行时消息类型与解析） | 722 行 |
| `packages/storage-indexeddb/index.ts` | 文档、目录、指令事务 | 提取 placements、回放过期、备份导出与恢复四个模块 | 743 行 |
| `packages/storage-sqlite/src/migrations/index.ts` | 旧格式迁移与事务顺序 | 提取 `schema.ts`、`backup.ts`、`collaboration.ts` | 758 行 |
| `packages/review-ui/src/SpaceReviewSurface.tsx` | 正文、选择测量、批注栏和编辑/审阅模式 | 保留 | 933 行：布局引用、滚动恢复和批注定位共享同一组测量状态；拆出子组件会先复制这些不变式，计划在补充滚动恢复与批注定位测试后按模式拆分。 |
| `packages/review-ui/src/SpaceApp.tsx` | 工作台状态、目录操作和对话入口 | 保留 | 1049 行：已把首页、侧栏、审阅面、导出、诊断和备份对话框拆成独立组件；剩余部分是跨组件的会话状态机。 |
| `packages/review-ui/src/markdown.ts` | Markdown token 投影、批注定位和源偏移 | 保留 | 1071 行：投影、源码范围和回退标记互相依赖；下一次拆分需要先把投影规则与 DOM 定位测试分离。 |

## 目录与回放读取范围

固定数据集：2 个目录、5 篇文档（其中 2 篇在目标目录），一次目录操作。

| 操作 | 拆分前读取 | 当前读取 |
| --- | --- | --- |
| 目录改名 | 全部文档正文 | 0 篇正文 |
| 目录移动 | 全部文档正文 | 0 篇正文 |
| 文档移动 | 全部文档正文 | 被移动文档 + 目标目录兄弟文档（示例为 3 篇） |
| 删除文档 | 全部文档正文 | 1 篇 |
| 同 ID 重放 | IndexedDB 读取全部文档和目录后才判定重放；SQLite 已在事务入口检查 | 只读操作记录，0 篇正文 |

目录事务只在目录位置计数与文档数一致时按范围读取；不一致（存在外部新增或缺失）时整库校验一次以保持 fail-closed。

回放清理：IndexedDB 先按 `documentId` 索引定位，只有索引计数小于总行数（存在旧记录）时才回退扫描；SQLite 先用 `json_extract(result,'$.cospaceDocumentId')` 按删除的文档过滤，只有不带该字段的旧结果才回退到逐行 JSON 解析。两个回退的触发条件是“仍有旧格式回放记录”，成本是每个旧记录一次解析，不影响新写入的事务原子性、操作 ID 重放或按差异写入。

## 仍需外部环境确认

- Companion 下载资产的公网全量复验仍受网络与发布环境限制；构建门禁和本地缺件/完整资产回归已覆盖。
- macOS/Windows 实机安装、商店包和特定 Agent 宿主的侧边栏嵌入行为仍需在对应平台验证；仓库测试不能替代这些宿主内的实机确认。
