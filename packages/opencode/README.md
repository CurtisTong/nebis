# @nebis/opencode

**English** | [简体中文](README.zh-CN.md)

opencode adapter for nebis.

opencode exposes no blocking end-of-turn hook. A turn ends with
`session.execution.succeeded`, `.failed`, or `.interrupted`, and an interactive
session then goes `session.idle`; this adapter subscribes to all of them, dedupes
per turn, and emits one record per turn — including clean ones — so `N_TASKS`
counts tasks. A headless `opencode run` emits only the execution lifecycle, which
is why `session.idle` alone was not enough.

Assistant messages carry `tokens`, so the record's `tokens.in` / `tokens.out`
are real for this adapter — `nebis status` adds them up.

One default export serves both plugin APIs. On opencode 2.x it is
`{ id: "nebis", setup }`: `setup` subscribes with
`event.subscribe({ types: [...] })` to the turn boundaries (payload at
`data.sessionID`) and reads messages with `session.context({ sessionID })`,
whose records are flat — a user message is `{ type: "user", text }` and an
assistant message is `{ type: "assistant", content, tokens }`. On opencode 1.x it
also provides `server()`, which returns the old `event` hook and reads
`session.messages({ path: { id } })` → `{ data: [{ info, parts }] }`; that path
is kept for compatibility but is not re-measured against a 1.x host. Both
message shapes are accepted. A failing bash call is `status: "completed"` with
`metadata.exit`, so a non-zero exit is what raises S1 (`status: "error"` means
the tool was thrown or denied). `NEBIS_CMD` / `NEBIS_CMD_ARGS` override the
command if the kernel is not on PATH. The pure summariser is covered by
`packages/cli/test/plugins.mjs`.

```bash
npm i -D @nebis/opencode
```

Then reference it from `.opencode/plugin/nebis.js` or install it into
`~/.config/opencode/plugin/`.

Tier **T1**: no end-of-turn hook exists, so reflection is triggered by the
idle event or by an external scheduler.

**It never blocks a session.** A broken adapter degrades to "no record": 30
second timeout, then SIGKILL. That silence has a cost: a misconfigured install
(`nebis` off PATH, a read-only store) records nothing and says nothing. Set
`NEBIS_DEBUG=1` to get one stderr line per failure, carrying the child's exit
status and its last stderr line.

Requires `@nebis/cli` on PATH. It is not a dependency; the plugin only spawns
the command, it never imports the kernel.

MIT. See the [main README](https://github.com/CurtisTong/nebis#readme).
