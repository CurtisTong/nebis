# 归档文档

本目录保存历史评审、调研、设计与已完成的实现记录。它们用于追溯当时的判断与证据，**不是当前行为说明**；
当前能力、契约与命令请以 [根 README](../../README.md)、[中文 README](../../README.zh-CN.md)、
当前文档索引 [docs/README.md](../README.md) 以及源码和测试为准。

归档文档中的行号、命令、包名和路径均可能已经变化。引用时请同时核对当前源码；不要把这里的历史结论当作待办或承诺。

## 评审与复核

- [audit-review.md](./audit-review.md)：2026-12-03 对一份源码审计报告的逐条复核与修复顺序。
- [review-deepseek-2026-12-09.md](./review-deepseek-2026-12-09.md)：2026-12-09 对 8 条设计建议的复核。
- [design-review-fixes.md](./design-review-fixes.md)：上述复核的落地方案与验收设计。
- [review-publish-2026-12-09.md](./review-publish-2026-12-09.md)：发布能力复核与畸形输入模拟记录。
- [code-review-2026-12-09.md](./code-review-2026-12-09.md)：P0–P3 落地改动的代码审查。
- [code-review-2026-12-10.md](./code-review-2026-12-10.md)：M1/M2 报告、追踪与面板改动的代码审查。
- [code-review-2026-12-11.md](./code-review-2026-12-11.md)：面板首次真实渲染后的评审。
- [code-review-2026-12-16.md](./code-review-2026-12-16.md)：整仓分模块通读的评审。
- [code-review-2026-12-22.md](./code-review-2026-12-22.md)：整仓分模块通读的评审与 P0/P1/P2 修复记录。
- [code-review-2026-12-24.md](./code-review-2026-12-24.md)：2026-12-24 分模块复核：SPEC-10~14、UI 桥接、离线基准、Registry 与拆分回归修复。

## 设计与调研

- [value-grill.zh-CN.md](./value-grill.zh-CN.md)：2026-12-11/14 的项目价值评审快照；其中的宿主矩阵与命令已多次变化。
- [consumption-and-pull.zh-CN.md](./consumption-and-pull.zh-CN.md)：消费侧自动探测、批量发布与团队大脑只读查看的设计和实现记录。
- [loop-visibility.zh-CN.md](./loop-visibility.zh-CN.md)：过程可见性、技能形成与筛选面板的设计与 M1/M2 实施记录。
- [nebis-panel-redesign.zh-CN.md](./nebis-panel-redesign.zh-CN.md)：DSH 面板多轮重画与验收记录。
- [team-knowledge-publish.md](./team-knowledge-publish.md)：托管团队知识库的发布实现记录与阶段 A 清单。
- [workbuddy-integration-research.zh-CN.md](./workbuddy-integration-research.zh-CN.md)：WorkBuddy 桌面端接入需求调研。
- [workbuddy-integration-design.zh-CN.md](./workbuddy-integration-design.zh-CN.md)：WorkBuddy 接入执行方案设计。
- [workbuddy-validation-2026-12-21.md](./workbuddy-validation-2026-12-21.md)：WorkBuddy 5.13.2 实机验证记录。

## 已完成的规划与实现记录

- [SPEC-18：Recall 结果契约（叠加字段）](./spec-18-recall-result-contract.zh-CN.md)：P0-05 已完成实现记录（2026-12-27）；`recall --json` / `--preview --json` 的 `contract` 与 `details` 叠加字段、默认文本/预算/曝光副作用边界。
- [SPEC-19：统一知识状态转换规则与投影层](./spec-19-unified-knowledge-state-projection.zh-CN.md)：P1-01 已完成实现记录（2026-12-27）；七态生命周期投影、正交验证属性、状态转换与归档/暂停/回滚/撤销语义、CLI/UI 一致性。
- [SPEC-20：信任生命周期加固（事务恢复、证据隔离、账本对账、不可变快照与恢复一致性）](./spec-20-trust-lifecycle-hardening.zh-CN.md)：已完成实现记录（2026-12-28，基线 `f6aba75`）；两阶段事务故障恢复、证据独立性与自动合并隔离、Store↔Ledger 对账与 Ed25519 Checkpoint、团队导出不可变快照与 pack manifest、GC 与恢复一致性。
- [信任生命周期加固工程记录](./trust-lifecycle-hardening.md)：SPEC-20 的 10 模块现状核对、分阶段改造方案、测试矩阵与证据边界。

> P0-01~P0-09 与 P1-01 的当前完成状态、证据与后续未开始任务仍以[产品可用性与能力补齐任务拆解](../plan-2026-12-26-product-capability-remediation.zh-CN.md)为准；上面归档的是已经完成的实现规格记录，引用具体行为时请同时核对当前源码与测试。

## 已被替代的方案

- [rfc-0.7-positioning-and-slimming.zh-CN.md](./rfc-0.7-positioning-and-slimming.zh-CN.md)：0.7.x 阶段性定位与瘦身方案；已由
  [RFC-0002](../rfc-0002-long-term-positioning-and-slimming.zh-CN.md) 取代。
