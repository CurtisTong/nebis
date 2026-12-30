# SPEC-26：Skill 撤销状态机、版本化 Tombstone 与失效传播

| 字段 | 内容 |
| --- | --- |
| **编号** | SPEC-26 |
| **状态** | **已通过**（2026-12-30；两轴复评 0 blocking，证据见 [进度账本](./audit-remediation-progress.zh-CN.md)） |
| **优先级** | **P1**（REVOCATION-001…006）+ P2（REVOCATION-007…016） |
| **依赖** | SPEC-21（清理失败 ledger/恢复）、SPEC-24（Evidence/Proposal 审计）、SPEC-25（统一 Policy/已准入视图） |
| **基线** | 审计基线 `e5f200f`；当前 HEAD `f963d30` |
| **审计输入** | [report-revocation.md](../audit-2026-12-29/report-revocation.md) · [SUMMARY.md](../audit-2026-12-29/SUMMARY.md) · [audit-fix-plan.md](../audit-2026-12-29/audit-fix-plan.md) WP-06 · [ACCEPTANCE-TESTS.md](../audit-2026-12-29/ACCEPTANCE-TESTS.md) P1/P2 表 |
| **写范围** | `packages/cli/src/{team,team-policy,skill-admission,skill-trust,export,export-links,export-pack,export-primitives,commands-export,inspect-doctor,inspect-doctor-text,doctor-diagnosis,stale?}.ts`、`packages/registry/src/*`、对应测试/文档；不写 Replay/Evidence 判定（SPEC-22/23/24）、不写 Policy 计算（SPEC-25） |

## 1. 背景与问题

- **REVOCATION-001（P1）**：`export --scope user` / 默认 user-scope `export --pack` 绕过 team 撤销；user store 同名旧技能被导出/打包；doctor 不扫描 user host 根（E4）。
- **REVOCATION-002（P1）**：Host 目录副本（非符号链接）既不清理也不检测，`hostCacheWarning` 为 null（E4）。
- **REVOCATION-003（P1）**：撤销按 name 匹配；同名 v2 发布后旧 v1 链接/旧 pack 不再被 Doctor 识别；`TeamRevoked` 无 version/digest；Registry revoke 删除 `sha256/packageDigest`（E4）。
- **REVOCATION-004（P1）**：完整 pack 导出遇到符号链接/硬链接旧 zip 时静默跳过，并从 `pack-manifest.json` 丢弃条目，Doctor 失去检测（E4）。
- **REVOCATION-005（P1）**：自定义 `--out`、复制到异机/离线的 pack 无自包含撤销状态；Doctor 只扫 `<project>/.nebis/exports`；manifest 无撤销快照/时间戳/manifestDigest（E4）。
- **REVOCATION-006（P1）**：离线 last-updated 仅 `doctor --json` 的可选日期精度 `since`；无 `since` 即 null，文本/validate/export 不报告；`publishedAt` 不暴露且不参与签名（E4）。
- **REVOCATION-007（P2）**：Pack 撤销检测按 name 误报本地技能/其他团队 pack，忽略 level/teamId/packageDigest（E4）。
- **REVOCATION-008（P2）**：子 manifest 显式 `published` 覆盖父 revoked，trust report 报 admitted，与 `team.revoked`/`team.skills` 矛盾（E4）。
- **REVOCATION-009（P2，边界）**：revoked 仅 `excluded`，不阻断 admission；export exit 0/ledger ok:true/admissionResult admit；自动导出/刷新只 needs-review 不清理（E4）。
- **REVOCATION-010（P2）**：Host 清理失败没有持久 ledger 事件（仅 exit 5 + doctor 重新发现）（E4）。
- **REVOCATION-011（P2，边界）**：快照不失效/不 GC；manifest 回退可复用同一快照重新激活（mtime 不变）；无本地 tombstone（E4）。
- **REVOCATION-012（P2，边界）**：运行中 Agent 已加载旧 SKILL.md 无法即时撤销；`team-provider.md` 的 “agent stops seeing it” 过度声明（E1/E4）。
- **REVOCATION-013（P2，边界）**：本地同名技能不受 team 撤销约束，可被导出/召回/pack（E4）。
- **REVOCATION-014（P2）**：快照目录名直接使用 `sha256:<hex>`，含 `:`，Windows 非法（未执行验证，E1/E2）。
- **REVOCATION-015（P2，边界）**：`doctor` 文本/退出码/`problems` 不呈现 `staleExports`；撤销 pack 时 problems=0、exit 0、文本无提示（E4）。
- **REVOCATION-016（P2，边界）**：team 源不可用/签名失败时自身 revocations 丢失，doctor 跳过 stale link 扫描（E2）。

