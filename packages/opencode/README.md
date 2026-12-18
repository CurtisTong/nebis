# @nebis/opencode

**English** | [简体中文](README.zh-CN.md)

opencode adapter for nebis (**Tier T1**). Spawns `@nebis/cli` on `PATH` (override with `NEBIS_CMD` / `NEBIS_CMD_ARGS`); never imports the kernel.

## Install

```bash
npm i -D @nebis/opencode
```

Or wire automatically from your project root via `nebis adapters --apply --tool opencode --write` (writes `.opencode/plugin/nebis.js` or `~/.config/opencode/plugin/nebis.js`). Recording times out at 30 s; set `NEBIS_DEBUG=1` to inspect failures.

## How it works

- **Turn lifecycle**: Subscribes to `session.execution.succeeded`, `.failed`, `.interrupted`, and `session.idle`, deduplicating per turn and emitting one record per turn (including clean turns).
- **2.x vs 1.x API**: Supports both opencode 2.x (`{ id: "nebis", setup }`, `event.subscribe`, `session.context`, per-turn message deltas) and legacy 1.x (`server()`, `session.messages`).
- **Signals & billing**: Non-zero bash exit (`status: "completed"` with `metadata.exit`) raises S1; user corrections following assistant action raise S2 (`错了，应该用 pnpm` = explicit, `以后提交前都要跑 npm test` = preference; temporary qualifiers use a `temporary#` digest). Emits per-turn `billing` when `providerID`, `modelID`, and all four token counters are present for one route.

## Optional recall on OpenCode 1.x

Run `nebis init` in your project and enable either `NEBIS_OPENCODE_AUTO_RECALL=1` or plugin option `autoRecall: true` (`false` overrides env). Sends only new user text to `nebis hook` (2.5 s timeout) and appends matches as synthetic context without modifying stored messages. OpenCode 2.x records turns only.

MIT. See [the main README](../../README.md).
