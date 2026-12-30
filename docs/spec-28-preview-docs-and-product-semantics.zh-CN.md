# SPEC-28：预览、文档与产品语义收口

| 字段 | 内容 |
| --- | --- |
| **编号** | SPEC-28 |
| **状态** | **已通过**（2026-12-30；两轴复评 0 blocking，证据见 [进度账本](./audit-remediation-progress.zh-CN.md)） |
| **优先级** | P2（交叉收口；但文档过度声明/预览不一致属于发布前必须） |
| **依赖** | SPEC-22、23、24、25、26、27 |
| **基线** | 审计基线 `e5f200f`；当前 HEAD `f963d30` |
| **审计输入** | [SUMMARY.md](../audit-2026-12-29/SUMMARY.md) §6、[ACCEPTANCE-TESTS.md](../audit-2026-12-29/ACCEPTANCE-TESTS.md) P2、各专项报告 |
| **写范围** | `packages/cli/src/{assets-ui*,inspect-status,proposal,proposal-validate,doctor-diagnosis}.ts`（仅展示/文本收口，不重写行为）、`README.md`/`README.zh-CN.md`、`docs/product/known-limitations.zh-CN.md`、`docs/guides/replay-and-promotion.zh-CN.md`、`docs/team-git-repo.zh-CN.md`、`docs/testing/version-compatibility.zh-CN.md`、`packages/skill/skills/nebis/references/team-provider.md`、`docs/README.md`、`docs/spec-plan-2026-12-29-audit-remediation.zh-CN.md`/进度账本（仅状态） |

## 1. 背景与问题

行为 Spec 完成后，仍可能有：

- **预览/展示不一致**：`proposal show/list`、`assets-ui`、`inspect-status` 对 `verificationStatus`/`evidenceStatus`/`staleExports`/`ledgerReconciliation` 的展示与 accept/export 不一致（REPLAY-008/009、EVIDENCE-002/004/006、POLICY-008、REVOCATION-015）。
- **文档过度声明**：README/known-limitations/team-provider 中“空 Checker 无法检测”“本地哈希链”“静态扫描”“运行中 Agent 撤销”“user scope”“v* 范围”“NPM token”等口径需要与新实现一致；不能把已披露边界写成已解决。
- **产品决策未落文档**：user scope、同名新版本 tombstone、运行中 Agent、legacy 回放卡、`--force`、v* 范围、NPM_TOKEN 兜底、外部 checkpoint 工作流（见 [SPEC-PLAN](./spec-plan-2026-12-29-audit-remediation.zh-CN.md) §7）。
- **测试/文档同步**：`docs-sync.mjs`、`rfc-guards`、`smoke-wiring` 对 README/docs 的守卫需更新；`version-compatibility` 需与发布产物一致。

## 2. 目标与非目标

**目标**

1. 所有预览/文本/JSON/UI 使用与执行路径相同的投影函数，show/list/accept/explain/export/doctor 一致。
2. 更新 README/README.zh-CN、known-limitations、replay 指南、team-git-repo、team-provider、version-compatibility、docs 索引与进度账本，口径与 SPEC-21…27 实际行为一致；不夸大、不把边界写成已解决。
3. 记录产品决策结果；若某决策选择“保持边界”，在文档中明确“这是边界，不满足某验收项”，并在进度账本标注。
4. 文档/UI 测试通过；无过度声明/断链；不引入新顶层命令/新依赖。

**非目标**

- 不重新实现 Replay/Evidence/Policy/Revocation/Release 行为（由 SPEC-21…27 负责）；本 Spec 只做展示/文本/文档/测试守卫。
- 不改既有 RFC/已完成 SPEC 的契约（除非行为 Spec 明确需要，并同步引用）。

## 3. 设计

### 3.1 预览/UI 一致性

- `proposal show/list`：使用 SPEC-24 的 `verificationStatusOf(proposal, {replayRun})`、`evidenceStatus`、`riskNow`；`assets-ui-view.ts`/`inspect-status.ts` 复用同一投影；文本/JSON 显示 `superseded`/`runMissing`/`evidenceStatus`/`wouldRefuse`。
- `doctor`：文本/JSON/`problems`/退出码对 `staleExports`、`ledgerReconciliation`、`revocationUpdatedAt` 一致（SPEC-26/21）；`inspect-audit` 的 `hostExport` 拒绝结构化（SPEC-25）。
- `replay show/list`：显示 `runDigest`/完整性/`runMissing`/`verdictInconsistent`/`legacy`（SPEC-22）；不把 legacy/未验证显示为 L2。

### 3.2 文档同步

- **README/README.zh-CN**：
  - Replay：Evaluator Contract/receipt、runDigest/inputDigest、统计/顺序/隔离、legacy 卡；保留“不能证明真实收益/空 checker 需要 contract”的边界。
  - Evidence：snapshot/GC、evidenceStatus、proposal digest、本地 queue/run 明文边界。
  - Ledger：错误/恢复、doctor VALID journal、checkpoint CLI/外部锚定、本地链 ≠ 远程公证。
  - Policy：admitted view、继承、user scope 决策、本地规则不能降级。
  - Revocation：tombstone/同名新版本、user scope/host 副本/pack 自包含/last-updated、运行中 Agent 边界。
  - Release：v* 范围、release manifest、tag 保护、NPM token 兜底、历史 v0.6.4/v0.6.5/v0.6.3 记录。
