# @nebis/cli

The nebis kernel. It moves files and enforces rules — it makes no model calls,
opens no sockets, and holds no credential.

```bash
npm i -g @nebis/cli
nebis init
nebis doctor
```

## Why the kernel is inert

Reflection needs a model. Putting one inside the kernel would mean a second API
key, an unauditable spend, and an agent grading its own homework. Instead the
kernel does the boring half — capture, classify, gate, record — and the `nebis`
skill tells your agent how to do the thinking in a fresh session.

`grep -r "fetch\|http\|net" src/` returns nothing. That is a design guarantee,
not an accident.

## What it refuses to do

- write a proposal with no evidence (`evidence[]` is required)
- adopt a skill change smaller than the measured noise floor (`> 2σ`)
- let a proposal touch the risk rules themselves (`rule-tampering`)
- install a hook whose command is not on PATH
- overwrite a config file it cannot parse

## Commands

```
init                    create the store for a scope
record                  read a normalized record on stdin, queue, decide trigger
status                  resolved scopes, config, counter
doctor                  per-adapter activation state and defects
adapters --apply        plan hook wiring (dry run); --write to apply
adapters --uninstall    remove the hook entries again
propose --file <json>   submit a proposal (evidence required)
proposal list|accept|reject|rollback
skills / versions
```

MIT. See the [main README](https://github.com/CurtisTong/nebis#readme).
