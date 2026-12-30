# SPEC-22：Replay 运行完整性、输入摘要绑定与选择历史

| 字段 | 内容 |
| --- | --- |
| **编号** | SPEC-22 |
| **状态** | **已通过**（2026-12-29；两轴复评 0 blocking，证据见 [进度账本](./audit-remediation-progress.zh-CN.md)） |
| **优先级** | **P0**（REPLAY-001、REPLAY-003）+ P1（REPLAY-015）+ P2（REPLAY-010/011/012/013） |
| **依赖** | SPEC-21（Ledger 错误/恢复/幂等 eventId） |
| **基线** | 审计基线 `e5f200f`；当前 HEAD `f963d30` |
| **审计输入** | [report-replay.md](../audit-2026-12-29/report-replay.md) · [SUMMARY.md](../audit-2026-12-29/SUMMARY.md) · [audit-fix-plan.md](../audit-2026-12-29/audit-fix-plan.md) WP-02 · [ACCEPTANCE-TESTS.md](../audit-2026-12-29/ACCEPTANCE-TESTS.md) A-REPLAY-001/003 及 P1/P2 表 |
| **写范围** | `packages/cli/src/{replay,replay-contract,replay-stats,replay-policy,proposal-validate,risk-gates,risk-evidence,store,store-memory,gc,verification-contract}.ts`、对应测试、相关文档；不写 `replay-semantic.ts` 的评分规则/统计模型（SPEC-23）、不写 proposal show/list（SPEC-24） |

## 1. 背景与问题

- **REPLAY-001（P0）**：`hydrateReplay` 直接复制 run 文件的 `verdict`；`passesGate` 只检查 `verdict==='improved'`，不按 `results` 重算；`writeReplayRun` 虽写 ledger `replay:run`，但闸门从不读取/比对 ledger。E4：真实 `regressed` run 仅改 run 文件 `verdict=improved`，`propose`/`show`/`accept` 成功为 L2、risk=low。
- **REPLAY-003（P0）**：`candidateHash` 只哈希 `candidate.artifact`；`taskHash` 只哈希规范化卡片字段，不含 `fixturePaths`/`evaluatorPath` 字节；`contract` 可选、运行结束后才计算；`evaluatorPath` 不绑定实际命令；未声明输入/evaluator/fixture 改动仍 gate pass（E4）。
- **REPLAY-015（P1）**：`replayRunHistory` 只扫 `replay/runs/` 文件；删除旧 run 文件后 `selection` 从 2/2 重置为 1/1，`run-selected` 升级消失；ledger 仍有 2 条 `replay:run`。
- **REPLAY-010（P2）**：`hydrateReplay` 调 `verifyReplayContract` 未传 config/expectedPolicyHash；`effectivePolicyHash`/`replayPolicyHash` 未在闸门比较。
- **REPLAY-011（P2）**：contract 哈希在运行结束后才计算；运行中改写 evaluator/fixture 不被发现（TOCTOU）。
- **REPLAY-012（P2）**：卡片删除/读取失败时 `taskChanged=null` 被放行；闸门不检查 run 年龄/保留期。
- **REPLAY-013（P2）**：`environmentHash` 不覆盖继承 env 值（HOME/NODE_PATH/JAVA_HOME）；candidateHash/taskHash 仅 12 hex（48 bit）。

已缓解/不能破坏：已声明 contract 的 post-run 篡改可抓（E3/E4）；artifact-stdin 同 cmd/cwd/同 env、stdout digest 回执；路径穿越/Docker 参数/超时拒绝；`baselineUnscored` 对非 stdin 全 0 基线的拒绝（但 REPLAY-014 由 SPEC-23 处理）。

## 2. 目标与非目标

**目标**

1. 闸门不再信任 run 文件自报的 verdict/统计：按 `results`/`score` 重算并与记录比对，不一致拒绝。
2. run 文件与 ledger `replay:run` 双向绑定（`runDigest` + 关键字段）；伪造/篡改/复制 run 不可用于新 Proposal；旧 run 无 `runDigest` 按 legacy 处理（不静默 L2）。
3. 输入摘要覆盖 evaluator/fixture/artifact/task/cwd/env/lockfile；运行前后与闸门当前值一致；运行中修改 → `replay-input-changed-during-run`。
4. 策略哈希/卡片新鲜度/环境值/run 归属/保留期进入闸门；选择历史改用 ledger，删除 run 文件不重置 attempt。
5. 旧数据兼容；错误码稳定；性能可接受（不显著拖慢 replay/gate）。

