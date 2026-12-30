# nebis 文档

这里只保留与当前行为、当前试点或当前发版有关的文档。历史评审、调研与已完成的实现记录统一放在
[archive/README.md](./archive/README.md)，不再作为现状依据。

## 使用与试点

- [首次使用闭环与 15 分钟验收指南](./guides/first-value.zh-CN.md)：从安装到 Capture → Reflect → Propose → Verify → Review → Recall 的可复现路径（`add`/`import`/`record`/`reflect`/`propose`/`proposal`/`today`/`export`/`recall`/`audit`）、各阶段状态与下一步提示、每步成功判定、失败回退（零提案/拒绝/回滚）、常见卡点、隔离演练与证据边界；含 P1-03 的冲突/重复/暂停/过期提示与离线基准边界说明。
- [问题场景与采用路径（P1-09）](./product/problem-scenarios.zh-CN.md)：按个人、团队、多 Agent 三条采用路径组织的 6 个可复现场景（个人首次闭环、个人日常维护、多 Agent 跨宿主共享、团队 Git 知识库与 CI、Replay/Promotion、Retention/Audit），每场景含适用/不适用、可复现命令、成功判定、限制与证据边界；命令为维护者隔离复现，真实用户试用反馈尚未收集（未验证）。
- [Replay、验证等级与 Promotion 指南（P1-05）](./guides/replay-and-promotion.zh-CN.md)：L1 结构 / L2 行为 / L3 效果与 T0–T3 闸门档位的区别、Replay 任务卡/对照/结果、L3 基线对照流程、Promotion 晋级评估、CLI/JSON 字段速查与证据边界。
- [通用团队 Git 仓库契约与接入指南](./team-git-repo.zh-CN.md)：单仓目录结构、团队策略、发布/回读流程与 CI 校验入口（含 [PR 门禁模板](./templates/team-repo-pr-gate.yml)）。
- [多团队协作与治理规范（P1-06）](./team-multi-team-governance.zh-CN.md)：组织基线 + 多团队仓库目录、审核权限边界、变更/豁免/撤销流程与样例仓库演练（27 步）；明确无内置 RBAC/在线审批、`approvedBy` 仅为声明标签。
- [错误恢复矩阵与运营手册](./guides/recovery.zh-CN.md)：安装/PATH、Hook 未触发、MCP 配置无效、导出退出码 3、事务/账本/记忆损坏、权限与锁超时等场景的症状、原因、影响、恢复步骤与验证命令；`doctor` 诊断的 `guide` 字段链接到对应条目。
- [存储备份、恢复与误操作保护规程](./guides/backup-restore.zh-CN.md)：`nebis ops backup` / `ops restore` 的预览、确认、清单校验、排除锁/临时文件、不覆盖既有备份与不删除额外新文件的边界，含可重复隔离演练与既有保护机制核对表。
- [nebis 试用反馈表](./pilot-feedback-template.zh-CN.md)：一页式试用反馈与阶段验收门槛。
- [WorkBuddy 快速开始](./workbuddy-quickstart.zh-CN.md)：MCP 配置、引导 Skill、审阅与导出上传。
- [宿主支持等级与真实 E2E 验证记录](./testing/product-validation.zh-CN.md)：正式承诺/已验证辅助/预览（仅配置生成）/未验证四级口径、首批三宿主（Claude Code、Codex CLI、opencode）真实版本/日期/命令/脱敏证据，以及夹具测试与真实宿主 E2E 的区别。
- [版本兼容矩阵](./testing/version-compatibility.zh-CN.md)：工作区 7 个包的核心 lockstep 与外围独立 SemVer 关系、7 个宿主支持等级/实测版本/验证日期/证据、Node.js `>=20` 基线（CI Node 20/22、发布 Node 24）、已知限制与自动一致性守卫。
- [跨 Agent 知识复用真实宿主验证记录](./testing/cross-agent-reuse-validation.zh-CN.md)：P1-04 在真实 Claude Code 2.1.358 / Codex CLI 0.179.0 / opencode 2.6.4 中验证同一 store 规则迁移、宿主导出、召回一致性、过期诱饵与跨项目隔离；记录 opencode 2.x 仅记录轮次不支持自动召回注入的能力差异，以及真实宿主证据与离线夹具测试的边界。
- [Recall 质量与离线回归记录（P1-03）](./testing/recall-quality.zh-CN.md)：`when`/`notWhen` 适用性过滤、目录型路径匹配、双语概念与重复/暂停/过期提示的改动前后离线指标、`benchmarks/gates.mjs` 回归门禁与证据边界。
- [已知局限与能力边界](./product/known-limitations.zh-CN.md)：集中说明静态启发式发现与运行时未观测、四级宿主支持等级与未验证/预览项、本地账本与备份边界、Windows/容器/网络/模型/反馈闭环限制，以及文档与发布边界；明确召回离线基准与 P1-03 提示/过滤边界不代表真实宿主或 L3 效果。

