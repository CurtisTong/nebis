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
- Both window fields are optional for historical v1 inputs. If any source lacks a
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
  snapshots remain separate.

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

`tasks`、`cost`、`roi`、`daily`、`weekly` 及 `insights` 的离线任务表是本地报告。它们的 JSON、价目表和配对附件不属于 `nebis.analytics` v1，不能作为该格式交给 ledger 合并。`insights --projects` 只选择任务表的项目来源，不改变 `analytics --projects` 的跨项目统计。

- No claims, no skill bodies, no transcripts. Those live in the store and in the
  team directory; this document is about behaviour, not knowledge.
- No file paths except `promotion.roots[]`, which is marked `not-aggregated`
  because a path is machine-local.
- No credentials, no session ids, no user names. Nothing here identifies a person.

## A collector, in outline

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
