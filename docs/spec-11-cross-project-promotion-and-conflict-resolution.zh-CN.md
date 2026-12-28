# SPEC-11：跨项目晋级评估与多仓冲突裁决

| 字段 | 内容 |
| --- | --- |
| **编号** | SPEC-11 |
| **状态** | 已完成（2026-12-24） |
| **优先级** | P1 |
| **所属计划** | [SPEC-PLAN-2026-12-24-ROADMAP](./spec-plan-2026-12-24-roadmap.zh-CN.md) |
| **依赖** | [SPEC-10](./spec-10-knowledge-decay-scope-and-retirement.zh-CN.md) |
| **预估规模** | M（1–2 人日） |

---

## 1. 背景与问题

在多项目团队协作中，单项目沉淀出的高价值规则/技能需要晋升到团队共享层，而不同项目独立演化出的同名技能则经常出现正文分歧。

当前 [packages/registry/src/store.mjs](../packages/registry/src/store.mjs)、[packages/registry/src/plan.mjs](../packages/registry/src/plan.mjs) 与 [packages/registry/src/publish.mjs](../packages/registry/src/publish.mjs) 已有基础判定：

- 2 个以上 store 正文逐字节一致 → 发布，并记录来源与 `provenance`；
- 多个 store 正文不一致 → 报告冲突及双方哈希，退出码 `5`（绝不自动二选一）；
- 2 个以上 store 出现相同记忆主张 → 仅通过 `claims[]` 报告为晋升候选，不直接作为团队技能发布；
- `plan` / `publish` 支持 `--review <file>` 对候选清单 `manifest.digest` 做离线审批。

当前短板：

1. **晋级评估信息不足**：只看“出现在几个 store”与正文哈希，未聚合来源条目的证据数、验证档位（T0–T3）、生命周期/衰减状态与阻断项，难以支撑团队评审；且 CLI `nebis promote` 与 `@nebis/registry` 的口径未在文档与输出中统一。
2. **多仓冲突缺少结构化裁决闭环**：退出码 `5` 阻断发布后，维护者缺少统一的裁决清单（来源仓、逐项摘要 diff、完整 digest 与裁决文件格式），只能手工逐仓翻看并反复重跑。

---

## 2. 目标与非目标

### 目标

- 在 `@nebis/registry` `plan --json` / `publish --json` 中新增**跨项目晋级评估报告** `promotions[]`：对候选技能与跨仓重复记忆主张聚合来源 store、证据计数、验证档位（T0–T3）、衰减状态与结构化 `readiness`（`ready` / `needs-review` / `blocked`）及 `blockers[]`。
- 扩展冲突输出为结构化 `conflicts[]`（含来源 store 完整 digest、别名与行级 diff 摘要），并引入**显式离线裁决契约** `--resolution <file>`：`pick` / `defer` / `deprecate`，`pick` 强校验 `winnerStore` + `winnerDigest` 与当前磁盘内容，漂移 fail-closed；未覆盖的冲突继续阻断发布。
- 与 CLI `nebis promote` 对齐晋级判定口径（真实路径去重、仅 active 记忆、严格边界继承、readiness/blockers 分类），避免两处对同一来源给出不同结论。
- 裁决与晋级结果写入发布审计元数据（manifest 与 JSON 报告），可追溯“哪次裁决选定了哪个版本”。

### 非目标

- 绝不自动合并或自动挑选多仓冲突中的任一版本；`readiness` 仅作评审辅助，不静默改变既有发布判定（冲突裁决除外）。
- 不在 Registry 或 CLI 内核引入在线审批流、账号系统或 Git 托管平台调用；裁决文件随 Git MR/PR 评审即可。
- 不读取或写入任何网络资源；`@nebis/registry` 继续仅读取文档化的 `.nebis/` 磁盘格式，不 import 内核内部模块。

---

## 3. 核心契约与设计

### 3.1 来源元数据读取（`readStore` 扩展，向后兼容）

[packages/registry/src/store.mjs](../packages/registry/src/store.mjs) 在保留现有返回字段（`root`、`skills`、`memory`、`problems`）的基础上补充只读元数据：

- **技能元数据**（挂到 `skills.get(name).meta`）：读取 `.nebis/proposals/merged/*.json` 中 `scope === 'skill'`、`target === name`、且 `afterHash`（或 `sha256(patch.after)` 前 12 位）等于当前正文 12 位哈希的最新合并提案（按 `appliedAt ?? ts` 排序，取最后一条）：
  - `proposalId`、`appliedAt`、`evidenceCount`（`evidence[]` 按 `(session, step, signal)` 去重计数）；
  - `verificationTier`：T3（提案含 `replay.passed === true` 或可读 replay run 的 `verdict === 'improved'`）/ T2（`beforeAfter.before` 与 `.after` 均非空）/ T1（`evidenceCount > 0`）/ T0（无匹配提案或无证据）；
  - `decayStatus`：`post-read-failing`（匹配的最新 replay run `verdict === 'regressed'`）/ `warning`（T0 或无证据）/ `healthy`。
