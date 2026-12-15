# @nebis/ledger

**English** | [简体中文](README.zh-CN.md)

The reading end of nebis: it takes `nebis analytics --json` from several machines
and produces one account of what the team's agents actually did.

`@nebis/registry` is the producing end (which skills a team may share). This is the
measuring end (whether the agents are getting better). Both are reference
implementations of a level the kernel reserves and deliberately does not fill.

```bash
nebis analytics --json > machine-a.json          # on each machine
nebis-ledger merge --from ./reports --out ledger.json
nebis-ledger evidence --from ./reports           # only the numbers a report needs
nebis-ledger render --from ./reports --out team.html   # the same account as one page
```

`render` writes one self-contained HTML file — no script, no network, no external
stylesheet — for the person who presents the account: the same numbers the JSON
carries, every row naming the field it came from, and the "lower bound" warning
when a report was refused. `--in ledger.json` renders a ledger that was archived
earlier instead of merging again.

## Why it exists

`nebis analytics` answers questions about **one store**. Three of the questions the
evaluation actually asks cannot be answered by one store, because they are not
properties of a person or a machine:

- is the **team** accumulating reusable capability, or is each member re-learning
  the same things alone;
- is a skill that one member adopted **used by anyone else**;
- did the agent get **better over the window**, across everyone who ran it.

A report describes one store. Its counters do not identify people or prove that
an adopted change improved real work. The ledger uses `x-nebis-aggregate` from
the analytics schema to combine comparable observations.

## Offline by construction

Reports in, one JSON file out. No socket, no model call, no daemon. The reason is
not purity: the numbers that decide whether a team's agents are improving have to
be recomputable by someone who does not trust the person who produced them. A file
that a CI job archives and a reviewer re-merges is auditable; a dashboard is not.

## Schema-driven, not field-driven

The merger reads `x-nebis-aggregate` from the shipped
`packages/cli/builtin/analytics.schema.json`. It does not carry a hand-copied list
of fields. Two consequences, both deliberate:

- A field added to the report without a merge rule fails the kernel's CI, so the
  ledger never meets one. A field added **with** a mechanical rule is merged
  correctly without a change here.
- The nine fields that need an opinion (`ratio`, `derived`, `not-aggregated`) are
  listed in `src/rules.mjs`, and `assertCoverage` proves the two directions agree:
  no computed field is unimplemented, and no implementation names a field the
  schema has dropped. `nebis-ledger rules` prints them.

That assertion is the reason this code can be trusted to stay correct as the
format grows: adding a `ratio` field to the schema without teaching the ledger is a
failing test, not a quietly missing column.

## The four traps, and what each test proves

The format document names four ways a naive collector produces a bigger number and
a lie. Each has a test that builds the two reports a naive implementation would
get wrong.

| Trap | Naive result | Ledger | Test |
|---|---|---|---|
| **Rates** | mean of 1.0 and 0.1 = 0.55 | 2/11 = **0.182** (divide once, from summed counts) | `trap 1` |
| **Skill counts** | 3 + 3 = **6** skills | union of names = **4**; `read` from `readNames` | `trap 2` |
| **Clocks** | both machines' `fresh` lists concatenated | recomputed from merged `lastRead` against the collector's clock | `trap 3` |
| **Windows** | 30-day + 180-day summed | **refused**, with the fix in the message | `trap 4` |

A fifth case is refused the same way: a project-scope report and a user-scope
report are never merged, because the user store spans repositories and the project
store does not.

A sixth invariant is checked and not merely described: the merged body must still
validate against the same schema. That is what caught `union` on a boolean —
`skills.effectiveness[].rolledBack` folds to an OR ("rolled back on any machine"),
and an implementation that returned an array produced a team account no reader
could parse. The test builds a machine that rolled the skill back and one that did
not, then validates the result.

## A contradiction found in the format, and what this does about it

`skills.neverRead` is marked `union`, and its own description admits the problem
in passing: *"a skill read on one machine is no longer never-read globally"*.
Union is precisely what cannot express that. Given machine A (`build` read) and
machine B (`build` never read), a union puts `build` in **both** `readNames` and
`neverRead`, so the two lists stop being a partition and `neverRead` overstates
what nobody uses.

The ledger computes the meaning instead — `names − readNames` — and records the
departure in every ledger it writes:

```json
"deviations": [
  { "pointer": "skills.neverRead", "schemaRule": "union",
    "applied": "derived: skills.names − skills.readNames", "why": "…" }
]
```

