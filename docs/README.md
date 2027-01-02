# nebis 文档导航（六层用户任务架构）

这里按**用户任务**组织当前行为、试点与发版相关文档：先选你正在做的事，再进入对应层。历史评审、调研与已完成的实现记录统一放在 [archive/README.md](./archive/README.md)，不再作为现状依据。`SPEC-52` 保留所有既有文档路径，避免外部链接与旧测试失效。

## 01 产品介绍

先理解 nebis 解决什么问题、适合谁、明确不做什么，以及验证标准的证据边界。

| 文档 | 适合谁 / 解决什么问题 |
| --- | --- |
| [README.zh-CN.md](../README.zh-CN.md) · [README.md](../README.md) | **一分钟了解**：问题定位、价值、能力边界、版本 `0.7.0-beta.1`、五步主流程与已知局限。 |
| [问题场景与采用路径](./product/problem-scenarios.zh-CN.md) · [English](./product/problem-scenarios.md) | **选哪条路径**：个人、多 Agent、团队 Git 仓库、Replay/Promotion、审计保留等可复现场景与适用边界。 |
| [已知局限与能力边界](./product/known-limitations.zh-CN.md) · [English](./product/known-limitations.md) | **看清边界**：静态启发式与运行时未观测、宿主支持等级、能力矩阵与降级、本地账本/备份与发布限制。 |
| [产品场景验证标准](./product/scenario-validation.md)（SPEC-47 新增） | **验收标准**：S1–S6 六大产品场景的输入、断言、失败条件、证据等级（`isolated-cli-e2e` / `real-host-loopback`）与未验证清单。 |

## 02 快速开始

从安装到第一次可复现的 Capture → Proposal → Review → Recall，以及按宿主/团队接入的起点。

- [首次使用闭环与 15 分钟验收指南](./guides/first-value.zh-CN.md) · [English](./guides/first-value.md)：安装、`init`/统一 `setup`、`add`/`import`、`today`/`proposal`、`export`、`recall`、`doctor` 与备份的可复制步骤、成功判定与排错。
- [团队从零接入指南](./guides/team-onboarding.md)（SPEC-52 新增）：团队 Git 仓库初始化 → 策略预设与签名 → CI 门禁 → 成员接入与日常验收 → 冲突与撤销演练。
- [5 分钟 CI 控制平面快速上手](./guides/ci-control-plane-quickstart.zh-CN.md)：选择 `strict`/`balanced`/`permissive` 预设、复制 CI 模板、本地验证 `skills pin` / `export --policy-target all`、检查 `admission-provenance.json` 与退出码边界。
- [WorkBuddy 快速开始](./workbuddy-quickstart.zh-CN.md)：MCP 配置、引导技能、审阅与技能包导出上传。
- [故障排查与恢复总手册](./operations/troubleshooting.md)（SPEC-52 新增）：按症状定位安装/PATH、Hook、MCP、导出退出码 3、隔离与撤销、账本/事务损坏与锁超时。

## 03 使用手册

五步主流程（`init/setup → doctor → work → review → improve`）中的日常使用、知识检索、回放与新鲜度/冲突治理。

- [首次使用闭环指南](./guides/first-value.zh-CN.md) · [English](./guides/first-value.md)：Skills/Recall/Capture/Policy 五步主流程与首次成功验收检查表。
- [Recall 结果契约（SPEC-18，已归档）](./archive/spec-18-recall-result-contract.zh-CN.md)：`nebis recall` 的 `contract` 与 `details` 字段、溯源、生命周期与提示语义。
- [Recall 质量与离线回归记录](./testing/recall-quality.zh-CN.md)：`when`/`notWhen` 过滤、目录路径匹配、改动前后离线指标与 `eval:gate` 门禁。
- [Replay、验证等级与 Promotion 指南](./guides/replay-and-promotion.zh-CN.md)：L1/L2/L3 与 T0–T3 区别、Evaluator Contract、三臂任务效果评价入口与跨项目提升。
- [新鲜度、有效期与冲突治理规格](./spec-49-knowledge-freshness-and-retirement.zh-CN.md) · [跨作用域与团队冲突治理规格](./spec-50-cross-scope-and-team-conflict-governance.zh-CN.md)：`--ttl`/`validUntil`/`stale` 与 `conflicts`/`knowledge govern` 的语义来源（维护者与高级用户核对用）。
- [AI Coding Platform 集成契约（v1）](./platform-integration.zh-CN.md)：Git+CI 门禁、MCP/宿主分发与数据消费三大集成面契约。

## 04 安全机制