- **术语说明（P1-05）**：这里的 T0–T3 是晋级/闸门证据档位，**不是** L1–L3 验证等级。T2（`beforeAfter`）只对应 L1 结构材料；T3（replay）只对应 L2 指定任务上的行为验证，**T3 不等于 L3 效果证明**。L3 需要独立的基线/对照评估，目前没有闸门档位。详见 [Replay、验证等级与 Promotion 指南](./guides/replay-and-promotion.zh-CN.md)。
- **记忆元数据**：`memory[]` 继续只返回 active 记忆（`status === 'merged'` 且生命周期 active，沿用现规则），每项补充可读取的 `evidence`、`tags`、`when`、`notWhen`、`validFrom`、`validUntil`、`ts`；新增 `memoryAll[]` 保留所有 `merged` 行（含 `expired` / `scheduled`），供衰减与阻断判定。
- 所有读取拒绝符号链接逃逸与不可读文件（沿用现有 `problems` 上报机制）；元数据不可读时 `decayStatus` 记为 `unknown` 并在 `problems` 记录，不伪造健康状态。

### 3.2 晋级评估 `promotions[]` 扩展（`plan --json` / `publish --json`）

```json
{
  "promotions": [
    {
      "kind": "memory | skill",
      "id": "skill-name 或 memory:<claim 归一化摘要前 12 位>",
      "claim": "仅 memory 候选附带，便于人工阅读",
      "stores": ["/abs/store-a/.nebis", "/abs/store-b/.nebis"],
      "evidenceCount": 4,
      "verificationTier": "T2",
      "decayStatus": "healthy",
      "readiness": "ready | needs-review | blocked",
      "blockers": [],
      "sources": [
        {
          "store": "/abs/store-a/.nebis",
          "evidenceCount": 2,
          "verificationTier": "T1",
          "decayStatus": "healthy",
          "validUntil": "2027-03-01"
        }
      ]
    }
  ]
}
```

- **候选集合**：
  - `kind: "skill"`：所有在至少 1 个 store 中可读的技能名（包括只出现于单 store、正文一致满足 `--min-stores`、以及正文冲突的技能）；
  - `kind: "memory"`：归一化（trim + NFKC + 小写 + 去尾部标点，沿用现有 `claims` 分组口径）后出现于 ≥ `minStores` 个 store 的 active 主张，或存在至少 1 个 active 副本且在某 store 存在同主张 `expired` 副本的主张；`id` 为 `memory:<sha256(normalized)[:12]>`；现有 `claims[]` 字段保持原样兼容。
- **聚合口径**：
  - `stores` 为去重后的 canonical store 根路径（`realpathSync`，保持现有口径）；`evidenceCount` 为所有来源去重后的证据条数；`verificationTier` 取所有来源中最高档位（T3 > T2 > T1 > T0）；
  - `decayStatus` 取来源中最高严重级：`post-read-failing` / `expired` > `conflicting` > `warning` > `healthy` > `unknown`；记忆 `validUntil` 早于当天为 `expired`，处于当天至 +7 天内为 `warning`（与 SPEC-10 默认窗口一致）；
  - `blockers[]` 为硬阻断枚举（按字典序）：`expired-in-source`、`post-read-failing-in-source`、`unresolved-conflict`、`unreadable-source`；`sources[]` 按 `store` 升序。
- **`readiness` 判定（确定性）**：
  1. `blockers[]` 非空 → `blocked`；
  2. `stores.length >= minStores`、无 blocker、全部来源 `decayStatus === "healthy"` 且存在至少一个来源 `verificationTier !== "T0"` → `ready`；
  3. 其余（仅 1 个 store、存在 `warning`/`unknown`、仅 T0 证据等）→ `needs-review`。
- `readiness` 为评审辅助信息，**不改变** `publish[]` / `skipped[]` / `conflicts[]` 的既有发布判定（冲突裁决变更除外）；`plan` 默认文本输出追加 `promotions` 摘要（`ready` / `needs-review` / `blocked` 计数）。

### 3.3 冲突清单与行级 diff 摘要

`conflicts[]` 保持 `{ name, groups: [{ hash, stores }] }` 向后兼容，并新增：

