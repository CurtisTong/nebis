# SPEC-23：Evaluator Contract、断言回执与 Replay 统计模型

| 字段 | 内容 |
| --- | --- |
| **编号** | SPEC-23 |
| **状态** | **已通过**（2026-12-30；三轮独立两轴复评后 0 blocking） |
| **优先级** | **P0**（REPLAY-002）+ P1（REPLAY-004/005/006/007）+ P2（REPLAY-014） |
| **依赖** | SPEC-22（run 完整性、inputDigest、contract 基础、policy/新鲜度） |
| **基线** | 审计基线 `e5f200f`；当前 HEAD `f963d30` |
| **审计输入** | [report-replay.md](../audit-2026-12-29/report-replay.md) · [SUMMARY.md](../audit-2026-12-29/SUMMARY.md) · [audit-fix-plan.md](../audit-2026-12-29/audit-fix-plan.md) WP-03 · [ACCEPTANCE-TESTS.md](../audit-2026-12-29/ACCEPTANCE-TESTS.md) A-REPLAY-002 及 P1/P2 表 |
| **写范围** | `packages/cli/src/{replay-contract,replay-semantic,replay-stats,replay,replay-snapshot,risk-gates,risk-config,commands-replay}.ts`、`packages/cli/builtin/replay-tasks/`、对应测试/文档；不写 show/list（SPEC-24）与 runDigest/ledger（SPEC-22） |

## 1. 背景与问题

- **REPLAY-002（P0，README 已披露边界）**：无 Evaluator 断言契约；`contract` 可选，`evaluatorPath` 只哈希不绑定命令；空转 baseline 1/3 + candidate 恒成功（不读 artifact）可 low-risk accept 为 L2（E4 `probe.mjs`/`probe-stale.mjs`）。纯两侧同命令空 checker 会被同命令/`candidate-unbound` 挡住，但不足以满足“空 Checker 必须失败 / 恒 0 Checker 必须识别为无效评估器”。
- **REPLAY-004（P1）**：semantic binary 0/3→3/3 被 `baselineUnscored` 拒绝；semantic ratio 确定性 `se=0` 的 improved 被 `replay-noise-floor-not-measured(sigma=0)` 拒绝（E4）。
- **REPLAY-005（P1）**：exit 全过规则零效应假阳性最高约 25%（n=3 p=0.8 约 24.99%）；无最小效应量；首次 run 即可 low-risk accept（E4 模拟）。
- **REPLAY-006（P1）**：固定 B→C 顺序 + 共享工作区；baseline 写 `warm`、candidate 只检查 `warm` 即可制造 improved（E4）。
- **REPLAY-007（P1）**：n=3 的 2×SE 单侧假阳性 5.67%（名义 2.5%）；无自由度/异常值处理；离群点可掩盖真实差异（E4 模拟）。
- **REPLAY-014（P2）**：非 artifact-stdin 的真实 0/3→3/3 exit 卡被当“baseline 未测量”拒绝；内置 `rt-example-exit.json` 加 artifact 后同样被拒且未说明（E4）。

已缓解/不能破坏：semantic 空约束被 `validateSemanticScore` 拒绝（E3）；已声明 contract 的 post-run 篡改可抓（E3/E4）；artifact-stdin 绑定；Docker 参数/路径安全；超时拒绝。

## 2. 目标与非目标

**目标**

1. 引入 Evaluator Contract：`assertions`/`minAssertions`/`rejectEmptyAssertions`/`evaluatorDigest`/`inputDigest`/`receipt`；L2 必须由有效 contract + 断言回执支撑；空 assertions/无回执/恒 0/恒成功但无断言 → 明确无效评估器错误。
2. 把“checker 退出码差异”与“目标行为断言”区分；空转 baseline 不能通过 L2。
3. 修复 semantic binary/ratio 与 gate 判定不一致。
4. exit/number 统计：降低零效应假阳性，处理小样本/离群点/非独立样本；顺序随机化/样本隔离；保留可解释的判定与警告。
5. 非 artifact-stdin 的真实 0/3→3/3 exit 卡在有效回执下可通过；内置示例/文档同步。

**非目标**

- 不保证 checker 语义正确/无 prompt injection；Evaluator Contract 证明“有断言、有回执、输入绑定”，不证明业务断言选得对（README 边界保留）。
- 不实现完整 AB 实验/真实 L3；不引入模型/embedding/网络。
- 不修改 show/list 展示（SPEC-24）；不修改 run 文件/ledger 完整性（SPEC-22）。

## 3. 设计

### 3.1 Evaluator Contract schema（REPLAY-002）

