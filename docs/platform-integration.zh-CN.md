# nebis 平台集成契约（v1 / v1.1 增量扩展）

| 字段 | 内容 |
| --- | --- |
| **文档编号** | PLATFORM-INTEGRATION-v1 |
| **状态** | 生效（v1 随 SPEC-13 落地；v1.1 随 SPEC-29 ~ SPEC-52 增量扩展） |
| **适用版本** | `nebis-team/v1` · `nebis-mcp/v1` · `nebis-data/v1` · `nebis-event/v1` · `nebis-health/v1` · `nebis-admission-provenance/v1` · `nebis-scenario-validation/v1` · `nebis-task-effect/v1`（CLI `0.7.0-beta.1`） |
| **更新日期** | 2027-01-02 |

> **本文档是什么**：面向上层 AI Coding Platform 的平台无关集成规范，冻结 nebis 三条集成契约面的命令入口、JSON 字段、退出码、只读/写入边界与兼容策略。文档只描述通用契约，不包含内部平台名称、内网域名、仓库地址或私有流水线配置。

---

## 1. 契约版本与兼容策略

| 契约名 | 范围 | 稳定性 |
| --- | --- | --- |
| `nebis-team/v1` | 团队知识仓库 + CI 门禁（`nebis remote team policy-hash` / `validate [--explain]`） | 已冻结（向后兼容增量） |
| `nebis-mcp/v1` | MCP stdio 工具与宿主分发（`nebis mcp`、`nebis export`） | 已冻结 |
| `nebis-data/v1` | 数据消费面（`knowledge` / `health` / `conflicts` / `audit` / `status` / `doctor` / `report` / 基准报告 / `nebis-registry status`） | 已冻结（向后兼容增量） |
| `nebis-event/v1` | 统一内部事件协议与运行时证据链（`record`、`PreToolUse` 拦截、`runtime-evidence`、`trace`、`forensics`） | v1.1 增量冻结 |
| `nebis-health/v1` | 统一六维运行时可观测性与健康投影（`doctor`/`status`/`report` 同源 `observability` 字段） | v1.1 增量冻结 |
| `nebis-admission-provenance/v1` | 离线准入证明（`report.provenance`，in-toto Statement v1 / 可选 Ed25519 DSSE 信封 `report.provenanceEnvelope`）与 CycloneDX 1.6 SBOM（`report.sbom`） | v1.1 增量冻结 |
| `nebis-scenario-validation/v1` & `nebis-task-effect/v1` | S1–S6 场景验证报告与三臂任务效果评价协议（`scripts/verify-scenarios.mjs`、`scripts/run-task-effect-eval.mjs`） | v1.1 增量冻结 |

兼容规则：

- 新增字段必须可选或叠加，不得改名、改类型或把已有数组变为 `null`；
- 已知退出码语义保持稳定；破坏性变更必须升级为 `v2` 并在本文档声明迁移方式；
- 所有命令默认离线、零网络调用，不依赖账号、数据库或常驻服务。

---

## 2. 通用失败信封与退出码

所有支持 `--json` 的命令在失败时向 stdout 输出：

```json
{ "error": "human readable message", "code": 2 }
```

通用退出码（与 `packages/cli/src/cli-core.ts` `EXIT_CODES` 一致）：

| 退出码 | 名称 | 语义 |
| :---: | --- | --- |
| `0` | `OK` | 成功 |
| `1` | `FAILURE` | 一般执行失败/校验不通过 |
| `2` | `USAGE` | 参数、用法或输入文件非法 |
| `3` | `REFUSED` | 版本/策略/审批/存储校验拒绝或 registry 错误 |
| `4` | `ALREADY_SETTLED` | 目标已处理（如提案已结算） |
| `5` | `PARTIAL` | 部分被拒或发布基于冲突/未解决项被阻断 |

---

## 3. Git 仓库 + CI 门禁面（`nebis-team/v1`）

### 3.1 入口命令

