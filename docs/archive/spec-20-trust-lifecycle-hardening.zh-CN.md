# SPEC-20：信任生命周期加固（事务恢复、证据隔离、账本对账、不可变快照与恢复一致性）

| 字段 | 内容 |
| --- | --- |
| **编号** | SPEC-20 |
| **状态** | 已完成（2026-12-28；基线 `f6aba75`，工程记录见 [trust-lifecycle-hardening.md](./trust-lifecycle-hardening.md)） |
| **优先级** | P0（事务故障恢复、账本对账与签名 Checkpoint、不可变导出快照）+ P1（证据独立性与自动合并隔离、GC 保护与精确恢复） |
| **关联** | [RFC-0002](../rfc-0002-long-term-positioning-and-slimming.zh-CN.md) · [RFC-0003](../rfc-0003-agent-skills-trust-positioning.zh-CN.md) · [SPEC-03](../spec-03-evidence-v2-and-opencode-filter.zh-CN.md) · [SPEC-15](../spec-15-per-skill-trust-report-and-unified-admission.zh-CN.md) · [SPEC-16](../spec-16-enterprise-governance-control-plane.zh-CN.md) · [SPEC-17](../spec-17-skill-package-integrity-and-audit-chain.zh-CN.md) |

---

## 1. 背景与安全边界

在 [SPEC-17](../spec-17-skill-package-integrity-and-audit-chain.zh-CN.md) 补齐整包摘要、统一 `AdmissionResult` 与本地哈希链账本后，针对真实写入链路与故障恢复路径的深度审查暴露出五类工程缺口：

1. **事务边界与恢复幂等性缺口**：`moveProposal` 在 `merged/` 落盘后若清理或写账本失败，会误删 `committed` 日志导致无法 rollForward；`prepared` 阶段技能回滚直接复用 `writeSkill` 会污染 `versions/` 并追加重复账本事件；`rollbackMergedProposal` 与 `autoMergeMemoryAdds` 未纳入两阶段日志；`writeJsonl` 缺少随机临时后缀与 `fsync`。
2. **证据独立性与自动合并门禁缺口**：`confidenceOf()` 按原始 `evidence.length` 计数，同 `session`/`taskId` 重复引用会虚增派生置信度；`autoMergeMemoryAdds` 缺少活跃记忆冲突检测、待处理技能变更拦截与无条件 `teamPolicyInvalid` fail-closed，且被拒提案缺少隔离态追踪。
3. **账本对账与整链重写盲区**：`verifyLedgerIntegrity()` 仅校验 `ledger.jsonl` 自身，无法发现绕过账本直接修改磁盘造成的 Store↔Ledger 漂移；缺少可外置锚定的签名 Checkpoint，无法检测本机高权限攻击者的整链重写或截断。
4. **团队导出 TOCTOU 与撤销残留**：`export --write` 符号链接直接指向可变 `<teamRoot>/skills/<name>`；`export --pack` 存在项目技能覆盖 `mandatory` 团队策略及旧 `.zip` 残留问题；`extends` 父团队技能与撤销列表未完整纳入准入与清理。
5. **GC 与备份恢复一致性缺口**：`applyGc` 未在内部强制检查未决事务且遗漏 `rollback:` 历史版本保护；`ops restore` 仅保留额外文件（Safe 模式），覆盖旧备份时易引入跨文件漂移，且缺少恢复后一致性校验。

本 SPEC 在严格遵守 [AGENTS.md](../../AGENTS.md) 离线边界（不引入模型调用、外部凭据、后台常驻进程或新顶层命令）的前提下，逐一收口上述契约。

### 1.1 安全与证据边界声明

- **离线验证边界**：本 SPEC 配套测试为本地离线单测、集成测试与故障注入测试（临时沙箱与夹具），不替代真实宿主端到端验证或真实项目 L3 效果评测。
- **防篡改边界**：`ledger.jsonl` 哈希链提供**本地防篡改证据（tamper-evidence）**，不等同于不可篡改远端公证；本机完全写权限攻击者的整链重写必须依赖外部保存的 Ed25519 签名 Checkpoint 检出。
- **本地进程边界**：CLI 无宿主密码学鉴权，同权限本地进程仍可调用 `hook`/`record`/`import`；内核通过输入边界校验、Evidence v2 绑定、独立性校验与 Auto Merge Quarantine 降低误采纳与自评分风险。

