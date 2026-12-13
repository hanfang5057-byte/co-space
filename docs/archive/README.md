# 历史归档

这里保存原方案、审计证据和验收记录。日常操作请查阅[发布手册](../releasing.md)、[EdgeOne Makers 部署手册](../edgeone-makers-deployment.md)、[数据升级手册](../data-upgrades.md)和 [Rust Companion 安装说明](../../apps/cospace-companion/README.md)。

## 安装与分发

- [Node Companion 安装指南](node-companion-installation.md)和[旧扩展引导设计](browser-extension-onboarding.md)记录早期 Node/npm 安装链路。旧包当前用于[契约捕获](../../apps/agent-co-space/README.md)。
- [零安装中继](zero-install-relay.md)是未实施的提案。现行扩展通过 Rust Companion 本机连接。
- [Rust Companion 分发设计](rust-companion-domestic-distribution.md)保存从 Node 迁移到 Rust 时的架构和阶段性验收。发布与部署操作已收录到现行手册。

## 审计与处置记录

- [2026-12-12 架构审计](architecture-audit-2026-12-12.md)保留原始结论和对应提交的源码引用。
- [修复与验收计划](audit-remediation-plan.md)保留 Wave 0–6 的处置与验收结果。[Wave 0/1 实施设计](audit-wave-0-1-implementation.md)保留完整性校验和恢复规则的细化决策。
- [Agent 侧边栏本机审阅验收记录](agent-sidebar-acceptance.md)保留 URL-only 侧边栏、扩展审阅页和宿主限制的验收计划，现行行为与自动覆盖见[Companion 说明](../../apps/cospace-companion/README.md#review-links)。
- 原验收记录之后，SQLite 已拆分文档与目录存储，IndexedDB 目录写入和读取已按影响范围收敛。扩展发布现由 Rust Companion 与浏览器端到端验收把关。验证入口见[存储基准](../../scripts/bench-storage.mts)、[目录写入回归](../../test/indexeddb-directory-writes.test.ts)和[扩展发布工作流](../../.github/workflows/publish-browser-extension.yml)。
- 原计划中关于长时间资源占用和平台实机表现的观察，以相应平台的实测记录为准。