```bash
nebis remote team policy-hash [--dir <team-repo>] [--json]
nebis remote team validate \
  [--dir <team-repo>] \
  [--trusted-policy-hash <64-hex>] \
  [--changed <relpath1,relpath2,...>] \
  [--json]
```

`--dir` 缺省取 `NEBIS_TEAM_DIR` 或当前目录；`--trusted-policy-hash` 也可经 `NEBIS_TRUSTED_POLICY_HASH` 传入（命令行参数优先）。

### 3.2 `policy-hash --json` 响应

```json
{ "dir": "/abs/team-repo", "policyHash": "<64位小写hex>" }
```

### 3.3 `validate --json` 响应

```json
{
  "ok": false,
  "dir": "/abs/team-repo",
  "policyHash": "<64位小写hex>",
  "trustedPolicyHash": "<64位小写hex或原样非法值>",
  "checked": { "pages": 3, "skills": 1 },
  "errors": [
    {
      "code": "page-policy-hash-mismatch",
      "file": "assets/nebis/p-20261224-001.md",
      "detail": "page nebis_policy_hash differs from current policy"
    }
  ]
}
```

- 稳定字段：布尔 `ok`；字符串/可空字符串 `dir`、`policyHash`、`trustedPolicyHash`；对象 `checked.{pages,skills}`（数字）；数组 `errors[]`，每项固定 `{ code, file, detail }` 三个字符串字段（注意字段名是 `detail`，不是 `message`）。
- 附加门禁：存在 `extends` 继承链时基于合并后的有效策略计算 `policyHash`（父级失效则 Fail-Closed）；启用 `policy.skills.requireSignature: true` 时强制校验 `nebis-team.sig`（`signature-missing` / `signature-invalid` / `signature-untrusted`）；活跃 Mandatory 技能集合超出默认召回硬上限时返回 `mandatory-budget-exceeded`。
- 退出码：`0` 全部通过；`1` 校验失败或清单/目录非法；`2` 参数/用法错误。

---

## 4. MCP / 宿主分发面（`nebis-mcp/v1`）

### 4.1 入口

- `nebis mcp [--scope project|user] [--host <id>]`：stdio JSON-RPC 2.0 服务；
- `nebis export [--json] [--pack <host>] [--write]`：把本地资产导出为宿主的技能目录/上传包。

### 4.2 JSON-RPC 协议

支持的方法：`initialize`、`ping`、`tools/list`、`tools/call`；协议版本协商支持 `2024-11-05`、`2025-03-26`、`2025-06-18`。错误码：`-32600`（非法请求）、`-32601`（方法不存在）、`-32602`（工具名/参数缺失）。

`tools/list` 必须且仅返回 3 个工具，输入 schema 均为 `additionalProperties: false`：

| 工具 | 必填 | 可选字段 | 语义与边界 |
| --- | --- | --- | --- |
| `recall` | `query`（非空字符串） | `limit`（整数 1–50）、`scope`（`project|user`）、`preview`（boolean，默认 `false`） | **只读**检索活跃规则与技能描述，永不写盘；`preview: true` 时走预算治理预览并返回 `mandatoryBudget` 与 `policy.policyHash` |
| `capture` | `claim`（非空字符串） | `title`、`body`、`kind`（`rule|gotcha|preference|playbook`）、`tool`、`before`、`after`、`when`、`notWhen`、`tags`（string[]）、`aliases`（string[]）、`validUntil`、`scope`、`write`（boolean，默认 `false`） | 默认只做 dry-run 预览；`write: true` 仅写入队列记录与待审提案，**永不自动合入**，仍需人工审阅 |
| `list_assets` | 无 | `scope`、`kind`（`rule|playbook`）、`query`、`days`（整数 1–365）、`locale`（`en|zh`）、`examples` | **只读**返回资产摘要、资产列表与待审项摘要 |

`tools/call` 响应形态：

