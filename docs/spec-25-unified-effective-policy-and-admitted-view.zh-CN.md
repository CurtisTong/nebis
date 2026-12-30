# SPEC-25：统一 Effective Policy、继承与已准入技能视图

| 字段 | 内容 |
| --- | --- |
| **编号** | SPEC-25 |
| **状态** | **已通过**（2026-12-30；实现 `spec25-impl`，两轴复评 0 blocking，证据见 [进度账本](./audit-remediation-progress.zh-CN.md)） |
| **优先级** | **P0**（POLICY-002/004）+ P1（POLICY-001/003/005/006）+ P2（POLICY-007/008/009/010） |
| **依赖** | SPEC-21（拒绝 ledger/恢复；错误码）；不依赖 SPEC-22/23/24 的代码 |
| **基线** | 审计基线 `e5f200f`；当前 HEAD `f963d30` |
| **审计输入** | [report-policy.md](../audit-2026-12-29/report-policy.md) · [SUMMARY.md](../audit-2026-12-29/SUMMARY.md) · [audit-fix-plan.md](../audit-2026-12-29/audit-fix-plan.md) WP-05 · [ACCEPTANCE-TESTS.md](../audit-2026-12-29/ACCEPTANCE-TESTS.md) A-POLICY-002/004 及 P1/P2 表 |
| **写范围** | `packages/cli/src/{team-policy,team,team-validate,skill-trust,skill-admission,admission-result,recall,commands-skills,commands-hook,mcp,inspect-doctor,inspect-audit,doctor-diagnosis,export,export-pack,proposal-validate,commands-export}.ts`、对应测试/文档；不写 Replay/Evidence 逻辑（SPEC-22/23/24）、不写撤销数据模型（SPEC-26） |

## 1. 背景与问题

- **POLICY-002（P0）**：`recall`/`promptContext`/MCP `recall`/`nebis skills` 直接消费 `team.skills`，不调用 `diagnoseTeamSkills`，不应用 `allowedSkills`/`deniedSkills`/`staticFindings`/`exemptions`；被拒 mandatory 与 `staticFindings:"block"` 的 description 仍被注入（E4）。
- **POLICY-004（P0）**：继承父级技能的 digest/package 完整性问题在 validate/export 中 fail-open：validate `ok:true`、export 退出 0、ledger `ok:true`（E4）。
- **POLICY-001（P1）**：本地 `SKILL_VERIFICATION_RULES` 可把团队 `verification: replay` 的 fallback 降为 `before-after`，`proposal accept` 静默以低风险通过（E4）。
- **POLICY-003（P1）**：doctor `--skills`/team validate 不传 `node`，继承父级技能从 TrustReport 缺失；export 却能看到并拒绝（E4）。
- **POLICY-005（P1）**：合并后的 `requirePackageDigest` 不作用于继承父级技能：export 把无 packageDigest 的父级技能判 admitted（E4）。
- **POLICY-006（P1）**：`remote team validate` 页面检查用子级 `manifest.policy`，父级 `allowSkills:false`/`replay.requireIsolation:true` 可被宽松子级策略覆盖（E4）。
- **POLICY-007（P2）**：`detectPolicyConflicts` 合并结果丢失 `trustedPublicKeys`/`verificationRules`，与 `mergeStrictTeamPolicy` 不一致（E4）。
- **POLICY-008（P2）**：`audit --rollback` 团队准入拒绝时文本误报 `nebis-memory is already current`，JSON 无拒绝状态/原因（E4）。
- **POLICY-009（P2，边界）**：准入预检重读技能内容与策略快照的内容版本 TOCTOU（策略单快照正确；内容非单快照）。
- **POLICY-010（P2，边界）**：user scope 全链路跳过团队 Effective Policy/Admission Gate（文档化设计边界；同名个人技能绕过 deny/revoked 的残余风险）。

已缓解/不能破坏：`applyTeamPolicy` 强制覆盖 `REPLAY_*`/`PUBLISH_*`/`AUTO_MERGE_*`/`SKILL_VERIFICATION`/`TEAM_REQUIRE_*`/mandatory 上限；`requireSignature`/`requirePackageDigest`/`trustedPublicKeys`/`staticFindings`/allow-deny/exemptions 直接由 effectivePolicy 消费；策略单快照（`resolveTeamMode`/`teamForConfig`）；export/pack/auto-export 拒绝有 `ERR_SKILL_ADMISSION` + ledger（project 路径）；`--force` 不可绕过 export；registry 无 import 入口；import 只写 pending/queue。

