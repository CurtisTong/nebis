# nebis panel · what it shows and what it refuses to do

Open the panel from the DeepSeek Harness Web UI sidebar to check progress,
review proposals and update the skills available to DSH.

When the host provides `assistant`, the top bar keeps the current mode and
**Check status** visible on every tab. Use **Check status** to verify DSH
recording. Older hosts keep their existing controls.

- **Assets** is the default page. It renders the same `nebis ui --json` document
  as the standalone AI asset library: summary cards (saved assets, reuse in the
  last 30 days, leads to capture, verification), **My assets** with category
  pills, type filter, search, per-asset details, before/after examples, evidence
  and audit metadata, **To capture** with manual and chat-import capture, and
  **Team & sharing** with share-ready assets, the team catalog and a manager
  audit overview. The host caches the document per revision and language, so a
  poll at the same revision starts no kernel. Capturing calls
  `nebis import --draft --write` through the host: it only ever creates a
  pending proposal. Accepting a proposal opens the ordinary summary and confirm
  flow; the browser never asks for `--force`.
- **Inbox** suggests a next action based on the current status and shows progress
  toward the next batch. Review tasks and pending proposals here. Open **More**
  for **Reflect now** or **Preview DSH export**.
- **Knowledge** lets you switch between **Search experience** for local guidance,
  **Knowledge impact** and **Source lookup**.
- **Activity** shows reflection usage and lets you undo eligible memory additions
  in **Activity history**. It also shows recent decisions, the run overview,
  the team ledger when configured and technical details.

## Reflection and export

- **Fully automatic** mode is on by default for a fresh host install. No
  confirmation step is required; pause automation or switch to manual review at
  any time. The plugin runs with DSH without a separate daemon, takes over only
  unprocessed open batches and never opens one automatically below `N_TASKS`.
  The default daily limit is 3 runs (1–20). Transient model or reading failures
  back off and retry automatically; after the consecutive failure limit (default
  2, 1–5) the next retry waits six hours instead of pausing for manual recovery.
  Model route or project dependency changes update the recorded fingerprint and
  do not pause an in-progress or future run. Model calls use
  `agentDefaultModel`/`llm` and consume quota as part of default automatic mode.
- Manual review remains available: click **Reflect now** to collect compact
  observations and send them to the configured model in a separate context
  without tools. The request includes row numbers, temporary session numbers,
  signals and filtered error types or feedback categories. The model drafts
  memory additions only.
- A failed reflection stays recoverable: genuine ambiguous states (an
  unconfirmed submission or a corrupt store) show the problem card with
  **Switch to manual** / **Reflect now**. Batches read externally or receipts
  cleared by returning to manual stay `stale`.
- Successful submission closes the batch. Manual submissions await review.
  Automation considers only the new memory additions from that submission.
  They need distinct observed sessions from trusted sources (`plugin` /
  `native-hook`), low risk with no escalations, and a declared and derived
  confidence of at least `medium` (declaring `high` still requires the evidence
  to derive `high`). Proposals that do not qualify stay pending without pausing
  automation; records from untrusted sources are ignored for automatic work and
  a batch with no trusted observations closes without calling the model. Only
  conflict-free creation or updates of DSH's `nebis-memory` can be exported
  automatically. Preview other skills, removals and conflicts manually. Resolve
  any conflicts before confirming a fresh preview.
- Settings and the last 30 activity entries live in the trusted host user's
  `~/.dsh/nebis/` directory. **Activity history** offers **Undo memory** only
  for reversible memory additions. Enter a reason and confirm, then manually
  preview and confirm the export to update DSH.

Check the host's CLI with `nebis reflect-submit --check --json`. Upgrade an older
npm installation if the command is missing. Without model services you can still
review proposals, check status and search.

## Screens

### Asset library

The asset page reads `nebis ui --json`; it does not recompute a number the
kernel already computed. **My assets** filters by category and type and searches
title, body and summary. **Details** reveals the full body, before/after
examples, evidence and trust/audit metadata, plus copy-for-AI, share-card and
draft-JSON actions. **To capture** lists pending proposals and open-batch
signals; accepting a signal sends one capture to the host route, accepting a
proposal opens the existing summary panel, and rejecting a proposal asks for a
reason there. **Team & sharing** lists share-ready local assets, the configured
team catalog and the manager audit fields from the same document. The page uses
the host's theme tokens and language; it is a React view in the slot, not a
framed HTML page. The nebis mark in the sidebar follows the same rule: its
geometry matches `icon.svg`, `nebis ui` and the written report, while its paint
comes from host theme tokens with the brand colours as fallbacks. The standalone
page and report keep their fixed brand palette.

The summary strip shows saved assets, reuse in the last 30 days, leads to
capture and verification; selecting **To capture** opens that tab. **Reuse
counts single-asset use only.** Reads of the generated `nebis-memory` bundle
cover every entry at once and cannot be attributed to one asset, so they are
reported beside the reuse total as aggregate memory reads and never counted as
reuse: the headline equals the sum of the per-asset counts. The filter row
always states how many assets are shown, announces a change of count, offers
**Clear filters** while a filter is active and returns focus to the search
field; a filtered-out list says so instead of suggesting the library is empty.
While a long list is scrolled, copy and save feedback sticks to the bottom of
the viewport, and the primary navigation stays at the top. Titles are clipped
on a word boundary and a summary that only repeats the title is not shown a
second time; the full text of a title is available on hover and in **Details**.
Scope labels, tier badges and small captions use label colour tokens rather
than the bright status colour as text.

