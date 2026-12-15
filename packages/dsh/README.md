# @nebis/dsh

**English** | [简体中文](README.zh-CN.md)

DeepSeek Harness adapter for nebis.

DSH has no `hooks.json` surface, so the only way to observe the end of a turn
from outside the agent is a Cordis plugin. This package is that plugin.

```bash
npm i -D @nebis/dsh
```

Tier **T1**: a plugin can lose an event, a hook cannot be lost. `nebis doctor`
reports DSH as live only after it has produced a real record.

Measured on DSH 0.2.2-rc.5 (where a real turn wrote a record):

- `agent/turn-stopping` is dispatched with `{ turn: <number>, signal }` — no
  session id and no events. A listener cannot summarise a turn from it.
- `session/event` carries `(session, event)`. The record is written once per
  `turn/end`, from the events accumulated since the previous one;
  `session.header.id` is the session id, and a tool failure is `data.error` on
  `tool/result`.
- The plugin spawns the kernel with `cwd` set to `$HOME`, so records land in the
  user store whatever directory the app was started in.

The plugin never parses the session log itself: that format is zstd JSONL, not a
public contract. `alwaysRecord: true` counts clean turns too, so `N_TASKS` means
tasks rather than only failing turns. If `nebis` is not on the app's PATH (DSH's
shell is a clean one), set an absolute `command` and `commandArgs` — see the
comments in `cordis.patch.yml`. The pure summariser is covered by
`packages/cli/test/plugins.mjs` with the measured event shapes.

Optional measurements come only from `turn/end` event data. A host can supply
`billing` or `usage` with `provider`, `model`, `input` (uncached), `cacheRead`,
`cacheWrite` and `output`. All four counts must be explicit, including zeros.
For mixed models omit the breakdown. The host can also send `requestId`,
boolean `accepted` and measured `humanMinutes` independently. A measured turn
is recorded even when clean. These fields are optional extensions and may be
absent on DSH. Turn completion never implies acceptance or human time. Request
IDs and user corrections are sent to the kernel as digests.

Recording runs asynchronously with a 30-second timeout. Set `NEBIS_DEBUG=1`
to see the exit status and last stderr line when recording fails.

## Optional recall before a task

Initialize the user store with `nebis init --scope user`. Set `autoRecall: true`
in the `@nebis/dsh` plugin's `config` in `cordis.patch.yml` and reload the
profile. Omit the option or set it to `false` to keep recording without recall.

On step 1 the `agent/pre-step` middleware waits for an `enter` decision and
checks the root agent with `subagents.rootOf`. Only `source.kind: user` text
travels over stdin to the local `nebis hook --tool deepseek-harness --source plugin
--scope user` process. The task summary omits the prompt. Turn records include
the session working directory for attribution. DSH may retain the appended
`nebis-dsh` reference message and send it to its model. The adapter excludes
that message from user corrections.

Missing host support, rejected steps, no matches, errors or a 2.5-second
lookup timeout leave the decision unchanged. The middleware contract was
checked against the host code and isolated fixtures. The live turn test above
covers recording only.

## Chinese feedback

After an agent action, `错了，应该用 pnpm` and `这次你算错了` count as explicit
corrections (S2). `以后提交前都要跑 npm test` and `以后别直接改 shared DTO` count
as standing preferences. `不对称加密` and `以后再讨论这个` alone raise no signal.
The CLI and OpenCode adapter use the same rules.

## Which skills a turn read

The plugin also answers the consumption half of the loop. Two event shapes mean
a skill was read, both measured on DSH 0.2.2-rc.5: the model calling the `skill`
tool and getting a result (`tool/call` with `name: 'skill'` and a JSON
`arguments`, then a `tool/result` whose `toolCallId` is that call and which
carries no error), and the user invoking one directly (a `user/message` whose
`source.kind` is `skill-invocation`). The skill catalog is not a read, and a
call that failed loaded nothing.

At `turn/end` the plugin runs `nebis usage skill <names…> --session <id>
--any-scope` in the session's own working directory, which is where the host
looked for skills. That is the same row a person writes by hand, so `audit`,
`analytics`, `report` and `trace` need no change; a name the store does not hold
(`dsh-doc`, `graphify`…) is reported and skipped. The reads are tracked outside
the capped event window, so a skill read at the start of a long turn is not
dropped with the oldest events. Set `usage: false` to record turns without a log
of what was opened.

## The panel

The same package registers a page in the Web UI — one sidebar entry. The
page answers before it draws: a **summary card** says whether anything is waiting
for you, how long it has waited, what would block it, and — when a reflection
batch is open — what the loop needs you to run next; a **chain of stages**
splits the loop into capture / reflection / gate / consumption, each card splitting
only its own total (the four stages do not share a unit, so the chain is a chain
and not a narrowing funnel — that shape would draw a comparison the data does not
support), with a legend that names every part in the kernel's own counts; a
**memory** strip lists the claims by where they are in their life (active /
scheduled / expired / retired / rolled back / superseded — an expired claim
passed its date and nobody retired it, a retired one is a person having stopped
it, and the two are not added back together); and a **table of proposals** gives
each row the text it proposes, the verdict it would get now, the diagnostic
code, and the sentence that says what to do about it.

The answer card also says what the loop needs next, in the loop's own order and
only while each step is open: `nebis reflect` for a batch nobody has reflected
on, the proposals below when any are waiting, `nebis export --write` after a
merge made here, `nebis reflect --done` once a batch has been reflected on.
Every command names the store it acts on (`--scope user` / `--scope project`),
and a project store says which directory to run it in.

What the loop lost is written on the stage it happened to: turns a hook dropped
and never recorded, records and batch files that could not be read, proposals
merged with `--force` (and, of those, the ones the store merged by itself), and
the names of the skills nobody has read. When retention has already pruned part
of the window, “these counts are a lower bound” sits under the chain rather than
behind a fold. Each pending row also carries the confidence the kernel computed
from the proposal's evidence.