- **docs/product/known-limitations.zh-CN.md**：集中更新上述边界；明确“哪些已缓解、哪些仍是边界、哪些未验证”。
- **docs/guides/replay-and-promotion.zh-CN.md**：Evaluator Contract、receipt、统计、selection ledger、L2/L3 边界。
- **packages/skill/skills/nebis/references/team-provider.md**：运行中 Agent/离线/同名版本/user scope 的准确措辞；移除 “agent stops seeing it” 无条件表述。
- **docs/team-git-repo.zh-CN.md**、`docs/testing/version-compatibility.zh-CN.md`、`docs/README.md`：策略/撤销/版本/索引。
- **docs/spec-plan-2026-12-29-audit-remediation.zh-CN.md** / 进度账本：状态与决策记录；不修改审计报告证据（audit-2026-12-29/ 仅由 Lead 维护）。

### 3.3 产品决策落账

- 将 SPEC-PLAN §7 的决策结果写入对应文档与进度账本；未拍板项明确标记“待拍板/保持边界”，不得静默按已满足处理。
- 若决策要求改行为（如 user scope gate、legacy 拒绝），应回到对应行为 Spec 实现并评审，不在 SPEC-28 里偷偷改行为。

### 3.4 测试/守卫

- `docs-sync.mjs`、`rfc-guards.mjs`、`smoke-wiring.mjs`、`version-compatibility.mjs` 保持通过；更新与新文档一致的断言；`assets-ui`/`panel`/`report` 测试覆盖新展示字段。
- 新增/扩展文档断言：README 不出现“立即撤销运行中 Agent”“静态扫描证明安全”“本地链防整链重写”“v* 只发同版本包”等过度声明（按实际决策）；`known-limitations` 列出关键边界。
- 进度账本检查：每个 Spec 有状态/会话/评审/验收证据。

## 4. 实现清单

| 文件 | 改动点 |
| --- | --- |
| `assets-ui-view.ts`/`inspect-status.ts`/`proposal.ts`/`proposal-validate.ts` | 统一投影/展示字段；不重写行为 |
| `inspect-doctor-text.ts`/`doctor-diagnosis.ts` | staleExports/ledgerReconciliation/revocationUpdatedAt 文本/诊断 |
| `README.md`/`README.zh-CN.md` | 上述口径更新；发布章节 |
| `docs/product/known-limitations.zh-CN.md` | 边界清单更新 |
| `docs/guides/replay-and-promotion.zh-CN.md` | Evaluator/统计/selection/边界 |
| `packages/skill/skills/nebis/references/team-provider.md` | 运行中 Agent/离线/同名版本/user scope |
| `docs/team-git-repo.zh-CN.md`/`docs/testing/version-compatibility.zh-CN.md`/`docs/README.md` | 策略/撤销/版本/索引 |
| `docs/audit-remediation-progress.zh-CN.md` | 进度/决策（Lead 维护） |
| 测试 | `docs-sync`/`rfc-guards`/`smoke-wiring`/`version-compatibility`/`assets-ui`/`panel`/`report` 扩展 |

## 5. 测试计划

- `node packages/cli/test/docs-sync.mjs`、`node packages/cli/test/rfc-guards.mjs`、`node packages/cli/test/smoke-wiring.mjs`、`node packages/cli/test/version-compatibility.mjs` 通过。
- `assets-ui.mjs`/`panel.mjs`/`report.mjs`：show/list/UI 显示 `superseded`/`runMissing`/`evidenceStatus`/`wouldRefuse`；不把 legacy/未验证显示为 L2。
- 文档断言：README/known-limitations/team-provider 关键措辞；无过度声明；断链检查。
- 进度账本：每个 Spec 状态/证据/评审记录完整。

## 6. 验收标准

```bash
node packages/cli/test/docs-sync.mjs
node packages/cli/test/rfc-guards.mjs
node packages/cli/test/smoke-wiring.mjs
node packages/cli/test/version-compatibility.mjs
node --test --test-reporter=tap packages/cli/test/assets-ui.mjs packages/cli/test/panel.mjs packages/cli/test/report.mjs
npm run build && npm run typecheck
```

**必须满足**：预览/UI/文本与执行路径一致；文档与 SPEC-21…27 实际行为一致；产品决策落账；无过度声明/断链；文档/UI 测试通过；审计证据未被修改。

## 7. 风险、回滚与未决决策

- **产品决策**：见 SPEC-PLAN §7；未拍板项不得写成已满足。
- **文档漂移**：审计期间已有其他会话的 README/docs 改动（HEAD `f963d30`）；执行前检查 `git status`，不要回退其他会话改动；本 Spec 只改自己范围。
- **回滚**：文档/展示改动独立 commit；不要与行为 Spec 混在一起。
- **外部操作**：无。

## 8. 评审检查表

**Standards 轴**：文档与实现一致；不夸大边界；无断链；测试守卫；不改审计证据；不新增顶层命令/依赖；不覆盖其他会话改动。

**Spec 轴**：预览/UI/文本一致；README/known-limitations/replay 指南/team-provider/version-compatibility 更新；产品决策落账；进度账本完整；验收命令真实执行。