已缓解/不能破坏：project `export --write` 排除 revoked 并清理受管快照/团队符号链接；`doctor --json` 报 `revokedLinks`；project `export --pack --write` 正常路径清理撤销 zip 并更新 manifest；Registry revoke 删正文、verify 拒绝活跃正文、默认跳过 revoked name 重发；父团队撤销时 export 清理链接；`recall --scope team` 排除 revoked；符号链接 unlink 失败 exit 5 且 doctor 可重新发现；pack 权限失败 exit 1 且 manifest 保留。

## 2. 目标与非目标

**目标**

1. 撤销数据模型支持版本化 tombstone：旧版本/digest 持续失效，新版本可发布且不错误继承旧撤销；旧快照/旧 pack 仍可被识别。
2. 所有 Export 入口（project/user、export/pack/自动导出）与 host 副本/快照/pack 的撤销状态可检测、可清理、失败有 ledger；doctor 文本/JSON/诊断一致。
3. 离线 pack/自定义 out 的 manifest 自包含撤销状态与时间戳；离线/异机可识别“可能过期”。
4. 离线 last-updated 明确输出（时间戳、来源、缺失警告）；`publishedAt` 纳入签名/展示。
5. 运行中 Agent 边界在文档/产品语义中明确，不宣称即时撤回。
6. 不破坏 project 路径现有清理/快照/pack 行为；兼容旧 manifest/snapshot/pack。

**非目标**

- 不实现运行时拦截/宿主 reload 协议（超出离线内核范围）；仅文档语义。
- 不实现中心化撤销服务/在线同步；离线/异机 pack 依赖自包含 manifest + 时间戳。
- 不重写 Policy 计算/Replay/Evidence（SPEC-22/23/24/25）；本 Spec 消费它们的 admitted view/ledger 能力。

## 3. 设计

### 3.1 数据模型与同名新版本（REVOCATION-003）

- `TeamRevoked` 扩展：`name`、`reason`、`since`/`revokedAt`、`version?`、`sha256?`、`packageDigest?`、`status:'revoked'|'tombstone'`；manifest 可保留 `revokedVersions`/`tombstones` 历史，不再因同名新版本 published 而丢弃旧撤销。
- Registry `revokeSkill`：保留 `sha256/packageDigest`（至少写 tombstone/history），`planPublish` 允许同 name 新版本发布但保留旧 tombstone；默认仍阻止“同名同版本/未 bump”重发；显式 `--allow`/rollback 语义明确。
- 失效判断：`isRevoked(skill)` 同时检查 name-level 当前状态与版本/digest tombstone；旧快照/旧 pack 通过 packageDigest/version 命中 tombstone；新版本不错误继承旧撤销（当前 status published 且版本/digest 不在 tombstone）。
- 测试：`revocation-state-machine.mjs`：v1 revoked → v2 published 后 v1 快照/pack 仍识别、v2 可导出；v2 未 bump 重发被阻；tombstone 保留。

### 3.2 所有 Export 入口与 user scope（REVOCATION-001/009/013）

- 产品决策：按用户验收“撤销后所有 Export 入口立即拒绝”：
  - `export --scope user`/默认 user pack：当 team configured 时也运行团队准入（至少 deny/revoked/static 名称过滤；或全部 effectivePolicy）；`preflightTeamHostExport` 的 `applicable` 不再只看 `scope === 'project'`。
  - 本地同名技能：若与团队 revoked/denied 同名，导出/召回/pack 拒绝或至少显式 `crossScope` 警告；按产品决定。
  - export 遇到 revoked/denied：清理 stale 链接/zip 可以继续，但应 `exit 3`/`ERR_SKILL_REVOKED` 或 `ERR_SKILL_ADMISSION`、ledger `ok:false`、`admissionResult.decision` 不为 admit；更新旧测试期望并说明。
- `findRevokedTeamLinks`/`inspectPackManifestRevocations` 扫描 user host 根与 project 根；`doctor` 对 user scope 也输出 `staleExports`。
- 测试：`revocation-user-scope.mjs`：team revoked/denied 时 user export/pack 拒绝；user host 旧链接被 doctor 识别；project export 仍拒绝。

### 3.3 Host 副本与清理记录（REVOCATION-002/010/015）

