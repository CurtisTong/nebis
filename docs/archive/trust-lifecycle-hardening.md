# Nebis P1 Trust Lifecycle Hardening

本文档记录基于 `main` 分支完成的 **P1 Trust Lifecycle Hardening** 工程核对、架构边界、分阶段改造方案与可执行测试结果，覆盖以下 5 个核心领域：

- Transaction Journal 与故障恢复（Stage 2）
- Evidence 独立性、派生置信度与 Auto Merge Quarantine（Stage 3）
- Ledger↔Store 对账、Ed25519 Checkpoint 与损坏边界（Stage 4）
- Team Export Immutable Snapshot、Pack/Symlink 一致性与 Revocation（Stage 5）
- GC 回滚依赖保护与 Backup Safe/Exact Restore 一致性校验（Stage 6）

> **证据与安全边界声明**：
> 1. 本文档引用的测试均为本地离线单测、集成测试与故障注入测试（静态夹具/临时沙箱），**不代表真实宿主端到端验证**。
> 2. 本地 `ledger.jsonl` 哈希链提供**本地防篡改证据（tamper-evidence）**，不等同于不可篡改账本或远端公证；拥有本机完整写权限的攻击者可整链重写，必须依赖外部保存的签名 Checkpoint 才能检测整链重写或截断。
> 3. 本地 CLI 进程无宿主密码学鉴权机制；同权限本地进程仍可调用 `nebis hook` / `nebis record --source plugin` / `nebis import`。内核通过输入边界校验、Evidence v2 绑定、独立性校验与 Auto Merge Quarantine 降低误采纳与自评分风险。

---

## 一、第一阶段：10 模块源码定位与现状核对

