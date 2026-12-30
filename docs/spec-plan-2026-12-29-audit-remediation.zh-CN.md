# nebis 审计修复拆分与逐 Spec 评审计划（2026-12-29）

| 字段 | 内容 |
| --- | --- |
| **文档编号** | SPEC-PLAN-2026-12-29-AUDIT-REMEDIATION |
| **状态** | **已完成**（2026-12-30；SPEC-21…SPEC-28 全部通过两轴评审与验收，最终全量 `npm test` 通过） |
| **承接基线** | 审计基线 `e5f200f23953d600eb1aec39ba921a202f9532a3`；当前 HEAD `f963d306d4977daafc6a356f6dc72d7a1e356a0c`（仅文档提交，`packages/` 无代码差异） |
| **审计输入** | [审计汇总](../audit-2026-12-29/SUMMARY.md) · [修复计划](../audit-2026-12-29/audit-fix-plan.md) · [验收用例](../audit-2026-12-29/ACCEPTANCE-TESTS.md) · 六份 `report-*.md` |
| **范围** | 将审计发现的 71 项问题拆分为 SPEC-21…SPEC-28；逐 Spec 在独立新会话中实现，独立新会话 code review，评审通过后再进入下一个 |
| **不在范围** | 不在本计划中直接执行 `npm publish`、推 tag、修改 GitHub 仓库保护设置；不修改既有 SPEC-01…20 的已完成契约（除明确说明的兼容扩展） |

> **本文档是什么**：把审计修复从“一份 71 项清单”拆成 **8 个可按 Spec 轴独立实现、独立验收、独立 code review 的 Standard Spec**，并规定每个 Spec 的**新会话执行协议**、**评审门禁**、**依赖顺序**与**进度账本**。本计划只定义拆分与流程；每个 Spec 的代码实现由后续新会话按对应 Spec 文档执行。

---

## 1. 设计原则

1. **先修证据基座，再修消费面**：Ledger 事务一致性（SPEC-21）→ Replay 完整性与输入绑定（SPEC-22）→ Evaluator Contract/统计（SPEC-23）→ Evidence Chain/Proposal 审计（SPEC-24）→ 统一 Effective Policy/准入视图（SPEC-25）→ 撤销状态机（SPEC-26）；Release Gate（SPEC-27）可并行，但 v0.6.9 发布前必须完成；文档/预览收口（SPEC-28）最后。
2. **不把“已披露边界”写成“已解决”**：空洞 Checker、本地哈希链 ≠ 远程公证、静态扫描 ≠ 运行时安全、运行中 Agent 无法即时撤销、user scope 设计边界等，必须在 Spec 中明确“契约变更”或“保持边界 + 文档/测试”，不能仅改 README 文案。
3. **向后兼容**：旧 run（无 `runDigest`/contract）、旧 proposal（无 `evidenceSnapshot`/`proposalDigest`）、旧 ledger（无新字段）、旧 `nebis-team.json`/`skills-lock.json` 必须可读；旧数据不得被静默升级为“已验证 L2”。新增字段优先 additive。
4. **单一事实源**：策略计算、准入诊断、Replay 判定、证据解析、Ledger 事件、撤销判定各自只保留一个纯函数/共享模块；show/list/export/doctor/validate/MCP 复用，避免“预览与执行不一致”。
5. **失败可解释、可恢复**：Ledger/事务/恢复失败必须保留可恢复 journal 或明确补偿；拒绝必须有稳定错误码/原因码与 ledger（写路径）；只读/ dry-run 不写 ledger 的既有边界保持不变。
6. **测试隔离**：所有新测试使用临时目录 + 独立 `HOME`/`USERPROFILE`，清除 `NEBIS_TEAM_DIR`/`NEBIS_REMOTE_DIR`/`NEBIS_REMOTE_PROVIDER`/`DSH_PROFILE_DIR`；不写真实 store、不执行真实网络/发布。
7. **每个 Spec 一个评审门禁**：实现会话完成 → 独立评审会话按 Standards + Spec 两轴 review → 修复/复评 → 通过后才开启下一个 Spec 的新会话；未通过不得进入下一个（紧急修复除外，需在进度账本记录原因）。

