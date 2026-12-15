# @nebis/cli

**English** | [简体中文](README.zh-CN.md)

`@nebis/cli` is the local command-line kernel for nebis. It captures session signals, validates proposals and generates reports. It makes no model calls, opens no network connections and holds no credentials.

Use Node.js 20 or newer. Install the npm release and verify capture, reflection and replay in a temporary directory. The demo cleans up when it finishes.

```bash
npm i -g @nebis/cli
nebis --version
nebis demo --locale en
```

| Goal | Start here |
|---|---|
| Connect a host | [Setup and review](#setup-transfer-and-review) · [Install by host](../../README.md#install) |
| Investigate repeated corrections | [Check failures and skill reads](#investigate-repeated-signals-and-measure-costs) · [Track recurrence](#automatic-recall-and-recurring-errors) |
| Interpret costs and savings | [Offline reports](#offline-reports-and-task-costs) · [Ranking](#ranking-and-local-reports) |
| Check flags or investigate proposals | [Commands](#commands) · [Reports and tracing](#seeing-the-loop) |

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

## Setup, transfer and review

`setup` targets the current project by default. For Claude Code, replace `zcode` with `claude-code`. Omit `--tool` only when exactly one supported host is detected. Use `--scope user` for personal wiring.

1. Preview with `nebis setup --tool zcode --json`. Check the configuration path and hook command, then review what the selected model may receive.
2. After review, run `nebis setup --tool zcode --write` to initialize storage, configure hooks and verify files. Check permissions in the host. Setup never grants trust.
3. Complete a real session, rerun the preview and check that `activity.lastSeenAt` advanced. Use `nebis doctor --json` to inspect host records and `nebis status --locale en` to check scope and reflection progress.

After moving or upgrading the CLI, preview and reapply to repair missing events and outdated paths. Version checks read local package metadata without downloading upgrades. Disabled, invalid or unsafe configurations exit 3.

Setup backs up existing configurations before changing them. Backups may contain sensitive settings. Review paths and session IDs before sharing diagnostics.

**Review existing guidance.** Run these checks independently. Both leave skills unchanged.

```bash
nebis conflicts --json
nebis improve --days 30 --json
```

`conflicts` conservatively checks explicit JDK versions, package managers, assignments and opposing requirements, listing source locations. Automatic recall withholds conflicting sources in the active store. Manual lookup still shows them. Review conditional rules by hand. `improve` requires the same specific signal to appear first after a verified current-version read in at least two sessions. It suggests lines, a draft and checks without changing a skill.

**Prepare a paired evaluation.** `preflight --examples` prints a template. Prepare `manifest.json` for your tasks, then supply `checks.json` and `pairs.json` after both runs have been evaluated. Each command takes a separate input file.

```bash
nebis preflight --examples
nebis preflight --file manifest.json --json
nebis lessons --file checks.json --json
nebis ranking --file pairs.json --json
nebis insights --impact pairs.json --locale en --html --write
```

Keep the acceptance file outside the task folders. `preflight` resolves paths relative to the manifest. Each independent arm must contain identical `task.txt`, target source and optional `prior.txt`. A candidate can have a separate `context` file or an exact `append` suffix. Set SHA-256 `hashes` for the source, reference and original prompt to detect identical changes to both arms. Any failure exits 1 and returns empty `dispatch`. Use only the returned absolute paths and recheck after changes. No code runs. File isolation and full acceptance-file matches do not detect semantic leakage.

`lessons` takes a `measurements` object. For topic `X` include a failing `Xpre`, a passing `Xgold`, and paired `Xb1`, `Xc1` rows. Each has the same boolean `checks`, such as `{"cache":{"restored":true}}`. Optional `requirements` keyed by `X.cache` can supply a reviewed business requirement. Drafts are review aids and cannot establish proposal evidence.

Annotate task pairs with both anonymous `sourceProject` and `targetProject` codes to populate `impact` → `breakdown.transfer`. Different codes indicate a cross-project trial. Missing codes stay unknown. Only cross-project rounds declaring exactly one versioned item contribute to per-target portability estimates. One target or one improvement cannot establish general usefulness.

### Offline reports and task costs

```bash
nebis tasks --days 7 --json
nebis cost --examples
nebis cost --days 7 --prices prices.json
nebis roi --days 30 --file pairs.json --prices prices.json
nebis daily --prices prices.json --impact pairs.json
nebis weekly --prices prices.json --impact pairs.json --locale zh
nebis insights --projects dir1,dir2 --html
```

`tasks` and `cost` default to seven days and accept exact `--tool` and `--model` filters. A task groups one project, host and session. Each counts at most once for failure (S1) and once for explicit correction (S2). Check the latest explicit `accepted` and `humanMinutes` separately. A successful command alone leaves acceptance unknown.

Host and plugin records use uncached `billing.input` by default. Set `billing.inputIncludesCache: true` on ingestion if the provider includes both cache reads and writes in its input count. The kernel subtracts both before storage. Always use disjoint counts in pair files. Plain `record` entries have source `agent` and are excluded from host observations. Supply manual measurements in pair files. Scenario prices are preview-only for ranking. Verify the rates and use `basis` of `estimate` before saving weights with `ranking --prices`.

Use `cost --examples` to build a local `prices.json`. The top-level `basis` defaults to `estimate`. The example uses `scenario` for hypothetical rates. Replace the example rates per million tokens for `input`, `cacheRead`, `cacheWrite` and `output`. `cost` uses the selected store’s `prices.json` unless `--prices` supplies a file. It matches `provider` and `model` exactly, selects the latest `effectiveFrom` on or before the UTC usage date, and reports coverage and subtotals by currency. Missing usage or rates leave the amount unknown. These are offline estimates, separate from provider invoices.

For paired `impact` data, `baseline`, `candidate` and `overhead` can each include `billing` with `provider`, `model`, `ts` (ISO date or timestamp with zone) and the same four token counts. Match the run model. Supply all four nonnegative integers together, summing to `tokens`, to price a row. For example, `{"provider":"demo","model":"m1","ts":"2026-02-01","input":700,"cacheRead":100,"cacheWrite":0,"output":200}` covers 1,000 tokens.

`roi [--days 30] [--file pairs.json] [--prices prices.json]` applies the time window only to everyday activity. Without pairs, check coverage. With a file, review the **whole batch**. Net savings use all double-pass rounds less maintenance once. For sensitivity, take the median within each task, give tasks equal weight, then remove the largest positive task if another remains. Check the quartiles and whether net savings turn negative, including the monetary result. Missing required quantities, rates or a common currency leave monetary savings unknown.

`daily` and `weekly` cover the rolling last 24 hours and seven days respectively. Both accept optional `--prices` and a whole `--impact` attachment. In `insights`, `--projects dir1,dir2` selects local project stores only for the offline task table. Other summaries still use the current store. The interactive table labels projects `P1`, `P2` in order, hashes model and skill names, and dates each task by its last activity in UTC. Use `--locale zh` for Chinese text in the main reports and in `setup`, `status` and `doctor`. JSON field names and reason codes stay stable.

### Review guidance and prepare a comparison

`patterns --days 30` groups possible common causes across at least two host sessions. `stale --days 30 [--file baseline.json]` flags guidance for review without changing it. Missing recorded use alone does not establish obsolescence. In the optional baseline, replace the sample version with the current 12-hex suffix, the package range with its exact declaration in `package.json`, and the file hash with the 64-hex SHA-256 of the project-relative file.

```json
{"items":[{"knowledgeId":"memory:build@0123456789ab","dependencies":{"typescript":"^5.6.0"},"files":{"tsconfig.json":"0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"}}]}
```

`compare --file compare.json [--write]` previews an `artifact-stdin` replay card. `--write` creates the card without overwriting an existing one. Neither mode runs the checker. Add `runId` to the manifest to inspect a specific recorded measurement. Review the card and script before running a replay separately.

```json
{"id":"rt-check","target":"build-guide","baseline":"before.md","candidate":"after.md","checker":"node check.mjs","runs":3}
```

### Ranking and local reports

`ranking` shows active weights. Preview measured pairs with `--file`. Only single, versioned items in `source: real` data with at least three independent tasks can be reweighted. Mixed quality changes or a single regressed task leave the weight unchanged. With no improvement, two to four regressed tasks receive ×0.9 and five or more receive ×0.75. With unchanged quality, a cost penalty requires negative total and median task savings for the same metric. Three or four double-pass tasks receive ×0.9, five or more ×0.75. Quality gains without regression or qualifying savings receive ×1.25. Explicit `ranking --file pairs.json --prices prices.json` substitutes estimated money for tokens and keeps minutes and corrections in the decision. This never overrides relevance thresholds or budgets. `ranking --file pairs.json --write` replaces the local weights for that scope. They expire after 30 days and apply only to the measured version. `ranking --uninstall --write` clears them. `insights --html` prints standalone HTML. Add `--write` to save it under `reports/` and `--json` to get its path. Review metrics and identifiers before sharing.

`ranking --file` previews `manualOnly: true` for a single version with at least five independent, individually attributed tasks when every round regressed from pass to fail, or when every round passed on both sides, cost strictly increased and neither minutes nor corrections fell in any round. Cost uses tokens by default. With `--prices`, every round must cost more at one common price version. Only `--write` pauses automatic injection. Manual `recall` stays available. Older snapshots retain their weighting behavior. A version change, expiry or uninstall ends the pause.

## Investigate repeated signals and measure costs

```bash
nebis gaps --days 30 --limit 10
nebis health --days 30 --json
nebis impact --examples
nebis impact --file pairs.json --json
```

`gaps` groups concrete S1 and explicit S2 references by project, host and source. It counts distinct observed sessions, ignoring retries, host markup and vague references. Use `--tool` to filter a host and `--limit` for 1–50 groups. `nebis gaps --show <hash>` also returns up to three local session IDs and dates for `nebis trace <session> --kind session`. Keep these IDs private. `investigate` suggests checking evidence, `review` points to pending proposals, and `recurrence` points to merged proposals. Shared evidence alone cannot identify a root cause. `reflect --compact --json` lists up to three `repeated` groups in the snapshot. Each zero-based `recordIndexes` entry points into the returned `records` array.

`health` associates current skills with retained host sessions and session-linked reads in one store. Two distinct sessions with S1 or explicit S2 prompt review. Same-session signals alone cannot establish causation. A last recorded read outside the window at least 30 days ago can be `stale` if history is available. Check coverage when evidence is missing. Reapply `--auto-recall` after preview to add the `PostToolUse` matcher for `Read`. Only a successful read resolving to a managed `SKILL.md` in the active store counts. Suggestions, ordinary files, failed reads and generated indexes are excluded. No skills are edited or retired.

Save `impact --examples` output to a private file outside version control. Replace all values and use `source` of `real` only for measured tasks. Use a unique combination of `taskId` and `round`. Compare `baseline` and `candidate` under identical starting conditions, `model` and `acceptance`. Record `passed`, `corrections`, `humanMinutes` and `tokens`. Put additional review and maintenance minutes and tokens in `overhead` once per batch. Quality covers every pair. Corrections and cost deltas cover pairs passing both runs. Net savings subtract the entire overhead. Any regression takes priority, fewer than three distinct tasks with a double pass give insufficient evidence, and no double passes means unknown savings. Results depend on the supplied data and cannot establish causality.

## Automatic recall and recurring errors

```bash
nebis adapters --apply --tool zcode --auto-recall
nebis adapters --apply --tool zcode --auto-recall --write
nebis doctor
nebis recurrence p-20261214-001 --days 7 --json
```

Preview first, then write to the user configuration. Check the pinned CLI path and rewire if the installation moves. For a single repository, add `--scope project` to both commands and review the workspace hooks in ZCode. Uninstall with `nebis adapters --uninstall --tool zcode --write` in the same scope. Installation does not grant trust. Avoid wiring both scopes for one repository.

`nebis recall --preview --task-type bugfix -- "fix order export"` shows the classification, header cost and remaining budget without recording exposure. The preview-only `--task-type` overrides `RECALL_TASK_TYPE` in `.nebis/config.json` (default `auto`). `RECALL_TASK_BUDGETS` sets `limit`, `maxBytes` and `maxTokens` by type. Defaults are 1 item, 384 bytes and 96 tokens for `simple-qa`, and 3 items, 768 bytes and 192 tokens for `bugfix`. `complex-dev` and `default` inherit global limits. Task budgets can only tighten global limits. The token estimate rounds UTF-8 bytes divided by four up to the next integer.

Automatic matching filters common question wording such as “what is” and preserves uppercase acronyms such as `CAN`. In `recall --preview --json`, `decision.action` is `inject` or `skip`, `reason` explains the overall decision, and `skipped` counts inspected candidates by exclusion reason. Inspection stops when the item limit is reached. Manual `recall` still searches the original terms.

On `UserPromptSubmit`, the hook searches the active store. The default is up to three complete references in `additionalContext`, limited to 1024 bytes and about 320 estimated tokens per prompt. Each project, tool and session has a rolling 24-hour budget of 2048 bytes by default. Every header counts against both byte limits. The host sends these references to the selected model. Only enable this for stores appropriate for that model. Retrieval records no usage. `--tool claude-code` also supports automatic recall and retains `SessionEnd` collection. ZCode adds `PostToolUseFailure` and explicit corrections after observed work in the same session. These new signals keep tool names and normalized fingerprints without storing raw commands, errors or prompts. Stop alone lacks this coverage.

Replace the example ID with a locally merged or rolled-back proposal. `recurrence` compares seven days on each side of adoption by default, shortening both windows for elapsed time, rollback or replacement. It matches specific S1 or explicit S2 references in the same project, host and source. Each session counts once, and sessions in the earlier window do not count again after adoption. `observed` means a match recurred, `not-observed` means comparable sessions yielded no match, and `insufficient-data` indicates inadequate evidence. Reworded failures may escape exact matching. These counts cannot establish causality.

## Find guidance before work and compare observed sessions

```bash
nebis recall --limit 3 --json -- "order export pagination"
nebis outcomes --days 7 --tool opencode
```

`recall` matches active memory and skill descriptions using adjacent Chinese character pairs and English terms. Tags and skill names carry more weight. Choose 1–50 hits with `--limit`. Open relevant `file` paths only and check claims against the current code. Treat cases as history. The query stays local and records no usage. Run `nebis usage memory <id> --scope <project|user>` only after using a claim. Restrict lookup with `--scope project` or `--scope user`. Otherwise skill names resolve in project, configured team directory, user, builtin order. Single-project user memories from other repositories are excluded.

`reflect --compact --json` returns the snapshot size in `batch.records` and one copy of the S1/S2 rows in `records`. With no batch, `due` is false and `records` remains a count. Omit `--compact` to reopen the full snapshot. Both forms can open a batch and count an attempt. Use `status` for a read-only check.

`doctor` keeps all records in `queueByTool`. Only `native-hook` and `plugin` sources contribute to adapter `recorded`, `lastSeen` and `live`. Manual and unattributed rows cannot confirm activation. OpenCode 2.x tracks turn deltas in memory. The 1.x adapter retains its original totals.

`outcomes` compares the last N days with the preceding N days. Each window counts sessions by tool and project, including sessions spanning both windows. Rates count sessions with S1 and explicit S2 signals from hooks and plugins. Token totals include positive reports only, alongside coverage. Missing totals are unknown. Capture coverage, retention and task mix affect the comparison. It cannot establish time saved.

Use `nebis recall --preview --tool zcode --session <id> -- "order export"` to preview a specific session without recording another exposure. Omit the session to preview a fresh one. In `nebis effects --json`, `fixedBytes` sums all headers. `failedSessions` and `correctedSessions` follow exposure. `postReadSessions` counts sessions with observations after a matching version was read. `postReadFlaggedSessions` counts each such session with a failure or explicit correction once.

`nebis insights --impact pairs.json` summarizes quality, coverage and costs. Annotate pairs with `round`, `difficulty` or `knowledgeIds` to see `breakdown.overall.allRuns` in the impact report. It includes failed attempts on both sides. `tokens.netSaved` compares double passes and subtracts maintenance once. The raw difference in consumption cannot establish savings.

`analytics` counts merge events by time in `proposals.mergedInWindow`. `replay.window` excludes unscored baselines, execution errors and parse failures. Cumulative buckets and verdicts remain available. Ledger reports `not-carried` for missing window metrics.

Schedule templates pin the working directory and `--scope`. Audit is read-only unless `schedule --rollback` is requested. Existing jobs stay unchanged. `export --write` removes managed links after a change to on-demand loading. Budgets count visible descriptions and the index. Exit cards may set `input: "artifact-stdin"` to feed snapshots to one checker and verify its SHA-256 receipt each time.

## Commands

```
init                    create the store for a scope
hook --tool <id>        translate a native tool hook payload and queue it
record                  read a normalized record on stdin, queue, decide trigger
setup [--tool <id>]      preview host wiring and local versions, add --write to apply
demo                     try the full workflow in a temporary store
tasks [--days 7]         review host sessions and explicit acceptance
cost [--days 7] [--prices prices.json]  estimate observed costs by currency
cost --examples          print a local price table template
roi [--days 30] [--file pairs.json] [--prices prices.json]  review coverage, net savings and sensitivity
daily [--prices prices.json] [--impact pairs.json]  report the last 24 hours
weekly [--prices prices.json] [--impact pairs.json]  report the last seven days
stale [--file baseline.json] [--days 30]  flag guidance for review
patterns [--days 30]     find possible causes across sessions
compare --file compare.json [--write]  prepare a replay card without running it
recall --preview --task-type <type> -- <text…>  preview automatic context and limits
preflight --file <path>  check dispatch folders and acceptance hashes, --examples shows input
ranking [--file <path> [--prices prices.json]]  inspect or preview measured weights, add --write to save
conflicts                find incompatible rules and source locations
improve [skill]          draft improvements for repeated post-read signals
lessons --file <path>    extract review drafts from controlled behavior checks
insights --html [--projects dir1,dir2]  render an offline report, add --write to save it
recall <text…>          search local memory and skill descriptions (default 3 hits)
gaps                    find repeated signals across sessions (default 30 days)
health                  prioritize skills for review (default 30 days)
impact --examples       print editable paired task data as JSON
effects                 exposure, matched reads and later S1/S2 per knowledge version
insights                gaps, skill health, knowledge effects and paired costs in one view
impact --file <path>    compare quality and costs after review overhead
recurrence <id>         compare matching failures and corrections around a merge
outcomes                compare observed sessions in two windows (default 7 days each)
reflect --compact       show learnable records once and summarize the batch
reflect                 show the durable reflection batch (creates one if due)
reflect --done          close the batch after the proposals are written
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
versions <skill>        list stored versions
versions <skill> --restore <hash>  restore a stored version
versions <skill> --show <hash>     print a stored version's body without applying it
provider list           knowledge providers and whether this machine can write
provider doctor [gbrain]  publish prerequisites; read-only, never installs
publish plan            eligible work with kind, hash, slug, policy and reasons
publish <id>            plan one approved proposal; nothing is written
publish <id> --write    publish through the team wrapper, then verify by query
publish all [--write]   every eligible item that is not published yet (never overrides)
publish status [--verify]  local publish jobs; --verify re-reads the team brain
publish retry [--all]   retry jobs whose failure was believed temporary
publish withdraw <id>   mark a page for removal; the platform has no delete path
pull [text…]            read the team brain: excerpts for a query, or --list for recent pages
```

Config is resolved `builtin/defaults.json` < `~/.nebis/config.json` <
`<repo>/.nebis/config.json`; `N_TASKS`, `MIN_CONFIDENCE`, `SIGMA_MULTIPLIER`,
`MAX_PROPOSALS_PER_BATCH`, `MAX_SKILLS` and `AUTO_MERGE_MEMORY_ADD` (false by
default) are enforced. `schedule --emit` prints a unit and never installs one.

## Seeing the loop

`nebis analytics` answers "how much"; `nebis report` answers "where did it stop".
It prints the loop as one funnel — captured, learnable, reflected, gated, consumed —
then the refusals by *kind of no*: `expected` (measured, did not clear the bar),
`defect` (the evidence or the target does not line up) and `policy` (a structural
rule, which `--force` cannot carry). Pending proposals are judged by the same two
predicates `proposal accept` uses, so the report says what would happen now.

`nebis trace <ref>` follows one id end to end: the sessions a proposal cites (and
whether the queue still holds them), the ledger lines, the memory row or skill
body it became, and how often it was read. A link that retention removed is
printed as a gap naming the window, never as an empty stage.

`nebis report --write` renders the same payload into one self-contained HTML file
under `reports/` and prints its path: no script, no network, no external stylesheet,
so it opens in a meeting room that has neither the store nor a connection. `gc`
prunes those files after `REPORT_RETENTION_DAYS` like every other artifact, and it
is the only thing that removes them. The page is a rendering, not a second
computation — its numbers are the payload's, and its claims are escaped text.

`report`, `trace` and `explain` write their *sentences* in a language, and their
*codes* in one spelling forever: `--locale en|zh` picks the language of the
sentence beside a refusal (`evidence-not-observed` stays `evidence-not-observed`
in both), and without the flag the environment decides — `NEBIS_LANG`, then
`LC_ALL`, `LC_MESSAGES`, `LANG`, then English. The document says which language
it is in (`locale`), so a consumer never has to guess.

Neither command writes. `report --json` is `nebis.report` v1 and is deliberately
**not** mergeable: its detail is per-identity, which is what the team-level
aggregates exist to avoid. `gc --write` records what it prunes into
`stats/daily.jsonl` (counts, no identities), which is how a window older than the
retention horizon can still be described.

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

## Reading the team brain back

`nebis pull [words]` is a read-only look at the team brain, and it is read-only.
Through the platform's query wrapper the team brain answers with **chunks** — one
passage of a page, ranked by similarity, with no frontmatter — or, with `--list`,
with the most recently updated pages and no body at all. There is no wrapper
that returns a whole page, and asking for a known slug does not find it. So
`pull` prints what the team brain actually returned, each hit with its chunk
index and score, and says so in the output; it writes nothing to the store. A
hit is marked when it is a page this store published (`origin`, `local`), and
the exit status tells the four cases apart: `0` the team answered, `1` it was
not consulted / unreachable / unreadable, `2` a bad invocation.

Team knowledge does not enter the store — not memory, not a skill, not a
proposal. That is the direction (my knowledge into the team), not a missing
feature; a proposal would need session evidence a team page does not have.

## Publishing everything that is waiting

`nebis publish all` applies the same decision to every merged proposal: each one
the policy allows that has no job yet, or a retryable one, is published under its
own lock and verified by reading it back. `--write` is required, as it is for one
item. It never overrides anything — a job parked for a person, a page whose body
changed since it was published, a job file nobody can read and a policy refusal
are listed with their reason and left alone, and `--force` is refused — and an
item already recorded as `verified` is skipped rather than re-asked of the team.
One failure does not stop the rest; the exit status is the worst outcome in the
run (`0` verified, `1` retryable, `3` needs a person).

## Recording reads

`nebis usage skill <name> --session <id>` is what a person types when they read
a merged skill. Adapters cannot answer a scope question the way a person can, so
`--any-scope` records each name in whichever store holds it — the resolved scope
first, then the other — and reports the names that are in neither (`unknown`) or
not skill names (`invalid`) instead of refusing the whole call. The DSH adapter
uses it to record what the host actually loaded each turn.

MIT. See the [main README](https://github.com/CurtisTong/nebis#readme).