## 架构与规格

- [RFC-0002：长期定位、瘦身终态与多包独立发版](./rfc-0002-long-term-positioning-and-slimming.zh-CN.md)：当前架构边界、命令面与发版策略。
- [RFC-0003：定位调整为 Agent Skills 供应链与采纳闸门](./rfc-0003-agent-skills-trust-positioning.zh-CN.md)：当前产品定位、C1–C4 信任能力边界与分阶段范围（阶段 0/1 已执行；阶段 2 SPEC-16 已实现，阶段 1→2 采用门槛待试点验证；阶段 3 未启动）。
- [RFC-0004：Monorepo 渐进迁移至 TypeScript 实施计划](./rfc-0004-typescript-migration.zh-CN.md)：基于 `456bb13` 的现状盘点、tsconfig/esbuild 方案、明确例外（`ui/server.mjs`、bin 薄壳、`opencode`、`nebis`、`examples`）、Phase 0–4 原子步骤、CI/发布/守卫/测试源码读取适配与文档同步矩阵；Phase 0–4 源码迁移、构建链路与类型硬化已完成（`c4a322c..e5f200f`）。
- [TS 迁移执行交接记录](./ts-migration-handoff.zh-CN.md)：按模块记录 Phase 0–4 的执行进度、已完成改动、验证证据与下一模块交接说明。
- [SPEC-15：逐技能信任报告与统一准入诊断](./spec-15-per-skill-trust-report-and-unified-admission.zh-CN.md)：RFC-0003 阶段 1 实现记录，统一 `doctor --skills` / `export` / `remote team validate` 的技能信任诊断与 fail-closed 准入。
- [SPEC-16：企业内化治理控制面（策略扩展、离线审计导出与宿主导出预检）](./spec-16-enterprise-governance-control-plane.zh-CN.md)：RFC-0003 阶段 2 实现与契约记录（采用门槛仍待试点/反馈清单验证）：技能/签名者白黑名单、审批豁免、`report --skill-admissions` 离线审计、CI 模板与宿主导出预检。
- [SPEC-17：技能整包完整性、统一准入结果与防篡改审计链](./spec-17-skill-package-integrity-and-audit-chain.zh-CN.md)：整包 `packageDigest`、`requirePackageDigest`、统一 `admissionResult`、ledger 哈希链与锚点、证据可信等级、跨宿主一致性 E2E 与三个工作流说明。
- [SPEC-PLAN-2026-12-29：审计修复拆分与逐 Spec 评审计划](./spec-plan-2026-12-29-audit-remediation.zh-CN.md)：将 2026-12-29 审计发现拆为 SPEC-21…SPEC-28，规定独立新会话实现、两轴 code review、依赖顺序与进度账本；每个 Spec 评审通过后再开启下一个。
- [SPEC-21：Ledger 事务一致性、写入失败恢复与外部 Checkpoint](./spec-21-ledger-transaction-recovery.zh-CN.md)
- [SPEC-22：Replay 运行完整性、输入摘要绑定与选择历史](./spec-22-replay-run-integrity-and-input-binding.zh-CN.md)
- [SPEC-23：Evaluator Contract、断言回执与 Replay 统计模型](./spec-23-evaluator-contract-and-replay-statistics.zh-CN.md)
- [SPEC-24：Evidence Chain、Proposal 审计与 show/list 一致性](./spec-24-evidence-chain-and-proposal-audit.zh-CN.md)
- [SPEC-25：统一 Effective Policy、继承与已准入技能视图](./spec-25-unified-effective-policy-and-admitted-view.zh-CN.md)
- [SPEC-26：Skill 撤销状态机、版本化 Tombstone 与失效传播](./spec-26-revocation-state-machine-and-propagation.zh-CN.md)
- [SPEC-27：Release Consistency Gate 与 v0.6.9 发布防复发](./spec-27-release-consistency-gate.zh-CN.md)
- [SPEC-28：预览、文档与产品语义收口](./spec-28-preview-docs-and-product-semantics.zh-CN.md)
- [审计修复进度账本](./audit-remediation-progress.zh-CN.md)：SPEC-21…SPEC-28 的实现/评审会话、验收结果、产品决策与门禁记录。
- [阶段 2 后续规划：采用门槛验证与阶段 3 决策（2026-12-26）](./plan-2026-12-26-post-phase2-adoption-and-phase3.zh-CN.md)：后续轨道 A–D、试点证据要求、状态跟踪与门槛达成后的阶段 3 决策流程。
- [产品可用性与能力补齐任务拆解（2026-12-26）](./plan-2026-12-26-product-capability-remediation.zh-CN.md)：确认可用性/有用性/可信性方案调整，P0 修复、P1 增强与 P2 暂缓任务、验收标准及状态跟踪（P0 全部完成，P1-01~P1-08 已完成，P1-09 文档与守卫已完成但真实用户试用反馈待补；含 P1-03 离线基准前后指标与门禁、P1-04 三宿主真实迁移/复用证据、P1-05 L1–L3 验证契约、P1-06 多团队治理演练、P1-07 知识维护与 P1-08 反馈映射）。
- [社区调研备忘：Agent Skills 安全生态演进与 nebis 后续任务（2026-12-26）](./research-2026-12-26-agent-skills-security-community.zh-CN.md)：社区信号、整包完整性缺口与后续候选优先级（P0 整包摘要、P1 扫描/执行证据接入、P2 C4/AEOP）。
- [SPEC-PLAN-2026-12-22](./spec-plan-2026-12-22.zh-CN.md)：2026-12-22 Standard Spec 计划与实施记录。
- [SPEC-01：宿主验证矩阵单一事实源与文档同步](./spec-01-adapter-matrix-sync.zh-CN.md)
- [SPEC-02：分级技能核验策略](./spec-02-tiered-skill-verification.zh-CN.md)
- [SPEC-03：观测级证据追溯与 opencode 注入过滤](./spec-03-evidence-v2-and-opencode-filter.zh-CN.md)
- [SPEC-04：Replay 容器隔离加固与真实 Docker Daemon 集成测试](./spec-04-replay-docker-isolation.zh-CN.md)
- [SPEC-05：轻量 UI 健康/冲突视图与 Recall 技术栈过滤](./spec-05-ui-health-and-recall-stack-filter.zh-CN.md)
- [SPEC-PLAN-2026-12-24](./spec-plan-2026-12-24.zh-CN.md)：团队基础设施加固计划（SPEC-06 至 SPEC-09）。
- [SPEC-06：团队清单与策略契约](./spec-06-team-manifest-and-policy.zh-CN.md)
- [SPEC-07：发布与技能门禁接入团队策略](./spec-07-team-publish-and-skill-gates.zh-CN.md)
- [SPEC-08：团队仓库通用 CI 校验入口](./spec-08-team-repo-ci-validation.zh-CN.md)
- [SPEC-09：通用团队仓库文档与 RFC-0002 修订](./spec-09-team-docs-and-rfc-amendment.zh-CN.md)
- [SPEC-PLAN-2026-12-24-ROADMAP](./spec-plan-2026-12-24-roadmap.zh-CN.md)：知识治理深化与平台集成路线计划（SPEC-10 至 SPEC-14）。
- [SPEC-10：知识衰减检测、适用范围校验与退场闭环](./spec-10-knowledge-decay-scope-and-retirement.zh-CN.md)
- [SPEC-11：跨项目晋级评估与多仓冲突裁决](./spec-11-cross-project-promotion-and-conflict-resolution.zh-CN.md)
- [SPEC-12：离线知识效果基准套件深化](./spec-12-offline-knowledge-effect-benchmarks.zh-CN.md)
- [SPEC-13：AI Coding Platform 三大集成契约（v1）与 Registry 团队侧元数据](./spec-13-platform-integration-contracts-and-registry-metadata.zh-CN.md)
- [SPEC-14：`nebis-ui` 版本 Diff、审计与回滚可视化](./spec-14-ui-version-diff-audit-and-rollback.zh-CN.md)
- [nebis 平台集成契约（v1）](./platform-integration.zh-CN.md)：Git+CI 门禁、MCP/宿主分发与数据消费三大集成面契约。

## 历史记录

- [归档文档索引](./archive/README.md)
- [SPEC-18（已归档）：Recall 结果契约（叠加字段）](./archive/spec-18-recall-result-contract.zh-CN.md)：P0-05 已完成的实现记录；当前召回行为以源码、测试与 README 为准。
- [SPEC-19（已归档）：统一知识状态转换规则与投影层](./archive/spec-19-unified-knowledge-state-projection.zh-CN.md)：P1-01 已完成的实现记录；当前投影行为以源码、测试与 README 为准；P1-02 的生命周期闭环见计划与 `packages/cli/test/knowledge-lifecycle.mjs`。
- [SPEC-20（已归档）：信任生命周期加固（事务恢复、证据隔离、账本对账、不可变快照与恢复一致性）](./archive/spec-20-trust-lifecycle-hardening.zh-CN.md)：2026-12-28 已完成的实现记录；当前行为以源码、测试与 README 为准。
- [信任生命周期加固工程记录（已归档）](./archive/trust-lifecycle-hardening.md)：SPEC-20 的 10 模块现状核对、分阶段改造、测试矩阵与证据边界。