---

## 2. Spec 拆分清单

| 编号 | 名称 | 对应审计问题 | 优先级 | 依赖 | 主要源码 | 验收测试入口（新增/扩展） |
| --- | --- | --- | --- | --- | --- | --- |
| **SPEC-21** | [Ledger 事务一致性与恢复](./spec-21-ledger-transaction-recovery.zh-CN.md) | LEDGER-001…010 | **P0/P1** | 无（基座） | `ledger.ts`、`store.ts`、`store-lock.ts`、`store-memory.ts`、`proposal.ts`、`views.ts`、`proposal-apply.ts`、`inspect-doctor.ts`、`api.ts`、`cli.ts` | `ledger-write-failure.mjs`、`manual-recovery.mjs`、`ledger-chain-fail-closed.mjs`、`ledger-checkpoint-cli.mjs`；扩展 `ledger-integrity`/`transaction-fault-injection`/`recovery-matrix` |
| **SPEC-22** | [Replay 运行完整性与输入绑定](./spec-22-replay-run-integrity-and-input-binding.zh-CN.md) | REPLAY-001、003、010、011、012、013、015 | **P0/P1** | SPEC-21 | `replay.ts`、`replay-contract.ts`、`replay-stats.ts`、`replay-policy.ts`、`proposal-validate.ts`、`risk-gates.ts`、`risk-evidence.ts`、`store.ts`、`store-memory.ts`、`gc.ts` | `replay-integrity.mjs`、`replay-input-digest.mjs`、`replay-selection-ledger.mjs`、`replay-policy-drift-gate.mjs`、`replay-task-freshness.mjs`、`replay-environment-digest.mjs` |
| **SPEC-23** | [Evaluator Contract 与 Replay 统计](./spec-23-evaluator-contract-and-replay-statistics.zh-CN.md) | REPLAY-002、004、005、006、007、014 | **P0/P1** | SPEC-22 | `replay-contract.ts`、`replay-semantic.ts`、`replay-stats.ts`、`replay.ts`、`replay-snapshot.ts`、`risk-gates.ts`、`risk-config.ts`、`commands-replay.ts`、内置示例/文档 | `replay-evaluator-contract.mjs`、`replay-verdict-stats.mjs`、`replay-stats-robust.mjs`、`replay-order-independence.mjs`、`replay-semantic-gate.mjs`、`replay-exit-baseline.mjs` |
| **SPEC-24** | [Evidence Chain、Proposal 审计与预览一致性](./spec-24-evidence-chain-and-proposal-audit.zh-CN.md) | EVIDENCE-001…008、REPLAY-008/009 | **P1** | SPEC-21、22、23 | `proposal*.ts`、`views.ts`、`risk.ts`、`evidence-trust.ts`、`knowledge-state.ts`、`gc.ts`、`ledger.ts`、`store.ts`、`inspect-audit.ts` | `evidence-gc-retention.mjs`、`evidence-cross-scope.mjs`、`evidence-preview-revalidation.mjs`、`proposal-ledger-digest.mjs`、`replay-show-consistency.mjs`、`replay-merged-stale.mjs` |
| **SPEC-25** | [统一 Effective Policy、继承与已准入视图](./spec-25-unified-effective-policy-and-admitted-view.zh-CN.md) | POLICY-001…010 | **P0/P1** | SPEC-21（拒绝留痕）；可与 SPEC-22/23 并行 | `team-policy.ts`、`team.ts`、`team-validate.ts`、`skill-trust.ts`、`skill-admission.ts`、`recall.ts`、`commands-skills.ts`、`mcp.ts`、`inspect-doctor.ts`、`inspect-audit.ts` | `policy-admitted-view.mjs`、`policy-inherited-skills.mjs`、`policy-local-rules.mjs`、`policy-audit-refusal.mjs`、`policy-detect-conflicts.mjs`、`policy-content-toctou.mjs` |
| **SPEC-26** | [撤销状态机与失效传播](./spec-26-revocation-state-machine-and-propagation.zh-CN.md) | REVOCATION-001…016 | **P1/P2** | SPEC-21、24、25 | `team.ts`、`team-policy.ts`、`export*.ts`、`skill-admission.ts`、`skill-trust.ts`、`inspect-doctor.ts`、`packages/registry/src/*`、`docs/team-git-repo.zh-CN.md`、`packages/skill/skills/nebis/references/team-provider.md` | `revocation-state-machine.mjs`、`revocation-user-scope.mjs`、`revocation-host-copies.mjs`、`revocation-pack-manifest.mjs`、`revocation-last-updated.mjs`、`revocation-snapshot.mjs`、`revocation-doctor-text.mjs` |
| **SPEC-27** | [Release Consistency Gate](./spec-27-release-consistency-gate.zh-CN.md) | RELEASE-001…012 | **P0/P1** | 无（可并行；v0.6.9 发布前必须完成） | `.github/workflows/release.yml`、`.github/scripts/release.mjs`、`.github/scripts/release.test.mjs`、`package.json`、`package-lock.json`、各包 `package.json`、`README*.md` 发布章节 | `release-gate.test.mjs`、`release-manifest.test.mjs`；扩展 `release.test.mjs`/`version-compatibility.mjs`/`smoke-wiring.mjs` |
| **SPEC-28** | [预览、文档与产品语义收口](./spec-28-preview-docs-and-product-semantics.zh-CN.md) | 交叉项：REPLAY-008/009、EVIDENCE-002/004/006、POLICY-007/008、REVOCATION-012/015、RELEASE-008/012、产品决策 | P2 | SPEC-22…27 | `assets-ui*.ts`、`inspect-status.ts`、`README*.md`、`docs/product/known-limitations.zh-CN.md`、`docs/guides/replay-and-promotion.zh-CN.md`、`team-provider.md`、`docs/testing/version-compatibility.zh-CN.md` | `docs-sync.mjs`、`assets-ui.mjs`、新增/扩展文档守卫与 UI 断言 |

