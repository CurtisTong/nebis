# nebis 首次使用闭环与 15 分钟验收指南

| 字段 | 内容 |
| --- | --- |
| **文档编号** | FIRST-VALUE |
| **状态** | Active（2026-12-28；对应 P0-08、P1-02 与 P1-03，维护者隔离自动演练通过，真实新用户人工试用未执行） |
| **适用版本** | CLI 0.6.x（离线内核：零网络、零模型调用、无常驻进程） |
| **目标** | 15 分钟内从安装走到首次可复现的 Capture → Proposal → Review → Recall |
| **相关入口** | [README 快速上手](../../README.zh-CN.md) · [问题场景与采用路径](../product/problem-scenarios.zh-CN.md) · [团队从零接入指南](./team-onboarding.md) · [故障排查与恢复总手册](../operations/troubleshooting.md) · [产品场景验证标准](../product/scenario-validation.md) · [运行时证据与控制](../testing/runtime-conformance.md) · [错误恢复手册](./recovery.zh-CN.md) · [备份与恢复规程](./backup-restore.zh-CN.md) · [Recall 结果契约](../archive/spec-18-recall-result-contract.zh-CN.md) · [Recall 质量与离线回归记录](../testing/recall-quality.zh-CN.md) · [宿主验证记录](../testing/product-validation.zh-CN.md) · [P0 能力补齐计划](../plan-2026-12-26-product-capability-remediation.zh-CN.md) |

> **这份指南证明什么**：按顺序执行可复现的 `add` / `import` / `today` / `proposal` / `export` / `recall` 命令，完成一次人工可审计的知识闭环，并在导出目录中看到 `nebis-memory` 内容。
>
> **这份指南不证明什么**：手工 `add` / `import` 产生的是 `source: "human"`（或显式 `"agent"`）记录，**不是真实宿主 Hook 采集**；本指南也不会让 `doctor` 的宿主适配器变成 `live`。真实宿主的“触发 → 采集 → 处理 → 返回结果”证据见[宿主验证记录](../testing/product-validation.zh-CN.md)。`demo` 提供三条临时目录演示（默认本地学习闭环；`--mode team` 签名团队技能供应链校验；`--mode control-plane` 控制平面预设、策略编译与运行证据隔离闭环），它们都只是演示，本指南的路径不依赖 `demo`。知识生命周期剧本测试（`packages/cli/test/knowledge-lifecycle.mjs`）同样只是维护者隔离自动测试，不是真实宿主 E2E、真实新用户试用或 L3 效果验证。
>
> 本指南对应[问题场景与采用路径](../product/problem-scenarios.zh-CN.md)中的**场景 1（个人首次闭环）**；团队 Git 知识库、多 Agent 跨宿主共享、回放/提升与保留/审计分别见该文档的场景 3–6。

---

## 0. 30 秒体验三条价值工作流（零副作用）

三条演示都在隔离临时目录中运行并自动清理，不触达你的项目或 `~/.nebis`：

```bash
# Entry A — 签名团队技能供应链闸门（Ed25519 + packageDigest + 篡改拒绝退出码 3）
npx @nebis/nebis demo --mode team --locale zh

# Entry B — 本地学习闭环（record → recall → reflect → 0/3 → 3/3 回放 → 待审提案）
npx @nebis/nebis demo --locale zh

# Entry C — 30 秒控制平面演示（strict 预设、策略编译、运行越界自动隔离与离线 provenance）
npx @nebis/nebis demo --mode control-plane --locale zh
```

**成功判定**：

- `demo --mode team` 退出码 `0`，依次输出 `remote team validate: PASS`、`doctor --skills: admitted=1`、`export --write: 通过（exit 0）`、模拟篡改后 `export --write: 拒绝（exit 3）`，且临时团队仓与主目录已清理；它证明离线验签、整包摘要准入与篡改拦截，不证明真实宿主运行时合规。
- `demo --locale zh` 退出码 `0`，输出 `0/3 → 3/3` 通过并生成一份待审提案，临时目录已清理。
- `demo --mode control-plane --locale zh` 退出码 `0`，依次展示 `strict` 预设锁定与校验、5 个策略目标编译（`tier2-compiled-backends`）、运行证据发现 `runtime-undeclared-egress` 后自动隔离并清理宿主导出链接、隔离后导出拒绝（exit `3`）以及 `nebis-admission-provenance/v1` 决策链证明；它只是离线演示，不替代真实团队试点，也不宣称运行时权限符合性。CI 接入见 [5 分钟 CI 控制平面快速上手](./ci-control-plane-quickstart.zh-CN.md)。

---

## 1. 先分清四个阶段与证据边界

| 阶段 | 本指南用的命令 | 产出 | 是否需要人工确认 | 是否产生真实宿主 Hook 证据 |
| --- | --- | --- | --- | --- |
| **Capture（采集）** | `nebis add … --draft`、`nebis import --file notes.md --draft --write` | 队列观测记录（`source: "human"`）+ 待审提案 | `--draft` / `--write` 由你显式决定；不加 `--write` 只预览 | **否**。人工或 Agent 入口写入 `human` / `agent`，不会伪造 `native-hook` / `plugin` |
| **Proposal（待审对象）** | `nebis proposal list` | `.nebis/proposals/pending/` 中的待审文件 | 无需确认，只读 | **否** |
| **Review（审阅）** | `nebis today`、`nebis proposal show`、`nebis proposal accept` | 待办汇总与审阅决定；`accept` 后进入 `merged/` 并写入 `memory.jsonl` | **是**。默认 `AUTO_MERGE_MEMORY_ADD: false`，每条都要显式 `accept`；不要用 `--force` 越过闸门 | **否**；只证明人工审阅与闸门检查 |
| **Recall（召回/可见）** | `nebis recall --json`、`nebis recall --preview --json`、`nebis export --write` 后检查导出文件 | 召回结果（含 `contract` 与 `details`）；`nebis-memory` 写入 `.nebis/skills/` 并链接到宿主可见目录 | 只读；`--write` 才导出 | 导出文件检查只证明**宿主可见文件**已生成，不证明宿主进程已加载或 Hook 已触发 |

