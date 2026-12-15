# nebis panel · what it shows and what it refuses to do

The panel is a page in the DeepSeek Harness Web UI. It answers the one
question the CLI answers in four different commands: **where in this loop did the
work stop?**

## Screens

**Pending proposals** come first. The first screen shows how many proposals are
waiting, including any filed before the reporting window, and the oldest wait
in days. Each row starts with the proposal title and wraps on narrow screens.
The kernel uses the same checks as `proposal accept` to show the current verdict,
diagnostic code and advice. It also computes confidence from the evidence.
A long or mixed list can be filtered by verdict using the kernel's counts.

Select **Review** in the row to open the summary. For a blocked proposal, the
same button reads **View issue**. **Source**
shows the cited sessions, whether they remain in the queue, ledger entries,
what the proposal became and how often it was read. **Refuse** asks for a reason.

The panel shows each step only while it is open. Run `nebis reflect` in a new
session for an unreviewed batch, decide on pending proposals, run
`nebis export --write` after a merge here, then `nebis reflect --done` once the
batch has been reflected on. Closing the batch leaves proposal files intact.
Every command names its store (`--scope user` / `--scope project`). For a project
store, the panel also shows the working directory.

**Recent decisions** appear after the list and before **Activity**, newest first.
They include merges (forced and automatic merges are marked), refusals (with
the kernel's code and advice or the reviewer's reason) and rollbacks in the
window. The kernel counts additional decisions beyond the display limit. Each
row opens the proposal's history.

**Activity** covers four stages, each with its own unit and total.

- **Conversations** — recorded turns and how many carried a signal
- **Reviews** — reflection batches and how many produced results
- **Proposals** — filings, merges, refusals and rollbacks
- **Skill usage** — skills read at least once and those never read

Each stage flags relevant issues, including dropped turns and their causes,
unreadable records or batch files, batches with no recorded outcome and skills
nobody has read. Proposal handling identifies merges with `--force` and shows
how many of those were automatic (`AUTO_MERGE_MEMORY_ADD`). If retention has
pruned part of the window, a note below the overview marks counts as lower
bounds. When the queue is empty, the panel gives the kernel's reason. It only
says the loop never ran if every stage is empty.

**Memory** — the claims by where they are in their life: active, scheduled,
expired, retired, rolled back, superseded. `expired` and `retired` are kept
apart: an expired claim passed its own date and nobody retired it (still merged,
no longer read); a retired one is a person having stopped it.

**Source lookup** can trace any stored proposal, skill or session. Enter a
proposal id, skill name or session id, and the kernel
decides which it is. A skill's chain is its live body, the copies shadowed here
and never loaded, every stored version with the proposal that wrote it, and its
reads; a session's chain is the turns it produced with their signals, the
batches those turns opened, and the proposals that cite it. Skill names in the
skill usage section, session ids in evidence rows and proposal ids inside a chain
are controls that open the chain they name, and a chain opened from another
chain has a way back: a stack that returns to the chain that was open last, and
reads it again rather than restoring what it said before. A session shows its
latest twenty turns with the rest counted, and a lookup that failed can be tried
again in place.

**Technical details** include the kernel version, revision, store path, retention,
watcher status and the command to reproduce the report in a terminal.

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
  panel closes and the outcome stays visible until dismissed,
  so a warning about that merge ("this merge cannot be rolled back") is still
  readable after the proposal has left the list. A plain result leaves the reader
  where they were, on the next row; a result the kernel warned about takes focus.
  The outcome also names the step after a merge — `nebis export --write` — because
  the store is lazy until it is exported and the page does not export. A write
  the kernel refused after its panel was closed is kept the same way ("was not
  merged", with the kernel's sentence) rather than dropped because nobody was
  looking, and nothing is offered for export when nothing was written.
- **A document being read is not taken away.** If the proposal leaves the list
  while its panel is open — another window, or a terminal, decided it — the panel
  stays, is read again, and says what became of the proposal; the button that
  would act on a decided proposal is gone. Narrowing the list with the filter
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
- **Team ledger.** When `panel.ledger` names a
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
