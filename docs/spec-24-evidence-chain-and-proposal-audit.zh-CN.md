# SPEC-24：Evidence Chain、Proposal 审计与 show/list 一致性

| 字段 | 内容 |
| --- | --- |
| **编号** | SPEC-24 |
| **状态** | **已通过**（2026-12-30；两轴复评 0 blocking） |
| **优先级** | **P1**（EVIDENCE-001/002/003/005、REPLAY-008/009）+ P2（EVIDENCE-004/006/007/008） |
| **依赖** | SPEC-21（Ledger 字段/错误/恢复）、SPEC-22（run 完整性/rehydrate）、SPEC-23（Evaluator Contract/统计） |
| **基线** | 审计基线 `e5f200f`；当前 HEAD `f963d30` |
| **审计输入** | [report-evidence.md](../audit-2026-12-29/report-evidence.md) · [SUMMARY.md](../audit-2026-12-29/SUMMARY.md) · [audit-fix-plan.md](../audit-2026-12-29/audit-fix-plan.md) WP-04 · [ACCEPTANCE-TESTS.md](../audit-2026-12-29/ACCEPTANCE-TESTS.md) A-P0 及 P1/P2 表 |
| **写范围** | `packages/cli/src/{proposal,proposal-propose,proposal-validate,proposal-apply,views,risk,evidence-trust,knowledge-state,verification-contract,gc,store,ledger,inspect-audit,assets-ui-view}.ts`、对应测试/文档；不写团队策略/撤销（SPEC-25/26）、不写 runDigest（SPEC-22） |

## 1. 背景与问题

- **EVIDENCE-001（P1）**：Queue GC/删除 observation 后，`proposal show` provenance 从 `host-hook/observed=1` 变为 `unseen/observed=0`，但 `verificationStatus`/`knowledgeState` 仍 L1 “observed evidence only”，`list` 仍 `risk=low`；proposal 无 observation 快照/digest；GC 不 pin queue、不写 ledger；只有 `trace` 有 retention gap。
- **EVIDENCE-002（P1）/ REPLAY-009**：替换 SKILL.md 后历史 proposal 的 `show/list` 仍报 `verified-replay/L2/verified=true`，`replay.stale` 仍是存储时 false；新版本 `knowledge` 正确 unverified。
- **EVIDENCE-003（P1，原 E-02 P0 下调）**：`observedRecords` 只按 observationId 建 map，不区分 store/project；repo B 的 user-scope observation 可使 repo A 的 project proposal risk=low；跨 store 同 ID 按遍历顺序覆盖；project store 隔离仍成立。
- **EVIDENCE-005（P1）**：删除 replay run 后 `show` 仍信任存储快照报 L2；声明 before-after 的混合提案可在 run 缺失时无 `--force`、risk=low 合并。
- **EVIDENCE-004（P2）**：`proposal show` 的 evidenceProvenance 不校验 session/signal 匹配，失配引用仍显示 observed=1/host-hook。
- **EVIDENCE-006（P2）**：修改 pending evidence 后 `show/list` 仍 risk=low/escalate=[]，`explain/accept` 才重算拒绝；`--force` 可越过 evidence 高风险并记录 forced/overrode。
- **EVIDENCE-007（P2，边界）**：queue/run 是本地明文 JSON；`record --source plugin` 可生成 host-hook 级 observation；run 文件不与 ledger 交叉核对（run-ledger 由 SPEC-22 做）。
- **EVIDENCE-008（P2）**：ledger 已 hash-chain，但 `proposal`/`proposal:merged` 只记 id/risk/reason/txId/eventId；`forced/overrode/beforeHash/afterHash/evidence/replay` 只在可改写 proposal JSON；`--review-token` 默认不强制。
- **REPLAY-008（P1）**：artifact-stdin 待审提案 `proposal show` 显示 unverified，而 `accept` 通过（摘要缺 `cmd`，show 用摘要调 `passesGate`）。

已缓解/不能破坏：apply 时版本绑定成立（afterHash==liveHash==candidateHash，旧 run 复用到新 body 被 `replay-stale`/`replay-candidate-mismatch` 拦）；evidence 20 条/重复/observationId 格式/内核随机 id；`accept`/`explain` 重新校验 evidence；`--force` 不可越过 baseHash fence；GC pin pending/merged replay run；`trace` retention gap；`audit` 有 liveState/superseded。

## 2. 目标与非目标

**目标**

