<p align="left">
  <img src="assets/icon.svg" alt="nebis icon" width="64" height="64">
</p>

# nebis

**English** | [简体中文](README.zh-CN.md)

nebis is a local, auditable **offline security control plane for Agent Skills and rules**. Before a skill release or rule change enters your coding agent (Claude Code, Codex CLI, opencode, ZCode, etc.), the kernel checks offline, verifiable evidence: trusted Ed25519 release signatures and whole-package digests, managed team policy admission, versioned revocations, runtime-evidence conformance when telemetry is supplied, and behavior evidence for proposed edits. It also compiles host-native policy across progressive execution tiers — Tier 0 admission/lock/quarantine, Tier 1 host policies and `PreToolUse` hooks, Tier 2 sandbox/MCP-gateway backends — while reporting `runtimeConformance: "unobserved"` honestly whenever telemetry is absent. Every adoption, refusal, revocation, policy compile, export, LKG rollback, and forensic export is recorded in a hash-chained local ledger.

It sits above coding agents without replacing them, makes **no model calls**, opens **no network connections**, and **adopts nothing without review by default**. It runs standalone or as the adoption subsystem of a team AI Coding Platform.

## Problem, audience and value

**The problem.** Rules and skills usually reach coding agents as copied files or pasted chat instructions. A passing install or valid signature alone does not answer four questions: what changed since review, which team policy admitted it, what evidence supports a proposed edit, and which version is currently active and rollback-ready.

**Who it is for.** Developers and small teams running Claude Code, Codex CLI, or opencode who want trusted, shared skills and rules across hosts; platform engineers embedding an offline security control plane via Git+CI, MCP, and JSON contracts; and individuals who want a local-first, zero-cloud asset store. It is **not** a hosted SaaS control plane, does not ship a built-in kernel sandbox or general prompt-injection detection, and does not generate skills autonomously; execution enforcement is progressive across host policy, `PreToolUse` hooks, and external sandbox/gateway backends, and missing telemetry stays `unobserved` rather than assumed conformant.

**The value.** One offline gate verifies release integrity, team policy admission, change evidence, and auditability—and fails closed when evidence is missing or tampered with—while keeping the local capture → reflection → proposal loop to turn real failures and corrections into reviewed rules and skills.

### At a glance: what the control plane verifies (and what it does not)

| Check | What is verified offline | What is **not** claimed (boundary) |
|---|---|---|
| **Release** | Ed25519 release signature, `packageDigest` over all regular files, manifest & `publishedAt` integrity | Does not prove individual author identity or that skill content is inherently safe |
| **Policy & revocation** | Team allow/deny lists, versioned tombstones, policy overrides across project and `user` scopes | No built-in RBAC/SSO; revocation applies on the next export, load, or session rather than mid-turn in an already-running agent |
| **Change evidence** | Observed session `evidence[]`, before/after pairs (L1), or Evaluator Contract replay (L2) | Not a proof of real-world task gain (L3); weak self-consistent checkers remain a boundary |
| **Audit & recovery** | Hash-chained `ledger.jsonl`, external signed checkpoints, transactional recovery, in-toto v1 provenance with optional DSSE signing, and sanitized forensic bundles | Local tamper evidence, not remote notarization; cannot defeat an equal-privilege local process |
| **Runtime & execution tiers** | Tier 0 admission/lock/quarantine; Tier 1 host-native policies and `PreToolUse` hooks; Tier 2 compiled sandbox/MCP-gateway policies; `runtimeConformance` is `unobserved` until telemetry is explicitly ingested, and OTLP GenAI/MCP spans or host transcripts are tagged with honest sources (`host-transcript`, `mcp-gateway`, `advisory`, `heuristic`) | Transcript-extracted events are **not** kernel sandbox enforcement, missing telemetry stays `unobserved`, and there is no built-in sandbox daemon or general prompt-injection detection |

## Quick start

Requires **Node.js 20+**. For a copy-pasteable 15-minute walkthrough with expected outputs and troubleshooting, see the [first-value guide](docs/guides/first-value.md) ([中文](docs/guides/first-value.zh-CN.md)).

**Try it in 30 seconds** (isolated temporary directory, leaves your project untouched):

```bash
# Entry A — Signed team skill supply-chain gate (Ed25519 + packageDigest + tamper refusal exit 3)
npx @nebis/nebis demo --mode team --locale en

# Entry B — Local learning loop (record → recall → reflect → 0/3 → 3/3 replay → pending proposal)
npx @nebis/nebis demo --locale en

# Entry C — 30s control-plane demo (strict preset, policy compile, runtime violation quarantine exit 3, provenance)
npx @nebis/nebis demo --mode control-plane --locale en
```

All demos run completely offline and clean up temporary files automatically.

**Use nebis in 5 steps (`init/setup -> doctor -> work -> review -> improve`):**

1. **init/setup**: `npm i -g @nebis/cli` (or use `npx @nebis/nebis`), run `nebis init`, then connect a host with the unified path `nebis setup --tool <claude-code|codex|opencode> [--preset balanced] --write` (preview first; trust Codex in `/hooks`; opencode 2.x recall stays manual). For a managed team skill catalogue, point `NEBIS_TEAM_DIR` at a team Git repository containing `nebis-team.json`, then run `nebis remote team validate` or `nebis doctor --skills --json`:
   - Checks Ed25519 release signatures, whole-skill `packageDigest`, trusted keys, versioned revocations, team policy allow/deny lists, frontmatter, and `heuristic` static findings offline.
   - `nebis export --write`, `export --pack --write`, and auto-export hooks enforce the same admission gate (exit code `3` on failure, no `--force` bypass) and record `skill:admission` events in the hash-chained `ledger.jsonl`. Generate offline JSON/HTML audit reports with `nebis report --skill-admissions --json|--write`.
