# SPEC-10：知识衰减检测、适用范围校验与退场闭环

| 字段 | 内容 |
| --- | --- |
| **编号** | SPEC-10 |
| **状态** | 已完成（2026-12-24） |
| **优先级** | P0 |
| **所属计划** | [SPEC-PLAN-2026-12-24-ROADMAP](./spec-plan-2026-12-24-roadmap.zh-CN.md) |
| **依赖** | [SPEC-06](./spec-06-team-manifest-and-policy.zh-CN.md)、[SPEC-07](./spec-07-team-publish-and-skill-gates.zh-CN.md)、[SPEC-08](./spec-08-team-repo-ci-validation.zh-CN.md) |
| **预估规模** | M（1–2 人日） |

---

## 1. 背景与问题

AI Coding 场景下，知识资产最大的隐性风险不是“写不进去”，而是**代码库与工具链演进后旧规则失效、适用边界漂移或读后持续失败，反向污染 Agent 上下文**。

当前仓库已具备分散的检测原语：

- [packages/cli/src/stale.ts](../packages/cli/src/stale.ts) `buildStale()`：检测 `expired`、`inactive` 与基准文件/依赖漂移；
- [packages/cli/src/health.ts](../packages/cli/src/health.ts) `buildHealth()`：统计技能读后 S1/显式 S2 会话数并给出 `review` / `check-coverage` 优先级；
- [packages/cli/src/conflicts.ts](../packages/cli/src/conflicts.ts) `detectConflicts()`：检测生效规则间的矛盾；
- [packages/cli/src/knowledge-review.ts](../packages/cli/src/knowledge-review.ts) `buildKnowledgeReview()`：汇总 `versions`、`retireSuggestions`、`priority` 与 `governance`（`expired` / `conflict` / `stale` / `negative` / `duplicate` / `uncertain`）；
- [packages/cli/src/governance.ts](../packages/cli/src/governance.ts)、`govern-memory.ts`、`govern-policy.ts`、`govern-skill.ts`：`knowledge govern` 已支持“stdin JSON 预览签发 64 位 `reviewToken` → `--write` 携带 token 写回”；
- 记忆规则已支持 `validFrom` / `validUntil` / `when` / `notWhen` / `tags` / `aliases`；`recall.ts` 已按 `RECALL_STACK_TAGS` 过滤显式声明栈标签的条目。

但存在三处断层：

1. **衰减信号未统一收敛**：`expired` / `inactive` / 读后失败 / 规则冲突分散在 `versions`、`issues`、`governance.items`、`retireSuggestions` 与 `health` 中，缺少统一优先级、稳定原因码与单一建议动作；
2. **适用范围缺少离线静态一致性校验**：`when` 与 `notWhen` 语义重合、显式栈标签与当前项目 `RECALL_STACK_TAGS` 完全不交、过期日期格式/窗口异常，未在治理报告中形成稳定告警；
3. **检测与退场动作衔接不够直接**：`nextCommand` 仍是查看类命令或占位模板，`knowledge govern` 仅接受整段 stdin JSON，无法让 `knowledge` / `today` 输出可直接执行预览的单一动作命令；退场审计记录也缺少原因码与触发窗口快照。

---

## 2. 目标与非目标

### 目标

- 建立确定性的**知识衰减判定模型**，为 `knowledge --json` 的每个版本输出统一 `decay` 结构，覆盖 `expired`、`expiring-soon`、`unused-stale`、`post-read-failing`、`scope-mismatch`、`conflicting` 六类原因码。
- 为记忆规则与技能增加**离线适用范围静态校验**（`validUntil` 格式与窗口、`when`/`notWhen` 直接冲突、栈标签与项目 `RECALL_STACK_TAGS` 偏移），输出稳定 `scopeWarnings[]`。
- 打通 `knowledge --json`、`today --json` 与 `knowledge govern`：输出结构化退场建议（`status`、`reasonCodes[]`、`recommendedAction`、`nextCommand`），增加向后兼容的参数式 `knowledge govern` 调用；经 `reviewToken` + `--write` 执行并在审计轨迹中写入 `reasonCodes[]` 与触发窗口快照。
- `nebis audit --json` 展示治理历史（含原因码与可恢复锚点），`today` 维持低噪音。