Applying the meaning over the letter is only defensible when the choice is
visible, so it is a field in the output rather than a comment in this file. The
upstream fix is to re-mark the field `derived` and say what `derived` means for
it; until then a reviewer can see exactly what was done and disagree in public.

## Refusals are first-class

A report is refused, not dropped, when: it is not JSON; its `format` is not
`nebis.analytics`; its `formatVersion` is not 1; it does not match the schema. The
report is listed in `refusals[]` with the reason, and the account it contributed
to is labelled a **lower bound**.

- A refusal makes `merge` succeed with a warning on stderr (the other reports are
  still real), and `check` exit 1.
- `--strict` makes `merge` exit 1 as well, for a CI gate that must not publish a
  partial total.
- `evidence` marks an item `lower-bound` when `warnings[]` is non-empty, because a
  report with unreadable files is missing rows from **every** count in it.

## Commands

| Command | Exit code | What it does |
|---|---|---|
| `merge` | 0 merged (refusals only warn) · 2 unusable · 1 with `--strict` and refusals | ledger to stdout, or `--out` |
| `check` | 0 all valid · 1 any refused · 2 bad usage | validate without merging |
| `evidence` | as `merge` | only the evidence block |
| `rules` | 0 | the computed fields, proven complete against the schema |

`--days` and `--scope` **select** when a mixed pile is given (the common case: a
team has 30-day and 180-day reports lying around). They **refuse** when the
selection is impossible, and the message says which flag to pass.

`--map <file>` maps `project.id → team project key`. `project.id` is a hash of the
store root, so two clones of one repository are two ids on purpose; a team that
wants one project account supplies that mapping rather than having the kernel
guess which checkouts are the same project.

## Evidence block

The seven measured items the 上报 asks for, each with the field it was computed
from:

| Item | Source | Honest when absent |
|---|---|---|
| 采集覆盖率 | `records.learnable / records.total` | target ≥40% |
| Monthly merges | `proposals.mergedInWindow × 30 / days` | target ≥5/month, including changes later rolled back |
| Replay improvement share | `replay.window.improved / (improved + tie + regressed)` | `not-carried` without comparable runs |
| Recent use | distinct `decay.fresh` names in `skills.names` divided by current skill count | target ≥60%, measured at collection time |
| Reach | machines / projects / adapters / skills | target ≥3 labelled machines and ≥2 projects |
| 可信度 | `agents[].verified ≥ 3`, `warnings[]` | `lower-bound` if warnings |
| 业务指标 | — | **`not-carried`**: the format deliberately carries no business data |

`proposals.merged` counts retained proposals still in the merged bucket.
`replay.verdicts` includes all retained raw verdicts. The window uses `appliedAt`
for merges and `finished` for replays. It separates unscored baselines and excludes
execution failures, parse errors and unknown verdicts from comparisons. Improvement
on a replay does not establish a benefit after adoption.

The ledger still reads v1 reports that predate the two window fields. All other
required fields must be present. When any input lacks a window field, the ledger
omits that aggregate and marks its evidence `not-carried`. Generate fresh reports
with the same `--days` to measure it.

For repeated collections, assign a stable, unique `NEBIS_MACHINE_LABEL` per machine.
The ledger ignores JSON object key order when comparing reports. It refuses conflicting snapshots tied for the latest timestamp. Historical v1 inputs may omit `records.hostInjectedCorrections` or `proposals.fixtures`. The ledger omits each total if any source lacks that field.

The ledger skips identical reports and retains the newest dated snapshot per label
and original store ID within the selected scope and window length. `ignored[]` lists
skipped files. With multiple sources and incomplete labels, machine count is unknown.
Different unlabelled snapshots are kept, so supply one per store. Labels do not
identify people.

## Tests

```bash
node packages/ledger/test/merge.mjs   # aggregation and evidence
node packages/ledger/test/cli.mjs     # exit codes, refusals, output shape
```

Fixtures are built in the test and validated against the shipped schema before
use, so a test cannot pass on a report the kernel would refuse to write.

## Known limits

- **One scope at a time.** A project account and a user account are never merged;
  a team that runs both needs two ledgers or one `--scope`.
- **The account is a lower bound whenever a report is refused or a warning exists.**
  That is stated in the output rather than corrected, because correcting it would
  mean inventing the missing rows.
- **`skills.neverRead` deviates from the literal rule** — see above.
- **Released with the rest.** `@nebis/ledger` is one of the seven packages the
  release pipeline publishes together, and the root README's package table lists
  it.