> 说明：SPEC-24 的 `EVIDENCE-007`（queue/run 本地信任边界）与 SPEC-22 的 run-ledger 校验、SPEC-25 的 user scope 决策有交叉；在 Spec 中按“归属主 Spec + 交叉引用”处理，避免重复实现。SPEC-28 不重新实现功能，只收口预览/文本/文档/产品决策，且必须在行为 Spec 完成后做。

---

## 3. 依赖与推进顺序

```text
SPEC-21（Ledger 事务基座）
   ├──> SPEC-22（Replay 完整性/输入绑定）
   │       └──> SPEC-23（Evaluator Contract/统计）
   │               └──> SPEC-24（Evidence Chain/Proposal 审计）──┐
   ├──> SPEC-25（统一 Policy/已准入视图）────────────────────────┼──> SPEC-26（撤销状态机/传播）
   │                                                               │
   └──> SPEC-27（Release Gate，可并行，v0.6.9 前必须完成）──────────┴──> SPEC-28（预览/文档/产品语义）
```

### 推荐推进顺序（一个 Spec 一次新会话）

1. **SPEC-21**（P0 基座；先修事务/Ledger 失败/恢复/checkpoint）。
2. **SPEC-22**（P0 Replay 完整性/输入摘要/选择历史）。
3. **SPEC-23**（P0 Evaluator Contract + 统计）。
4. **SPEC-24**（P1 Evidence Chain/Proposal 审计/show 一致性）。
5. **SPEC-25**（P0/P1 统一 Policy/继承/已准入视图）。
6. **SPEC-26**（P1/P2 撤销状态机/传播）。
7. **SPEC-27**（P0/P1 Release Gate；可与 1–6 并行，但 v0.6.9 发布前必须完成）。
8. **SPEC-28**（P2 预览/文档/产品语义收口）。