---

## 2. 事务日志与故障恢复加固（Commit `17db2aa`）

**核心文件**：`packages/cli/src/util.mjs`、`store-lock.mjs`、`store.mjs`、`proposal.mjs`、`views.mjs`、`commands-reflect.mjs`

### 2.1 两阶段日志契约

- 日志路径：`<storeRoot>/.tx/active.json`，所有状态切换使用 `writeJsonAtomic(..., { fsync: true })`。
- 合法操作与阶段：
  - `VALID_TX_OPS = ['proposal.accept', 'proposal.rollback']`
  - `VALID_TX_PHASES = ['prepared', 'committed']`
- 五态分诊：`inspectStoreTx()` 区分 `ABSENT` / `VALID` / `CORRUPT` / `INVALID` / `UNKNOWN`；对 `CORRUPT` / `INVALID` / `UNKNOWN` 严格 fail-closed 且不删除日志，人工通过 `nebis doctor --recover-tx --write` 归档至 `.tx/quarantine/` 并记录 `tx:quarantined`。
- 覆盖范围：`proposal.accept`、`proposal.rollback`（`rollbackMergedProposal`）与 `autoMergeMemoryAdds` 均受 `.lock` 与两阶段日志保护；`writeJsonl` 使用随机临时文件后缀 + `fs.fsyncSync` + 原子 `rename`。

### 2.2 幂等回滚与前滚规则

- **`prepared` 阶段回滚**：新增 `rollbackSkillTx()`（`store.mjs`），在恢复前比对磁盘现状，若已恢复则直接 no-op；回滚时不把未提交内容快照进 `versions/`，补偿账本事件按 `eventId` 去重并先于磁盘变更写入，确保恢复中途再次崩溃可安全重入。
- **`committed` 阶段前滚**：`moveProposal` 在 `proposals/merged/<id>.json` 落盘后若 unlink 或写账本抛错，**保留 `committed` journal**，由下次 `recoverStoreTx` 调用 `settleProposalIdempotent()` 完成残留清理与按 `eventId` 去重的账本补写。
- **`prepared` 阶段 memory accept**：恢复仅清理 journal，不自动撤销已追加的 `memory.jsonl` 行；提案保持 `pending/`，下一次 accept 通过 `appliedMemory` 识别已写条目并以已生效 ID 完成合并，不重复追加。

---

## 3. Evidence 独立性、派生置信度与自动合并隔离（Commit `0e7a856`）

**核心文件**：`packages/cli/src/evidence-trust.mjs`、`lifecycle.mjs`、`risk.mjs`、`proposal.mjs`、`import.mjs`、`commands-reflect.mjs`、`packages/skill/skills/nebis/references/risk-rules.md`

### 3.1 独立性校验与派生置信度

- `evidence-trust.mjs` 新增 `evaluateEvidenceIndependence(evidence, observedRecords)`：基于证据项及其绑定 `observedRecords[observationId]` 解析 `session` 与 `taskId`，检测重复 `session` 与重复 `taskId`。
- `lifecycle.mjs` 新增 `independentEvidenceOf()` 与 `evaluateConfidence()`：`confidenceOf()` 改为按独立 `(session, taskId)` 去重计数，防止同一会话或同一任务的重复引用虚增派生置信度。
- `risk.mjs` 的 `classify()` 接入 `evidence-not-independent` 升级规则（命中时升级为 `high` 风险，需人工审阅），并输出结构化评估字段：

```js
confidenceAssessment: {
  declared: 'low' | 'medium' | 'high' | null,
  derived: 'low' | 'medium' | 'high',
  overclaimed: boolean
}
```

- `import.mjs` 的 `buildDraftProposal()` 自动绑定内核签发的 `observationId`；`proposal.mjs`（`proposal show`）精确按 `observedRecords[observationId]` 解析证据来源与可信等级。

### 3.2 Auto Merge Quarantine 契约

`commands-reflect.mjs` 的 `autoMergeMemoryAdds()` 增加三项硬拦截：