扩展 `ReplayContractSpec`：

```ts
interface ReplayContractSpec {
  evaluatorPath?: string
  evaluatorVersion?: string
  evaluatorDigest?: string
  inputDigest?: string
  fixturePaths?: string[]
  assertions?: Array<{ id: string; description: string; required?: boolean }>
  minAssertions?: number
  rejectEmptyAssertions?: boolean
  receipt?: { format: 'nebis-evaluator-receipt/v1'; required?: boolean }
  mode?: 'independent' | 'self-reported' | 'legacy'
  executionScope?: 'both' | 'candidate-only'
}
```

- 校验：`assertions` 非空 id/description、去重、上限（如 64）；`minAssertions` 非负整数且 ≤ assertions 长度；`rejectEmptyAssertions` 默认 true（L2 契约）；`evaluatorDigest` 由内核从 evaluatorPath 计算（用户提供必须匹配）；未知键拒绝（F-01 后允许键集合 additive 扩展 `mode`/`executionScope`，其余未知键仍拒绝）。
- **F-01 独立评估器证据级别（2026-12-31 追加）**：
  - `mode` 可选 `independent` / `self-reported` / `legacy`；显式 `mode: "independent"` 且无 `evaluatorPath` 在任务校验阶段拒绝。`executionScope` 可选 `both`（默认）或 `candidate-only`（仅候选侧执行评估器；baseline 未测仍按 `replay-baseline-unmeasured` 处理）。
  - `evidenceLevel` 推导：`legacyEvaluator` 为 `legacy`；无 `evaluatorPath` 或 `mode: "self-reported"` 为 `self-reported`；仅当 `evaluatorPath` 存在、内核无 shell 直接执行经契约摘要校验的 evaluator 快照（`snapshotVerified`）且每个预期样本 `kernelExecuted` 时为 `independent`。
  - run 的 `evaluator` 记录 `evidenceLevel`/`mode`/`executionScope`/`hasEvaluatorPath`/`kernelExecuted`/`snapshotVerified`/`evaluatorSnapshotDigest`，逐样本记录 `kernelExecuted`；`replay show` 投影同名字段。
  - 无 `evaluatorPath` 的命令自报回执仍解析以作诊断，但 `ok:false`、原因 `replay-evaluator-self-reported`，`passesGate`/`classify`/`replayVerificationOf` 拒绝为 L2（`REPLAY_ALLOW_LEGACY_EVALUATOR` 也不能放行，因为不是 legacy）。
  - **兼容性（fail-closed）**：历史 run 记录缺少 `evidenceLevel` 或 `kernelExecuted: true` 时，不静默升级为 `independent`，按 `self-reported` 拒绝 L2（需重跑）；旧的 legacy run（`legacy: true` 且记录 `legacyAllowed`）仍按既有 legacy 规则。
- 兼容：旧卡片无 assertions → `legacyEvaluator`（`replay run` 可执行，但 L2 闸门拒绝 `replay-evaluator-contract-missing`；默认关闭 `allowLegacyEvaluator`；如允许需显式策略 + 记录 overrode）。更新 `replay --examples`/docs 为带 assertions/receipt 的卡片。
- 回执协议：evaluator 输出一行 JSON（stdout 最后一行或 `NEBIS_EVALUATOR_RECEIPT` 文件）：

```json
{"schema":"nebis-evaluator-receipt/v1","evaluatorDigest":"...","inputDigest":"...","total":3,"failed":1,"assertions":[{"id":"a","passed":true},{"id":"b","passed":true},{"id":"c","passed":false}]}
```

  - `total === 0` 且 `rejectEmptyAssertions` → `replay-empty-assertions`；
  - `total < minAssertions` → `replay-min-assertions`；
  - `assertions` 中 required 未出现/失败 → `replay-required-assertion-failed`；
  - `evaluatorDigest`/`inputDigest` 与记录不符 → `replay-evaluator-unbound`/`replay-input-changed`；
  - 无回执/无法解析 → `replay-evaluator-invalid`（恒返回 0/恒成功无有效回执同样拒绝）。
- `passesGate`/`hydrateReplay` 使用回执与 assertions；L2 必须满足 contract/receipt；`verdict` 仍由 exit/score 计算。

### 3.2 统计模型（REPLAY-004/005/007/014）

