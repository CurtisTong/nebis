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

Requires `@nebis/cli` on PATH (or an absolute `command`/`commandArgs`). It is not
a dependency; the plugin only spawns the command, it never imports the kernel.

MIT. See the [main README](https://github.com/CurtisTong/nebis#readme).