1. **团队策略无效无条件 fail-closed**：`teamPolicyInvalid` 时直接拒绝自动合并。
2. **活跃记忆冲突拦截**：调用 `activeMemoryConflictKeys(scope, proposal, entries)`（基于 `conflicts.mjs`），命中冲突即跳过自动合并，原因码 `memory-conflict(<keys>)`。
3. **待处理技能变更拦截**：存在未审结 `proposals/pending/` 技能提案时拦截，原因码 `pending-skill-changes(<ids>)`。

命中的风险、证据异常、冲突或待处理技能拦截不再静默丢弃，而是保留在 `proposals/pending/` 中供人工审阅，同时：

- 在提案对象上写入隔离元数据：`quarantine: { reason, at, source: 'auto-merge' }`；
- 追加 `proposal:quarantined` 账本事件。

触发 `quarantine` 的自动合并拦截包括：待处理技能变更、`no-observed-session`、`evidence-not-observed`、各类 `evidenceSkipReason`（来源不可信、弱反馈、重复/无效证据会话等）、`confidence-not-earned`、活跃记忆冲突、`risk-refused` 与 `risk !== 'low'`。仅跳过并保留 `pending/`、不写隔离元数据的拦截为：`invalid-shape`、`confidence-below-threshold`、`interrupted-memory-change` 与 `gate:*`。

`teamPolicyInvalid` 为更早的全局门禁：直接禁用本轮自动合并并保留提案原状，不写入 `quarantine` 元数据或 `proposal:quarantined` 事件。

---

## 4. Ledger↔Store 对账与签名 Checkpoint（Commit `dbbab48`）

**核心文件**：`packages/cli/src/ledger.mjs`、`inspect-doctor.mjs`

### 4.1 Store↔Ledger 交叉对账

`ledger.mjs` 新增纯函数 `reconcileLedgerWithStore({ ledgerFile, mergedProposals, rolledBackProposals, memoryEntries, skills })`（无 `store.mjs` 循环依赖），核对持久化存储与 `ledger.jsonl` 之间的一致性：

- 校验 `proposals/merged/` 均有对应 `proposal:merged` 事件（缺失报 `missing-merged-event`）；
- 校验 `proposals/rolled_back/` 均有对应 `proposal:rolled_back` 事件；
- 校验活跃 `memory.jsonl` 条目与 `memory:add` / `memory:amend` / `memory:promote` 事件匹配；
- 校验非生成型 `skills/`（排除 `nebis-memory`、`nebis-index`）均有 `skill:write` 事件。

对账结果直接挂入现有 `nebis doctor --json` 的 `ledgerReconciliation.<scope>` 字段（不新增 `--verify-tx` 等冗余顶层 flag），且对损坏的 `memory.jsonl` 做容错读取。

### 4.2 Ed25519 签名 Checkpoint（`nebis-ledger-checkpoint/v1`）

使用 Node.js 内置 `node:crypto` Ed25519（零外部依赖）提供三个核心原语：

- `createLedgerCheckpoint(file, { scope, createdAt, keyId })`：要求当前账本先通过 `verifyLedgerIntegrity()`，生成规范化摘要对象：

```js
{
  format: 'nebis-ledger-checkpoint/v1',
  schema: 1,
  scope: 'project' | 'user',
  mode: string,
  seq: number,
  eventId: string | null,
  headHash: string | null,
  recordCount: number,
  createdAt: string,
  keyId: string | null,
  signature: string | null
}
```

- `signLedgerCheckpoint(checkpoint, privateKey, { keyId })`：对 `nebis-ledger-checkpoint/v1\n` + 规范化 JSON 负载做 Ed25519 签名，附加 `algorithm: 'ed25519'` 与 Base64 `signature`。
- `verifyLedgerCheckpoint(checkpoint, { publicKeys, file })`：校验格式、可选 Ed25519 签名以及本地账本连续性。规范化失败原因码：
  - `checkpoint-invalid` / `checkpoint-format-unsupported`
  - `checkpoint-unsigned` / `checkpoint-untrusted-key` / `checkpoint-signature-invalid`
  - `checkpoint-ledger-damaged`（本地链自身损坏）
  - `checkpoint-ledger-truncated`（账本缺失该 `seq`，表明截断或重置）
  - `checkpoint-chain-diverged`（同 `seq` 的 `hash` 或 `eventId` 不一致，表明整链重写）

