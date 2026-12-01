---
name: nebis
description: Turn repeated mistakes into memory and skill improvements — without letting the agent grade its own work. Use when a session hit a real failure or a user correction and you want to capture the lesson, when running the periodic reflection batch, when reviewing pending improvement proposals, or when auditing whether the loop is actually firing. Triggers: reflect, proposal, review proposals, 复盘, 自迭代, 提案.
license: MIT
---

# nebis · reflect, propose, gate, adopt

The kernel (`nebis` CLI) is **inert**: no network, no model calls, no daemon. It moves files and enforces rules. **You** do the thinking, with the credentials you already have.

That split is deliberate. It means the tool needs no API key, makes no outbound request, and cannot quietly cost money.

## The loop

```
session ends ──▶ nebis record  ──▶ queue + counter
                                        │ counter ≥ N_TASKS
                                        ▼
                            /nebis reflect   ← a NEW session, not this one
                                        │
                                        ▼
                              proposals/pending/*.json
                                        │ low risk + passes replay gate
                                        ▼
                            nebis proposal accept <id>
```

## /nebis reflect — the only step that needs judgement

**Run this in a fresh session.** The agent that did the work must not review it: self-assessment is systematically optimistic, and a single failure is enough to poison every later task.

Input — read exactly these, nothing more:

1. `nebis status --json` → which scope is active
2. The queue records for today (`.nebis/queue/<date>.jsonl`, project scope first)
3. The target files: `skills/<name>/SKILL.md` and `memory.jsonl`
4. `references/risk-rules.md` and `references/proposal.schema.json`

Output — write **at most 3** proposal files, then run `nebis propose --file <path>` for each.

Rules that make or break this:

- **Evidence or nothing.** Every proposal needs `evidence[]` pointing at a real session and step with signal `S1` (mechanical failure) or `S2` (user correction). No evidence → do not write the file.
- **Only learn from failures.** If the queue has no S1/S2, say so and stop. Reflection on assumed success amplifies error.
- **One failure is not a pattern.** The same thing seen twice is a pattern; seen once it is an anecdote. Prefer fewer, higher-confidence proposals.
- **Do not propose edits to the rules.** Anything touching `risk-rules.md`, `config.json`, thresholds or budgets is rejected on sight.
- **Never propose a preset change you cannot replay.** Preset changes affect every future session and cannot be replayed into old ones.

Proposal shape (short form — full schema in `references/proposal.schema.json`):

```json
{
  "id": "p-20261201-001",
  "ts": "2026-12-01T09:00:00Z",
  "scope": "memory",
  "action": "add",
  "target": "memory.jsonl",
  "confidence": "medium",
  "claim": "In this repo Maven 3.9 fails to parse the root pom; use 3.6.3 with JDK 8.",
  "evidence": [{ "session": "abc123", "step": 14, "signal": "S1", "excerpt": "ERROR: duplicate declaration" }]
}
```

## /nebis review — the human gate

Run `nebis proposal list`. For each pending item decide: **accept / rewrite / reject**.

Only low-risk items with a passing replay gate can be accepted without `--force`. High-risk means: amending existing memory, changing an existing skill, retiring anything, any preset change, or a replay verdict that is not `improved` beyond 2σ.

**Batch this.** Reviewing one item at a time trains you to approve reflexively — measured approval fatigue is real, and rubber-stamping is worse than not reviewing.

## /nebis audit — is it actually firing?

`nebis doctor` prints, per tool: the tier it can honestly claim, whether its hook is configured, and **how many records it has actually produced**. A tool that is configured but has produced zero records is not working — it is almost always an untrusted hook (Codex needs `/hooks` trust) or a hook that fails open (Cursor).

Report `configured-never-triggered` as a defect, not a success.

## Scopes

| Scope | Root | Use for |
|---|---|---|
| project | `<repo>/.nebis` | anything true of this repo — committed and shared with the team |
| user | `~/.nebis` | anything true of you across repos |

Read order is project → user → builtin. Writes default to project. **Promotion to user is mechanical, not a judgement call**: the same claim seen in two or more distinct projects has earned it.

Never write outside the store. Tool directories (`~/.claude`, `~/.codex`, …) are export targets owned by adapters.