## 2. 目标与非目标

**目标**

1. 建立**唯一的已准入团队技能视图**（admitted view），recall/promptContext/MCP/skills/trace/export/doctor/validate 共用；denied/static-blocked/mandatory-denied 不再注入/列出。
2. 继承父级技能完整进入诊断与校验：doctor/validate 与 export 结论一致；父级 `node.problems` 不再被丢弃；`requirePackageDigest` 等按合并策略作用于父级技能；`validatePage` 用 `effectivePolicy`。
3. 本地 `SKILL_VERIFICATION_RULES` 不能降低团队 replay 要求（只能收紧或保持）。
4. `detectPolicyConflicts` 保留 trust anchors/verificationRules；`audit --rollback` 拒绝报告结构化且不误报。
5. 内容版本 TOCTOU 收口（预检使用同一内容快照/digest）；user scope 按产品决策处理（gate 或明确边界+风险，不得静默）。
6. 错误码/ledger 在写路径保持一致；不破坏现有 SPEC-06/15/16/17 契约。

**非目标**

- 不实现 Replay/Evidence/撤销数据模型（SPEC-22/23/24/26）；不实现 Release（SPEC-27）。
- 不新增顶层命令；不改变 `nebis-team.json` schema 1 的既有字段语义（只做 additive/兼容扩展）。
- 不把“静态扫描=运行时安全”写入文档；`runtimeConformance` 仍 unobserved。

## 3. 设计

### 3.1 唯一的已准入视图（POLICY-002）

- 新增/封装 `admittedTeamSkills(config, {cwd,home,env})`（建议 `skill-trust.ts` 或新 `team-admission-view.ts`）：调用 `diagnoseTeamSkills` + `reportBlocking`（含 `node`、`sourceProblems`），返回 `{report, admitted, denied, excluded, unknown}`；按 `admission === 'admitted'` 过滤；在 `teamForConfig`/`__teamState` 缓存，保证一次命令只诊断一次。
- 消费方改为使用 admitted 视图：`recall.ts`（`lookup`/`promptContext`/`cmdRecall`）、`commands-hook.ts` 的 `promptContext`、`commands-skills.ts`、`trace.ts`、`mcp.ts` 的 recall、`export`/`export-pack` 的计划生成。保留完整 `team.skills` 仅用于诊断/报告。
- 确保 mandatory denied、staticFindings block 的 description 不再进入 prompt；`allowedSkills: []` 不注入；exemption 生效时允许。
- 测试：`policy-admitted-view.mjs`：allowedSkills=[]、deniedSkills、staticFindings:block、mandatory denied、active exemption 五种场景；recall/promptContext/skills/MCP 均不暴露 denied；正常 admitted 仍可见。

### 3.2 继承父级技能与 validate/export 一致（POLICY-003/004/005/006）

- `inspect-doctor.ts`：`diagnoseTeamSkills` 传 `node: team`（与 export 预检一致）和 `sourceProblems: team.problems`（或 `node.problems`）。
- `team-validate.ts`：`validateTeamRepo` 传 `node`（或 `loadedSkills: team.skills` + `skillProblems` + `node.problems`）；无论 `node.usable` 与否，将 `node.problems` 并入 `inheritedProblems`；`validatePage` 使用合并后的 `effectivePolicy`，不再用子级 `manifest.policy`。
- `preflightTeamHostExport`：`sourceProblems` 传 `team.problems`/`node.problems`（不要 `[]`）。
- `diagnoseTeamSkills`：收到 `node` 时始终合并 `node.skills`/`node.revoked`/`node.problems`（去重），不要只在 `effectivePolicy === undefined` 时合并。
- `readTeamSkills`/继承技能按 `effectivePolicy` 重新校验 `requirePackageDigest`/digest/frontmatter/conflict/allow-deny/static；不能只复用父级加载结果。
- 测试：`policy-inherited-skills.mjs`：父级 `parent-bad` 被 child policy deny/static block → validate/doctor/export 均拒绝；父级 digest/package 篡改 → validate `ok:false`、export exit 3/ledger ok:false；child `requirePackageDigest:true` → 父级无 packageDigest 被拒；`validatePage` 用 effectivePolicy。

### 3.3 本地规则不能降级团队 replay（POLICY-001）

