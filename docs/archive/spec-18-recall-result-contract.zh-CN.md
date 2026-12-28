# SPEC-18：Recall 结果契约（叠加字段）

| 字段 | 内容 |
| --- | --- |
| **文档编号** | SPEC-18 |
| **状态** | Implemented（2026-12-27） |
| **编写日期** | 2026-12-27 |
| **基线** | `d28798f`（P0-03 完成；P0-04 同批实现） |
| **承接文档** | [PLAN-2026-12-26-PRODUCT-CAPABILITY](../plan-2026-12-26-product-capability-remediation.zh-CN.md) · [SPEC-13](../spec-13-platform-integration-contracts-and-registry-metadata.zh-CN.md) · [SPEC-10](../spec-10-knowledge-decay-scope-and-retirement.zh-CN.md) |
| **适用范围** | `nebis recall --json`（手动检索）与 `nebis recall --preview --json`（自动召回预算预览） |

## 1. 目标与非目标

**目标**：在不改变默认召回文本、注入预算、排序算法、冲突过滤、曝光副作用和离线边界的前提下，为 `recall` 的 JSON 输出补充可解释的结果契约，使调用方与运营者能回答：这条知识是什么、为什么被召回、适用于什么范围、来源/版本/审核记录是什么、当前生命周期状态如何、是否存在冲突/过期/风险提示，以及如何记录反馈。

**非目标**：不改默认 `recall` 文本输出或注入给模型的 `text`；不改 `recall --preview` 的预算计算与 `selected` 选定结果；不新增网络/模型/向量调用；不引入新的顶层命令或策略字段；不把 LLM 生成的理由写入契约（理由只来自已有词面/语义/别名/排序信息）。

## 2. 顶层契约标识

`recall --json` 与 `recall --preview --json` 顶层新增：

```json
"contract": { "name": "nebis.recall", "version": 1, "mode": "search" }
```

- `mode`：手动检索为 `"search"`，预算预览为 `"preview"`。
- 旧顶层字段保持兼容：手动检索 `hits`、`limit`、`total`、`truncated`、`warnings`；预览的既有字段均不删改。

## 3. 逐条叠加字段 `details`

手动检索的 `hits[]`、预览的 `selected[]` 各自新增嵌套对象 `details`；预览 `selected[]` 同时补充与手动命中一致的顶层标识 `id`、`kind`（实际知识类型 `memory`/`skill`）、`version`、`text`，原有 `knowledgeId`、`scope`、`score`、`bytes`、`estimatedTokens`、`match`、`ranking` 保持不变。`hits[]` 同时补充顶层 `knowledgeId`。

`details` 稳定 schema（所有键均存在，未知字段使用 `null` 或空数组，避免按场景缺键）：

```json
{
  "knowledgeId": "memory:<id>@<hash> 或 skill:<name>@<version>",
  "content": {
    "kind": "memory | skill",
    "id": "<id>",
    "version": "<hash/version>",
    "scope": "project | user | team | builtin",
    "tier": "domain | case | policy | null",
    "text": "<召回内容：记忆主张或技能描述>"
  },
  "reason": {
    "code": "matched | mandatory-policy",
    "channels": ["lexical", "semantic", "alias", "mandatory"],
    "score": 0,
    "lexicalScore": 0,
    "semanticScore": 0,
    "groups": [],
    "aliases": [],
    "ranking": null
  },
  "applicability": {
    "scope": "project | user | team | builtin",
    "when": "string | null",
    "notWhen": "string | null",
    "paths": [],
    "taskTypes": [],
    "os": [],
    "stack": [],
    "matchedPaths": []
  },
  "provenance": {
    "source": "project | user | team | builtin",
    "kind": "memory | skill",
    "version": "<hash/version>",
    "confidence": 0.0,
    "recordedAt": "ISO | null",
    "review": {
      "status": "string | null",
      "proposalId": "string | null",
      "proposalHash": "string | null",
      "evidenceCount": 0,
      "verificationTier": "string | null",
      "promoted": false,
      "mandatory": false,
      "packageDigest": "string | null",
      "expectedHash": "string | null",
      "packageCoverage": "string | null"
    }
  },
  "lifecycle": {
    "state": "active | scheduled | expired | retired | rolled_back | superseded | proposed | published | deprecated | ...",
    "projectedState": "Captured | Proposed | Active | Expiring | Paused | Archived | Revoked",
    "validFrom": "YYYY-MM-DD | null",
    "validUntil": "YYYY-MM-DD | null",
    "expiringSoon": false
  },
  "notices": [
    { "code": "conflict | expiring-soon | duplicate | paused | low-confidence", "severity": "warning | info", "message": "..." }
  ],
  "feedback": {
    "readCommand": "nebis usage <kind> <id> [--scope <scope>]",
    "recorded": null,
    "note": "Recorded reads stay local; corrections are captured through host hooks and reviewed as proposals."
  }
}
```

