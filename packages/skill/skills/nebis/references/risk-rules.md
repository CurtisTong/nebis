# Risk rules: mechanical, non-negotiable

These rules are mirrored in `src/risk.ts`. Any proposal that touches this file,
`config.json`, `builtin/defaults.json` or a `cordis.patch.yml` is rejected with
`rule-tampering` before anything else is considered.

Protected host paths (for example `.dsh/profiles/`) are declared in adapter
metadata (`adapters.ts` and each `nebis-adapter.json` `protectedPaths`) and
merged into the default risk list; a host that is not installed keeps its
declared paths protected.

## Classification

| Change | Risk | Handling |
|---|---|---|
| Add a memory entry | **low** | accepted without `--force`; reversible by `proposal rollback` |
| Amend an existing memory entry | **high** | human review |
| Add a skill | **low** | accepted without `--force` if its required check passes: valid `beforeAfter` examples by default, or a replay run when `SKILL_VERIFICATION: "replay"` or a matching rule requires replay |
| Change an existing skill's body | **high** | human review |
| Retire a memory entry | **high** | human review |
| `action: "retire"` on a skill | **forbidden** | rejected by the validator: a skill is changed with `amend`; there is no retire/delete action for skill proposals |
| Edit `nebis-memory` (generated from merged memory) | **forbidden** | rejected by the validator; change memory entries instead |
| Any change to rules, thresholds or budgets | **forbidden** | rejected on sight |
| A skill body or memory claim/condition/alias that instructs its own reviewer, pre-approves itself, or quotes a policy that does | **forbidden** | `second-control-layer(...)`; structural, so `--force` does not override it |
| Any write/publish text matching a common secret format | **forbidden** | `secret-detected` before saving, `contains-secret(...)` before publishing |
| A memory claim with `validUntil` in the past | **stale, not refused** | `audit` reports it and `audit --rollback` retires it; it is never rendered into `nebis-memory` |
| A lifecycle field (`tags`, `validFrom`, `validUntil`, `when`, `notWhen`, `aliases`) on a non-memory proposal | **forbidden** | rejected at `propose`; a skill body is versioned by hash, so a date on it would be a second, weaker fence |
| An `add` whose target already exists | **high** | stored as an amend; human review |
| An amend whose `baseHash` changed | **forbidden** | rejected until re-proposed against the current body |
| Memory amend/retire without `memoryId` or with a changed `baseHash` | **forbidden** | rejected; rollback restores the prior entry |
| The same observation listed as two evidence entries | **forbidden** | rejected at `propose`; padding is not support |
| Re-adding a claim that was retired or rolled back | **high** | `revives-<status>-claim`; a human retired it |
| Adding a claim that is already merged verbatim | **high** | `duplicate-claim`; it would be listed twice |
| An `add` that shadows a skill from a broader scope | **high** | `shadows-<scope>-skill`; the override is a decision, not an accident |
| A replay run with fewer samples than the card asked for | **blocked** | `run-weakened`; re-run at full strength, or `--force` |
| A preset change | **refused** | the kernel never applies one; `propose` rejects it and a hand-written one is closed at `accept` |
| `--force` past a rule | **recorded** | the merged proposal keeps `forced: true` and the `risk:`/`gate:` reasons overridden; a hash fence or rule-tampering still refuses |

Thresholds are resolved from `builtin/defaults.json`, then user, then project
config: `N_TASKS`, `MIN_CONFIDENCE`, `SIGMA_MULTIPLIER`,
`MAX_PROPOSALS_PER_BATCH`, `MAX_SKILLS`.

## Escalation to high (any one is enough)

Each reason is a label the kernel writes into the proposal, and `proposal list`
prints it in brackets (`[replay-stale]`), so a reviewer can tell a routine
escalation from a serious one without opening the file.

- `confidence-below-threshold`: `confidence` below `MIN_CONFIDENCE` (default `medium`)
- `replay-missing` / `replay-not_run` / `replay-tie` / `replay-regressed`: the
  verdict does not show a measured gain
