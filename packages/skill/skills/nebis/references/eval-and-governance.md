# nebis · 治理、发布与回放细则（按需查阅）

> 本文档承接自 `../SKILL.md` 的扩展口径，仅在执行自动召回预览、知识治理、重复纠正审阅、团队发布或 T3 脚本回放时按需阅读。
> 原 `eval` 分组（18 个历史评测/BI/实验/费用/反馈命令）、`reflection-usage` 与 `@nebis/ledger` 已按 [RFC-0002](../../../../../docs/rfc-0002-long-term-positioning-and-slimming.zh-CN.md) 归档移除；`today` 已瘦身为纯 L1 待办入口，`report` 归入 `ops` 分组。

## 任务前召回与采纳后复查

- **接入自动召回**：先用 `nebis adapters --apply --tool <id> --auto-recall` 预览（如 `zcode`、`claude-code`、`codex`），确认目标与授权后再加 `--write`；用 `nebis adapters --json` 查看各宿主的 `autoRecall` 能力。项目默认只查本库，`RECALL_SOURCES` 可显式增加团队、已晋升的用户记忆或内置技能，`RECALL_SEMANTIC_GROUPS` 可定义本地同义词。
- **预算与去重**：默认每次最多 3 条、单次 1024 字节、约 320 Token，同一项目和宿主的同一会话近 24 小时累计上限 2048 字节（含提示头）；弱匹配、任务已明示要求、同会话已注入/已读取版本及只差标点的近似主张会自动跳过。
- **预览召回**：运行 `nebis recall --preview --task-type bugfix -- "修复订单导出"` 检查 `policy`、提示头、剩余预算与 `skipped` 分类计数（传 `--tool <id> --session <id>` 可按指定会话预览且不写曝光）。`--task-type` 仅搭配 `--preview` 使用，覆盖 `RECALL_TASK_TYPE`（默认 `auto`）。`RECALL_TASK_BUDGETS` 可按 `simple-qa`（默认 1 条 / 384B / 96 Token）、`bugfix`（3 条 / 768B / 192 Token）、`complex-dev` / `default`（继承全局上限）收紧预算。检索与自动召回读取记忆/技能声明的 `applicability`（`paths` 通配、`taskTypes`、`os`、`stack`/`languages`）；`nebis recall --path <files...>` 可显式传入逗号分隔文件路径做适用范围过滤与加权。负反馈只在 `health` / `nebis ui --json` 的 `ineffectiveSkills` 中提示，不会静默改变召回排序；降权须用 `knowledge govern --action demote|pause` 走 `reviewToken` 显式治理。
- **状态通道指标**：`nebis status --json` 的每个 `scopes[]` 含 `channels.capture`（`captured` / `dropped` / `total` / `successRate`）与 `channels.recall`（`sessionsWithCapture` / `sessionsWithRecall` / `usageEvents` / `injectionRate`），用于区分采集成功率与召回注入率。
- **复发复查**：判断某条提案合入后是否仍出现同类失败时，运行只读命令 `nebis recurrence <id> --days 7 --json`。报告实际窗口、匹配会话数与分母，注明缺失或歧义证据；`observed` 表示新会话出现相同引用，`not-observed` 仅表示当前样本未发现，`insufficient-data` 表示样本不足。不要从摘要还原原文，也不要仅凭未复发推断因果收益。

## 今日待办、知识治理与重复纠正

