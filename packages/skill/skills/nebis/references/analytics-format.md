# The analytics collection format

`nebis analytics --json` is not only for humans looking at one machine. It is a
**report**: something collects it from several machines and answers questions no
single store can. This file is the contract for that collector.

- Machine-readable shape: `nebis analytics --schema` (the same file ships as
  `packages/cli/builtin/analytics.schema.json`).
- Format id: `nebis.analytics`, **version 1**.

## Why it is versioned, and what a version means

`format` and `formatVersion` are the first two keys. A collector that does not
recognise them must refuse the report rather than guess: a report it half
understands produces numbers that look like measurements.

The version is bumped **only for a breaking change** — a key removed, renamed, or
given a different meaning. Adding a key does not bump it, and every version of a
reader must ignore keys it does not know. The schema is strict on the writing
side (`additionalProperties: false`), so a field added to the report without a
schema change fails CI: the format cannot drift silently in either direction.

## The envelope

| Key | Meaning |
|---|---|
| `format` | always `nebis.analytics` |
| `formatVersion` | `1` |
| `generatedAt` | when the report was produced |
| `kernel` | `{ version }` — which kernel wrote it |
| `machine` | `{ platform, arch, node, label }` — `label` is `NEBIS_MACHINE_LABEL` if set, never a hostname |
| `project` | `{ id, label }` — `id` is a hash of the **store root**, `label` is the project directory name (`null` for a user-scope report) |
| `scope` | `project` or `user` |
| `days`, `since` | window length and start for records, skill usage, merge events and replay comparisons |

A collector's worked example, because this is the field most likely to be
misread:

```text
machine A: skills.names = [build, lint, test]        total 3  read 2
machine B: skills.names = [build, lint, release]     total 3  read 1

wrong:    total 6, read 3          (build and lint counted twice)
right:    names union = [build, lint, release, test] → total 4
          readNames union = [build, lint]            → read 2
```

`project.id` identifies a **store, not a repository**. Two clones of one
repository are two stores with two ids, and that is deliberate: their counters,
their queues and their merges are separate, and merging them would double-count.
If a team needs cross-machine project identity, the collector maps `project.id`
to its own repository id — the kernel cannot know which checkouts are the same
project.

`machine.label` is an operator's name for a machine so the collector's output is
readable. It is never a hostname: a hostname is an asset tag, not a measurement,
and it is the one field in this document that identifies a person.

## Windows, history and attribution

- `proposals.merged`, `rejected`, `rolled_back`, `pending` and `acceptRate` reflect
  retained state. `proposals.mergedInWindow` counts non-fixture applications by
  `appliedAt`, including later rollbacks. Monthly volume is this count × 30 / `days`.
  `trend` shows up to twelve weeks of events. Rollbacks use `rolledBackAt` (legacy
  `rollbackAt`). A missing decision timestamp contributes no dated event.
- `replay.runs`, `verdicts` and `executors` cover retained runs. `replay.window`
  groups runs by `finished`. Compare `improved / (improved + tie + regressed)`
  within that object only. `baselineUnscored` counts unscored baselines. `excluded`
  counts other runs with execution or parse errors or unknown verdicts. A replay
  result alone cannot prove adoption or business impact.
- Both window fields, `records.hostInjectedCorrections` and `proposals.fixtures` are optional for historical v1 inputs. If any source lacks a
  field, omit its aggregate and report `not-carried` for that measure. Zero
  comparable runs also means `not-carried`.
- `cohorts` group non-fixture skill applications by UTC month, including changes
  later rolled back. Each read belongs to at most one version from application
  until the next application or rollback, exclusive. `skills.effectiveness` shows
  reads for the newest dated version. Handwritten skills use all retained reads.
  These time intervals cannot prove which body a reader saw after a manual edit.
- For recent use, intersect distinct `decay.fresh` names with `skills.names` and
  divide by the number of current names. A missing denominator means `not-carried`.
  The collector uses the latest actual `lastRead` across machines.
- Keep one snapshot per store. The ledger skips identical reports and selects the
  latest dated snapshot per explicit `machine.label` and original `project.id`
  within one scope and window length. Use stable, unique labels. With multiple
  sources and missing labels, machine count is unknown. Different unlabelled
  snapshots remain separate. Object key order does not affect deduplication. Conflicting latest snapshots with the same label, store and timestamp are refused.

## Merge rules

Every node in the schema carries `x-nebis-aggregate`. It is not documentation —
it is the instruction a collector applies, and a field without one is a field
every collector would guess at, which is why CI requires them.

| Rule | Meaning |
|---|---|
| `identity` | reports must agree. If `format`, `formatVersion`, `scope`, `days`, `project.id` or the kernel's major behaviour differ, do not merge. |
| `merge-children` | the object has no meaning of its own; merge each child by its own rule |
| `sum` | add across reports |
| `sum-by-key` | group the array's items by the item's key field, then add the numeric fields |
| `union` | set union: two machines naming one skill is one skill |
| `max` | take the largest value (used where the value is a property of the kernel, not of the count) |
| `latest` | take the value from the report with the newest `generatedAt`, except `skills.effectiveness[].lastRead` which takes the latest event time |
| `ratio` | **recompute** from the summed parts. Never average a rate: the mean of two machines' accept rates is not the accept rate. |
| `derived` | recompute by the rule in the field's description; the per-machine value is a hint, not an input |
| `not-aggregated` | per-machine, or machine-local paths. Summing it is meaningless; a collector may display it per machine and nothing more |