1. Proposal 固化 evidence 快照/digest；GC 可 pin 或留下可解释 ledger 事件；`show/list/knowledge` 显示 `evidenceStatus`（complete/pruned-by-retention/missing/unverifiable），不再把已消失的 observation 标成 L1 “observed evidence only”。
2. `show/list` 对 pending/merged 重新 hydrate 完整 run，重算 stale/taskChanged/contractChanged/candidateVerified/verdict；与 `accept`/`explain` 一致；run 缺失不得静默走 before-after。
3. observation 解析带 store/project 命名空间；重复 ID fail-closed；跨项目 user-scope 引用明确升级/拒绝。
4. `proposal`/`proposal:merged`/`rejected`/`rolled_back` ledger 固化 proposalDigest/evidenceDigest/replayRunId/beforeHash/afterHash/memoryId/forced/overrode；`audit`/verify 可发现 proposal 文件改写。
5. 本地信任边界（queue/run 明文、`record --source plugin`）在代码/文档中明确；run-ledger 交叉校验由 SPEC-22 完成，本 Spec 负责 queue/证据侧与文档。

**非目标**

- 不实现 Evaluator Contract/统计（SPEC-23）、runDigest/inputDigest（SPEC-22）、Policy/Revocation（SPEC-25/26）。
- 不改变 `--force` 的人工 override 设计；是否提升 evidence 完整性为不可 force 由产品决策（见 §7）。
- 不实现远程公证/全链防重写（SPEC-21 的 checkpoint）。

## 3. 设计

### 3.1 Evidence 快照与 digest（EVIDENCE-001/008）

- `proposal-propose.ts`/`writeProposal`：在写 pending 前解析 evidence（`observedSessions`/`observedRecords`），为每条保存：

```json
{
  "schemaVersion": 1,
  "observationId": "obs-...",
  "session": "...", "step": 1, "signal": "S1",
  "source": "plugin", "project": "repo-alpha", "storeScope": "project",
  "observedAt": "...", "recordDigest": "sha256(canonical queue row)"
}
```

顶层 `evidenceDigest = sha256(canonical(evidenceSnapshot[]))`；无法解析的 entry 标记 `resolved:false`/reason（不要伪造）。
- `accept`：写入 `acceptedEvidenceSnapshot`/`acceptedEvidenceDigest` 到 `settleMeta`；若 evidence 解析状态变化（pruned/missing），按当前状态记录；不静默覆盖历史快照。
- Ledger：`writeProposal` 的 `proposal` 事件写 `proposalDigest`（canonical proposal，明确排除 `ts/status` 等易变字段）、`evidenceDigest`；`moveProposal`/`settleProposalIdempotent` 的 `proposal:merged`/`rejected`/`rolled_back` 写 `proposalDigest`、`evidenceDigest`、`replayRunId`、`beforeHash`、`afterHash`、`memoryId`、`forced`、`overrode`。
- `audit`/新增 `proposal verify`：重算 proposal digest 与 ledger 最后对应事件比较；`proposal verify` 输出 `status: mismatch` 并以退出码 3 拒绝，`audit` 以退出码 5 报告；`--force` 合并可从 ledger 区分。
- 测试：`proposal-ledger-digest.mjs`：正常 accept 匹配；改 merged proposal evidence/afterHash → audit 报 mismatch；forced 行含 forced/overrode。

### 3.2 Queue GC 与 Evidence 状态（EVIDENCE-001）

- `gc.ts`：增加 `pinnedQueueDays`（pending/merged proposal 的 evidence 引用所在 queue day 不删除）；或删除时写 `gc:queue-pruned` ledger 事件（file/date/count/retentionDays，必要时 hash 化 observation id）并在 `stats/daily.jsonl` 保留关联计数；dry-run 显示 pin 结果。
- `proposal show/list/knowledge`：增加 `evidenceStatus: complete|pruned-by-retention|missing|unverifiable`、`evidenceIncomplete`；`verificationStatusOf` 对 evidence 不可用（incomplete 或全 unresolved）返回 `unverified (evidence unavailable)`，不再返回 `unverified-evidence-only` L1；`trace` 的 retention gap 逻辑抽共享函数。
- 测试：`evidence-gc-retention.mjs`：GC 后快照仍在/`evidenceStatus` 正确/ledger 有事件；删除 observation 后 show/list/knowledge 一致；accept 无 force 拒绝。

### 3.3 引用归属与重复 ID（EVIDENCE-003/004）

- `observedSessions`/`observedRecords`：保留 `project/cwd/storeScope`；key 命名空间化（`${storeScope}:${id}` 或数组）；重复 ID 不 last-writer-wins，返回 `ambiguous`。
- `risk.ts`：解析 evidence 时按 proposal scope + record store/project 校验；project 提案引用其他项目/user 行的观测 → `evidence-project-mismatch`（high）或显式 `crossProject` 升级；user-scope 提案引用 user 库观测按同库解析（2026-12-31 修订，user 库本身跨项目聚合）；重复 ID → `evidence-observation-ambiguous`（high）。
- `proposal.ts` 的 `evidenceProvenance` 复用同一解析函数，校验 session/signal/source；失配 → `resolved:false`/reason，不再显示 host-hook/observed=1。
- 测试：`evidence-cross-scope.mjs`（跨项目 user 行 → high；project 行仍 missing；同 ID 重复 → ambiguous；同 store 正常 low）；`evidence-provenance.mjs` 或扩展现有测试。