签名、准入、撤销、Tier 0–2 执行控制与运行时证据边界。

- [Runtime Controls & Unified Event Evidence Chain](./testing/runtime-conformance.md)（SPEC-44 新增）：Tier 0/1/1.5/2 执行分层、`nebis-event/v1` 统一事件协议、`raw`/`normalized`/`inferred` 证据层级、Declared vs Observed 判定矩阵与 `unobserved` 边界。
- [团队 Git 仓库契约与接入指南](./team-git-repo.zh-CN.md)：单仓目录结构、清单与 `policy`、整包摘要、Ed25519 签名、撤销、策略覆盖与 fail-closed 规则。
- [多团队协作与治理规范](./team-multi-team-governance.zh-CN.md)：组织基线 + 多团队 `extends` 继承、策略继承/冲突裁决/豁免交集/撤销传播权威矩阵与 27 步演练（明确无内置 RBAC、`approvedBy` 仅作声明）。
- [5 分钟 CI 控制平面快速上手](./guides/ci-control-plane-quickstart.zh-CN.md)：离线 CI 门禁、策略编译、provenance/SBOM 与隔离/撤销边界。
- [AI Coding Platform 集成契约（v1）](./platform-integration.zh-CN.md)：平台嵌入时的安全控制面与数据契约。

## 05 团队部署

团队从零落地、成员接入、CI 门禁、多团队治理与策略语义。

- [团队从零接入指南](./guides/team-onboarding.md)（SPEC-52 新增）：初始化团队 Git 仓 → 策略预设与签名 → CI 门禁 → 成员接入与日常验收 → 冲突与撤销演练。
- [通用团队 Git 仓库契约与接入指南](./team-git-repo.zh-CN.md)：单仓结构、发布/回读、CI 校验与 [PR 门禁模板](./templates/team-repo-pr-gate.yml)。
- [多团队协作与治理规范](./team-multi-team-governance.zh-CN.md)：多团队继承、策略语义、变更/豁免/撤销流程与样例演练。
- [GitHub Actions 门禁模板](./templates/github-actions-nebis-gate.yml) · [GitHub Actions Cosign/Sigstore Provenance 模板](./templates/github-actions-cosign-provenance.yml) · [GitLab CI 门禁模板](./templates/gitlab-ci-nebis-gate.yml)。
- [nebis 试用反馈表](./pilot-feedback-template.zh-CN.md)：一页式团队试点反馈、阶段验收门槛与只读脱敏证据采集脚本使用说明。

## 06 验证与运维

场景/宿主/跨 Agent/三臂评测、日常排障、恢复矩阵、备份与升级。

- [故障排查与恢复总手册](./operations/troubleshooting.md)（SPEC-52 新增）：按症状分类的常见问题与故障恢复；与 `doctor` 的 `guide` 目标 [错误恢复矩阵](./guides/recovery.zh-CN.md) 互链。
- [错误恢复矩阵与运营手册](./guides/recovery.zh-CN.md)：安装/PATH、Hook 未触发、MCP 无效、导出退出码 `3`、事务/账本/记忆损坏、锁超时等症状与恢复命令（对应 `doctor` 的 `guide` 字段）。
- [存储备份、恢复与误操作保护规程](./guides/backup-restore.zh-CN.md)：`nebis ops backup` / `ops restore` 的预览、校验、Safe/Exact 模式与隔离演练。
- [问题场景与采用路径](./product/problem-scenarios.zh-CN.md)：个人/多 Agent/团队/回放/审计保留等可复现场景与边界。
- [产品场景验证标准](./product/scenario-validation.md)（SPEC-47 新增）：`scripts/verify-scenarios.mjs`（`npm run verify:scenarios -- --json`）的 S1–S6 验收契约与 `nebis-scenario-validation/v1` 报告。
- [宿主支持等级与真实 E2E 验证记录](./testing/product-validation.zh-CN.md)：四级支持口径、首批三宿主（Claude Code、Codex CLI、opencode）真实版本/日期/脱敏证据，以及夹具测试与真实宿主 E2E 的区别。
- [跨 Agent 知识复用真实宿主验证记录](./testing/cross-agent-reuse-validation.zh-CN.md)：同一本地 store 在三宿主间迁移/导出/召回一致性与 opencode 2.x 边界。
- [版本兼容矩阵](./testing/version-compatibility.zh-CN.md)：7 个包的 core lockstep / 独立 SemVer 关系、宿主组合与 Node.js `>=20` 基线。
- [Recall 质量与离线回归记录](./testing/recall-quality.zh-CN.md)：`when`/`notWhen` 过滤、目录路径匹配、改动前后离线指标与 `eval:gate` 门禁。
- [Runtime Controls & Unified Event Evidence Chain](./testing/runtime-conformance.md)：离线 Tier 分层验证、统一事件证据链与 `--real` 未验证边界。