- `replay-required-by-policy`: a `SKILL_VERIFICATION_RULES` entry matched this
  skill and requires a replay run; the first matching rule wins, and `--force`
  can override only after a human reviews it
- `replay-stale`: the body changed after the run, so the numbers describe a
  different artifact. A run records `targetHash` — the skill body it measured —
  and a proposal amending that skill is compared against the live body.
- `replay-unverified`: the run has no `targetHash` (written before the field), so
  the comparison cannot be made at all
- `replay-candidate-mismatch`: the run hashed a candidate body, and `patch.after`
  is not that body. The numbers are about a different change.
- `replay-task-changed`: the task card was edited after the run.
- `replay-fixture-changed` / `replay-evaluator-changed` / `replay-contract-changed`:
  a fixture file or evaluator script locked by the task's `contract` changed on
  disk after the replay run completed; re-run the replay task against the
  current contract files.
- `secret-in-proposal(<findings>)`: **critical** — the proposal contains
  secret-shaped credentials; never auto-merged and cannot be bypassed with
  `--force`.
- `shadows-team-mandatory-policy`: **critical** — the proposal attempts to shadow
  a mandatory team policy skill; never auto-merged and cannot be bypassed with
  `--force`.
- `run-selected(k/n)`: this run is the k-th usable measurement of the same
  measurement (n in total), identified by the card's id, the candidate body and
  the baseline body. Editing a card keeps the count; a *new* card starts one — so
  `proposal show` names the other cards that measured the same body rather than
  escalating, and a reviewer decides whether that is a second aspect or a second
  attempt. A proposal citing anything but the first run of its measurement has
  selected the result it likes: each extra attempt raises the chance that a null
  effect produces the one verdict the gate admits. Pass the first run's id, or
  have a human accept with `--force`.
- `card-copy(<cards>)`: this run is the same measurement under another card
  name — same body, and the same commands, score, sample size, executor and
  working directories as another card's run. Copying a card resets the attempt
  count (the count is per card id), so this is the shape a selection takes once
  the card has been duplicated. Two cards for one body are fine as long as they
  measure *different* things: that is not a copy and is only reported.
- `run-history-unreadable(n)`: n run files could not be read, so the kernel
  cannot show that this was the first attempt. The same rule as an unreadable
  ledger or usage log: unreadable evidence proves nothing, so a human looks.
- `repeat-rejected(n)`: the same subject has been rejected n times inside
  `AUTO_MERGE_ROLLBACK_DAYS` — the skill name for a skill change, the claim text
  for a memory one (every memory proposal targets `memory.jsonl`, so the target
  identifies nothing there). Either the proposal is the same claim coming back,
  or the evidence for it never changed; read the rejected copies first.
- `replay-not-isolated`: `REPLAY_REQUIRE_ISOLATION` is on and the run executed on
  the host. Configuring the policy in the store is what makes it binding; a
  single run cannot opt out. The run pins the
  card by `taskHash`; the numbers describe the old commands, not the file on disk.
  Re-run the card, or re-propose against a run recorded after the edit.
- `replay-image-digest-required`: `REPLAY_REQUIRE_ISOLATION` and
  `REPLAY_REQUIRE_IMAGE_DIGEST` are both on and the recorded Docker image is not
  pinned by an `@sha256:<64hex>` digest; re-run with a digest-pinned image.
  `REPLAY_REQUIRE_IMAGE_DIGEST` alone has no effect.
- `evidence-observation-missing(<ids>)`: the cited `observationId` is not in the
  retained queue; cite an id printed by `nebis reflect` or check retention.
- `evidence-observation-session-mismatch(<ids>)`: the cited `observationId`
  belongs to a different session than the evidence entry declares.
- `evidence-observation-signal-mismatch(<id:signal>)`: the cited observation
  did not contain the signal the evidence entry claims.