| 模块 | 真实入口与核心文件 | 写入调用链 | Gate 调用位置 | 错误处理与恢复 | 对应测试 |
| --- | --- | --- | --- | --- | --- |
| Proposal (`create/show/accept/reject/rollback`) | `packages/cli/src/cli.mjs` → `proposal-propose.mjs`, `proposal.mjs`, `proposal-validate.mjs`, `proposal-apply.mjs`, `views.mjs` | `acquireStoreLock` → `recoverStoreTx` → `beginStoreTx` → `writeSkill`/`appendProposalMemory` → `commitStoreTx` → `moveProposal` → `finishStoreTx` | `judgeProposal` (`proposal-validate.mjs`) 12 步串行门禁；`propose` 前置 `assertNoPendingStoreTx` | `committed` 后 `moveProposal` 抛错保留 journal 由下次 `recoverStoreTx` 幂等 rollForward；`prepared` 失败走 `rollbackSkillTx` | `proposal-crash-recovery.mjs`, `transaction-fault-injection.mjs` |
| Evidence & Provenance | `record.mjs`, `commands-hook.mjs`, `risk.mjs`, `evidence-trust.mjs`, `lifecycle.mjs`, `import.mjs` | `hook`/`record`/`import` → `normalize` (分配 `obs-YYYYMMDD-<12hex>`) → `ingestRecord` → `appendQueue` | `classify()` (`risk.mjs`) 校验 `observationId`、session/signal/source、弱 S2 与 `evidence-not-independent` | 证据异常升级为 `high` 风险（需人工确认）；`record` 拒绝 `--source native-hook/human` | `spec-03-evidence-v2.mjs`, `provenance.mjs`, `evidence-quarantine.mjs` |
| Auto Merge Memory Add | `commands-reflect.mjs` (`autoMergeMemoryAdds`), `reflect-submit.mjs` | `withStoreLock` → 冲突/待处理 Skill/团队策略门禁 → `beginStoreTx` → `appendProposalMemory` → `commitStoreTx` → `moveProposal` → `finishStoreTx` | 无条件 `teamPolicyInvalid` fail-closed；`detectConflicts`；`proposals/pending/` skill 变更；证据/置信度校验与 `classify() === 'low'` | 命中风险/证据异常（含 `no-observed-session`）/冲突/待处理 Skill 时保留在 `proposals/pending/` 并写入 `quarantine` 字段与 `proposal:quarantined` 账本事件 | `evidence-quarantine.mjs`, `reflect-submit.mjs`, `risk-hardening.mjs` |
| Transaction Journal & Recovery | `store-lock.mjs`, `store.mjs`, `util.mjs` | `.tx/active.json` (`writeJsonAtomic` + `fsync`)；支持 `proposal.accept` 与 `proposal.rollback` | 写入命令均校验 `assertNoPendingStoreTx`；`recoverStoreTx` 在 `.lock` 下执行 | `CORRUPT`/`INVALID`/`UNKNOWN` fail-closed 不删 journal；人工 `doctor --recover-tx --write` 归档至 `.tx/quarantine/` | `store-transaction.mjs`, `transaction-recovery.mjs`, `transaction-fault-injection.mjs` |
| Store Mutation & Versions | `store.mjs`, `store-memory.mjs`, `util.mjs` | `writeSkill` 先 `snapshotSkill` 到 `versions/<skill>/<12hex>.md` 再原子替换；`writeJsonl` 使用随机临时文件 + `fsync` + `rename` | `assertMemoryComplete`、`assertSkillFrontmatter`、`skillFence`、`memoryFence` | `rollbackSkillTx` 幂等恢复且不把中止内容写入 `versions/` | `store-transaction.mjs`, `transaction-fault-injection.mjs` |
| Ledger | `ledger.mjs`, `inspect-doctor.mjs`, `skill-admission-audit.mjs` | `appendLedger` → `.tx/ledger-append.lock` → `assertJsonlComplete` → `nebis-ledger/v1` 哈希链追加 + `fsync` | `doctor` 与 `report --skill-admissions` 校验 `inspectJsonlTail` + `verifyLedgerIntegrity` | 尾部断行可 `doctor --repair-ledger --write` 隔离修复；中段篡改仅告警不自动修复 | `ledger-integrity.mjs`, `ledger-ops-hints.mjs`, `spec-17-trust-integrity.mjs`, `ledger-reconciliation-checkpoint.mjs` |
| Team Policy & Admission | `team.mjs`, `team-policy.mjs`, `team-signature.mjs`, `skill-package.mjs`, `skill-trust.mjs`, `skill-admission.mjs` | `loadTeamNode`（含 `extends` 多层继承与 `roots`）→ `diagnoseTeamSkills` → `preflightTeamHostExport` → `skill:admission` 账本 | 统一阻断硬红线（签名、摘要、allow/deny、secrets、local-path、静态规则） | 任何无效策略/断裂继承/签名失败均 fail-closed（exit 3） | `team-policy-snapshot.mjs`, `team-signature.mjs`, `spec-15`, `spec-16`, `spec-17` |
| Export / Export-Pack & Revocation | `export.mjs`, `export-links.mjs`, `export-pack.mjs`, `commands-export.mjs` | `export --write` 冻结团队技能到只读 `<store>/exports/snapshots/<packageDigest>/<skill>/` 并链接；`export --pack --write` 写入 zip + `pack-manifest.json` | 导出前后重算 `packageDigest`；`export --pack` 对齐 `mandatory` 团队策略优先权 | 撤销/拒绝时清理直连、继承 `extends` 与快照 symlink，并清理旧 `.zip`；拒绝/单技能导出同步 manifest | `team-export-snapshot-revocation.mjs`, `workbuddy.mjs`, `smoke-scope-team.mjs` |
| GC | `gc.mjs`, `commands-maintenance.mjs` | `withStoreLock` → `planGc` → `applyGc` | `applyGc` 内部强制 `assertNoPendingStoreTx`；`pinnedVersions` 保护 `merged`/`pending`/`restore:`/`rollback:` 与真实 rollback 目标 | `batch:pruned` 写账本失败（含损坏账本）fail-closed，不删除 batch 文件 | `gc-and-restore-consistency.mjs`, `rfc-guards.mjs` |
| Backup / Restore | `backup.mjs`, `commands-backup.mjs` | `ops backup` SHA-256 镜像打包；`ops restore` 支持 Safe（默认）与 Exact（`--exact`）模式 | 拒绝恢复到存在 `.tx/active.json` 的存储；恢复后自动执行 `verifyRestoredStoreConsistency` | Exact 模式将 `extra[]` 移入 `.restore-quarantine/<stamp>/`（可恢复） | `backup-restore.mjs`, `gc-and-restore-consistency.mjs` |