**非目标**

- 不实现 Evaluator 断言/回执/统计模型/顺序随机化（SPEC-23）；本 Spec 提供 `inputDigest`/`evaluatorDigest`/`contract` 基础字段与校验钩子。
- 不修复 `proposal show/list` 的显示一致性（SPEC-24）；但本 Spec 的重算/完整性函数应可被 show/list 复用。
- 不改变 README 对“空洞 Checker 无法检测”的既有边界声明；Evaluator Contract 由 SPEC-23 改变。

## 3. 设计

### 3.1 重算 verdict（REPLAY-001）

- 在 `replay-stats.ts`/`replay-contract.ts` 新增纯函数 `recomputeReplayVerdict(run)`：按 `score`/`scoreSpec`/`results`/`runs` 重算 `passes`、mean、sigma、se、delta、verdict、`baselineUnscored`；exit/binary semantic 用 `exitVerdict`，number/ratio semantic 用 Welch/`verdictOf`（与 `runReplay` 同源）。
- `hydrateReplay` 调用重算；记录字段与重算不一致 → `verdictInconsistent`，`passesGate` 返回 `replay-verdict-inconsistent`；`replayVerificationOf` 只对重算一致且完整性通过的 run 给 L2。
- `passesGate` 使用重算值/校验 `verdict === recomputed.verdict`；`runs` 上限 10，与卡片 `runs`/`runsRequested` 一致（`runsOverridden` 仅允许更少且拒绝）；`minEffect` 与卡片一致。
- 闸门比较 run 的 `runsRequested`/`minEffect` 与当前卡片（`currentTask`）：`runsRequested` 必须等于卡片 `runs`（默认 3），`minEffect` 必须等于卡片 `min_effect`（双方均未声明时忽略）；不一致记 `replay-card-mismatch(...)`，避免同时改写 run/ledger 压低 runs 或 minEffect 绕过。

### 3.2 runDigest 与 ledger 绑定（REPLAY-001）

- `writeReplayRun`：计算 `runDigest = sha256(canonicalJson(run 不含 digest))`；run 文件写 `runDigest`；ledger `replay:run` 写 `runDigest`、`taskHash`、`candidateHash`、`targetHash`、`verdict`、`runs`、`policyHash`、`inputDigest`。
- `readReplayRun`/`hydrateReplay`：读取该 run 的 ledger `replay:run` 事件（按 id），校验：
  - 文件 `runDigest` 与 ledger `runDigest` 一致；
  - 文件字段与 ledger 字段一致（id/task/verdict/taskHash/candidateHash/targetHash/policyHash）；
  - 缺失/不匹配 → `replay-run-integrity-failed`（high，gate 拒绝）；旧 run 无 `runDigest` → `legacy`，不静默 L2（按兼容策略拒绝或要求 `--force` 并记录 overrode）。
- 可选 HMAC/checkpoint：若需防本地写权限攻击，用团队策略密钥对 `runDigest` 做 HMAC/写外部 checkpoint；最低要求 ledger 交叉校验。

### 3.3 输入摘要 pre/post 与 contract 基础（REPLAY-003/011）

- `ReplayContractSpec` 扩展（与 SPEC-23 协同）：`evaluatorDigest`、`inputDigest`、`assertions`、`minAssertions`、`rejectEmptyAssertions`、`receipt`。
- `runReplay`：执行前计算 `inputDigestBefore`（evaluator/fixture 字节 + artifact 字节 + task canonical + cwd(s) + env 值哈希 + lockfile/package.json）；执行后计算 `inputDigestAfter`；不一致 → `replay-input-changed-during-run` blocker；记录 `inputDigestBefore/After`、`evaluatorHash`/`fixtureHash`。
- `computeContractHashes` 运行前调用并记录；`evaluatorVersion` 与 evaluatorDigest/版本元数据绑定（不能只是标签）。
- `verifyReplayContract`：要求声明的 `fixtureHash`/`evaluatorHash` 非空；比较 pre/post/current；`contract` 缺失或只有 `evaluatorVersion` → `replay-evaluator-contract-missing`（L2 拒绝；由 SPEC-23 最终收紧）。
- `evaluatorPath` 必须被实际命令执行或由内核执行；仅有路径不再算“锁定”。
- 运行后 `verifyReplayContract` 与当前磁盘比较保留；新增 pre/post 比较。

