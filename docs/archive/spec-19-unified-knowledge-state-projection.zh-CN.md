# SPEC-19：统一知识状态转换规则与投影层

| 字段 | 内容 |
| --- | --- |
| **文档编号** | SPEC-19 |
| **状态** | Implemented（2026-12-27） |
| **编写日期** | 2026-12-27 |
| **基线** | `4a40f1c` |
| **承接文档** | [PLAN-2026-12-26-PRODUCT-CAPABILITY](../plan-2026-12-26-product-capability-remediation.zh-CN.md) §1.3 · [SPEC-10](../spec-10-knowledge-decay-scope-and-retirement.zh-CN.md) · [SPEC-18](./spec-18-recall-result-contract.zh-CN.md) |
| **实现** | `packages/cli/src/knowledge-state.mjs`、`packages/cli/test/knowledge-state.mjs` |

## 1. 目标与边界

**目标**：在不改动任何磁盘存储格式（`memory.jsonl`、提案文件、技能目录、团队清单、策略历史与账本）的前提下，定义一层对外投影：

1. 把现有内部状态统一映射到七个生命周期状态：`Captured`、`Proposed`、`Active`、`Expiring`、`Paused`、`Archived`、`Revoked`；
2. 把**验证属性**单独作为正交字段展示，不混入生命周期枚举；
3. 明确状态转换表与归档 / 暂停 / 回滚 / 撤销语义；
4. 让 CLI 输出与 UI 视图使用同一套投影，旧字段与旧枚举保持兼容。

**非目标**：不改写历史 `status` 枚举值；不自动迁移磁盘数据；不把 `Verified` 当作生命周期状态；不把静态验证升格为运行时/安全结论；不新增顶层命令。

## 2. 对外生命周期状态与内部表示映射

| 对外状态 | 定义 | 内部表示（兼容读取） |
| --- | --- | --- |
| `Captured` | 队列 / 观测记录，尚未形成提案或知识条目 | 队列观测信号（如 UI 待整理 signal draft） |
| `Proposed` | 已形成待审对象，尚未生效 | 提案 `pending` / `draft` / `proposed`；记忆草稿 `status: "proposed"`；待审技能提案 |
| `Active` | 已合入且当前有效 | 记忆 `status: "merged"` 且 `lifecycleOf === "active"` 且未进入过期窗口；本地当前技能或团队 `published` 技能 |
| `Expiring` | 当前仍有效，但即将过期、需要复核 | 记忆 `lifecycleOf === "active"` 且 `validUntil` 落在 `KNOWLEDGE_EXPIRY_WINDOW_DAYS`（默认 7 天）窗口内 |
| `Paused` | 已合入但暂不参与自动使用 | `knowledge govern --action pause`（`govern-policy` 当前策略动作为 `pause`）；或记忆 `lifecycleOf === "scheduled"`（`validFrom` 尚未来到，批准但未生效） |
| `Archived` | 已退出当前使用，保留历史与可恢复依据 | 记忆 `retired`（归档 / retire）、`superseded`（被修订替代）、`lifecycleOf === "expired"`（有效期已过）；提案 `rejected`；技能 `deprecated` / `archived` / 历史版本；团队 `deprecated` |
| `Revoked` | 已撤销 / 回滚，不允许继续使用 | 记忆 `rolled_back`；提案 `rolled_back`；技能 `revoked` / `rolled_back`；对应回滚与撤销操作 |

补充口径：

- `scheduled` 表示已经通过审阅但 `validFrom` 尚未到达，不参与自动召回，映射为 `Paused`（原因 `scheduled-not-yet-effective`），而不是 `Active` 或 `Archived`。
- `expired` 的记忆仍保留在 `memory.jsonl` 中可审计，但不参与召回与导出，映射为 `Archived`（原因 `expired`），不映射为 `Revoked`（过期不是撤销）。
- 一个内部记录映射到唯一对外状态；`internal` 子对象保留原 `status` / `lifecycle` / `bucket` 等兼容信息，便于审计与回退。

## 3. 状态转换表