---

## 5. Team Export 不可变快照、Pack 清单与撤销传播（Commit `296380b`）

**核心文件**：`packages/cli/src/team.mjs`、`export.mjs`、`export-links.mjs`、`commands-export.mjs`、`export-pack.mjs`、`skill-admission.mjs`、`skill-trust.mjs`、`inspect-doctor.mjs`

### 5.1 不可变只读导出快照

- `export.mjs` 新增 `materializeTeamSkillSnapshot()`：在导出团队技能前重验整包 `packageDigest`，并将技能目录冻结复制到内容寻址只读目录（文件权限 `0444`）：
  `<store>/exports/snapshots/<packageDigest>/<skill>/`
- 宿主目录的符号链接改为指向上述不可变快照目录而非可变 `<teamRoot>/skills/<name>`，阻断导出后团队检出目录被外部修改导致的 TOCTOU 漂移；当项目级常驻技能副本接管同名非强制团队技能、或移除项目副本恢复团队快照、以及非 `core` 技能降级出预算时，`export-links.mjs` 统一支持快照链接的接管、恢复与清理。

### 5.2 继承链准入与撤销清理

- `team.mjs` 暴露多层 `extends` 继承链的 `roots` 列表；`skill-admission.mjs` 与 `skill-trust.mjs` 将继承技能与撤销列表统一纳入 `diagnoseTeamSkills` 与准入判定。
- `export-links.mjs` 扩展撤销与悬空链接清理范围，统一清理指向直连团队目录、父团队 `extends` 目录以及 `exports/snapshots/` 快照目录的已撤销/已撤回 symlink。

### 5.3 Pack 清单、策略优先级与陈旧导出诊断

- `export-pack.mjs` 对齐 `mandatory` 团队策略优先权，禁止本地项目技能静默覆盖强制团队技能。
- `export --pack --write` 同步写出 `pack-manifest.json`（记录 `policyHash`、`packageDigest`、`zipSha256` 等元数据），并在重导出或准入拒绝时清理已失效的旧 `.zip`。
- 准入拒绝仅按实际删除成功的 `.zip` 从 `pack-manifest.json` 移除对应条目（保留未能删除的文件以免 `staleExports` 漏报，且保留原 manifest 的 `manifestVersion`/`policyHash` 不将存量旧包归因于被拒绝的新策略）；`--skill` 单技能导出保留其余仍存在的 manifest 条目，避免截断审计视图。
- 新增 `inspectPackManifestRevocations()`；`inspect-doctor.mjs` 在诊断输出中新增 `staleExports`，集中报告活撤销链接、含已撤销技能的旧 pack 以及宿主内存缓存重载提示。
- `inspectPackManifestRevocations()` 仅对仍存在的 `.zip` 报告旧 pack，避免 manifest 残留条目造成 `staleExports` 误报。

---

## 6. GC 回滚保护与 Backup Safe/Exact Restore 一致性（Commit `3134871`）

**核心文件**：`packages/cli/src/gc.mjs`、`backup.mjs`、`commands-backup.mjs`、`cli.mjs`、`cli-flags.mjs`、`inspect-doctor.mjs`

### 6.1 GC 回滚依赖与写账本原子保护

- `applyGc({ write: true })` 在函数内部强制执行 `assertNoPendingStoreTx()`，防止在未决事务状态下清理历史文件。
- `pinnedVersions` 除保护 `merged`/`pending`/`restore:` 引用的快照外，补充保护 `rollback:` 引用的历史版本，并对真实 `proposal rollback` 写入的 `restore:<targetHash> (rollback:<id>)` 同时固定目标版本，避免回滚目标被误删。
- `batch:pruned` 账本写入异常（torn tail 或中段损坏/不可读账本）不再静默吞错，改为在删除任何 batch 文件前 fail-closed。

### 6.2 Safe / Exact Restore 模式与恢复后一致性校验