- **exit/binary semantic**：将“候选全过 + 基线未全过”改为统计判定：对候选 vs 基线通过率做单侧 Fisher 精确检验（α=0.05）或预注册最小通过率差 + 最小 n；保留 artifact-stdin/Evaluator 回执作为“基线确实执行”的证据。`isBaselineUnscored` 对 exit/binary semantic 区分“命令执行了但失败（0 分）”与“未运行/超时/无回执”；后者才 unscored（修复 REPLAY-014 误拒）。`exitVerdict` 仍作为 verdict 计算，但 gate 使用更严格统计判定；`minPassDelta` 可配置。**决策（解决 REPLAY-004 与 REPLAY-005 的冲突）**：`0/3 -> 3/3` 的 Fisher p 恰为 0.05，默认通过；`1/3 -> 3/3` 的 p=0.2，verdict 仍为 `improved`，但默认 gate 以 `replay-not-significant(p=0.2000, alpha=0.05)` 拒绝，只有卡片 `min_pass_delta` 或配置 `REPLAY_MIN_PASS_DELTA` 在运行前预注册才通过（不能用“1/3→3/3 必过”与“零效应假阳性 ≤5%”同时成立）。`REPLAY_ALPHA` 校验 `> 0` 且 `≤ 0.05`；run 记录 `test`（`alpha`/`pValue`/`significant`/`minPassDelta`），gate/show/classify 一律按 run 记录的参数重算，之后修改配置不能放宽已记录的判定。
- **number/ratio semantic**：用 Welch t 临界值（按 df）或置换检验替代固定 2×SE；n<5 警告或要求（策略可配）；增加稳健统计（median/MAD/trimmed mean）与离群点敏感性分析；报告 p/CI；`min_effect` 继续生效；确定性 `se=0` 的 ratio 在明确 `min_effect` 下允许通过（修复 REPLAY-004），无 min_effect 则拒绝。
- **semantic 一致性**：`verificationStatusOf`/`replayVerificationOf`/`passesGate` 共用同一判定；binary semantic 与 exit 同规则；ratio semantic 与 number 同规则。
- **警告/记录**：`few-samples`、`outlier`、`state-contaminated`、`baseline-unscored` 原因；gate 与展示可读。

### 3.3 顺序与状态隔离（REPLAY-006）

- 每个样本对随机选择 B→C 或 C→B（记录 `orderSeed`，可复现）；或 ABBA 平衡；`runOrder` 真实记录。
- 每样本独立工作区：优先 Docker `snapshot`/`ro`；本地路径在 `REPLAY_SAMPLE_ISOLATION`（或团队策略）开启时复制临时副本；至少检测每个样本前后工作区摘要（`workdirDigest`）并记录 `stateChanged`，baseline 写状态/缓存时标记 `replay-state-contaminated`（high/拒绝统计卡）。
- 测试：baseline 写 marker、candidate 读 marker → 拒绝/标记；随机化/独立副本后结果不翻转；`runOrder` 平衡；Docker snapshot 旧测试不回归。

### 3.4 内置示例与文档（REPLAY-014）

- 更新 `packages/cli/builtin/replay-tasks/rt-example-exit.json`（或新增带 contract/receipt 的示例）与 `replay --examples` 文案：明确非 stdin 0/3→3/3 需要有效回执/Evaluator Contract；artifact-stdin 仍推荐。
- `docs/guides/replay-and-promotion.zh-CN.md`、README 的 Replay 章节更新：Evaluator Contract、receipt、统计、顺序/隔离、L2 边界；保留“无法检测空洞 checker”到“需要 contract/回执”的新口径。

## 4. 实现清单

| 文件 | 改动点 |
| --- | --- |
| `replay-contract.ts` | contract schema/校验、receipt 解析、evaluatorDigest/inputDigest、assertions |
| `replay-semantic.ts` | semantic 与 gate 统一、ratio/binary 判定钩子 |
| `replay-stats.ts` | Fisher/t/置换/稳健统计、`minPassDelta`、outlier 警告 |
| `replay.ts` | 回执收集/校验、orderSeed/随机顺序、样本隔离/workdirDigest、verdict 与 gate 一致性 |
| `replay-snapshot.ts` | 本地样本隔离（如启用）/快照复用 |
| `risk-gates.ts` / `risk-config.ts` | contract/receipt/统计/隔离 gate 条件；新配置项 |
| `commands-replay.ts` | `--examples`/help/运行输出、新字段 |
| `packages/cli/builtin/replay-tasks/` | 示例卡更新 |
| 文档 | `docs/guides/replay-and-promotion.zh-CN.md`、README/README.zh-CN、known-limitations |
| 测试 | 新增 6 个文件（见 §5）；扩展 `replay-semantic`/`replay-measurement`/`replay-isolation`/`knowledge-lifecycle` |

## 5. 测试计划