- 导出时记录 host 目标 manifest（`<store>/exports/host-manifest.json` 或 per-target）：`target, dest, digest, packageDigest, source, exportedAt`；`doctor`/export 扫描 host 目录：符号链接按现有；副本按 manifest digest 匹配 → 报告/清理（仅 nebis 管理且 digest 匹配；用户手工副本只报告 `host-copy-unmanaged`，不删）。
- 清理失败（unlink/权限/非普通文件）写 `skill:cleanup-failed`/`host:cleanup-failed` ledger 事件，含 target/skill/reason/code；`doctor` 文本/JSON/诊断码 `stale-export` 显示；`problems`/退出码按产品（至少文本 + JSON + 非静默）。
- `hostCacheWarning` 在存在副本/未清理项时非 null。
- 测试：`revocation-host-copies.mjs`：副本（digest 匹配）被识别/清理；不匹配的副本只报告；unlink 失败 ledger 事件；doctor 文本显示。

### 3.4 Pack 自包含撤销状态与清理（REVOCATION-004/005/007/008）

- `pack-manifest.json` 增加：`schema`、`teamId`、`manifestVersion`、`policyHash`、`manifestDigest`、`revoked` 快照（`[{name, version, packageDigest, revokedAt}]`）、`generatedAt`、`lastUpdated`、`files[].packageDigest/zipSha256/level/kind`；pack 内可附 `revocation.json` 或 manifest 自身。
- `inspectPackManifestRevocations`：按 `teamId`/`level`/`packageDigest`/version 匹配，避免本地同名误报；自定义 `--out` pack 在 manifest 中记录，doctor 可扫描配置的 exports 目录或至少报告“out-of-store pack not monitored”；离线复制到异机时读取 pack 内 manifest 的 revoked 快照/生成时间，明确“可能过期”。
- 清理失败（符号链接/硬链接/非普通文件）：不要静默从 manifest 丢弃；保留条目 + `error`/`cleanupFailed` 状态，doctor 继续报；`export --pack` 退出非 0 或 ledger `ok:false`。
- 父子撤销：child 显式 `published` 不得覆盖父 revoked（`loadTeamNode` 合并时父 revoked 优先）；trust report 与 export 一致。
- 测试：`revocation-pack-manifest.mjs`：同名新版本旧 pack 仍识别；自定义 out/离线 manifest 读取；符号链接清理失败保留条目；本地同名 pack 不误报；父 revoked + child published 仍拒绝。

### 3.5 离线 last-updated、快照、Windows、文档（REVOCATION-006/011/012/014/016）

- Manifest 强制/默认 `revokedAt`/`since`（ISO 时间戳，非仅日期），`publishedAt` 暴露并纳入签名；`doctor` JSON/文本、`validate`、`export` 输出 `revocationUpdatedAt`/`since`；缺失时 `revocation-time-unknown` 警告。
- 快照：写入 tombstone/revocation 状态；manifest 回退不得重新激活旧快照（export 检查 tombstone/history；或 snapshot 目录内写 `revoked.json`）；GC 只清理无引用快照；新增 `ops` 清理命令可选。
- 运行中 Agent：更新 `packages/skill/skills/nebis/references/team-provider.md` 与 README：明确“下次加载/新会话生效；运行中 Agent 可能保留旧内容”，不得写“agent stops seeing it”无条件表述。
- Windows：新快照目录使用 `sha256-<hex>`/安全字符；旧目录兼容读取；测试（静态/路径）。
- team 源不可用/签名失败：保留/读取已知 revocations（本地缓存/上次 manifest），doctor 仍扫描 stale links；或明确 fail-closed 警告。
- 测试：`revocation-last-updated.mjs`、`revocation-snapshot.mjs`、`revocation-doctor-text.mjs`。

## 4. 实现清单

| 文件 | 改动点 |
| --- | --- |
| `team.ts` / `team-policy.ts` | TeamRevoked tombstone/version/digest/revokedAt；父 revoked 优先；team 源不可用缓存 |
| `skill-trust.ts` / `skill-admission.ts` | 撤销判定/版本化；admission 阻断语义；user scope gate |
| `export.ts` / `export-links.ts` / `export-pack.ts` / `commands-export.ts` | host-manifest/副本检测/清理 ledger；pack manifest 自包含；清理失败保留；user scope；快照安全目录 |
| `inspect-doctor.ts` / `inspect-doctor-text.ts` / `doctor-diagnosis.ts` | staleExports 文本/退出码/诊断；user root；last-updated；team 源不可用 |
| `packages/registry/src/{publish,plan,plan-manifest,governance}.ts` | revoke 保留 digest/tombstone；同名新版本；pack manifest/verify |
| `stale.ts` | 确认不承担撤销语义（文档） |
| 文档 | README/README.zh-CN、`docs/team-git-repo.zh-CN.md`、`docs/team-multi-team-governance.zh-CN.md`、`docs/product/known-limitations.zh-CN.md`、`team-provider.md`、`docs/guides/recovery.zh-CN.md` |
| 测试 | 新增 7 个文件（见 §5）；扩展 `team-export-snapshot-revocation`/`spec-15`/`spec-16`/`doctor-diagnosis`/`registry` 测试 |

