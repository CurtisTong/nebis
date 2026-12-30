# SPEC-21：Ledger 事务一致性、写入失败恢复与外部 Checkpoint

| 字段 | 内容 |
| --- | --- |
| **编号** | SPEC-21 |
| **状态** | **已通过**（2026-12-29；两轴复评 0 blocking，证据见 [进度账本](./audit-remediation-progress.zh-CN.md)） |
| **优先级** | **P0**（LEDGER-001）+ P1（LEDGER-002/003/004/005）+ P2（LEDGER-006…010） |
| **依赖** | 无（审计修复基座） |
| **基线** | 审计基线 `e5f200f`；当前 HEAD `f963d30`（`packages/` 无代码差异） |
| **审计输入** | [report-ledger.md](../audit-2026-12-29/report-ledger.md) · [SUMMARY.md](../audit-2026-12-29/SUMMARY.md) · [audit-fix-plan.md](../audit-2026-12-29/audit-fix-plan.md) WP-01 · [ACCEPTANCE-TESTS.md](../audit-2026-12-29/ACCEPTANCE-TESTS.md) A-LEDGER-001 及 P1/P2 表 |
| **写范围** | `packages/cli/src/{ledger,store,store-lock,store-memory,proposal,proposal-apply,views,inspect-doctor,doctor-diagnosis,api,cli,tx-recovery?}.ts`、对应测试、相关文档；不得修改其他 Spec 的代码（SPEC-22/23/24/25/26/27 的写范围） |

## 1. 背景与问题

审计确认（E4/E2，详见 `report-ledger.md`）：

- **LEDGER-001（P0）**：`writeSkill`/`amendMemory`/`retireMemory`/`rollbackMemoryProposal` 先写 Store 再 `appendLedger`；账本失败（torn tail、非法 JSON、只读、锁超时）时 `proposal accept` 的 catch 清掉 prepared journal 且不回滚已写文件；torn-tail 的 `ValidationError` 被误判为 body 非法，导致 **skill 已 live 而 proposal 被移入 rejected**；重试因 `previousSkill.text === text` 跳过 `writeSkill`，`skill:write`/`memory:amend` 永久缺失；`doctor` 报 `unrecorded-skill`/`unrecorded-memory-entry`。
- **LEDGER-002（P1）**：`moveProposal`（reject/自动 settle）与 `writeProposal` 非事务，先改 Store 后写 Ledger，失败后无 journal；`proposal reject` 缺 `proposal:rejected`，reconciliation 不覆盖 rejected/pending。
- **LEDGER-003/004（P1）**：`doctor --recover-tx --write` 对 VALID committed/prepared journal 只 `quarantineStoreTx` 归档、不 `recoverStoreTx` rollForward/rollback；committed 的 `proposal:merged` 永久缺失；prepared skill 残留可被 reject；prepared memory 无 rollback handler。
- **LEDGER-005（P1）**：外部 Ed25519 checkpoint 只有 `ledger.ts` 库原语；`api.ts` 不导出、无 CLI、无外部锚定工作流；legacy 账本 checkpoint（`seq=0/headHash=null`）不能检测旧前缀重写/截断；`verifyLedgerCheckpoint` 默认 `publicKeys=null` 不验签、不校验 scope/recordCount。
- **LEDGER-006（P2）**：账本中段 hash 已损坏时 `appendLedgerRecord` 仍成功追加，不 fail-closed。
- **LEDGER-007（P2）**：`repairLedgerTail` 归档未 fsync、截断不在 `.tx/ledger-append.lock` 内；截断后、写 `ledger:tail-repaired` 前被杀会留下无审计行状态，重跑不补记。
- **LEDGER-008（P2）**：memory.jsonl/SKILL.md/versions 无 fsync、目录未 fsync、restore 非跨文件事务（E1/E2，未断电 E4）。
- **LEDGER-009（P2）**：`reconcileLedgerWithStore` 覆盖有限、只报告不修复、不进 `defects`/文本/退出码；不检查 rejected/pending、memory rollback/retire、孤儿 skill:write。
- **LEDGER-010（P2）**：exact restore 产生的 `.restore-quarantine/` 不在 store `.gitignore`；restore 回退账本历史未与 checkpoint 关联提示。