### 非目标

- 不自动静默删除、暂停、降级或重写任何知识条目；任何写回必须经预览 + 显式 `reviewToken`。
- 不引入模型推理、语义相似度或在线服务做衰减打分（保持纯离线确定性规则）。
- 不新增顶层核心命令或新命令分组；不改变 `knowledge govern` 既有 stdin JSON 契约与退出码含义。

---

## 3. 核心契约与设计

### 3.1 统一衰减原因码、优先级与建议动作

`reasonCode` 枚举固定为 6 项（按优先级从高到低排列）：

| 优先级 | `reasonCode` | 确定性触发条件 | 默认 `recommendedAction` |
| :---: | --- | --- | --- |
| 1 | `expired` | 记忆条目 `lifecycleOf(entry, today) === 'expired'`（`validUntil < today`） | `archive`（记忆） |
| 2 | `post-read-failing` | 技能在 `buildHealth()` 中 `priority === 'review'` 或 `flaggedSessions >= 2`（S1 或显式 S2 出现在 ≥2 个独立会话）；或 `knowledge` `issues[]` 诊断命中 `post-read-failure` 的当前版本 | `flaggedSessions >= 3` 时 `demote`，否则 `revise` |
| 3 | `conflicting` | 该版本被 `detectConflicts()` / `governance.items[]`（`kind === 'conflict'`）命中 | `revise` |
| 4 | `scope-mismatch` | `scopeWarnings` 命中 `when-notwhen-overlap` 或 `stack-tag-disjoint` | 同时命中 → `pause`；仅 `when-notwhen-overlap` → `revise`；仅 `stack-tag-disjoint` → `pause` |
| 5 | `unused-stale` | `buildStale()` 在检查历史完整的前提下给出 `inactive`，且同窗口曝光次数 `exposures === 0`（零曝光/零读取） | `pause` |
| 6 | `expiring-soon` | 记忆 `lifecycleOf === 'active'` 且 `0 <= (validUntil - today) <= expiryWindowDays`（默认 7 天，可由可选配置 `KNOWLEDGE_EXPIRY_WINDOW_DAYS` 调整，取值 1–365，默认写入 `builtin/defaults.json` 与 `risk.ts DEFAULTS`） | `revise` |

规则补充：

- **单值动作**：`recommendedAction` 取命中原因码中最高优先级那一条的默认动作；同一原因码内按上文确定性规则唯一取值。
- **`status` 判定**：`reasonCodes` 为空 → `healthy`；命中 `expired` / `post-read-failing` / `unused-stale` 任一 → `retire-recommended`；其余仅命中 `conflicting` / `scope-mismatch` / `expiring-soon` → `warning`。
- **去噪**：`unused-stale` 仅在 stale 扫描完整且零曝光时产生，不把“使用日志缺失/被裁剪/仅曝光未读取”算作零命中；`validUntil` 等于今天仍为有效（`lifecycleOf` 既有语义），且计为 `expiring-soon`（剩余 0 天）。
- **记忆读取推断**：宿主通常只记录生成技能 `nebis-memory` 的读取，不逐条记录记忆使用；`stale` 与 `audit` 共用 `memoryReadTimes`，按 ledger `memory-export` 的成员映射把技能读取计为对应记忆的使用，避免把读过记忆误判为 `inactive`；缺少版本或成员映射时保留未知，不据缺失证据退役。
- **多原因码排序**：`reasonCodes[]` 始终按上表优先级排序并去重。

### 3.2 适用范围静态校验（`scopeWarnings[]`）

仅使用纯离线数据（记忆行、技能正文 frontmatter、项目配置 `RECALL_STACK_TAGS`）：

