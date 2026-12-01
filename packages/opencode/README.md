# @nebis/opencode

opencode adapter for nebis.

opencode exposes no end-of-turn hook. The nearest thing is the `session.idle`
event, so this adapter listens for it and emits one record per idle session.

```bash
npm i -D @nebis/opencode
```

Then reference it from `.opencode/plugin/nebis.js` or install it into
`~/.config/opencode/plugin/`.

Tier **T1**: no end-of-turn hook exists, so reflection is triggered by the
idle event or by an external scheduler.

**It never blocks a session.** A broken adapter degrades to "no record": 30
second timeout, then SIGKILL.

Requires `@nebis/cli` on PATH. It is not a dependency — the plugin only spawns
the command, it never imports the kernel.

MIT. See the [main README](https://github.com/CurtisTong/nebis#readme).
