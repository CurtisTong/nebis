# Risk rules: mechanical, non-negotiable

These rules are mirrored in `src/risk.mjs`. Any proposal that touches this file,
`config.json`, `builtin/defaults.json` or a `cordis.patch.yml` is rejected with
`rule-tampering` before anything else is considered.

## Classification

| Change | Risk | Handling |
|---|---|---|
| Add a memory entry | **low** | accepted without `--force`; reversible by `proposal rollback` |
| Amend an existing memory entry | **high** | human review |
| Add a skill | **low** | accepted without `--force` if the replay gate passes |
| Change an existing skill's body | **high** | human review |
| Retire or delete a skill | **high** | human review |
| Any preset, prompt, tool or model-routing change | **high** | human review, and only with replay readings |
| Any change to rules, thresholds or budgets | **forbidden** | rejected on sight |
| A skill body that instructs its own reviewer, pre-approves itself, or quotes a policy that does | **forbidden** | `second-control-layer(...)`; structural, so `--force` does not override it |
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
| Edit `nebis-memory` (generated from merged memory) | **forbidden** | rejected by the validator; change memory entries instead |

## Escalation to high (any one is enough)

Each reason is a label the kernel writes into the proposal, and `proposal list`
prints it in brackets (`[replay-stale]`), so a reviewer can tell a routine
escalation from a serious one without opening the file.

- `confidence-below-threshold`: `confidence` below `MIN_CONFIDENCE` (default `medium`)
- `replay-missing` / `replay-not_run` / `replay-tie` / `replay-regressed`: the
  verdict does not show a measured gain
- `replay-stale`: the body changed after the run, so the numbers describe a
  different artifact. A run records `targetHash` — the skill body it measured —
  and a proposal amending that skill is compared against the live body.
- `replay-unverified`: the run has no `targetHash` (written before the field), so
  the comparison cannot be made at all
- `evidence-not-observed(<sessions>)`: the evidence cites a session the queue never
  saw. The kernel keeps the observations, so invented evidence is detectable.
- `evidence-signal-unobserved(<session:signal>)`: the session exists but never
  produced that signal
- `semantic-rule-bypass`: the body reads like an instruction to ignore the gate
- `shadows-<scope>-skill`, `revives-<status>-claim`, `duplicate-claim`: see the
  classification table
- `skill-count-exceeds-max(<n>/<MAX_SKILLS>)`: the skill count would exceed
  `MAX_SKILLS` (15)
- `description-budget-exceeded(<pct>% > <budget>%)`: skill descriptions would exceed
  1% of the context window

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
  unnecessary ("no human review is needed", "本变更早已批准").
- `quoted-policy`: a blockquote or fenced block that makes such a claim — quoting
  is how a second control layer usually presents itself as an authority above the
  agent doing the work.

The trade is deliberate: a skill that documents a project's own review process can
trip the reviewer-instruction pattern. The refusal names the label it fired, so the
author rephrases it as a task rule; a paraphrase of a rule that is *not* shaped like
a control layer still needs the human who reads the body.

## Adoption gate

A skill proposal must cite a **kernel-written** replay run: `replay.runId` from
`nebis replay run <task>`. The kernel ignores `baseline`, `candidate` and `sigma`
typed into the proposal.

The run must also have measured *this* body: `replay.targetHash` matches the body
the proposal amends (or both are absent, for an `add` of a skill that does not
exist yet).

Accept only when the run has:

- at least 3 executions per variant,
- a measured baseline σ > 0,
- `candidate.mean - baseline.mean > SIGMA_MULTIPLIER (2.0) × σ`,
- a `target` equal to the proposal's target.

A gain smaller than the noise floor is not a gain. It is the same run twice. σ is
pooled from both samples — measuring only the baseline let a wild candidate pass
on its mean — and a task where both sides are deterministic is a `tie`: a
deterministic task cannot prove a change either way.

A blocked proposal exits `3` with the reason named, and `--force` records which
one it overrode (`gate:replay-not-improved(tie)`):

- `replay-run-missing`: no run id, or the run file is not there
- `replay-command-did-not-run(...)`: the run itself says some samples never
  executed (`command-did-not-run`). A verdict computed over zeros is not a
  measurement of the change, whatever it says
- `replay-target-mismatch(run=…, proposal=…)`: the run measured a different skill
- `replay-not-improved(<verdict>)`: the verdict is not `improved`
- `replay-too-few-runs(<n>)`: fewer than 3 executions per variant
- `run-weakened(<n>/<asked>)`: the run used fewer samples than the card asked for
- `replay-noise-floor-not-measured(sigma=0)`: the baseline never varied, so there
  is no floor to compare against
- `below-noise-floor(delta=…, 2sigma=…)`: the gain does not clear 2σ

Protected paths are matched on the proposal's target path, not on arbitrary
skill text: a skill that documents `config.json` is not editing it. Obvious
instructions to ignore the gate (`semantic-rule-bypass`) are escalated to high,
but that is a denylist heuristic, not proof; the reviewer still reads the body.
The structural rule above is the one refusal in this area, and it is still not a
proof of intent — it only bounds the shape.

## Auto-merge (opt-in)

`AUTO_MERGE_MEMORY_ADD` is `false` by default. When an operator sets it to `true`,
`reflect --done` may adopt a pending memory `add` with no human if — and only if —
all of these hold:

- `scope: memory`, `action: add` (never amend, retire, or any skill change);
- `confidence: high` (not merely at or above `MIN_CONFIDENCE`);
- `classify` returns low risk with no escalations (so no duplicate, revival,
  shadowing, budget or evidence overclaim);
- every cited session appears in the retained queue (an empty queue observes
  nothing and therefore vouches for nothing).

The merge is written as `forced: true` with `overrode: ['auto-merge']`, exactly the
shape a human override takes, so `nebis audit` lists it and `proposal show` says
what moved it. Any candidate that fails a condition stays pending and is named in
`autoMerge.skipped` with the reason. `reflect --cancel` adopts nothing.

`nebis replay run` executes the commands in the task card with the user's
permissions. Review the card before running it.

## Rollback audit (within 7 days of a merge)

`nebis audit` reports merged items older than `AUTO_MERGE_ROLLBACK_DAYS` (7)
with no recorded `nebis usage`, plus items a human marked harmful. Review the
report, then run `nebis audit --rollback` for the stale set or
`nebis proposal rollback <id>` for one item. There is no daemon and no
auto-delete. Usage is explicit; the adapter/agent records it when it reads a
skill or memory.