### The four traps

1. **Rates.** `proposals.acceptRate`, `agents[].learnableRate`,
   `cohorts[].readRate` and `cohorts[].stuckRate` are `ratio`: sum the counts
   first, divide once. Averaging two machines' rates weights a machine with one
   merge the same as one with fifty.
2. **Counts that are not counts of work.** `skills.total` and `skills.read` are
   `not-aggregated`: the same skill on ten machines is one skill, and ten is not
   the answer. The set is `skills.names[]` (rule `union`): union it and take the
   length. `read` is the length of the union of
   `skills.readNames[]`. Recompute `neverRead` as `names − readNames` to keep
   the partition when a skill was read on only one machine.
3. **Clocks.** `decay` buckets (`≤30d`, `31–90d`, `>90d`) are relative to each
   machine's clock and its last run. Recompute them from the merged
   `skills.effectiveness[].lastRead`; merging the lists mixes machines that ran
   at different times.
4. **Ranges vs counts.** `records.total`, `days` and `since` describe a window.
   Reports with different `days` are not comparable — a collector that sums a
   30-day report and a 180-day report reports a bigger number and a lie. Normalise
   to one `days` at collection time.

## Lower bounds, and saying so

`warnings` lists files the kernel could not read. Their rows are missing from
**every** count in that report, so a report with warnings is a lower bound. A
collector should surface it: a drop that is really a permission error is the worst
kind of quiet failure.

The same applies to time: the files behind the counts are pruned by
`QUEUE_RETENTION_DAYS`, `USAGE_RETENTION_DAYS` and `BATCH_RETENTION_DAYS`. A gap
in a long window means "not retained", never "nothing happened".

## What it does not carry

`today`、`knowledge`、`sync`、`feedback`、`experiment` 及 `tasks`、`cost`、`roi`、`daily`、`weekly`、`insights` 的本地数据、价目表和配对附件都不属于 `nebis.analytics` v1，不能交给 ledger 当作该格式合并。`insights --projects` 选择离线看板的明细和分项目汇总来源，不改变 `analytics --projects` 的跨项目统计。以下隐私约束只适用于分析格式。原始队列和使用日志可能包含会话 ID，宿主配置备份可能包含敏感设置，诊断输出可能包含路径。摘要标识仍可跨记录关联。

- No claims, no skill bodies, no transcripts. Those live in the store and in the
  team directory; this document is about behaviour, not knowledge.
- No file paths except `promotion.roots[]`, which is marked `not-aggregated`
  because a path is machine-local.
- No credentials, no session ids, no user names. Nothing here identifies a person.

## 本地报告的解读

- DSH 的 `reflection-usage` 回执属于当前库的维护开销。`cost.usage.reflection` 中 `attempts` 为调用次数，`knownTokens` 为已知 Token 小计，`unknownTokens` 为缺失总量的调用次数，`tokens` 仅在完整时有值。`costs` 按币种列出已计价小计。调用不增加任务数或验收分母。复盘费用已经包含在 `accounting` 和两期单位成本中，不得再扣一次。配对附件仍以自身的 `overhead` 为准。该数据不进入 `nebis.analytics` v1 或团队 ledger。

- `pilot` 独立核对单用户、单周、同宿主项目与验收口径。先报覆盖、两组缺失与独立任务数。人工时间、实际费用和 Token 各自去除最佳任务后仍保留整批额外开销，未知不补零。它与日常实验、历史配对和 `nebis.analytics` v1 分开报告。
- `effects.items[].taskEvidence` 与会话统计分开，无法归属的曝光单列，未确认读取保留未知。`knowledge` 按版本关联问题、采用凭证和复发。任务验收通过不能证明采用了知识。只有 `--knowledge` 匹配该任务的 `knowledgeIds` 或 `readIds`，同时指定 `--evidence test|ci|commit` 中的一种并通过 `--proof` 清单核验，才有采用凭证。`workflows` 只给下一步复查动作，不执行任务卡。
- `today` 汇总近 24 小时和跨日待办。0.6.0 的 `today` 和 `feedback --pending` 用固定任务 ID、`reviewToken` 和可复制的预览命令指向待核对快照。预览及后台读取不计展示。缺少 ZCode 用量时由用户选择是否用 `sync` 导入，不自动读取个人数据库。
- `periodFeedback` 按反馈时间列出补录，避免重复计算旧任务费用。`sessionUsage` 保留无法拆分的 Claude Code 和 Codex 会话数据，结合 `attribution` 识别未知值。`cost.unpriced.incompleteSync` 提示 ZCode 需重新同步报告窗口。
- `recall.reasons` 按提示计数。实验组中 `exposed`、`used` 的 `recordedCoverage` 是已记录正例占全部分组任务的比例，`observationCoverage` 是已知比例，`rate` 仅以已知任务为分母。无读记录仍为未知。`recallReasons` 区分基线跳过、未命中和按策略过滤。
- `dashboard.summaries[].monthly` 按 UTC 月列出任务类型和信号复发。异常行与知识使用摘要编号。`breakdown.transfer.projects` 按本批匿名目标列出本地和跨项目配对。分组不分摊共同维护费用。