- `applyTeamPolicy`：在团队模式下，本地 `SKILL_VERIFICATION_RULES` 只能追加更严格规则（`require === 'replay'`），不能追加 `before-after`；或 `resolveSkillVerification` 对团队规则/团队默认 `verification:replay` 具有优先权，本地规则仅在团队未指定且不降低严格度时生效。最简：team 模式过滤本地规则中的 `before-after`（或全部本地规则仅当 team 无 `verification`/`verificationRules` 时生效）。
- 测试：`policy-local-rules.mjs`：团队 `verification:replay` + 本地 `before-after` 规则 → `proposal accept` 退出 3/`replay-required-by-policy`；本地 `replay` 规则仍可收紧；无团队 replay 时本地规则正常。

### 3.4 合并/冲突/拒绝报告（POLICY-007/008/009）

- `detectPolicyConflicts`：把 `trustedPublicKeys`、`verificationRules` 纳入 merged/resolved（与 `mergeStrictTeamPolicy` 一致；冲突时 fail-closed）；更新 `spec-16-stage2-governance` 断言。
- `audit --rollback`（`inspect-audit.ts`）：团队准入拒绝时输出 `memorySkillRefreshed`/`hostExport`（`refused:true, reason:'team-admission-refused', blockingReasons, code`），不再打印 `nebis-memory is already current`；移除宽 `catch` 或记录 `error`/`ledgerError`；`appendLedger` 失败不得静默。
- 内容版本 TOCTOU（POLICY-009）：预检读取技能内容一次并传给 `diagnoseTeamSkills`（`loadedSkills`/digest snapshot），export 写链接时使用同一快照/digest；或写入前再次校验内容 digest 与准入时一致，不一致拒绝（`team-content-changed`）。记录 `contentDigest` 于 admission ledger。
- user scope（POLICY-010）：产品决策：保持设计边界则更新 README/SPEC 明确“user scope 不套团队策略”；若验收要求“所有 Export 入口”，则在 team configured 时对 user scope 也运行团队准入（至少 deny/revoked/static 名称过滤），并更新 SPEC-15/16。默认推荐按用户验收“所有 Export 入口”实现 user-scope gate（与 SPEC-26 联动）。

### 3.5 兼容与错误码

- `admittedTeamSkills` 不改变 `diagnoseTeamSkills` 的报告字段；新增 `admitted`/`denied` 视图仅内部/展示。
- 新原因码：`team-content-changed`、`skill-not-allowed`/`skill-denylisted`/`static-finding-blocked` 沿用；`audit --rollback` 的 `hostExport` 结构新增。
- 旧 `team.skills` 仍可被 doctor/validate 报告使用；recall/export 等消费方切换后，旧测试可能需要更新期望（属于正确性修复，需说明）。
- 本地规则过滤仅 team 模式；个人模式保持原行为。

## 4. 实现清单

| 文件 | 改动点 |
| --- | --- |
| `team-policy.ts` | `applyTeamPolicy` 本地规则过滤；`detectPolicyConflicts` trust/rules；`mergeStrictTeamPolicy` 验证规则严格性 |
| `team.ts` | `teamForConfig`/`loadTeamNode` 提供 admitted view/缓存；继承技能按 effectivePolicy 校验 |
| `skill-trust.ts` | `diagnoseTeamSkills` 合并 node.skills/revoked/problems；admitted 过滤；requirePackageDigest 继承 |
| `team-validate.ts` | 传 node/problems；`validatePage` 用 effectivePolicy |
| `skill-admission.ts` | `preflightTeamHostExport` 传 sourceProblems；user scope 决策 |
| `recall.ts` / `commands-hook.ts` / `commands-skills.ts` / `mcp.ts` / `trace.ts` | 改用 admitted view，不暴露 denied/static-blocked |
| `inspect-doctor.ts` | 传 node/problems；doctor 文本/JSON 与 export 一致 |
| `inspect-audit.ts` | 拒绝报告结构化；不误报 `already current`；ledger 错误不静默 |
| `export.ts` / `export-pack.ts` / `commands-export.ts` | 使用 admitted view/contentDigest；user scope 决策 |
| `proposal-validate.ts` | `resolveSkillVerification` 本地规则不能降级团队 replay |
| 文档 | README/known-limitations/team-git-repo/spec-15/16/17 的 user scope、继承、allow/deny、static 口径 |
| 测试 | 新增 6 个文件（见 §5）；扩展 `spec-06`/`team-policy-snapshot`/`spec-15`/`spec-16`/`spec-17`/`multi-team-governance` |

