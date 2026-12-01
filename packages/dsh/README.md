# @nebis/dsh

DeepSeek Harness adapter for nebis.

DSH has no `hooks.json` surface, so the only way to observe the end of a turn
from outside the agent is a Cordis plugin. This package is that plugin.

```bash
npm i -D @nebis/dsh
```

Tier **T1**: a plugin can lose an event, a hook cannot be lost. `nebis doctor`
reports DSH as live only after it has produced a real record.

The plugin summarises a finished turn into the normalized record shape and
hands it to the kernel on stdin. It never parses the session log itself: that
format is not a public contract. `alwaysRecord: true` counts clean turns too, so
`N_TASKS` means tasks rather than only failing turns. If node is not on the
app's PATH, set `command` to the node binary and `commandArgs` to the kernel
path. The pure summariser is covered by `packages/cli/test/plugins.mjs`.

**It never blocks a turn.** A broken adapter degrades to "no record", never to
"the user's turn hangs": 30 second timeout, then SIGKILL.

Requires `@nebis/cli` on PATH. It is not a dependency; the plugin only spawns
the command, it never imports the kernel.

MIT. See the [main README](https://github.com/CurtisTong/nebis#readme).