## 维护者与审计参考（RFC-0002~0006、SPEC-01~52、归档索引）

### 新增文档（SPEC-44 / SPEC-47 / SPEC-52）

- [Runtime Controls & Unified Event Evidence Chain](./testing/runtime-conformance.md)（`docs/testing/runtime-conformance.md`）
- [Product Scenario Validation Standard](./product/scenario-validation.md)（`docs/product/scenario-validation.md`）
- [Team Onboarding Guide](./guides/team-onboarding.md)（`docs/guides/team-onboarding.md`）
- [Common Issues and Troubleshooting Manual](./operations/troubleshooting.md)（`docs/operations/troubleshooting.md`）

### 2027-01-02 产品优化规格（SPEC-44…SPEC-52）

- [产品优化实施计划与 Spec 拆分（SPEC-44 ~ SPEC-52）](./spec-plan-2027-01-02-product-optimization.zh-CN.md)
- [SPEC-44：统一内部事件协议与运行时证据链](./spec-44-unified-event-and-evidence-chain.zh-CN.md)
- [SPEC-45：统一宿主能力矩阵与降级标准](./spec-45-host-capability-matrix-and-degradation.zh-CN.md)
- [SPEC-46：一键初始化、五步主流程与配置分层](./spec-46-guided-setup-and-core-workflow.zh-CN.md)
- [SPEC-47：端到端产品场景验证套件与标准](./spec-47-scenario-validation-suite.zh-CN.md)
- [SPEC-48：三臂任务效果评价体系](./spec-48-task-effect-evaluation.zh-CN.md)
- [SPEC-49：知识新鲜度、有效期基线与淘汰治理](./spec-49-knowledge-freshness-and-retirement.zh-CN.md)
- [SPEC-50：跨作用域与团队知识冲突治理增强](./spec-50-cross-scope-and-team-conflict-governance.zh-CN.md)
- [SPEC-51：统一运行时可观测性、健康状态与报告体验](./spec-51-unified-observability-and-health.zh-CN.md)
- [SPEC-52：六层用户任务文档信息架构重构与重点修订](./spec-52-six-layer-docs-architecture.zh-CN.md)

### 核心 RFC 与规划

- [RFC-0002：长期定位、瘦身终态与多包独立发版](./rfc-0002-long-term-positioning-and-slimming.zh-CN.md)：架构边界、命令面与发版策略。
- [RFC-0003：定位调整为 Agent Skills 供应链与采纳闸门](./rfc-0003-agent-skills-trust-positioning.zh-CN.md)：C1–C4 信任能力边界与分阶段门槛（阶段 0–2 已实现，阶段 1→2 采用门槛待试点验证，阶段 3 未启动）。
- [RFC-0004：Monorepo 渐进迁移至 TypeScript 实施计划](./rfc-0004-typescript-migration.zh-CN.md) · [TS 迁移执行交接记录](./ts-migration-handoff.zh-CN.md)：Phase 0–4 迁移与类型硬化已完成。
- [RFC-0005：全生命周期默认安全控制平面](./rfc-0005-full-lifecycle-security-control-plane.zh-CN.md)：分级策略预设、依赖图与 Lockfile、宿主无关策略编译、运行证据回流与隔离闭环、Tier 1 宿主策略接线、Tier 2 后端回环校验、UI 控制面面板与 Windows CI 加固（SPEC-29 ~ SPEC-37 已落地；保持离线内核与证据边界）。
- [RFC-0006：开箱即用默认安全控制平面协议对齐与全链路增强](./rfc-0006-out-of-the-box-control-plane-alignment.zh-CN.md)：真实执行面协议对齐与扩展目标、隔离联动策略刷新与离线撤销新鲜度闸门、`PreToolUse` 确定性拦截、能力草稿与一站式 `setup`、MCP Tool Pinning / 多生态锁文件 / 隐写检测 / CycloneDX 1.6 SBOM、OTel/Transcript 运行证据桥接、技能级 LKG 回滚、离线取证包与 in-toto v1 / DSSE Provenance（SPEC-38 ~ SPEC-43 已落地）。
- [后续待办任务清单（2027-01-01，RFC-0005 落地后）](./todo-2027-01-01-control-plane-next-steps.zh-CN.md)：P0（Windows CI 实跑、Claude Code 真机 E2E、`v0.7.0` 发版准备、阶段 1→2 团队试点）、P1（OpenShell/Conduit `--real` 真机联调与宿主策略实测）与 P2（条件触发外围伴侣包与 Provenance 签名互操作）。
- [产品可用性与能力补齐任务拆解（2026-12-26）](./plan-2026-12-26-product-capability-remediation.zh-CN.md) · [阶段 2 后续规划：采用门槛验证与阶段 3 决策](./plan-2026-12-26-post-phase2-adoption-and-phase3.zh-CN.md) · [社区调研备忘](./research-2026-12-26-agent-skills-security-community.zh-CN.md)