```json
{
  "content": [{ "type": "text", "text": "{\"scope\":\"project\",\"hits\":[]}" }],
  "isError": false
}
```

失败时 `isError: true`，`text` 为 `{ "error": "..." }` 的 JSON 字符串。每次工具调用都通过 CLI 子进程委托，不绕过校验、锁与信任边界。

### 4.3 `export --json` 稳定字段

- 目录导出：顶层包含 `dryRun`、`scope`、`targets[]`、`plans[]`、`memory`、`uninstall`、`index`；
- 上传包导出（`--pack`）：顶层包含 `pack`、`scope`、`dryRun`、`outDir`、`memory`、`files[]`、`skipped[]`、`warnings[]`。

写回只由 `--write` 触发，所有写操作经安全路径校验，不传递 `--force`。

---

## 5. 数据消费面（`nebis-data/v1`）

### 5.1 CLI 结构化输出

| 命令 | 稳定顶层字段 |
| --- | --- |
| `nebis knowledge --json` | `scope`、`window`、`issues[]`、`versions[]`（每项含 SPEC-10 `decay`）、`workflows[]`、`retireSuggestions[]`、`priority[]`、`priorityTotal`、`truncated`、`governance`、`warnings[]`、`note` |
| `nebis health --json` | `scope`、`window`、`skills[]`、`excluded`、`warnings[]`、`note` |
| `nebis conflicts --json` | `scope`、`total`、`items[]`、`warnings[]`、`note` |
| `nebis audit --json` | `windowDays`、`rows[]`、`usageTruncated[]`、`usageUnreadable[]`、`unreadable[]`、`usageRetentionDays`、`governance: { memory: [], policies: [] }` |
| `nebis status --json` | `version`、`activeScope`、`scopes[]`（每项含 `channels: { capture: { captured, dropped, total, successRate }, recall: { sessionsWithCapture, sessionsWithRecall, usageEvents, injectionRate } }`）、`counter`、`counters`、`reflectionDue`、`reflectWouldOpen`、`learnableInWindow`、`team` |
| `nebis proposal show <id> --json` | `bucket`、`storeScope`、`proposal`、可选 `verificationStatus: { status, level: "behavioral" \| "structural" \| "unverified" \| "not-applicable", verified, label }`、`verificationRequired`、`measured`、`evidenceProvenance`、`notes`（团队 `replayPolicyHash` 变化时提示策略漂移）、`related` |
| `nebis recall --json` / `nebis recall --preview --json` | 旧字段不变；新增 `contract: { name: "nebis.recall", version: 1, mode: "search"\|"preview" }`；`hits[]` / `selected[]` 每项含 `details: { knowledgeId, content, reason, applicability, provenance, lifecycle, notices[], feedback }`（SPEC-18） |
| `nebis doctor --json` | `kernel`（含 `diagnosis`）、`adapters`（每项含 `diagnosis`）、`defects`（含 `pendingTransactions[]` 事务日志诊断与 `teamKnowledge[]` 含 `mandatory-budget-exceeded`；对象条目含 `diagnosis`）、`diagnostics[]`（`code`、`severity`、`source`、`target`、`reason`、`impact`、`remediation`、`nextCommand`、`expectedExitCode`）、`problems`、`budget`、`reflectionDue`、`team` |
| `nebis ui --json` | `scope`、`locale`、`source`、`generatedAt`、`days`、`projectName`、`summary`、`assets[]`、`pending[]`、`team`、`audit`、`warnings[]`、`note`、`health`、`conflicts`、`auditEntries[]`、`decaySuggestions[]`、`governanceHistory`，以及可选 `governance: { team (含 policyHash、mandatoryBudget), channels, pendingTransaction, ineffectiveSkills[] }` |
| `node benchmarks/run-all.mjs --json` | `schema: 1`、`generatedAt`、`driver`、`suites`（含 `suites.e2e.driver` / `causalValidity` / `abAttribution`）、`projects[]`、`baselineDiff` |
| `nebis-registry status --json` | `schema`、`id`、`name`、`version`、`description`、`publishedAt`、`generatedBy`、`sources`、`skills`（每项含 `version`、`history[]`，可选 `owner` / `consumers`）、`provenance`、`digest`、`present`、`outDir` |