已缓解/不能破坏的边界（E4）：`repairLedgerTail` 归档字节逐字节保留、seq/prevHash 连续（3→4→5）、`verifyLedgerIntegrity.ok=true`；并发追加 120/128 条 seq 唯一连续；自动恢复 FI-1..FI-8、重复/并发恢复幂等；`moveProposal` 已落盘而 `proposal:merged` 失败时 committed journal 可幂等补账本（memory add）；pending tx 阻断非 proposal 写入。

## 2. 目标与非目标

**目标**

1. 账本错误与 body 校验错误彻底分离；任何 Ledger 写入失败都不会把“已写 Store”误判为 body 非法或把提案移入 rejected。
2. Store 制品（skill/memory）与 Ledger 写入在失败/崩溃后可恢复且幂等：要么回滚到未提交状态，要么保留可恢复 journal 并最终补齐账本事件；重试不得永久丢失 `skill:write`/`memory:amend`/`memory:retire`/`memory:rollback`。
3. `proposal reject`/`propose` 等写路径要么事务化，要么在失败时保持可恢复且对账可见。
4. `doctor --recover-tx --write` 对 VALID journal 先执行与 `proposal accept` 相同的 rollForward/rollback，再清理；只有 CORRUPT/INVALID/UNKNOWN 或显式 `--abandon` 才归档放弃。
5. 外部 checkpoint 可通过受支持 CLI/API 生成、签名、验证；默认验签；legacy checkpoint 不再 `ok:true`；能检出整链重写/截断/scope 不匹配。
6. 链已损坏时 append fail-closed；repair 原子/可补审计；对账覆盖 rejected/pending/retire/rollback；restore quarantine 被忽略且账本回退有 checkpoint 提示。

**非目标**

- 不做远程公证/中心化时间戳；本地哈希链仍只是本地 tamper-evidence，外部 checkpoint 由调用方/维护者保存。
- 不改变“dry-run/只读 doctor/validate 不写 ledger”的既有契约。
- 不引入新顶层命令（checkpoint 放 `ops` 分组，或按现有命令面约定）。
- 不重构无关的 proposal/replay/evidence 逻辑（由 SPEC-22/23/24/25 处理）；但可为它们提供 Ledger 错误类型/幂等 eventId/恢复 handler 接口。

## 3. 设计

### 3.1 错误类型（LEDGER-001）

在 `ledger.ts` 新增：

```ts
export class LedgerWriteError extends Error {
  readonly code: 'ERR_LEDGER_TORN' | 'ERR_LEDGER_CORRUPT' | 'ERR_LEDGER_LOCK' | 'ERR_LEDGER_CHAIN' | 'ERR_LEDGER_IO'
  readonly cause?: unknown
  constructor(code, message, options?)
}
```

- `assertJsonlComplete`（torn tail）→ `ERR_LEDGER_TORN`；
- 完整但非法 JSON 行 → `ERR_LEDGER_CORRUPT`；
- 锁超时/获取失败 → `ERR_LEDGER_LOCK`；
- 链完整性检查失败 → `ERR_LEDGER_CHAIN`；
- 其他 fs 错误 → `ERR_LEDGER_IO`（或保留 `code` 细节）。
- `cli-core.ts` 的 `errorCodeFor` 映射为稳定 `ERR_LEDGER_*`；`--json` 输出 `errorCode`。
- `proposal.ts` 的 `err instanceof ValidationError` 只用于 `assertSkillBody`/`assertSkillFrontmatter` 的 body 校验；`LedgerWriteError` 不得进入“body 非法 → reject”分支。

### 3.2 写前预检与事务协议（LEDGER-001）

