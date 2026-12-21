# @nebis/cli

**English** | [简体中文](README.zh-CN.md)

`@nebis/cli` is the local command-line kernel for nebis. It captures session signals, validates proposals, and generates reports without model calls, network connections, or credentials.

Requires **Node.js 20+**. Install globally and run the isolated demo:

```bash
npm i -g @nebis/cli
nebis --version
nebis demo --locale en
```

| Goal | Start here |
|---|---|
| Connect or remove a host | [Core workflows](#core-workflows) · [Install by host](../../README.md#install) |
| Review daily tasks & feedback | `nebis today`, `nebis feedback --pending` |
| Investigate failures & recall | `nebis gaps`, `nebis recall`, `nebis health` |
| Check flags & full command list | [Commands](#commands) · `nebis --help` |
| Architecture, trust, & config keys | [Main README](../../README.md) |

## Why the kernel is inert

Reflection requires a model; keeping models out of the kernel prevents hidden API spend and self-grading loops. The kernel handles capture, gating, and file state; the `nebis` skill guides an agent in a fresh session.

## What it refuses to do

- Accept a proposal without `evidence[]`, or accept a skill change without a matching `replay.runId` and `candidateHash === sha256(patch.after)`.
- Score a `number` replay card whose command exited non-zero (`command-failed`) or trust agent-typed σ over measured replay variance.
- Modify risk rules (`rule-tampering`), write to `--scope team`, or overwrite a skill/memory whose `baseHash` changed (even with `--force`).
- Publish unmerged proposals, private projects, path-leaking bodies, or user-scope claims without a project of origin.
- Install hooks whose binary is missing on `PATH`, overwrite real skill directories on export, or treat corrupt files as empty state.

## Core workflows

- **Host setup & removal**: Preview with `nebis setup --tool zcode` (or `claude-code` / `codex`), apply with `--write`, and verify after one session with `nebis doctor --json` and `nebis status`. Preview removal with `nebis setup --tool zcode --uninstall`.
- **Daily reviews & usage sync**: Run `nebis today` or `nebis feedback --pending`, copy the preview command (`nebis feedback --scope project --task <id> --review-token <hash> --accepted`), and add `--write` after checking. Use `nebis sync --tool zcode --db <file>` (preview first) to import missing ZCode usage metadata.
- **Recall, gaps & conflicts**: Search with `nebis recall "keywords"`, preview auto-recall with `nebis recall --preview --task-type bugfix -- "query"`, find repeated signals via `nebis gaps --days 30`, check `nebis conflicts` / `nebis improve`, and govern versions with `nebis knowledge inspect` / `nebis knowledge govern`.
- **Experiments, costs & evaluations**: Run 14–30 day recall studies via `nebis experiment plan|start|report`, estimate costs with `nebis cost` / `nebis roi` / `nebis daily` / `nebis weekly`, and validate paired evaluation folders with `nebis preflight`, `nebis impact`, `nebis lessons`, `nebis ranking`, and `nebis pilot`.

## Commands

Config precedence: `builtin/defaults.json` < `~/.nebis/config.json` < `<repo>/.nebis/config.json`. Run `nebis --help` for all flags.

> The `eval` group is frozen in 0.7.x. Its legacy top-level command names still work and stay 100% compatible, but a non-`--json` call prints a one-line deprecation notice to stderr and points to `nebis eval <cmd>`; prefer the group form. `reflection-usage` is frozen and planned for `@nebis/dsh`.

```
init                    create the store for a scope
hook --tool <id>        translate a native tool hook payload and queue it
record                  read a normalized record on stdin, queue, decide trigger
setup [--tool <id>]      preview host wiring and local versions, add --write to apply
setup --uninstall [--tool <id>] [--write]  preview or remove managed hooks
demo                     try the full workflow in a temporary store
sync --tool zcode --db <file> [--session <id>] [--days 7] [--write]  preview or merge project usage
tasks [--days 7] [--prices prices.json]  inspect task boundaries, usage and acceptance
today                     review daily work, pending reviews and experiment progress
today --review            interactively review the featured pending task (terminal only)
knowledge [--days <n>]    review guidance versions, recurring issues and skill changes
feedback --pending [--sample <percent>]  list tasks awaiting review
feedback [--task <id>] --accepted|--rejected|--corrected [--write]  preview or record one verdict or correction
feedback --task <id> --review-token <hash> --skip [--write]  skip this snapshot
feedback --task <id> --review-token <hash> --displayed --write  host confirms a sampled card was visible
experiment plan|start|stop|report [--days 14..30]  study project recall, add --write to start or stop
cost [--days 7] [--prices prices.json]  estimate observed costs by currency
cost --examples          print a local price table template
roi [--days 30] [--file pairs.json] [--prices prices.json]  review coverage, net savings and sensitivity
daily [--prices prices.json] [--impact pairs.json]  report the last 24 hours
weekly [--prices prices.json] [--impact pairs.json]  report the last seven days
stale [--file baseline.json] [--days 30]  flag guidance for review
pilot --file <path>      compare weekly strategy pairs, --examples prints a manifest
knowledge inspect        inspect local version IDs supplied on stdin
knowledge govern         preview a governance decision, confirm with reviewToken and --write
corrections             review repeated corrections and follow-up tasks
corrections review      preview a decision from stdin, add reviewToken and --write to save
patterns [--days 30]     find possible causes across sessions
compare --file compare.json [--write]  prepare a replay card without running it
recall --preview --task-type <type> -- <text…>  preview automatic context and limits
preflight --file <path>  check dispatch folders and acceptance hashes, --examples shows input
ranking [--task-type <type>] [--file <path> [--prices prices.json]]  preview weights, add --write to save
conflicts                find incompatible rules and source locations
improve [skill]          draft improvements for repeated post-read signals
improve --skill <name> --draft  show evidence and regression checks
lessons --file <path>    extract review drafts from controlled behavior checks
insights --html [--projects dir1,dir2] [--prices prices.json]  render the dashboard, add --write to save
recall <text…>          search local memory and skill descriptions (default 3 hits)
gaps                    find repeated signals across sessions (default 30 days)
health                  prioritize skills for review (default 30 days)
impact --examples       print editable paired task data as JSON
effects                 exposure, matched reads and later S1/S2 per knowledge version
insights                gaps, skill health, knowledge effects and paired costs in one view
ui [--write]            summarize or save the offline AI asset library page (--html, --examples)
add <text…>             record a rule or skill (--skill), accept and export it (--draft, --no-export)
import [--file <path>]  import JSON/text notes or chat snippets (--draft, --write)
mcp [--list|--examples] run the stdio MCP server (recall, capture, list_assets)
asset <cmd>             command group: skills, knowledge, proposals, replay, quality checks
eval <cmd>              command group: experiments, ROI, cost, feedback, reports (frozen)
remote <cmd>            command group: provider, publish, pull, promote
ops <cmd>               command group: init, adapters, doctor, gc, audit, schedule, hooks
impact --file <path>    compare quality and costs after review overhead
recurrence <id>         compare matching failures and corrections around a merge
outcomes                compare observed sessions in two windows (default 7 days each)
reflect --compact       show learnable records once and summarize the batch
reflection-usage        record DSH reflection usage from stdin for the selected store
reflect-submit          file memory additions from stdin and close the matching batch
reflect                 show the durable reflection batch (creates one if due)
reflect --done          close the open batch as consumed
reflect --cancel        discard the open batch
replay                  list replay tasks and recorded runs
replay run <task>       execute baseline/candidate and record a run
replay show <run>       show a recorded run
replay --examples       print starter task cards (never writes them)
status                  resolved scopes, config, counter, reflection batch
doctor                  per-adapter activation state and defects
adapters                capability tiers and package versions
adapters --apply        plan hook/plugin wiring (dry run); --write to apply
adapters --uninstall    remove the hook entries again
export                  plan skill/memory export (dry run)
export --write          symlink store skills + generate nebis-memory
export --uninstall      remove the exported symlinks again
promote --projects <a,b>  promote claims seen in >=2 project stores
gc                      plan history retention (dry run)
gc --write              remove old queue/versions/replay/batches/reports
usage [kind] <name>     record that a skill/memory/proposal was read
usage skill <name…> --any-scope  record skill reads in whichever store holds each skill
audit                   report merged items past the T+7 window without usage
audit --rollback        roll back stale merged items explicitly
analytics               what the loop produced: records, batches, proposals, skill reads, replay
report                  the loop as one funnel, and refusals grouped by the kind of no
trace <id|skill|session>  one chain: observation -> proposal -> merge -> reads
explain <code|proposal>  what one refusal means, or why one proposal is not moving
schedule                print the external daily/weekly/audit scheduler plan
schedule --emit cron    print a crontab block to stdout (--emit launchd --job <id> for a plist)
propose --file <json>   submit a proposal (evidence required)
proposal list           pending, merged, rejected and rolled-back proposals
proposal show <id>      full proposal for review
proposal accept|reject|rollback
skills                  list skills across scopes
skills audit|overlap|optimize [--dir <path>]  inspect skills and suggest changes without writing
versions <skill>        list stored versions
versions <skill> --restore <hash>  restore a stored version
versions <skill> --show <hash>     print a stored version's body without applying it
provider list           the configured remote provider and whether this machine can write
provider doctor [custom]  provider prerequisites; read-only, never installs
publish plan            eligible work: kind, hash, slug, policy, risk
publish <id>            plan one approved proposal; nothing is written
publish <id> --write    publish through the configured provider, then verify by query
publish all [--write]   every eligible item that is not published yet (never overrides)
publish status [--verify]  local publish jobs; --verify re-reads the team brain
publish retry [--all]   retry jobs whose failure was believed temporary
publish withdraw <id>   mark a page for removal; the platform has no delete path
pull [text…]            read the team brain: excerpts for a query, or --list for recent pages
```

Exit codes: `0` success, `1` runtime error, `2` bad invocation, `3` rule refusal, `4` duplicate or settled proposal, `5` partial failure.

Remote provider: there is no built-in backend. Set `NEBIS_REMOTE_PROVIDER` (environment) or `REMOTE_PROVIDER` (config) to an executable that speaks the `remote-provider/v1` stdin/stdout JSON protocol (`packages/skill/skills/nebis/references/team-provider.md`). Without one, `pull`, `publish all --write`, `publish <id> --write`, `remote provider doctor` and `remote provider list` explain that no remote provider is configured; `publish plan` and `publish status` stay local and report `provider: null`. The former built-in gbrain adapter is the separate package [@nebis/provider-gbrain](../../packages/provider-gbrain/README.md), configured like any other provider.

Adapter discovery: `adapters.mjs` and discovered `nebis-adapter.json` manifests are the single registry for host capabilities, protected paths, `exportTargets` (relative segments under the project root / home; `..` and absolute targets are ignored) and `translator` (`claude`, `zcode` or `generic`; missing/unknown uses `generic`). `NEBIS_ADAPTER_PATHS` adds path-delimiter-separated `node_modules` roots declared by the host (the DSH plugin supplies its profile's `node_modules`); `NEBIS_ADAPTERS` is the higher-priority deliberate override.

## Seeing the loop, `--force`, and team publishing

- **Funnel & tracing**: `nebis analytics` measures volume (`--days 1..3650`), `nebis report` renders the four-stage funnel (`--write` saves standalone HTML under `reports/`), and `nebis trace <ref>` follows one proposal, skill, or session end to end. Use `--locale en|zh` to override output language while keeping refusal codes stable.
- **What `--force` bypasses**: Overrides risk classification and the replay gate (recorded as `forced: true`), but **never** bypasses `baseHash` fences, `rule-tampering` on protected paths, `>256 KiB` / invalid-frontmatter refusals, or `second-control-layer` checks.
- **Team brain (`pull` & `publish all`)**: `nebis pull` reads team brain chunks read-only without importing them into `.nebis/`. `nebis publish all --write` publishes eligible unverified items under per-job locks without overwriting conflicts (`0` verified, `1` retryable, `3` needs review).
- **Recording reads (`usage`)**: Use `nebis usage skill <names…> --any-scope` to record reads in whichever scope holds each skill; adapters pass `--tool` and `--source plugin` (`--source native-hook` is reserved for `nebis hook`).

MIT. See [the main README](../../README.md).