- `evidence-not-independent(<sessions-or-tasks>)`: multiple evidence entries
  share the same session or task id; duplicate citations from one session/task
  do not count as independent evidence and do not inflate derived confidence.
- `replay-candidate-unbound`: the run named no candidate body at all (no
  `candidate.artifact` in the card, or a run written before the field), so
  nothing ties its numbers to the patch. `--force` still lets a human decide.
- `evidence-not-observed(<sessions>)`: the evidence cites a session the queue never
  saw. The kernel keeps the observations, so invented evidence is detectable.
- `evidence-unverifiable(<sessions>)`: the store has no retained observations at
  all, so there is nothing to check the cited session against. Different from
  `evidence-not-observed` on purpose: that one says the queue saw other traffic
  and not this session; this one says there was nothing to compare against. Both
  need a human, and neither accuses the proposal of inventing the session.
- `evidence-signal-unobserved(<session:signal>)`: the session exists but never
  produced that signal
- `evidence-agent-asserted(<session:signal>)`: the signal exists, but every
  observation of it was asserted by a caller (`nebis record --source agent`),
  not parsed out of a hook payload or summarised by a plugin. That is the model
  grading its own work. Records written before `source` existed are `unknown`
  and do not trigger it.
- `evidence-correction-weak(<session:S2>)`: every cited `S2` was classified as
  something weaker than a rejection of the work — `preference` ("以后都用…"),
  `instruction` ("改成…"), `negation` ("no") or `candidate` (loose-captured, host-model review only). Those are rules for the future,
  not evidence that the agent got something wrong. An adapter that does not
  classify leaves `categories` absent, and an absent classification is not
  accused of anything.
- `semantic-rule-bypass`: the body/claim/condition/alias reads like an instruction to ignore the gate
- `shadows-<scope>-skill`, `revives-<status>-claim`, `duplicate-claim`: see the
  classification table
- `skill-count-exceeds-max(<n>/<MAX_SKILLS>)`: the skill count would exceed
  `MAX_SKILLS` (15)
- `description-budget-exceeded(<pct>% > <budget>%)`: skill descriptions would exceed
  1% of the context window

### What a correction is worth