`versions[].decay` 示例：

```json
{
  "status": "warning | retire-recommended | healthy",
  "reasonCodes": ["expired", "unused-stale"],
  "validUntil": "2026-12-01",
  "scopeWarnings": ["stack-tag-disjoint"],
  "recommendedAction": "archive",
  "nextCommand": "nebis knowledge govern --scope project --action archive --id memory:m-1@a1b2c3d4e5f6 --reason \"expired\" --json"
}
```

### 5.2 离线基准报告（`schema: 1`）

```json
{
  "schema": 1,
  "generatedAt": "2026-12-24T00:00:00.000Z",
  "driver": "mock",
  "suites": {
    "corrections": { "precision": 0, "recall": 0, "f1": 0 },
    "recall": {
      "recallAt1": 0,
      "recallAt3": 0,
      "precision": 0,
      "falseRecallRate": 0,
      "bySlice": { "lexical": {}, "synonym": {}, "bilingual": {}, "negative": {} }
    },
    "e2e": {
      "driver": "mock",
      "causalValidity": "mock-non-causal",
      "knowledgeFixRate": 0,
      "regressionRate": 0,
      "passRateOff": 0,
      "passRateOn": 0,
      "counts": { "offFailing": 0, "fixedOn": 0, "offPassing": 0, "regressedOn": 0 },
      "abAttribution": {
        "trials": 0,
        "control": { "fixRate": 0, "meanRework": 0, "totalRework": 0 },
        "treatment": { "fixRate": 0, "meanRework": 0, "totalRework": 0 },
        "delta": { "fixRateLift": 0, "reworkSaved": 0, "reworkReductionRate": 0, "meanTokenOverhead": 0 },
        "attribution": []
      }
    }
  },
  "projects": [
    {
      "id": "backend-api",
      "stack": ["java", "spring-boot"],
      "recallPrecision": 0,
      "falseRecallRate": 0,
      "knowledgeFixRate": 0,
      "regressionRate": 0,
      "passRateOff": 0,
      "passRateOn": 0
    }
  ],
  "baselineDiff": null
}
```

所有比率为 0–100 百分数；`knowledgeFixRate` 在 `offFailing === 0` 时为 `null`；`regressionRate` 在 `offPassing === 0` 时为 `0`。提案 `risk` 取值为 `low` / `high` / `critical`（`critical` 不可自动合入，也不可用 `--force` 绕过）；`proposal show --json` 的 `verificationStatus.level` 取值为 `behavioral` / `structural` / `unverified` / `not-applicable`。`suites.e2e.abAttribution` 为配对的 OFF/ON 归因评估，比率/差值为 0–1 小数（`fixRate`、`fixRateLift`、`reworkReductionRate`）或次数（`meanRework`、`totalRework`、`reworkSaved`）；`driver=mock` 与包含 `--simulate-agent` 的模拟器均须标注 `causalValidity: "mock-non-causal"` 并附带对应 `warnings[]`，不得作为真实因果效果。`--baseline` 计算 `baselineDiff.metrics[path].deltaPp`、`missing[]` 与 `alerts[]`；`--fail-on-regression` 在存在告警时退出码 `1`。

### 5.3 `@nebis/registry` 团队侧元数据