- 新增 `assertLedgerWritable(scope, opts)`（或复用 `assertJsonlComplete`）在 `writeSkill`/`amendMemory`/`retireMemory`/`rollbackMemoryProposal` 写文件前调用；torn/非法/链坏时在改动 Store 前失败。
- `writeSkill` 增加可选 `{ txId, eventId }`；`appendLedger` 使用稳定 `eventId`（如 `${txId}:skill.write`）实现幂等；`amendMemory`/`retireMemory`/`rollbackMemoryProposal` 同样接受 `txId`/`eventId`（如 `${txId}:memory.amend` 等）。
- `proposal.ts` accept：
  - 捕获 `beginStoreTx` 返回的 `txId`；
  - skill 分支：`writeSkill(..., { txId, eventId: `${txId}:skill.write` })`；catch 中：
    - body 校验 `ValidationError` → 保留现有“settle/reject”语义；
    - `LedgerWriteError`/其他 ledger/IO 错误且可能已写 → **不要 `finishStoreTx`**；调用 `rollbackSkillTx(..., { reason:'tx:ledger-failure', txId, eventId:`${txId}:tx.rollback` })`；补偿成功后才清 journal；补偿失败（账本仍坏）保留 prepared journal，提示先修账本再重试恢复。
  - `previousSkill.text === text` 分支：commit/settle 前检查该 tx/proposal 是否已有 `skill:write`；没有则用 `{txId, eventId:`${txId}:skill.write`}` 幂等补写。
  - memory 分支：`amendMemory`/`retireMemory` 传 `txId`/`eventId`；catch 不无条件 `finishStoreTx`；ledger 失败时保留 journal（prepared 或转 committed），恢复时按 memory 现状幂等补 `memory:amend`/`memory:retire`。
  - `views.ts` memory rollback：`memoryChanged` 在 memory 已改但 ledger 失败时为 true；保留 journal；恢复/重试可补 `memory:rollback`。
- `recoverStoreTx`/`rollForward`：支持 `proposal.accept` 的 `skill:write` 补写 + `proposal:merged`；`proposal.rollback` 的 memory rollback；`proposal.reject`（见 3.3）。`settleProposalIdempotent` 继续按 eventId 幂等。
- 失败语义二选一（Spec 推荐 A）：
  - **A（推荐）**：ledger 失败时回滚已写 Store，保留 prepared journal 直到补偿成功；重试从干净状态开始。
  - **B**：保留已写 Store，将事务推进为 committed，由 rollForward 幂等补账本；仅当能证明“业务提交已完成”时使用。
  - 无论 A/B，`skill:write`/`memory:amend` 等事件最终恰好 1 条；不得出现 skill live + proposal rejected 且无 ledger 解释。

### 3.3 非事务写路径（LEDGER-002）

- `proposal-apply.ts` 的 `rejectPendingProposal`：`beginStoreTx({op:'proposal.reject', proposalId, proposalScope, target})` → `moveProposal(..., eventId:`${txId}:proposal.rejected`)` → `commitStoreTx` → `finishStoreTx`；失败保留 committed journal；`recoverStoreTx.rollForward` 调 `settleProposalIdempotent(pending→rejected, {eventId})`。
- `proposal.ts` 中 `decision.settle` 的自动拒绝同样走事务路径。
- `writeProposal`：写文件前 `assertLedgerWritable`；`appendLedger('proposal')` 失败时删除刚写 pending 文件或保留 pending 并让同 id 重试幂等；优先纳入 `proposal.propose` journal。
- 直接调用 `writeSkill`/`removeSkill` 的命令（`versions --restore`、`audit --rollback`、export 生成技能）：包事务或失败补偿；`appendMemory` 独立写入补 `memory:add` 或明确由 proposal 事件背书。
- `reconcileLedgerWithStore` 扩展（见 3.7）。

### 3.4 `doctor --recover-tx` 与恢复 handlers（LEDGER-003/004）

- 抽取共享恢复 handlers 到新模块 `packages/cli/src/tx-recovery.ts`（或 `store-tx-handlers.ts`）：
  - `rollbackProposalTx(scope, tx, opts)`：skill → `rollbackSkillTx`；memory → 见 3.5；
  - `rollForwardProposalTx(scope, tx, opts)`：`settleProposalIdempotent` + 幂等补 ledger；
  - `proposal.ts` 与 `inspect-doctor.ts` 共用。
- `inspect-doctor.ts` 的 `--recover-tx` 分支：
  - `VALID` + `committed`：先 `recoverStoreTx` rollForward；成功后清 journal（或归档）；失败保留 journal 并非 0 退出，提示先修 ledger。
  - `VALID` + `prepared`：先 rollback（skill 回滚；memory 按 3.5）；成功后清 journal；失败保留。
  - `CORRUPT/INVALID/UNKNOWN`：保留现有 quarantine 行为，但输出明确“已放弃恢复，store 可能残留半状态”；归档后跑 reconciliation 并输出结果。
  - 可选新增 `--abandon` 显式标志强制归档 VALID journal；默认拒绝。更新 `doctor-diagnosis.ts`/`inspect-doctor.ts` 指引：VALID committed 先重试 `proposal accept`，VALID prepared 先重试 accept/reject；只有确认放弃才 `--abandon`。