> 允许 SPEC-27 与 SPEC-21…26 并行开发，但必须遵守“一个实现会话只写一个 Spec 的写范围”；若同时进行，进度账本分别记录，code review 也分别进行。

---

## 4. 每个 Spec 的统一结构

每份 `docs/spec-2x-*.zh-CN.md` 必须包含：

1. **头部**：编号、状态、优先级、依赖、基线、审计问题映射。
2. **背景与问题**：引用审计报告中的具体编号/文件行号/证据等级；不重复全文，但足以让实现会话不读审计报告也能做对。
3. **目标与非目标**：明确本 Spec 做什么、不做什么（尤其不把设计边界当已解决）。
4. **设计**：数据模型/字段、纯函数/共享模块、调用链变化、兼容策略、错误码/原因码、并发/恢复/权限边界。
5. **实现清单**：按文件/函数列出改动点（不写完整补丁，但给足接口/行为）。
6. **测试计划**：新增测试文件 + 关键用例（引用 `audit-2026-12-29/ACCEPTANCE-TESTS.md` 的编号/断言）。
7. **验收标准**：可执行命令 + 预期；全量 `npm test`/`npm run typecheck` 要求。
8. **风险/回滚/未决产品决策**。
9. **评审检查表**：Standards 轴（仓库规范、离线边界、类型/测试/文档同步）与 Spec 轴（是否忠实实现本 Spec、验收证据是否真实）。

---

## 5. 新会话执行协议（每个 Spec 一次）

### 5.1 角色与会话边界

| 角色 | 会话 | 写入范围 | 职责 |
| --- | --- | --- | --- |
| **Lead（当前根会话）** | 本会话 | `docs/spec-plan-*`、`docs/audit-remediation-progress*`、最终汇总 | 拆分 Spec、维护依赖/进度、分派、审查门禁、合并结论；不直接改 Spec 代码 |
| **实现会话** | **每个 Spec 新开一个独立会话** | 仅该 Spec 的源码/测试/文档（按 Spec §5 清单） | 阅读 Spec 与相关审计报告；实现代码+测试；运行该 Spec 验收命令；提交实现报告（改动文件、测试结果、遗留问题） |
| **评审会话 A（Standards）** | 每个 Spec 新开一个独立空上下文会话 | 只读（不写代码） | 按仓库成文规范（AGENTS.md、RFC、既有 spec、测试隔离、离线边界、类型、文档同步）审查 diff |
| **评审会话 B（Spec）** | 每个 Spec 新开一个独立空上下文会话 | 只读 | 对照该 Spec 的验收标准与审计问题，验证实现是否忠实、是否有遗漏/过度声明/假通过 |
| **修复会话** | 可复用实现会话或新开修复会话 | 仅修复评审发现 | 修复 blocking 项；不扩展到其他 Spec；修复后交回评审 |

> **新会话**：每次使用全新的上下文（Agent Teams 的独立子会话或新的 DSH 会话），不得把上一个 Spec 的实现上下文带入下一个 Spec。当前环境的 `dsh headless` 需要单独 provider 凭证；若不可用，使用 Agent Teams 新上下文子会话，并在进度账本记录“会话类型/会话标识”。每个实现会话只允许写一个 Spec 的写范围，避免并行冲突。

### 5.2 单 Spec 流程（门禁）

```text
[Lead] 冻结 Spec 文档 + 依赖已满足
   ↓
[新会话：实现] 读 Spec + 审计证据 → 写失败测试 → 实现 → 跑验收 → 提交实现报告
   ↓
[新会话：评审 A Standards] + [新会话：评审 B Spec]（并行、只读）
   ↓
[Lead] 汇总评审：blocking / non-blocking / 产品决策
   ├─ blocking → [修复会话] 修复 → 重新评审（可只复评相关轴）→ 直到无 blocking
   └─ 无 blocking → 更新进度账本 + 允许开启下一个 Spec 新会话
```