- `groups[].copies[]`：`{ store, digest: "sha256:<64hex>", hash: "<前12位>" }`（`digest` 为完整正文 SHA-256，与 `winnerDigest` 同格式）；
- `groups[].stores` 同时作为 store 根路径列表保留；
- 顶层 `conflicts[].diffs[]`：按 `groups` 稳定排序（按 `hash` 升序）对相邻两组正文生成行级 diff：

```json
{
  "from": { "store": "/abs/store-a/.nebis", "digest": "sha256:..." },
  "to": { "store": "/abs/store-b/.nebis", "digest": "sha256:..." },
  "truncated": false,
  "lines": [
    { "type": "equal", "text": "---", "oldLine": 1, "newLine": 1 },
    { "type": "del", "text": "old rule", "oldLine": 7, "newLine": null },
    { "type": "add", "text": "new rule", "oldLine": null, "newLine": 7 }
  ]
}
```

行级 diff 使用纯确定性 LCS 算法（零第三方依赖）；每对最多输出 200 行，截断时 `truncated: true`。摘要只进入 JSON/文本报告，不进入 manifest 摘要。

### 3.4 显式冲突裁决文件（`--resolution <file>`，`schema: 1`）

`plan` 与 `publish` 均新增可选参数 `--resolution <file>`（相对路径按当前工作目录解析，文件必须是普通文件且不跟随符号链接外逃）：

```json
{
  "schema": 1,
  "decisions": {
    "skill-name": {
      "action": "pick | defer | deprecate",
      "winnerStore": "/abs/store-a/.nebis 或唯一目录别名",
      "winnerDigest": "sha256:...",
      "reason": "Adopted stricter test verification from api repo"
    }
  }
}
```

校验规则（全部 fail-closed）：

- 文件 JSON 合法、`schema === 1`、顶层仅允许 `schema` 与 `decisions`；`decisions` 键必须是合法技能名（`^[a-z0-9][a-z0-9-]{0,63}$`），不得引用当前不存在的冲突技能；非法/未知字段/重复冲突未覆盖属于输入或裁决错误。
- `action === "pick"`：必须同时提供非空 `winnerStore`、`winnerDigest`（`^sha256:[a-f0-9]{64}$`）与 `reason`（trim 后 1–300 字符）。`winnerStore` 匹配该冲突 `copies[].store` 的 canonical 路径，或其中唯一匹配的目录 basename 别名（同 basename 多个 store 时必须写完整路径，否则歧义失败）。`winnerDigest` 必须等于该 copy 的当前磁盘正文完整 digest；在 `publish --write` 前重新计算当前磁盘 digest，任何磁盘正文变化导致 digest 不一致 → 退出码 `5` 且不写任何文件。
- `defer` / `deprecate`：必须提供非空 `reason`，不得携带 `winnerStore` / `winnerDigest`。
- 未在 `decisions` 中覆盖的冲突：`plan --resolution` 报告剩余冲突并返回 `5`；`publish --write --resolution` 不调用 `applyPlan`、不删除任何已发布技能、返回退出码 `5`。
- 非法 JSON / schema / 字段 / 未知技能 → 退出码 `2`；digest 漂移、store 不匹配、未覆盖冲突、不可读来源 → 退出码 `5`。
- 各项裁决语义：
  - `pick`：将胜出 store 的正文作为该技能发布内容，继续应用 `minStores` 总数校验与不可用正文校验；其余版本文本不合并；
  - `defer`：本次不发布/不更新/不删除该技能；若 manifest 中已有旧版本则原样保留旧技能正文与状态；
  - `deprecate`：从发布目录移除 `skills/<name>/SKILL.md`（若存在），manifest 中该技能标记 `{ status: "deprecated", reason: <reason> }`。
- 审计元数据：裁决结果写入 manifest 顶层 `resolutions`（按技能名排序；每项 `{ action, winnerStore, winnerDigest, reason }`，按实际 action 省略不适用字段），并进入 `snapshot()` / `releaseDigest` 计算；`--review` 校验使用裁决后 `manifest.digest`。JSON 报告顶层新增 `resolution: { file, decisions, applied: [...] }`（未传文件为 `null`）。
- 文本输出（非 JSON）显示每条裁决及 `unresolved conflict` 错误；`publish --json` 在冲突未解决时仍输出既有字段 + `resolution`，以便调用方解析。

### 3.5 与 `nebis promote` 的晋级口径对齐

[packages/cli/src/commands-skills.mjs](../packages/cli/src/commands-skills.mjs) `cmdPromote` 保留现有 dry-run/`--write` 行为与字段，并补充与 Registry 一致的口径：

