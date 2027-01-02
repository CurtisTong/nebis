# Replay、验证等级与 Promotion 指南

| 字段 | 内容 |
| --- | --- |
| **所属计划** | [P1-05 Replay 与三级验证契约](../plan-2026-12-26-product-capability-remediation.zh-CN.md) |
| **状态** | 已实现（2026-12-28）；L3 契约已定义，当前仓库没有真实外部效果评估结果 |
| **相关文档** | [SPEC-19（已归档）](../archive/spec-19-unified-knowledge-state-projection.zh-CN.md) · [SPEC-11 Promotion](../spec-11-cross-project-promotion-and-conflict-resolution.zh-CN.md) · [SPEC-12 离线基准](../spec-12-offline-knowledge-effect-benchmarks.zh-CN.md) · [首次使用闭环](./first-value.zh-CN.md) |

> **这份文档不证明什么**：验证等级只说明“有多少可核验的证据、能证明到哪一步”。L1 不代表执行过检查或带来效果；L2 不代表真实任务一定受益；L3 也不代表内容普遍正确、安全或适用于所有项目。`Verified` / `Active` / 被 Recall 命中各自的边界见 [SPEC-19 §5](../archive/spec-19-unified-knowledge-state-projection.zh-CN.md#5-关键边界verified--active--recall-命中各自不代表什么)。

## 这份文档解决什么

nebis 里同时存在几套容易混淆的“等级/档位”：

1. **生命周期状态**（`Captured` / `Proposed` / `Active` / `Expiring` / `Paused` / `Archived` / `Revoked`）——记录处于什么阶段；
2. **验证等级 L1 / L2 / L3**——一条验证声明最多能证明到什么程度；
3. **闸门/证据档位 T0–T3**——提案或晋级来源被什么证据档位检查；
4. **其他同名 `tier`**——宿主能力层级（`H0`/`H0*`/`H1`，JSON `tier` 旧别名 `T0`/`T0*`/`T1`）与技能加载层级（`core`/`domain`/`case`）。

本文档把第 2、3 类分开定义，并说明 Replay 与 Promotion 的输出字段、基线对照流程和可复现步骤。**T2 不是 L2，T3 也不是 L3**；这是 P1-05 最需要消除的误读。

## 四个容易混淆的“层级/档位”

| 概念 | 取值 | 回答的问题 | 出现位置 |
| --- | --- | --- | --- |
| 生命周期状态 | `Captured` / `Proposed` / `Active` / `Expiring` / `Paused` / `Archived` / `Revoked` | 这条知识/提案现在处于什么阶段？ | `knowledgeState.state`；`status --json` 的 `knowledgeStates` |
| **验证等级** | `L1` / `L2` / `L3`（另有 `unverified` / `not-applicable`） | 这条验证声明**最多能证明到什么程度**？ | `knowledgeState.verification.level`、`verificationStatus.verificationLevel`、`replay run` 的 `verification.level` |
| **闸门/证据档位** | `T0` / `T1` / `T2` / `T3` | 提案/晋级来源按什么**证据档位**被检查？ | `promote` / Registry `promotions[].verificationTier`；`SKILL.md` 的 T0–T3 表 |
| 其他 `tier` | 宿主能力 `H0`/`H0*`/`H1`（JSON `tier` 旧别名 `T0`/`T0*`/`T1`）；技能加载 `core`/`domain`/`case` | 宿主能做什么？技能是否常驻链接？ | README “Capability tiers”；`nebis skills` 的 `tiers` |

这些字段可以同时出现，但**不能互相替代**：一条 `Active` 知识可以是 `L1`、`L2`、`unverified` 或 `not-applicable`；一个 `T3` 回放来源最多对应 `L2` 行为验证，不会自动成为 `L3` 效果证明。

## 验证等级：L1 结构 / L2 行为 / L3 效果

| 等级 | 名称 | 证明什么 | 证据（可追溯字段） | 不证明什么 |
| --- | --- | --- | --- | --- |
| **L1** | 结构（structural） | 验证材料存在：非空且不同的 `beforeAfter` 例子，或已引用的 `evidence[]` | `verificationStatus.evidence.kind = "before-after"`（含 `distinct`）或 `"observed-evidence"`（含 `count`） | 没有执行过检查；不代表行为正确或带来效果 |
| **L2** | 行为（behavioral） | 在**指定任务卡/脚本**上，候选通过了内核记录的回放；Evaluator Contract 提供断言与回执 | `evidence.kind = "replay"`，含 `runId`、`taskId`、`verdict`、`candidateHash`、`taskHash` | 不代表通用效果、真实任务收益；契约证明“有断言、有回执、输入绑定”，不证明断言选得对，也无法发现声明了断言且回执一致的空转 checker |
| **L3** | 效果（effect） | 在记录的基线/对照评估与任务集上，测到了结果变化 | `evidence.kind = "effect-benchmark"`：外部 driver、`causalValidity: "external-driver"`、`heldOut: true`、任务/运行次数、off/on 结果 | 不代表内容普遍正确、安全或适用于未记录的任务 |

**边界口径**（`boundary` 字段会随验证对象输出）：

- `L1`：`L1 structural material only; not behavioral or effect proof`
- `L2`：`L2 behavioral evidence on the specified task card/script; not general effect proof`
- `L3`：`L3 effect evidence from a recorded baseline/control evaluation; not universal correctness`

### L1 结构验证

- 技能提案声明 `verification: "before-after"`，且 `beforeAfter.before` / `beforeAfter.after` 非空（闸门还要求两段不同）时，`verificationStatusOf` 返回 `status: "unverified-before-after"`、`level: "structural"`、`verificationLevel: "L1"`、`verified: false`。
- 记忆提案带非空 `evidence[]` 时，返回 `status: "unverified-evidence-only"`、`verificationLevel: "L1"`、`verified: false`；**空 `evidence[]` 不再标为 L1**，而是 `unverified` / `evidence.kind: "none"`。
- 上述 L1 只在引用的观测仍能在保留队列中解析（`evidenceStatus: "complete"`）时成立。`proposal show` / `list` / `knowledge` 会按当前队列重算 `evidenceStatus`（`complete` / `incomplete` / `pruned-by-retention` / `missing` / `unverifiable`）；一旦观测被删除或被保留期清理，验证等级降为 `unverified`，标签为 `unverified (evidence unavailable)`，不再声称 “observed evidence only”。`propose` 固化的 `evidenceSnapshot` / `evidenceDigest` 保留当时观测的来源、项目、队列日与行摘要，`gc` 对 pending 引用所在队列日做 pin，对 merged 清理前写入 `gc:queue-pruned`。
- `proposal show` 文本仍显示 `verification status: unverified (before-after only; no check script)`；JSON 里 `knowledgeState.verification.level` 为 `L1`。
- L1 的 `verified` 永远是 `false`：`beforeAfter` 只是提案方写的两段材料，没有被执行过。

### L2 行为验证

- 技能提案引用 `replay.runId`，并且该运行满足：`verdict === "improved"`、`candidateHash === sha256(patch.after)`、任务卡未变、contract 哈希未变、闸门通过等条件时，`verificationStatusOf` 返回 `status: "verified-replay"`、`level: "behavioral"`、`verificationLevel: "L2"`、`verified: true`。
- L2 还要求**独立且由内核直接执行的 Evaluator Contract**：`contract.assertions` 非空、必须声明 `contract.evaluatorPath` 且内核直接启动经摘要校验的 evaluator 快照（无 shell）、evaluator 产出有效回执（`nebis-evaluator-receipt/v1`），且 `evaluatorDigest`/`inputDigest` 与记录一致；没有 `evaluatorPath` 的命令自报回执只作诊断，L2 拒绝为 `replay-evaluator-self-reported`；同时通过统计闸门（见下文）。
- 证据指针：`evidence: { kind: "replay", runId, taskId, verdict, candidateHash, taskHash }`。
- `proposal show` 文本显示 `verification L2 (verified)`；`knowledgeState.verification.level` 为 `L2`。
- 任何 replay 失败/过期/被选中/任务卡变更，都会让 `verified` 回到 `false`，等级降为 `unverified`（不会保留 L2）。
- `proposal show` / `list` 会重新读取完整 replay run 并重算 `stale` / `taskChanged` / `contractChanged` / `candidateVerified` / `verdict`，与 `accept` 使用同一判定；merged 的 `liveState` / `liveHash` 与 `afterHash` 不一致时显示 `superseded` / `verified: false`。run 文件缺失时不会静默退回 before-after，而是 `replay-run-missing`，需要人工 `--force` 并记录 `forced` / `overrode`。`proposal verify <id>` 与 `audit` 会按账本重算 `proposalDigest`，发现决策后的提案文件改写。
- `replay run` / `replay show` / `replay list --json` 的 `verification` overlay 同样只对 `verdict === "improved"`、Evaluator Contract 有效、统计显著且非 `baselineUnscored` 的 run 标 `L2`；`tie` / `regressed` / 契约缺失 / 统计不显著标 `unverified`，`evidence` 仍指向该 run 与 verdict。

### L3 效果验证

- 当前 CLI 的提案路径**不会**返回 `verified-effect`；`projectVerification` 只为将来/基准报告预留 `L3` 映射。
- L3 只能来自记录的基线/对照评估：外部独立 driver、声明为 held-out 的任务集、至少 3 次运行/任务、off（基线/对照）与 on（处理）结果齐全；`classifyEffectEvidence` 才返回 `level: "L3"`。
- `mock` 或 `--simulate-agent` 驱动永远是 `not-claimed (mock-non-causal)`；未声明 held-out 或运行次数不足会返回其他 `not-claimed` 原因。
- 本仓库目前**没有**记录在案的 L3 结果；任何文档/报告都不得把 mock 基准写成 L3 效果证明。

### unverified / not-applicable

- `unverified`：没有可用的验证材料或回放未通过闸门；`evidence.kind` 可能是 `none`，或指向失败的 `replay`。
- `not-applicable`：`retire` 等不需要验证等级的提案；`verified` 为 `true` 只表示“不适用验证”，不是“已验证”。

## 闸门与证据档位：T0–T3

| 档位 | 含义 | 证据要求 | 对应证明能力 |
| --- | --- | --- | --- |
| **T0** | 无机器可核验证据 | 人工直录/导入，或没有匹配的提案/证据 | `unverified`（或仅说明来源，不是 L 等级） |
| **T1** | 会话观测证据 | 引用了内核观测到的 `evidence[]`（S1/S2） | 最多 **L1** 材料 |
| **T2** | 前后对比 | 非空且不同的 `beforeAfter` 例子（`SKILL_VERIFICATION: "before-after"`，默认） | **L1** 结构材料 |
| **T3** | 脚本回放 | 内核写入的 `replay run`，绑定候选正文与任务卡（`SKILL_VERIFICATION: "replay"` 或命中 `SKILL_VERIFICATION_RULES`） | **L2** 指定任务上的行为验证 |

- **T2 ≠ L2**：T2 的 `beforeAfter` 没有执行过，只对应 L1。
- **T3 ≠ L3**：T3 回放只对应 L2 行为验证；L3 需要独立的基线/对照效果评估，目前没有闸门档位。
- `T0–T3` 出现在：`SKILL.md` 的分层核验表、`promote` / Registry `promotions[].verificationTier`、`recall --json` 的 `details.provenance.review.verificationTier`（来自记忆条目的 `verificationTier` 字段）。
- `SKILL_VERIFICATION` / `SKILL_VERIFICATION_RULES` 的 `"before-after"` / `"replay"` 是闸门要求（T2/T3），不是 L 等级。

## Replay：任务卡、对照与结果

### 任务卡

任务卡位于 `.nebis/replay/tasks/<id>.json`；`nebis replay --examples` 可打印起步模板（不落盘）。核心字段：

| 字段 | 说明 |
| --- | --- |
| `id` / `target` | 任务 id（与文件名一致）/ 被测技能名 |
| `runs` | 每侧运行次数，3–10，默认 3 |
| `score` | `exit`（默认）/ `number` / `semantic`；`number` 可用 `min_effect` |
| `baseline.cmd` | **基线/对照组**命令 |
| `candidate.cmd` / `candidate.artifact` | **候选/处理组**命令；`artifact` 指定被测正文（闸门要求绑定 `sha256(patch.after)`） |
| `input: "artifact-stdin"` | 把基线/候选正文分别从 stdin 送入同一命令，区分“真通过”和“缺文件” |
| `contract` | `fixturePaths` / `evaluatorPath` / `evaluatorVersion` 锁定输入；`assertions` / `minAssertions` / `rejectEmptyAssertions` / `receipt` 构成 Evaluator Contract；`mode`（`independent` / `self-reported` / `legacy`，显式 `independent` 需 `evaluatorPath`）与 `executionScope`（`both` 默认 / `candidate-only`）控制证据级别与评估范围；L2 必需独立内核执行（`evaluatorPath`） |
| `min_pass_delta` | 可选，预注册最小通过率差（仅 exit / semantic binary）；默认走单侧 Fisher 精确检验 |
| `executor` / `timeout_ms` / `env` / `env_allow` | 隔离执行器、超时与受限环境 |

### 运行与记录

`nebis replay run <task> --allow-unsafe-local --json`（本地显式；团队/CI 建议 Docker 隔离）会：

- 以**平衡随机顺序**运行 baseline 与 candidate 各 N 次：每对样本按记录的 `orderSeed` 随机选 B→C 或 C→B，`runOrder` 记录真实顺序，避免固定顺序/冷启动偏向一侧；
- 每个样本前后计算工作区摘要（`workdirDigest`），记录 `stateChanged`/`stateContaminated`；本地可设 `REPLAY_SAMPLE_ISOLATION: true` 为每个样本复制独立工作区，Docker 优先 `snapshot`/`ro`；
- 收集并校验 evaluator 回执：默认要求 `NEBIS_EVALUATOR_RECEIPT` 文件或 stdout 最后一行 JSON（schema `nebis-evaluator-receipt/v1`，含 `evaluatorDigest`/`inputDigest`/`total`/`failed`/`assertions`）；内核通过 `NEBIS_EVALUATOR_DIGEST` / `NEBIS_EVALUATOR_INPUT_DIGEST` 告知预期摘要；
- 记录逐次结果（`baseline.results[]` / `candidate.results[]`，含 `receipt`）、均值/σ、`delta`、`se`、`ci`、`verdict`、`passes`（exit 卡）、`evaluator`（断言/回执/失败原因）、`test`（Fisher 或 Welch t 的 p 值/显著性）、`robust`（median/MAD/trimmed mean）与 `outliers`；
- 记录 `taskHash`、`candidateHash`、`contract` 哈希、`environment`、`executor`、`evidence`（隔离等级）、`warnings`；
- 记录全量绑定字段：`runDigest`（整条 run 的 SHA-256，写入 `replay:run` ledger 行并在闸门交叉核对）、`taskDigest`、`candidateDigest`、`baselineDigest`、`inputDigestBefore`/`inputDigestAfter`（执行前后的 evaluator/fixture/artifact/task/cwd/env 值摘要；不一致记 `replay-input-changed-during-run`）；`taskHash`/`candidateHash`/`environmentHash` 等 12 位旧字段保留兼容；
- `replay:run` ledger 行同时记录 `runDigest`/`verdict`/`taskHash`/`candidateHash`/`targetHash`/`policyHash`/`definitionHash`；选择历史同时读取 run 文件与 ledger，删除旧 run 文件不会把 `attempt` 重置为 1；旧 run（无 `runDigest`）按 legacy 处理，不再静默作为 L2；
- 卡片缺失/不可读、run 归属其他项目、策略哈希漂移、run 超过 `REPLAY_MAX_RUN_AGE_DAYS` 或输入摘要变化，都会在 `propose`/`accept` 的闸门路径被标记/拒绝；`proposal show`/`proposal list` 与 `replay show`/`replay list` 已使用同一投影（`runDigest`/ledger/integrity/legacy/verdictInconsistent/runMissing；legacy 与不一致 verdict 不显示为 L2）；
- **落盘记录不包含** `verification` 字段；verification overlay 只在 `replay run` / `replay show` / `replay list` 输出时派生。仅 `verdict: "improved"`、Evaluator Contract/回执有效、统计显著且基线已测量（非 `baselineUnscored`）的 run 为 `L2`，其余为 `unverified`。

### Evaluator Contract、回执与统计（SPEC-23）

**契约字段**（`task.contract`）：

```json
{
  "evaluatorPath": "check.mjs",
  "assertions": [
    { "id": "candidate-behavior", "description": "candidate satisfies the declared behavior", "required": true }
  ],
  "minAssertions": 1,
  "rejectEmptyAssertions": true,
  "receipt": { "format": "nebis-evaluator-receipt/v1", "required": true },
  "mode": "independent",
  "executionScope": "both",
  "evaluatorDigest": "<optional 64-hex pin>",
  "inputDigest": "<optional 64-hex pin for the baseline evaluator input>"
}
```

**回执协议**：evaluator 写 `$NEBIS_EVALUATOR_RECEIPT` 文件（推荐，尤其 number / semantic / artifact-stdin）或在 exit 卡 stdout 最后一行打印 JSON：

```json
{"schema":"nebis-evaluator-receipt/v1","evaluatorDigest":"…","inputDigest":"…","total":3,"failed":1,"assertions":[{"id":"candidate-behavior","passed":true},{"id":"second","passed":true},{"id":"third","passed":false}]}
```

> 本地运行时 `NEBIS_EVALUATOR_RECEIPT` 是宿主临时文件路径；Docker 运行时它是工作区内的相对文件名（运行后由内核读取并删除，不进入 `workdirDigest`）。`ro` 挂载的容器无法写回执文件，exit 卡可把回执放在 stdout 最后一行；number/semantic 容器卡请使用 `snapshot`/`rw` 挂载的文件回执，避免 stdout 最后一行同时承载数字与回执。

- `total === 0` 且 `rejectEmptyAssertions` → `replay-empty-assertions`；`total < minAssertions` → `replay-min-assertions`；
- required 断言缺失，或样本声称成功但 required 断言失败 → `replay-required-assertion-failed`；
- 回执 `evaluatorDigest` 不匹配、声明了 `evaluatorPath` 却没有回执、或 evaluator 快照摘要/直接执行绑定失败 → `replay-evaluator-unbound`；`inputDigest` 不匹配 → `replay-input-changed`；无回执/无法解析/`assertions` 与 `total`/`failed` 不一致 → `replay-evaluator-invalid`；契约没有 `evaluatorPath`（或显式 `mode: "self-reported"`）→ `replay-evaluator-self-reported`（仅诊断，不能满足 L2）；
- 卡片没有 `assertions`/回执 → `replay-evaluator-contract-missing`。旧卡仍可 `replay run`/`show`，但默认不是 L2；只有运行前显式配置 `REPLAY_ALLOW_LEGACY_EVALUATOR: true`（run 记录 `evaluator.legacyAllowed`，之后修改配置不放宽已记录的判定）才按旧规则显示为 L2；`proposal accept --force` 可在合并时记录 `overrode` 放行，但 run 文件与 `replay show` 仍按记录显示 `unverified`（不伪造 L2）；
- 回执必须绑定 evaluator/输入摘要（`evaluatorDigest`/`inputDigest`）；声明 `evaluatorPath` 时内核校验 evaluator 快照摘要并在无 shell 条件下直接执行它，命令自报回执不能作为独立证据（`evidenceLevel: independent 的前提是 kernelExecuted 与 snapshotVerified`）。**边界**：契约证明有断言、有回执、输入绑定且评估器由内核直接执行，仍不证明断言本身选得对，也无法发现始终回显一致摘要/回执的空转 checker（README 的边界保留）。缺少记录 `evidenceLevel`/`kernelExecuted` 的历史 run 不按独立 L2 处理，需重跑。

**统计判定**（`test` 字段记录）：

- exit / binary semantic：单侧 **Fisher 精确检验**（默认 `REPLAY_ALPHA=0.05`）。`0/3 -> 3/3` 的 p 恰为 0.05，可通过；`1/3 -> 3/3` 的 p=0.2，默认拒绝；卡片 `min_pass_delta` 或配置 `REPLAY_MIN_PASS_DELTA` 可预注册最小通过率差放行（如 `0.5`）。零效应同分布 p=0.8/n=3 下，旧“全过”规则约 25% 误报，新闸门约 0.4%；
- number / ratio semantic：**Welch t**（Welch–Satterthwaite 自由度）替代固定 2×SE；记录 median/MAD/trimmed mean、离群点（`outlier(...)` 警告）与 p 值/CI。n<5 仍记 `few-samples` 警告；确定性 `se=0` 的卡必须声明 `min_effect` 才算 improved，否则为 `tie`；
- 语义一致性：`verificationStatusOf` / `replayVerificationOf` / `passesGate` 使用同一 `test.significant` 判定（按 run 记录的 `alpha`/`minPassDelta` 从样本重算，之后修改 `REPLAY_ALPHA`/`REPLAY_MIN_PASS_DELTA` 不会把已拒绝的 run 变成 L2；`REPLAY_ALPHA` 只允许 `> 0` 且 `≤ 0.05`）；`replay-not-significant(p=…, alpha=…)` 与 `below-min-effect(delta=…, min=…)` 是统计拒绝的 gate 原因；
- 顺序/状态：`replay-state-contaminated` 拒绝共享工作区被样本改写的统计卡；`runOrder`/`orderSeed`/`workdirDigest` 可在 run 记录中复现与审计。

`replay run --json` / `replay show --json` / `replay list --json` 的 `verification` 叠加字段：

```json
{
  "level": "L2",
  "status": "behavioral",
  "scope": "task-card",
  "label": "L2 behavioral evidence on the specified task card (not L3 effect proof)",
  "boundary": "L2 behavioral evidence on the specified task card/script; not general effect proof",
  "evidence": {
    "kind": "replay-run",
    "runId": "r-...",
    "taskId": "rt-check",
    "verdict": "improved",
    "candidateHash": "...",
    "taskHash": "...",
    "runs": 3,
    "score": "exit",
    "isolation": "local"
  }
}
```

`evidence.isolation` 来自 run 的 `evidence.level`（`local` / `container` / `isolated`），是**隔离等级**，不是验证等级。`replay run` 文本会打印 `verification: L2 ... (not L3 effect proof)`（仅 `improved`）；`tie` / `regressed` 显示 `verification: unverified replay run ...`。`replay list` 行显示对应等级（`L2` 或 `unverified`）。

### 提案绑定与复现步骤

```bash
# 1. 看起步卡；把卡放到 .nebis/replay/tasks/<id>.json 并审查命令
nebis replay --examples

# 2. 运行（本地显式；生产/团队用 Docker 隔离配置）
nebis replay run rt-check --allow-unsafe-local --json

# 3. 查看记录与 verification overlay
nebis replay show <run-id> --json

# 4. 在提案中只引用 runId；由闸门重新绑定正文与任务卡
#    "replay": { "runId": "<run-id>" }
nebis propose --file proposal.json --json
nebis proposal show <proposal-id> --json
```

复现基线对照时，保留任务卡、检查脚本与 fixture；`taskHash` / `candidateHash` / contract 哈希变化会明确报告为 stale/changed，而不是静默复用旧结果。`proposal show --json` 的 `verificationStatus.evidence` 与 `knowledgeState.verification.evidence` 会指向 `runId`、`taskId`、`verdict`、`candidateHash`、`taskHash`，文本显示 `verification L2 (verified)`（仅在闸门通过时）。

## L3 效果验证：基线对照流程

### 当前状态

- `benchmarks/run-all.mjs` 默认且当前只使用 `driver: "mock"`；其 `causalValidity` 为 `mock-non-causal`，**不是 L3**。
- `benchmarks/eval-e2e.mjs` 报告新增 `heldOut` 与 `verification` 叠加字段：
  - mock / `--simulate-agent` → `not-claimed`，`reason: "mock-non-causal"`；
  - 外部 driver 但使用内置默认任务（包括把默认任务原样复制到其他路径）→ `not-claimed`，`reason: "tasks-not-marked-held-out"`；
  - 外部 driver、held-out 任务、每任务 ≥3 次运行且 off/on 结果齐全 → `L3`（`evidence.kind: "effect-benchmark"`）。
- `heldOut` 按**任务集内容**与默认任务比较，而不是只看 `--tasks` 路径；`off`/`on`/`counts` 必须含数值统计，空对象不能成为 L3。
- 本仓库没有已记录的 L3 结果；在真实外部评估落地前，不对外宣称 L3。

### 可复现的 mock 基线对照（不是 L3）

```bash
# 记录基线报告（mock，仅用于回归比较）
node benchmarks/run-all.mjs --json --out baseline.json

# 改动后对比基线；出现回归告警时退出码 1
node benchmarks/run-all.mjs --json --baseline baseline.json --fail-on-regression
```

这套流程可复现“同一套离线基准的前后差值”，但 `driver: "mock"` 始终是 `mock-non-causal`，不得写成 L3 效果证明。

### 真实效果评估（外部 driver + held-out）

```bash
node benchmarks/eval-e2e.mjs \
  --tasks benchmarks/e2e/holdout-tasks.json \
  --corpus benchmarks/e2e/holdout-corpus.json \
  --driver "<独立 agent/模型的命令>" \
  --runs 3 --json
```

L3 记录必须能回答：

| 记录项 | 要求 |
| --- | --- |
| **基线/对照（off）** | 关闭 nebis 的 off 运行结果（pass/fix 计数、逐任务样本） |
| **处理（on）** | 开启 nebis 的 on 运行结果 |
| **任务集** | held-out 任务清单（不能只用与语料一起构造的默认任务，原样复制默认任务到其他路径也不算）；`heldOut: true` |
| **结果** | `counts` / `abAttribution` / `knowledgeFixRate` / `regressionRate` 等；保留原始报告 |
| **driver** | 独立外部命令；记录命令本身（不要提交含密钥/本机路径的命令或报告） |
| **运行次数** | 每任务 ≥3 次；不足 3 次时 `verification` 为 `not-claimed` |
| **因果有效性** | `causalValidity: "external-driver"`；mock/模拟器为 `mock-non-causal` |

`eval-e2e` 的 `verification` 叠加字段在满足条件时返回 `level: "L3"`、`status: "verified-effect"`、`verified: true`、`boundary` 与 `evidence`（含 `driver`、`causalValidity`、`heldOut`、`tasks`、`runsPerTask`、`control`、`treatment`、`results`）。`run-all.mjs` 始终是 mock；其报告中的 `verification`（若包含）只能是 `not-claimed (mock-non-causal)`。

### 三臂任务效果评价（SPEC-48）

除两臂 OFF/ON 对照外，真实任务效果还需要在**同一任务**上比较三组条件，以分离知识复用收益与完整安全控制面的收益/开销：

| 实验臂 | 条件 | 作用 |
| --- | --- | --- |
| `no-nebis` | 基线：不接入 nebis 知识 | 测量基线任务成功率、重复错误、人工干预与耗时 |
| `knowledge-only` | 仅复用 nebis 知识/技能，不启用完整安全控制面 | 量化知识复用净收益 |
| `full-nebis` | 知识复用 + 策略/准入/证据链控制面 | 量化完整产品收益与安全拦截/误拦开销 |

#### 记录协议与运行方式

- 评价引擎位于 `benchmarks/eval-task-effect.mjs`（协议常量 `TASK_EFFECT_SCHEMA = "nebis-task-effect/v1"`，纯确定性、零依赖、无网络或模型调用），**不是**新的 CLI 命令，也不恢复 RFC-0002 已移除的命令。
- 每条 JSONL 试验记录至少包含：`taskId`、`taskDifficulty`、`host`、`hostVersion`、`modelId`、`evidenceClass`、`repeatIndex`、`orderSeed`、`arm`、`passed`、`repeatedErrors`、`totalErrors`、`humanInterventions`、`durationMs`、`tokens`、`securityRefusals`、`expectedSecurityRefusals`、`falsePositiveBlocks`、`knowledgeUsed`。
- 同一 `taskId` 的三臂必须匹配 `host`、`hostVersion`、`modelId`、`taskDifficulty`；不一致会记录 `confoundingIssues[]` 并标记 `controls.confounded: true`，任何收益/回归显著结论都会被禁止并输出 `confounded`。每个实验臂配对试验少于 5 条时标记 `controls.underpowered: true`，结论为 `inconclusive`。显著性使用确定性单侧 Fisher exact（任务通过率）与 Welch's t（耗时/Token/人工干预等连续指标）。
- 知识归因对每条 `knowledgeUsed` 计算 `effective` / `neutral` / `harmful`，按臂汇总输出 `byArm`，按难度分层输出 `byDifficulty`，并给出 `knowledgeOnlyVsBaseline`、`fullNebisVsBaseline`、`fullNebisVsKnowledgeOnly` 成对增量。
- 运行命令（默认读取 `benchmarks/e2e/task-effect-sample.jsonl`）：

```bash
npm run eval:task-effect -- --json
npm run eval:task-effect -- --markdown
node scripts/run-task-effect-eval.mjs --file <真实三臂记录.jsonl> --json
```

- 示例数据 `benchmarks/e2e/task-effect-sample.jsonl` 包含 6 个覆盖 `easy` / `medium` / `hard` 的三臂合成任务（共 18 条记录），所有记录显式标注 `evidenceClass: "synthetic-offline"`。它只验证统计、混淆变量控制与归因链路，**不是真实模型结果，也不是 L3 证据**；Markdown 报告顶部会醒目标注 `evidenceClass`，不得把 `synthetic-offline` 写成真实 L3。
- 真实三臂试验记录必须显式使用 `evidenceClass: "real-task-l3"`，并保留匹配的模型/宿主版本、随机顺序种子、原始逐次记录与任务集；当前仓库尚未收集真实模型三臂 L3 数据，因此任何合成的默认报告都不构成 L3 效果证明。

## Promotion：跨项目提升与晋级评估

### CLI `promote`

```bash
nebis promote --projects <project-a>,<project-b> --json       # 预览
nebis promote --projects <project-a>,<project-b> --write --json
```

- 只提升在 ≥2 个不同项目根目录出现过的相同有效记忆主张；默认跳过个人作用域中曾回滚的主张（`--force` 才重新提升）。
- 输出 `promotions[]`：`claim`、`kind`、`projects`、`evidence`、`readiness`（`ready` / `needs-review` / `blocked`）、`blockers`（如 `expired-in-source`）、`sources[]`（`project`、`evidenceCount`、`verificationTier`、`decayStatus`、可选 `validUntil`）、`evidenceCount`、`verificationTier`、`decayStatus`；未进入提升的条目在 `skipped[]` 给出原因。
- CLI `promote` 的记忆来源 `verificationTier` 只有 **T1**（有 `evidence[]`）或 **T0**（无证据）；`ready` 需要 ≥2 个来源、无 blocker、全部 `healthy` 且至少一个来源不是 T0。
- 过期来源会被 `blocked` 并跳过，不会静默提升。

### Registry `plan` / `publish`

- `@nebis/registry` 的 `plan --json` / `publish --json` 输出 `promotions[]`：技能与跨仓记忆候选，`verificationTier` 可为 **T0–T3**（技能：T3 回放 improved/passed、T2 `beforeAfter`、T1 有证据、T0 无匹配提案/无证据；记忆：T0/T1）。
- `readiness` 是评审辅助：`blocked`（有硬阻断）、`ready`（≥`minStores`、无 blocker、来源健康且至少一个非 T0）、其余 `needs-review`；不静默改变发布判定（冲突裁决除外）。
- 多仓冲突用 `--resolution <file>` 显式裁决（`pick` / `defer` / `deprecate`）；未覆盖的冲突继续阻断发布。

### 与 L1–L3 的关系

- Promotion 的 `verificationTier` 是**闸门/证据档位**，不是 L1–L3：T3 只说明存在通过（`improved`）的回放记录，最多是 L2 行为证据，不是 L3 效果证明；T2 只说明存在 `beforeAfter`，是 L1 结构材料。
- `readiness` 只回答“是否适合进入评审/提升流程”，不回答“内容是否正确/有效”。

### 复现步骤

```bash
# 两个已初始化项目中出现相同记忆主张并带 evidence[]
nebis promote --projects <a>,<b> --json
# 核对 promotions[] 的 readiness / blockers / sources[].verificationTier / evidenceCount
nebis promote --projects <a>,<b> --write --json
# 检查个人作用域 ~/.nebis/memory.jsonl 与 ledger 的 memory:promote 事件
```

Registry 侧用 `nebis-registry plan --json` / `nebis-registry publish --json` 查看 `promotions[]`，`publish` 前用 `--review` 审阅候选清单；冲突场景先按 `conflicts[]` 生成 `--resolution` 文件再重跑。

## CLI/JSON 输出字段速查

| 声明位置 | 字段 | 等级/档位 | 证据指针 |
| --- | --- | --- | --- |
| `proposal show --json` | `verificationStatus.verificationLevel` | L1/L2/unverified/not-applicable | `verificationStatus.evidence`（`before-after` / `replay` / `observed-evidence` / `none`） |
| `proposal show --json` | `knowledgeState.verification.level` | L1/L2/L3/unverified/not-applicable | `knowledgeState.verification.evidence`、`boundary` |
| `propose --json` | `knowledgeState.verification` | 同上 | 同上 |
| `proposal list --json` | 每条 `knowledgeState.verification` | 同上 | 同上 |
| `knowledge --json` | `versions[].knowledgeState.verification` | 同上 | 来自已合入提案的 `evidence`（若有） |
| `status --json` | `lifecycle.stages.verify.levels` | L1/L2/L3/unverified/not-applicable 计数 | 聚合计数，不逐条带证据 |
| `ui --json` | `assets[]` / `pending[]` / `team.assets[]` 的 `knowledgeState.verification` | 同上 | 同上 |
| `replay run/show/list --json` | `verification.level` / `verification.evidence` | `L2`（`verdict: "improved"`）或 `unverified`（`tie`/`regressed`） | `runId` / `taskId` / `verdict` / `candidateHash` / `taskHash`；**不落盘** |
| `promote --json` | `promotions[].verificationTier` | T0/T1 | `sources[].evidenceCount` |
| `benchmarks/eval-e2e.mjs --json` | `verification.level` | L3 或 `not-claimed` | `verification.evidence`（`effect-benchmark`） |
| `benchmarks/eval-task-effect.mjs` / `scripts/run-task-effect-eval.mjs --json` | `verdict`、`controls`、`deltas.*.verdict` | `synthetic-offline` / `real-task-l3` 证据类别；`significant-improvement` / `inconclusive` / `confounded` / `regressed` | `byArm`、`byDifficulty`、`deltas`、`attribution`、`confoundingIssues` |

## 证据边界与常见误读

- **L1 不是行为或效果证明**：`beforeAfter` 两段文字只证明材料存在；它没有执行过，也不代表检测脚本测对了行为。
- **L2 不是效果证明**：回放只覆盖指定任务卡与脚本；Evaluator Contract 证明有断言、有回执、输入绑定，但不证明断言选得对，也无法发现语义级信息泄漏或保证真实任务收益。
- **L3 不是普遍正确**：它只对记录的任务集、driver 与基线/对照成立；mock/模拟器结果永远不是 L3。
- **T2 ≠ L2，T3 ≠ L3**：T2/T3 是闸门档位；T2 对应 L1，T3 对应 L2。L3 没有闸门档位。
- **`Verified` ≠ 内容正确**：L2 `verified: true` 只表示回放闸门通过；`Active` 只表示当前生效；Recall 命中只表示检索返回，均不代表应自动采用。
- **`replay run` 的 `evidence.level` 是隔离等级**（`local`/`container`/`isolated`），不是 L1/L2/L3；验证等级看 `verification.level`。
- **不改变存储**：验证等级/证据指针与 replay verification overlay 都是输出时派生的叠加字段，不写入 `memory.jsonl`、提案、技能或 replay run 文件，也不改变既有 `--json` 字段。
- **不新增命令、不联网、不调模型**：本文档中的所有验证与 Promotion 流程都复用既有命令与离线基准。

## 相关文件与测试

- 验证契约与证据指针：`packages/cli/src/verification-contract.ts`、`packages/cli/src/proposal-validate.ts`、`packages/cli/src/knowledge-state.ts`
- Replay verification overlay：`packages/cli/src/commands-replay.ts`、`packages/cli/src/replay.ts`
- L3 报告 overlay：`benchmarks/eval-e2e.mjs`
- 三臂任务效果评价：`benchmarks/eval-task-effect.mjs`、`scripts/run-task-effect-eval.mjs`、`benchmarks/e2e/task-effect-sample.jsonl`
- 测试：`packages/cli/test/verification-contract.mjs`、`replay-contract.mjs`、`effectiveness-verification.mjs`、`knowledge-state.mjs`、`knowledge-lifecycle.mjs`、`json-contract.mjs`、`spec-48-task-effect-evaluation.mjs`
- 基准说明：`benchmarks/README.md`（基线对照与 mock 边界）
