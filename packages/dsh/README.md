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

**It never blocks a turn.** A broken adapter degrades to "no record", never to
"the user's turn hangs": 30 second timeout, then SIGKILL. That silence has a
cost: a misconfigured install (`nebis` off PATH, a read-only store, a wrong
`command`) records nothing and says nothing. Set `NEBIS_DEBUG=1` to get one
stderr line per failure, carrying the child's exit status and its last stderr
line.

## The panel

The same package registers a page in the Web UI — one sidebar entry. The
page answers before it draws: a **summary card** says whether anything is waiting
for you, how long it has waited, and what would block it; a **chain of stages**
splits the loop into capture / reflection / gate / consumption, each card splitting
only its own total (the four stages do not share a unit, so the chain is a chain
and not a narrowing funnel — that shape would draw a comparison the data does not
support); and a **table of proposals** gives each row the text it proposes, the
verdict it would get now, the diagnostic code, and the sentence that says what to
do about it — opening one row opens its chain right underneath it.

The refusals, the history before the retained window, the coverage and the
unreadable files are folded into “more”; the kernel version, the revision, the
store path and the retention sit in “technical details”, under a line that says
this is one machine's data. Pending is a backlog — it is not cleared by the
window — so it is drawn on a dashed card beside the chain rather than as a stage
in it.

Realtime without a subscription server: the Host half watches the store with
`fs.watch` — owned by the plugin's effect, so unloading closes it — and bumps an
in-memory revision 150 ms after the last change. The browser polls
`api/nebis/revision`, whose whole answer is that integer, and refetches the
report only when it moved. The report is a kernel spawn, so an idle panel costs
one small JSON response per 1.5 s and no processes; on a 99 000-row store the
numbers behind it take 0.12 s (no pending proposals) to 0.19 s (20 of them).

The page can apply a proposal, and that is the one thing it writes. Each pending
row has **approve** and **refuse**; approving opens the summary first — the claim,
what it changes, the evidence behind it, the body that would be written and the
command that will run — and only that panel has the button that merges it. The
gate keeps its cost, in attention rather than in the absence of a control.

What it applies is the kernel's own command: `proposal accept` runs the same risk
table, replay gate and hash fences the terminal does, and refuses what it
refuses. The page has no `--force`, no rollback and no bulk approve, so it cannot
bypass the gate it shows. Every value it prints comes from `nebis report --json`
/ `nebis trace --json` / `nebis proposal show --json`, so it cannot disagree with
the commands.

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
      timeoutMs: 15000
```

`scope: project` reads a project store, and the Host usually starts from the home
directory — that mode needs `root` (or a Host started elsewhere) to be useful.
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