**通过标准**：
- 该 Spec 的验收命令全部通过；`npm run build`、`npm run typecheck` 通过；相关旧测试不回归；全量 `npm test`（或至少与改动相关的套件 + 治理套件）通过；若全量有已知环境抖动（如 `eval-benchmarks` 并发负载），需记录隔离复跑证据，不能掩盖真实失败。
- 评审 A/B 均无 blocking 发现；non-blocking 项记录到进度账本/后续 Spec，不得静默忽略。
- 文档与实现同步；不得把设计边界写成已解决。
- 没有真实 `npm publish`/推 tag/改 GitHub 保护设置混入代码变更。

### 5.3 新会话启动提示词模板

```text
你是 nebis 审计修复 SPEC-2x 的【实现会话】（独立新会话）。
仓库根目录（本机 checkout 路径见本计划头部；基线/当前 HEAD 见 Spec 头部）。
必读：docs/spec-2x-<name>.zh-CN.md、audit-2026-12-29/SUMMARY.md（相关编号）、audit-2026-12-29/ACCEPTANCE-TESTS.md（相关用例）、audit-2026-12-29/audit-fix-plan.md（对应 WP）。
约束：
- 只实现 SPEC-2x 的写范围；不要修改其他 Spec 的源码/测试/文档；不要提交/发布。
- 先写/扩展失败测试，再改实现；所有测试用隔离临时目录与独立 HOME，清除 NEBIS_TEAM_DIR/NEBIS_REMOTE_DIR/NEBIS_REMOTE_PROVIDER/DSH_PROFILE_DIR。
- 完成后运行 Spec §7 的验收命令；报告：改动文件、新增/修改测试、实际命令与退出码/通过数、未解决问题、是否触碰产品决策。
- 不把 README 声明当 E3/E4；不伪造测试结果；不修改 audit-2026-12-29/ 既有证据（除非新增本 Spec 的复现脚本）。
```

评审会话启动提示词类似，要求只读、按 Standards/Spec 两轴、给出 blocking/non-blocking 与证据。

---

## 6. 进度账本

进度账本：[`docs/audit-remediation-progress.zh-CN.md`](./audit-remediation-progress.zh-CN.md)

字段：Spec、状态（待开发/开发中/待评审/评审中/已通过/阻塞）、实现会话标识/日期、评审会话标识/日期、评审结果、验收命令与结果、遗留项、下一个 Spec。Lead 在每个 Spec 评审完成后更新；实现/评审会话不得自行把状态改为“已通过”。

---

## 7. 产品/维护者决策清单（阻塞对应 Spec 前必须拍板）

| 决策点 | 推荐 | 影响 Spec | 未拍板时处理 |
| --- | --- | --- | --- |
| user scope 是否套团队策略/撤销 | 团队配置存在时，user scope export/pack 也走 Effective Policy/Admission（满足“所有 Export 入口立即拒绝”） | SPEC-25、SPEC-26 | 保持现有 SPEC-15/16 边界 + 文档明确风险；不得声称已满足“所有入口” |
| 同名新版本撤销语义 | 版本化 tombstone：旧版本/digest 持续失效，新版本可发布 | SPEC-26 | 保持 name-level + 文档说明；不得声称满足“同名新版本不继承旧撤销” |
| 运行中 Agent 撤销 | 文档明确“下次加载/新会话生效；运行中可能保留旧内容” | SPEC-26、SPEC-28 | 不加运行时拦截（超出当前离线内核范围） |
| legacy 回放卡/contract | 新 Evaluator Contract 为 L2 必需；旧卡只作 L1/legacy | SPEC-22、SPEC-23 | 拒绝 L2 或要求显式 `--force`/策略；不得静默 L2 |
| `--force` 与 evidence/团队 replay | 保留人工 override 并记录 `forced/overrode` | SPEC-24、SPEC-25 | 维持现状 + 文档；若要求不可 force 需新增级别 |
| v* 发布范围 | 更新 README 为“发布所有未发布的外围包，跳过历史已发布独立版本”（与当前行为一致）或只发 core + 同版本包 | SPEC-27、SPEC-28 | 按当前行为写文档；不得宣称“只发同版本包” |
| NPM_TOKEN 兜底 | 移除兜底，纯 OIDC；首次新包单独 bootstrap | SPEC-27 | 若保留，README/工作流显式标注并限制条件 |
| 外部 checkpoint | 提供 `ops ledger checkpoint` CLI + 公共 API，默认验签/拒绝 legacy | SPEC-21 | 保持库原语 + 文档不宣称可用工作流 |
| 现有审计期间的外部文档改动 | 以 HEAD `f963d30` 为准；不要回退其他会话改动 | 全部 | 实现前检查 `git status`；只改本 Spec 范围 |

