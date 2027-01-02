# @nebis/cli

**English** | [简体中文](README.zh-CN.md)

`@nebis/cli` is the local command-line kernel for nebis, the offline **security supply-chain and verification gate** for Agent Skills and rules. It verifies team release signatures, whole-package digests, policy admission, and versioned revocations, captures session signals, validates proposals, and writes a hash-chained local audit trail—without model calls, network connections, or credentials.

Requires **Node.js 20+**. Install globally and run the isolated demo (or run `npx @nebis/nebis` without installing; see the main README for npx hook wiring):

```bash
npm i -g @nebis/cli
nebis --version
nebis demo --locale en
nebis demo --mode team --locale en
```

| Goal | Start here |
|---|---|
| Connect or remove a host | [Core workflows](#core-workflows) · [Install by host](../../README.md#install) |
| Review daily action items | `nebis today`, `nebis proposal list` |
| Investigate failures & recall | `nebis gaps`, `nebis recall`, `nebis health` |
| Check flags & full command list | [Commands](#commands) · `nebis --help` |
| Architecture, trust, & config keys | [Main README](../../README.md) |

## Why the kernel is inert

Reflection requires a model; keeping models out of the kernel prevents hidden API spend and self-grading loops. The kernel handles capture, gating, and file state; the `nebis` skill guides an agent in a fresh session.

## What it refuses to do

- Accept a proposal without `evidence[]`. For a skill change, it also refuses when the required check is missing: valid, distinct `beforeAfter` examples by default, or a replay record bound to `patch.after` (`replay.runId` and `candidateHash === sha256(patch.after)`) when the store requires replay.
- Score a `number` replay card whose command exited non-zero (`command-failed`) or trust agent-typed σ over measured replay variance.
- Modify risk rules (`rule-tampering`), write to `--scope team`, or overwrite a skill/memory whose `baseHash` changed (even with `--force`).
- Publish unmerged proposals, private projects, path-leaking bodies, or (by default / in `publish all`) user-scope claims without an originating repository (an explicit single-item `publish <id> --scope user --write --force` may publish a reviewed cross-project/non-git item as `project: global`, while local-path and other fences stay non-overridable).
- Install hooks whose binary is missing on `PATH`, overwrite real skill directories on export, or treat corrupt files as empty state.

## Core workflows

- **Verify a managed catalogue**: point `NEBIS_TEAM_DIR` at a team Git repository with `nebis-team.json`, then run `nebis remote team validate` or `nebis doctor --skills --json` for per-skill trust reports (signature, digest, policy, frontmatter, heuristic static findings, `runtimeConformance: "unobserved"`). Team policy can require Ed25519 release signatures (`trustedPublicKeys`), pinned skill digests, replay verification, and `staticFindings: "block"`; revoked skills are excluded and `export --write` refuses non-compliant team sources with exit code 3 (pruning stale links and recording a `skill:admission` ledger event, with no `--force` bypass). `recall`/`promptContext`/MCP `recall`/`nebis skills`/`trace` list or inject only the shared admitted view (denied, static-blocked, mandatory-denied and revoked skills are hidden; active exemptions still apply); inherited parent skills and parent problems enter the same diagnosis/validation, and `skill:admission.contentDigests` records admitted content with `team-content-changed` refusal if it changes before the write. User scope (`export --scope user`, default `export --pack`) is gated by the same preflight when a team source is configured: a same-named local copy of a team-denied/revoked skill is refused, while non-colliding user skills still export. These checks prove release integrity and policy admission, not runtime permission conformance.
- **Host setup & removal**: Preview with `nebis setup --tool zcode` (or `claude-code` / `codex`), apply with `--write`, and verify after one session with `nebis doctor --json` and `nebis status`. Preview removal with `nebis setup --tool zcode --uninstall`. The first-batch official commitments are Claude Code, Codex CLI and opencode. See [host validation](../../docs/testing/product-validation.zh-CN.md) and [cross-agent reuse validation](../../docs/testing/cross-agent-reuse-validation.zh-CN.md) (one local store migrated/exported and recalled consistently across the three committed hosts; opencode 2.x records turns only and uses manual recall).
- **WorkBuddy (MCP-only)**: Run `nebis mcp --examples --host workbuddy`, then `nebis adapters --apply --tool workbuddy --write` to merge only `mcpServers.nebis` into `~/.workbuddy/mcp.json` (default user scope; `--scope project` uses `<workspace>/.workbuddy/mcp.json`). Use `nebis export --pack workbuddy --write` to generate uploadable zips (`nebis-workbuddy`, `nebis-memory`, core skills). `capture` defaults to `tool: "workbuddy"`, `source: "agent"`, and `doctor` reports `configured-mcp-awaiting-use` until a real capture writes a record.
- **Daily review**: Run `nebis today` to inspect pending proposals, repeated corrections, knowledge review priorities (decay suggestions ranked `expired` > `post-read-failing` > `conflicting` > `scope-mismatch` > `unused-stale` > `expiring-soon`, at most three knowledge actions), and a `reflect` action when a reflection batch is open or learnable records are waiting (`reflection` reports batch/learnable state). `nebis status --json` adds a read-only `lifecycle` block with `stages` (capture/reflect/propose/verify/review/recall) and `nextActions`; `propose`/`proposal list`/`proposal show` carry the SPEC-19 seven-state `knowledgeState` plus orthogonal verification level (`L1`/`L2`/`L3`/`unverified`/`not-applicable`), and `knowledge --json` versions derive that verification from the merged proposal. No new top-level commands, policy fields or storage enums are added.
- **Verification levels & gate tiers (P1-05)**: `verificationStatus` and `knowledgeState.verification` add `verificationLevel`, `boundary`, and an `evidence` pointer (L1: `before-after` with `distinct`, or `observed-evidence` with `count`; L2: `replay` with `runId`/`taskId`/`verdict`/`candidateHash`/`taskHash`). Empty `evidence[]` is `unverified`, never L1. `replay run`/`show`/`list --json` expose a `verification` overlay derived at output time (never written to the stored run file): only an `improved` run with a measured baseline, a valid Evaluator Contract/receipt, a statistically significant result (Fisher for exit/binary, Welch t for number/ratio) and no `state-contaminated`/`below-min-effect` refusal is `L2`; `tie`/`regressed`/baseline-unscored/non-significant runs stay `unverified`. A run that recorded `REPLAY_ALLOW_LEGACY_EVALUATOR: true` at run time is judged by the legacy 2-SE rule and can be L2 when that rule passes. `replay run` text states it is not L3 effect proof. T0–T3 are gate/evidence tiers (T2 before-after = L1; T3 replay = L2), **not** L1–L3 proof levels; T3 is not L3. See [Replay, verification levels and promotion](../../docs/guides/replay-and-promotion.zh-CN.md).
- **Recall, gaps & conflicts**: Search with `nebis recall "keywords"` (optional `--path <files>` supplies comma-separated file paths for applicability filtering of memory rules and skills), preview auto-recall with `nebis recall --preview --task-type bugfix -- "query"`, find repeated signals via `nebis gaps --days 30`, check `nebis conflicts` / `nebis improve`, and govern versions with `nebis knowledge inspect` / `nebis knowledge govern`. Recall stays offline (no model, embedding, vector store or network): `when`/`notWhen` lexical counter-examples filter candidates, directory-scoped `applicability.paths` match directory mentions, conflicts and governance-paused items are withheld from automatic preview/hook (manual recall keeps them for review with notices), expired/scheduled/retired/rolled-back memory and inactive skills are excluded, and `details.notices` reports conflict/duplicate/paused/expiring-soon/low-confidence hints. Each `knowledge --json` version carries `decay` (reason codes, scope warnings, recommended action and a previewable `nextCommand`); `knowledge govern` accepts stdin JSON or flags `--action <merge|revise|archive|restore|pause|demote|resume> --id <versionId> --reason <text> [--text <body>] [--valid-until YYYY-MM-DD] [--reason-codes <codes>] [--context <json>]`, always preview then confirm with `--review-token` + `--write`, and persists `reasonCodes` / context snapshots in the audit trail. Set `RECALL_STACK_TAGS` in `.nebis/config.json` to recall only this project's stacks plus general knowledge, leaving out items explicitly tagged for other stacks. Memory rules may declare `applicability` (`paths` / `taskTypes` / `os` / `stack` / `languages`) and optional confidence/evidence; proposals and amends preserve those fields. Negative-feedback health signals surface ineffective skills in `health --json` / `nebis ui --json` (`ineffectiveSkills`) and **never silently demote recall ranking** — use `knowledge govern --action demote|pause` with a `reviewToken` for an explicit ranking decision. `status --json` reports per-scope `channels.capture` (`captured` / `dropped` / `total` / `successRate`) and `channels.recall` (`sessionsWithCapture` / `sessionsWithRecall` / `usageEvents` / `injectionRate`).
- **Duplicate/conflict/expired maintenance (P1-07)**: `knowledge --json` `governance.items[]` carries duplicate (exact `claimKey` normalization plus deterministic near-duplicates at the recall similarity threshold), conflict and expired suggestions with previewable `nextCommand` / multi-target `commands[]` and per-id `knowledgeStates`. Merge-compatible memory duplicates appear in `priority`/`today` as `merge-duplicate`; paused/demoted or skill-only duplicates stay `inspect`-only. Nothing is changed automatically: preview returns a `reviewToken`, `--write` requires it, and the action is recorded in `governance.history` / `audit.governance.memory`. `conflicts`/`stale` shapes are unchanged.
- **Feedback to improvement items (P1-08)**: `health --json` adds a read-only `feedback` object (`items`, `counts`, `open`, `truncated`, `warnings`, `note`) mapping adoption/rejection/correction/failure feedback to stable `itemId`s with `review` commands and `trace`/`recurrence` links; `health.skills[]` carries `itemId`/`review`. `usage --json` summary rows carry `itemId`/`feedbackKind: "adoption"`/`review`; `improve --json` suggestions carry `itemId`/`feedbackKind`/`healthItemId`/`review`; `corrections --json` candidates/rules carry `itemId`/`feedbackKind`/`review` and `ignoredItems` lists ignored candidates; proposals created from an accepted correction record `feedback: { kind: "correction", candidateId, fingerprints }`. `items` is capped at 50 per kind (`truncated` reports omitted counts; `counts` covers all). The mapping is read-only and offline: no automatic knowledge change, no auto-merge, no ranking change; raw sessions/references/claim or body text/rejection reasons are not copied. `recall --json` `details.feedback.recorded` remains `null` (reserved).
- **Local UI bridge (`nebis-ui`)**: Run `nebis-ui` (exposed from `packages/cli/ui/server.mjs`, strictly bound to `127.0.0.1`) for browser-based capture and proposal review without editing JSON by hand. Memory capture accepts `when`, `notWhen`, `tags`, and `validUntil`; assets and pending proposals expose those bounds in the page and in `nebis ui --json` (expiry follows the kernel's UTC day), and pending proposal text is read-only in the live page. Asset details show version timelines with line-level diffs and verification/evidence/`beforeAfter`/replay summaries; the **Audit & retirement** tab lists audit entries and decay suggestions. The offline page hides write buttons and offers copyable CLI commands; the local bridge adds two-step preview → confirm (`reviewToken` / snapshot check) endpoints for `knowledge govern` and `audit rollback`. **Preview export** shows the `export` plan first; only confirming it runs `export --write` to refresh generated memory and host links. Both the offline page and the local page have a "Health & conflicts" tab that lists skills still failing or being corrected after being read, rules that contradict each other, and commands you can copy to investigate.

## Commands

Config precedence: `builtin/defaults.json` < `~/.nebis/config.json` < `<repo>/.nebis/config.json` (in team mode, `nebis-team.json` `policy` force-overrides same-name local security and publish switches, including `policy.skills.*`; fail-closed). Team `policy.skills` supports `requireDigest`, `requireMandatoryDigest`, `requireSignature` with `trustedPublicKeys` (Ed25519 release signature), `verification`, `verificationRules`, and `staticFindings` (`"warn"` default or `"block"`). Run `nebis --help` for all flags. SDK users can import `@nebis/cli`: `main`, `allAdapters`, `inspectAll`, `planWiring`/`planUnwiring`/`applyPlan`, `classify`/`passesGate`, `normalize`/`isLearnable`/`decideTrigger`, `applyTeamPolicy`/`loadTeam`/`mergeStrictTeamPolicy`/`resolveTeamMode`, `createHybridRecallProvider`/`resolveRecallProvider`, `computeContractHashes`/`verifyReplayContract`, `buildHealth`/`effectivenessPenalties`, and `verificationStatusOf`; benchmark evaluators stay under `benchmarks/`.

`recall --json` and `recall --preview --json` carry a `contract: { name: "nebis.recall", version: 1, mode: "search"|"preview" }` and additive per-item `details` (content, reason/channels, applicability, provenance/review, lifecycle, notices, feedback entry) while default text, budgets, ranking and preview exposure side effects stay unchanged; see [SPEC-18](../../docs/archive/spec-18-recall-result-contract.zh-CN.md). Offline benchmark regression floors live in `benchmarks/gates.mjs` and run via `npm run eval:gate` (synthetic fixtures only, not real-host or L3 effect proof).

Store backup/restore are group-scoped under `ops` (`nebis ops backup [dir]`, `nebis ops restore <dir>`; preview by default, `--write` confirms; SHA-256 manifest, excludes lock/temp files, never overwrites backups, restore preserves files absent from the backup; `--exact` quarantines extras under `.restore-quarantine/`, and `restore --write` backfills the store `.gitignore` for existing stores). External ledger anchors use `nebis ops ledger checkpoint create|sign|verify` (also exported from the package API): checkpoints must be written outside every project/user/builtin store, signing only reads the private key, and verification requires a trusted public key by default and refuses legacy (unchained) checkpoints.

Machine errors: with `--json`, failures keep `{ error, code }` and add a stable `errorCode` (for example `ERR_LEDGER_TORN`, `ERR_LEDGER_CORRUPT`, `ERR_LEDGER_CHAIN`, `ERR_LEDGER_LOCK`, `ERR_LEDGER_IO`, `ERR_TX_PENDING`, `ERR_TX_CORRUPT`, `ERR_MEMORY_TORN`, `ERR_EVIDENCE_*`). Ledger write failures/refusals exit `3` with their `ERR_LEDGER_*` code; missing or invalid invocation arguments exit `2`. Checkpoint verification failures keep the `reason` (`checkpoint-chain-diverged`, `checkpoint-ledger-truncated`, `checkpoint-legacy-unverifiable`, `checkpoint-public-keys-required`, `checkpoint-scope-mismatch`, `checkpoint-signature-invalid`, …) and expose a stable `errorCode` (`ERR_CHECKPOINT_CHAIN_DIVERGED`, `ERR_CHECKPOINT_LEDGER_TRUNCATED`, `ERR_CHECKPOINT_LEGACY_UNVERIFIABLE`, `ERR_CHECKPOINT_PUBLIC_KEYS_REQUIRED`, `ERR_CHECKPOINT_SCOPE_MISMATCH`, `ERR_CHECKPOINT_SIGNATURE_INVALID`, …); a `--out` inside any project/user/builtin store is `ERR_CHECKPOINT_OUT_INSIDE_STORE` (exit `3`). `nebis init` and `doctor` report a torn `ledger.jsonl` tail without modifying it; recover with `nebis doctor --repair-ledger --write`, which archives unparseable bytes under `.ledger-quarantine/` (the archive is fsynced before truncation, and `.ledger-quarantine/repair-pending.json` lets a later run finish an interrupted repair). Quarantine archives are retained and never auto-pruned by `doctor` or `gc`; delete them manually only after audit review. `doctor --recover-tx --write` rolls a VALID committed journal forward and a VALID prepared journal back before clearing it; only CORRUPT/INVALID/UNKNOWN journals or explicit `--abandon` are archived without recovery. `doctor --strict` exits `3` when Store↔Ledger reconciliation reports drift (default doctor remains exit `0`).

> Legacy BI/evaluation commands (`eval` group, `reflection-usage`, and `@nebis/ledger`) were archived and removed per [RFC-0002](../../docs/rfc-0002-long-term-positioning-and-slimming.zh-CN.md). Low-level machine aliases (`hook`, `record`, `usage`, `reflect-submit`, `propose`) remain permanently supported at the top level while staying hidden from default `--help`.

```
init                    create the store for a scope
hook --tool <id>        translate a native tool hook payload and queue it
record                  read a normalized record on stdin, queue, decide trigger
setup [--tool <id>]      preview host wiring and local versions, add --write to apply
setup --uninstall [--tool <id>] [--write]  preview or remove managed hooks
demo [--mode loop|team|control-plane]  try the learning loop, signed team supply-chain gate or 30s control-plane demo in a temporary store
today                     show pending proposals, repeated corrections and knowledge review actions
knowledge [--days <n>]    review guidance versions, recurring issues, retire suggestions and skill changes
stale [--file baseline.json] [--days 30]  flag guidance for review
knowledge inspect        inspect local version IDs supplied on stdin
knowledge govern         preview a governance decision, confirm with reviewToken and --write
corrections             review repeated corrections and follow-up tasks
corrections review      preview a decision from stdin, add reviewToken and --write to save
patterns [--days 30]     find possible causes across sessions
recall --preview --task-type <type> -- <text…>  preview automatic context and limits
conflicts                find incompatible rules and source locations
improve [skill]          draft improvements for repeated post-read signals
improve --skill <name> --draft  show evidence and regression checks
recall [--path <files>] <text…>  search local memory and skill descriptions (default 3 hits)
gaps                    find repeated signals across sessions (default 30 days)
health                  prioritize skills for review (default 30 days)
ui [--write]            summarize or save the offline AI asset library page (--html, --examples)
add <text…>             record a rule or skill (--skill), accept and export it (--when, --not-when, --tags, --aliases, --valid-until, --ttl for memory; --draft, --no-export)
import [--file <path>]  import JSON/text notes or chat snippets (--draft, --write)
mcp [--scope project|user] [--host <id>] [--list|--examples]  run the stdio MCP server (recall, capture [when/notWhen/tags/aliases/validUntil], list_assets)
asset <cmd>             command group: skills, knowledge, proposal, replay, quality checks
remote <cmd>            command group: provider, publish, pull, promote, team (policy-hash, validate)
ops <cmd>               command group: init, adapters, doctor, gc, backup, restore, ledger, audit, schedule, report, hook
recurrence <id>         compare matching failures and corrections around a merge
reflect --compact       show learnable records once and summarize the batch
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
doctor --skills         include the per-skill trust report (JSON and text)
doctor --recover-tx     preview or recover a stuck transaction journal (--write; --abandon discards VALID recovery)
doctor --repair-ledger  preview/repair a torn ledger.jsonl tail (--write)
doctor --strict         exit 3 when Store↔Ledger reconciliation reports drift
ops ledger checkpoint create|sign|verify  create/sign/verify an external Ed25519 ledger checkpoint (--out outside the store)
adapters                capability tiers and package versions
adapters --apply        plan host wiring (hooks, plugins or MCP config; dry run); --write to apply
adapters --uninstall    remove the managed hook entries or mcpServers.nebis
export                  plan skill/memory export (dry run)
export --write          symlink store skills + generate nebis-memory
export --uninstall      remove the exported symlinks again
export --pack <host>    package uploadable skill zips (currently workbuddy; --skill, --out, --write)
promote --projects <a,b>  promote claims seen in >=2 project stores
gc                      plan history retention (dry run)
gc --write              remove old queue/versions/replay/batches/reports
usage [kind] <name>     record that a skill/memory/proposal was read
usage skill <name…> --any-scope  record skill reads in whichever store holds each skill
audit                   report merged items past the T+7 window without usage
audit --rollback        roll back stale merged items explicitly
report                  the loop as one funnel, and refusals grouped by the kind of no
trace <id|skill|session>  one chain: observation -> proposal -> merge -> reads
explain <code|proposal>  what one refusal means, or why one proposal is not moving
schedule                print the external daily/weekly/audit scheduler plan
schedule --emit cron    print a crontab block to stdout (--emit launchd --job <id> for a plist)
propose --file <json>   submit a proposal (evidence required)
proposal list           pending, merged, rejected and rolled-back proposals
proposal show <id>      full proposal for review (verificationStatus, knowledgeState + related hints)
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
publish <id> --write [--force]  publish through the configured provider, then verify by query (`--force` may override `personal-scope` on one reviewed user-scope item)
publish all [--write]   every eligible item that is not published yet (never overrides)
publish status [--verify]  local publish jobs; --verify re-reads the team brain
publish retry [--all]   retry jobs whose failure was believed temporary
publish withdraw <id>   mark a page for removal; the platform has no delete path
pull [text…]            read the team brain: excerpts for a query, or --list for recent pages
```

Exit codes: `0` success, `1` runtime error, `2` bad invocation, `3` rule refusal, `4` duplicate or settled proposal, `5` partial failure.

Remote provider: there is no built-in backend. Set `NEBIS_REMOTE_PROVIDER` (environment) or `REMOTE_PROVIDER` (config) to an executable that speaks the `remote-provider/v1` stdin/stdout JSON protocol (`packages/skill/skills/nebis/references/team-provider.md`). Without one, `pull`, `publish all --write`, `publish <id> --write`, `remote provider doctor` and `remote provider list` explain that no remote provider is configured; `publish plan` and `publish status` stay local and report `provider: null`. The former built-in gbrain adapter is the separate package [@nebis/provider-gbrain](../../packages/provider-gbrain/README.md), configured like any other provider.

Adapter discovery: `adapters.ts` and discovered `nebis-adapter.json` manifests are the single registry for host capabilities, protected paths, `exportTargets` (relative segments under the project root / home; `..` and absolute targets are ignored) and `translator` (`claude`, `zcode` or `generic`; missing/unknown uses `generic`). `NEBIS_ADAPTER_PATHS` adds path-delimiter-separated `node_modules` roots declared by the host (the DSH plugin supplies its profile's `node_modules`); `NEBIS_ADAPTERS` is the higher-priority deliberate override. For the stdio MCP server, `NEBIS_HOST` and `NEBIS_SCOPE` provide the fallback when `--host` / `--scope` are omitted; generated host packs land under `<store>/exports/<host>/` (covered by the store `.gitignore` `exports/` rule).

## Seeing the loop, `--force`, and team publishing

- **Funnel & tracing**: `nebis report` renders the four-stage local funnel (`--write` saves standalone HTML under `reports/`), `nebis explain <code|proposal>` explains refusals or pending blockers, and `nebis trace <ref>` follows one proposal, skill, or session end to end. Use `--locale en|zh` to override output language while keeping refusal codes stable.
- **What `--force` bypasses**: Overrides risk classification and the replay gate (recorded as `forced: true`), and on single-item `publish <id> --write --force` may override `remote-drift` or `personal-scope` (publishing as `project: global`, recorded in `overrode`), but **never** bypasses `baseHash` fences, `rule-tampering` on protected paths, `>256 KiB` / invalid-frontmatter refusals, `second-control-layer` checks, or other publish policy fences (`publish all` never accepts `--force`).
- **Team brain (`pull` & `publish all`)**: `nebis pull` reads team brain chunks read-only without importing them into `.nebis/`. `nebis publish all --write` publishes eligible unverified items under per-job locks without overwriting conflicts (`0` verified, `1` retryable, `3` needs review).
- **Recording reads (`usage`)**: Use `nebis usage skill <names…> --any-scope` to record reads in whichever scope holds each skill; adapters pass `--tool` and `--source plugin` (`--source native-hook` is reserved for `nebis hook`).

MIT. See [the main README](../../README.md).