- `replay-evaluator-contract.mjs`：空 checker（candidate true、baseline 1/3）→ `replay-empty-assertions`；恒 0 checker → `replay-evaluator-invalid`；无回执/缺 required → 拒绝；真实 checker 带 `minAssertions:1` 与回执 → 通过；`evaluatorPath` 未执行 → 拒绝。
- `replay-verdict-stats.mjs`：同分布 p=0.8/n=3 模拟 improved ≤5%；真实 0/3→3/3 通过；`minPassDelta` 生效；首次 run 不因假阳性低风险。
- `replay-stats-robust.mjs`：n=3 零效应 ≤5%；`[10,10,10]` vs `[10,10,100]` 不误判 improved 且记录 outlier；稳定提升按策略通过。
- `replay-order-independence.mjs`：baseline 写 marker、candidate 读 marker → 拒绝/标记；随机化/独立副本后结果不翻转；`runOrder` 平衡。
- `replay-semantic-gate.mjs`：binary semantic 0/3→3/3 默认通过；1/3→3/3 verdict=improved，默认 gate 拒绝（p=0.2），预注册 `min_pass_delta` 后通过；ratio 1/3→3/3 + `min_effect` 通过；ratio se=0 无 `min_effect` 按策略拒绝；show/accept 一致（show 由 SPEC-24 收口）；gate 按 run 记录参数判定，之后改 `REPLAY_ALPHA`/`REPLAY_MIN_PASS_DELTA` 不改变结果。
- `replay-exit-baseline.mjs`：非 stdin 0/3→3/3 + 有效回执 → 通过；spawn error/超时/无回执 → baselineUnscored 拒绝；内置示例/文档更新。
- 扩展：`replay-semantic.mjs`、`replay-measurement.mjs`、`replay-isolation.mjs`、`knowledge-lifecycle.mjs`、`verification-contract.mjs`。

## 6. 验收标准

```bash
node --test --test-reporter=tap \
  packages/cli/test/replay-evaluator-contract.mjs \
  packages/cli/test/replay-verdict-stats.mjs \
  packages/cli/test/replay-stats-robust.mjs \
  packages/cli/test/replay-order-independence.mjs \
  packages/cli/test/replay-semantic-gate.mjs \
  packages/cli/test/replay-exit-baseline.mjs
node --test --test-reporter=tap \
  packages/cli/test/replay-semantic.mjs \
  packages/cli/test/replay-measurement.mjs \
  packages/cli/test/replay-isolation.mjs \
  packages/cli/test/knowledge-lifecycle.mjs
npm run build && npm run typecheck
```

**必须满足**：A-REPLAY-002 通过；空/恒 0/无回执 checker 被拒绝；真实 checker 通过；semantic binary/ratio 与 gate 一致（`0/3→3/3` 默认通过；`1/3→3/3` 默认按 Fisher p=0.2 拒绝、预注册 `min_pass_delta` 后通过；该产品决策见 §3.2）；零效应假阳性 ≤5%（按选定检验）；样本顺序/状态污染被检测/阻止；非 stdin 0/3→3/3 在有效回执下通过；示例/文档同步；旧卡不静默 L2。

## 7. 风险、回滚与未决决策

- **产品决策**：legacy 回放卡默认不允许保留 L2（`REPLAY_ALLOW_LEGACY_EVALUATOR=false`）；`--force` 可越过 evaluator 契约类 gate 原因，但必须在合并记录中写明 `overrode: ["gate:<reason>"]`（`proposal accept --force` 已记录；`critical` 规则仍不可 force）；`1/3→3/3` 的默认拒绝与预注册放行见 §3.2。
- **兼容性**：新 contract 字段 additive；旧卡无 assertions → legacy；旧 run 无 receipt 仍可 `replay show` 但不得 L2；`evaluatorPath` 必须被命令执行可能要求改卡，需文档迁移指引。
- **统计**：Fisher/t/置换的选择需在 Spec 中固定并测试；不要只加 warning 不改判定（REPLAY-005 要求降低假阳性）。
- **回滚**：与 SPEC-22 的 runDigest/ledger 字段分开 commit；不要与 SPEC-24 的 show/list 混在一起。
- **外部操作**：无。

## 8. 评审检查表

**Standards 轴**：离线/零依赖；无模型/网络；测试隔离；TypeScript；文档同步；不破坏 Docker/路径安全；不把“断言正确性”过度声明为安全证明。

**Spec 轴**：REPLAY-002/004/005/006/007/014 逐项覆盖；空/恒 0 checker 的 E4 证据；Evaluator Contract/回执字段与错误码；统计检验/顺序/隔离；semantic 一致性；内置示例；验收命令真实执行。