---

## 8. 完成定义（整个计划）

整个审计修复计划完成需同时满足：

1. SPEC-21…SPEC-27 全部实现、验收命令通过、两轴评审通过；SPEC-28 文档/预览收口完成。
2. 进度账本显示每个 Spec 的实现会话/评审会话/验收结果/遗留项；无未解释的 blocking。
3. 全量 `npm test` 通过（或已知环境抖动有隔离复跑证据）；`npm run build`、`npm run typecheck` 通过；`node packages/cli/test/docs-sync.mjs` 通过。
4. README/README.zh-CN、known-limitations、replay 指南、team-provider、version-compatibility 与实现一致；不再把已披露边界写成已解决。
5. 没有把真实发布/推 tag/改 GitHub 保护设置混入代码变更；SPEC-27 的外部保护操作单独记录。
6. 所有审计问题（71 项）在进度账本中有归属/状态（已修复/已缓解/保持边界/延期并说明），不能遗漏。

---

## 9. 文档状态

| 文档 | 状态 | 说明 |
| --- | --- | --- |
| 本计划 | 已建立（2026-12-29） | 拆分与执行协议 |
| [SPEC-21](./spec-21-ledger-transaction-recovery.zh-CN.md) | **已通过**（2026-12-29） | P0 基座；两轴评审 0 blocking |
| [SPEC-22](./spec-22-replay-run-integrity-and-input-binding.zh-CN.md) | **已通过**（2026-12-29） | 两轴评审修复后通过；残余见进度账本 |
| [SPEC-23](./spec-23-evaluator-contract-and-replay-statistics.zh-CN.md) | **已通过**（2026-12-30） | 三轮两轴评审 0 blocking；残余见进度账本 |
| [SPEC-24](./spec-24-evidence-chain-and-proposal-audit.zh-CN.md) | **已通过**（2026-12-30） | 两轴复评 0 blocking；残余见进度账本 |
| [SPEC-25](./spec-25-unified-effective-policy-and-admitted-view.zh-CN.md) | **已通过**（2026-12-30） | 两轴复评 0 blocking；残余见进度账本 |
| [SPEC-26](./spec-26-revocation-state-machine-and-propagation.zh-CN.md) | **已通过**（2026-12-30） | 两轴复评 0 blocking；残余见进度账本 |
| [SPEC-27](./spec-27-release-consistency-gate.zh-CN.md) | **已通过**（2026-12-30） | 两轴评审 0 blocking；外部 GitHub 设置待维护者执行 |
| [SPEC-28](./spec-28-preview-docs-and-product-semantics.zh-CN.md) | **已通过**（2026-12-30） | 两轴复评 0 blocking；最终全量验证 `npm test` 退出 0（779/773 pass/6 skipped/0 fail） |
| [进度账本](./audit-remediation-progress.zh-CN.md) | 已建立 | Lead 维护 |