| `scopeWarning` | 触发条件（确定性） |
| --- | --- |
| `invalid-valid-until` | 记忆 `validUntil`（或 `validFrom`）存在但不符合真实 `YYYY-MM-DD` 日历日期，或 `validUntil < validFrom` |
| `when-notwhen-overlap` | 对 `when` 与 `notWhen` 做 NFKC + trim + lowercase 后，按 `/[\s,，;；、/\|]+/u` 分词，两边词项集合存在非空交集；或一方规范化后的完整字符串包含另一方且较短方长度 ≥ 2 |
| `stack-tag-disjoint` | 条目显式声明栈标签（记忆 `tags` 以 `stack:` / `stack-` 前缀提取，或记忆 `stack[]`；技能 frontmatter `stack:` / `tags:` 同样规则）且项目 `RECALL_STACK_TAGS` 非空，两者交集为空 |
| `unbounded-scope` | 条目无 `when`、`notWhen`、栈标签、`validUntil`，且 `versions[].ranking` 中出现在 ≥2 个不同 `taskType` 的排序项中（仅信息提示，不参与 `reasonCodes` / `status` / `recommendedAction` / `priority`） |

`scopeWarnings[]` 去重后按字典序排列。技能正文不接受 `validFrom` / `validUntil` / `when` / `notWhen`（`validate.ts assertMemoryLifecycle` 既有规则），因此上述字段校验仅作用于记忆条目；技能只校验栈标签。

### 3.3 `knowledge --json` 扩展字段（向后兼容）

在 `versions[]` 的每个版本对象上新增 `decay`（既有字段全部保留）：

```json
{
  "knowledgeId": "memory:m-20261224-001@a1b2c3d4e5f6",
  "state": "active",
  "decay": {
    "status": "retire-recommended",
    "reasonCodes": ["expired", "unused-stale"],
    "validUntil": "2026-12-01",
    "scopeWarnings": ["stack-tag-disjoint"],
    "recommendedAction": "archive",
    "nextCommand": "nebis knowledge govern --scope project --action archive --id memory:m-20261224-001@a1b2c3d4e5f6 --reason \"expired: validUntil 2026-12-01\" --json"
  }
}
```

- `decay` 是 SPEC-10 的**唯一规范位置**（SPEC-11 / SPEC-13 消费 `versions[].decay`）；无任何原因码与警告时为 `{ "status": "healthy", "reasonCodes": [], "validUntil": null, "scopeWarnings": [], "recommendedAction": null, "nextCommand": null }`，所有版本都带该对象。
- `retireSuggestions[]` 保持既有字段，额外补充 `reasonCodes[]` 与 `recommendedAction`；其内容与 `decay` 不重复计数。
- `nextCommand` 约定：
  - `archive` / `pause` / `demote` / `resume`：完整可执行预览命令（不带 `--write`）；
  - `revise`：带 `--text "<修订全文>"` 占位符的模板命令，维护者替换为人工审阅后的正文后可执行；记忆 `expiring-soon` 可改用 `--valid-until YYYY-MM-DD` 更新有效期；
  - 所有命令均显式带 `--scope <project|user>`，不携带 `--force`。
- `knowledge --json` 顶层字段与 `test/json-contract.mjs` 允许列表同步加入 `versions[].decay` 探针；失败时保持既有 `{error, code}` 信封与退出码 `2`。

### 3.4 `today --json` 聚合规则

- `priority[]` 仍最多 3 条；条目携带 `kind`、`id`、`action`（沿用既有动作名，如 `suggest-retire` / `review-expiry`）并补充 `reasonCodes[]`、`recommendedAction`、`nextCommand`（取自对应 `decay`）。
- 排序：先按 §3.1 `reasonCode` 优先级（`expired` > `post-read-failing` > `conflicting` > `scope-mismatch` > `unused-stale` > `expiring-soon`），同优先级按 `knowledgeId` 字典序；其后才接入既有非衰减 `priority`（工作流/排名/缺口）且不重复已覆盖的 `knowledgeId`。
- `today.actions[]` 保持“最多 5 条”的总上限（提案、纠正各最多占 1 条，其余来自 `priority[]`）；`today.priority` 与 `today.actions` 中的命令可直接执行预览。
- 无真实命中时不输出条目，不引入 `unbounded-scope` 噪音。

### 3.5 `knowledge govern` 参数式调用（向后兼容）

保留现有 stdin JSON 协议（`{ action, ids, reason, text?, reviewToken?, reasonCodes?, context? }`）与 handler 选择顺序不变；新增参数式调用（两者互斥：出现任一新增参数即走参数模式，不读取 stdin）：

