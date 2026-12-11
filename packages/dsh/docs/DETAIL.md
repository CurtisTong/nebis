# nebis panel · what it shows and what it refuses to do

The panel is a page in the DeepSeek Harness Web UI. It answers the one
question the CLI answers in four different commands: **where in this loop did the
work stop?**

## Screens

**The answer first** — one card, before anything else: how many proposals are
waiting for a human, how long the oldest has waited, how many would be refused
right now, and what the loop needs next. The next steps are the loop's own
order — reflect, decide, export, close the batch — and each is shown only while
the kernel's state says it is still open: `nebis reflect` in a new session for
a batch nobody has reflected on, the proposals below when any are waiting,
`nebis export --write` after a merge made here, `nebis reflect --done` once a
batch has been reflected on (closing does not lose a proposal, which is already
a file). Every command names the store it acts on (`--scope user` /
`--scope project`), and a project store says which directory to run it in,
because a bare command run elsewhere acts on another store. With something
waiting, the card also carries the
one step from the answer to the work: a control that takes the reader down to
the table.

**A chain of stages** — capture / reflection / gate / consumption, in the loop's
order, each card splitting only its own total: captured turns and how many carried
a learnable signal, the reflection batches and how many produced anything, the gate
(filed / merged / refused / rolled back) and consumption (skills, how many were read
at least once, how many never were). The four stages do not share a unit, so this
is a chain and not a narrowing funnel — a funnel that narrows would draw a
comparison the data does not support. A bar says what it measures, and its legend
names every part in the kernel's own counts. A share is printed only when the
sample is large enough to mean something, and a count of zero is printed
without a swatch, because the bar has no such part.

**What the loop lost** — on the stage it happened to: turns a hook dropped and
never recorded (with the reasons), records the kernel could not read (a part of
the capture bar, not a footnote), batch files that could not be read, batches
with no recorded outcome, proposals merged with `--force` — and, of those, the
ones the store merged by itself (`AUTO_MERGE_MEMORY_ADD`, which the kernel
records in the same shape) — and the names of the skills nobody has read. A loop
that lost nothing says none of it. When retention has already pruned part of the
window, the caveat that the counts are a lower bound sits under the chain, not
behind a fold; when the store has no queue at all, the page says which of the
two kinds of empty that is, in the kernel's own terms, and only calls it a loop
that never ran when every stage is empty as well.

**Memory** — the claims by where they are in their life: active, scheduled,
expired, retired, rolled back, superseded. `expired` and `retired` are kept
apart: an expired claim passed its own date and nobody retired it (still merged,
no longer read); a retired one is a person having stopped it.

**Pending** — every proposal waiting for a human, judged by the same two
predicates `proposal accept` uses, so "would pass" is that command's answer rather
than an estimate. Each row shows the text the proposal proposes, the verdict it
would get now, the diagnostic code and the sentence that says what to do about it,
and the confidence the kernel computed from the evidence. Selecting a row opens its
**chain** right underneath it — the sessions it cites (and whether the queue still
holds them), the ledger lines, what it became, and how often it was read. A long
or mixed list can be narrowed to the proposals that would pass or the ones that
would be refused, and the counts on that filter are the kernel's. Pending is a
backlog, so it is drawn beside the chain rather than as a stage in it; with
nothing pending, neither the backlog card nor the table is drawn.

**Chains** — anything the store holds can be traced, not only what is waiting. A
lookup box takes a proposal id, a skill name or a session id, and the kernel
decides which it is. A skill's chain is its live body, the copies shadowed here
and never loaded, every stored version with the proposal that wrote it, and its
reads; a session's chain is the turns it produced with their signals, the
batches those turns opened, and the proposals that cite it. Skill names in the
consumption card, session ids in evidence rows and proposal ids inside a chain
are controls that open the chain they name, and a chain opened from another
chain has a way back: a stack that returns to the chain that was open last, and
reads it again rather than restoring what it said before. A session shows its
latest twenty turns with the rest counted, and a lookup that failed can be tried
again in place.

**Recent decisions** — what the gate decided in the window, newest first, capped
by the kernel with the rest counted: merged (and whether it was forced or
automatic), refused (with the code, and the kernel's sentence or the words of
the person who refused it — whichever is true), rolled
back. A page that lists only what is still waiting cannot answer "what happened
to the proposal I filed"; this is the list that can, and every row opens the
chain of the proposal it names.

**Refusals** — grouped by *kind of no*: `expected` (measured and did not clear the
bar — ordinary filtering), `defect` (the evidence or the target does not line up —
a problem in the loop), `policy` (a structural rule, which `--force` cannot carry).
The group is titled with the kernel's own sentence for that kind ("a human said
no"), each code carries the sentence a person can act on, and the words of whoever
refused it are kept when the kernel kept them. A human's refusal has no code worth
printing and no advice to give: it shows how many, in words, and in whose words.