术语对应：

- **Capture**：人工记录（`add` / `import`）或宿主入口（Hook / 插件 / MCP `capture`）把经验或规则放进本地队列。前者是人工/Agent 显式录入，后者才是宿主自动采集。
- **Proposal**：Capture 之后尚未合入的待审对象；`add --draft` 和 `import --draft --write` 都只生成待审提案，不会直接改 `memory.jsonl`。
- **Review**：你（或你授权的审阅者）通过 `today` / `proposal list` / `proposal show` 查看证据与校验状态，再显式运行 `proposal accept <id>`。
- **Recall**：从已合入的有效知识中检索；`recall --json` 是只读检索，`export --write` 把生成技能暴露给宿主。`recall --preview` 不产生曝光副作用，也不代表真实宿主自动召回已被验证。

> **常见误读**：`Verified` / `unverified` 是提案验证状态，不等于内容一定正确；`Active` 是生命周期状态，不等于适用于所有项目；被 `recall` 命中也不代表应该被 Agent 采用。边界口径见 [§1.3](../plan-2026-12-26-product-capability-remediation.zh-CN.md)。

### 1.1 六阶段状态、下一步提示与失败回退（P1-02）

| 阶段 | 常用命令 | 可见状态 / 投影 | 下一步提示与失败回退 |
| --- | --- | --- | --- |
| **Capture** | `nebis record --source plugin\|agent`、`nebis add --draft`、`nebis import --draft --write`、宿主 `hook` / MCP `capture` | 队列记录 `Captured`；`status --json` 的 `lifecycle.stages.capture` 显示采集/可学习记录数 | 达到触发条件时 `record` 返回 `reflect: true`；非法输入/密钥/满额按退出码拒绝，不伪造来源 |
| **Reflect** | `nebis reflect --compact --json`、`nebis reflect`、`nebis reflect --done`、`nebis reflect --cancel` | 批次 `due`/`batchId`/`records`/`attempts`；`status` 的 `lifecycle.stages.reflect` 与 `today` 的 `reflection`/`reflect` 动作 | 批次内可零提案（`--done` 返回 `produced: 0`），或 `--cancel` 丢弃；`reflect` 返回下一步 `nextCommand` |
| **Propose** | `nebis propose --file proposal.json`、`add --draft`、`import --draft --write` | 待审提案 `Proposed`；`propose`/`proposal list`/`proposal show` 带 `knowledgeState` | 无证据提案退出码 `3` 且不落盘；超待审上限先审阅/拒绝旧提案 |
| **Verify** | `nebis proposal show <id> --json`、`nebis replay run <task> --allow-unsafe-local`（本地显式） | `verificationStatus` 与 `knowledgeState.verification` 正交展示：`L1` 结构材料、`L2` 指定任务/回放行为验证、`L3` 仅来自记录的基线/对照评估（当前无真实 L3 结果）、`unverified`、`not-applicable`；L1/L2/L3 与 T0–T3 的区别见[指南](./replay-and-promotion.zh-CN.md) | 不伪造 `L3`；缺失证据/验证材料或闸门不通过时 `accept` 退出码 `3`，不要用 `--force` 绕过结构性检查 |
| **Review** | `nebis today`、`proposal list` / `show`、`proposal accept` / `reject` / `rollback` | `Proposed` → `Active`/`Paused`/`Expiring`；拒绝 → `Archived`；回滚 → `Revoked` | 默认 `AUTO_MERGE_MEMORY_ADD: false`；`reject` 保留原因，`rollback` 恢复前态并刷新已导出的 `nebis-memory` |
| **Recall** | `nebis recall --json`、`recall --preview --json`、`export --write`、`audit [--rollback]` | `details.lifecycle.projectedState`、`details.provenance.review`、`status.scopes[].knowledgeStates` 与 `knowledge --json` 的 `knowledgeState` 一致 | 状态与审计记录（`ledger.jsonl` 的 `proposal:*`/`memory:rollback`）一致；`recall --preview` 不产生曝光副作用 |

`status --json` 新增只读的 `lifecycle.stages`（Capture/Reflect/Propose/Verify/Review/Recall 计数或状态）与 `nextActions[]`；`status` 文本也会输出 `next:` / `下一步` 提示。它们只读取既有存储与投影，不新增顶层命令，也不改变默认策略、排序或存储格式。

---

## 2. 准备环境（约 1 分钟）

要求 **Node.js 20+**，并在一个项目目录（含 `.git` 或已有 `.nebis/` 的仓库根目录）执行。**不要**在真实个人仓库里直接粘贴本指南的示例文本；建议先用第 8 节的隔离环境演练，再改成你自己的真实规则。

```bash
node --version                 # 应为 v20.x 或更高
```

### 2.1 安装并初始化

```bash
npm i -g @nebis/cli
nebis --version                # 预期输出 0.6.9（以当前安装版本为准）
cd /path/to/your-project
nebis init --scope project --json
```

**成功判定**：