### 3.4 show/list 重新 hydrate 与历史视图（EVIDENCE-002/005/006 + REPLAY-008/009）

- `proposal show`/`list`：对 pending/merged 构造副本，调用 `hydrateReplay` 读取完整 run（不是存储摘要），重算 `stale`/`taskChanged`/`contractChanged`/`candidateVerified`/`verdict`；`verificationStatusOf(proposal, { replayRun })` 使用完整 run；merged 增加 `liveState`/`liveHash`，与 `afterHash` 不一致 → `superseded`/`verified:false`。
- `hydrateReplay` run 缺失：设置 `runMissing:true`、清空/降级 verdict；`passesGate` 在 `proposal.replay.runId` 存在但 run 缺失时不得静默走 before-after；要求 `--force` 并记录 `overrode`（或直接拒绝）。
- pending evidence 编辑：`show/list` 重新计算 `riskNow`/`vetoes`/`evidenceStatus`（或明确 `riskAtPropose` vs `riskNow`）；与 `explain/accept` 一致；`--force` 记录 overrode。
- 测试：`replay-show-consistency.mjs`（artifact-stdin show=L2 与 accept 一致；非 stdin 一致；篡改/不完整 run 都 unverified/拒绝）；`replay-merged-stale.mjs`（替换 Skill 后 show unverified；未替换仍 L2；卡片/contract 变更失效）；`evidence-preview-revalidation.mjs`（改 evidence 后 show/list 与 accept 一致）。

### 3.5 本地信任边界与文档（EVIDENCE-007，P2）

- run 与 ledger 交叉校验（SPEC-22 已做）；queue 行可选 HMAC/适配器 token：`record --source plugin` 要求适配器注入 token（环境变量/文件，agent 不继承），否则降级 `source:'agent'` 或拒绝；至少更新 README/known-limitations 明确“queue/run 是本地明文、source 是调用方声明”。
- 测试：`evidence-authenticity.mjs`：无 token 的 plugin record 降级/拒绝；旧 queue 兼容；run/ledger 不一致拒绝。

### 3.6 兼容与错误码

- 新字段 additive；旧 proposal 无 snapshot/digest → 按当前 queue 重算，显示 `legacy`/`unverifiable`，不伪造历史；旧 merged 无 `proposalDigest` → audit 报 `legacy` 或跳过（不能误报 mismatch）；新 `evidenceStatus` 不影响旧字段。
- 新原因码：`evidence-project-mismatch`、`evidence-observation-ambiguous`、`evidence-observation-missing`/`-session-mismatch`/`-signal-mismatch`/`-source-mismatch`、`replay-run-missing`、`replay-run-integrity-failed` 等（`evidenceStatus` 与 `proposal verify` 的 mismatch 通过输出字段/退出码表达，不另造 refusal 码）。

## 4. 实现清单

| 文件 | 改动点 |
| --- | --- |
| `proposal-propose.ts`/`store.ts` | evidenceSnapshot/evidenceDigest 写入；proposalDigest；writeProposal ledger 字段 |
| `proposal-validate.ts` | `verificationStatusOf` 接受完整 run/evidenceStatus；hydrateReplay runMissing；`replayRunHistory`（与 SPEC-22 协同） |
| `proposal.ts` | show/list 重新 hydrate/重算；evidenceProvenance 复用解析；`riskNow`/`evidenceStatus`；merged liveState |
| `views.ts` | observedSessions 保留 project/storeScope；重复 ID 处理；trace gap 共享 |
| `risk.ts` | evidence 解析按 scope/project；新 escalation；`--force` 记录 |
| `evidence-trust.ts`/`knowledge-state.ts` | 证据分级/投影使用 evidenceStatus；不把 unseen 当 L1 |
| `gc.ts` | pinnedQueueDays 或 `gc:queue-pruned` ledger；stats 关联 |
| `ledger.ts`/`store.ts` | proposal/merged/rejected/rolled_back ledger 字段；audit/verify digest |
| `inspect-audit.ts` | proposal digest 校验/liveState |
| `assets-ui-view.ts`/`inspect-status.ts` | 使用统一 verificationStatus/evidenceStatus（与 SPEC-28 收口） |
| 文档 | README/known-limitations/evidence 指南/team-provider 本地信任边界 |
| 测试 | 新增 6 个文件（见 §5）；扩展 `spec-03-evidence-v2`/`knowledge-lifecycle`/`knowledge-state`/`verification-contract`/`provenance`/`risk-hardening` |

