# nebis

**Your agent shouldn't make the same mistake twice.**

A self-iterating loop for AI coding agents, with a gate that refuses to learn from noise.

```bash
npx nebis init && npx nebis doctor
```

Works with **Claude Code · Codex CLI · Cursor · ZCode · opencode · DeepSeek Harness**.

---

## Why another one of these

Most "self-improving agent" loops fail the same three ways, and the failure modes are well documented by now:

- **The agent grades its own homework.** Self-review is systematically optimistic. Every proposal here is produced in a *new* session, given only a condensed record — never the working context.
- **It learns from noise.** Single failures, assumed successes and model self-praise all get written to memory. Here, a proposal with no mechanical failure (`S1`) or user correction (`S2`) behind it is discarded before it is stored.
- **You can't tell whether it works.** Gains smaller than the run-to-run noise floor get reported as progress. Adoption is gated on `candidate − baseline > 2σ`, where σ comes from running the same case three times.

And one that is specific to multi-tool setups: **state forks.** Claude Code keeps its memory, Codex keeps its own, DSH keeps a third. Run a loop in three tools and you get three agents that learned three different things.

nebis refuses to live in any tool's directory. It keeps one neutral store and treats each tool as an adapter.

## How it works

```
session ends ──▶ nebis record ──▶ queue + counter
                                     │ counter reaches N_TASKS
                                     ▼
                       /nebis reflect   ← runs in a NEW session
                                     │
                                     ▼
                          proposals/pending/*.json
                                     │ low risk, and clears 2σ
                                     ▼
                       nebis proposal accept <id>
```

The kernel is **inert**: no model calls, no network, no daemon, no API key. It moves files and enforces rules. The thinking is done by the agent you already pay for, through the `nebis` skill.

That split is the whole design. It makes the kernel auditable (~1300 lines, `grep -r "fetch\|http" src/` is empty), costs the user nothing extra, and satisfies "the author must not review its own work" by construction.

## Packages

The plugins ship separately, so a lagging plugin can never hold back a kernel release.

| Package | What it is |
|---|---|
| `nebis` | metapackage so `npx nebis` resolves — pins a compatible kernel |
| `@nebis/cli` | the kernel — 10 commands, zero dependencies |
| `@nebis/skill` | the `nebis` skill, distributed through the Agent Skills ecosystem |
| `@nebis/dsh` | DeepSeek Harness Cordis plugin |
| `@nebis/opencode` | opencode plugin |

All five share one version until 1.0. Plugins are installed independently and
never import the kernel — they only spawn the `nebis` command, so a lagging
plugin cannot drag the kernel's release cadence.

External adapters are discovered at runtime from `nebis-adapter.json` manifests in `node_modules`. Third-party adapters work the same way — that is the point of the manifest.

## Install

```bash
# project scope (recommended): state travels with the repo, shared with the team
npx nebis init

# user scope: state follows you across repos
npx nebis init --scope user

# plugins for tools with no hooks surface
npm i -D @nebis/dsh @nebis/opencode
```

Then wire the hooks — **dry run first, always**:

```bash
npx nebis adapters --apply          # show what would change, write nothing
npx nebis adapters --apply --write  # write it, leaving a .bak beside each file
npx nebis adapters --uninstall      # take it back out again
```

`--apply` writes to the **user** scope by default, because a hook is a personal
tool preference, not a project asset — defaulting to the project scope would
edit a config that gets committed and forced on the rest of the team. Use
`--scope project` when you do want it shared with the repo.

Wiring also **refuses** when `nebis` is not on your `PATH`: a hook whose command
cannot be found never fires, and installing one would manufacture exactly the
silent failure this tool exists to catch. Install it globally, or pass
`--command` with an explicit path.

Then check what is actually wired:

```bash
npx nebis adapters       # what each tool can honestly do
npx nebis doctor         # what is actually wired on this machine
```

`--apply` is additive and idempotent: an existing `nebis record` entry is left
alone, unrelated keys in the same file are preserved, and a config that is not
valid JSON is refused rather than rewritten. `--write` always leaves a
`<file>.nebis-<timestamp>.bak` backup beside the original.

If `nebis` is not on your `PATH`, hooks will fail silently every time. `doctor`
reports this explicitly — it is the first thing it tells you.

`doctor` distinguishes states that are easy to confuse:

| Status | Meaning |
|---|---|
| `absent` | no hook configured |
| `present-but-unconfigured` | the tool is installed, the hook is not |
| `plugin-not-installed` | the adapter package could be installed and isn't |
| `plugin-installed-unconfigured` | adapter present, plugin not registered |
| **`configured-never-triggered`** | a hook is declared but has produced zero records — **a defect, not a success** |

That last row is the one that matters. A Codex hook stays silent until you trust it via `/hooks`; Cursor hooks fail open. Both look installed and do nothing.

## Capability tiers

Not all six tools can do the same thing, and pretending otherwise is how products lie.

| Tool | Tier | Why |
|---|---|---|
| Claude Code | **T0** | full hooks; `Stop` exit 2 can continue |
| Codex CLI | **T0** | full hooks; `decision:"block"` can continue |
| Cursor | **T0** | full hooks; `followup_message` (loop limit 5). *Config schema unverified — no Cursor install was available to diff against* |
| ZCode | **T0\*** | no `SessionEnd` — per-turn only |
| opencode | **T1** | no end-of-turn hook; plugin on `session.idle` |
| DeepSeek Harness | **T1** | no hooks file; Cordis plugin on `agent/turn-stopping` |

The `@nebis/dsh` and `@nebis/opencode` plugins exist to close that gap, but the tiers stay honest: a plugin can lose an event, a hook cannot be lost.

## Scopes

| Scope | Root | Use for |
|---|---|---|
| project | `<repo>/.nebis` | anything true of this repo — committed, team-shared |
| user | `~/.nebis` | anything true of you across repos |
| builtin | shipped with the package | defaults |

Read order: project → user → builtin. Writes default to project.

**Promotion to user scope is mechanical, not a judgement call**: the same claim observed in two or more distinct projects has earned it. "Which scope does this belong to?" is exactly the kind of question a model answers at chance level, so it is counted, not asked.

## What never changes without a human

| Change | Risk | Handling |
|---|---|---|
| add a memory entry | low | auto-merge allowed, T+7 rollback |
| add a skill (2σ clear) | low | auto-merge allowed |
| amend memory or skill | high | human review |
| retire anything | high | human review |
| **any preset or prompt change** | high | human review, replay required |
| **the risk rules themselves** | forbidden | rejected on sight |

Rules live in `src/risk.mjs` and `skills/nebis/references/risk-rules.md`. No agent can edit its own gate.

## Commands

```
init                    create the store for a scope
record                  read a normalized record on stdin, queue, decide trigger
status                  resolved scopes, config, counter
doctor                  per-adapter activation state and defects
adapters                capability tiers and package versions
propose --file <json>   submit a proposal (evidence required)
proposal list|accept|reject|rollback
skills                  skills across scopes
versions <skill>        stored versions
```

## Design notes

- **Zero network. Zero model calls.** The kernel never holds a credential.
- **Plain files only.** No database, no daemon. If it is not in `.nebis/`, it is not state.
- **Every write is hash-fenced** and leaves a restorable prior version under `versions/`.
- **No `postinstall` script.** Wiring is an explicit command you run after reading what it will do.
- **Uninstall restores the prior config.** Unwiring removes only the entries carrying the `nebis record` marker; containers it did not create are left alone.

## License

MIT. See [LICENSE](./LICENSE).