- **今日待办（`nebis today`）**：只读汇总当前作用域的待审提案、待处理重复纠正与知识复核优先动作（衰减建议按 `expired` > `post-read-failing` > `conflicting` > `scope-mismatch` > `unused-stale` > `expiring-soon` 排序；可合并的记忆重复以 `kind: "duplicate"`、`action: "merge-duplicate"` 进入优先动作；最多 3 条知识动作），支持 `--scope`、`--locale zh|en`、`--json`。
- **知识治理（`nebis knowledge`）**：先运行 `nebis knowledge --days 30 --json` 核对 `governance.first`、`governance.items[]`（重复/冲突/过期/陈旧等建议，含 `nextCommand`、多目标 `commands[]` 与目标 `knowledgeStates`）、`issues`、`versions`（每项含 `decay`：原因码、范围告警、建议动作与可预览 `nextCommand`）、`workflows` 与 `retireSuggestions`（下线建议）。`stale` 会自动核对记忆 `applicability.paths` 中的字面相对路径（缺失路径记为 `applicability-path-missing`，并附 `freshnessState` 与 `recommendedAction`）；`knowledge --json` 为陈旧/过期条目生成可预览的 `knowledge govern --action archive|pause` 命令，`today --json` 的 `freshness` 汇总计数与建议命令，均不自动改动知识。记忆重复按 `claimKey` 归一（忽略句末标点/大小写/空白），近似重复复用召回同阈值；不可合并、被 `pause`/`demote` 策略覆盖或仅涉及技能的重复只给 `inspect` 复核，不生成合并命令。`knowledge` 文本会列出 `duplicate`/`conflict`/`expired` 维护建议与命令。治理前用 `nebis knowledge inspect` 查看本地来源，再用 `nebis knowledge govern`（支持 stdin JSON 或参数式 `--action <merge|revise|archive|restore|pause|demote|resume> --id <versionId> --reason <text> [--text <body>] [--valid-until YYYY-MM-DD] [--reason-codes <codes>] [--context <json>]`）预览，人工核对旧版本与恢复方式后再带 `--review-token` 和 `--write` 落盘，审计轨迹会持久化 `reasonCodes` 与触发窗口快照；缺少证据时保留未知，不凭曝光次数自动改规则，也不自动修改知识。
- **重复纠正（`nebis corrections`）**：运行 `nebis corrections --json` 查看独立会话的明确纠正，先由用户核对对象、约束与适用范围（不从指纹还原原文）；用 `nebis corrections review --json` 从 stdin 预览，人工确认后再带 `reviewToken` 与 `--write` 落盘。代码、配置与提案另审。
- **反馈到改进项（P1-08）**：`nebis health --json` 的只读 `feedback` 块把 `usage` 采用、被拒提案/被忽略纠正、已接受纠正与技能失败行映射为带稳定 `itemId` 与 `review`/`trace` 入口的改进项；`improve`/`corrections`/`usage` 复用同一 `itemId`；不自动改知识、不改变排序或自动合入，`recall.details.feedback.recorded` 仍为 `null`（预留）。

## 排查重复问题、规则冲突与技能质量

- **重复信号与健康度**：
  - `nebis gaps --days 30 --json` 查找跨会话重复的 S1/S2 信号；`nebis gaps --show <hash> --json` 仅在本地核查会话，先看已有提案避免重复提交。精简复盘的 `repeated[].recordIndexes` 指向快照顶层 `records[]` 的零基下标，不可当作会话步骤号，也不可把历史查询直接补入当前批次。
  - `nebis health --json` 先看 `review` 并核对会话证据与当前正文；`check-coverage` 先核实是否采集了读取。相关性不能证明技能出错，无读取也不能直接退役。
- **模式、过时、冲突与改进草稿**：
  - `nebis patterns --days 30` 只读查看至少两个独立宿主会话的关联指纹、变体与类别，不直接认定共同根因。
  - `nebis stale --days 30 [--file baseline.json]` 只读复核可能过时的指引（`items[]` 用 `knowledgeId` 固定版本，`dependencies` 映射 `package.json` 声明，`files` 映射相对路径到 64 位 SHA-256）。
  - `nebis conflicts --json` 查看冲突规则与定位行（`knowledge --json` 会把冲突映射为版本化建议；多目标冲突逐条给出 `revise` 预览命令，仅技能的冲突保持 `inspect` 复核）；`nebis skills audit|overlap|optimize [--dir <path>]` 只读检查常驻描述开销、触发重叠与优化建议（技能重复不生成 `knowledge govern` 命令）。
  - `nebis improve --skill <name> --draft` 需至少两个独立会话在读取当前版本后首次出现相同具体信号；结合来源、定位行与回归检查人工复核，不直接改技能。