```bash
nebis knowledge govern --scope project \
  (--action <merge|revise|archive|restore|pause|demote|resume> \
   --id <knowledgeId> [--id <knowledgeId>] \
   --reason <text> [--text <body>] [--valid-until <YYYY-MM-DD>]) \
  [--json] [--write --review-token <64hex>]
```

- 参数映射为 `input = { action, ids, reason, text?, validUntil?, reasonCodes?, context?, reviewToken? }`；`--id` 可重复，数量约束沿用现有 handler（`merge` 恰为 2，其余为 1；`pause`/`demote`/`resume` 按 `governPolicy` 规则允许 1 个及以上，但本 Spec 的 `nextCommand` 只生成单个）。
- 动作路由沿用现有语义：`pause` / `demote` / `resume` → `governPolicy`；`archive` / `restore` / 记忆 `revise` / `merge` → `governMemory`；技能 `revise` / `merge` → `governSkill`（生成待审提案，不直接改技能）。`archive` 仅接受记忆版本；对技能 `archive` 返回退出码 `3` 并提示改用 `pause`/`demote` 或技能 `revise`。
- 记忆 `revise` 新增可选 `validUntil`（仅限 `YYYY-MM-DD` 真实日期，且不早于 `validFrom`）：通过 `governMemory` 修订正文时可同时更新有效期；仅更新有效期时 `text` 可省略且以原正文不变提交。`validUntil` 不作用于其他动作。
- 校验与退出码：未知参数/缺必需参数 → `2`；版本、作用域、存储变化、`reviewToken` 不匹配或过期、非法动作组合 → `3`（与现有 `cmdGovern` 一致）。预览签发 64 位小写 hex `reviewToken`（有效期沿用各 handler 现有 TTL：技能 15 分钟、记忆/策略 30 分钟），`--write` 必须携带 `--review-token`，绝不接受 `--force`。
- `cli.ts` 更新：解析并登记 `id`（`multiple: true`）、`action`、`text` 选项（`valid-until` 既有），放宽 `--review-token` 仅限 `proposal accept` 的校验以允许 `knowledge govern`，`knowledge govern` 继续拒绝 `--force` 与未知 flag。

### 3.6 审计轨迹与可恢复性

- **记忆治理事件**：`governMemory` 在 `event` 中新增可选 `reasonCodes[]`（仅允许 §3.1 六个原因码）与 `context`（允许字段：`windowDays`、`asOf`、`exposures`、`readSessions`、`flaggedSessions`、`expiryWindowDays`、`projectStackTags`，类型为 number/string/string[]），并纳入 `seal()` 摘要，保证篡改可检；旧事件缺少这两个字段仍可通过校验。
- **策略治理事件**：`governPolicy` 的 history row 与摘要纳入可选 `reasonCodes[]` / `context`（同字段与校验），旧 `nebis.govern-policy.v1` 记录保持可读。
- **技能治理**：`governSkill` 创建的待审提案 `governance` 字段写入 `action` / `ids` / `reason` / `sources` 及可选 `reasonCodes[]` / `context`，随提案审阅留痕。
- **展示**：`knowledge --json` 的 `governance.history[]` / `governance.policies[]` 透传 `reasonCodes` / `context`；`nebis audit --json` 新增顶层 `governance: { memory: [...], policies: [...] }`（结构同 `memoryHistory` / `policyHistory`，含 `reasonCodes`、`context`、`canRestore`），文本输出追加治理事件行（`<action> <id> reasonCodes=...`）。`test/json-contract.mjs` 同步加入 `governance` 字段。
- **恢复**：记忆 `archive`/`revise` 可通过 `knowledge govern --action restore` 恢复，`pause`/`demote` 可通过 `--action resume` 恢复；`audit --rollback` 负责既有 T+7 未读合并项回滚并重建 `nebis-memory`。两种恢复均须重新预览 + `reviewToken`，不静默执行。

### 3.7 重复/冲突/过期统一维护建议（P1-07，2026-12-28）