Anything the store holds can be traced, not only what is waiting: a lookup box
takes a proposal id, a skill name or a session id, and the kernel decides which it
is. A skill's chain is its live body, the copies shadowed here, every stored
version with the proposal that wrote it, and its reads; a session's is the turns
it produced, the batches they opened and the proposals that cite it. Skill names,
session ids in evidence rows and proposal ids inside a chain open the chain they
name, and a chain opened from another chain has a way back to the one that was
open last (read again, not restored). Under the table, “recent decisions” lists
what the gate decided in the window — merged, refused with its code and either
the kernel's sentence or the words of the person who refused it, or rolled back
— so a reader who comes back can see what happened to the proposal they filed.

**A team account, when one is configured.** `panel.ledger` names a file
`nebis-ledger merge --out` wrote; a separate section shows that document as it is —
window, how many reports went in, the team's records/skills/proposals, the weekly
trend and the evidence block — and says which file it read. It is never added to
the numbers above: this page's loop is one machine, and the ledger is the thing
that many machines were merged into carefully.

The refusals are grouped by the kernel's own sentence for the kind of no, with the
sentence to act on beside each code; a refusal by a person shows how many and in
whose words, not a code. The turns by tool, the history before the retained window and the
unreadable files are folded into “more”, whose button says how many were refused
when any were; the kernel version, the revision, the store path, the retention,
the watcher and the command that prints the same numbers in a terminal sit in
“technical details”, under a line that says this is one machine's data. Pending
is a backlog — it is not cleared by the window — so it is drawn on a dashed card
beside the chain rather than as a stage in it; with nothing pending, neither that
card nor the table is drawn, because the first card has already answered.

Realtime without a subscription server: the Host half watches the store with
`fs.watch` — owned by the plugin's effect, so unloading closes it — and bumps an
in-memory revision 150 ms after the last change. The browser polls
`api/nebis/revision`, whose whole answer is that integer, and refetches the
report only when it moved. The report is a kernel spawn, so an idle panel costs
one small JSON response per 1.5 s and no processes; on a 99 000-row store the
numbers behind it take 0.12 s (no pending proposals) to 0.19 s (20 of them).

On macOS, the plugin checks for new directories once 150 ms after startup to catch directory events missed during watcher initialization. The usual depth and watcher limits apply. Unloading cancels the check and closes the watchers.

The page can apply a proposal, and that is the one thing it writes. Each pending
row has **review**, **refuse** and **see where it came from**; reviewing opens the
summary first — the claim, what it changes, the evidence and which layer observed
it, the replay run a skill proposal was measured by, what would be written and
the command that will run — and only that panel has the button that merges it.
The summary repeats the verdict the row already carries, because the decision is
made here; it also shows what a memory entry would carry and the confidence the
agent declared beside the one the kernel computed, and a summary whose verdict is
a veto offers the refusal the proposal is actually waiting for. The merge stays
for a risk or replay-gate veto, which `accept` refuses while leaving the proposal
waiting; it is not offered for a target fence or a structural rule, which
`accept` settles by moving the proposal to `rejected/` with the kernel's own
sentence, nor for a proposal the kernel could not evaluate. The gate keeps its
cost, in attention rather than in the absence of a control. Refusing asks for a reason: it is stored as the human's own words for
the next reader, and the page will not write `manual` in its place. A panel that
is open when its proposal leaves the table stays where it is and says what became
of the proposal; a reason being written is kept while the reader checks where the
proposal came from.

What it applies is the kernel's own command: `proposal accept` runs the same risk
table, replay gate and hash fences the terminal does, and refuses what it
refuses. The page has no `--force`, no rollback and no bulk approve, so it cannot
bypass the gate it shows. After a merge the panel closes and the outcome moves
under the summary card, where it stays until it is dismissed: a warning the
kernel gave about that merge (“this merge cannot be rolled back”) must not vanish
with the row, and a plain result leaves the reader on the next row. A write the
kernel refused after its panel was closed is kept the same way, with the kernel's
sentence. From the
keyboard, an opened panel takes focus, Escape closes it, and focus goes back to
the control that opened it. Every value it prints comes
from `nebis report --json` / `nebis trace --json` / `nebis proposal show --json`,
so it cannot disagree with the commands, and a report that comes back in another
language is not treated as an answer.

```yaml
- id: nebis-dsh
  name: '@nebis/dsh'
  config:
    command: nebis
    commandArgs: []
    panel:
      enabled: true
      scope: user          # records land in the user store; see below
      root: null           # explicit store root, when the scope rules are not enough
      ledger: null         # absolute path to a nebis-ledger merge --out file, for the team view
      timeoutMs: 15000
```

`scope: project` reads a project store, and the Host usually starts from the home
directory — that mode needs `root` (or a Host started elsewhere) to be useful.
The page still says which directory a project command has to be run in.
Replacing an installed copy reloads the Host half only after DSH restarts; the
client half is served from the package on the next page load.

> The panel is JS both halves, with no build step: `client.js` is the browser
> module the loader asks for, `panel.js` is the Host side. Neither imports a
> `@deepseek-ai/dsh-client-*` package — controls are written here and styled with
> the `--dsw-alias-*` tokens, because a renamed upstream primitive would blank the
> slot instead of degrading.

Requires `@nebis/cli` on PATH (or an absolute `command`/`commandArgs`). It is not
a dependency; the plugin only spawns the command, it never imports the kernel.
The panel follows the same rule: it spawns `nebis report --json`, it does not
compute anything itself.

MIT. See the [main README](https://github.com/CurtisTong/nebis#readme).