> **与 SPEC-23 的边界**：SPEC-22 负责 `inputDigest`/`evaluatorDigest`/`fixtureDigest` 的**记录与字节绑定**，以及“声明了 contract 就必须一致”的校验；**无 contract 时 L2 拒绝**（`replay-evaluator-contract-missing`）与 **`evaluatorPath` 被实际命令执行/回执绑定**属于 Evaluator Contract 的强制语义，由 SPEC-23 实现。为避免在 SPEC-22 阶段破坏现有无 contract 的回放测试，本 Spec 不改变“无 contract 仍可运行/通过”的既有行为；SPEC-23 收紧后旧卡按 legacy 处理。

### 3.4 策略哈希、任务新鲜度、环境指纹、run 归属（REPLAY-010/012/013）

- `hydrateReplay` 接受 `config`/`expectedEffectivePolicyHash`，`verifyReplayContract` 传入；`passesGate` 比较 `run.evidence.effectivePolicyHash`/`replayPolicyHash` 与当前；不一致 → `replay-policy-changed`。
- 卡片读取区分 ENOENT 与 parse error/非法 id；删除/不可读卡片 → `replay-task-missing`/`replay-task-unreadable`（不再 `taskChanged=null` 放行）；`--force` 可覆盖并记录 overrode；增加 `REPLAY_MAX_RUN_AGE_DAYS`/`requireFresh`（run.finished 与当前时间）。
- `environmentDigest`：对 passed/explicit 环境变量名记录值哈希（不记录明文）；纳入 HOME/NODE_PATH/JAVA_HOME 等；纳入 package.json 与 lockfile 哈希；`candidateHash`/`taskHash`/contract 哈希提升到至少 128-bit（32 hex）或完整 SHA-256，并记录 `hashAlgo`/`hashLength`；旧 run 兼容。
- `hydrateReplay` 校验 `run.cwd` 属于当前项目/store（复用 `withinProject`/`projectOf`）；跨项目 run 复制 → `replay-run-foreign`。

### 3.5 选择历史改用 ledger（REPLAY-015）

- `replayRunHistory` 同时读取 `replayLedger(scope, {cwd,onError})`；按 `taskHash:candidateHash:targetHash` 分组，与文件列表合并；**cited run 文件必须存在**（缺失时由 `replay-run-missing` 拒绝），但**更早的 run 文件被删除/GC 后仍按 ledger 计数**；`copies`/`cards` 也从 ledger 统计。
- ledger 不可读/损坏 → `run-history-unreadable`（high，`classify` 升级）；`unplaced` 行 fail-closed（`run-history-unplaced`），不得当 attempt=1；记录 `selection.source`/`ledgerRuns`。

### 3.6 兼容与错误码

- 新错误码：`replay-verdict-inconsistent`、`replay-run-integrity-failed`、`replay-run-foreign`、`replay-input-changed-during-run`、`replay-policy-changed`、`replay-task-missing`、`replay-task-unreadable`、`replay-run-stale`、`run-history-unreadable`、`run-history-unplaced`。
- 补充：`replay-task-invalid`、`replay-card-mismatch`。
- 旧 run 无 `runDigest`/新字段：标记 legacy；默认不 L2；`--force` 需记录 `overrode`；旧 proposal 仍可读/展示（显示 legacy/unverified）。
- 新增字段均 additive；旧 `run` 文件不重写；旧 `replay:run` ledger 行不改。

## 4. 实现清单

| 文件 | 改动点 |
| --- | --- |
| `replay-stats.ts` / `replay-contract.ts` | `recomputeReplayVerdict`、`runDigest`、`inputDigest`、env 值哈希、hash 长度/算法、contract 字段扩展基础 |
| `replay.ts` | 运行前/后 inputDigest、pre/post contract、run 记录字段、runDigest、evaluator 绑定钩子 |
| `proposal-validate.ts` | `hydrateReplay` 重算/ledger 校验/策略/任务/run 归属；`replayRunHistory` ledger 合并；`verificationStatusOf` 只信重算一致 |
| `risk-gates.ts` / `risk-evidence.ts` | `passesGate` 重算/完整性/策略/新鲜度/run 归属；`runBlocker` 新原因 |
| `store.ts` / `store-memory.ts` | `writeReplayRun` runDigest/ledger 字段；`readReplayRun`/ledger 读取辅助；`replayLedger` 复用 |
| `replay-policy.ts` / `risk-config.ts` | 策略哈希比较、run 年龄/保留配置 |
| `gc.ts` | 保留 pin；run 文件被删后的 ledger 计数兼容（与 3.5 配合） |
| 测试 | 新增 6 个文件（见 §5）；扩展 `replay-contract`/`replay-measurement`/`replay-isolation`/`verification-contract`/`smoke-replay-selection` |
| 文档 | `docs/guides/replay-and-promotion.zh-CN.md`、README 的 Replay 契约（runDigest/inputDigest/策略/新鲜度/选择历史）；不改变“空洞 Checker”边界（SPEC-23 再改） |