---

## 二、分阶段改造详情与验收标准

### 阶段二：事务可靠性（Commit `17db2aa`）

- **源码位置**：`packages/cli/src/util.mjs`, `store-lock.mjs`, `store.mjs`, `proposal.mjs`, `views.mjs`, `commands-reflect.mjs`
- **风险说明**：
  1. `proposal.mjs` 在 `moveProposal` 落盘 `merged/<id>.json` 后若 unlink 或 ledger 失败，原逻辑错误调用 `finishStoreTx()` 删掉 `committed` journal，导致下次恢复无法 rollForward。
  2. `prepared` 阶段 skill 回滚原调用 `writeSkill`，会追加额外 `skill:write` 账本行并将未提交内容快照进 `versions/`；恢复中途再崩会重复写账本。
  3. `rollbackMergedProposal` 与 `autoMergeMemoryAdds` 未纳入事务 journal；`writeJsonl` 缺少随机临时后缀与 `fsync`。
- **修改方案**：
  - 新增幂等 `rollbackSkillTx()`（状态已匹配时直接 no-op，不写 `versions/`；补偿账本事件按 `eventId` 去重并先于磁盘变更写入，确保中途再次崩溃可安全重入）。
  - `moveProposal` 在 `merged/` 已落盘后抛错时保留 `committed` journal。
  - `VALID_TX_OPS` 支持 `proposal.rollback`，为 `rollbackMergedProposal` 和 `autoMergeMemoryAdds` 接入两阶段 journal。
  - `writeJsonl` 增加随机临时后缀与 `fs.fsyncSync`。
- **测试**：`packages/cli/test/transaction-fault-injection.mjs`（覆盖全部 7 类故障注入场景：journal 创建后崩、各文件写入后崩、ledger 写入前后崩、journal 清理前崩、recovery 中途再崩、双进程并发恢复、重复执行 recovery；另含 prepared add 补偿写入后、目录清理前再次崩溃）。
- **验收标准**：Recovery 幂等、零重复 Merge、零重复/错误 Ledger Event、Store 与 Proposal 状态一致（`prepared` memory 由重试 accept 收敛）、既有 `versions/` 回滚目标不受破坏。

### 阶段三：Evidence 独立性与 Auto Merge Quarantine（Commit `0e7a856`）

- **源码位置**：`packages/cli/src/lifecycle.mjs`, `evidence-trust.mjs`, `risk.mjs`, `proposal.mjs`, `import.mjs`, `commands-reflect.mjs`, `packages/skill/skills/nebis/references/risk-rules.md`
- **风险说明**：
  1. `confidenceOf()` 原用 `evidence.length`，同一 `session` 或同一 `taskId` 的重复引用可虚增派生置信度。
  2. `classify()` 原未校验多条 evidence 的 session/task 独立性，也未区分输出声明与派生置信度。
  3. `import --draft` 生成草稿未携带刚分配的 `observationId`；`proposal show` 未按 `observationId` 查精确记录。
  4. `autoMergeMemoryAdds` 未检查活跃记忆冲突、待处理 skill 变更，也缺少无条件 `teamPolicyInvalid` fail-closed 拦截。
