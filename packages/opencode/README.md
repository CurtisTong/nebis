# @nebis/opencode

**English** | [简体中文](README.zh-CN.md)

opencode adapter for nebis.

opencode exposes no blocking end-of-turn hook. A turn ends with
`session.execution.succeeded`, `.failed`, or `.interrupted`, and an interactive
session then goes `session.idle`; this adapter subscribes to all of them, dedupes
per turn, and emits one record per turn — including clean ones — so `N_TASKS`
counts tasks. A headless `opencode run` emits only the execution lifecycle, which
is why `session.idle` alone was not enough.

OpenCode 2.x returns cumulative context. The adapter keeps a per-session message
boundary in memory and counts only new tool failures, user corrections and
assistant `tokens.in` / `tokens.out`. A correction at the start of a later turn
still counts if the assistant acted earlier. On first observation or when the
boundary is lost, the adapter starts at the latest user request it can identify.

For billing, each assistant message must supply `providerID`, `modelID` and
`tokens` with `input` (uncached), `cache.read`, `cache.write` and `output`.
The adapter reads these fields from `info` on 1.x and the message on 2.x.
It omits `billing` for mixed providers or models and for missing counters.
A repeated request or message ID counts once within a turn. A single request
with an explicit request ID also gets a SHA-256 digest. Correction references
contain a category and digest. Finishing a turn supplies neither user acceptance
nor human time. The kernel sums `usageKind: "turn"` measurements, including 2.x token deltas without a full bill. On 1.x, token-only records still represent cumulative snapshots.

An execution failure records `failed` and an interruption records `aborted`,
even if context is unavailable. Otherwise a tool failure gives `partial` and
missing, unreadable or empty messages give `unknown`. The 1.x idle hook keeps
its original full-session summary and also reports unreadable context as `unknown`.

The CLI and both plugins classify `错了，应该用 pnpm` as an explicit correction
and `以后提交前都要跑 npm test` as a standing preference. `不对称加密` and
`以后再讨论这个` alone raise no signal.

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

Recording has a 30-second timeout. Set `NEBIS_DEBUG=1` to see the exit status
and last stderr line when recording fails.

## Optional recall on OpenCode 1.x

Run `nebis init` in the project. Start OpenCode with
`NEBIS_OPENCODE_AUTO_RECALL=1 opencode` or set the plugin option
`autoRecall: true`. An explicit `false` overrides the environment variable.
Omit both settings to keep recall off. OpenCode 2.x continues to record only.
Its event subscription has no confirmed way to add context before a request.

The 1.x plugin matches `chat.message` to `experimental.chat.messages.transform`
by session and message ID. For a main session in the same directory, it sends
only new user text to the local `nebis hook --tool opencode --source plugin`
process over stdin. The task summary omits the prompt. Matches are appended
as synthetic reference text to the model request and may reach the host model.
The plugin leaves stored messages alone. Unsupported hosts, errors, no matches
or a 2.5-second lookup timeout leave the request unchanged. This path was
checked against the 1.18.23 runtime code and isolated fixtures.

Requires `@nebis/cli` on PATH. It is not a dependency; the plugin only spawns
the command, it never imports the kernel.

MIT. See the [main README](https://github.com/CurtisTong/nebis#readme).

Explicit corrections with temporary qualifiers use a `temporary#` digest. `nebis corrections --json` excludes them from lasting suggestions.