- **重复发现**：记忆重复以 `govern-memory.claimKey`（NFKC + 单行 + 去句末 `。.!?` + 小写）归一化；仅当 `governMemory.combine` 的合并条件满足（同 `project` / `kind` / `validFrom` / `validUntil` / `promotedFrom`，且 `when`/`notWhen` 不冲突）时给出 `duplicate` / `merge`。同一 `claimKey` 但不可合并时给出 `duplicate` / `inspect`（`evidence.reason: "duplicate-incompatible"`）。
- **近似重复**：在可合并的活跃记忆组内复用 `recall-hybrid.textSimilarity`，阈值与召回重复提示一致：`shared >= 3 && (jaccard >= 0.6 || containment >= 0.85)`；跳过已由 `detectConflicts` 命中的冲突对和仅单侧含否定词的对；每组最多比较 200 条、最多输出 20 条，保证确定性有界。命中给出 `duplicate` / `merge`（`evidence.reason: "similar-claim"` 与 `similarity`），命令带 `--text="<merged-body>"` 模板。
- **策略覆盖**：`manualPolicies` 中存在 `pause` 或 `demote` 的目标不产生 `merge` 建议，改为 `duplicate` / `inspect`（`evidence.reason: "policy-governed"`、`policyAction`、`policyActions[]`），避免合并生成未带策略的新版本。
- **冲突**：`governance.items` 的 `conflict` 保持 `revise`；为其中每个记忆版本给出 `commands[]`（单记忆版本为 `nextCommand`），复用 `versions[].decay.nextCommand` 以带上 `reasonCodes` 与 `context`。仅含技能或无法安全执行的技能侧不生成 `knowledge govern` 命令，改为 `inspect` 并给出 `nebis conflicts --scope <scope> --json` 复核命令。
- **技能重复**：`skills overlap` 的重复/触发重叠保持只读复核（`duplicate` / `inspect`，`nextCommand: nebis skills overlap --scope <scope> --json`），不生成技能合并/修订命令（技能治理需要来源证据与完整正文）。
- **命令契约**：`governance.items[]` 新增 `nextCommand`（单目标或合并）与 `commands[]`（多目标修订逐条）；命令均为不带 `--write` / `--force` 的预览命令，仅含版本 id、原因与占位符，不含正文。过期/冲突命令由 `decay.nextCommand` 覆盖以保留原因码与窗口快照；`knowledgeStates` 给出目标版本的七态投影。
- **可见性**：`priority` / `today` 新增 `kind: "duplicate"`、`action: "merge-duplicate"`、`recommendedAction: "merge"`（仅可合并的记忆重复；`priority` 仍最多 3 条）；`knowledge` 文本在 `priority` 之外打印 `duplicate` / `conflict` / `expired` 维护建议及命令。`knowledge --json` 的 `governance.items[]` 为完整列表。
- **只读与审计**：所有发现与建议只读，不自动修改知识；处理仍走 `knowledge inspect` → `knowledge govern` 预览（`reviewToken`）→ `--write` 确认；记忆合并/修订/归档在 `memory.jsonl` 留痕并经 `governance.history` / `audit.governance.memory` 展示；`memory:rollback` 账本事件以 `memoryRollbackHash` 幂等，重试不会重复追加。

---

## 4. 涉及模块与修改清单