- **修改方案**：
  - `lifecycle.mjs` 新增 `independentEvidenceOf()`、`evaluateConfidence()`，`confidenceOf()` 按独立 `(session, taskId)` 去重计数。
  - `risk.mjs` 在 `classify()` 中检测 `evidence-not-independent` 并返回 `confidenceAssessment: { declared, derived, overclaimed }`；同步更新 `risk-rules.md`。
  - `import.mjs` 在 `buildDraftProposal` 绑定 `observationId`；`proposal.mjs` 精确解析 `observedRecords[observationId]`。
  - `commands-reflect.mjs` 补齐 `teamPolicyInvalid` fail-closed（直接禁用自动合并，不写隔离标记）与 `detectConflicts` 冲突检测、`proposals/pending/` skill 变更检测；后两类及 `no-observed-session`/风险/证据异常拦截将提案标记为 `quarantine: { reason, at, source: 'auto-merge' }`（留在 `pending/` 供人工审阅）并追加 `proposal:quarantined` 账本事件。
- **测试**：`packages/cli/test/evidence-quarantine.mjs` + `reflect-submit.mjs` + `spec-03-evidence-v2.mjs` + `smoke-contracts-cli.mjs`。

### 阶段四：Ledger 对账、Checkpoint 与损坏测试（Commit `dbbab48`）

- **源码位置**：`packages/cli/src/ledger.mjs`, `packages/cli/src/inspect-doctor.mjs`
- **风险说明**：
  1. 原无 Ledger↔Store 对账，绕过账本直接修改磁盘的 skill、memory 或 merged proposal 无法从账本一致性视角发现。
  2. 原无 Checkpoint 结构与外部签名验证接口，无法对抗整链重写或截断。
- **修改方案**：
  - `ledger.mjs` 新增纯函数 `reconcileLedgerWithStore()`，将 `memory:add` / `memory:amend` / `memory:promote` 视为有效 memory 事件，接入 `doctor --json` 的 `ledgerReconciliation` 字段（容错读取损坏 `memory.jsonl`）。
  - 新增 `nebis-ledger-checkpoint/v1` 数据结构及 `createLedgerCheckpoint` / `signLedgerCheckpoint` / `verifyLedgerCheckpoint`（基于 Node.js 内置 `node:crypto` Ed25519，零新依赖）。
- **整链重写检测边界**：
  - **本地 Hash Chain 单独校验（`verifyLedgerIntegrity`）**：可检测尾部断行、中段字段篡改、删行、乱序、重复 `eventId` 和旧前缀篡改；**无法检测拥有本机写权限者从 genesis 重算整条链**。
  - **外部签名 Checkpoint 校验（`verifyLedgerCheckpoint`）**：当验证方持有外部保存的签名 Checkpoint 时，整链重写触发 `checkpoint-chain-diverged`，截断回退触发 `checkpoint-ledger-truncated`。
- **测试**：`packages/cli/test/ledger-reconciliation-checkpoint.mjs` + `ledger-integrity.mjs` + `spec-17-trust-integrity.mjs`。

### 阶段五：Team Export Immutable Snapshot 与 Revocation（Commit `296380b`）

- **源码位置**：`packages/cli/src/team.mjs`, `export.mjs`, `export-links.mjs`, `commands-export.mjs`, `export-pack.mjs`, `skill-admission.mjs`, `skill-trust.mjs`, `inspect-doctor.mjs`
- **风险说明**：
  1. 导出后 symlink 直接指向可变 `<teamRoot>/skills/<name>`，存在导出后篡改（TOCTOU）敞口。
  2. `export-pack.mjs` 原先收集 project skills 导致项目技能静默覆盖 `mandatory` 团队策略，且不清理已撤销的旧 `.zip`、不记录 pack manifest。
  3. `extends` 继承父团队技能未进入 `diagnoseTeamSkills` 准入集合，且撤销后 `export-links.mjs` 不清理指向父目录的 symlink。