## 5. 测试计划

- `replay-integrity.mjs`：仅改 verdict/字段不一致 → 拒绝；改 ledger verdict/runDigest → 拒绝；真实 improved + 完整 ledger → 通过；旧 run 无 runDigest → legacy 策略；运行中改 evaluator/fixture → 拒绝。
- `replay-input-digest.mjs`：无 contract 空转卡 → 拒绝；改 evaluator/fixture → 拒绝；运行中改 → `replay-input-changed-during-run`；baseline/candidate 不同 cwd 两侧 fixture；改继承 env → 摘要变化。
- `replay-selection-ledger.mjs`：两次 run 引用 r2 → attempt=2/high；删 r1 文件后仍 2/high；ledger 损坏 → fail-closed；仅一次 run → 1/low。
- `replay-policy-drift-gate.mjs`：run policyV1 + 当前 policyV2 → accept 3/`replay-policy-changed`；一致则通过；show 同样 unverified（show 的最终 UI 由 SPEC-24 统一）。
- `replay-task-freshness.mjs`：删卡/坏卡/超龄/非法 task id 不放过；`--force` 记录 overrode。
- `replay-environment-digest.mjs`：改 HOME/NODE_PATH/JAVA_HOME 值 → 摘要变化；改 package.json → 变化；hash 长度/算法；旧 run 兼容。
- `replay-card-consistency.mjs`：run 的 `runsRequested`/`minEffect` 与卡片不一致 → `replay-card-mismatch`，gate 拒绝；正常一致仍通过。
- 扩展：`replay-contract.mjs`、`replay-measurement.mjs`、`replay-isolation.mjs`、`verification-contract.mjs`、`smoke-replay-selection.mjs`。

## 6. 验收标准

```bash
node --test --test-reporter=tap \
  packages/cli/test/replay-integrity.mjs \
  packages/cli/test/replay-input-digest.mjs \
  packages/cli/test/replay-selection-ledger.mjs \
  packages/cli/test/replay-policy-drift-gate.mjs \
  packages/cli/test/replay-task-freshness.mjs \
  packages/cli/test/replay-environment-digest.mjs
node --test --test-reporter=tap \
  packages/cli/test/replay-contract.mjs \
  packages/cli/test/replay-measurement.mjs \
  packages/cli/test/replay-isolation.mjs \
  packages/cli/test/verification-contract.mjs
node packages/cli/test/smoke-replay-selection.mjs
npm run build && npm run typecheck
```

**必须满足**：A-REPLAY-001/003 的验收断言全部通过；伪造/篡改 run、未声明输入、策略漂移、卡片缺失/超龄、删除 run 重置 selection 均被拒绝/标记；真实 improved run 仍可通过；旧数据不静默 L2；性能可接受。

## 7. 风险、回滚与未决决策

- **兼容性**：旧 run 无 `runDigest`/contract 不能静默 L2；需明确 legacy 策略（拒绝或 `--force` 记录）。`candidateHash`/`taskHash` 从 12 hex 提升到 32 hex 会改变旧比较；需记录 `hashAlgo`/`hashLength` 并兼容旧长度（旧 run 视为 legacy 或按记录长度比较）。
- **性能**：inputDigest 需读 evaluator/fixture/artifact 字节；大 fixture 可能影响 replay；可缓存/流式哈希，但不得漏算。
- **产品决策**：legacy run 是否允许 `--force` 过 L2 需 SPEC-23/维护者确认；推荐默认拒绝，`--force` 记录 overrode。
- **回滚**：与 SPEC-21 的 ledger 字段变更分开 commit；不要与 SPEC-23 的统计/contract 强制同 commit。
- **外部操作**：无。

## 8. 评审检查表

**Standards 轴**：纯函数/共享模块；错误码稳定；旧数据兼容；测试隔离；TypeScript；文档同步；无真实网络/发布；性能不退化。

**Spec 轴**：REPLAY-001/003/010/011/012/013/015 逐项覆盖；伪造 run 的 E4 证据；输入摘要覆盖 evaluator/fixture/artifact/task/cwd/env；pre/post TOCTOU；策略/新鲜度/选择历史；旧 run 不静默 L2；验收命令真实执行。