以下 `daily`、`weekly` 和 `roi` 扩展适用于 0.3.1 及对应源码。用 `nebis roi --days 14 --prices prices.json --json` 比较两个相邻等长窗口。定价覆盖观测用量及另附的整批配对。`estimate` 按实测用量估算，`scenario` 只表示情景金额，实际收费以账单为准。

| `efficiency.metrics` | 权重 | 分子 / 分母 |
| --- | ---: | --- |
| `firstPass` | 30% | 首次通过数 / 有首次判定的任务数 |
| `correction` | 20% | 明确纠正数（按任务） / 纠正状态已知的任务数 |
| `recurrence` | 20% | 复发会话数 / 可比新会话数。同一提案扣除上期累计数，取最高单项复发率，同率取较小分母。 |
| `costPerSuccess` | 15% | 全部尝试的估算金额 / 明确验收成功任务数，人工分钟用同一分母另列 |
| `turns` | 10% | 交互总轮次 / 有正数轮次记录的任务数 |
| `maintenance` | 5% | 维护总分钟 / 有维护记录的任务数 |

每期每项分母至少为 3，每个可比提案也要满足。两期合计至少覆盖 14 个 UTC 日期，首尾跨度至多 30 天。日报仅两天，无法出总分。查 `coverage.pending`、观测告警、跨期任务重复与冲突、时间、模型、失败、验收、人工分钟和同币种完整估价。缺失或情景价使总分为空，状态为 `insufficient-data`，不补零、不重分权重。首次通过率越高越好，其他项越低越好。单项为 50 加 50 乘有利方向差值除以两期较大值，双零持平。任一项退化、失败率上升、验收率下降或每成功任务人工分钟增加时总分封顶 49。结果不能证明因果。

`accounting.purposes` 分列交付、维护、实验用量与金额。`perAcceptedDelivery` 用含维护、实验、失败在内的全部尝试总金额除以明确验收通过的交付任务数。非交付任务不计入此分母。缺交付判定、分母为零、混币、计价不全或总额无法核对时保留未知，时间单列。

`adoption` 按知识版本分别统计曝光、读取、有匹配文件凭证的采纳、采纳任务中验收通过的数量。只有同项目、宿主、来源、版本的后续独立会话有可比观测时才能报告复发率。这里的分组与按提案计算的效率复发项不同。每日 `priority` 以动作和对象去重，最多三条，逐项核查证据后再决定是否处理。

### 日常实验的验收覆盖

在 `nebis experiment report --json` 中分组读取 `reviewSampling`。任务分配时按组以 20% 概率预抽样，仅向已入样任务主动提示。保留原分组，历史数据不补抽，`feedback --pending --sample` 不影响入样。

| 观察项 | 计算与缺失处理 |
| --- | --- |
| 抽样覆盖 | `sampled / eligible`。未观测到抽样决定的任务单列为 `unobserved`。 |
| 展示率下界 | `displayed / sampled`。仅计宿主确认用户实际看到的卡片。`displayUnknown` 包含没有展示回执的旧数据，不能判定为未展示。 |
| 明确应答率 | `responded / sampled`。通过、未通过、需纠正都算明确应答。展示与应答独立统计，彼此不能推断。 |
| 应答缺失 | `missing = sampled - responded`，其中 `skipped` 是主动跳过，`unknown` 是其余未获应答的任务。后续复验不能覆盖首次跳过。 |

展示未知、跳过或未应答的任务均保留在原入样分母。未带 `--review-token` 的手工反馈、未入样反馈和诊断反馈与抽样应答分开报告。任一组 `responded` 为零时停止效果判定，先检查卡片是否可见，再检查应答负担。两组都有应答时仍要核对缺失、污染和独立会话数。比较已知结果时按独立会话等权，不将同一会话内的多个任务当成独立样本。

## A collector, in outline

`analytics --days` 只接受 1 到 3650 的十进制整数，非法值以退出码 2 拒绝。

```text
for each machine:            nebis analytics --json --days 30  >  $machine.report.json
merge:
  refuse reports whose format/formatVersion/scope/days disagree
  group by (kernel.version, project.id)
  sum the `sum` fields, merge the `sum-by-key` arrays, union the `union` ones
  recompute the `ratio` and `derived` ones from the merged parts
  keep `not-aggregated` ones per machine
report:
  per project: is it getting better (trend), did the adopted rules settle (cohorts)
  per machine: how much is cold (decay), which adapter is losing turns (agents)
```

That is the whole interface. It is deliberately a file to pass around, not an RPC:
a script can produce it, a CI job can archive it, and nothing in this exchange
requires the kernel to open a socket.