## 5. 测试计划

- `policy-admitted-view.mjs`：allowedSkills=[]、deniedSkills、staticFindings:block、mandatory denied、active exemption；skills/recall/promptContext/MCP 均不暴露 denied；正常 admitted 可见。
- `policy-inherited-skills.mjs`：父级 `parent-bad` 被 deny/static block → validate/doctor/export 均拒绝；父级 digest/package 篡改 → validate `ok:false`、export exit 3/ledger ok:false；child `requirePackageDigest:true` → 父级无 packageDigest 被拒；`validatePage` 用 effectivePolicy。
- `policy-local-rules.mjs`：团队 replay + 本地 before-after 规则 → accept exit 3/`replay-required-by-policy`；本地 replay 规则可收紧；无团队 replay 时本地规则正常。
- `policy-audit-refusal.mjs`：audit --rollback 团队拒绝：文本不出现 `already current`；JSON 含 `refused/reason/blockingReasons`；ledger `ok:false`；无静默 catch。
- `policy-detect-conflicts.mjs`：merged.skills 含 trustedPublicKeys/verificationRules；resolved 记录冲突/合并；与 mergeStrictTeamPolicy 一致。
- `policy-content-toctou.mjs`：load 后改技能内容/策略 → preflight 使用同一内容 digest；内容变化 → `team-content-changed` 拒绝；ledger 记 contentDigest。
- `policy-user-scope.mjs`：按产品决策：若 gate user scope → user export/pack 拒绝；若保持边界 → 文档明确 + `skillTrust:null`/无 gate 断言，并记录风险。
- 扩展：`spec-06-team-policy`、`team-policy-snapshot`、`policy-precedence`、`team-signature`、`spec-15`、`spec-16`、`spec-17`、`multi-team-governance`、`security-malicious-skills`、`doctor-diagnosis`。

## 6. 验收标准

```bash
node --test --test-reporter=tap \
  packages/cli/test/policy-admitted-view.mjs \
  packages/cli/test/policy-inherited-skills.mjs \
  packages/cli/test/policy-local-rules.mjs \
  packages/cli/test/policy-audit-refusal.mjs \
  packages/cli/test/policy-detect-conflicts.mjs \
  packages/cli/test/policy-content-toctou.mjs \
  packages/cli/test/policy-user-scope.mjs
node --test --test-reporter=tap \
  packages/cli/test/spec-06-team-policy.mjs \
  packages/cli/test/team-policy-snapshot.mjs \
  packages/cli/test/spec-15-skill-trust-report.mjs \
  packages/cli/test/spec-16-stage2-governance.mjs \
  packages/cli/test/spec-17-trust-integrity.mjs \
  packages/cli/test/multi-team-governance.mjs \
  packages/cli/test/security-malicious-skills.mjs
npm run build && npm run typecheck
```

**必须满足**：A-POLICY-002/004 通过；POLICY-001/003/005/006/007/008/009 用例通过；user scope 按决策有明确实现/文档；doctor/validate/export 对同一资产结论一致；recall/MCP/skills 不暴露 denied/static-blocked；本地不能降级团队 replay；现有策略/签名/团队测试不回归。

## 7. 风险、回滚与未决决策

- **产品决策**：user scope 是否 gate（推荐 gate；否则必须文档明确风险，不能声称满足“所有 Export 入口”）；`--force` 与团队 replay（当前允许并记录；若要求不可 force 需新增级别）。
- **兼容性**：admitted 视图会改变 recall/skills 的可见集合（安全修复，但可能影响依赖旧行为的测试/用户）；需在文档/变更说明中明确；exemption 仍生效。
- **性能**：每次命令诊断一次并缓存；不要在 recall 内多次 `diagnoseTeamSkills`。
- **回滚**：与 SPEC-26 的 user scope/撤销数据模型分开 commit；先做 admitted view/inheritance，再做撤销传播。
- **外部操作**：无。

## 8. 评审检查表

**Standards 轴**：单一 admitted view；不重复实现策略；离线/零依赖；测试隔离；TypeScript；文档同步；不把边界写成已解决；不破坏 SPEC-06/15/16/17 契约。

**Spec 轴**：POLICY-001…010 逐项覆盖；recall/prompt/MCP/skills 不暴露 denied；继承父级技能在 doctor/validate/export 一致；本地规则不降级；audit 拒绝报告；内容 TOCTOU；user scope 决策；验收命令真实执行。