- 拒绝恢复到存在活跃 `.tx/active.json` 的目标存储。
- `nebis ops restore` 显式区分两种恢复模式：
  - **Safe Restore（默认）**：仅按备份清单恢复并校验 SHA-256，保留目标存储中多出的 `extra[]` 文件。
  - **Exact Restore（`--exact --write`）**：将目标存储中的 `extra[]` 文件移入可逆隔离区 `<store>/.restore-quarantine/<stamp>/`，消除覆盖旧备份后残留新提案/技能造成的跨文件漂移。
- 恢复完成后自动执行 `verifyRestoredStoreConsistency()`，校验恢复后的 Store、Ledger 与 Proposal 状态一致性。

---

## 7. 测试矩阵与验收

所有新增测试已接入根目录 [package.json](../../package.json) 的 `npm test`：

| 领域 | 新增测试文件 | 覆盖重点 |
| --- | --- | --- |
| 事务故障恢复 | `packages/cli/test/transaction-fault-injection.mjs` | 7 类崩溃点注入（journal 建后、各文件写后、ledger 前后、清理前、恢复中途再崩、双进程并发恢复、重复恢复幂等），含 add 补偿写入后再次崩溃 |
| 证据独立性与隔离 | `packages/cli/test/evidence-quarantine.mjs` | 同 session/task 虚增拦截、`confidenceAssessment`（含 `declared: null`）、`import --draft` 绑定、无效策略禁用与 no-observed/冲突/待审 skill 隔离及 `quarantine` 落盘 |
| 账本对账与 Checkpoint | `packages/cli/test/ledger-reconciliation-checkpoint.mjs` | Store↔Ledger 缺失事件检出、`memory:promote` 对账、Ed25519 Checkpoint 签验、整链重写（`checkpoint-chain-diverged`）与截断（`checkpoint-ledger-truncated`）检测 |
| 不可变快照与撤销 | `packages/cli/test/team-export-snapshot-revocation.mjs` | `exports/snapshots/` 只读快照、TOCTOU 防护、`extends` 继承撤销清理、`pack-manifest.json` 与 `doctor` `staleExports`、单技能/准入拒绝后的 manifest 一致性 |
| GC 与恢复一致性 | `packages/cli/test/gc-and-restore-consistency.mjs` | `applyGc` 未决事务拦截、真实 rollback target 保护、torn/corrupt ledger fail-closed、`batch:pruned`、Safe/Exact Restore 与 `.restore-quarantine/` |

---

## 8. 已知剩余边界与非目标

以下事项明确不在本 SPEC 范围内，留待后续独立评估或按门槛推进：

1. **非 Proposal 写路径事务化**：`versions --restore`、`promote`、`audit --rollback`、`governMemory` 目前具备 `assertNoPendingStoreTx` 守卫，但尚未接入独立两阶段事务日志；`proposal accept --all` 保持交互式逐条事务 + fail-fast，不做跨提案大事务。
2. **非 Team 本地导出准入边界**：`preflightTeamHostExport` 仍以 `scope === 'project' && team.configured` 为阻断边界；个人/非团队本地导出返回 `applicable: false`、`skillTrust: null`，不执行团队准入诊断，保持原有本地导出行为且不阻断。
3. **中心化控制面与实时推送**：本仓库不引入后台守护进程、在线 RBAC/审批流或远端托管账本；对 `--pack` 上传拷贝型宿主（如 WorkBuddy）的撤销仍依赖 `doctor` `staleExports` 告警与人工重传。
4. **真实世界效果与采用门槛**：真实项目 + 真实模型的 L3 效果评测、Windows/Cursor 真机兼容验证，以及 RFC-0003 阶段 1→2 要求的 ≥3 个真实独立团队试点证据，仍按 [阶段 2 后续规划](../plan-2026-12-26-post-phase2-adoption-and-phase3.zh-CN.md) 独立推进。
5. **对账与 Checkpoint 的呈现方式**：`ledgerReconciliation` 目前只写入 `doctor --json`，不进入文本摘要、`defects` 或退出码；Ed25519 Checkpoint 仅提供 `ledger.mjs` 库原语，尚无独立 CLI 命令、远端锚定存储或自动轮换流程。