| 触发动作 | 内部变化 | 投影状态变化 | 语义 / 约束 |
| --- | --- | --- | --- |
| 观测入队（`hook` / `record` / `import`） | 写入队列观测 | `Captured` | 仅是原始记录，不等于 Proposal/Active；人工 `add` / `import --draft` 生成待审提案后进入 `Proposed` |
| 形成待审提案（`reflect` / `propose` / `add --draft` / `import --draft --write`） | 写入 `proposals/pending/` | `Captured`/`Proposed` → `Proposed` | 仍可被 `proposal reject` 转为 `Archived` |
| 审阅合入（`proposal accept` / 记忆 `add` 非 draft） | 提案进入 `merged/`，记忆写入 `status: "merged"`；技能写入正文/版本 | `Proposed` → `Active`（若 `validFrom` 在未来则 → `Paused`；若 `validUntil` 已在窗口内则 → `Expiring`） | 必须经过既有证据 / 风险 / 哈希 / 回放闸门 |
| 有效期临近 | 无磁盘状态变化，仅按日期与窗口派生 | `Active` → `Expiring` | 仍可召回，但提示需要复核 / 修订 |
| 有效期已过 | 无磁盘状态变化，`lifecycleOf === "expired"` | `Expiring`/`Active` → `Archived` | 不再参与召回、导出与记忆技能渲染；保留审计 |
| `validFrom` 到达 | 无磁盘状态变化 | `Paused`（scheduled）→ `Active` / `Expiring` | 自动生效，无需改文件 |
| 知识治理归档 / retire（`knowledge govern --action archive`、`proposal action retire`） | 记忆 `status: "retired"`（或技能治理） | `Active`/`Expiring` → `Archived` | 保留历史，可通过 `restore` 恢复 |
| 知识治理修订 / 合并（`--action revise` / `merge`） | 旧条目 `status: "superseded"`，生成新版本 | 旧版本 `Active`/`Expiring` → `Archived`；新版本 → `Active`/`Expiring` | 旧版本保留版本哈希与回滚依据 |
| 知识治理暂停（`knowledge govern --action pause`） | `stats/govern-policy.json` 记录当前版本 `pause`（不改 `memory.jsonl`） | `Active`/`Expiring` → `Paused` | 暂停自动召回，仍可手动检索；`demote` 仅降权，不改变生命周期状态 |
| 恢复暂停（`--action resume`） | 移除当前策略覆盖 | `Paused` → `Active`/`Expiring` | 按当前有效期重新投影 |
| 恢复归档（`--action restore`） | 归档的来源条目恢复 `merged` / 环境回到有效状态 | `Archived` → `Active`/`Expiring`/`Paused`（按日期） | 仅撤销对应归档事件；不恢复已被新版本替代的旧版本 |
| 提案拒绝（`proposal reject`） | 提案进入 `rejected/` | `Proposed` → `Archived` | 保留拒绝记录与原因；重复提案受既有重复检查约束 |
| 回滚已合入变更（`proposal rollback` / `audit --rollback`） | 提案进入 `rolled_back/`；被回滚记忆 / 技能标记 `rolled_back` / 恢复前态 | `Active`/`Expiring`/`Paused` → `Revoked` | 回滚（Revoke）与归档（Archive）不同：回滚表示撤销已经发生的采纳动作，旧提案与旧正文保留用于审计；被回滚条目不参与召回 |
| 团队技能撤销 / 废弃 | 团队清单 `status: "revoked"` / `"deprecated"` | `Active` → `Revoked` / `Archived` | 只读团队源；导出前准入检查会清理不合规链接 |
| 技能新版本与历史版本 | 当前技能为当前正文，旧版本仍在 `versions/` | 当前 `Active`；历史版本只读 `Archived`（reason `historical-version`） | 历史版本不能被暂停/降权，只能被路由到当前版本或供回滚参考 |

## 4. 正交验证属性

验证属性由 `projectVerification()` 独立输出，与生命周期状态并列展示，永不写入生命周期枚举：

```json
{ "level": "L1 | L2 | L3 | unverified | not-applicable", "verified": false, "status": "...", "label": "..." }
```

| 现有验证表示 / 字段 | 投影 level | 含义边界 |
| --- | --- | --- |
| `verificationStatus.level = "structural"` / `unverified-before-after` / `unverified-evidence-only` | `L1` | 结构/材料存在（如 beforeAfter 两段文本存在且不同、证据字段有效），**不等于执行过行为验证** |
| `verificationStatus.level = "behavioral"` / `verified-replay` | `L2` | 在指定任务或回放脚本上的行为验证，**不等于通用效果或真实任务收益** |
| 基线对照效果证据（P1-05 已定义契约，见下方注记） | `L3` | 基线对照 / 真实任务评估的效果验证；当前 `verified` 仅当显式证据成立时为真 |
| `unverified` / 无验证记录 | `unverified` | 不证明正确、安全或推荐 |
| `retire`（`not-applicable`） | `not-applicable` | 删除/退役提案不适用验证等级 |