## 5. 测试计划

- `revocation-state-machine.mjs`：v1 revoked → v2 published 后 v1 链接/pack 仍识别、v2 可导出；v2 未 bump 重发被阻；tombstone 保留；父 revoked + child published 仍拒绝。
- `revocation-user-scope.mjs`：team revoked/denied 时 user export/pack 拒绝；user host 旧链接被 doctor 识别；project export 仍拒绝。
- `revocation-host-copies.mjs`：副本（digest 匹配）被识别/清理；不匹配副本只报告；unlink 失败 ledger 事件；doctor 文本显示。
- `revocation-pack-manifest.mjs`：符号链接/硬链接旧 zip 清理失败 → manifest 保留条目 + error；自定义 out/离线 manifest 含 revoked 快照/时间戳；本地同名 pack 不误报。
- `revocation-last-updated.mjs`：manifest `since`/`revokedAt` 缺失 → `revocation-time-unknown`；doctor JSON/文本/validate/export 报告；`publishedAt` 签名/暴露。
- `revocation-snapshot.mjs`：manifest 回退不重新激活旧快照；tombstone/snapshot 标记；GC 保留有引用快照；新目录名不含 `:`。
- `revocation-doctor-text.mjs`：doctor 文本/JSON/`problems` 显示 staleExports；pack 残留不静默；退出码按产品约定。
- 扩展：`team-export-snapshot-revocation.mjs`、`spec-15`、`spec-16`、`doctor-diagnosis.mjs`、`packages/registry/test/registry.mjs`、`stage3-registry-lifecycle.mjs`。

## 6. 验收标准

```bash
node --test --test-reporter=tap \
  packages/cli/test/revocation-state-machine.mjs \
  packages/cli/test/revocation-user-scope.mjs \
  packages/cli/test/revocation-host-copies.mjs \
  packages/cli/test/revocation-pack-manifest.mjs \
  packages/cli/test/revocation-last-updated.mjs \
  packages/cli/test/revocation-snapshot.mjs \
  packages/cli/test/revocation-doctor-text.mjs
node --test --test-reporter=tap \
  packages/cli/test/team-export-snapshot-revocation.mjs \
  packages/cli/test/spec-15-skill-trust-report.mjs \
  packages/cli/test/spec-16-stage2-governance.mjs \
  packages/cli/test/doctor-diagnosis.mjs
node packages/registry/test/registry.mjs
node --test packages/registry/test/stage3-registry-lifecycle.mjs
npm run build && npm run typecheck
```

**必须满足**：REVOCATION-001…006 的验收用例通过；007…016 用例/文档收口；project 路径旧行为不回归；user scope/同名新版本/离线 pack/last-updated 按决策实现；doctor 文本/JSON 一致；没有把“运行中 Agent 即时撤销”写成已实现。

## 7. 风险、回滚与未决决策

- **产品决策**：user scope 是否 gate（推荐 gate；否则文档明确边界）；同名新版本 tombstone（推荐版本化；否则 name-level + 明确旧版本失效语义）；运行中 Agent 仅文档（不实现运行时拦截）；host 副本是否允许清理用户副本（仅 digest 匹配/受管记录才删，推荐）；pack 离线自包含状态是否足够（明确可能过期）。
- **兼容性**：旧 manifest 无 tombstone/since/revokedAt；旧 pack manifest 无 revoked/manifestDigest；旧快照目录 `sha256:`；旧 `TeamRevoked` 仅 name；需兼容读取与迁移/警告。
- **安全**：不要删除用户手工副本（只报告 `host-copy-unmanaged`）；不要用 name-only 误报本地 pack；清理失败必须留痕。
- **回滚**：与 SPEC-25 的 admitted view/Policy 变更分开 commit；与 SPEC-24 的 ledger 字段分开；先做版本化模型，再做 user scope/host copies/pack。
- **外部操作**：无（Registry 是仓库内包）。

## 8. 评审检查表

**Standards 轴**：单一撤销判定/共享视图；旧数据兼容；测试隔离；TypeScript；文档同步；不把边界写成已解决；不删除用户数据。

**Spec 轴**：REVOCATION-001…016 逐项覆盖；user scope/host 副本/同名新版本/pack 自包含/last-updated/快照/Windows/doctor 文本；清理失败 ledger；父 revoked 优先；验收命令真实执行。
