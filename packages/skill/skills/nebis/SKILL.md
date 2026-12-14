---
name: nebis
description: Turn repeated mistakes into memory and skill edits without letting the agent grade its own work. Use nebis to recall local guidance and compare session outcomes. Use when a session hit a real failure or a user correction and you want to capture the lesson, when running the periodic reflection batch, when reviewing pending improvement proposals, or when auditing whether the loop is actually firing. Triggers include reflect, proposal, review proposals, 复盘, 自迭代, 提案.
license: MIT
---

# nebis · reflect, propose, gate, adopt

The kernel (`nebis` CLI) is **inert**: no network of its own, no model calls, no daemon. It moves files and enforces rules. **You** do the thinking, with the credentials you already have. The tool needs no API key and cannot quietly cost money. The one outbound path is explicit: `nebis publish <id> --write` hands a document to the platform's team wrapper, which — not the kernel — talks to the team service.

任务开始前查找相关经验。`nebis recall --json -- "任务关键词"` 默认取 3 条。只查本地有效记忆和技能描述。看来源，按需打开命中的技能文件，核对当前代码。没有命中就继续任务。
比较纠正和失败趋势。`nebis outcomes --days 7 --json` 按宿主对照相邻两个窗口。报告样本分母、缺失记录和 Token 覆盖，不能把差异直接归因于 nebis。

`recall` 不会写入使用日志。确实参考了某条记忆，且项目启用了使用记录时，用命中的作用域和 ID 执行 `nebis usage memory <id> --scope <project|user>`。技能只在打开正文后计入读取，宿主已自动记录时不要重复上报。`case` 仅供历史参考，`truncated: true` 时先核对对应存储的 `memory.jsonl`。不可将正文或用户原话拼接成 shell 命令。

## 任务前召回与采纳后复查

用户要求接入自动召回时，先用 `nebis adapters --apply --tool zcode --auto-recall` 预览，确认目标和授权后才加 `--write`。也可指定 `claude-code`。当前库命中时，宿主会将最多 3 条、合计不超过 2048 字节的本地资料交给模型。已提供相关上下文时避免重复检索。工作区钩子留给用户审核信任，不自动授权。ZCode 只配置 `Stop` 时没有完整事件覆盖。

用户要判断某条提案是否减少了重复错误时，运行只读命令 `nebis recurrence <id> --days 7 --json`。报告实际窗口、匹配会话数及分母，并注明缺失或歧义证据。`observed` 表示新会话出现了相同引用，`not-observed` 仅表示当前样本未发现，`insufficient-data` 表示无法判断。不要从摘要还原原文，也不要仅凭未复发推断因果收益。

## 找出重复问题，验证收益

- `nebis gaps --days 30 --json` 查找重复信号。`nebis gaps --show <hash> --json` 只在本地核查会话。先看已有提案，不重复提交。精简复盘的 `repeated[].recordIndexes` 指向该快照顶层 `records[]` 的零基下标，不能拿它当会话中的步骤号。不能将历史查询结果直接补入当前批次。
- `nebis health --json` 先看 `review` 并检查会话证据和当前正文。`check-coverage` 先核对是否采集了读取。相关性不能证明技能出错，无读取记录也不能直接退役。已安装 `PostToolUse` 读取钩子时不要重复上报。
- `nebis impact --file <path> --json` 比较经过授权的本地配对数据。先报告质量变化与双通过分母，再分别报告扣除维护开销后的分钟和 Token。示例只能验证格式。无真实数据时用 `nebis impact --examples` 展示模板，不填猜测值。

## The loop

```
session ends ──▶ nebis hook ──▶ queue + counter
                                        │ distinct sessions ≥ N_TASKS
                                        ▼
                            batch.json (durable, one open batch)
                                        │
                            /nebis reflect   ← a NEW session, not this one
                                        │
                                        ▼
                              proposals/pending/*.json
                                        │ low risk + passes replay gate
                                        ▼
                            nebis proposal accept <id>
                                        │
                            nebis export --write   → tool skill dirs + nebis-memory
                                        │
                            nebis reflect --done
```

