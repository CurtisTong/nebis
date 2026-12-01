# Risk rules — mechanical, non-negotiable

These rules are mirrored in `src/risk.mjs`. Any proposal that touches this file,
`config.json`, `builtin/defaults.json` or a `cordis.patch.yml` is rejected with
`rule-tampering` before anything else is considered.

## Classification

| Change | Risk | Handling |
|---|---|---|
| Add a memory entry | **low** | auto-merge allowed, T+7 rollback |
| Amend an existing memory entry | **high** | human review |
| Add a skill | **low** | auto-merge allowed if the replay gate passes |
| Change an existing skill's body | **high** | human review |
| Retire or delete a skill | **high** | human review |
| Any preset, prompt, tool or model-routing change | **high** | human review, and only with replay readings |
| Any change to rules, thresholds or budgets | **forbidden** | rejected on sight |

## Escalation to high (any one is enough)

- `confidence` below `MIN_CONFIDENCE` (default `medium`)
- `replay.verdict` missing, `not_run`, `tie` or `regressed`
- the target skill was used in the last three sessions (touching a hot skill)
- skill count would exceed `MAX_SKILLS` (15)
- skill descriptions would exceed 1% of the context window
- the proposal touches a profile patch file

## Adoption gate

Accept only when `candidate - baseline > SIGMA_MULTIPLIER (2.0) × σ`, where σ is
the noise floor measured by running the same replay case three times.

A gain smaller than the noise floor is not a gain. It is the same run twice.

## Automatic rollback (within 7 days of a merge)

- the merged memory or skill was never retrieved, or
- a session that used it produced a new S1 failure at the point the proposal claimed to fix, or
- a human marked it harmful during the weekly audit.