The asset route and the capture route are both same-origin POSTs. Capture
accepts only a closed document (scope, kind, title, claim/body, tool and an
optional distinct before/after pair) and has a fixed argv: `import --draft
--write` (plus the requested `--locale`). No path, command, or `--force` from
the browser reaches the kernel.

**Pending proposals** shows how many proposals are
waiting, including any filed before the reporting window, and the oldest wait
in days. Each row starts with the proposal title and wraps on narrow screens.
The kernel uses the same checks as `proposal accept` to show the current verdict,
diagnostic code and advice. It also computes confidence from the evidence.
A long or mixed list can be filtered by verdict using the kernel's counts.

Select **Review** in the row to open the summary. For a blocked proposal, the
same button reads **View issue**. **Source**
shows the cited sessions, whether they remain in the queue, ledger entries,
what the proposal became and how often it was read. **Refuse** asks for a reason.

For terminal reflection, run `nebis reflect` in a new session and close the batch
with `nebis reflect --done` after filing proposals. Closing the batch leaves
proposal files intact. After merging, preview and confirm a DSH export here or
run `nebis export --write`.
Every command names its store (`--scope user` / `--scope project`). For a project
store, the panel also shows the working directory.

The **Activity** tab lists **Recent decisions** newest first.
They include merges (forced and automatic merges are marked), refusals (with
the kernel's code and advice or the reviewer's reason) and rollbacks in the
window. The kernel counts additional decisions beyond the display limit. Each
row opens the proposal's history.

The run overview on **Activity** covers four stages, each with its own unit and total.

- **Conversations** — recorded turns and how many carried a signal
- **Reviews** — reflection batches and how many produced results
- **Proposals** — filings, merges, refusals and rollbacks
- **Skill usage** — skills read at least once and those never read

Each stage flags relevant issues, including dropped turns and their causes,
unreadable records or batch files, batches with no recorded outcome and skills
nobody has read. Proposal handling identifies merges with `--force` and shows
how many of those were automatic (`auto-merge`). If retention has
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

The host watches the store with `fs.watch`, bumps the revision 150 ms after the
last change and closes the watcher on unload. While visible, the page normally
polls `/api/nebis/revision` every 1.5 seconds for the revision, watcher and
reflection status. It refreshes the report on first load, changes to the revision
or language, and periodically if watching is unavailable. It retries failed
requests and rejects reports in the wrong language.

The eight fixed POST routes under `/api/nebis/` are `revision`, `report`,
`trace`, `proposal`, `explain`, `team`, `action` and `shortcut`. Same-origin
JSON requests to `/api/nebis/shortcut` accept `today`, `doctor`, `search`,
`pending`, `receiptReview`, `reviewDisplayed`, `feedbackPreview`,
`feedbackConfirm`, `knowledge`, `corrections`, `correctionSuggest`,
`correctionPreview`, `correctionConfirm`, `governInspect`, `governPreview`,
`governConfirm`, `preview`, `apply`, `settings`, `reflect` and `rollback` as
`op`, and nothing else; an op also rejects any field it does not take. Applying a
preview requires its single-use token and an unchanged, conflict-free plan.

### Task reviews, knowledge impact and reflection history

- **Task review** shows pending work for the configured task directory. Choose a verdict or request a correction, then check the host, time, task ID and test evidence before confirming. Confirmation expires after five minutes and can be used once. New activity or another review requires a fresh preview. Corrected tasks stay pending. An older CLI without review digests is read-only here. A recorded receipt pins the review to the task it delivered and to that task's current snapshot, and `receiptReview` offers it only while that receipt is still the current one. A sampled card can additionally confirm that it was visible to the user (`reviewDisplayed`); a display is stored apart from any verdict and neither implies the other.
- **Knowledge impact** filters by name, version, task ID, skill, memory or maintenance priority. Expand the evidence to see the last 30 days of exposure, reads, adoption, recurrence, cost and up to ten linked tasks. Shared tasks are excluded from per-version costs. Missing amounts and ratios appear as a dash.
- **Activity history** shows the trigger, review mode, usage, duration, draft count and outcome of a reflection. The 24-hour subtotal uses local prices and lists unpriced attempts separately. Unsent calls do not consume quota. Failed receipts are retried with the original ID. A new model call counts separately. Automatic mode requires confirmation. Returning to manual mode preserves the daily count.

The user store filters pending reviews by the plugin startup directory. Set `panel.cwd` to an absolute project path in trusted host configuration to choose another directory. Project scope follows `panel.root`. The browser cannot supply a path. Records still go to the user store and use the session directory for project attribution even with automatic recall disabled. The plugin records `SKILL_UNAVAILABLE` only when the host message matches a specific skill call. Skill names and error text stay out of the reflection request.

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
  Export after a manual merge to update DSH. A write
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
  refusals. There is no `--force` or bulk approval on the page.
- **Data sources.** Reports, traces and proposal summaries come from
  `nebis report --json`, `nebis trace --json` and `nebis proposal show --json`.
  The asset page comes from `nebis ui --json`, and a capture from the browser is
  one `nebis import --draft --write` document on stdin — never a merge. The CLI
  kernel stays offline. DSH handles model requests for reflection.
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
