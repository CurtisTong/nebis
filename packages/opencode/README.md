# @nebis/opencode

**English** | [简体中文](README.zh-CN.md)

opencode adapter for nebis.

opencode exposes no end-of-turn hook. The nearest thing is the `session.idle`
event, so this adapter listens for it and emits one record per idle session,
including clean ones, so `N_TASKS` counts tasks.

Assistant messages carry `info.tokens`, so the record's `tokens.in` / `tokens.out`
are real for this adapter — `nebis status` adds them up.

Verified against opencode 1.19.6. Three host facts the adapter depends on:
`Plugin` is async and returns `Hooks`; `session.messages({ path: { id } })`
returns `{ data: [{ info, parts }] }`; and a failing bash call is
`status: "completed"` with `metadata.exit`, so a non-zero exit is what raises S1
(`status: "error"` means the tool was thrown or denied). `NEBIS_CMD` / `NEBIS_CMD_ARGS`
override the command if the kernel is not on PATH. The pure summariser is
covered by `packages/cli/test/plugins.mjs`.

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