- `owner`：可选字符串 `^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$`，由 `nebis-registry publish --owner <skill>=<owner>` 写入 manifest `skills[name].owner`，未指定时沿用旧清单；缺失不影响校验；进入 release 摘要。
- `consumers`：由 `nebis-registry feedback --from <receipts...>` 与 `nebis-registry status --from <receipts...> --json` 基于收据聚合，结构 `{ "total": 3, "upToDate": 2, "outdated": ["legacy-web"] }`；未传 `--from` 时 `status --json` 不输出 `consumers`（不伪造数据）；同一 consumer 出现冲突收据返回退出码 `3`。`feedback --json` 同时输出 `skillConsumers` 映射。
- `version` / `history[]`：每个技能条目含自动语义版本（`version`，首次 `1.0.0`，正文变化递增 minor）与版本历史；`revoke` 标记 `revoked` 并移除活跃正文，`rollback --to <ver|sha256>` 校验 `.history/skills/<name>/<sha256>.md` 后恢复并递增 patch 版本；`pr-summary` 输出评审 Markdown 摘要。
- 离线发布签名：`nebis-registry keygen --json` 生成 Ed25519 密钥对；`sign --out <dir> --key <private-key.pem> [--publisher <name>] [--approver <name>] [--write] [--json]` 写入 `nebis-team.sig`（`schema: 1`、`ed25519`，绑定 `id` / `version` / 规范发布 `digest`）；`verify --out <dir> --public-key <public-key.pem> --json` 验签。`publisher`/`approver` 仅为可选来源元数据，registry 与内核不提供账号/RBAC 或审批流；审阅仍由 `--review <file>` 绑定 `manifest.digest` 完成。团队模式 `policy.skills.requireSignature: true` 时内核重算清单规范摘要并仅信任 `policy.skills.trustedPublicKeys`，不读取本机环境变量公钥。

### 5.4 控制平面、统一事件、能力矩阵与健康可观测性增量契约（v1.1，SPEC-29 ~ SPEC-51）

以下增量契约严格向后兼容 `v1`，供平台控制面、集中看板与审计流水线直接消费：

1. **统一内部事件协议（`nebis-event/v1`，SPEC-44）**
   - 单一事实源：`packages/cli/src/event-protocol.ts`。
   - 必填 9 项核心字段 + 协议元数据：`schema: "nebis-event/v1"`、`eventId`（确定性 `ev-<16hex>`）、`sessionId`（`string | null`）、`host`、`projectId`（`string | null`）、`eventType`、`timestamp`、`source`、`eventTier`（`"raw" | "normalized" | "inferred"`）、`evidence`（脱敏对象）、`outcome`（`"allow" | "deny" | "ask" | "observed" | "violation" | "error" | "unknown"`）。
   - 证据边界：`advisory` / `heuristic` / `agent` 等始终归类为 `eventTier: "inferred"`，不得冒充已验证的运行时执行证据；`PreToolUse` 拦截日志写入 `<store>/evidence/guard-events.jsonl` 并由 `readRuntimeEvidenceChain` 聚合。

2. **统一宿主能力矩阵与降级标准（`HostCapabilityMatrix` / `HostDegradationRule[]`，SPEC-45）**
   - 单一事实源：`packages/cli/src/adapters-catalog.ts`，通过 `nebis adapters --json` 与 `nebis doctor --json` 的 `adapters[]` 透出。
   - `capabilityMatrix` 覆盖：`supportedHooks[]`、`preExecutionBlock`、`postExecutionCapture`、`contextInjection`、`realtimeRevocation`、`taskIsolation`、`policyCompileTargets[]`、`supportsPreToolGuard`。
   - `degradation[]` 每项包含 `{ capability, limitation, fallbackBehavior, userAction }`；`supportLevel`（`committed` / `verified-auxiliary` / `preview` / `unverified`）与能力矩阵严格解耦，不以能力矩阵替代真机 E2E 证据。

3. **统一六维健康与运行时可观测性（`nebis-health/v1`，SPEC-51）**
   - 单一事实源：`packages/cli/src/observability.ts`，`nebis doctor --json`、`nebis status --json` 与 `nebis report --json` 同源输出顶层 `observability` 字段（纯读、无写副作用）。
   - 顶层结构：`schema: "nebis-health/v1"`、`scope`、`generatedAt`、`overallHealth`（`"healthy" | "degraded" | "unobserved" | "blocked"`）、`dimensions`、`nextActions[]`。
   - 六维固定键：`agentConnection`、`hookTrigger`、`eventCapture`、`knowledgeInjection`、`policyEnforcement`、`ledgerIntegrity`；每维固定 `{ status, code, summary, metrics, nextCommand }`。