- 测试：VALID committed + merged 文件 + 缺 `proposal:merged` → doctor 后 ledger 含 `proposal:merged` 恰好 1 条、reconcile ok；VALID prepared skill → skill 回滚或命令拒绝且 journal 保留；CORRUPT 保持原行为。

### 3.5 prepared memory 的恢复语义（LEDGER-004 子项）

推荐 **A**：

- `appendProposalMemory`/`amendMemory`/`retireMemory` 在 prepared 阶段写入的 memory 行带 `txId`/`opSeq`/`status:'pending'`（或 `merged` + 可识别 `txId`）；`commitStoreTx` 后再置 `merged`；prepared 崩溃时 `rollback` 将本次 `txId` 行标记 `rolled_back` 或删除，并写 `memory:rollback`/`tx:rollback` 事件；recall/export 只消费 `merged`。
- 备选 **B**：坚持 append-only 不回滚 → `doctor --recover-tx` 遇到 prepared memory 拒绝归档（保留 journal，提示重试 accept 完成）；`reject` 明确“事务未完成，先重试 accept 或 doctor 恢复”，不能把未提交 memory 当已提交。
- 更新 `proposal-apply.ts` reject 文案/逻辑；`transaction-fault-injection.mjs` 不回归。

### 3.6 链损坏 fail-closed、repair 原子性与持久性（LEDGER-006/007/008）

- `appendLedgerRecordLocked`：追加前验证当前账本完整性（至少末条 hash/prevHash；推荐 `verifyLedgerIntegrity` 或缓存 head）；`ok=false` 时抛 `ERR_LEDGER_CHAIN`，不得继续 append。考虑 50k 行性能：可缓存 `verifyHead`/使用 `inspectJsonlTail` + 最近链头校验；在 `repro-large-ledger` 基准下保持可接受。
- `repairLedgerTail`：在 `.tx/ledger-append.lock` 内完成“归档（fsync）→ 截断 → append `ledger:tail-repaired`”；崩溃窗口用 `.ledger-quarantine/repair-pending.json`（tailStart/sha）标记，下次 `doctor --repair-ledger` 发现 COMPLETE 但 pending 标记时补写 repair 事件并清标记。
- 持久性：`writeTextAtomic` 对 SKILL.md/versions 使用 `fsync: true`；`appendJsonl` 支持 fsync；目录 fsync（尽量）；`restore` 非跨文件事务在文档/诊断中明确，或逐文件校验 + 失败回滚。
- 测试：`ledger-chain-fail-closed.mjs`、`ledger-repair-atomic.mjs`（或扩展 `ledger-write-failure`）；`repro-large-ledger` 性能基准不显著回退。

### 3.7 对账扩展与 restore（LEDGER-009/010）

- `reconcileLedgerWithStore`：增加 `rejectedProposals`、`pendingProposals`、`skill:removed`、`memory:retire`、`memory:rollback`、`proposal:rejected` 检查；`doctor` 将 reconciliation 结果纳入 `defects`/文本/退出码（至少 `--json` 与文本一致）；`inspect-doctor` 输出 `ledgerReconciliation`。
- `.restore-quarantine/` 加入 store `.gitignore`；restore 回退账本历史时提示与 checkpoint 的关联（无法自动验证时明确）。
- 测试：`repro-repair-window`/`repro-restore-ignore` 转断言；`ledger-reconciliation-checkpoint` 扩展。

### 3.8 外部 checkpoint 工作流（LEDGER-005）

