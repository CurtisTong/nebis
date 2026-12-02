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

- `confidence` below `MIN_CONFIDENCE` (default `medium`)
- `replay.verdict` missing, `not_run`, `tie` or `regressed`
- `replay-stale`: the body changed after the run, so the numbers describe a
  different artifact. A run records `targetHash` — the skill body it measured —
  and a proposal amending that skill is compared against the live body.
- `replay-unverified`: the run has no `targetHash` (written before the field), so
  the comparison cannot be made at all
- the target skill was used in the last three sessions (touching a hot skill)
- skill count would exceed `MAX_SKILLS` (15)
- skill descriptions would exceed 1% of the context window
- the proposal touches a profile patch file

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

Protected paths are matched on the proposal's target path, not on arbitrary
skill text: a skill that documents `config.json` is not editing it. Obvious
instructions to ignore the gate (`semantic-rule-bypass`) are escalated to high,
but that is a denylist heuristic, not proof; the reviewer still reads the body.

`nebis replay run` executes the commands in the task card with the user's
permissions. Review the card before running it.

## Rollback audit (within 7 days of a merge)

`nebis audit` reports merged items older than `AUTO_MERGE_ROLLBACK_DAYS` (7)
with no recorded `nebis usage`, plus items a human marked harmful. Review the
report, then run `nebis audit --rollback` for the stale set or
`nebis proposal rollback <id>` for one item. There is no daemon and no
auto-delete. Usage is explicit; the adapter/agent records it when it reads a
skill or memory.