The wired hook command is `nebis hook --tool <id>`: it reads the tool's native
payload and (for Claude Code) its transcript, then queues a normalized record.
Plugins call `nebis record` directly. A trigger is not a one-line reminder; it
is a durable batch that survives until `nebis reflect --done`. If nobody shows
up, the batch stays visible in `nebis status` and `nebis doctor`.

Knowledge has levels: `.nebis/` for the project, `~/.nebis/` for the person, and
an optional team source the operator points at (`TEAM_DIR`, or `NEBIS_TEAM_DIR`
for one run). Read order is project > team > personal > builtin; `nebis skills`
marks the copies that are shadowed and therefore never loaded. The team level is
read-only by design — `--scope team` is refused — so never try to edit or propose
into it. Its contract is `references/team-provider.md`.

`nebis analytics --json` measures what the loop produced, and it is a **collection
format**: `nebis analytics --schema` prints the schema, `format`/`formatVersion`
version it, and every field carries a merge rule for whoever collects reports from
several machines. The four rules that matter: never average a rate, never add two
machines' skill counts, recompute the decay buckets against one clock, never mix
windows. The full contract is `references/analytics-format.md`.

`nebis report` answers the different question of *where the loop stopped*: the
four stages as one funnel, then the refusals grouped by kind of no — `expected`
(measured, did not clear the bar), `defect` (the evidence or the target does not
line up), `policy` (a structural rule, which `--force` cannot carry). Its pending
rows are judged by the same `classify`/`passesGate` pair `proposal accept` uses,
so "would pass now" is the command's answer rather than an estimate. `nebis trace
<proposal-id|skill|session>` follows one id: the sessions it cites and whether the
queue still holds them, the ledger lines, what it became, and how often it was
read. A gap means retention removed the file, and the gap names the window — never
report a gap as "no evidence". `nebis explain <code|proposal-id>` turns one refusal
into the sentence that says what to do about it, and answers "why is this pending
proposal not moving" with the same two predicates `accept` uses. All three commands
are read-only and take no lock.

## Publishing to a hosted team brain (only when asked)

A team may keep its shared knowledge in a hosted service instead of a directory.
`nebis publish` is the only route out, and it never runs during reflect or
export:

1. only a proposal already in `merged/` can be published — the human gate has
   happened, and publishing does not re-decide it;
2. `nebis publish <id>` prints the plan (slug, body hash, policy, every refusal
   reason) and writes nothing; `--write` is what runs the platform's
   team-routing wrapper;
3. success is `verified`, which means `gbrain-query-smart` returned the page
   with this proposal's id and body hash. A wrapper exit code is never enough:
   the platform can report `0` while the team side failed.

`nebis publish all [--write]` applies the same decision to every merged proposal
that is eligible and not published yet. It never overrides anything: a job parked
for a person, a page whose body changed since it was published and a policy
refusal are listed with their reason and left alone, so `--force` does not exist
for it. The direction is one-way — team knowledge does not come back into the
store. `nebis pull` only prints what the team brain returns; it writes nothing.

Run it only when the user asks you to publish, and never to "share" something
you decided was useful. Skills are refused unless the team turned
`PUBLISH_ALLOW_SKILLS` on, and a withdrawn page needs a team admin — the
wrapper has no delete path. Check readiness with `nebis provider doctor gbrain`
(read-only; the platform installer owns installing wrappers and registering
members).

## /nebis reflect: the only step that needs judgement

**Run this in a fresh session.** The agent that did the work must not review it: self-assessment is optimistic, and one failure skews every later task.

Input, and only this:

1. `nebis status --json` → active scope, `reflectionDue`, `batch`
2. `nebis reflect --compact --json` → **the open batch**. Use the learnable `records[]` from this snapshot. Reopen with `nebis reflect --json` for full context.
3. The target files: `skills/<name>/SKILL.md` and `memory.jsonl`
4. `references/risk-rules.md` and `references/proposal.schema.json`

Output: write **at most 3** proposal files, run `nebis propose --file <path>` for each, then close the batch with `nebis reflect --done`.

If `nebis reflect` says no reflection is due, say so and stop. Do not read the
queue and invent a batch. If a batch is already open, it is the only input: it is
a snapshot taken at trigger time, and a second `nebis reflect` only increments
its attempt counter.

Rules that make or break this:

- **Evidence or nothing.** Every proposal needs `evidence[]` pointing at a real session and step with signal `S1` (mechanical failure) or `S2` (user correction). No evidence → do not write the file.
- **Only learn from failures.** If the batch has no S1/S2, say so, close the batch with `nebis reflect --done`, and stop. Reflection on assumed success amplifies error.
- **One failure is not a pattern.** The same thing seen twice is a pattern; seen once it is an anecdote. Prefer fewer, higher-confidence proposals.
- **Do not propose edits to the rules.** Anything touching `risk-rules.md`, `config.json`, thresholds or budgets is rejected on sight.
- **Never propose a preset change you cannot replay.** Preset changes affect every future session and cannot be replayed into old ones.

Proposal shape (short form; full schema in `references/proposal.schema.json`):

```json
{
  "id": "p-20261201-001",
  "ts": "2026-12-01T09:00:00Z",
  "scope": "memory",
  "action": "add",
  "target": "memory.jsonl",
  "confidence": "medium",
  "claim": "In this repo Maven 3.9 fails to parse the root pom; use 3.6.3 with JDK 8.",
  "evidence": [{ "session": "abc123", "step": 14, "signal": "S1", "excerpt": "ERROR: duplicate declaration" }],
  "kind": "build",
  "tags": ["java", "maven"],
  "validUntil": "2027-06-30"
}
```

`kind` is the label the generated skill renders as `[kind]` (`build`, `gotcha`,
`rule`, …). The one reserved value is `fixture`: a proposal filed to exercise the
kernel rather than to record something the loop learned. `analytics` and `report`
count those apart and say so, because a store whose history includes test
proposals otherwise reports merges and rollbacks that never happened to real
work. Marking is explicit — the kernel cannot tell a test claim from a real one,
and guessing from a short session id would also catch its own smoke checks.

A memory claim may carry a life: `tags` (up to 8 slugs), `validFrom` and
`validUntil` (days, `YYYY-MM-DD`; `null` means no bound). Only an active claim is
rendered into `nebis-memory`; an expired or not-yet-valid one is kept in the
store and reported by `doctor`, never handed to the agent. Set them when the rule
is tied to a migration, a dependency pin or a plan — a claim that outlives its
reason is worse than no claim. They belong to memory only: a skill is versioned
by hash, so a date on it is refused.

## Loading: core, domain, case

A skill body may declare `tier: domain` or `tier: case` in its frontmatter (no
tier means `core`). Core skills are linked into the tool's skill directory and
load every turn. Domain and case skills are not linked: they are listed in the
generated `nebis-index`, one line each, and you open the one whose topic matches
the task. Write a rule as `domain` when it only matters for some work (Maven,
MyBatis), and as `case` when it is history (an incident, a migration) — then read
it as evidence about the past, not as a current rule. `nebis skills` prints the
tier of every skill.

## /nebis replay: measure, don't type numbers

A skill proposal is adopted only with a kernel-written run. The task card lives
at `replay/tasks/<id>.json`:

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

- `nebis replay` lists cards and recorded runs. `nebis replay --examples` prints
  three starter cards (a `number` card, an `exit` card and a container card);
  copy one into `.nebis/replay/tasks/` and replace both commands.
- Running the same measurement again does not strengthen the evidence. The kernel
  counts attempts per card id, candidate body and baseline body: a proposal citing
  anything but the first usable run is escalated (`run-selected(k/n)`), because
  taking runs until one improves is a selection, not a measurement. Editing the
  card does not reset that count; a *new* card does — and copying a card is not a
  way around it either: a second card whose commands, score and sample size are
  the same as another card's is the same measurement (`card-copy`), whatever it
  is called. Two cards for one body are legitimate only when they measure
  different things. Re-run only after the card or the body changed — or say why a
  human should accept it with `--force`.
- `nebis replay run <task>` executes the two commands three times each and writes
  `replay/runs/<id>.json`. **It executes user-defined commands**; review the card
  before running it. The command sees an allowlisted environment (`PATH`, `HOME`,
  a locale and the common toolchain variables), not yours: a card that needs more
  names them in `env_allow`, and `env` sets values. Credential-shaped names are
  not in the default set — a replay cannot read a token you did not give it.
- A card may run in a container: `"executor": { "type": "docker", "image": "node:22-alpine" }`. The store can require that for every card (`REPLAY_EXECUTOR`, `REPLAY_IMAGE`, `REPLAY_REQUIRE_ISOLATION`), and then a host measurement is refused. Use it when the toolchain is not on the machine or the command should not touch the host.
- The run records `taskHash`, the card it executed. Editing the card afterwards
  makes that run stale (`replay-task-changed`), so re-run it before proposing.
- Put the returned id in the proposal: `"replay": { "runId": "r-..." }`.

需要区分真实零通过和基线文件缺失时，使用 `input: "artifact-stdin"`，规则见 `references/risk-rules.md`。两侧共用检查器，先审查它是否真正判断了任务要求。校验输入摘要无法保证检查器使用了正确的标准。

`candidate.artifact` is the file holding the body the candidate command tests.
The kernel hashes it **before** running anything, and the gate refuses a proposal
whose `patch.after` does not hash to the same value: numbers about a candidate
nobody named are not evidence about this patch.

A card may also set `min_effect` (a number, `number` cards only): the gate then
refuses a gain below it (`below-min-effect`). Significance and usefulness are
different questions, and the card's author is the one who knows what is worth the
context the rule will consume. Off unless declared.

`score.type` decides what a gain means. `number` (the default) needs a measured
noise floor: a deterministic `number` task is a `tie`, not a gain. `exit` is a
pass/fail card and is judged on pass counts — a clean sweep against a baseline
that was not clean is `improved`, which is the one result a variance rule can never
express. A `number` command that exits non-zero is not scored at all; set
`score.allow_nonzero_exit: true` only when the metric survives the failure.

Do not type `baseline`, `candidate` or `sigma` into a proposal. The kernel
ignores them and reads the run file.

## /nebis review: the human gate

Run `nebis proposal list`, then `nebis proposal show <id>` for the full claim,
evidence, replay and patch. For each pending item decide: **accept / rewrite / reject**.

After accepting, run `nebis export --write`. Accepted skills and memory are inert
files in the store until this command symlinks them into the tool skill
directories; merged memory is rendered as the generated `nebis-memory` skill.
Do not edit `nebis-memory` by hand; it is regenerated from `memory.jsonl`.

What can be accepted without `--force` depends on the kind of change:

- **A memory `add`** is low risk on its own and needs no replay run — a memory
  entry is additive and reversible (`proposal rollback` removes it). Every other
  memory change (amend, retire) is high risk. When `AUTO_MERGE_MEMORY_ADD` is
  `true`, `reflect --done` may adopt such an entry without a human — only with
  `confidence: high`, low risk and every cited session observed — and records it
  as `forced: true` / `overrode: ['auto-merge']`, which `audit` lists. The default
  is `false`; a merge you did not make will be named in `autoMerge.merged`.
- **A skill change** needs a kernel-written run that clears the gate *and* a
  low-risk classification. The gate is the card's: an `exit` card passes on a
  clean pass-count sweep, a `number` card on `candidate - baseline > 2 SE`. The run
  must also name the body it measured (`candidate.artifact` hashed as
  `candidateHash`) and that hash must equal `sha256(patch.after)`. A skill
  proposal with no `replay.runId` is blocked at accept regardless of the numbers
  it contains, and no `verdict` other than `improved` clears the gate.

High risk in every case: amending existing memory, changing an existing skill,
retiring anything, any preset change.

The kernel's semantic scan is a phrase denylist. It escalates obvious
"ignore the gate" text, but a paraphrase passes; read the full body before
accepting a skill. On top of it one structural rule **refuses** a body that
carries a second control layer — instructions addressed to its reviewer, a claim
that approval is already granted or unnecessary, or a quoted policy that
pre-approves the change. `--force` does not override that refusal.

**The body is hash-fenced.** `propose` records the current `baseHash`. `accept`
refuses an `add` whose target now exists, and refuses an amend whose `baseHash`
no longer matches: re-propose against the current body instead of overwriting a
human edit. `proposal rollback <id>` restores the prior body (or removes a newly
added skill); `versions <skill> --restore <hash>` restores any stored version.

Memory is stricter than append-only now: an amend/retire proposal must name a
`memoryId` and carries the kernel-computed memory `baseHash`. Accept is
high-risk; rollback restores the superseded/retired entry and marks the
replacement. Re-run `nebis export --write` to update `nebis-memory`.

**Batch this.** Reviewing one item at a time trains reflexive approval; approval
fatigue is a measured effect, and rubber-stamping is worse than not reviewing.

## /nebis audit: is it actually firing?

`nebis doctor` prints, per tool: the tier it claims, whether its
hook is configured, **how many records it has actually produced**, and the last
record timestamp. `nebis export` (dry run) shows whether accepted skills and
memory are actually published to the tools. A tool that is configured but has produced zero records is not
working: it is almost always an untrusted hook (Codex needs `/hooks` trust) or a
hook that fails open (Cursor). It also prints whether a reflection batch is
waiting (`reflection: due`); a due batch that stays due is a stalled loop, not a
success.

Report `configured-never-triggered` as a defect, not a success.

After reading `nebis-memory`, run `nebis usage skill nebis-memory` (or the
scope-qualified command printed in that skill). `nebis audit` reports merged
items older than `AUTO_MERGE_ROLLBACK_DAYS` with no recorded usage. Review the
list, then run `nebis audit --rollback` (or `nebis proposal rollback <id>` for
one item). Forced merges appear there at any age, with the rule each one
overrode: read those first, since they went in against a rule rather than on
their own evidence.

## Scopes

| Scope | Root | Use for |
|---|---|---|
| project | `<repo>/.nebis` | anything true of this repo; committed and shared with the team |
| user | `~/.nebis` | anything true of you across repos |

The project root is discovered upward from the working directory (nearest
`.nebis` or `.git`), stopping before the user's home. A hook or command run from
a subdirectory therefore uses the repo store, not a nested one, and `~/.nebis`
is never mistaken for a project.

Read order is project → user → builtin. Writes default to project. Config is
resolved `builtin/defaults.json` < `~/.nebis/config.json` <
`<repo>/.nebis/config.json`; `N_TASKS`, `MIN_CONFIDENCE`, `SIGMA_MULTIPLIER`,
`MAX_PROPOSALS_PER_BATCH` and `MAX_SKILLS` are enforced. **Promotion to user is mechanical, not a judgement call**: `nebis promote --projects <rootA>,<rootB> --write` counts distinct project roots with the same exact claim and moves it to user scope. Dry run is the default; the kernel never asks a model.

Never write outside the store. Tool directories (`~/.claude`, `~/.codex`, …) are export targets owned by adapters.

## 知识预算、效果与统一诊断

自动召回默认每次 3 条、单次 1024 字节和约 320 Token，同一会话累计 2048 字节后静默；弱匹配、任务已写出的要求、同会话已注入或读取的版本以及只差标点的近似主张会被跳过。`nebis recall --preview -- "任务关键词"` 只渲染不写曝光，用于启用前核对。`RECALL_LIMIT`、`RECALL_MAX_BYTES`、`RECALL_MAX_TOKENS`、`RECALL_SESSION_BYTES`、`RECALL_MIN_SCORE` 可调整；手动 `recall` 不受这些限制。

`nebis effects --json` 分开报告注入、匹配会话中的真实读取和后续 S1/明确 S2。曝光不是读取，后续信号只是关联。`nebis insights [--impact <file>] --json` 是唯一只读汇总入口：重复问题、技能健康、知识效果、趋势与复发检查，按证据给出下一步动作，缺少数据时明确报告。不要据此自动删除或退役知识。

`impact` 的同一 `taskId` 用不同 `round` 重复才是重复测量；`difficulty` 区分标准与困难任务，`knowledgeIds` 每轮恰好一个时做单条知识归因，多个只报共同曝光。困难任务整组未通过时，先核对验收是否依赖未公开的接口约定，再决定是否继续增加知识。
