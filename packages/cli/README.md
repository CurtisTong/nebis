# @nebis/cli

**English** | [简体中文](README.zh-CN.md)

The nebis kernel. It moves files and enforces rules; it makes no model calls,
opens no sockets and holds no credential.

```bash
npm i -g @nebis/cli
nebis init
nebis doctor
```

## Why the kernel is inert

Reflection needs a model. Putting one inside the kernel would mean a second API
key, an unauditable spend and an agent grading its own work. The kernel handles
capture, classification, gating and recording; the `nebis` skill tells the agent
how to think in a fresh session.

`grep -rE "fetch\(|node:https?>|node:net|node:tls|https?://" src/` returns nothing outside
Apple's plist DTD URL, which `schedule --emit launchd` prints as an XML header.

## What it refuses to do

- write a proposal with no evidence (`evidence[]` is required)
- adopt a skill change without a kernel-written replay run (`replay.runId`)
- adopt a run whose candidate hash is not `sha256(patch.after)` (`candidateHash`)
- score a number printed by a command that exited non-zero (`command-failed`)
- trust a σ an agent typed into a proposal instead of measured with `nebis replay`
- let a proposal touch the risk rules themselves (`rule-tampering`)
- write to the team knowledge level (`--scope team`; that source is read-only)
- publish anything that is not a merged proposal, a private project, a personal
  claim with no project of origin, or a body that names a local path
- install a hook whose command is not on PATH
- write a proposal id or skill name outside the store
- drop a reflection window when nobody shows up (it stays in `batch.json`)
- overwrite a real skill directory during export (conflict, not copy)
- accept an `add` over an existing skill, or an amend whose `baseHash` changed
- amend/retire memory without a `memoryId` and a matching `baseHash`
- treat a corrupt counter/batch/proposal as an empty store

## Commands

```
init                    create the store for a scope
hook --tool <id>        translate a native tool hook payload and queue it
record                  read a normalized record on stdin, queue, decide trigger
reflect                 show the durable reflection batch (creates one if due)
reflect --done          close the batch after the proposals are written
reflect --cancel        discard the open batch
status                  resolved scopes, config, counter, reflection batch
doctor                  per-adapter activation state and defects
adapters --apply        plan hook/plugin wiring (dry run); --write to apply
adapters --uninstall    remove the hook entries again
export                  plan skill/memory export (dry run)
export --write          symlink store skills + generate nebis-memory
export --uninstall      remove the exported symlinks again
replay                  list replay tasks and recorded runs
replay run <task>       execute baseline/candidate and record a run
replay show <run>       show a recorded run
replay --examples       print starter task cards (never writes them)
promote --projects <a,b>  promote claims seen in >=2 project stores
gc                      plan history retention (dry run); --write to prune
usage [kind] <name>     record that a skill/memory/proposal was read
audit                   report merged items past the T+7 window without usage
audit --rollback        roll back stale merged items explicitly
analytics               what the loop produced: records, batches, proposals, skill reads, replay
schedule                print the external daily/weekly/audit scheduler plan
schedule --emit cron    print a crontab block to stdout (--emit launchd --job <id> for a plist)
propose --file <json>   submit a proposal (evidence required)
proposal list           pending, merged, rejected and rolled-back proposals
proposal show <id>      full proposal for review
proposal accept|reject|rollback
skills                  list skills across scopes
versions <skill>        list stored versions
versions <skill> --restore <hash>  restore a stored version
versions <skill> --show <hash>     print a stored version's body without applying it
provider list           knowledge providers and whether this machine can write
provider doctor [gbrain]  publish prerequisites; read-only, never installs
publish plan            eligible work with kind, hash, slug, policy and reasons
publish <id>            plan one approved proposal; nothing is written
publish <id> --write    publish through the team wrapper, then verify by query
publish status [--verify]  local publish jobs; --verify re-reads the team brain
publish retry [--all]   retry jobs whose failure was believed temporary
publish withdraw <id>   mark a page for removal; the platform has no delete path
```

Config is resolved `builtin/defaults.json` < `~/.nebis/config.json` <
`<repo>/.nebis/config.json`; `N_TASKS`, `MIN_CONFIDENCE`, `SIGMA_MULTIPLIER`,
`MAX_PROPOSALS_PER_BATCH`, `MAX_SKILLS` and `AUTO_MERGE_MEMORY_ADD` (false by
default) are enforced. `schedule --emit` prints a unit and never installs one.

`--force` overrides the risk classification and the replay gate. It does **not**
override:

- a hash fence — `baseHash` after a human edited the body, or an `add` whose target
  now exists;
- `rule-tampering` — matched on the proposal's *target path* (`risk-rules.md`,
  `config.json`, `defaults.json`, `risk.mjs`, `cordis.patch.yml`), not on skill
  text, so a skill that documents `config.json` is not editing it;
- a structural refusal — a body over 256 KiB, with unusable frontmatter, or one
  that carries a `second-control-layer` (instructions addressed to its own
  reviewer, a pre-approval claim, or a quoted policy that pre-approves the change);
  these are format/shape rules, not judgement calls, so `--force` does not apply.

The merged proposal records `forced: true` and the `risk:`/`gate:` reasons it
overrode. `nebis --help` lists every command and option.

MIT. See the [main README](https://github.com/CurtisTong/nebis#readme).
