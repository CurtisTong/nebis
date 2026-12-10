# nebis panel · what it shows and what it refuses to do

The panel is a page in the DeepSeek Harness Web UI. It answers the one
question the CLI answers in four different commands: **where in this loop did the
work stop?**

## Screens

**The answer first** — one card, before anything else: how many proposals are
waiting for a human, how long the oldest has waited, how many would be refused
right now, and the read-only command that shows one of them in a terminal.

**A chain of stages** — capture / reflection / gate / consumption, in the loop's
order, each card splitting only its own total: captured turns and how many carried
a learnable signal, the reflection batches and how many produced anything, the gate
(filed / merged / refused / rolled back) and consumption (skills, how many were read
at least once, how many never were). The four stages do not share a unit, so this
is a chain and not a narrowing funnel — a funnel that narrows would draw a
comparison the data does not support. A bar says what it measures.

**Pending** — every proposal waiting for a human, judged by the same two
predicates `proposal accept` uses, so "would pass" is that command's answer rather
than an estimate. Each row shows the text the proposal proposes, the verdict it
would get now, the diagnostic code and the sentence that says what to do about it;
selecting a row opens its **chain** right underneath it — the sessions it cites (and
whether the queue still holds them), the ledger lines, what it became, and how often
it was read. Pending is a backlog, so it is drawn beside the chain rather than as a
stage in it.

**Refusals** — grouped by *kind of no*: `expected` (measured and did not clear the
bar — ordinary filtering), `defect` (the evidence or the target does not line up —
a problem in the loop), `policy` (a structural rule, which `--force` cannot carry).
Each code carries the sentence a person can act on.

**Before the retained window** — `gc` records what it prunes into
`stats/daily.jsonl`; the panel reads it back, so a quarter that retention deleted is
described instead of silently reading as zero. When the requested window is not
fully held, the panel says that the stages above are a lower bound.

## Realtime

The browser polls one integer (`api/nebis/revision`). The Host half watches the
store with `fs.watch` — owned by the plugin's effect, so unloading closes it — and
bumps that integer 150 ms after the last change. The report is refetched only when
the integer moved, and the report is a kernel spawn, so an idle panel costs one
small JSON response per 1.5 s and no processes.

## What it can do, and what it refuses to do

- **It can apply one proposal.** Approve opens the summary first — the claim, what
  it changes, the evidence, the body that would be written, the command that will
  run — and the merge button is in that panel, not in the row. Refusing asks for
  a reason, because the reason is stored as the human's own words and shown to
  whoever reads the proposal next.
- **It cannot bypass the gate.** The merge is the kernel's `proposal accept`: the
  same risk table, the same replay gate, the same hash fences, and the same
  refusals. There is no `--force` on the page, no rollback, and no bulk approve.
- **No second implementation of the numbers.** Every value on the page comes from
  `nebis report --json` / `nebis trace --json` / `nebis proposal show --json`. The
  panel cannot disagree with the command because it is not computing anything.
- **No network of its own.** The kernel stays inert; the only outbound path in this
  project is still `nebis publish <id> --write`.
- **No team-level mixing.** The document is `mergeable: false` on purpose: its
  detail is per-identity, which is what the team aggregates exist to avoid. Point
  the panel at one store.

## Configuration

```yaml
- id: nebis-dsh
  name: '@nebis/dsh'
  config:
    command: nebis          # how to run the kernel
    commandArgs: []
    panel:
      enabled: true
      scope: user           # records from this plugin land in the user store
      root: null            # explicit store root, when scope rules are not enough
      timeoutMs: 15000
```

`scope: project` reads a project store; the Host process usually runs from the home
directory, so that mode needs `root` (or a Host started elsewhere) to be useful.