- 相同口径：真实路径去重；只把生命周期 active 的记忆作为可晋级来源；晋级结果继承最严边界（最晚 `validFrom`、最早 `validUntil`）与 tags 并集；已存在但非合并状态（`retired` / `rolled_back` 等）需要 `--force` 才重新晋级（既有行为）。
- `promote --json` 的 `promotions[]` 每项新增 `readiness`（`ready` / `needs-review` / `blocked`）与 `blockers[]`、`sources[]`（`{ project, evidenceCount, decayStatus, validUntil? }`），判定规则与 §3.2 相同；同一主张在某 root 存在 `expired` 副本时记 `expired-in-source` 阻断项，`readiness: "blocked"` 且不进入 `--write` 写入集合（在 `skipped[]` 中以 `blocked-by-expired-source` 报告）。
- `promote` 仍不直接发布团队技能（仅写入 user scope 的 `promotedFrom` 记忆并记 `memory:promote` ledger 事件）；团队技能发布继续由 `@nebis/registry` 负责。

---

## 4. 涉及模块与修改清单

- [packages/registry/src/store.mjs](../packages/registry/src/store.mjs)：扩展只读元数据（`skills[].meta`、`memory[]` 字段、`memoryAll[]`），保持现有字段与错误处理向后兼容。
- [packages/registry/src/plan.mjs](../packages/registry/src/plan.mjs)：生成 `promotions[]`、`conflicts[].copies[]` / `diffs[]`、读取与校验 `--resolution`（导出 `loadResolution` / `applyResolutions` 等纯函数便于测试），在 `buildManifest` 中写入 `resolutions` 并纳入摘要。
- [packages/registry/src/publish.mjs](../packages/registry/src/publish.mjs)：确保未解决冲突或 digest 漂移时绝不调用写盘/清理；支持 `defer` 保留已发布正文、`deprecate` 移除正文与 `pick` 写入胜出正文。
- [packages/registry/src/cli.mjs](../packages/registry/src/cli.mjs)：解析 `--resolution`（`plan` / `publish` 允许），输出 `promotions`、`conflicts`、`resolution` 字段与对应文本，退出码 `0` / `2` / `5` 按 §3.4。
- [packages/registry/src/governance.mjs](../packages/registry/src/governance.mjs)：`verifyRelease` / `feedback` 与 manifest `resolutions`、`owner` 等新增字段兼容（保持 `schema: 1` 向后兼容）。
- [packages/cli/src/commands-skills.mjs](../packages/cli/src/commands-skills.mjs)：`promote` 输出 `readiness` / `blockers` / `sources` 并对齐阻断口径。
- [packages/registry/README.md](../packages/registry/README.md) & [packages/registry/README.zh-CN.md](../packages/registry/README.zh-CN.md)：补充晋级评估与 `--resolution` 用法、退出码与示例。
- 测试：在 `packages/registry/test/registry.mjs` 新增晋级 readiness、冲突 diff、`--resolution`（pick 成功 / digest 漂移 / defer / deprecate / 未覆盖 / 非法文件）用例；在 `packages/cli/test/spec-11-promote-readiness.mjs` 覆盖 CLI promote 对齐口径。

---

## 5. 验收标准

1. `nebis-registry plan --json` / `publish --json` 对跨仓记忆与技能准确输出 `promotions[]`（含 `sources[]`、`readiness`、`blockers`、`verificationTier`、`decayStatus`）；过期或读后失败/冲突来源命中阻断条件时 `readiness` 为 `blocked` 且 `blockers[]` 非空，绝不会标为 `ready`。
2. 多仓同名技能正文不一致时：冲突项输出完整 `digest`、来源 `copies[]` 与行级 `diffs[]`；不传 `--resolution` 仍稳定退出码 `5` 且不改动已发布目录；传入覆盖全部冲突且 digest 匹配的 `--resolution` 后，`pick` 按胜出正文发布、`defer` 保留旧版本、`deprecate` 移出并标记；裁决写入 manifest `resolutions` 与 JSON 报告；`winnerDigest` 或磁盘正文漂移、store 别名歧义、残留未覆盖冲突均 fail-closed（退出码 `5`，无写盘/删除）。
3. 非法裁决文件（坏 JSON、schema 不符、未知字段、未知技能）返回退出码 `2`；`--review` 校验基于裁决后的 `manifest.digest`。
4. CLI `nebis promote --json` 输出与 Registry 一致的 `readiness` / `blockers` / `sources`，同一主张存在过期副本时不进入写入集合；既有 `promote` 行为与测试保持通过。
5. `node packages/registry/test/registry.mjs`、`node --test packages/registry/test/governance.mjs`、`node --test packages/cli/test/spec-11-promote-readiness.mjs` 与根目录 `npm test` 全部通过。