> **P1-05 修订注记（2026-12-28）**：L1/L2/L3 与 T0–T3 的完整对照、证据指针字段、Replay 的 L2 overlay 与 L3 基线对照流程见 [Replay、验证等级与 Promotion 指南](../guides/replay-and-promotion.zh-CN.md)。`verificationStatus` / `knowledgeState.verification` 新增 `verificationLevel`、`boundary`、`evidence`（L2 含 `runId`/`taskId`/`verdict`/`candidateHash`/`taskHash`）；空 `evidence[]` 的 memory 提案不再标为 L1。T2（`before-after`）只对应 L1，T3（`replay`）只对应 L2；当前仓库没有记录在案的真实 L3 结果，mock 基准为 `mock-non-causal`，不构成 L3。

正交规则：同一个版本可以同时是 `Active + L2 (verified=true)`、`Active + unverified`、`Archived + L2` 或 `Revoked + L1`；生命周期转换不改变验证等级，验证等级也不改变生命周期状态。

## 5. 关键边界：Verified / Active / Recall 命中各自不代表什么

- **`Verified`（验证通过 / 有 L1-L3 证据）**不代表内容一定正确、安全或适用于所有项目；L1 尤其只表示结构材料存在，不代表执行过行为验证。静态启发式发现不是安全评分；运行时符合性始终是 `unobserved`，除非未来宿主提供可核验执行证据。
- **`Active`（当前生效 / 已合入）**不代表项目一定会使用、适用或正确；它只表示当前通过准入且未过期/未归档/未撤销，仍受适用范围（`when`/`notWhen`/`paths`/`taskTypes`/`stack`/`os`）、预算、冲突与人工策略约束。
- **`Recall` 命中**不代表 Agent 已采用或应照做；召回输出是参考数据，不是指令，命中只说明本地词面/语义/别名与预算过滤后返回了该条目，是否采纳取决于任务、上下文与审阅。
- **`Revoked` 与 `Archived` 都不是删除**：文件仍保留用于审计与可能的恢复；`Archived` 可通过治理 `restore` 返回有效状态，`Revoked` 表示回滚/撤销事实成立，通常需要新的审阅流程重新提案。
- **`Paused` 不是 `Archived`**：暂停可以 `resume`，归档需要 `restore`；二者都不会破坏原有证据与账本。

## 6. CLI 与 UI 一致性

统一投影模块：`packages/cli/src/knowledge-state.mjs`（`projectMemoryState`、`projectProposalState`、`projectSkillState`、`projectCapturedState`、`projectVerification`、`projectKnowledgeState`、`summarizeKnowledgeStates`、`INTERNAL_STATE_MAP`）。

| 输出位置 | 新增字段（叠加，不改旧字段） |
| --- | --- |
| `nebis status --json` | `scopes[].knowledgeStates`：七种对外状态的计数（基于当前作用域记忆行、待审提案与本地技能） |
| `nebis recall --json` / `recall --preview --json` | `hits[].details.lifecycle.projectedState` / `selected[].details.lifecycle.projectedState`（与 SPEC-18 叠加契约兼容，`state` 仍保留内部状态） |
| `nebis knowledge --json` | `versions[].knowledgeState: { state, reason, internal, verification }`；历史只读技能版本投影为 `Archived` |
| `nebis ui --json` 与离线页面数据 | `assets[].knowledgeState`（记忆/技能）、`pending[].knowledgeState`（提案为 `Proposed`，观测信号为 `Captured`，均带 `verification`）、`team.assets[].knowledgeState`；页面审计抽屉显示 `state` 与 `verification` |

所有投影仅派生只读字段，不写盘、不改变存储枚举、不改变召回排序/预算/文本或 UI 既有字段。

## 7. 验收与测试

`packages/cli/test/knowledge-state.mjs` 覆盖：

1. 全部内部状态 → 对外状态映射（含 `scheduled`、`expired`、`retired`、`superseded`、`rolled_back`、`proposal` 各桶、技能各状态与历史版本、`captured`）；
2. 验证属性 `L1`/`L2`/`L3`/`unverified`/`not-applicable` 与生命周期正交组合；
3. 状态转换与归档/暂停/恢复/回滚语义（通过记忆/提案/技能记录及治理策略模拟）；
4. `status --json`、`recall --json`、`knowledge --json`、`ui --json` 中同一记录的 `knowledgeState` 一致；
5. 磁盘存储枚举不被改写。

## 8. 明确不做

- 不做一次性存储迁移或改写 `memory.jsonl` 的 `status` 枚举；
- 不新增顶层命令或改变既有命令退出码/默认输出；
- 不把验证等级与生命周期状态合并成单一枚举；
- 不把 `Verified` / `Active` / Recall 命中宣传为内容正确、安全或应自动采纳的保证。