### 3.1 字段口径

- **`content`**：记忆的 `text` 为该条 claim 的召回文本（沿用既有截断规则）；技能的 `text` 为 description。`tier` 仅技能可能有值；`version` 记忆为内容哈希，技能为正文 SHA-256 前 12 位，与 `knowledgeId` 一致。
- **`reason`**：`code` 区分普通匹配与团队强制策略（`mandatory-policy`）；`channels` 由现有 `match` 与强制策略派生（有词面分记 `lexical`、语义分记 `semantic`、别名命中记 `alias`、强制策略记 `mandatory`）；`ranking` 沿用既有排序解释对象（可能为 `null`）。
- **`applicability`**：来自记忆行或技能 frontmatter 的 `when`/`notWhen`/`paths`/`taskTypes`/`os`/`stack`/`languages`；`matchedPaths` 来自本次应用范围命中；数组始终存在。
- **`provenance.review`**：只暴露已有元数据，不新造“已验证”结论。记忆包含 `status`、`proposalId`、`proposalHash`、`evidenceCount`、`verificationTier`、`promoted`（仅布尔）；技能包含 `status`、`mandatory`、`packageDigest`、`expectedHash`、`packageCoverage`。`recordedAt` 取已有记录时间，不存在则为 `null`。
- **`lifecycle.state`**：记忆沿用 `lifecycleOf` 结果（active/scheduled/expired/retired/rolled_back/superseded/proposed），技能沿用团队/本地状态（如 published/deprecated，或 active）；不把 `Verified` 与生命周期混为一谈。`expiringSoon` 仅在 `validUntil` 落入 `KNOWLEDGE_EXPIRY_WINDOW_DAYS` 窗口时置真（沿用 SPEC-10 口径）。`lifecycle.projectedState` 由 [SPEC-19](./spec-19-unified-knowledge-state-projection.zh-CN.md) 的统一投影层给出七态对外值（当前召回结果通常为 `Active` 或 `Expiring`），原 `state` 字段保持不变。
- **`notices`**：当前可确定时给出 `conflict`（存在冲突规则，仍按既有逻辑过滤/保留）、`expiring-soon`、`duplicate`（P1-03 追加：另一条活跃知识共享归一化主张并被去重，保留的条目附提示）、`paused`（治理暂停/非活跃提示）、`low-confidence`（置信度低于 0.45）；无提示时为空数组。提示不改变知识、默认文本或预算。
- **`feedback`**：只提供本地反馈入口说明与 `nebis usage` 读取命令；`recorded` 仍为 `null`（预留字段，`recall` 本身不写入反馈或曝光记录）。P1-08 的反馈→改进项映射只通过 `usage`/`health`/`improve`/`corrections` 只读提供，不写入 `recall` 结果。

## 4. 兼容与副作用要求

1. **旧消费者不改**：原有顶层字段、`hits[]`/`selected[]` 既有字段名与类型不变；新增字段均为叠加。
2. **默认文本与预算不变**：`recall` 文本输出、`recall --preview` 的 `text`/`bytes`/`estimatedTokens`/`headerBytes`/`policy`/`decision` 与注入提示完全不变；`details` 不参与字节与 Token 计算。
3. **`--preview` 无曝光副作用**：不创建/修改 `stats/recalls/*`、`usage.jsonl` 或任何存储文件；只读解析（与现有 `--preview` 一致）。
4. **离线**：零网络、零模型调用。
5. **不泄露私密来源**：`details.provenance` 不包含真实文件系统绝对路径、`promotedFrom` 原始路径或证据会话 ID；仅保留脱敏后的布尔/计数/哈希/状态字段。

## 5. 验收与测试

- `packages/cli/test/recall-contract.mjs` 覆盖：
  - 手动 `recall --json` 与 `--preview --json` 的 `contract`、`hits[].details`、`selected[].details` 全字段；
  - 记忆与技能的来源/版本/审核记录、适用范围、生命周期（含 expiring-soon）、冲突提示、低置信度提示；
  - `--preview` 不产生曝光副作用（`stats/recalls` 不存在且 `--preview` 与 `hook` 屏前后存储不变）；
  - 旧字段保持与默认文本/预算回归，已有 `recall-policy`、`recall-sources`、`host-recall` 等测试通过。
- `packages/cli/test/json-contract.mjs` 将 `contract` 加入 `recall` 与 `recall --preview` 允许字段。

## 6. 明确不做

- 不改变召回排序、预算、冲突过滤和注入格式；
- 不新增 `recall` 子命令或参数；
- 不把静态启发式发现包装为安全结论，不声称 `recall` 命中即代表应采纳；
- 不实现反馈写入闭环（由 P1-08 承接）。