- **安装、漏斗与追踪**：
  - 验收安装先核对 `nebis --version`，再用 `nebis demo --locale zh` 在临时目录演练完整闭环。
  - 接入或卸载宿主先用 `nebis setup --tool <id> [--uninstall] --json` 预览，仅在明确授权后加 `--write`（不自动代为授信；遇到链接配置先核对实际路径）。
  - 本地漏斗与排障使用 `nebis report [--write]`（`ops` 分组）、`nebis explain <code|proposal>` 与 `nebis trace <id|skill|session>`。

## Publishing to a hosted team brain (only when asked)

A team may keep its shared knowledge in a hosted service or shared directory instead of a read-only `TEAM_DIR`. `nebis remote publish` (top-level `nebis publish`) is the only route out, and it never runs during reflect or export:

1. only a proposal already in `merged/` can be published — the human gate has happened, and publishing does not re-decide it;
2. `nebis publish <id>` prints the plan (slug, body hash, policy, every refusal reason) and writes nothing; `--write` runs the configured remote provider (`NEBIS_REMOTE_PROVIDER` / `REMOTE_PROVIDER`, e.g. `@nebis/provider-gbrain` or `packages/cli/examples/remote-provider-dir.mjs`). There is no built-in provider: with none configured the command says so instead of falling back to a backend;
3. success is `verified`, which means the provider's `verify` read the page back with this proposal's id and body hash. A provider exit code is never enough: it can report `0` while the remote side failed.

`nebis publish all [--write]` applies the same decision to every merged proposal that is eligible and not published yet. It never overrides anything (no `--force` flag). For a single reviewed `user`-scope memory with no originating repository (such as cross-project tool guidance or non-git user assets), an explicit `nebis publish <id> --scope user --write --force` may override `personal-scope(...)` and publish it as `project: global` with the override recorded on the job; local-path leaks, private projects, `skills-not-enabled`, and other policy fences remain non-overridable even with `--force`.

The direction is one-way — team knowledge does not come back into the store. `nebis pull` only prints what the remote provider returns; it writes nothing.

Run publish only when the user asks you to publish, and never to "share" something you decided was useful. Skills are refused unless `PUBLISH_ALLOW_SKILLS=true`, and a withdrawn page needs manual removal when the provider has no delete path. 仅检查本机 provider 配置时用 `nebis provider doctor --no-probe`（已配置的 provider id 是 `custom`）。省略 `--no-probe` 会发起团队查询。`nebis publish retry` 可能重新发送内容，只有在用户授权的发布范围内才能执行。使用通用团队 Git 仓库时，可用 `nebis remote team policy-hash` 与 `nebis remote team validate` 在 CI 中离线校验策略与资产页（详见 `docs/team-git-repo.zh-CN.md`）。

## T3 回放核验（`nebis replay`：实测，不手填数字）

当配置 `SKILL_VERIFICATION: "replay"` 或技能改动未走默认 T2 `before-after` 核验时，技能提案仅接受内核生成的实测回放记录。任务卡位于 `replay/tasks/<id>.json`：

> **等级边界**：T3 是闸门/证据档位，通过（`improved`）的回放结果是 **L2 行为验证**（只覆盖指定任务卡与脚本），不是 L3 效果证明。`replay run`/`show`/`list --json` 输出 `verification` overlay（`level` 与 `evidence`：`runId`/`taskId`/`verdict`/`candidateHash`/`taskHash`）；仅 `improved` 为 `L2`，`tie`/`regressed` 为 `unverified`。该 overlay 只在输出时派生，不写入 run 文件。L3 需要独立的基线/对照评估（见 [Replay、验证等级与 Promotion 指南](../../../../../docs/guides/replay-and-promotion.zh-CN.md)）。