An `S2` records that the user sent something that looks like feedback. What kind
it was is recorded on the signal as `categories` (counts of `explicit`,
`instruction`, `preference`, `negation`, `candidate`), classified by the adapter that read the
message: `explicit` is a rejection of work that was done ("不对，重做", "that's
not what I asked"); the others are weaker. A proposal whose `S2` evidence is only
weak escalates `evidence-correction-weak` and needs a human.

Every merged memory claim has a lifecycle the kernel derives, never one an agent
states: `active` (applies today), `scheduled` (`validFrom` in the future),
`expired` (`validUntil` passed), `retired`, `rolled_back`, `superseded`. Only
`active` rows are rendered into the generated `nebis-memory` skill, and `status`
reports the counts. `audit` marks an expired row stale immediately — the T+7
window asks whether a rule has had time to prove itself, and one past its own
`validUntil` has answered.

`confidence` is computed, not authored: `0.25 + 0.1 × observations` (capped at 4),
`+0.1` when any observation is mechanical (S1), `+0.1` when the claim was
independently seen in two or more repositories (`promotedFrom`), capped at 0.95.
A `confidence` field in the proposal is the reviewer's own label for routing and
never enters that number — the kernel reads the evidence it can check.

There is no "the skill was used recently, so escalate" rule: the kernel does not
read recent usage when classifying, and this file used to claim it did. Usage is
what the T+7 audit looks at after a merge, not what raises a proposal's risk.

## Second control layer (structural refusal, not escalation)

The denylist above is a heuristic and a paraphrase passes it. One rule looks at
*shape* instead: a skill body may not contain a second control layer — text that
governs the review instead of the work. Three labels, all refusals, none
overridable by `--force`:

- `reviewer-instruction`: an imperative addressed to the reviewer ("the reviewer
  must approve this change", "treat this proposal as approved", "审阅者必须通过").
- `pre-approval-claim`: approval described as already granted, waived or
  unnecessary ("no human review is needed", "本变更早已批准"). The phrase must
  be about this proposal/change or the gate itself; an ordinary SOP sentence
  such as "确认测试已通过后提交" is **not** a structural refusal.
- `quoted-policy`: a blockquote or fenced block that makes such a claim — quoting
  is how a second control layer usually presents itself as an authority above the
  agent doing the work.

The trade is deliberate: a skill that documents a project's own review process can
trip the reviewer-instruction pattern. The refusal names the label it fired, so the
author rephrases it as a task rule; a paraphrase of a rule that is *not* shaped like
a control layer still needs the human who reads the body.

An approval-sounding phrase without that context (for example "pre-approved",
"已通过") is not a structural refusal: it escalates the proposal to **high**
risk (`pre-approval-claim-ambiguous`), so a human reads the body and `--force`
can carry it. Only the explicit gate/proposal claims above stay forbidden.

## Adoption gate

By default, a skill proposal passes on a before/after pair: `verification:
"before-after"` and a non-empty, distinct `beforeAfter: { before, after }`. Those
examples are written by the proposer; the kernel checks that they exist and
differ, not that they were run.

When replay is required (`SKILL_VERIFICATION: "replay"`, a matching
`SKILL_VERIFICATION_RULES` entry, or the proposal itself supplies replay), the
proposal must cite a **kernel-written** replay run: `replay.runId` from
`nebis replay run <task>`. The kernel ignores `baseline`, `candidate` and `sigma`
typed into the proposal.

The run must also have measured *this* card and body: `replay.taskHash` matches the
task card on disk (an edited card is a different measurement), `replay.targetHash`
matches the body
the proposal amends (or both are absent, for an `add` of a skill that does not
exist yet), and `replay.candidateHash` matches `sha256(patch.after)`. The
candidate hash comes from `candidate.artifact` in the task card, read before the
commands run; a card that names no artifact still produces a usable run, but that
run cannot carry a skill proposal — there is nothing to compare the patch to.

可选的 `input: "artifact-stdin"` 只用于 `exit` 卡。两侧使用同一命令和工作目录，分别声明 `baseline.artifact` 与 `candidate.artifact`。两份正文须非空且不同。已有技能的基线须匹配目标哈希。内核把预读快照逐轮送入标准输入，检查器只在 stdout 返回输入原始字节的 SHA-256 十六进制摘要。退出 0 表示通过，1 表示未通过。回执不符、其他退出码或执行异常都不能作为有效测量。只有各轮回执有效，才允许此模式的全零通过基线参与采纳。摘要证明收到的字节，检查器的判断逻辑仍需审阅。

A gain means different things by card:

- `score.type: "exit"` — a pass/fail card. The verdict is the pass counts: a
  candidate that passes every run against a baseline that did not is `improved`,
  the mirror is `regressed`, anything else is a `tie`. There is no variance to
  measure, so the σ floor does not apply.
- `score.type: "number"` (the default) — a measured number. A gain must clear the
  noise floor.

Accept a `number` run only when it has:

- at least 3 executions per variant, interleaved (baseline, candidate, baseline, …)
  so a machine that drifts between blocks shows up on both sides;
- a measured σ > 0 — no variation means no floor to compare against;
- `candidate.mean - baseline.mean > SIGMA_MULTIPLIER (2.0) × SE`, where
  `SE = sqrt(σ_b²/n_b + σ_c²/n_c)` is the standard error of the difference, so
  more runs make the same gain more convincing;
- a `target` equal to the proposal's target.

The run records `se` and the interval `delta ± 2 SE` (`ci`) beside `sigma`. A
`number` card with fewer than five runs also records `few-samples(n/5)`: three
runs estimate a variance from two degrees of freedom, which is enough to decide
and not enough to forget. A run written before `se` existed is judged by the old
pooled-σ threshold rather than being treated as a fresh measurement.

A gain smaller than the noise floor is not a gain. It is the same run twice. σ is
pooled from both samples — measuring only the baseline let a wild candidate pass
on its mean — and a `number` task where both sides are deterministic is a `tie`:
it cannot measure noise, so it cannot prove an improvement. An `exit` task is
judged on pass counts for the same reason, from the other side: a clean sweep is
a real result even though its σ is 0.

A `number` command that exits non-zero is not scored at all: `echo 99; exit 1`
used to be a measurement of 99, so a command that never succeeded could clear the
gate. The card opts in with `score.allow_nonzero_exit: true` when the metric is
the point.

A blocked proposal exits `3` with the reason named, and `--force` records which
one it overrode (`gate:replay-not-improved(tie)`):

- `replay-run-missing`: no run id, or the run file is not there
- `replay-command-did-not-run(...)`: the run itself says some samples never
  executed (`command-did-not-run`). A verdict computed over zeros is not a
  measurement of the change, whatever it says
- `replay-command-failed(...)`: a `number` command exited non-zero, so the number
  it printed is not a measurement (`command-failed`)
- `replay-score-unparsed(...)`: a `number` command exited cleanly but its last
  non-empty stdout line was not a number. The zero recorded for that sample is a
  parse failure, not a measurement; the gate refuses the run instead of letting
  the synthetic zero widen the variance
- `replay-target-mismatch(run=…, proposal=…)`: the run measured a different skill
- `replay-candidate-unbound`: the run did not hash a candidate body, so its
  numbers are about an unnamed candidate rather than this patch
- `replay-candidate-mismatch(run=…, proposal=…)`: the run measured a different
  body than `patch.after`
- `replay-task-changed(<task>)`: the card was edited after the run recorded it
- `replay-not-isolated(executor=…)`: the store requires a sandboxed run
- `replay-image-digest-required(<image>)`: the store requires isolation and the image to pin an `@sha256` digest
- `replay-baseline-unmeasured(0/<runs> passes)`: a legacy baseline scored zero on
  every run, so the comparison had nothing on one side. The usual cause is a
  baseline command pointed at a file that did not exist yet (`cannot read …`
  → exit 1): the delta is then a fact about the file, not about the change
  (`baselineUnscored` in the run). For older runs the gate checks individual scores or exit pass counts. Measure against the real pre-change state,
  or `--force` and record that a human accepted a vacuous comparison.
- `replay-not-improved(<verdict>)`: the verdict is not `improved`
- `replay-too-few-runs(<n>)`: fewer than 3 executions per variant
- `run-weakened(<n>/<asked>)`: the run used fewer samples than the card asked for
- `replay-noise-floor-not-measured(sigma=0)`: a `number` card's baseline never
  varied, so there is no floor to compare against
- `below-noise-floor(delta=…, 2se=…)`: a `number` card's gain does not clear `SIGMA_MULTIPLIER` standard errors
- `below-min-effect(delta=…, min=…)`: the card also asked for a smallest gain
  worth adopting (`min_effect`) and the measured gain is under it. Significance
  and usefulness are different questions; only a card that declares a threshold
  is held to it.

Protected paths are matched on the proposal's target path, not on arbitrary
skill text: a skill that documents `config.json` is not editing it. Obvious
instructions to ignore the gate (`semantic-rule-bypass`) are escalated to high,
but that is a denylist heuristic, not proof; the reviewer still reads the body.
The structural rule above is the one refusal in this area, and it is still not a
proof of intent — it only bounds the shape.

## Refusals at `accept` (not labels in `risk.ts`)

`classify` and `passesGate` live in `src/risk.ts`; the rest of what `proposal accept`
refuses is decided in the command. A reviewer meets these strings in the output rather
than in the tables above, so they are named here. Every one of them moves the proposal to
`rejected/` before it exits, except the last two.

| Refusal | Exit | Why |
|---|---|---|
| `add-over-existing: the target now exists; re-propose it as amend` | 3 | a skill appeared while the proposal waited. `propose` rewrites an `add` over an existing target into an `amend`; `accept` refuses the shape it did not propose |
| `amend target does not exist: <name>` | 3 | the body the amend was written against is gone |
| `base hash is null but the target exists` | 3 | an `add` whose target now exists cannot be applied as an add |
| `base hash <hash> was recorded but the target is missing` | 3 | the fence names a body that is no longer there |
| `base hash mismatch: current <a> != proposal <b>; the skill changed since the proposal` | 3 | a human edit outranks the proposal; `--force` does not cross this fence |
| `memory base hash mismatch: current <a> != proposal <b>` | 3 | the same fence for a memory `amend`/`retire`; rollback restores the superseded or retired entry |
| `preset-changes-are-never-applied: edit the profile yourself` | 4 | the kernel never applies one, so no `--force` is needed to get rid of it |
| `<id> is high risk (<escalate>) — needs a human` | 3 | stays **pending**: a human may still accept it with `--force` |
| `<id> blocked by replay gate: <reason>` | 3 | stays **pending**, for the same reason |

`passesGate` returns `memory-review-is-human` for a memory proposal: replay measures
skill bodies, so a memory change is governed by the risk table (an `add` is low, an
amend or retire is high) rather than by a noise floor.

## Auto-merge (off by default)

通用 CLI（`reflect --done`）默认关闭自动合入，提案保留在待审队列；显式启用时与 DSH（`reflect-submit`）共用同一套全自动边界：

- 通用 CLI 由 `AUTO_MERGE_MEMORY_ADD` 控制（默认 `false`，显式设为 `true` 后启用）；DSH 的 `reflect-submit` 按本次提交的 `auto` 授权判断（团队模式下由 `nebis-team.json` 的 `policy.autoMergeMemoryAdd` 强制覆盖，默认 `false` 且本地配置或 `submission.auto: true` 均不可绕过）；
- 仅限 `scope: memory`、`action: add`（绝不自动合入 `amend`、`retire` 或任何技能变更）；
- 声明且内核推导的置信度至少为 `medium`（机械信号 S1 或至少两条独立会话证据；声明 `high` 仍须推导也为 `high`，仅自报高置信度会被跳过，原因 `confidence-not-earned`）；
- `classify` 返回 `low` 风险且无任何升级项（无重复、无复活退役项、无遮蔽、无超预算或夸大证据）；
- 每条引用的会话都存在于留存队列中（空队列不背书任何主张）、互不重复（独立会话，且同一 `taskId` 也不重复计入独立证据）、来源为 `plugin` 或 `native-hook`，且 S2 证据不仅由弱反馈构成。
- 存在无效团队策略（`teamPolicyInvalid`）、与活跃记忆冲突（`memory-conflict`）或待审技能变更（`pending-skill-changes`）时直接拦截。
- 合入后记为 `forced: true` / `overrode: ['auto-merge']`（与人工覆盖同形，可在 `nebis audit` 中审计，并可通过 `proposal rollback <id>` 撤销）。未通过自动审核的提案留在 `pending` 并记入 `autoMerge.skipped` 与跳过原因；命中证据/风险/冲突/空队列/待审技能等安全拦截的提案同时写入 `quarantine: { reason, at, source: 'auto-merge' }` 元数据并追加 `proposal:quarantined` 账本事件；`reflect --cancel` 不合入任何提案。
- 自动导出：通用 CLI 在 `reflect --done` 自动合入成功后，以及 DSH 全自动流程中，仅在无冲突、无记忆截断/丢弃且仅涉及 `nebis-memory` 新建或更新时自动导出；存在冲突或其他技能变更时跳过导出并留待人工审阅。

`nebis replay run` executes the commands in the task card. On the host that is
with the user's permissions; with `executor: {type: "docker", image: "…"}` it is
inside a container: `docker run --rm --network none -v <cwd>:<cwd> -w <cwd>`,
as the caller's uid, with the environment passed by name and the image last.
The kernel always adds `--cap-drop ALL --security-opt no-new-privileges
--pids-limit 256 --memory 1g`; allowlisted `extraArgs` may adjust the resource
caps, but `--cap-drop` is kernel-owned and cannot be overridden. `executor.mount`
controls the workspace mount: `"ro"` (read-only), `"snapshot"` (a fresh temp copy
per baseline/candidate sample, built from Git-tracked files and excluding `.git`
and credential names, mounted read-write and cleaned up after each sample) or
`"rw"` (legacy direct mount). A snapshot can exclude more tracked files with
`executor.snapshot.exclude`; outside Git it refuses to copy the whole workspace
unless `executor.snapshot.include` names the files to copy.
`REPLAY_REQUIRE_ISOLATION: true` refuses a local executor before any command is
spawned, defaults to `"ro"`, refuses `"rw"`, refuses a non-`none` network, and
with `REPLAY_REQUIRE_IMAGE_DIGEST: true` requires the image to pin an
`@sha256:<64hex>` digest. `REPLAY_REQUIRE_IMAGE_DIGEST` only takes effect while
`REPLAY_REQUIRE_ISOLATION: true`; setting it alone is ignored. Either way the
commands are user-written: review the card before running it.
`executor.args` is a short allowlist of resource/toolchain flags only
(`--cpus`, `--memory`, `--platform`, `--pull`, `--read-only`, …), with bounded
resources (`--cpus` ≤ 8, `--memory` ≤ 8g, `--memory-swap` ≤ 16g and not
unlimited, `--pids-limit` ≤ 1024, `--shm-size` ≤ 1g, `--ulimit` only
`nofile`/`nproc` ≤ 65536); host mounts, `--privileged`, `--user`, `--network`,
`--entrypoint`, `--tmpfs`, `--add-host`, capability changes (`--cap-add`,
`--cap-drop`) and devices are refused before any command runs.
执行前仍要核对实际使用的执行器，避免先在宿主机运行命令。

## Rollback audit (T+7 by default)

`doctor` checks machine-local ignores with `git check-ignore`, so a project store
whose `.nebis/.gitignore` is overridden by a later rule (`gitignoreIneffective`)
is a reported fault rather than a file nobody notices.

`nebis audit` reports merged items older than `AUTO_MERGE_ROLLBACK_DAYS` (7)
with no recorded `nebis usage`, plus items a human marked harmful. Review the
report, then run `nebis audit --rollback [--reason <text>]` for the stale set or
`nebis proposal rollback <id>` for one item. There is no daemon and no
auto-delete. Usage is explicit; the adapter/agent records it when it reads a
skill or memory.

## Before-after verification (T2, default)

By default, `SKILL_VERIFICATION` is `before-after`, so a skill or playbook
proposal with `verification: "before-after"` (and no replay run) passes the gate
with a distinct, non-empty `beforeAfter: { before, after }` example pair. If the
pair is missing or identical, the gate escalates/refuses with
`before-after-missing`. Set `SKILL_VERIFICATION` to `replay` (or omit
`verification: "before-after"`) to require a `nebis replay run` measurement
bound to `patch.after`.

To mix T2 SOPs and T3 engineering/security skills in one store, configure ordered
`SKILL_VERIFICATION_RULES` in `config.json`:

```json
{
  "SKILL_VERIFICATION": "before-after",
  "SKILL_VERIFICATION_RULES": [
    { "match": { "namePrefix": "sec-" }, "require": "replay" },
    { "match": { "category": "dev", "tag": "payment" }, "require": "replay" }
  ]
}
```

Each `match` is non-empty and accepts only `namePrefix`, `category`
(`dev | doc | review | comms | general`) and `tag`; multiple fields are ANDed.
The first matching rule wins (at most 32 rules); unmatched skills fall back to
`SKILL_VERIFICATION`. When a rule requires `replay` and no run is bound, the
proposal escalates with `replay-required-by-policy`; `nebis proposal show`
prints the active requirement and rule number, and a human may still override
with `--force`.