- `api.ts` 导出 `createLedgerCheckpoint`/`signLedgerCheckpoint`/`verifyLedgerCheckpoint`/`LEDGER_CHECKPOINT_FORMAT`（或新增 `./ledger` 子路径导出）。
- 新增 CLI（不新增顶层命令，放 `ops` 组）：`nebis ops ledger checkpoint create|sign|verify`：
  - `create --scope project|user [--key-id] --out <path>`：默认要求 `--out` 在 store 外；`mode:'legacy'` 拒绝（或 `--allow-legacy` 显式）。
  - `sign --in <cp> --private-key <pem> --key-id <id> --out <path>`（私钥不写入 store）。
  - `verify --checkpoint <cp> --public-key <pem> --key-id <id> [--scope] [--file <ledger>]`：默认要求公钥；校验 scope/recordCount；输出 `checkpoint-chain-diverged`/`checkpoint-ledger-truncated`/`checkpoint-legacy-unverifiable`。
- `verifyLedgerCheckpoint`：`publicKeys` 未提供且 checkpoint 带 signature 时默认失败（或新增 `requireSignature:true` 默认）；`scope`/`recordCount` 校验；legacy checkpoint 返回 `checkpoint-legacy-unverifiable`，不得 `ok:true`。
- 测试：`ledger-checkpoint-cli.mjs` 覆盖 create/sign/verify、整链重写/截断、legacy 拒绝、不传公钥失败、scope 不匹配；扩展 `ledger-reconciliation-checkpoint.mjs`。

## 4. 实现清单（按文件）

| 文件 | 改动点 |
| --- | --- |
| `packages/cli/src/ledger.ts` | `LedgerWriteError`、错误分类、`appendLedgerRecordLocked` 链校验、repair 锁/fsync/pending 标记、checkpoint 默认验签/legacy/scope、reconciliation 扩展 |
| `packages/cli/src/store.ts` | `writeSkill`/`removeSkill` 的 txId/eventId、写前预检、`writeProposal` 预检/失败处理、`moveProposal`/`settleProposalIdempotent` 支持 reject/eventId |
| `packages/cli/src/store-lock.ts` | `assertLedgerWritable`、`appendLedger` 错误透传、`quarantineStoreTx` 与 VALID 分支、`recoverStoreTx` handlers |
| `packages/cli/src/store-memory.ts` | `amendMemory`/`retireMemory`/`rollbackMemoryProposal`/`appendProposalMemory` 的 txId/eventId、prepared/committed 状态、幂等补账 |
| `packages/cli/src/proposal.ts` | accept 捕获 txId、skill/memory catch 不误清 journal、`previousSkill.text === text` 补 `skill:write`、自动 settle 事务化 |
| `packages/cli/src/proposal-apply.ts` | reject 事务化、reject 文案/状态 |
| `packages/cli/src/views.ts` | memory rollback 的 journal/memoryChanged 语义 |
| `packages/cli/src/inspect-doctor.ts` / `doctor-diagnosis.ts` | `--recover-tx` VALID 先恢复、`--abandon`（可选）、指引/诊断、reconciliation 输出/缺陷 |
| `packages/cli/src/tx-recovery.ts`（新增） | 共享 rollback/rollForward handlers |
| `packages/cli/src/api.ts` | checkpoint 公共导出 |
| `packages/cli/src/cli.ts` / `commands-*.ts` | `ops ledger checkpoint` 子命令/help；不新增顶层命令 |
| 文档 | `README*.md`、`docs/guides/recovery.zh-CN.md`、`docs/product/known-limitations.zh-CN.md` 的 ledger/checkpoint/恢复边界；`docs/README.md` 索引 |

## 5. 测试计划

新增/扩展（隔离 HOME/store，禁止真实网络/发布）：

- `packages/cli/test/ledger-write-failure.mjs`：torn tail、完整非法 JSON、只读 EACCES、锁超时（可 mock/注入）；skill add/amend、memory add/amend/retire、memory rollback；断言不得“skill live + proposal rejected”；重试后 `skill:write`/`memory:amend` 恰好 1 条；doctor reconciliation ok。
- `packages/cli/test/manual-recovery.mjs`：VALID committed journal → doctor rollForward 补 `proposal:merged`；VALID prepared skill → rollback/拒绝；prepared memory → 一致或拒绝；CORRUPT 保持原行为。
- `packages/cli/test/ledger-chain-fail-closed.mjs`：中段篡改后 append 抛 `ERR_LEDGER_CHAIN`；修复后恢复。
- `packages/cli/test/ledger-checkpoint-cli.mjs`：create/sign/verify；整链重写/截断/legacy/无公钥/scope 不匹配。
- `packages/cli/test/ledger-repair-atomic.mjs`：repair 窗口补审计、fsync/锁内；quarantine 字节不变。
- 扩展 `ledger-integrity.mjs`、`ledger-ops-hints.mjs`、`ledger-reconciliation-checkpoint.mjs`、`pending-tx-contract.mjs`、`transaction-recovery.mjs`、`transaction-fault-injection.mjs`、`proposal-crash-recovery.mjs`、`recovery-matrix.mjs`、`backup-restore.mjs`、`gc-and-restore-consistency.mjs`、`json-contract.mjs`。