```json
{
  "id": "rt-maven",
  "target": "maven-jdk8",
  "runs": 3,
  "score": { "type": "number" },
  "baseline": { "cmd": "./measure.sh baseline" },
  "candidate": { "cmd": "./measure.sh candidate", "artifact": ".nebis/replay/candidates/maven-jdk8.md" }
}
```

- `nebis replay` 列出任务卡与运行记录；`nebis replay --examples` 打印 `number`、`exit` 与容器三种起步任务卡模板（不落盘）。
- **防挑数与防复制卡**：内核按卡 ID、候选正文与基线正文计数，引用非首次可用运行的提案会被升为高风险（`run-selected(k/n)`）；命令、评分方式与样本数完全一致的第二张卡会被判为 `card-copy`。仅在卡片或正文变更后重跑，或明确说明由人审 `--force` 接受的理由。
- **执行前安全审查**：运行前检查 `baseline.cmd`、`candidate.cmd`、调用脚本、工作目录、`env_allow`、`env` 与 `executor`（`REPLAY_EXECUTOR`、`REPLAY_IMAGE`、`REPLAY_REQUIRE_ISOLATION`、`REPLAY_REQUIRE_IMAGE_DIGEST`）。通过 `nebis replay run` 执行未隔离的 `local` 执行器时必须显式传入 `--allow-unsafe-local`；`REPLAY_REQUIRE_ISOLATION` 会在执行前拒绝解析为本地 shell 的任务（即使传入该参数），也会拒绝采用宿主测量结果、非 `none` 网络或 `mount: "rw"` 的 Docker 运行（默认改为 `"ro"`，需要写构建产物时显式声明 `"snapshot"`）；需要容器隔离时先确认 `"executor": { "type": "docker", "image": "..." }`。`REPLAY_REQUIRE_IMAGE_DIGEST` 仅在 `REPLAY_REQUIRE_ISOLATION: true` 时生效，单独开启会被忽略。`executor.args` 只接受资源/工具链白名单参数，挂载、特权、用户、网络、入口点、能力与设备参数会在运行前被拒绝；容器固定带 `--cap-drop ALL --security-opt no-new-privileges --pids-limit 256 --memory 1g`，`--cap-drop` 不能覆盖。`"snapshot"` 会为每个基线和候选样本重新复制一份干净快照：Git 仓库只复制已跟踪文件，可用 `executor.snapshot.exclude` 排除更多已跟踪文件；非 Git 目录必须用 `executor.snapshot.include` 指明要复制的文件。
- **运行与哈希绑定**：运行 `nebis replay run <task> --json`（每侧 3–10 次，默认 3），核对 `verdict`、`warnings` 与 `candidateHash`（必须等于 `sha256(patch.after)`）。修改任务卡会使旧运行变为 `replay-task-changed` 需重跑。在提案中只填 `"replay": { "runId": "r-..." }`，不要手填 `baseline`/`candidate`/`sigma`。
- **评分规则**：L2 需要 Evaluator Contract（`contract.assertions` + `nebis-evaluator-receipt/v1` 回执，绑定 evaluator/输入摘要）；`number`（默认）用 Welch t 检验并记录 median/MAD/离群点，确定性常量在显式 `min_effect` 下才可 improved（非零退出不计分，除非显式设 `score.allow_nonzero_exit: true`）；`exit`/binary semantic 用单侧 Fisher 精确检验（或预注册 `min_pass_delta`），`0/3→3/3` 默认通过、`1/3→3/3` 默认按 p=0.2 拒绝；`semantic` 对离线输出做确定性语义断言（`mode: "binary"` 默认或 `"ratio"`；支持 `must_match` / `must_not_match` 安全字面量或受限 `/regex/flags`、`json_fields` 点路径断言、`min_length` / `max_length` 等，重复模式与嵌套量词会被拒绝，详见 `references/risk-rules.md`）；需要区分真实零通过和基线文件缺失时使用 `input: "artifact-stdin"`（详见 `references/risk-rules.md`）。