**Before the retained window** — `gc` records what it prunes into
`stats/daily.jsonl`; the panel reads it back, so a quarter that retention deleted is
described instead of silently reading as zero.

## Realtime

The browser polls one integer (`api/nebis/revision`). The Host half watches the
store with `fs.watch` — owned by the plugin's effect, so unloading closes it — and
bumps that integer 150 ms after the last change. The report is refetched only when
the integer moved, and the report is a kernel spawn, so an idle panel costs one
small JSON response per 1.5 s and no processes. A report that failed is not
recorded as current, so the page tries again instead of sitting on old numbers;
a report that comes back in another language is not treated as an answer at all.

## What it can do, and what it refuses to do

- **It can apply one proposal.** Review opens the summary first — the claim, what
  it changes (for a memory entry: its kind, its tags, the dates it applies
  between), the evidence and which layer observed it, the replay run a skill
  proposal was measured by, the confidence the agent declared beside the one the
  kernel computed, what would be written, the command that will run — and the
  merge button is in that panel, not in the row. The summary repeats the verdict
  the row already carries. For a risk or replay-gate veto the button stays:
  `accept` refuses and leaves the proposal waiting, and the kernel is the one
  that refuses. For a target fence or a structural rule it does not: `accept`
  *moves* such a proposal to `rejected/` with the kernel's own sentence as the
  reason, so a button labelled "merge" would do the opposite of what it says,
  and the summary says what will happen instead. A proposal the kernel could
  not evaluate is not offered a merge either. A summary whose verdict is a veto
  also offers the refusal, because the
  decision left to make is usually to stop the proposal waiting. Refusing asks
  for a reason, because the reason is stored as the human's own words and shown
  to whoever reads the proposal next.
- **What a merge said outlives the row.** After the kernel applies a proposal the
  panel closes and the outcome moves under the summary card until it is dismissed,
  so a warning about that merge ("this merge cannot be rolled back") is still
  readable after the proposal has left the table. A plain result leaves the reader
  where they were, on the next row; a result the kernel warned about takes focus.
  The outcome also names the step after a merge — `nebis export --write` — because
  the store is lazy until it is exported and the page does not export. A write
  the kernel refused after its panel was closed is kept the same way ("was not
  merged", with the kernel's sentence) rather than dropped because nobody was
  looking, and nothing is offered for export when nothing was written.
- **A document being read is not taken away.** If the proposal leaves the table
  while its panel is open — another window, or a terminal, decided it — the panel
  stays, is read again, and says what became of the proposal; the button that
  would act on a decided proposal is gone. Narrowing the table with the filter
  does not hide the row whose panel is open, and a filter whose proposals are
  gone is turned off rather than left to greet the next ones. A reason being
  written is kept by
  proposal, so looking at where a proposal came from does not throw it away.
- **The reader can ask the kernel why.** The row carries a verdict and a code; the
  summary can also ask `nebis explain <id>` — the kernel's own answer for that one
  proposal: the kind of no it was, the sentence to act on, and what `accept` would
  do with it. It is a spawn, so nothing is asked until the reader presses
  "why this verdict", and the answer replaces the guess rather than adding to it.
- **It cannot bypass the gate.** The merge is the kernel's `proposal accept`: the
  same risk table, the same replay gate, the same hash fences, and the same
  refusals. There is no `--force` on the page, no rollback, and no bulk approve.
- **No second implementation of the numbers.** Every value on the page comes from
  `nebis report --json` / `nebis trace --json` / `nebis proposal show --json`. The
  panel cannot disagree with the command because it is not computing anything.
- **No network of its own.** The kernel stays inert; the only outbound path in this
  project is still `nebis publish <id> --write`.
- **The team account is the ledger, shown as it is.** When `panel.ledger` names a
  file, a section reads it and prints the document `nebis-ledger merge` wrote: the
  window, how many reports went in, the team's records/skills/proposals, the weekly
  trend and the evidence block, plus which file it read. It is a file read on
  demand, not a poll, and it is never added to the loop above — that loop is one
  machine, and a page that summed two machines' numbers would be making the claim
  the ledger exists to make carefully. A configured file that is missing, torn, or
  not a `nebis.ledger` document is a sentence, not a zero.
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
      ledger: null         # absolute path to a nebis-ledger merge --out file, for the team view
      timeoutMs: 15000
```

`scope: project` reads a project store; the Host process usually runs from the home
directory, so that mode needs `root` (or a Host started elsewhere) to be useful.
The page still says which directory a project command has to be run in: the
kernel refuses `--scope project` from `$HOME` and resolves a different store
from anywhere else.