### 2026-12-29 审计修复规格（SPEC-21…SPEC-28）

- [审计修复拆分计划](./spec-plan-2026-12-29-audit-remediation.zh-CN.md) · [审计修复进度账本](./audit-remediation-progress.zh-CN.md)
- [SPEC-21：Ledger 事务一致性与外部 Checkpoint](./spec-21-ledger-transaction-recovery.zh-CN.md) · [SPEC-22：Replay 运行完整性与输入绑定](./spec-22-replay-run-integrity-and-input-binding.zh-CN.md) · [SPEC-23：Evaluator Contract 与统计模型](./spec-23-evaluator-contract-and-replay-statistics.zh-CN.md) · [SPEC-24：Evidence Chain 与 Proposal 审计](./spec-24-evidence-chain-and-proposal-audit.zh-CN.md)
- [SPEC-25：统一 Effective Policy 与已准入视图](./spec-25-unified-effective-policy-and-admitted-view.zh-CN.md) · [SPEC-26：Skill 撤销状态机与失效传播](./spec-26-revocation-state-machine-and-propagation.zh-CN.md) · [SPEC-27：Release Consistency Gate](./spec-27-release-consistency-gate.zh-CN.md) · [SPEC-28：预览、文档与产品语义收口](./spec-28-preview-docs-and-product-semantics.zh-CN.md)

### 信任与治理规格（SPEC-01…SPEC-17）

- **信任与企业治理**：[SPEC-15：逐技能信任报告与统一准入](./spec-15-per-skill-trust-report-and-unified-admission.zh-CN.md) · [SPEC-16：企业内化治理控制面](./spec-16-enterprise-governance-control-plane.zh-CN.md) · [SPEC-17：技能整包完整性与防篡改审计链](./spec-17-skill-package-integrity-and-audit-chain.zh-CN.md)
- **基础能力（2026-12-22）**：[计划](./spec-plan-2026-12-22.zh-CN.md) · [SPEC-01](./spec-01-adapter-matrix-sync.zh-CN.md) · [SPEC-02](./spec-02-tiered-skill-verification.zh-CN.md) · [SPEC-03](./spec-03-evidence-v2-and-opencode-filter.zh-CN.md) · [SPEC-04](./spec-04-replay-docker-isolation.zh-CN.md) · [SPEC-05](./spec-05-ui-health-and-recall-stack-filter.zh-CN.md)
- **团队基础设施（2026-12-24）**：[计划](./spec-plan-2026-12-24.zh-CN.md) · [SPEC-06](./spec-06-team-manifest-and-policy.zh-CN.md) · [SPEC-07](./spec-07-team-publish-and-skill-gates.zh-CN.md) · [SPEC-08](./spec-08-team-repo-ci-validation.zh-CN.md) · [SPEC-09](./spec-09-team-docs-and-rfc-amendment.zh-CN.md)
- **知识治理与平台契约（2026-12-24）**：[计划](./spec-plan-2026-12-24-roadmap.zh-CN.md) · [SPEC-10](./spec-10-knowledge-decay-scope-and-retirement.zh-CN.md) · [SPEC-11](./spec-11-cross-project-promotion-and-conflict-resolution.zh-CN.md) · [SPEC-12](./spec-12-offline-knowledge-effect-benchmarks.zh-CN.md) · [SPEC-13](./spec-13-platform-integration-contracts-and-registry-metadata.zh-CN.md) · [SPEC-14](./spec-14-ui-version-diff-audit-and-rollback.zh-CN.md)

### 历史记录

- [归档文档索引](./archive/README.md)
- [SPEC-18（已归档）：Recall 结果契约](./archive/spec-18-recall-result-contract.zh-CN.md)
- [SPEC-19（已归档）：统一知识状态投影](./archive/spec-19-unified-knowledge-state-projection.zh-CN.md)
- [SPEC-20（已归档）：信任生命周期加固](./archive/spec-20-trust-lifecycle-hardening.zh-CN.md) · [工程记录（已归档）](./archive/trust-lifecycle-hardening.md)