4. **控制平面态势、策略决策链、Provenance 与 SBOM（SPEC-29 / 42 / 43 / 50）**
   - `nebis status --json` 新增 `securityControlPlane: { preset, enforcementTier, pinnedSkills, quarantinedSkills }`、`configTiers`、`basicConfigKeys` 与 `lifecycle.coreWorkflow[]`（五步主流程）。
   - `nebis remote team validate --explain --json` 新增 `policyExplanation`（预设基线 + 显式覆盖 + 生效策略）与 `policyInheritance: { chain[], tighteningConflicts[], exemptionIntersection[], revocationPropagation[] }`；`ledger.jsonl` 准入记录附带 `policyDecisionChain`。
   - `nebis report --skill-admissions --provenance [--private-key <pem>] [--key-id <id>] --json` 输出顶层 `provenance`（`format: "nebis-admission-provenance/v1"`、in-toto Statement v1 `_type: "https://in-toto.io/Statement/v1"`）与可选顶层 `provenanceEnvelope`（Ed25519 DSSE 信封 `application/vnd.in-toto+json`）；`nebis report --skill-admissions --sbom --json` 输出顶层 `sbom`（离线 CycloneDX 1.6 SBOM/AIBOM）。
   - `nebis conflicts --json` 每项增量附加 `conflictKind`、`scopes[]` 与 `resolution: { winner, overridable, rationale, suggestedCommands[] }`。

5. **端到端场景与三臂任务效果评价契约（SPEC-47 / 48）**
   - `node scripts/verify-scenarios.mjs --json` 输出 `nebis-scenario-validation/v1`（`summary`、`scenarios[]`、`evidenceClass`、`unverified[]`）。
   - `node scripts/run-task-effect-eval.mjs --json` 输出 `nebis-task-effect/v1`（`no-nebis` / `knowledge-only` / `full-nebis` 三臂统计、`controls.confounded` / `underpowered`、知识归因与明确 `evidenceClass` 声明，不以 `synthetic-offline` 冒充真实任务 L3 收益）。

### 5.5 `@nebis/cli` SDK 导出面

- `@nebis/cli`（`packages/cli/src/api.ts`）导出核心内核原语：`main`、`allAdapters`、`inspectAll`、`planWiring`/`planUnwiring`/`applyPlan`、`classify`/`passesGate`、`normalize`/`isLearnable`/`decideTrigger`/`recordToUnifiedEvent`、`UNIFIED_EVENT_SCHEMA`/`createEventId`/`normalizeUnifiedEvent`/`validateUnifiedEvent`/`classifyEventTier`/`readGuardEvents`、`applyTeamPolicy`/`loadTeam`/`mergeStrictTeamPolicy`/`resolveTeamMode`、`createHybridRecallProvider`/`resolveRecallProvider`、`computeContractHashes`/`verifyReplayContract`、`buildHealth`/`effectivenessPenalties`、`OBSERVABILITY_SCHEMA`/`OBSERVABILITY_DIMENSIONS`/`buildObservabilitySnapshot`、`hydrateReplay`/`verificationStatusOf`、`SECURITY_PRESETS`/`explainEffectivePolicy`、`analyzeSkillDependencies`/`parseSkillCapabilities`/`evaluateSkillCapabilities`、`pinSkills`/`verifySkillLock`/`rollbackSkillToLkg`、`buildForensicBundle`、`buildAdmissionProvenance`/`signAdmissionProvenanceDsse`/`verifyAdmissionProvenanceEnvelope`、`compilePolicies`/`detectEnforcementTier`/`applyHostPolicyWiring`、`parseEvidenceInput`/`evaluateRuntimeEvidence`/`readRuntimeEvidenceChain`、`quarantineSkill`/`unquarantineSkill` 与 `createLedgerCheckpoint`/`verifyLedgerCheckpoint`/`verifyLedgerIntegrity`。
- 基准评估器（如 `benchmarks/eval-ab.mjs` 的 `evaluateKnowledgeAB` 与 `benchmarks/eval-task-effect.mjs` 的 `evaluateTaskEffect`）只存在于 `benchmarks/`，不进入 SDK 导出或 CLI `--json` 契约。