- **修改方案**：
  - `export.mjs` 新增 `materializeTeamSkillSnapshot()`：导出前重验 `packageDigest`，将团队技能冻结复制到只读（`0444`）内容寻址目录 `<store>/exports/snapshots/<packageDigest>/<skill>/`，宿主 symlink 指向不可变快照。
  - `team.mjs` 暴露继承链 `roots`；`skill-admission.mjs` + `skill-trust.mjs` 将继承技能与撤销列表纳入统一诊断与准入。
  - `export-links.mjs` 支持清理直连、继承 `extends` 与快照目录的已撤销/已撤回 symlink。
  - `export-pack.mjs` 对齐 `mandatory` 团队策略优先级、写出 `pack-manifest.json`（含 `policyHash`、`packageDigest`、`zipSha256`）、在重导出与拒绝时清理旧 `.zip` 并同步 manifest、单技能导出保留其余 manifest 条目，并新增 `inspectPackManifestRevocations()`（只报告仍存在的 zip）。
  - `inspect-doctor.mjs` 输出 `staleExports`（活撤销链接、含撤销技能的旧 pack 及宿主缓存重载警告）。
- **测试**：`packages/cli/test/team-export-snapshot-revocation.mjs` + `smoke-scope-team.mjs` + `spec-15/16/17` + `workbuddy.mjs`。

### 阶段六：GC 保护与 Backup Safe/Exact Restore（Commit `3134871`）

- **源码位置**：`packages/cli/src/gc.mjs`, `backup.mjs`, `commands-backup.mjs`, `cli.mjs`, `cli-flags.mjs`, `inspect-doctor.mjs`
- **风险说明**：
  1. `applyGc` 未在函数内部强制 `assertNoPendingStoreTx`；`pinnedVersions` 遗漏 `rollback:` 历史版本；`batch:pruned` 写账本异常被静默吞错导致 batch 被删却无记录。
  2. `ops restore` 原仅有保留 `extra[]` 的 Safe 模式，覆盖旧备份时易残留新 `proposals/merged/` 与 `skills/` 造成跨文件漂移，且缺少恢复后一致性检查。
- **修改方案**：
  - `gc.mjs`：`applyGc({ write: true })` 内部强制 `assertNoPendingStoreTx`；`pinnedVersions` 补充保护 `rollback:` 引用版本及真实 `restore:<targetHash> (rollback:<id>)` 的回滚目标；`batch:pruned` 写账本失败（含 torn tail / 中段损坏）直接 fail-closed 且不删除 batch。
  - `backup.mjs` + `commands-backup.mjs`：显式区分 **Safe Restore**（默认，保留 `extra[]`）与 **Exact Restore**（`--exact --write`，将 `extra[]` 移入 `<store>/.restore-quarantine/<stamp>/`，可恢复）；恢复后自动执行 `verifyRestoredStoreConsistency()` 检查 Store、Ledger 与 Proposal 一致性。
- **测试**：`packages/cli/test/gc-and-restore-consistency.mjs` + `backup-restore.mjs` + `rfc-guards.mjs` + `smoke-contracts-cli.mjs`。

---

## 三、可执行测试结果汇总

所有新增测试均已接入根目录 `package.json` 的 `npm test`：

| 阶段 | 新增测试文件 | 验证命令 | 结果 |
| --- | --- | --- | --- |
| Stage 2 | `packages/cli/test/transaction-fault-injection.mjs` | `node --test packages/cli/test/transaction-fault-injection.mjs` | 8/8 通过 |
| Stage 3 | `packages/cli/test/evidence-quarantine.mjs` | `node --test packages/cli/test/evidence-quarantine.mjs` | 5/5 通过 |
| Stage 4 | `packages/cli/test/ledger-reconciliation-checkpoint.mjs` | `node --test packages/cli/test/ledger-reconciliation-checkpoint.mjs` | 4/4 通过 |
| Stage 5 | `packages/cli/test/team-export-snapshot-revocation.mjs` | `node --test packages/cli/test/team-export-snapshot-revocation.mjs` | 3/3 通过 |
| Stage 6 | `packages/cli/test/gc-and-restore-consistency.mjs` | `node --test packages/cli/test/gc-and-restore-consistency.mjs` | 2/2 通过 |
| 全量回归 | `package.json` (`npm test` + disclosure 闸门 + 版本号一致) | `node --test` + `smoke*.mjs` + `registry` + `provider-gbrain` + `release.test.mjs` | 全绿 |