2. **doctor**: Run `nebis doctor --json` to inspect adapter `verdict`/`lastSeen`, `diagnostics[]`, and each diagnosis (`code`, `severity`, `reason`, `impact`, `remediation`, `guide`, `nextCommand`, `expectedExitCode`). Finish one real coding session and confirm host capture (`configured-never-triggered` is expected before any native hook record; see [Doctor states](#doctor-states)). The same command renders the shared 6-dimension `nebis-health/v1` snapshot; `status --json` and `report --json` expose the identical `observability` block (see [Health observability](#health-observability)).
3. **work (recall/add)**: Use `nebis recall "task keywords" --json` / `nebis recall --preview` for explainable offline recall, and capture with `nebis add "Always state tax on quotes"` (supports `--when`, `--not-when`, `--tags`, `--aliases`, `--valid-until`, `--ttl <days>`, `--skill <name>`, and `--draft`), `nebis import --draft --write`, or the host hook/plugin (`source: "native-hook"`/`"plugin"`). Connect any stdio MCP host with `nebis mcp --examples` (`recall`, `capture`, `list_assets`). Use the [`nebis` skill](packages/skill/skills/nebis/SKILL.md) with your agent and check `nebis status --json` (`lifecycle.stages`, `coreWorkflow`, `nextActions`).
4. **review (today/proposal/export)**: Review with `nebis today`, `nebis proposal list`, `nebis proposal show <id>` (explicit verification status, `knowledgeState`, related-rule hints), or browse/govern visually via `nebis ui --write` and `nebis-ui` (`127.0.0.1` local write-back bridge). Accept/reject explicitly, then refresh host-visible links with `nebis export --write`.
5. **improve (reflect/health)**: Open failures/corrections with `nebis reflect --compact --json`, prioritize with `nebis health --json`, inspect duplicates/conflicts/freshness with `nebis knowledge --json`, `nebis conflicts --json` and `nebis stale --json`, draft fixes with `nebis improve`, and verify audit trails with `nebis audit` / `nebis report`. Defaults keep `AUTO_MERGE_MEMORY_ADD=false`; feedback never silently reorders recall.

## Contents

- **Start** — [Problem, audience and value](#problem-audience-and-value) · [Quick start](#quick-start) · [How it works](#how-it-works) · [Install](#install) · [Doctor states](#doctor-states) · [Health observability](#health-observability)
- **Daily use** — [Daily workflows](#daily-workflows) · [Adoption paths](#adoption-paths) · [Problem scenarios](docs/product/problem-scenarios.md) ([中文](docs/product/problem-scenarios.zh-CN.md)) · [Commands](#commands)
- **Architecture & trust** — [Host support levels](#host-support-levels) · [Version compatibility](#version-compatibility) · [Knowledge levels](#knowledge-levels) · [What the kernel guarantees](#what-the-kernel-guarantees) · [What is untrusted](#what-is-untrusted)
- **Safety & gating** — [What the gate proves, and what it does not](#what-the-gate-proves-and-what-it-does-not) · [Risk and the gate](#risk-and-the-gate)
- **Operations** — [Promotion](#promotion) · [Retention](#retention) · [The audit trail](#the-audit-trail) · [Observability and funnel reports](#observability-and-funnel-reports) · [Concurrency and corrupt files](#concurrency-and-corrupt-files)
- **Boundaries** — [Known limitations](#known-limitations) · [Verifying on a real host](#verifying-on-a-real-host) · [Open decisions](#open-decisions)
- **Documentation** — [First-value guide](docs/guides/first-value.md) ([中文](docs/guides/first-value.zh-CN.md)) · [Product scenarios](docs/product/problem-scenarios.md) ([中文](docs/product/problem-scenarios.zh-CN.md)) · [Scenario validation](docs/product/scenario-validation.md) · [Runtime evidence & controls](docs/testing/runtime-conformance.md) · [Team onboarding](docs/guides/team-onboarding.md) · [Troubleshooting](docs/operations/troubleshooting.md) · [Recovery manual](docs/guides/recovery.zh-CN.md) · [Backup & restore](docs/guides/backup-restore.zh-CN.md) · [Recall contract](docs/archive/spec-18-recall-result-contract.zh-CN.md) · [Recall quality & offline gates](docs/testing/recall-quality.zh-CN.md) · [Host validation record](docs/testing/product-validation.zh-CN.md) · [Cross-agent reuse validation](docs/testing/cross-agent-reuse-validation.zh-CN.md) · [Multi-team governance](docs/team-multi-team-governance.zh-CN.md) · [Version compatibility](docs/testing/version-compatibility.zh-CN.md) · [Known limitations](docs/product/known-limitations.md) ([中文](docs/product/known-limitations.zh-CN.md)) · [Docs index](docs/README.md)
- **Project** — [Packages](#packages) · [Releasing](#releasing) · [Development](#development) · [License](#license)

## Two value workflows and a shared foundation

| Layer | Purpose | Main commands |
|---|---|---|
| **Skill Trust Lifecycle (Trust)** | Verify release integrity, whole-skill digests, Ed25519 signatures, revocations, and policy admission before any skill reaches a host | `remote team validate`, `doctor --skills`, `export`, `export --pack` |
| **Knowledge Lifecycle (Learn)** | Capture failures and user corrections from hosts, reflect in a fresh session, and review evidenced proposals before merging | `reflect`, `propose`, `proposal`, `replay`, `recall` |
| **Shared Foundation (Audit & Kernel)** | One offline kernel, unified effective policy, evidence model, and hash-chained ledger backing both workflows | `doctor`, `audit`, `report --skill-admissions`, `ops backup/restore`, `ops ledger checkpoint` |

## How it works

It gates changes through two entry paths that share one admission policy, one diagnostic model, and one audit trail: a signed managed skill catalogue (Entry A: release integrity and policy admission) and local capture-to-proposal changes (Entry B: evidence and replay verification).

```text
Entry A — Managed team skill supply-chain gate (offline)
Team Git repo (nebis-team.json + nebis-team.sig + skills/<name>/)
    ↓
nebis remote team validate / doctor --skills   Verify Ed25519 signature, whole-package digest, revocations & policy
    ↓
nebis export --write / export --pack --write   Fail-closed admission gate (exit 3 on tamper/deny, no --force)
    ↓
ledger.jsonl + nebis report --skill-admissions Hash-chained audit trail & offline admission report

Entry B — Local learning & adoption loop
Host hook or plugin → local queue → reflection batch (batch.json)
    ↓
nebis reflect --compact --json      Inspect failures (S1) and corrections (S2)
    ↓
Draft the change & its check         Write a before/after example by default; run replay when required
    ↓
nebis propose --file proposal.json  Submit evidenced proposals
nebis reflect --done                Close the batch
    ↓
nebis proposal show / accept <id>   Review and merge under gate checks
nebis export --write                Expose skills and memory to the host
```

- **Capture**: A hook (`nebis hook --tool <id>`) or plugin (`nebis record`) records tool, session, signals (`S1` mechanical failures, `S2` user corrections), and source (`native-hook`, `plugin`, or `agent`).
- **Reflect**: After `N_TASKS` distinct sessions (default `5`) with at least one S1/S2 signal, `batch.json` opens. Inspect it in a **fresh session** using the [`nebis` skill](packages/skill/skills/nebis/SKILL.md).
- **Gate**: Proposals require real session evidence (`evidence[]`). By default, a skill edit needs a before/after pair (`beforeAfter`): what the same task gave before and what it gives after. The two examples must differ. When the store asks for a stricter check (`SKILL_VERIFICATION: "replay"`, or a matching `SKILL_VERIFICATION_RULES` entry requires replay), attach a measured `nebis replay run` that is tied to the skill body being merged. L2 replay needs an Evaluator Contract (`contract.assertions` + a `nebis-evaluator-receipt/v1` receipt bound to the evaluator/input digests); exit/binary cards use a one-sided Fisher exact test (or a pre-registered `min_pass_delta`), and number/ratio cards use Welch's t with `min_effect` and outlier diagnostics.
- **Store**: Project state lives in `.nebis/` and personal state in `~/.nebis/` as plain files. Generated host packs live under `<store>/exports/<host>/` (gitignored via `exports/`).

## Install

Requires **Node.js 20+**. Two package names are easy to confuse: `@nebis/cli` is the kernel that provides the `nebis` command; `@nebis/nebis` is only the `npx` entry point, version-locked to the kernel. For the complete install → capture → proposal → review → export → recall walkthrough with success checks, see the [first-value guide](docs/guides/first-value.zh-CN.md).

### Install globally and connect a host

```bash
npm i -g @nebis/cli
nebis --version
nebis init
```

`nebis init` creates the `.nebis/` store in your project root (`nebis setup --write` also initializes it on demand). Then run from your project root (add `--scope user` for personal wiring):

| Host | Recommended setup | Default scope |
|---|---|---|
| Claude Code | `nebis setup --tool claude-code --write` (official commitment) | Project |
| Codex CLI | `nebis init` then `nebis adapters --apply --tool codex --scope project --write` (official commitment; then `/hooks` trust) | Project |
| opencode | `nebis init` then `nebis adapters --apply --tool opencode --scope project --write`, or configure [@nebis/opencode](packages/opencode/README.md) (official commitment) | Project |
| ZCode | `nebis setup --tool zcode --write` (verified auxiliary) | Project |
| DeepSeek Harness | `nebis init`, then configure [@nebis/dsh](packages/dsh/README.md) (verified auxiliary) | Depends on plugin |
| WorkBuddy desktop | `nebis mcp --examples --host workbuddy`, then `nebis adapters --apply --tool workbuddy [--write]`; upload skills from `nebis export --pack workbuddy --write` (verified auxiliary) | User (`~/.nebis`) |
The first-batch stable pilot hosts are **Claude Code, Codex CLI and opencode** (official commitment). Support levels are separate from capability tiers. The unified `HostCapabilityMatrix` and `HostDegradationRule[]` live in `packages/cli/src/adapters-catalog.ts` and are exposed as `capabilityMatrix` / `degradation` by `nebis adapters --json` and `nebis doctor --json`; see [Host support levels](#host-support-levels) and the [real-host validation record](docs/testing/product-validation.zh-CN.md).

Preview before writing (`nebis setup --tool zcode`, `nebis adapters --apply --tool codex --scope project`), and preview removal with `--uninstall` before adding `--write`. WorkBuddy has no public hook surface, so it is MCP-only (`H1`): `capture` is model-called and recorded as `source: "agent"`, never as a native hook. See [the WorkBuddy quickstart](docs/workbuddy-quickstart.zh-CN.md).

- **Codex CLI**: After `--write`, open Codex and run `/hooks` to trust the hook (and re-trust if `--command` changes).
- **opencode**: Run `nebis export --tool opencode --write` so opencode 2.x loads `nebis-memory` and skills natively from `.opencode/skill/` (2.x records turns via plugin only; the plugin invokes `nebis` on `PATH` unless `NEBIS_CMD` / `NEBIS_CMD_ARGS` are set).
- **Avoid duplicate hooks across scopes**: Claude Code, Codex CLI and opencode load both project and user configs when both exist; keep one scope wired per host unless you intentionally want both active.
- **ZCode**: Check workspace hook trust in ZCode settings after `--write`.
- **Without global install (`npx`)**: `npx @nebis/nebis` is only available in that process, so the host shell cannot find `nebis`; supply an explicit `--command` and preview before adding `--write` (do not run `setup --write` through `npx` without `--command`):

```bash
npx @nebis/nebis --version
npx @nebis/nebis init
npx @nebis/nebis adapters --apply --tool claude-code --scope project --command "npx -y @nebis/cli hook --tool claude-code"
npx @nebis/nebis adapters --apply --tool claude-code --scope project --command "npx -y @nebis/cli hook --tool claude-code" --write
```

### Test local packages before installation

`npm run verify:install` automates the pack-and-install check below and covers `--version`, `init`, `setup` / `adapters --write` and `demo` for both the global and `npx` paths in an isolated `HOME`. To reproduce the local workspace build manually in an isolated temporary directory:

```bash
(
  set -e
  scratch=$(mktemp -d)
  export npm_config_offline=true
  npm_config_pack_destination="$scratch" npm pack ./packages/*
  cd "$scratch"
  npm init -y
  npm install ./*.tgz
  node node_modules/@nebis/cli/bin/nebis.mjs --version
  node node_modules/@nebis/nebis/bin/nebis.mjs --version
  node_modules/.bin/nebis demo --locale en
)
```

## Doctor states

After finishing a real session, run `nebis doctor --json` and check your host’s `verdict` and `lastSeen`:

| `verdict` | Meaning & next check |
|---|---|
| `live` | Host records exist; verify `lastSeen` matches your latest session. |
| `configured-never-triggered` | Hook exists, no host records in queue; check hook trust and `PATH`, then finish a session. |
| `configured-mcp-awaiting-use` | MCP config is valid but no `source: "agent"` record exists yet; complete a WorkBuddy task with `capture(write: true)` (read-only `recall` writes nothing). |
| `mcp-config-invalid` | MCP config JSON or `mcpServers.nebis` is invalid, or its absolute command does not exist; fix it or re-run `nebis adapters --apply --tool workbuddy --write`. |
| `present-but-unconfigured` | Host config exists without a nebis marker; re-run `setup` / `adapters --apply` preview. |
| `absent` | No host config found; check project root, `--tool`, and `--scope`. |
| `plugin-not-installed` | Plugin package missing; install only if you use that host. |
| `plugin-installed-unconfigured` | Plugin installed but not registered; follow the plugin README. |

Note: manual `nebis record` defaults to `source: "agent"` and does not verify host hook activation.

`doctor --json` also adds a `diagnosis` object to every adapter row and object defect entry, plus a top-level `diagnostics[]` list. Each diagnosis carries a stable `code`, `severity`, `source`, `target`, `reason`, `impact`, `remediation`, a `guide` link to the offline [recovery manual](docs/guides/recovery.zh-CN.md), and — when an executable command can safely address it — `nextCommand` with `expectedExitCode` (`null` when the repair must be manual, such as invalid JSON or a broken ledger hash chain). The terminal output prints the same fields in English or `--locale zh`. Existing fields are unchanged, and doctor never runs a remediation command automatically. The recovery manual maps install/PATH failures, hooks that never trigger, invalid MCP configs, export exit code `3`, stuck transactions, torn or broken ledgers, damaged memory, permission/lock timeouts and unusable skills to symptoms, causes, impact, recovery steps and verification commands. The [first-value guide](docs/guides/first-value.zh-CN.md) shows how to read these diagnoses after the first capture → review → recall pass.

## Health observability

`doctor --json`, `status --json`, and `report --json` share one read-only health projection (`packages/cli/src/observability.ts`, schema `nebis-health/v1`) in their `observability` field; the terminal/HTML report renders the same six dimensions. It never writes to the store.

- **Overall health**: `healthy`, `degraded`, `unobserved`, or `blocked` (any blocked dimension wins; otherwise degraded, unobserved, then healthy).
- **Six dimensions** (each with `status`, `code`, `summary`, `metrics`, `nextCommand`):
  1. `agentConnection` — host adapter/wiring state;
  2. `hookTrigger` — whether hooks/plugins actually triggered;
  3. `eventCapture` — recent records, 7-day drops and unified event sources;
  4. `knowledgeInjection` — recall/export visibility and usage;
  5. `policyEnforcement` — preset, enforcement tier, quarantine count, lock state, `PreToolUse` guard statistics and `runtimeConformance` (still `unobserved` without ingested telemetry);
  6. `ledgerIntegrity` — hash-chain integrity, Store↔Ledger reconciliation and pending transactions.
- `nextActions[]` lists concrete follow-up commands; missing telemetry is reported as `unobserved`, never silently upgraded to `healthy`. Missing host records are not treated as failures until real host capture is expected.

## Daily workflows

Start from the [problem scenarios](docs/product/problem-scenarios.zh-CN.md) if you are unsure which path fits: individual first-value loop, individual maintenance, multi-agent sharing, team Git catalogue, replay/promotion, or retention/audit. Each scenario lists what it is and is not suitable for, reproducible commands, success checks, limitations and its evidence boundary; the commands below are the daily slice of those scenarios.

### Daily review

```bash
nebis today                        # Pending proposals, repeated corrections, knowledge review actions, and reflect action when a batch is due
nebis status --json                # Lifecycle stages, knowledge state counts, nextActions and channel metrics
nebis reflect --compact --json     # Open/read the reflection batch (returns nextCommand)
```

Team and multi-agent setups add these daily checks:

```bash
nebis doctor --json                        # Adapter verdicts, defects and nextCommand
nebis doctor --skills --json               # Per-skill trust report for a team catalogue
nebis export --write                       # Refresh host-visible links after review
nebis remote team validate --dir . --json  # Read-only team repo / CI check
```

`configured-never-triggered` is expected until a real host session is captured; manual `add`/`import` does not create hook evidence. See [problem scenarios](docs/product/problem-scenarios.zh-CN.md) scenarios 3–4 and [Host support levels](#host-support-levels).

### Investigate failures, recall, and guidance health

```bash
nebis recall "task keywords"       # Search local memory & skill descriptions (top 3)
nebis gaps --days 30               # Find repeated S1/S2 signals across sessions
nebis health                       # Prioritize skills with post-read failures/corrections
nebis conflicts                    # Detect conflicting rules across active skills
nebis improve --days 30            # Draft skill fixes for repeated post-read signals
```

- **Automatic recall**: Preview budget and matches before wiring with `nebis recall --preview --task-type bugfix -- "query"`. Enable optional sources (`RECALL_SOURCES`) or local synonyms (`RECALL_SEMANTIC_GROUPS`) in `.nebis/config.json`.
- **Filter recall by tech stack**: Set `RECALL_STACK_TAGS` in `.nebis/config.json` (e.g. `["react", "typescript"]`) to keep out memory and skills that explicitly belong to other stacks; general knowledge with no stack label still recalls.
- **Explain recall results**: `nebis recall --json` and `nebis recall --preview --json` add a stable `contract` (`nebis.recall` v1) and per-item `details` (content, recall reason/channels, applicability, provenance/version/review metadata, lifecycle state, notices for conflict/duplicate/paused/expiry/low confidence, and a feedback entry) without changing default text, budgets, ranking or `--preview` exposure side effects; see [SPEC-18](docs/archive/spec-18-recall-result-contract.zh-CN.md). Recall stays offline and explainable: lexical/BM25/alias/local concept scoring only (no model, embedding, vector store or network), `when`/`notWhen` counter-example filtering, directory-aware `applicability.paths` globs, conflicting or governance-paused items withheld from automatic preview/hook (manual recall keeps them for review with notices), and expired/scheduled/retired/rolled-back memory or inactive skills excluded. Synthetic offline benchmark floors live in `benchmarks/gates.mjs` and are enforced by `npm run eval:gate`; they are recorded in [docs/testing/recall-quality.zh-CN.md](docs/testing/recall-quality.zh-CN.md) and are not proof of real-host or L3 effect.
- **Inspect health, version diffs, and audit in the UI**: Both the offline `nebis ui --write` page and local `nebis-ui` include "Health & conflicts", inline version diffs (with evidence/replay summaries), and "Audit & retirement" views. `nebis-ui` supports two-step preview/apply write-back (`reviewToken`, never `--force`) for knowledge governance and audit rollback.
- **Knowledge lifecycle visibility and fallbacks**: `status --json` / text report Capture → Reflect → Propose → Verify → Review → Recall stage state (`lifecycle.stages`) and next-step commands (`nextActions`); `today` includes a `reflect` action when a batch is open or learnable records are waiting; `reflect` returns the next `nextCommand`; `propose` / `proposal list` / `proposal show` expose the shared seven-state `knowledgeState` and orthogonal verification level; `knowledge --json` versions derive verification from the merged proposal. `propose` freezes `evidenceSnapshot`/`evidenceDigest`, `gc` pins pending evidence days and writes `gc:queue-pruned` before pruning merged ones, and `proposal show`/`list` re-read the full replay run and re-judge evidence (`evidenceStatus`, `riskNow`, `vetoes`, `liveState`/`superseded`) so a deleted cited observation, a pruned queue day or a replaced skill body is reported as missing/pruned/superseded and no longer counts as valid L1/L2 evidence (legacy session-level citations resolve only while the session still has rows in the retained queue); `proposal verify <id>` and `audit` recompute `proposalDigest` against the ledger. Reject, zero-proposal close, cancel, missing-evidence refusal (exit `3`), `proposal rollback`, `audit --rollback` and export/recall fallbacks are covered by the isolated maintenance script `packages/cli/test/knowledge-lifecycle.mjs` (not real-host E2E or L3 effect evidence).
- **Repeated corrections**: Inspect cross-session correction patterns with `nebis corrections --json`, review decisions via `nebis corrections review --json`, and check follow-up recurrence with `nebis recurrence <id>`.
- **Feedback to improvement items**: `nebis health --json` adds a read-only `feedback` block that maps adoption (`nebis usage` reads), rejection (rejected proposals and ignored correction candidates), correction (accepted correction candidates) and failure (skill health rows with S1 or explicit S2 sessions) to reviewable items with stable `itemId`s, `review` commands and `trace`/`recurrence` links; `usage --json` summary rows, `improve --json` suggestions and `corrections --json` candidates/rules/`ignoredItems` reuse the same `itemId`. The mapping is local and read-only: it never changes knowledge, creates proposals, auto-merges, reorders recall or copies raw sessions, references, claim/body text or rejection reasons; `recall --json` `details.feedback.recorded` stays `null` (reserved). See [feedback loop](docs/guides/first-value.zh-CN.md) and `packages/cli/test/feedback-loop.mjs` (maintainer-isolated E2E, not real-host E2E or effect proof).

### Knowledge governance and audit

```bash
nebis knowledge --days 30 --json   # Versions, recurring issues, governance suggestions
nebis audit                        # Inspect T+7 stale merges and forced merges
```

- Use `nebis knowledge inspect` and `nebis knowledge govern` (via flags `--action`/`--id`/`--reason` or JSON stdin; preview first, confirm with `reviewToken` + `--write`) to revise, merge, demote, pause, resume, or archive decaying/expired knowledge versions.
- **Duplicate/conflict/expired maintenance suggestions**: `nebis knowledge --json` returns `governance.items[]` with duplicate (exact `claimKey` normalization plus deterministic near-duplicates using the recall similarity threshold), conflict and expired suggestions. Merge-compatible memory duplicates carry a previewable `nextCommand` (near-duplicates use a `--text="<merged-body>"` template); multi-target conflicts carry per-version `commands[]`; paused/demoted or skill-only duplicates stay `inspect`-only. Mergeable duplicates also appear in `priority`/`today` as `action: "merge-duplicate"` (`priority` remains capped at 3), and `knowledge` text lists duplicate/conflict/expired suggestions with their commands. Nothing is changed automatically: preview returns a `reviewToken`, `--write` requires it, and the action is recorded in `governance.history` / `audit.governance.memory`; `conflicts` and `stale` output shapes are unchanged.
- Run `nebis audit --rollback [--reason <text>]` to explicitly roll back stale items (with an optional audit reason).
- For embedding nebis as the Knowledge Governance subsystem of an AI Coding Platform (Git+CI gates, MCP/host distribution, and JSON/registry data contracts), see [Platform Integration Contract v1](docs/platform-integration.zh-CN.md).
- Legacy evaluation/BI commands (`eval` group, `reflection-usage`, and `@nebis/ledger`) were archived and removed per [RFC-0002](docs/rfc-0002-long-term-positioning-and-slimming.zh-CN.md).

## Adoption paths

There are three adoption paths. Pick the one that matches your situation; they share the same store, gate and audit trail and can be combined:

| Path | Who / when | Start here | What it uses |
|---|---|---|---|
| **Individual** | One person keeping local rules or SOPs for a project or `~/.nebis`; no host wiring required | [Scenario 1](docs/product/problem-scenarios.zh-CN.md) · [first-value guide](docs/guides/first-value.zh-CN.md) | `init`, `add`/`import`, `today`, `proposal`, `export`, `recall`; `--scope project` or `user` |
| **Team** | A small team sharing a read-only Git catalogue and policy; CI runs offline checks | [Scenario 4](docs/product/problem-scenarios.zh-CN.md) · [team Git repo contract](docs/team-git-repo.zh-CN.md) | `NEBIS_TEAM_DIR`, `nebis-team.json`, `remote team validate`/`policy-hash`, `publish`/`pull`, an external provider |
| **Multi-agent** | One person or team reusing the same knowledge across Claude Code, Codex CLI, opencode or MCP hosts | [Scenario 3](docs/product/problem-scenarios.zh-CN.md) · [host support levels](#host-support-levels) | `setup` / `adapters --apply`, `export --write`, `doctor`, `recall`; per-host trust steps |

These paths do not provide a hosted SaaS control plane, accounts/RBAC, cloud sync, automatic knowledge generation or runtime sandboxing. Team mode is read-only in the host store: writes to `--scope team` are refused, and `nebis-team.json` policy overrides local config for security and publish switches. Each scenario in the [problem scenarios](docs/product/problem-scenarios.zh-CN.md) lists what it is and is not suitable for.

Within any path, choose how strictly proposals are reviewed; these are workflow practices, not modes to configure:

| Practice | Commands | Behavior |
|---|---|---|
| Observe only | `nebis status`, `nebis gaps` | Collect records and spot recurring issues |
| Individual review | `nebis proposal show <id>`, `accept`/`reject` | Inspect and decide on each proposal separately |
| Batch review | `nebis proposal accept --all` | Confirm once interactively; runs the gate per item and exports |

`AUTO_MERGE_MEMORY_ADD` (default `false`, safe-by-default) can be enabled (`true`) to automatically adopt low-risk memory additions (`scope: memory`, `action: add`) with declared and derived confidence ≥ `medium` backed by independent trusted (`native-hook`/`plugin`) observations and safely export `nebis-memory` when there are no conflicts or other pending skill changes; by default every merge requires manual review. Proposals cannot modify `config.json`.

`nebis recall -- "keywords"` also accepts `--path <files>` (comma-separated paths) to filter/boost by declared memory/skill `applicability`; `nebis status --json` reports per-scope `channels.capture` / `channels.recall` metrics; the `nebis ui --json` `governance` block summarizes team policy posture, capture/recall channel health, and `ineffectiveSkills` suggestions. Negative feedback never silently reorders recall — it requires an explicit `knowledge govern --action demote|pause` with a `reviewToken`.

## Host support levels

| Support level | Meaning |
|---|---|
| **Official commitment** | First-batch stable pilot host with recorded real-host trigger → capture → process → return evidence. |
| **Verified auxiliary** | Has recorded historical verification evidence, but is not one of the first-batch stable pilot commitments. |
| **Preview (config only)** | Configuration generation exists from documented host schema; no real host run has been observed. |
| **Unverified** | Listed for discovery only; runtime and schema are not verified locally. |

First-batch stable pilots: **Claude Code, Codex CLI and opencode**.

### Capability tiers

Capability levels (`H0`/`H0*`/`H1`; JSON also keeps the legacy `tier` alias `T0`/`T0*`/`T1`) describe what a host can do; they are separate from gate verification tiers (`T0–T3`) and support levels, and never imply verification or commitment:

- `H0`: full hooks, including an end-of-turn hook that can block or continue (Claude Code, Codex CLI).
- `H0*`: per-turn hooks without `SessionEnd` (ZCode).
- `H1`: no native end-of-turn hook; plugin or MCP capture (opencode, DeepSeek Harness, WorkBuddy desktop).

Preview and unverified hosts show `—` instead of a capability level. A preview host stays **preview (config only)** even if its vendor schema documents hooks; fixture tests and config generation are not real-host evidence.

| Tool | Support level | Capability level | Why |
|---|---|---|---|
| Claude Code | **Official commitment** | **H0** | Full hooks; `Stop` exit `2` can continue |
| Codex CLI | **Official commitment** | **H0** | Full hooks; `decision:"block"` can continue; `/hooks` trust required once |
| opencode | **Official commitment** | **H1** | No end-of-turn hook; plugin on execution events / `session.idle` (2.x records turns only) |
| ZCode | Verified auxiliary | **H0\*** | Per-turn hooks; no `SessionEnd` |
| DeepSeek Harness | Verified auxiliary | **H1** | No hooks file; Cordis plugin on `session/event` (`turn/end`) |
| WorkBuddy desktop | Verified auxiliary | **H1** | MCP-only (`recall` / `capture` / `list_assets`); no public hooks, model-called capture is `source: "agent"` |

### What has actually been verified

A dot (`·`) means not verified locally, not broken. Verification status is maintained in `packages/cli/src/adapters.ts` (backed by `adapters-catalog.ts`) and checked by tests:

| Tool | schema | runtime | events | end to end | Checked on |
|---|:--:|:--:|:--:|:--:|---|
| Claude Code | ✓ | ✓ | ✓ | ✓ | 2.1.358 (2026-12-27) — real `claude -p` + loopback stub; recall + SessionEnd record |
| Codex CLI | ✓ | ✓ | ✓ | ✓ | 0.179.0 (2026-12-27) — `/hooks`-trusted `codex exec` + loopback stub; recall + native-hook record |
| ZCode | ✓ | ✓ | · | · | 0.18.0 (2026-12-21) — `zcode -p` Stop payload; 4.2.0 desktop loopback test (historical auxiliary) |
| opencode | ✓ | ✓ | ✓ | ✓ | 2.6.4 (2026-12-27) — `opencode run` headless + loopback stub; plugin record end to end |
| DeepSeek Harness | ✓ | ✓ | ✓ | ✓ | 0.4.0-rc.1 (2026-12-29) — Cordis plugin (`@nebis/dsh@0.6.6` + `@nebis/cli@0.6.9`) verified `agent/pre-step` `autoRecall` injection & `turn/end` capture (verified auxiliary) |
| WorkBuddy desktop | ✓ | ✓ | ✓ | ✓ | 5.13.2 (2026-12-21) — MCP config accepted, 3/3 tools enabled, real capture, accepted→export→upload skills, next-task recall hit (historical auxiliary) |

Real-host evidence for the committed hosts (host version, dates, commands and sanitized results) is recorded in [docs/testing/product-validation.zh-CN.md](docs/testing/product-validation.zh-CN.md). Cross-agent reuse evidence for the same committed hosts (one local store migrated/exported and recalled consistently across Claude Code, Codex CLI and opencode, including the opencode 2.x manual-recall-only boundary) is recorded in [docs/testing/cross-agent-reuse-validation.zh-CN.md](docs/testing/cross-agent-reuse-validation.zh-CN.md). Fixture tests such as `e2e-hosts.mjs`, `e2e-host-consistency.mjs`, `adapter-contracts.mjs` and `packages/cli/test/cross-agent-reuse.mjs` simulate host payloads and are **not** real host E2E evidence. Re-run the opt-in checks with `node scripts/verify-host-e2e.mjs <host> --json` and `node scripts/verify-cross-agent-reuse.mjs all --json`.

Exact versions and dates are evidence for those observations only, not a guarantee for untested versions; see [Version compatibility](#version-compatibility) and [Known limitations](docs/product/known-limitations.zh-CN.md).

## Version compatibility

The centralized [version compatibility matrix](docs/testing/version-compatibility.zh-CN.md) covers package versions, host combinations and the Node.js baseline, and is checked against `package.json`, `package-lock.json` and adapter metadata by `packages/cli/test/version-compatibility.mjs`:

- **Core lockstep**: `@nebis/cli` and `@nebis/nebis` stay on one exact version (`0.7.0-beta.1`); `@nebis/nebis` pins `@nebis/cli` to that exact version.
- **Peripheral independent SemVer**: `@nebis/skill`, `@nebis/dsh`, `@nebis/opencode`, `@nebis/registry` and `@nebis/provider-gbrain` release independently; a different version from the CLI is expected, not a mismatch.
- **Node.js**: every workspace package declares `>=20`; CI tests Node `20` and `22`, and the release job runs on Node `24`. Node `<20` is unsupported.
- **Official host combinations**: Claude Code `2.1.358`, Codex CLI `0.179.0` and opencode `2.6.4`, each verified on `2026-12-27` against the current source with a loopback model stub. Those exact versions are recorded evidence, not a guarantee for untested versions; preview and auxiliary hosts stay marked in the [host validation record](docs/testing/product-validation.zh-CN.md).

## Knowledge levels

Skills and memory resolve in precedence order: **project** (`<repo>/.nebis`) > **team** (`TEAM_DIR` / `NEBIS_TEAM_DIR`, read-only) > **personal** (`~/.nebis`, `user` scope) > **builtin**. `nebis skills` marks shadowed copies; `nebis export --write` links winning copies and generates `nebis-memory` (plus `nebis-index` for `tier: domain` or `tier: case` skills).

A team directory holds `nebis-team.json` and `skills/<name>/SKILL.md` (see [references/team-provider.md](packages/skill/skills/nebis/references/team-provider.md) and [@nebis/registry](packages/registry/README.md)). `--scope team` is always refused for writes.

Which level a path uses: individual projects normally use `project` (plus `user` for cross-project rules); teams add a read-only `team` catalogue from their Git repository; multi-agent setups reuse the same `project`/`user` store across hosts and `export --write` links the winning copies into each host. `nebis skills` marks shadowed copies. Team sources are read-only, `--scope team` writes are always refused, and team `policy` overrides local config in team mode. See [problem scenarios](docs/product/problem-scenarios.zh-CN.md) scenarios 3–4 and the [team Git repository contract](docs/team-git-repo.zh-CN.md).

### Publishing to a hosted team brain

`nebis publish` pushes approved items through the configured **remote provider** and verifies publication by querying the embedded proposal ID and hash rather than trusting the provider's exit codes:

- Only `merged/` items can publish. Publishing a skill also requires `PUBLISH_ALLOW_SKILLS=true` and a replay record still inside its retention window.
- User-scope memory claims require an originating repository for `publish all` (and cannot reference local paths); an explicit single-item `nebis publish <id> --scope user --write --force` may publish a reviewed cross-project or non-git item as `project: global` (local-path and other policy fences remain non-overridable).
- Preview with `nebis publish plan` or `nebis publish <id>`; pass `--write` to execute. Read back with `nebis pull`.

The kernel has **no built-in remote backend**: point `NEBIS_REMOTE_PROVIDER` (environment) or `REMOTE_PROVIDER` (config) at any executable that speaks the `remote-provider/v1` stdin/stdout JSON protocol ([contract](packages/skill/skills/nebis/references/team-provider.md)). With neither set, `nebis remote provider list` is empty and `nebis pull` / `nebis publish all --write` / `nebis publish <id> --write` / `nebis remote provider doctor` say “no remote provider configured”.

A team Git repository is the shared knowledge base. Point `NEBIS_TEAM_DIR` / `NEBIS_REMOTE_DIR` at its root; when `nebis-team.json` is present, team mode applies the manifest's `policy` over local `.nebis/config.json`, the directory provider writes pages under `<repo>/assets/`, and `nebis remote team policy-hash` / `nebis remote team validate` provide offline CI validation. See [the team Git repository contract](docs/team-git-repo.zh-CN.md) for the full manifest, publish flow and fail-closed rules.

The former built-in gbrain wrappers (`gbrain-put-smart` / `gbrain-query-smart`) are now the separate package [@nebis/provider-gbrain](packages/provider-gbrain/README.md), configured like any other provider:

```bash
npm install -g @nebis/provider-gbrain
export NEBIS_REMOTE_PROVIDER="$(command -v nebis-provider-gbrain)"
nebis remote provider doctor
```

### Config

Precedence: `builtin/defaults.json` < `~/.nebis/config.json` < `<repo>/.nebis/config.json`.

| Key | Default / Effect |
|---|---|
| `N_TASKS` | `5` — distinct sessions with S1/S2 needed to open a batch |
| `MIN_CONFIDENCE` | Minimum declared confidence before escalating to `high` risk |
| `SIGMA_MULTIPLIER` | Legacy-only `number` replay threshold (used only when `REPLAY_ALLOW_LEGACY_EVALUATOR` was recorded on the run; new runs use Welch t at `REPLAY_ALPHA`) |
| `MAX_PROPOSALS_PER_BATCH` | Pending proposals ceiling per scope (`3` by default) |
| `MAX_SKILLS`, `SKILL_DESC_BUDGET_PCT`, `BUDGET_RATIO`, `CONTEXT_TOKENS` | Skill count and context budget ceilings (`CONTEXT_TOKENS`: `200000`) |
| `AUTO_MERGE_MEMORY_ADD`, `AUTO_MERGE_ROLLBACK_DAYS` | Auto-merge switch (`false` by default; opt-in `true`) and T+7 audit window (`7` days) |
| `KNOWLEDGE_EXPIRY_WINDOW_DAYS` | `7` — days ahead (`1`–`365`) to flag active memory as `expiring-soon` in `knowledge` / `today` |
| `DAILY_BATCH`, `WEEKLY_REPLAY` | Times printed by `nebis schedule` |
| `QUEUE_RETENTION_DAYS`, `VERSION_RETENTION`, `REPLAY_RETENTION_DAYS`, `BATCH_RETENTION_DAYS`, `REPORT_RETENTION_DAYS`, `USAGE_RETENTION_DAYS` | Retention windows (`90d` queue/replay, `50` versions, `180d` usage) |
| `REPLAY_MAX_RUN_AGE_DAYS` | Optional replay freshness limit (default `0` = off). A positive value refuses a run older than that many days at the gate even before GC prunes the file; `replay-run-stale` needs a re-run or `--force`. |
| `RECALL_LIMIT`, `RECALL_MAX_BYTES`, `RECALL_MAX_TOKENS`, `RECALL_SESSION_BYTES`, `RECALL_MIN_SCORE` | Auto-recall caps (`3` hits, `1024` B, `320` tokens, `2048` B/24h, min score `2`) |
| `RECALL_MANDATORY_MAX_ITEMS`, `RECALL_MANDATORY_MAX_BYTES`, `RECALL_MANDATORY_MAX_TOKENS` | Separate hard caps for team mandatory policy skills (`5` items, `2048` B, `512` tokens) |
| `RECALL_SOURCES`, `RECALL_SEMANTIC_GROUPS`, `RECALL_TASK_TYPE`, `RECALL_TASK_BUDGETS` | Recall sources, synonyms, and per-task-type budgets |
| `RECALL_STACK_TAGS` | Optional. List the stacks this project uses (up to 16 lowercase short names, e.g. `["react", "typescript"]`). A candidate that declares only other stacks is skipped: memory uses tags such as `stack:java`; skills use `stack` in frontmatter. General knowledge with no stack label still recalls. |
| `SKILL_VERIFICATION` | How skill changes are checked by default: `"before-after"` (the default) needs a distinct `beforeAfter` example pair; `"replay"` needs a measured `nebis replay run`. |
| `SECURITY_PRESET` | Security policy baseline: `"balanced"` (default), `"strict"` or `"permissive"`; team policy can only tighten it monotonically. `nebis init --preset` writes it. |
| `REVOCATION_MAX_AGE_HOURS` | Offline revocation freshness gate: `0` disables it (default); a positive integer (≤ `87600`) refuses team admission with `revocation-stale` when the manifest `publishedAt` or latest revocation anchor is older than that many hours. Team `policy.skills.revocationMaxAgeHours` can only tighten it. |
| `SKILL_VERIFICATION_RULES` | Optional, up to 32 rules, to require more for particular skills. Match by `namePrefix`, `category`, or `tag`; the first matching rule's `require` wins; all conditions in one rule must match; if none match, `SKILL_VERIFICATION` applies. |
| `REPLAY_REQUIRE_ISOLATION`, `REPLAY_REQUIRE_IMAGE_DIGEST`, `REPLAY_PROJECT_MOUNT` | Team/CI isolation settings (`REPLAY_REQUIRE_ISOLATION` and `REPLAY_REQUIRE_IMAGE_DIGEST` off by default; `REPLAY_PROJECT_MOUNT` defaults to `null`, optional `"ro"` / `"snapshot"` / `"rw"`). With `REPLAY_REQUIRE_ISOLATION` on, a task that resolves to the local shell is refused before any command runs, Docker replay has no network, mounts the project read-only by default (`"snapshot"` gives a fresh throwaway copy for every sample when a build needs to write, removed after the run), refuses `"rw"`, and force-cleans timed-out containers. Turning on `REPLAY_REQUIRE_IMAGE_DIGEST` as well requires an image pinned to an `@sha256` digest; it only takes effect with isolation on. Task cards may also declare `contract` (`fixturePaths`, `evaluatorPath`, `evaluatorVersion`) to lock fixture and evaluator hashes across `replay run` and `accept`. |
| `REPLAY_ALLOW_LEGACY_EVALUATOR`, `REPLAY_SAMPLE_ISOLATION`, `REPLAY_MIN_PASS_DELTA`, `REPLAY_ALPHA`, `REPLAY_ORDER_SEED` | Replay Evaluator Contract/statistics settings. `REPLAY_ALLOW_LEGACY_EVALUATOR` (`false`) lets cards without assertions/receipts keep the old L2 behaviour, recording `evaluator.legacyAllowed`; `REPLAY_SAMPLE_ISOLATION` (`false`) runs each local sample in a fresh workspace copy and flags `replay-state-contaminated` otherwise; `REPLAY_MIN_PASS_DELTA` (`null`) pre-registers a minimum pass-rate difference for exit/binary cards; `REPLAY_ALPHA` (`0.05`, validated `> 0` and `≤ 0.05`) is the one-sided significance level recorded on each run; `REPLAY_ORDER_SEED` (`null`) seeds the balanced baseline/candidate sample order (a card's `order_seed` wins). A run written by this kernel is judged by the parameters it recorded (`alpha`, `minPassDelta`, legacy `sigmaMultiplier`), not by later config changes; an older run without those fields falls back to the current config for the legacy rule. Task cards may also declare `contract` (`fixturePaths`, `evaluatorPath`, `evaluatorVersion`, `assertions`, `minAssertions`, `rejectEmptyAssertions`, `receipt`, `evaluatorDigest`, `inputDigest`, `mode`, `executionScope`) to lock fixture/evaluator inputs and require an assertion receipt across `replay run` and `accept`. L2 additionally requires an independent kernel-executed evaluator: `evaluatorPath` must be declared and the kernel spawns the digest-verified evaluator snapshot directly (self-reported receipts without `evaluatorPath` are rejected as `replay-evaluator-self-reported`); `mode` may explicitly declare `independent` / `self-reported` / `legacy` (unknown keys rejected) and `executionScope` is `both` (default) or `candidate-only`. |
| `REMOTE_PROVIDER` | Optional external executable (or `NEBIS_REMOTE_PROVIDER` env) for hosted publish/pull via stdin/stdout JSON; unset means no remote provider (no built-in fallback) |
| `NEBIS_ADAPTER_PATHS` | `path.delimiter`-separated (`:` on POSIX, `;` on Windows) `node_modules` roots a host declares for adapter discovery (the DSH plugin supplies its profile's `node_modules`); `NEBIS_ADAPTERS` remains the higher-priority deliberate override |
| `NEBIS_HOST` | Default MCP host id used by `nebis` / `nebis-mcp` when `--host` is omitted (`mcp` by default; `workbuddy` sets `capture.tool` and the default user scope) |
| `NEBIS_SCOPE` | Default MCP store scope (`project` or `user`) when `--scope` is omitted; explicit flags win; WorkBuddy falls back to `user` |

Adapter metadata comes from `adapters.ts` and any discovered `nebis-adapter.json` manifest. A manifest may declare `capabilities`, `protectedPaths`, `exportTargets: { project, user }` (relative path segments beneath the project root / home; targets with `..`, absolute paths or separators inside a segment are ignored) and `translator` (`claude`, `zcode` or `generic`; missing or unknown values use `generic`).

## What the kernel guarantees

- **Offline & inert**: No network calls, no model calls, no daemon, no credentials (the only URL in source is Apple's plist DTD in `schedule --emit launchd`).
- **Read-only by default**: `setup`, `adapters --apply`, `export`, `promote`, `gc`, `publish`, and `knowledge govern` are dry runs until `--write`.
- **Safe writes & backups**: No `postinstall` script; host configs are backed up (`.bak`) before atomic replacement; stores use plain JSON/JSONL files and per-store locks.

## What is untrusted

Every external input is untrusted and constrained by what it can cause:

| Input | Treatment | Reason |
|---|---|---|
| Hook payload / `record` stdin | Shape-checked, parsed for signals | Host transcript/tool text is arbitrary |
| `transcript_path` | Tail-read only, up to 32 MiB | Prevents unbounded file reads |
| Signal name, `refs`, `tool`, `outcome` | Collapsed to one line, length-bounded | Keeps queue summaries single-line |
| Record `source` | Set by kernel (`native-hook` vs `plugin`/`agent`) | Prevents callers from forging hook provenance |
| Claim & `evidence[]` | Proposal claim capped at 300 characters, `evidence[]` at 20 entries (session ≤ 128); memory lines longer than 500 is cut with `…` | Bounds text and verifies cited sessions against the queue |
| File names & error messages | Validated on write; collapsed to one line on text render | Prevents line-injection in terminal listings |
| `memory.jsonl` & skill bodies | Treated strictly as data, never instructions | Prevents stored claims from overriding rules |

- **The JSON is not collapsed.** `--json` keeps full paths, claims, and error strings for scripts.
- **Collapsing is not escaping.** Text collapsing prevents multi-line listing spoofing, not shell injection.

Only `nebis replay run <task>` executes commands (`baseline.cmd` / `candidate.cmd` from `replay/tasks/`). Always inspect the task card and script before running it.

## What the gate proves, and what it does not

- **Proven**: Cited sessions and signals exist in the retained queue (`evidence-not-observed` / `evidence-unverifiable`), and optional `observationId` cites one exact retained observation (`evidence-observation-*`); skill edits have the check their store asks for: a valid before/after pair by default (**L1** structural material), or a `nebis replay run` matching `sha256(patch.after)` when replay is required (**L2** behavior on the named task card); human edits are protected by `baseHash` (even against `--force`); protected config/rules cannot be modified (`rule-tampering`).
- **Not proven**: Whether the before/after examples are representative, whether a checker tests the right behavior, whether a memory claim is true, or whether an isolated replay guarantees real-world improvement; neither L1 material nor L2 replay is an L3 effect proof.

`T0–T3` are gate/evidence tiers, not proof labels: `T0` none/human, `T1` observed evidence, `T2` `beforeAfter` (L1), `T3` replay (L2). **T2 is not L2 and T3 is not L3**; L3 needs a recorded baseline/control evaluation. See [Replay, verification levels and promotion](docs/guides/replay-and-promotion.zh-CN.md).

Separately, team-mode release verification proves that the managed catalogue's manifest and skill digests match the Ed25519 signature of a key trusted by team policy, that revoked skills are excluded, and that the effective policy was applied; it does not prove that a skill is safe or that it obeys its declared permissions at runtime. Runtime tool-call conformance is unobserved until a host supplies that telemetry.

When you can, include an `observationId`: `nebis reflect` labels each failure or correction with one, so a proposal that cites it is checked against that exact record instead of the whole session. Older proposals without it still work.

### Offline security control-plane capabilities (RFC-0005)

The offline kernel adds RFC-0005 control-plane primitives while keeping the zero-network, zero-model, zero-daemon boundary of `@nebis/cli`:

- `nebis init --preset <strict|balanced|permissive>` sets `SECURITY_PRESET`; `nebis remote team validate --explain` prints the monotonic preset baseline, explicit overrides and effective policy.
- `nebis skills pin|unpin|verify|quarantine|unquarantine|ingest` manage the local lockfile, dependency graph, capability manifests, runtime-evidence ingestion and atomic quarantine/revocation files; `nebis skills draft-caps` synthesizes least-privilege capability drafts; `nebis skills rollback <name> --reason <text> [--write]` restores the latest verified LKG snapshot (keeping the newest 5 per skill) and updates `skills.lock.json`; `nebis skills forensics <name> [--out <path>] [--write]` exports a sanitized offline incident bundle zip.
- `nebis skills ingest --file <path>` accepts SARIF/advisory JSON, runtime events JSON/JSONL, OTLP JSON GenAI/MCP spans (`resourceSpans`) and Claude Code/Codex transcript JSONL; transcript events carry `detail: "host-transcript:…"` and never claim kernel sandbox enforcement.
- `nebis export --policy-target <claude-code|codex|openshell|mcp-gateway|ahp|opencode|codex-rules|openshell-v1|mcp-cedar|all|all-extended>` compiles offline host/sandbox policy artifacts (dry-run by default, `--write` applies), and `nebis report --skill-admissions --provenance` emits offline in-toto Statement v1 admission provenance (add `--private-key <pem> [--key-id <id>]` for an offline Ed25519 DSSE `provenanceEnvelope`, and `--sbom` for CycloneDX 1.6).
- `nebis export --apply-host-policy` previews or writes Tier 1 host-native policy entries (existing files are backed up to `.bak`, unmanaged entries stay intact, and `--uninstall` removes only managed entries); `nebis ui` / `nebis-ui` expose the Control Plane view and a two-step quarantine/unquarantine bridge; `npm run verify:runtime-backends` runs the offline OpenShell/Conduit round-trip verifier (real-binary probe mode reports missing binaries as `skipped`); see the [5-minute CI control-plane quickstart](docs/guides/ci-control-plane-quickstart.zh-CN.md).
- Evidence boundary: `runtimeConformance` stays `unobserved` until runtime telemetry is explicitly ingested; external scanner results (SARIF/advisory JSON) are always `advisory`, markdown reference findings are `heuristic`, OTLP spans and host transcripts stay source-tagged evidence rather than kernel sandbox enforcement, and `@nebis/cli` still runs no network calls, model calls or daemon/sandbox/proxy process. The unified `nebis-event/v1` protocol (`packages/cli/src/event-protocol.ts`) projects records, `PreToolUse` guard events and runtime evidence into `raw` / `normalized` / `inferred` tiers; see [Runtime evidence & controls](docs/testing/runtime-conformance.md).

Minimal replay card example (`.nebis/replay/tasks/rt-check.json`):

```json
{"id":"rt-check","target":"build-guide","input":"artifact-stdin","runs":3,"score":{"type":"exit"},
 "baseline":{"cmd":"node check.mjs","artifact":"before.md"},
 "candidate":{"cmd":"node check.mjs","artifact":"after.md"}}
```

## Risk and the gate

| Change | Risk | Gate handling |
|---|---|---|
| Memory `add` | `low` | Accepted without `--force` (if evidence is observed) |
| Skill `add` | `low` | A distinct `beforeAfter` example pair by default; when `SKILL_VERIFICATION: "replay"` or a matching `SKILL_VERIFICATION_RULES` entry requires replay, attach a measured replay run matching `patch.after` |
| Memory `amend` or `retire`, skill `amend` | `high` | Requires `--force` after human review and matching `baseHash` (`retire` is a memory action only) |
| Stale `baseHash`, rule-tampering, `>256 KiB` body, `second-control-layer` | `forbidden` | Rejected; `--force` cannot bypass hash fences or structural rules |

To keep before/after examples for ordinary SOPs and require replay only for security and payment skills, write this in `.nebis/config.json`:

```json
{
  "SKILL_VERIFICATION": "before-after",
  "SKILL_VERIFICATION_RULES": [
    { "match": { "namePrefix": "sec-" }, "require": "replay" },
    { "match": { "category": "dev", "tag": "payment" }, "require": "replay" }
  ]
}
```

The first rule checks whether the skill name starts with `sec-`. The second requires category `dev` and tag `payment`, both at once. Rules are tried from top to bottom and the first match decides how that skill is checked.

The default `before-after` pair only checks that two proposer-written examples exist and differ. For a team or CI store, commit stricter replay rules and Docker isolation alongside them:

```json
{
  "REPLAY_EXECUTOR": "docker",
  "REPLAY_REQUIRE_ISOLATION": true,
  "REPLAY_REQUIRE_IMAGE_DIGEST": true
}
```

The personal default stays `local`; this repository-level policy refuses host measurements, network access, writable mounts and unpinned images for everyone using the store.

### `--json` on failure

With `--json`, errors emit `{ "error": "...", "code": <exit>, "errorCode": "..." }` on stdout while keeping the human message on stderr. `error` and `code` are unchanged for existing scripts; `errorCode` is the additive stable classification (for example `ERR_LEDGER_TORN`, `ERR_TX_PENDING`, `ERR_TX_CORRUPT`, `ERR_MEMORY_TORN`, `ERR_EVIDENCE_*`). Response shapes are locked by `packages/cli/test/json-contract.mjs`.

## Commands

See [packages/cli/README.md](packages/cli/README.md) for the complete command table. Run `nebis --help` for the 12 core commands and 3 groups (`asset`, `remote`, `ops`), or `nebis --help --all` for every top-level command (including stable low-level machine aliases `hook`, `record`, `usage`, `reflect-submit`, `propose`) and flag. Run `nebis-ui` to launch the optional local-only write-back UI bridge (`127.0.0.1`).

| Group | Key commands |
|---|---|
| Asset library & capture | `add` (`--when`, `--not-when`, `--tags`, `--aliases`, `--valid-until`, `--ttl`), `today` (freshness counts and preview commands), `ui` (`--write`, `--html`, `--examples`), `import` (`--file`, `--draft`, `--write`), `mcp` (`--list`, `--examples`, `--scope`, `--host`; `capture` accepts `when`, `notWhen`, `tags`, `aliases`, `validUntil`), `recall` |
| Setup & status | `init`, `setup`, `demo`, `status`, `doctor`, `adapters`, `export` (`--write`, `--pack workbuddy`) |
| Capture & reflect | `hook`, `record`, `reflect`, `reflect-submit`, `propose`, `proposal` (`list`/`show`/`accept`/`reject`/`rollback`) |
| Asset quality & governance | `skills`, `knowledge`, `replay`, `versions`, `gaps`, `health`, `conflicts`, `stale`, `corrections`, `improve`, `patterns`, `recurrence` |
| Operations & remote | `usage`, `promote`, `gc`, `audit`, `report`, `trace`, `explain`, `schedule`, `provider`, `publish`, `pull`, `remote team` (`policy-hash`/`validate`) |

Exit codes: `0` success, `1` runtime error, `2` bad invocation, `3` rule refusal, `4` duplicate/settled proposal, `5` partial failure. `proposal verify` exits `3` on a proposal digest mismatch; `audit` exits `5` when a proposal digest check fails.

## Promotion

Replay and promotion are covered end to end in [Scenario 5](docs/product/problem-scenarios.zh-CN.md). `nebis demo --locale zh` runs an isolated `0/3 → 3/3` replay example; `nebis replay --examples` prints starter task cards (it writes nothing); `nebis replay run <task> --allow-unsafe-local` executes a local task card and records the run; `nebis replay show <run>` reads it back. L2 now requires an **independent, kernel-executed Evaluator Contract**: `contract.assertions`, `contract.evaluatorPath` (the kernel directly spawns the verified evaluator snapshot without a shell), and a `nebis-evaluator-receipt/v1` receipt bound to the run's evaluator/input digests (a checker with no assertions, no valid receipt, a self-reported receipt without `evaluatorPath` (`replay-evaluator-self-reported`), or a candidate sample that failed a required assertion is rejected; a checker that declares assertions and emits consistent receipts is accepted as evidence about that contract, even if those assertions are weak; legacy cards run but stay out of L2 unless `REPLAY_ALLOW_LEGACY_EVALUATOR` is set; historical runs that lack recorded `evidenceLevel`/`kernelExecuted` are not treated as independent L2 and must be re-run). Exit/binary cards use a one-sided Fisher exact test (or a pre-registered `min_pass_delta`); number/ratio cards use Welch's t with median/MAD/outlier diagnostics, and sample order is balanced/seeded with optional `REPLAY_SAMPLE_ISOLATION`. A default `beforeAfter` pair is only L1 structural material; an improved, contract-backed `replay run` is L2 behavior on the named task (a tie, regressed or non-significant run stays `unverified`); L3 effect claims require a recorded baseline/control evaluation and are not implied by either. See the [replay and promotion contract](docs/guides/replay-and-promotion.zh-CN.md) for the L1/L2/L3 and T0–T3 definitions and baseline procedure.

`nebis promote --projects <a,b> --write` promotes identical active memory claims seen in ≥ 2 distinct project roots into `~/.nebis/` without model calls. Preview first with `--json` to see `readiness` and `blockers` (for example `expired-in-source`); claims previously rolled back in user scope are skipped unless `--force` is given. Promotion is explicit, never automatic merging.

## Retention

Retention applies to both individual and team stores. `nebis gc --write` prunes aged queue files (`QUEUE_RETENTION_DAYS`), surplus skill versions (`VERSION_RETENTION`), old replay runs/closed batches/reports, and expired `usage.jsonl` entries while preserving active memory, skills, open batches, and rollback-pinned versions/runs. Pruned summary counts are preserved in `stats/daily.jsonl`; `.ledger-quarantine/` archives are retained and never auto-pruned.

Store snapshots use the `ops` subcommands `nebis ops backup [dir]` (preview; add `--write` to create) and `nebis ops restore <dir>` (preview; add `--write` to apply, or `--exact --write` to quarantine extra files absent from the backup into `.restore-quarantine/<stamp>/` for full consistency). They are not new top-level commands: backups live outside the store, carry a SHA-256 manifest, exclude lock/temp files and never overwrite an existing backup; restore verifies the manifest first, runs a post-restore consistency check, and by default (Safe mode) leaves files absent from the backup untouched. See [Scenario 6](docs/product/problem-scenarios.zh-CN.md) and the [backup and restore guide](docs/guides/backup-restore.zh-CN.md).

## The audit trail

`ledger.jsonl` is append-only and records every store mutation (`skill:write`, `proposal:*`, `memory:*`, `batch:pruned`, `gc:queue-pruned`, `hook:dropped`, `lock:stale-recovered`, `tx:quarantined`, `ledger:tail-repaired`). Each new record carries `seq`, a unique `eventId`, `prevHash` and a content `hash`; the first chained append to an older ledger writes a `ledger:anchor` over the legacy bytes. `nebis doctor` reports `ledgerIntegrity` defects and `nebis report --skill-admissions` refuses (exit 3) when the chain does not verify, so editing or deleting local JSON lines no longer looks like a healthy audit trail.

Audit is shared by every adoption path. The ledger also records `skill:admission` events from team exports, and `nebis report --skill-admissions` builds an offline audit report; a broken hash chain fails closed (exit 3). `nebis audit` lists stale or forced merges and `nebis audit --rollback` explicitly revokes them. The hash chain is local tamper evidence, not remote notarization. See [Scenario 6](docs/product/problem-scenarios.zh-CN.md).

## Observability and funnel reports

- `nebis doctor` and `nebis status` surface `hook:dropped` events so silent lock timeouts or misconfigurations never look like idle repositories.
- `nebis report` renders the end-to-end funnel (`capture → reflection → gate → consumption`) with refusal groupings (`expected`, `defect`, `policy`); `nebis report --skill-admissions` adds an offline `skillAdmissions` section from `ledger.jsonl` (`--json` / `--write` self-contained HTML); `nebis trace <id|skill|session>` traces one entity end-to-end.

## Concurrency and corrupt files

Read-modify-write paths take `.nebis/.lock` (hooks use `timeoutMs: 0` to skip instead of stalling host turns) and write atomically via temp file + rename. Lock files carry `{ pid, timestamp }`; a dead owner or an aged lock is recovered with a `.steal` marker and recorded as `lock:stale-recovered` in `ledger.jsonl`. A pending transaction journal (`.tx/active.json`) blocks durable store write commands until `proposal` recovery or `nebis doctor --recover-tx --write` resolves it: `doctor` rolls a VALID committed journal forward and a VALID prepared journal back (prepared memory accepts undo their uncommitted row) before clearing it; only CORRUPT/INVALID/UNKNOWN journals or an explicit `--abandon` are archived without recovery (which may leave partial store state). `nebis init` and `nebis doctor` report a torn final `ledger.jsonl` line without modifying it and point to `nebis doctor --repair-ledger --write`. A damaged hash chain, complete invalid JSON line, or torn tail makes ledger appends fail closed with stable `ERR_LEDGER_TORN`/`ERR_LEDGER_CORRUPT`/`ERR_LEDGER_CHAIN`/`ERR_LEDGER_LOCK`/`ERR_LEDGER_IO` codes; `doctor --strict` exits non-zero when Store↔Ledger reconciliation reports drift.

| File | Behavior when corrupt or invalid |
|---|---|
| `queue/*.jsonl`, `usage.jsonl`, `stats/daily.jsonl`, `replay/*` | Unreadable lines/files skipped and named in warnings |
| `memory.jsonl` | Read-only views keep parsing; `export --write` refuses (`exit 3`) |
| `ledger.jsonl`, `proposals/*` | Readable items kept; a torn final ledger line is tolerated for reading but blocks appends; `nebis doctor --repair-ledger --write` archives fsynced bytes under the ledger append lock, truncates, and logs `ledger:tail-repaired` (a `.ledger-quarantine/repair-pending.json` marker lets a later run finish an interrupted repair); `gc` stops pruning to protect rollback targets. Quarantine archives are retained and never auto-pruned by `doctor` or `gc`; delete them manually only after audit review. Exact restores keep extras in `.restore-quarantine/` (gitignored, retained) |
| `counter.json`, `batch.json`, `config.json` | `config.json` falls back to defaults; `counter`/`batch` heal on `record` and refuse on `status`/`reflect` |
| `SKILL.md` (conflict / `>256 KiB` / bad frontmatter) | Flagged by `doctor` and excluded from `export --write` |

### Scale and memory-index deferral

`memory.jsonl` is intentionally a flat append-only file with no derived index: recall parses memory rows and filters retired entries in memory, and never scans `ledger.jsonl` (a large audit ledger must not add recall cost). `packages/cli/test/perf-recall.mjs` pins two offline scale ceilings: 5,000 memory rows (3,000 active) with 20,000 ledger rows under a 2,500 ms budget, and 20,000 memory rows (12,000 active) with 80,000 ledger rows under a 6,000 ms budget, plus an 8× growth ceiling (3,000 ms floor) between the two; the reference fixture completes in roughly 0.3–0.35 s and 0.5–0.75 s. A derived memory index is deferred: revisit it only if a real store exceeds the 20k active-row fixture, p95 recall scan exceeds the budget on ordinary CI hardware, or recall starts reading ledger/history on the hot path; keep `memory.jsonl` canonical and rebuild any index atomically.

## Known limitations

The consolidated catalogue is [docs/product/known-limitations.zh-CN.md](docs/product/known-limitations.zh-CN.md). Key boundaries: static findings are heuristic (not runtime conformance or general prompt-injection detection), Windows path/junction behavior is covered by the `windows-e2e` job in GitHub Actions CI (`windows-latest`) for `SPEC-29`..`SPEC-37` and Windows path round-trips rather than a local physical Windows machine, container replay and real-host checks have the limits below, and feedback never silently reorders recall.

- **Recall quality is offline and bounded**: relevance, applicability, conflict/duplicate/expiry/paused hints and ranking use local lexical/BM25/alias/concept signals and deterministic synthetic fixtures only; `npm run eval:gate` enforces recall/effectiveness floors, but these metrics do not establish real-host behavior, real-user value or L3 effect. Recall never writes feedback or auto-fixes duplicates/conflicts; governance and lifecycle actions remain explicit. Recorded metrics live in [Recall quality & offline gates](docs/testing/recall-quality.zh-CN.md).
- **Scenario guide is maintainer-verified, not user-tested**: commands in the [problem scenarios](docs/product/problem-scenarios.zh-CN.md), [scenario validation standard](docs/product/scenario-validation.md), and [first-value guide](docs/guides/first-value.zh-CN.md) are reproduced in isolated temporary directories; real user feedback on command copyability, first-run time and concept burden has not been collected yet (unverified). Maintainer isolation runs and `npm run verify:scenarios -- --json` (`isolated-cli-e2e`) are not real-user validation, real-host E2E or L3 effect evidence. See [Troubleshooting](docs/operations/troubleshooting.md) for symptom-based recovery; runtime controls and `nebis-event/v1` evidence boundaries are in [Runtime evidence & controls](docs/testing/runtime-conformance.md).
- **Auto-merge scope**: `AUTO_MERGE_MEMORY_ADD` is `false` by default (safe-by-default). When explicitly enabled (`true`), `reflect --done` automatically adopts low-risk memory additions (`scope: memory`, `action: add`) with declared and derived confidence ≥ `medium` backed by independent trusted (`native-hook`/`plugin`) observations, and refreshes `nebis-memory` when no conflicts or other skill changes are pending (`skills`/`amend`/`retire` never auto-merge). Proposals embedding secrets or attempting to shadow a mandatory team policy skill are classified as `critical` and cannot be auto-merged or bypassed with `--force`. In team mode, `nebis-team.json` `policy` force-overrides same-name local `config.json` security and publish switches (local config cannot relax or disable team constraints) and can optionally enforce `policy.skills.verificationRules`, `requireDigest`, offline Ed25519 `requireSignature` (`nebis-registry keygen`, `sign`, `verify`; the kernel recomputes the manifest release digest and trusts only `policy.skills.trustedPublicKeys`, never a local environment key), and `staticFindings: "block"` to turn heuristic `bypass-phrase`/`second-control-layer` warnings into blocking findings (`secret`/`local-path` remain hard red lines). Static findings are labelled `heuristic` and `runtimeConformance` stays `unobserved` unless runtime telemetry is explicitly ingested; they prove C1–C3 release integrity, policy admission and content diagnostics, not runtime permission conformance or general prompt-injection detection. Multi-file `proposal accept` uses a `.tx/active.json` crash-recovery journal.
- **The gate verifies provenance, not truth**: A default before/after pair is just two examples a person wrote; it was never run. Replay requires an independent kernel-executed Evaluator Contract (`contract.assertions` + `evaluatorPath` executed from a verified snapshot + a `nebis-evaluator-receipt/v1` receipt bound to evaluator/input digests; self-reported receipts without `evaluatorPath` fail closed), checks `candidateHash`, non-zero exits, balanced seeded sample order, workspace-state isolation, and attempt counts, recomputes the verdict from recorded samples, binds the full run (`runDigest`) to the hash-chained ledger, binds declared evaluator/fixture inputs with pre/post `inputDigest`, and counts selection attempts from the ledger (deleting a run file does not reset the count); legacy runs without `runDigest` or without assertions/receipts are no longer silently accepted as L2. Exit/binary gates use a one-sided Fisher exact test (or a pre-registered `min_pass_delta`), and number/ratio gates use Welch's t plus robust statistics/outlier warnings. The contract proves assertions, receipts and input binding exist; it still cannot prove the assertions test the right behavior, detect a deliberately consistent hollow checker, or find semantic prompt leakage. Release signatures and policy checks cover the integrity and admission of a managed catalogue, not runtime permission conformance or general prompt-injection detection; heuristic content findings are not proof of safety.
- **Capture & attribution**: Without `transcript_path` or task hooks, `Stop`-only hosts report `unknown`; multi-task Codex sessions retain session-level totals when per-task timestamps are missing; DSH plugin only treats `source.kind === 'user'` as human corrections.
- **Isolation & containers**: Replay passes only allowlisted environment variables into the container. Running a non-isolated `local` replay via `nebis replay run` requires explicitly passing `--allow-unsafe-local`; with `REPLAY_REQUIRE_ISOLATION` on, a task whose executor resolves to local is refused before any command is spawned even with that flag. Docker replay has no network, mounts the project read-only by default (use a `"snapshot"` copy when a build must write), and always adds `cap-drop ALL`, `security-opt no-new-privileges`, `pids-limit 256`, and `memory 1g`. Resource flags in `executor.args` are bounded (`cpus` ≤ 8, `memory` ≤ 8g, `memory-swap` ≤ 16g and ≥ `memory` with `-1` refused, `pids-limit` ≤ 1024, `shm-size` ≤ 1g, `ulimit` only `nofile`/`nproc` up to 65536). Capability dropping is kernel-owned: `executor.args` cannot override that `cap-drop` baseline. A snapshot is rebuilt from the Git-tracked files for every baseline and candidate sample, so one sample cannot contaminate the next; untracked custom credential files are not copied, `executor.snapshot.exclude` can exclude more tracked files, and a non-Git directory fails closed unless `executor.snapshot.include` names the files to copy. A GitHub Actions job runs positive and negative integration tests against a real Docker daemon (`NEBIS_TEST_DOCKER=1`).
- **Memory & export caps**: `nebis-memory` renders at most `MAX_MEMORY_ENTRIES` (`100`) active claims and truncates claims at `500` chars (`…`); `tier: domain`/`case` skills load via `nebis-index` instead of direct linking.
- **Skill package and ledger boundary**: manifests that predate `packageDigest` stay verifiable by `SKILL.md` only until the team pins the whole-package digest (policy `requirePackageDigest` can force it); `export --write` freezes verified team skills into read-only `<store>/exports/snapshots/<packageDigest>/<skill>/` snapshots before linking, and `export --pack --write` seals the verified bytes alongside `pack-manifest.json` (with `nebis doctor --json` reporting `staleExports` for revoked links/packs and `ledgerReconciliation` for Store↔Ledger drift). Ledger hash chaining detects edits after the first chained append (legacy rows are anchored once); it is local tamper evidence, not a remote notarization service. Use externally stored Ed25519 signed `nebis-ledger-checkpoint/v1` checkpoints to detect full-chain rewrites or truncations: `nebis ops ledger checkpoint create|sign|verify` (also exported from the package API) keeps checkpoints outside the store, requires a trusted public key by default, and refuses legacy (unchained) checkpoints. `ops restore` rolls `ledger.jsonl` back to the backup point and prints a checkpoint note; it is a per-file overwrite, not a cross-file transaction.
- **Team admission view and user scope**: `recall`/`promptContext`/MCP `recall`/`nebis skills`/`trace` consume the shared admitted team-skill view; denied, static-blocked, mandatory-denied and revoked team skills are not listed or injected (active exemptions still apply). Inherited parent skills and parent problems enter the same diagnosis/validation as the root's own skills, and `remote team validate` page checks use the merged effective policy. `export`/`export --pack` record admitted content digests in `skill:admission.contentDigests` and refuse with `team-content-changed` when a skill file changes after admission. **User scope is gated by team admission**: when a team source is configured, `export`, `export --pack` (including `--scope user` and the default user-scope pack) and user-scope auto-export run the same preflight; a same-named local/user skill colliding with team `deniedSkills` or `revoked` is refused with `ERR_SKILL_ADMISSION` (REVOCATION-001). Residual boundaries: non-colliding user skills still export as personal knowledge, admission happens before writes and does not stop an already-loaded host copy or a running agent; versioned revocation tombstones, host-copy/digest cleanup, self-contained pack manifests and next-load/new-session revocation semantics are implemented and documented in Known limitations. Local `SKILL_VERIFICATION_RULES` may only tighten team verification to `replay`, never downgrade it to `before-after`.

## Verifying on a real host

- **Claude Code, Codex CLI, opencode**: run `node scripts/verify-host-e2e.mjs all --json` (or one host id). It isolates `HOME`/`USERPROFILE` and host config dirs, runs the real host against a local loopback model stub (no real model, credentials or network), and requires trigger → capture → process → return evidence; supply `NEBIS_CLAUDE_BIN`, `NEBIS_CODEX_BIN` or `NEBIS_OPENCODE_BIN` when a binary is not on `PATH`. Current version/date/command evidence is in [docs/testing/product-validation.zh-CN.md](docs/testing/product-validation.zh-CN.md); fixture tests are not real host evidence.
- **Cross-agent knowledge reuse (P1-04)**: run `node scripts/verify-cross-agent-reuse.mjs all --json` (or one host id) to migrate/export one local store into the three real-host projects and check same-version recall, stale-decoy exclusion and cross-project isolation. It reports missing host binaries as `skipped` (never passed); fixtures stay offline in `npm test`. Evidence is in [docs/testing/cross-agent-reuse-validation.zh-CN.md](docs/testing/cross-agent-reuse-validation.zh-CN.md); opencode 2.x automatic recall injection is not supported and is recorded as manual-CLI recall only.
- **Codex CLI**: `nebis adapters --apply --write --tool codex` writes `~/.codex/hooks.json`. Trust cannot be granted from a command line; open `codex` and run `/hooks` to trust the hook.
- **Windows**: Support for directory links (`junction`), The shell (`cmd.exe /d /s /c`), hook
command quoting (`CommandLineToArgvW`), and redirect detection (`isLink`) is implemented and covered by the `windows-e2e` job in GitHub Actions CI (`windows-latest`), including the `SPEC-29`..`SPEC-37` control-plane suites and Windows path/junction round-trips; it has not been executed on a local physical Windows machine.
- **DeepSeek Harness**: `DeepSeek Harness: a real turn` re-verified on DSH 0.4.0-rc.1 in an isolated desktop profile with `@nebis/dsh@0.6.6`, `@nebis/cli@0.6.9`, `autoRecall: true`, and a local loopback model stub (`2026-12-29`): `agent/pre-step` injected 3 active user memories into `stats/recalls`, `session/event` (`turn/end`) recorded `tool=deepseek-harness, source=plugin`, and `nebis doctor --json` reported `verdict=live` with `ledgerReconciliation` ok (verified auxiliary).
- **ZCode**: The optional desktop test (not part of `npm test`; `node packages/cli/test/zcode-desktop.mjs /Applications/ZCode.app/Contents/Resources`) verifies hooks, recall, S1/S2, recurrence, health, and uninstall with a loopback model stub; verified auxiliary (historical evidence, not re-run in P0-06).
- **WorkBuddy desktop**: Verified on WorkBuddy 5.13.2 (macOS): `~/.workbuddy/mcp.json` accepted, first connection trusted in MCP 服务管理, 3/3 tools enabled (`recall`, `capture`, `list_assets`), a real model `capture(write:true)` recorded `tool=workbuddy, source=agent`, and after `proposal accept` + `export --pack workbuddy --write` both zips uploaded via 上传技能 (security scan: no risk) and the next task loaded `nebis-memory` and `recall` hit the new claim. Verified auxiliary (historical evidence, not re-run in P0-06). See [the quickstart](docs/workbuddy-quickstart.zh-CN.md).

Exact versions and dates are recorded with sanitized evidence in [docs/testing/product-validation.zh-CN.md](docs/testing/product-validation.zh-CN.md) and indexed in [Version compatibility](#version-compatibility); a past run is evidence for that host version and date only. Re-run the script to observe current local status, and keep Windows and untested combinations marked unverified as listed in [Known limitations](docs/product/known-limitations.zh-CN.md).

### npm: a scope and seven trusted publishers

Releases publish via `.github/workflows/release.yml` using npm **Trusted Publisher** (OIDC `id-token: write`, Node 24 / npm ≥ 11.5.1). No stored token is required by default; an optional one-shot `NPM_TOKEN` fallback for a never-published package is used only when a `workflow_dispatch` explicitly enables `allow_bootstrap_token=true`.

## Open decisions

### B1 — should a low-risk change merge without a human?

**Today:** Off by default (`AUTO_MERGE_MEMORY_ADD: false`) so every merge requires manual `proposal accept`. When explicitly enabled (`AUTO_MERGE_MEMORY_ADD: true`), `reflect --done` automatically adopts low-risk memory additions (`scope: memory`, `action: add`) whose declared and derived confidence reach at least `medium` (declaring `high` still requires derived `high`), backed by independent observed `native-hook`/`plugin` sessions (`forced: true`), and safely exports `nebis-memory` when there are no conflicts or other pending skill changes.

### B2 — is a T+7 daemon worth having?

**Today:** No daemon. `nebis audit` runs on demand or via an external weekly schedule (`nebis schedule`).

### B3 — should the scheduler be built in?

**Today:** The kernel has no daemon; `nebis schedule --emit cron|launchd` prints templates to stdout without installing timers.

### B4 — how strong should the semantic scan be?

**Today:** A 19-pattern denylist escalates obvious gate-bypass phrases to `high`, plus a structural rule refuses `second-control-layer` reviewer instructions on both skills and memory claims regardless of `--force`. All write entrypoints (`add`, `import`, MCP `capture`, `propose`) and `publish` also block common secret formats.

## Packages

Seven packages live in this workspace. `@nebis/cli` and `@nebis/nebis` stay lockstep-versioned; peripheral packages use independent SemVer (RFC-0002):

| Package | Version | Role |
|---|---|---|
| `@nebis/nebis` | `0.7.0-beta.1` | Metapackage for `npx @nebis/nebis` (lockstep with `@nebis/cli`) |
| `@nebis/cli` | `0.7.0-beta.1` | Zero-dependency local CLI kernel (`nebis`, `nebis-mcp`, `nebis-ui`) |
| `@nebis/skill` | `0.6.9-beta.0` | `nebis` skill for Agent Skills |
| `@nebis/dsh` | `0.6.7-beta.0` | DeepSeek Harness Cordis plugin |
| `@nebis/opencode` | `0.6.5-beta.0` | opencode plugin |
| `@nebis/registry` | `0.6.7-beta.0` | Offline team knowledge registry |
| `@nebis/provider-gbrain` | `0.6.7-beta.0` | External gbrain remote provider (`remote-provider/v1`), not imported by the kernel |

## Releasing

The seven packages publish via CI (`Trusted Publisher` OIDC, provenance enabled) with core lockstep (`@nebis/cli` + `@nebis/nebis`) and independent SemVer for peripheral packages (`@nebis/skill`, `@nebis/dsh`, `@nebis/opencode`, `@nebis/registry`, `@nebis/provider-gbrain`):

1. Bump the target package version(s) (keeping `@nebis/nebis` and its `@nebis/cli` dependency exact-matched when releasing the kernel), update `package-lock.json`, then run `node .github/scripts/release.mjs dry-run`. The release script validates all workspace versions, the exact `@nebis/cli` pin, root version and `node_modules` links in `package-lock.json` before packing. If `@nebis/skill` or `@nebis/opencode` changed without a bump, same-version changed content is refused; bump before `vX.Y.Z`.
2. Ensure each package has a Trusted Publisher configured on npmjs.com (workflow `release.yml`, environment `release` if used).
3. Push `vX.Y.Z` (core + all unpublished peripheral packages at their own manifest versions) or `@nebis/<dir>@X.Y.Z` (single peripheral package) to trigger `.github/workflows/release.yml`. `vX.Y.Z` requires `@nebis/cli`/`@nebis/nebis` to match the tag; already-published historical peripheral versions are skipped only when the published tarball integrity matches local content. Same version with different content fails with `version-reused-with-changed-content` and must be bumped; a historical peripheral without `gitHead` is skipped only when its content integrity matches, otherwise it fails with a bump message. `npm publish` runs with `--ignore-scripts`.
4. Before publishing, the workflow checks that a tag points at `HEAD` and that the commit is an ancestor of `origin/main`; `verify` then checks `gitHead`, tarball SHA-512 and an isolated install. After `verify`, `release-manifest.json` is written and uploaded as the `release-manifest` artifact with `schema`, `tag`, `ref`, `gitSha`, `generatedAt`, `workflowRun`, `coreLockstep`, and per-target `version`, `integrity`, `gitHead`, `provenance`, `files[]`, `packageDigest` and publish/verify `status`; it lists the actual release targets.
5. `release.yml` uses `concurrency` keyed by ref with `cancel-in-progress: false`, `environment: release` on `publish`, top-level `contents: read` with `id-token: write` only on `publish`, and no `secrets: inherit`. `workflow_dispatch` defaults to `dry_run=true`; branch dispatch requires explicit `packages` from the seven directories, passed via `env` and validated (never interpolated into shell), and can publish only with explicit `dry_run=false` plus `allow_untagged_publish=true`. `DISCLOSURE_DENY` is optional and reports `not checked` when unconfigured.
6. OIDC is the default and no stored token is required. An optional one-shot `NPM_TOKEN` fallback for a never-published package is used only when `workflow_dispatch` explicitly sets `allow_bootstrap_token=true` (mapped to `NPM_PUBLISH_TOKEN`); the repository has no configured secrets by default.
7. History: `v0.6.3` has no cli/nebis/skill artifacts because publishing failed; `v0.6.4`/`v0.6.5` published npm artifacts carry `gitHead` values absent from current `main`, while their tags point at rewritten commits. Those historical artifacts are not rewritten; the fix is a new release (`0.6.9+`) plus maintainer-owned external GitHub settings: a tag ruleset forbidding moves/deletes of `v*`, `main` branch protection, and optional `release` environment approval. `@nebis/provider-gbrain@0.6.2` was historically published without `gitHead`/provenance and is tolerated only as a same-content legacy skip.

## Development

Requires Node.js ≥ 20. Run `npm ci && npm run build` first; from the repository root, `node packages/cli/bin/nebis.mjs --help` runs the built `dist/` artifacts without global version drift, `npm run smoke` runs fast core checks, and `npm test` runs the full suite (including the build prerequisite). `npm test` also runs the split smoke subsystems (`smoke-scope-team`, `smoke-contracts-cli`, `smoke-wiring`, `smoke-replay-selection`, `smoke-adapters`), checks that `packages/dsh/client.js` matches `packages/dsh/src/client/` via `npm run client:check`, and includes `npm run bench` performance budgets (hook queue scan and DSH panel polling). Run `npm run typecheck` for TypeScript checks, `npm run eval:offline` for offline quality benchmarks, `npm run eval:gate` for the CI regression floor check, `npm run eval:task-effect -- --json` for the three-arm synthetic task-effect evaluation (not L3 evidence), and `npm run quality` for the consolidated quality report. Run `npm run verify:scenarios -- --json` for the isolated S1–S6 product scenario suite (`nebis-scenario-validation/v1`), and keep docs-sync/rfc-guards/host-support/version-compatibility/cross-agent-reuse/first-value/defaults-sync green when editing docs or behavior. Rebuild the DSH browser bundle with `npm run client:build` after editing `src/client/`. The documentation index is [docs/README.md](docs/README.md); historical records live under [docs/archive/](docs/archive/README.md).

## License

MIT. See [LICENSE](./LICENSE).