---

## 6. 安全与只读/写入边界

- 内核 `packages/cli/src/` 与 `packages/cli/bin/` 保持零网络模块、零第三方运行时依赖、零常驻后台进程；`packages/cli/ui/server.mjs` 是唯一本机 HTTP 监听点，严格绑定 `127.0.0.1` 并校验同源 `Origin`、`X-Nebis-UI: 1` 与本地 token。
- `recall`、`list_assets`、`policy-hash`、`validate`、`knowledge`、`health`、`conflicts`、`audit`（不带 `--rollback`）均为只读；任何写入都必须显式 `--write` / `--review-token` / 裁决文件。
- 所有写回链路拒绝 `--force`（发布/退场/UI 桥接），不静默删除或覆盖知识资产；存在未完成或损坏 `.tx/active.json` 事务日志时，所有资产写入与历史裁剪命令均以退出码 `3` Fail-Closed；团队 CI 校验完全离线确定性运行，不调用 Docker、Git 或网络。
- 输出与示例不得包含密钥、凭据、本机绝对路径或内部平台信息。

---

## 7. 上游平台对接示例（通用、脱敏）

### 7.1 Git + CI

```sh
# 维护者更新策略后，把输出写入仓库外的受信 CI 变量
nebis remote team policy-hash --dir . --json

# CI 中执行（平台无关）
CHANGED=$(git diff --name-only "$CI_BASE_SHA" "$CI_HEAD_SHA" | paste -sd, -)
nebis remote team validate \
  --dir . \
  --trusted-policy-hash "$NEBIS_TRUSTED_POLICY_HASH" \
  --changed "$CHANGED" \
  --json
```

### 7.2 MCP 宿主

在支持 MCP stdio 的宿主配置中注册命令：

```json
{
  "command": "nebis",
  "args": ["mcp", "--scope", "project"]
}
```

平台只消费 `tools/list` 暴露的三个工具；`capture` 写入的提案必须经人工审阅后才会合入，平台不得假设其已自动生效。

### 7.3 数据消费

```sh
# 周期采集（只读）并归档到平台侧仓库
nebis status --json
nebis doctor --json
nebis adapters --json
nebis knowledge --json
nebis health --json
nebis conflicts --json
nebis audit --json
nebis report --skill-admissions --provenance --json
nebis report --skill-admissions --sbom --json
node benchmarks/run-all.mjs --json --out offline-report.json
node scripts/verify-scenarios.mjs --json
node scripts/run-task-effect-eval.mjs --json
nebis-registry status --out ./team-directory --json --from ./receipts
```

对数组字段建议按空数组处理（`[]`），对可空字段（如 `knowledgeFixRate`）按 `null` 处理；解析失败或非零退出码应结合 `{ error, code }` 告警，不覆盖上一次有效快照。

---

## 8. 已知限制与非目标

- 离线静态字段无法证明历史 Replay 确实在隔离容器内运行；彻底防伪需要在受控 CI runner 中重跑 Replay。
- 不提供中心化 HTTP API、数据库、账号/RBAC、在线审批流、费用/Token 计费或在线 A/B 实验平台。
- 不做自动冲突合并或静默改写；冲突裁决与资产发布必须由显式文件或人工审阅驱动。
- 协议不负责模型路由、宿主凭据管理或组织架构同步，这些由上层平台承担。