- `nebis --version` 退出码 `0`，输出当前 CLI 版本（当前仓库为 `0.6.9`）。
- `init` 返回 `created: true`、`scope: "project"`，并生成 `.nebis/`；已是已初始化仓库时 `created` 可为 `false`，不影响后续步骤。
- `nebis` 必须在 `PATH` 中；若只在临时进程里用 `npx @nebis/nebis`，宿主 shell 找不到 `nebis`，需要按 [README 安装章节](../../README.zh-CN.md#安装) 显式传 `--command`。

**不全局安装的替代路径**：看 [README 安装章节](../../README.zh-CN.md#安装) 的 `npx @nebis/nebis` 显式 `--command` 示例。本指南后续命令假定 `nebis` 可执行。`nebis setup --json` 的 `preflight` 会在 `kernelOnPath: false` 或检测到 `npx` 临时运行时给出 `npxRisk: true` 与可直接复制的 `remediationCommand`。

<details>
<summary>常见卡点：`nebis: command not found` 或 `doctor` 报 `not-on-path`</summary>

- 原因：全局 npm `bin` 目录不在 `PATH`，或当前 Node 低于 20。
- 下一步：按 `nebis doctor --json` 中 `kernel.diagnosis.nextCommand`（通常为 `npm i -g @nebis/cli`）修复，新开一个 shell 再运行 `nebis --version`。
- 完整恢复步骤：[错误恢复手册 · 安装失败或不在 PATH](./recovery.zh-CN.md#install-failed)。

</details>

### 2.2 三承诺宿主统一一键接入与首次成功验收检查表

三承诺宿主（`claude-code`、`codex`、`opencode`）统一使用 `nebis setup --tool <claude-code|codex|opencode> [--preset balanced] --write` 完成初始化、预设写入、Hook 或插件接线与宿主策略编译；先去掉 `--write` 预览，再执行写入：

```bash
nebis setup --tool <claude-code|codex|opencode> [--preset balanced] --write
nebis setup --tool claude-code --preset balanced --write
nebis setup --tool codex --preset balanced --write   # 随后在 Codex 内运行 /hooks 授信
nebis setup --tool opencode --preset balanced --write
```

Codex 完成后仍需在 `/hooks` 中授信，opencode 2.x 由插件记录轮次、召回保持手动或导出技能。`setup --json` 的 `preflight` 会返回 `kernelOnPath`、`npxRisk`、`remediationCommand`、`capabilitySummary`、`degradationNotes` 与 5 步 `postSetupChecklist`。

**首次成功验收检查表（First-Value Acceptance Criteria / Acceptance Checklist）**：

| 检查项 | 命令 | 预期关键字段 | 退出码 |
| --- | --- | --- | --- |
| 项目存储已初始化 | `nebis init --scope project --json` | `scope: "project"`、`created: true`（已存在时为 `false`）、`.nebis/` 存在 | `0` |
| 三承诺宿主统一接入 | `nebis setup --tool <claude-code\|codex\|opencode> --preset balanced --write --json` | `wiring.verified: true`、`controlPlane.preset: "balanced"`、`preflight.kernelOnPath` 为布尔值、`preflight.postSetupChecklist` 含 5 步 | `0` |
| 录入可审知识 | `nebis add "<规则>" --draft --json` | `draft: true`、`applied: false`、`id` 形如 `p-YYYYMMDD-NNN` | `0` |
| 审阅待审提案 | `nebis today --json` | `proposals`、`proposalIds` 含刚录入的 ID、`actions` 含 `review-proposals` | `0` |
| 接受并导出 | `nebis proposal accept <id> --json` 与 `nebis export --write --json` | `applied: true`、`dryRun: false`、`memory.written: true` | `0` |
| 召回生效规则 | `nebis recall "<关键词>" --json` | `contract.name: "nebis.recall"`、`hits[]` 命中已接受规则 | `0` |
| 诊断存储与宿主 | `nebis doctor --json` | `kernel.onPath`、`diagnostics[]` 含 `code`/`nextCommand`/`expectedExitCode`、`defects` 为空 | `0` |

---

## 3. Capture：用 `add` 和 `import` 录入两条待审知识（约 3 分钟）

本阶段只调用**人工入口**：`add` 和 `import`。它们把内容写入本地队列和待审提案；**不会**自动合入记忆，也**不会**产生真实宿主 Hook 证据。

### 3.1 用 `add --draft` 保存一条记忆规则

```bash
nebis add "对外报价必须注明含税与有效期" \
  --when "对外报价或合同" \
  --tags pricing \
  --aliases "含税,报价" \
  --draft --json
```

**成功判定**：

- 返回 JSON 中 `draft: true`、`applied: false`、`exported: false`。
- `id` 形如 `p-YYYYMMDD-001`，`kind: "memory"`，`target: "memory.jsonl"`。
- 此时 `memory.jsonl` 尚未写入这条规则，它只是待审提案；`proposal list --json` 的 `pending` 中可见。

> `--draft` 是“先审后合”的入口；去掉 `--draft` 时 `add` 会以人工身份立即 `accept` 并尝试导出，这是给明确知道自己要立即采纳的人用的捷径。本指南保留待审步骤，便于在 Review 阶段看到完整闸门。
>
> 上述提案在写入时可能显示 `risk: "high"` 与 `evidence-unverifiable` 标签（写入时尚未回读队列）；`proposal accept` 会按已观测队列重新判定，本流程应返回 `risk: "low"`。不要为此手工改提案文件或使用 `--force`。

### 3.2 用 `import --draft --write` 导入一段人工笔记

先创建待导入的笔记（纯文本，内容会按段落解析；不要放密钥）：

```bash
cat > notes.md <<'EOF'
用户：内部包发布前必须运行离线测试，并记录结果。

助手：好的，已在发布清单中加入离线测试步骤。
EOF
```

先预览（不写入），确认无误后再写：

```bash
nebis import --file notes.md --draft --json
nebis import --file notes.md --draft --write --json
```

**成功判定**：

- 预览返回 `write: false`、`draft: true`、`written: null`，但会显示解析出的待生成提案 `proposalId`（形如 `p-YYYYMMDD-002`）。
- 写入返回 `write: true`、`source: "human"`、`written.queue: 1`、`written.proposals` 含一个提案 ID；`format: "text"`、`count: 1`。
- 默认 `--source` 为 `human`（人工显式录入）；若显式加 `--source agent`，只会标记“Agent 录入但内核未直接观测”，仍然不是 `native-hook` / `plugin`。
- `import` 即使带 `--draft --write` 也只生成待审提案，**不会**自动合入。

<details>
<summary>常见卡点：import 无输出或报错、待审提案满额</summary>

- `no importable items found`（退出码 2）：`--file` 内容为空或无法解析。
- `secret-detected`（退出码 3）：文本包含疑似密钥，先脱敏再导入。
- 超出 `MAX_PROPOSALS_PER_BATCH`（默认 3 份待审）：先 `nebis today` / `nebis proposal list` 审阅已有提案；不要绕过上限。
- 退出码 3 的 `ERR_TX_PENDING` / `ERR_TX_CORRUPT`：见[事务未完成或损坏](./recovery.zh-CN.md#transaction-pending)。

</details>

---

## 4. Proposal：确认待审对象（约 1 分钟）

```bash
nebis proposal list --json
```

**成功判定**：

- `storeScope: "project"`，`pending` 有 2 项（上面的两条），`merged` / `rejected` 为空（初次演练）。
- 两项的 `scope` 都是 `"memory"`、`action` 都是 `"add"`、`target` 都是 `"memory.jsonl"`；记录 `claim` 让你能核对自己录入的文本。
- 此时两项都只是 **Proposal（待审）**，还不是 Active 知识；`recall` 此时不应命中它们。

把两个待审 ID 存入 shell 变量，后续命令直接复用（也可以用你肉眼复制的实际 ID）：

```bash
ID_ADD=$(nebis proposal list --json | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>console.log(JSON.parse(s).pending.find(p=>p.claim.includes("对外报价")).id))')
ID_IMPORT=$(nebis proposal list --json | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>console.log(JSON.parse(s).pending.find(p=>p.claim.includes("内部包发布前")).id))')
echo "$ID_ADD $ID_IMPORT"
```

**成功判定**：输出两个 `p-YYYYMMDD-NNN` 形式的 ID，非空。

---

## 5. Review：用 `today`、`proposal show`、`proposal accept` 人工审阅（约 4 分钟）

### 5.1 看今日待办

```bash
nebis today --json
```

**成功判定**：`proposals: 2`，`proposalIds` 包含上面的两个 ID，`actions` 中有 `action: "review-proposals"`、`count: 2`，并给出 `nebis proposal list --scope project` 提示。若你之前已经接受过，数字会相应减少。

### 5.2 查看单条提案

```bash
nebis proposal show "$ID_ADD" --json
```

**成功判定**：

- `bucket: "pending"`、`storeScope: "project"`，`proposal.scope: "memory"`、`proposal.action: "add"`，`proposal.claim` 与录入一致。
- `verificationStatus.status` 通常为 `"unverified"`（本示例没有运行回放或行为验证；这不阻止低风险记忆新增通过闸门，但 Reviewer 必须知道它未经执行验证）。
- `evidenceProvenance[].tier` 为 `"user-confirmed"`（人工录入），`evidenceTrust.counts["host-hook"]` 为 `0` —— 这正是“不是真实宿主 Hook 证据”的可见确认。
- 如果文本里出现 `related`，先检查是否与已有规则重复或冲突，再决定是否接受。

### 5.3 显式确认并合入

逐条审阅后执行（两条分别执行；这是**人工确认步骤**，不是自动合入）：

```bash
nebis proposal accept "$ID_ADD" --json
nebis proposal accept "$ID_IMPORT" --json
```

**成功判定**：

- 两条都返回 `applied: true`、`risk: "low"`；`id` 与输入一致。
- `memoryRefreshed` 可能为 `null`（尚未建立宿主导出目标）或显示已刷新；以 `applied: true` 和下一步 `export --write` 为准。
- 再运行 `nebis proposal list --json`：`pending` 为空、`merged` 含两项；`nebis today` 中待审提案数变为 0。
- 此时两条知识的状态变为 **Active**（`memory.jsonl` 已写入，具有可回滚的历史记录）。

可选核对（只读）：

```bash
nebis proposal show "$ID_ADD" --json   # 此时 bucket 应为 merged
```

<details>
<summary>常见卡点：accept 被拒绝或退出码非 0</summary>

- `proposal accept` 退出码 `2`：ID 不存在或参数错误；先 `nebis proposal list --json` 核对实际 ID。
- 退出码 `3`：闸门拒绝（例如证据/哈希/规则问题）；用 `nebis proposal show <id>` 与 `nebis explain <code|proposal>` 查原因。不要改档案或 `--force` 绕过哈希栅栏与结构规则。
- 退出码 `4`：该提案已经处于 `merged` / `rejected` / `rolled_back`，无需重复接受。
- `ERR_TX_PENDING` / `ERR_TX_CORRUPT`、`ERR_LEDGER_TORN`、`ERR_LEDGER_CHAIN`、`ERR_MEMORY_TORN`：分别按[事务未完成](./recovery.zh-CN.md#transaction-pending)、[账本残行](./recovery.zh-CN.md#ledger-torn)、[账本哈希链失败](./recovery.zh-CN.md#ledger-chain)、[记忆损坏](./recovery.zh-CN.md#memory-corrupted)处理；优先看 `nebis doctor --json` 的 `diagnostics[].nextCommand` 与 `guide`。

</details>

---

## 6. Export：把 Active 知识暴露到宿主可见目录（约 2 分钟）

先预览（默认只读），确认无误再加 `--write`：

```bash
nebis export --json
nebis export --write --json
```

**成功判定**：

- 预览：`dryRun: true`，`targets` 至少包含 `id: "agents"`（通用 Agent Skills 目录），`plans` 显示将生成/链接 `nebis-memory`。
- 写入：`dryRun: false`，`memory.written: true`、`memory.entries: 2`；`plans` 中 `target: "agents"`、`skill: "nebis-memory"` 的 `action` 为 `"create"`（重复运行时可为 `"unchanged"`），`applied: true`。
- 存储内生成 `.nebis/skills/nebis-memory/SKILL.md`，并在宿主可见目录建立链接。

检查宿主可见文件（文件级可见性，不是真实宿主运行证据）：

```bash
test -L .agents/skills/nebis-memory && readlink .agents/skills/nebis-memory
grep -F "对外报价必须注明含税与有效期" .agents/skills/nebis-memory/SKILL.md
grep -F "内部包发布前必须运行离线测试" .agents/skills/nebis-memory/SKILL.md
head -8 .agents/skills/nebis-memory/SKILL.md
```

**成功判定**：链接存在（指向 `../../.nebis/skills/nebis-memory`），`grep` 两条都退出码 `0`，头部有 `name: nebis-memory` 与 `2 merged entries` 描述。

如果你已经接入 Claude Code、opencode 等宿主，也可以把同一份知识导出到指定宿主目录（可选；仍需真实宿主运行才算 E2E）：

```bash
nebis export --tool claude-code --write --json
test -L .claude/skills/nebis-memory
```

> 这一步只说明文件已放到宿主可读取的目录；**不证明**宿主已加载该技能或 Hook 已触发。真实宿主验证请运行 `node scripts/verify-host-e2e.mjs <host> --json`，并查看[宿主验证记录](../testing/product-validation.zh-CN.md)。

<details>
<summary>常见卡点：export 退出码 3 / 5</summary>

- `ERR_SKILL_ADMISSION`（退出码 3，`team skill admission refused`）：团队技能源未通过准入；先 `nebis doctor --skills --json` 或 `nebis remote team validate --dir "$NEBIS_TEAM_DIR" --json`，按[导出退出码 3](./recovery.zh-CN.md#export-exit-3)修复，不要手工改写宿主目录绕过。
- `ERR_MEMORY_TORN` / 记忆损坏（退出码 3）：按[记忆损坏或冲突](./recovery.zh-CN.md#memory-corrupted)修复后再导出。
- `ERR_TX_PENDING`：按[事务未完成或损坏](./recovery.zh-CN.md#transaction-pending)先恢复事务。
- 退出码 `5`（部分路径被拒绝）或已有同名非 nebis 链接：预览会列出冲突路径；确认现有文件归属后再处理，不要删除用户自己的文件。

</details>

---

### 6.4 团队技能目录验签与准入（Entry A，可选）

如果你有小团队 Git 仓库（含 `nebis-team.json`、`nebis-team.sig` 与 `skills/<name>/`），可在同一隔离环境中验证第二条价值工作流：

```bash
export NEBIS_TEAM_DIR=/path/to/team-repo
nebis remote team validate --dir "$NEBIS_TEAM_DIR" --json
nebis doctor --skills --json
nebis export --write --json
nebis report --skill-admissions --json
```

**成功判定**：

- `remote team validate --json` 返回 `ok: true`，逐项校验 Ed25519 签名、`packageDigest` 与撤销/策略；签名缺失或不可信时失败关闭。
- `doctor --skills --json` 的 `skillTrust.team.summary.admitted` 与逐技能 `checks.releaseSignature`/`checks.digest` 给出信任报告；`runtimeConformance` 始终为 `unobserved`。
- 任一文件被篡改而未重签、策略拒绝或版本已撤销时，`export --write` 以退出码 `3` 失败关闭（无 `--force` 绕过），并在 `ledger.jsonl` 写入 `skill:admission` 拒绝事件；`report --skill-admissions --json` 可核对拒绝计数。
- 团队仓库格式、撤销语义与策略继承细节见[团队 Git 仓库契约](../team-git-repo.zh-CN.md)。

---

## 7. Recall：验证可检索与可解释（约 2 分钟）

### 7.1 手动检索（`--json` 契约）

```bash
nebis recall "对外报价 含税 有效期" --json
nebis recall "内部包 离线测试" --json
```

**成功判定**：

- 第一条返回 `contract: { "name": "nebis.recall", "version": 1, "mode": "search" }`，`hits` 中至少有一条 `text` 为 `对外报价必须注明含税与有效期`；第二条命中 `内部包发布前必须运行离线测试，并记录结果。`。
- 命中项的 `details` 包含：
  - `content`：记忆 ID、版本号、scope、正文；
  - `reason`：命中的通道（如 `lexical`、`semantic`、`alias`）与分数；
  - `applicability`：`when` / `notWhen` / paths / taskTypes / stack；
  - `provenance.review.proposalId` 指向你在 Review 阶段接受的提案 ID，`provenance.review.status` 为 `"merged"`；
  - `lifecycle.state` 为 `"active"`（不是草稿或被归档）；
  - `notices`（`conflict`/`duplicate`/`paused`/`expiring-soon`/`low-confidence` 提示，本例应为空）与 `feedback.readCommand`（形如 `nebis usage memory m-…`）。
- 默认文本输出与预算/排序口径保持兼容；机器消费请用 `--json`。完整字段契约见 [SPEC-18](../archive/spec-18-recall-result-contract.zh-CN.md)。
- P1-03 边界：冲突或治理暂停项会在 `--preview`/hook 自动召回中被拦住（手动 `recall` 保留供人工复核并带提示），过期/未生效/退役/回滚记忆与非活跃技能不会出现在召回中；`notWhen` 反例命中会过滤候选，目录型 `applicability.paths`（如 `packages/web/**`）也匹配只提到目录的查询。这些是离线词面/概念规则，`npm run eval:gate` 的合成基准与 `recall-quality-p103.mjs` 不代表真实宿主召回效果或 L3 任务收益。

> **召回边界（P1-03）**：`notWhen` 是排除边界——查询命中反例时跳过该条，而不是只降低分数；过期规则不会被召回。`--json` 的 `notices` 会提示冲突、重复、暂停与即将过期（`expiring-soon`）知识，`--preview` 对冲突扣留给出警告；这些提示不改变知识本身，也不代表真实宿主的自动注入已经验证。离线指标与剩余限制见 [Recall 质量与离线回归记录](../testing/recall-quality.zh-CN.md)。

### 7.2 自动召回预览（无曝光副作用）

```bash
nebis recall --preview --task-type simple-qa --json "对外报价 含税 有效期"
```

**成功判定**：

- `contract.mode: "preview"`，`decision.action: "inject"`、`decision.reason: "selected"`；
- `selected` 中含目标记忆，且带同样的 `details`（版本、审核记录、生命周期 `active`、反馈入口）；
- `--preview` 不写入 `usage` / 曝光记录，也不代表真实宿主的自动注入已经验证（宿主差异见[支持等级与验证记录](../testing/product-validation.zh-CN.md)）。

<details>
<summary>常见卡点：recall 没有命中</summary>

- 刚录入但未 `proposal accept`：仍是 Proposal，不会参与召回；先完成 Review。
- 查询词太泛或没包含正文里的关键词：用正文关键词、别名（`--aliases`）或 `--when` 中的词再试；`--limit` 只扩大候选数，不降低最低分（默认 `RECALL_MIN_SCORE = 2`）。
- 设置了 `RECALL_STACK_TAGS` 或 `RECALL_SOURCES` 等配置：确认当前项目配置没有把候选过滤掉；先看 `recall --preview --json` 的 `decision.skipped` 与 `warnings`。
- 仍异常：运行 `nebis doctor --json` 检查 `defects.unreadableMemory`、`mergeConflicts`、`unusableSkills`，按[错误恢复手册](./recovery.zh-CN.md)处理。

</details>

---

### 7.3 反馈回收：采用、拒绝、纠正与失败（P1-08）

在同一个隔离项目中，本地反馈会被回收为可审阅的改进项，而不会自动改知识：

```bash
# 采用：记录一次已合入/已读知识的使用（宿主适配器也会自动上报）
nebis usage memory m-… --scope project --json

# 失败/纠正：宿主记录 S1/S2 后，查看健康度与改进草稿
nebis health --json
nebis improve --skill <技能名> --draft --json

# 纠正：查看重复纠正候选；预览后用 reviewToken + --write 才生成待审提案
nebis corrections --json
nebis corrections review --json < decision.json
nebis corrections review --write --json < decision.json

# 拒绝：被拒提案与被忽略的纠正候选会进入 health.feedback 的 rejection 项
nebis proposal reject <提案ID> --reason "duplicate guidance" --json

# 复核链路
nebis trace <技能名|提案ID> --json
nebis knowledge --days 30 --json
```

**成功判定**：

- `health --json` 含只读 `feedback`：`items[]` 每项带 `itemId`、`kind`（`adoption` / `rejection` / `correction` / `failure`）、`status`、`evidence` 与 `review`（含 `command`，部分含 `trace`/`recurrence`/`explain`）；`counts` 汇总四类数量，`truncated` 报告每类省略数量。
- `usage --json` 的 `summary[]` 带 `itemId`、`feedbackKind: "adoption"`、`review`；`improve --json` 的 `suggestions[]` 带 `itemId`、`feedbackKind`、`healthItemId`、`review`；`corrections --json` 的 `candidates[]`/`rules[]` 带 `itemId`/`review`，`ignoredItems[]` 列出被忽略候选。同一改进项在不同命令中复用同一 `itemId`。
- 已接受纠正生成的待审提案带 `feedback: { kind: "correction", candidateId, fingerprints }`，可用 `nebis proposal show` 与 `nebis trace` 追踪。
- 以上读取命令不写存储、不自动生成提案、不自动合入、不改变 `recall` 排序；`recall --json` 的 `details.feedback.recorded` 仍为 `null`（预留字段，当前不由 `recall` 写入反馈）。原始会话 ID、引用、正文与拒绝理由不会出现在 `feedback` 映射中。
- 隔离端到端测试 `packages/cli/test/feedback-loop.mjs` 覆盖采用/失败/纠正/拒绝链路、只读快照与排序/自动合入不变；这是维护者隔离测试，不是真实宿主 E2E 或真实效果验证。

## 8. 收尾检查：doctor 诊断、常见卡点与备份（约 2 分钟）

### 8.1 看 doctor 诊断（含 P0-02 可执行建议）

```bash
nebis doctor --json
```

**成功判定**：

- `kernel.onPath` 非空且 `kernel.diagnosis.code: "kernel-on-path"`（如果你通过 `node packages/cli/bin/nebis.mjs` 直接从源码运行而没有可执行的 `nebis` 在 `PATH`，会得到 `not-on-path`，按第 2 节修复或使用第 9 节隔离演练的包装脚本）。
- `defects` 中 `incompleteLedgers`、`ledgerIntegrity`、`pendingTransactions`、`unusableSkills`、`unreadableMemory`、`mergeConflicts` 均为空。
- 每条 `diagnostics[]` 都有 `code`、`severity`、`reason`、`impact`、`remediation`、`guide`（指向 `docs/guides/recovery.zh-CN.md#…`）、`nextCommand`（无法安全自动修复时为 `null`）和 `expectedExitCode`。
- 未接入宿主的隔离项目里，适配器显示 `verdict: "absent"` 或可选插件 `plugin-not-installed` 属正常提示（`severity: "info"`），不是失败。**注意：你看不到 `verdict: "live"` 是预期结果**，因为手工 `add` / `import` 的 `source` 是 `human`，不会伪造 `native-hook` / `plugin`；`queue/*.jsonl` 中本指南产生的记录应全部是 `source: "human"`。

如果你已接入真实宿主（见 [README 安装与适配器表](../../README.zh-CN.md#安装)），并按宿主要求完成授信与真实会话，再检查 `verdict` 与 `lastSeen`；否则按常见卡点处理：

| 症状 / 诊断码 | 含义与下一步 | 手册条目 |
| --- | --- | --- |
| `not-on-path` / `kernelNotOnPath` | `nebis` 不在 PATH；按 `nextCommand` 安装或显式 `--command` 重连 | [安装失败或不在 PATH](./recovery.zh-CN.md#install-failed) |
| `configured-never-triggered` | 已配置钩子但无宿主记录；检查宿主信任（如 Codex `/hooks`）与 PATH，完成一次真实会话 | [Hook 未触发](./recovery.zh-CN.md#hook-not-triggered) |
| `present-but-unconfigured` | 检测到宿主但没有 nebis 标记；先预览再 `--write` 接入 | [宿主存在但未接入](./recovery.zh-CN.md#present-but-unconfigured) |
| `mcp-config-invalid` | MCP JSON 或命令路径无效；手动修 JSON 或重跑受管接入 | [MCP 配置无效](./recovery.zh-CN.md#mcp-config-invalid) |
| `ERR_TX_PENDING` / `ERR_TX_CORRUPT` / `pending-transaction` | 写事务未完成或损坏；先预览 `nebis doctor --recover-tx --json`，确认后 `--write` | [事务未完成或损坏](./recovery.zh-CN.md#transaction-pending) |
| `ERR_LEDGER_TORN` / `ledger-torn` | 账本末行不完整；`nebis doctor --repair-ledger --write --json` 保留隔离归档 | [账本残行](./recovery.zh-CN.md#ledger-torn) |
| `ERR_LEDGER_CHAIN` / `ledger-chain-mismatch` | 账本哈希链失败，**没有自动修复**；保持现场并人工调查证据 | [账本哈希链失败](./recovery.zh-CN.md#ledger-chain) |
| `ERR_MEMORY_TORN` / `unreadableMemory` / `mergeConflicts` | 记忆损坏或合并冲突；先备份再修复残行/冲突标记 | [记忆损坏或冲突](./recovery.zh-CN.md#memory-corrupted) |
| 权限不足 / `lock timeout` / `droppedTurns` | 检查属主与权限、确认无并发写入；过期锁由下次命令回收 | [权限与锁超时](./recovery.zh-CN.md#permission-lock) |
| `unusableSkills` | 技能缺 `SKILL.md`、超 256 KiB、坏 frontmatter 或冲突标记 | [技能不可用](./recovery.zh-CN.md#unusable-skill) |
| `export --write` 退出码 3 / `ERR_SKILL_ADMISSION` | 团队源准入拒绝；修复团队仓并重新校验 | [导出退出码 3](./recovery.zh-CN.md#export-exit-3) |

### 8.2 备份这次有效状态（衔接 P0-04）

在继续修改或演练破坏性恢复前，先预览再写入备份（不覆盖已有备份，不备份锁/临时文件）：

```bash
BACKUP="$HOME/nebis-backups/first-value-$(date +%Y%m%d-%H%M%S)"
nebis ops backup "$BACKUP"
nebis ops backup "$BACKUP" --write
```

**成功判定**：预览 `dryRun: true`；写入 `written: true` 且 `manifestFile` 指向 `<BACKUP>/manifest.json`，清单包含 `memory.jsonl`、`proposals/merged/`、`skills/nebis-memory/SKILL.md` 等，`skipped` 中最多见到 `.lock`。恢复前先预览 `nebis ops restore "$BACKUP"`，确认后加 `--write`；完整边界见[备份与恢复规程](./backup-restore.zh-CN.md)。

---

## 9. 隔离环境可重复演练（维护者/新用户都适用）

下面脚本在临时目录、独立 `HOME`/`USERPROFILE` 中运行，清除 `NEBIS_*`、`DSH_PROFILE_DIR`、`NEBIS_TEAM_DIR`、`NEBIS_REMOTE_DIR`、`NEBIS_REMOTE_PROVIDER`、`REMOTE_PROVIDER` 等环境变量，并用仓库当前源码的 `nebis` 包装脚本放在临时 `PATH` 首位；不会触达你的真实 `~/.nebis` 或真实项目。在 nebis 仓库根目录执行：

```bash
(
  set -eu
  REPO="$(pwd)"
  scratch="$(mktemp -d)"
  mkdir -p "$scratch/home" "$scratch/project/.git" "$scratch/bin" "$scratch/tmp"
  export HOME="$scratch/home" USERPROFILE="$scratch/home"
  export TMPDIR="$scratch/tmp" TMP="$scratch/tmp" TEMP="$scratch/tmp"
  for key in $(env | awk -F= '/^(NEBIS_|DSH_PROFILE_DIR=|REMOTE_PROVIDER=)/ {print $1}'); do
    unset "$key" || true
  done
  unset NEBIS_TEAM_DIR NEBIS_REMOTE_DIR NEBIS_REMOTE_PROVIDER DSH_PROFILE_DIR REMOTE_PROVIDER
  NODE_DIR="$(dirname "$(command -v node)")"
  printf '#!/bin/sh\nexec "%s" "%s" "$@"\n' "$(command -v node)" \
    "$REPO/packages/cli/bin/nebis.mjs" > "$scratch/bin/nebis"
  chmod +x "$scratch/bin/nebis"
  export PATH="$scratch/bin:$NODE_DIR:/usr/bin:/bin"
  cd "$scratch/project"

  nebis --version
  nebis init --scope project --json >/dev/null

  nebis add "对外报价必须注明含税与有效期" \
    --when "对外报价或合同" --tags pricing --aliases "含税,报价" \
    --draft --json >/dev/null

  cat > notes.md <<'EOF'
用户：内部包发布前必须运行离线测试，并记录结果。

助手：好的，已在发布清单中加入离线测试步骤。
EOF
  nebis import --file notes.md --draft --json >/dev/null
  nebis import --file notes.md --draft --write --json >/dev/null

  ID_ADD=$(nebis proposal list --json | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>console.log(JSON.parse(s).pending.find(p=>p.claim.includes("对外报价")).id))')
  ID_IMPORT=$(nebis proposal list --json | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>console.log(JSON.parse(s).pending.find(p=>p.claim.includes("内部包发布前")).id))')
  nebis today --json >/dev/null
  nebis proposal show "$ID_ADD" --json >/dev/null
  nebis proposal accept "$ID_ADD" --json >/dev/null
  nebis proposal accept "$ID_IMPORT" --json >/dev/null

  nebis export --json >/dev/null
  nebis export --write --json >/dev/null
  test -L .agents/skills/nebis-memory
  grep -F "对外报价必须注明含税与有效期" .agents/skills/nebis-memory/SKILL.md >/dev/null
  grep -F "内部包发布前必须运行离线测试" .agents/skills/nebis-memory/SKILL.md >/dev/null

  nebis recall "对外报价 含税 有效期" --json >/dev/null
  nebis recall --preview --task-type simple-qa --json "对外报价 含税 有效期" >/dev/null

  nebis doctor --json >/dev/null
  backup="$scratch/backup-1"
  nebis ops backup "$backup" --json >/dev/null
  nebis ops backup "$backup" --write --json >/dev/null
  nebis ops restore "$backup" --json >/dev/null

  echo "first-value isolated rehearsal OK"
  rm -rf "$scratch"
)
```

自动化回归：

- `node --test packages/cli/test/first-value.mjs`（已接入 `npm test`）重复上述步骤并断言每步的 JSON 成功判定、宿主可见文件、`recall --json` 契约、doctor 诊断字段、备份清单，以及“手工采集不产生真实宿主 Hook 证据”。
- `node --test packages/cli/test/knowledge-lifecycle.mjs`（已接入 `npm test`）在隔离临时目录与独立 `HOME`/`USERPROFILE` 中运行完整 Knowledge Lifecycle 剧本：Capture（`record`/`add`/`import`）→ Reflect（批次触发/读取/关闭/零提案/取消）→ Propose（有效提案与缺失证据退出码 `3`）→ Verify（L1 与真实本地回放 L2，不伪造 L3）→ Review（`today`/`proposal show`/`reject`/`accept`）→ Recall（`--json`/`--preview` 契约与 `projectedState`）→ 导出宿主可见文件 → `proposal rollback` 与 `audit --rollback`，并核对状态投影与账本事件一致。它也是维护者隔离自动测试，不是真实宿主 E2E。

---

## 10. 15 分钟验收记录与证据边界（2026-12-27）

| 项目 | 记录 |
| --- | --- |
| **验收方式** | 维护者在 macOS 隔离临时目录 + 独立 `HOME`/`USERPROFILE` 中，按本指南命令顺序执行真实 CLI（当前仓库源码经临时 `PATH` 包装为 `nebis`） |
| **实测耗时** | 自动化全流程（安装初始化 → add/import → proposal/today/show/accept → export/宿主可见检查 → recall/preview → doctor → backup/restore 预览）单次实测约 4.9 秒（与其他测试并行时约 8.4 秒），远低于 15 分钟目标；不含 npm 全局下载时间（隔离演练不联网） |
| **结果** | 所有步骤退出码 `0`；两条 `proposal accept` 均为 `risk: "low"`；`recall --json` 命中并返回 `contract` 与 `details`；`doctor` 无账本/事务/记忆缺陷；导出文件包含两条 Active 知识 |
| **发现与阻塞点** | 无阻塞性问题。注意点：① 隔离环境若未把 `nebis` 放入 `PATH`，`doctor` 会给出 `not-on-path`，已作为第 2 节卡点说明；② `add --draft` / `import --draft` 写入时的 `risk` 预估可能带 `evidence-unverifiable`，`proposal accept` 会按队列证据重新判定为 `low`，已在第 3 节说明；③ 提案 ID 含日期，指南用 shell 变量提取以保证可复现 |
| **证据边界** | 这是**维护者脚本化隔离演练**与自动化测试，不是真实新用户人工试用；未收集真实用户耗时/反馈；未接入真实宿主，因此未产生 `native-hook`/`plugin` 证据或真实宿主 E2E（见[宿主验证记录](../testing/product-validation.zh-CN.md)）；无真实模型或外网调用 |
| **未完成项** | 真实新用户（非维护者）在真实项目中的 15 分钟人工试用与反馈，留待试点阶段补充；在此之前不得把本次记录表述为真实用户研究 |

## 11. 修订记录

- **2026-12-27**：初版（P0-08）。新增从安装到 Capture → Proposal → Review → Recall 的可复现步骤、成功判定、常见卡点与隔离演练脚本；明确人工/Agent 入口与真实宿主 Hook 的证据边界，衔接 P0-02 `doctor` 诊断、P0-03 恢复手册、P0-04 备份/恢复与 P0-05 Recall 契约；记录维护者隔离演练耗时与真实新用户试用未执行。
- **2026-12-27（P1-02）**：补充六阶段 Knowledge Lifecycle 状态/下一步提示与失败回退速查（Capture → Reflect → Propose → Verify → Review → Recall），链接 `status.lifecycle`、`today.reflection`、`proposal knowledgeState`、L1/L2/L3 边界与 `packages/cli/test/knowledge-lifecycle.mjs` 端到端隔离剧本；明确该测试不是真实宿主 E2E、真实新用户试用或 L3 效果验证。
- **2026-12-28（P1-03）**：在 Recall 成功判定中补充 `duplicate`/`paused` 提示与冲突/暂停/过期/非活跃过滤边界、`notWhen` 与目录型 `applicability.paths` 行为，以及离线合成基准不宣称真实宿主/L3 效果的说明；未新增命令或改变默认预算/自动合入策略。
- **2026-12-28（P1-09）**：在入口链接[问题场景与采用路径](../product/problem-scenarios.zh-CN.md)并注明本指南对应场景 1；既有命令与成功判定不变，真实新用户试用仍未执行。
- **2026-12-28（P1-05/P1-08）**：Verify 行补充 L3 仅来自记录的基线/对照评估（当前无真实 L3 结果）并链接[Replay、验证等级与 Promotion 指南](./replay-and-promotion.zh-CN.md)；新增 §7.3 反馈回收（`health.feedback` 映射采用/拒绝/纠正/失败到稳定 `itemId` 与 `review`/`trace` 入口，只读、不自动改知识、不改变排序或自动合入）；真实新用户试用仍未执行。
- **2026-12-31**：新增 §0 双工作流 30 秒演示与 §6.4 团队技能目录验签/准入可复制步骤，与英文版 `first-value.md` 的 `demo --mode team` 入口保持一致；两者仍明确为离线临时目录演示，不是真实宿主 E2E 或运行时合规证明。
- **2027-01-02（SPEC-52）**：补充[团队从零接入指南](./team-onboarding.md)、[故障排查与恢复总手册](../operations/troubleshooting.md)、[产品场景验证标准](../product/scenario-validation.md)与[运行时证据与控制](../testing/runtime-conformance.md)交叉链接；五步主流程（`init/setup -> doctor -> work -> review -> improve`）与六维健康观测口径与 README 同步，既有命令与证据边界不变。