- [packages/cli/src/knowledge-review.ts](../packages/cli/src/knowledge-review.ts)：在 `versionMetrics` / `buildKnowledgeReview` 汇总 `versions[].decay`、范围静态校验、`priority`/`retireSuggestions` 原因码与 `nextCommand`；复用 `stale.ts`、`health.ts`、`conflicts.ts`、`lifecycle.ts`、`recall.ts` 的纯函数/规则，避免重复扫描与双份口径。
- [packages/cli/src/stale.ts](../packages/cli/src/stale.ts) / [packages/cli/src/health.ts](../packages/cli/src/health.ts) / [packages/cli/src/conflicts.ts](../packages/cli/src/conflicts.ts)：按需导出纯函数或复用现有导出，不改变各自 CLI 输出。
- [packages/cli/src/today.ts](../packages/cli/src/today.ts)：消费带 `reasonCodes`/`recommendedAction`/`nextCommand` 的 `priority`，保持 `actions` 上限 5 与向后兼容顶层字段。
- [packages/cli/src/governance.ts](../packages/cli/src/governance.ts)、`govern-memory.ts`、`govern-policy.ts`、`govern-skill.ts`：参数式调用解析、可选 `validUntil`、`reasonCodes`/`context` 校验与落盘、审计透传。
- [packages/cli/src/cli.ts](../packages/cli/src/cli.ts)：新增选项与校验调整（见 §3.5）。
- [packages/cli/src/inspect-audit.ts](../packages/cli/src/inspect-audit.ts)：`audit --json` 增补 `governance` 与文本行，不改既有行结构与退出码。
- [packages/cli/src/risk.ts](../packages/cli/src/risk.ts) 与 [packages/cli/builtin/defaults.json](../packages/cli/builtin/defaults.json)：新增并校验 `KNOWLEDGE_EXPIRY_WINDOW_DAYS` 默认 `7`。
- [packages/cli/test/json-contract.mjs](../packages/cli/test/json-contract.mjs)：登记 `versions[].decay`、`audit.governance` 等扩展字段。
- 新增测试 `packages/cli/test/spec-10-knowledge-decay.mjs`：覆盖六类原因码与优先级、范围静态校验四种告警、`today` 排序与上限、参数式 `govern` 预览/确认/拒绝、`reasonCodes`/`context` 审计与恢复、旧 stdin 协议回归；全部使用临时目录与隔离 `HOME`。
- P1-07 增强（2026-12-28）：[governance.ts](../packages/cli/src/governance.ts) 增加重复/近似重复/策略覆盖/命令生成；[knowledge-review.ts](../packages/cli/src/knowledge-review.ts) 将可合并重复纳入 `priority`/`today` 并输出维护建议；[govern-memory.ts](../packages/cli/src/govern-memory.ts) 导出 `claimKey`；[store-memory.ts](../packages/cli/src/store-memory.ts) 的 `rollbackMemoryProposal` 以 `memoryRollbackHash` 记录回滚摘要，保证 `memory:rollback` 重试只追加一次；[governance.mjs 测试](../packages/cli/test/governance.mjs) 与 [knowledge-review.mjs 测试](../packages/cli/test/knowledge-review.mjs) 覆盖预览、确认、审计与策略覆盖。

---

## 5. 验收标准

1. 构造 `validUntil` 过期/7 天内到期、零曝光无读取、读后 S1/S2 ≥2 会话、`when`/`notWhen` 重合、`stack:` 标签与项目 `RECALL_STACK_TAGS` 不交、规则冲突 6 类场景，`nebis knowledge --json` 的对应 `versions[].decay` 稳定输出预期 `reasonCodes[]`（按优先级排序）、`status`、`scopeWarnings[]`、`recommendedAction` 与 `nextCommand`；无命中版本为 `healthy` 且无噪音。
2. `nebis today --json` 的 `priority[]` 最多 3 条并按 §3.4 优先级排序，`actions[]` 总数不超过 5；其中 `pause`/`demote`/`archive`/`resume` 的 `nextCommand` 可直接执行预览并返回 `reviewToken`。
3. 参数式 `knowledge govern`：预览（无 `--write`）返回 `reviewToken` 且不改盘；携带正确 `--review-token --write` 后目标条目进入 `paused` / `demoted` / `archived` / 修订产生 `newId` 或待审提案；缺少/篡改/过期 token、未知参数、对技能 `archive` 均按 §3.5 退出码拒绝，且永不接受 `--force`；既有 stdin JSON 调用全部回归通过。
4. 落盘后的治理事件在 `knowledge --json` 的 `governance` 与 `audit --json` 的 `governance` 中可见 `reasonCodes` 与 `context` 快照；`restore` / `resume` 经预览 + token 可将记忆/策略恢复，`audit --rollback` 既有行为不变。
5. `node --test packages/cli/test/spec-10-knowledge-decay.mjs`、`node packages/cli/test/rfc-guards.mjs` 与根目录 `npm test` 全部通过。
6. P1-07：重复/冲突/过期样例在 `knowledge --json` 的 `governance.items[]` / `priority[]` 与 `knowledge` 文本中给出可预览建议；`knowledge govern` 预览不改盘、`--write` 需 `reviewToken` 并留审计；暂停/降权目标的重复不产生合并建议；技能重复保持只读复核。
