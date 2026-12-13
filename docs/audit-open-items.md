# 项目审计未完成事项

本清单跟踪[最初审计](archive/architecture-audit-2026-12-12.md)中仍待处理的事项，以及后续修复留下的边界。状态以 2026 年 12 月 13 日复核的工作区为准。

1. **浏览器分块备份缺少恢复校验。** 导出已生成每个分块和整份备份的 SHA-256，恢复仍直接拼接分块并校验 JSON 结构。如果内容被改动后仍符合备份格式，恢复可能接受它。[导出与恢复实现](../packages/storage-indexeddb/index.ts)
2. **旧 SQLite 服务仍有调用方。** DSH 正常运行已走 `ReviewKernel`。离线迁移脚本与部分 MCP 能力、宿主一致性测试仍实例化旧 SQLite 服务。[迁移脚本](../scripts/migrate-data.mts) · [MCP 能力测试](../test/mcp-capabilities.test.ts) · [宿主一致性测试](../test/mcp-host-parity.test.ts)
3. **旧 Node Companion 仍有契约之外的残留。** 扩展发布验收和桥接协议版本来源已迁到 Rust Companion，站点构建也已移除旧 npm 包查询。契约捕获和 Rust 回放继续保留。开发技能脚本仍引用旧生命周期实现，旧扩展 MCP 冒烟脚本也还在仓库中。[开发脚本](../scripts/dev-skill.mts) · [旧冒烟脚本](../apps/browser-extension/scripts/smoke-mcp.mts)
4. **部分大文件仍混合多种职责。** [SpaceApp.tsx](../packages/review-ui/src/SpaceApp.tsx) 已从 4,521 行降到 1,049 行，[markdown.ts](../packages/review-ui/src/markdown.ts) 从 1,689 行降到 1,071 行。审阅交互仍集中在 933 行的 [SpaceReviewSurface.tsx](../packages/review-ui/src/SpaceReviewSurface.tsx)。[SQLite 迁移](../packages/storage-sqlite/src/migrations/index.ts)、[扩展后台](../apps/browser-extension/background.ts)和 [IndexedDB 主模块](../packages/storage-indexeddb/index.ts)仍各有 846–1,000 行。Rust Companion 的 [host.rs](../apps/cospace-companion/src/host.rs) 和 [mcp/tools.rs](../apps/cospace-companion/src/mcp/tools.rs) 仍超过仓库约 800 行的拆分指引。[Rust Companion 开发指引](../apps/cospace-companion/AGENTS.md)
5. **目录操作仍有全量读取。** IndexedDB 目录操作已只写实际变化的记录，SQLite 单篇编辑也已按文档读写。两种存储进行目录操作时仍会批量读取文档和目录记录。删除文档时，两种存储仍会扫描操作回放历史以兼容旧记录。[IndexedDB 实现](../packages/storage-indexeddb/index.ts) · [SQLite 实现](../packages/storage-sqlite/src/review-storage.ts)
6. **删除和回放历史清理仍有边界路径。** 正常删除已在 SQLite 和 IndexedDB 的同一事务内完成文档删除和回放历史清理。IndexedDB 的「丢弃不可读文档」修复入口使用独立事务，只涉及 `documents` 和 `meta`。无法归属到具体文档的旧回放记录仍会保留。[IndexedDB 修复入口](../packages/storage-indexeddb/index.ts)
7. **侧边栏设计稿仍混有历史验收计划。** 旧 Node 安装指南、零安装中继提案和已完成的审计计划已归档。侧边栏设计稿仍将当前能力说明和历史验收计划放在同一篇文档中。[侧边栏设计稿](agent-sidebar-review-preview-plan.md) · [归档索引](archive/README.md)

## 已修事项与验证缺口

- 两处已复现的 P1 已修复，包括 DSH 打开旧版 SQLite 时原地升级失败，以及浏览器分块备份恢复时字符损坏。[SQLite 升级回归测试](../test/kernel-state-autoupgrade.test.ts) · [浏览器备份回归测试](../test/browser-offline-access.test.ts)
- Companion 下载资产缺件的发布门禁已补齐，缺件与完整资产均有回归测试。上次公网全量下载复验超时，线上验证仍待完成。[站点发布构建](../scripts/build-site.mts) · [下载资产回归测试](../test/site-companion-downloads.test.ts)