## 5. 测试计划

- `evidence-gc-retention.mjs`：queue GC 后 evidenceSnapshot 仍在、`evidenceStatus=pruned-by-retention`（或 pin 住不删）、ledger 有 `gc:queue-pruned`/pin；show/list/knowledge 一致；删 observation 显示 `missing` 且 accept 拒绝。
- `evidence-cross-scope.mjs`：repo B user 行 → repo A project 提案 high/`evidence-project-mismatch`；user-scope 提案引用 user 行（任意项目 cwd）→ low/complete；project 行仍 missing；跨 store 同 ID → ambiguous；同 store 正常 low。
- `evidence-preview-revalidation.mjs`：改 pending evidence 后 show/list 显示 `riskNow=high`/`evidenceStatus=incomplete`，与 explain/accept 一致；--force 记录 forced/overrode。
- `proposal-ledger-digest.mjs`：正常 accept digest 匹配；改 merged proposal evidence/afterHash → `proposal verify` 报 mismatch（退出码 3）/`audit` 报不一致（退出码 5）；forced 行含 forced/overrode。
- `replay-show-consistency.mjs`：artifact-stdin pending show=L2 与 accept 一致；非 stdin 同样；篡改/不完整 run show 与 accept 都 unverified/拒绝。
- `replay-merged-stale.mjs`：L2 accept 后替换 SKILL.md → show unverified/`superseded`，与 knowledge 一致；未替换仍 L2；卡片/contract 变更失效。
- `evidence-provenance.mjs`/`evidence-authenticity.mjs`：show provenance 校验；无 token plugin record 降级/拒绝；旧 queue 兼容。
- 扩展：`spec-03-evidence-v2.mjs`、`knowledge-lifecycle.mjs`、`knowledge-state.mjs`、`verification-contract.mjs`、`provenance.mjs`、`risk-hardening.mjs`。

## 6. 验收标准

```bash
node --test --test-reporter=tap \
  packages/cli/test/evidence-gc-retention.mjs \
  packages/cli/test/evidence-cross-scope.mjs \
  packages/cli/test/evidence-preview-revalidation.mjs \
  packages/cli/test/proposal-ledger-digest.mjs \
  packages/cli/test/replay-show-consistency.mjs \
  packages/cli/test/replay-merged-stale.mjs \
  packages/cli/test/evidence-provenance.mjs \
  packages/cli/test/evidence-authenticity.mjs
node --test --test-reporter=tap \
  packages/cli/test/spec-03-evidence-v2.mjs \
  packages/cli/test/knowledge-lifecycle.mjs \
  packages/cli/test/knowledge-state.mjs \
  packages/cli/test/verification-contract.mjs \
  packages/cli/test/provenance.mjs \
  packages/cli/test/risk-hardening.mjs
npm run build && npm run typecheck
```

**必须满足**：EVIDENCE-001/002/003/005、REPLAY-008/009 的验收断言通过；EVIDENCE-004/006/007/008 的用例通过；show/list 与 accept/explain 一致；queue GC 可解释；proposal digest 入链；旧数据兼容；没有把“运行中 Agent/本地明文”写成已解决。

## 7. 风险、回滚与未决决策

- **产品决策**：evidence 完整性是否允许 `--force` 越过（当前允许并记录；若要求不可 force 需新增级别）；user scope 跨项目引用是否拒绝/升级（与 SPEC-25/26 的 user scope 决策联动）；queue HMAC/token 是否强制的兼容影响。
- **兼容性**：旧 proposal 无 evidenceSnapshot/proposalDigest；旧 merged 无 digest；旧 queue 行无 project/storeScope；需 legacy 分支。
- **性能**：每次 show/list 重新 hydrate + digest 计算可能增加 I/O；可缓存/按需；不得让 `proposal list` 读取全部 run 文件导致 O(n²)。
- **回滚**：与 SPEC-22 的 runDigest/ledger 字段变更分开 commit；show/list 的 UI 收口在 SPEC-28。
- **外部操作**：无。

## 8. 评审检查表

**Standards 轴**：单一证据解析函数；旧数据兼容；测试隔离；TypeScript；文档同步；不把边界写成已解决；不引入网络/模型。

**Spec 轴**：EVIDENCE-001…008、REPLAY-008/009 逐项覆盖；show/list/accept/explain 一致；GC pin/ledger；命名空间/重复 ID；proposalDigest/forced/overrode 入链；本地信任边界文档；验收命令真实执行。