## 6. 验收标准

```bash
node --test --test-reporter=tap \
  packages/cli/test/ledger-write-failure.mjs \
  packages/cli/test/manual-recovery.mjs \
  packages/cli/test/ledger-chain-fail-closed.mjs \
  packages/cli/test/ledger-checkpoint-cli.mjs \
  packages/cli/test/ledger-repair-atomic.mjs
node --test --test-reporter=tap \
  packages/cli/test/ledger-integrity.mjs \
  packages/cli/test/ledger-ops-hints.mjs \
  packages/cli/test/ledger-reconciliation-checkpoint.mjs \
  packages/cli/test/pending-tx-contract.mjs \
  packages/cli/test/transaction-recovery.mjs \
  packages/cli/test/transaction-fault-injection.mjs \
  packages/cli/test/proposal-crash-recovery.mjs \
  packages/cli/test/recovery-matrix.mjs \
  packages/cli/test/backup-restore.mjs \
  packages/cli/test/gc-and-restore-consistency.mjs
npm run build && npm run typecheck
```

**必须满足**：

1. `ledger-write-failure` 全部通过；无“skill live + proposal rejected”且无 ledger 解释的状态。
2. 修复 ledger 后重试：`skill:write`/`memory:amend`/`memory:retire`/`memory:rollback` 恰好 1 条，`proposal:merged` 恰好 1 条，`doctor --json` 的 `ledgerReconciliation.ok=true`。
3. `doctor --recover-tx --write` 对 VALID committed/prepared 不再破坏恢复；CORRUPT 行为不回归。
4. 中段篡改后 append fail-closed；repair 窗口可补审计；quarantine 字节保留。
5. checkpoint CLI/API 可用；整链重写/截断/legacy/无公钥/scope 不匹配均按预期失败；旧 ledger 仍可读。
6. 现有 Ledger/事务/恢复/备份/JSON 契约测试全绿；`npm test` 不回归（已知 `eval-benchmarks` 并发抖动需隔离复跑记录）。

## 7. 风险、回滚与未决决策

- **兼容性**：新增 `txId`/`eventId`/`status:'pending'`/新 ledger 字段必须可选；旧 memory 行（无 txId/status）仍按 merged 处理；旧 ledger 无新字段仍可读；旧 run/proposal 不涉及本 Spec。
- **性能**：append 前完整 `verifyLedgerIntegrity` 可能让 50k 行账本变慢；实现需缓存/头校验或基准验证（`repro-large-ledger` 单次 append 24ms 基线）。
- **产品决策**：prepared memory 采用 A（回滚）还是 B（拒绝归档）需实现会话先按推荐 A 实现，并在实现报告中说明；`--abandon` 是否暴露需与维护者确认（默认不暴露也可）。
- **回滚**：每个 commit 可 revert；不要与 SPEC-22/23/24 的格式变更混在同一 commit。
- **外部操作**：checkpoint 的外部保存/签名密钥管理不在代码内；README 需明确“本地链 ≠ 远程公证”。

## 8. 评审检查表

**Standards 轴**：错误类型/原因码稳定；不引入新顶层命令；离线/零依赖；测试隔离；TypeScript 类型；文档同步（README/known-limitations/recovery 指南）；不修改审计证据；不伪造测试结果；`npm run build/typecheck` 通过。

**Spec 轴**：LEDGER-001…010 是否逐项覆盖；失败/崩溃/重试/并发场景是否有 E4 证据；旧数据兼容；doctor 与 accept 的恢复语义一致；checkpoint 默认安全；没有把“本地链不等于远程公证”写成已解决；验收命令真实执行。
