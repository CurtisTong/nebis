# Problem Scenarios & Adoption Paths

**English** | [简体中文](./problem-scenarios.zh-CN.md)

Use this guide to decide whether `nebis` fits your workflow and which commands to start with. All paths share one offline store, one effective policy engine, and one hash-chained `ledger.jsonl`. The Chinese edition [problem-scenarios.zh-CN.md](./problem-scenarios.zh-CN.md) carries the exhaustive per-step JSON assertions.

> **Honesty note**: Real external user trials of these scenarios have not yet been collected (`unverified`). Local fixture runs and loopback host tests are not proof of real-host E2E or real-world L3 effectiveness. Run write commands in an isolated temp directory with isolated `HOME`/`USERPROFILE` first.

---

## Quick Path Selector

| Path | Best for | Not suitable for | Start commands |
| --- | --- | --- | --- |
| **1. Individual Local Rules** | One developer keeping reviewed rules/SOPs in `.nebis/` or `~/.nebis/` | Expecting autonomous rule generation or cloud sync | `init`, `add`, `import`, `today`, `proposal`, `export`, `recall` |
| **2. Multi-Agent Reuse** | Sharing one store across Claude Code, Codex CLI, opencode, or MCP hosts | Expecting automatic recall injection in `opencode 2.x` (manual recall only) | `setup` / `adapters --apply`, `export --write`, `doctor`, `recall` |
| **3. Signed Team Git Catalogue** | Small teams enforcing offline Ed25519 signatures, whole-package digests, revocations, and policy allow/deny lists in CI and on developer machines | Teams requiring hosted SaaS RBAC/SSO, remote notarization, or mid-turn runtime interception | `NEBIS_TEAM_DIR`, `remote team validate`, `doctor --skills`, `export --write`, `report --skill-admissions` |
| **4. Replay & Promotion** | Teams gating skill edits with L2 Evaluator Contract replays or promoting rules across repos | Claiming mock or synthetic benchmark scores prove L3 real-world gain | `replay run`, `propose`, `proposal show/accept`, `promote --projects` |
| **5. Audit, Backup & Retention** | Operators needing tamper-evident local logs, external Ed25519 ledger checkpoints, and reversible maintenance | Treating local checkpoints as remote third-party notarization | `ops backup`, `ops restore`, `ops ledger checkpoint`, `audit`, `gc` |

---

## Disambiguating Taxonomy Labels

`nebis` uses distinct labels for orthogonal concepts—do not conflate them:

- **Gate Verification Tiers (`T0–T3`)** describe what evidence a proposal submits (`T2` `beforeAfter` = **L1** structural material, **not L2**; `T3` `replay` = **L2** task behavior check, **not L3**).
- **Host Capability Levels (`H0` / `H0*` / `H1`; legacy JSON `tier`: `T0` / `T0*` / `T1`)** describe a coding host's hook/plugin surface (`H0` full hooks, `H0*` per-turn hooks without `SessionEnd`, `H1` plugin/MCP only). They are distinct from gate tiers (`T0–T3`) and do **not** imply verification or official commitment.
- **Host Support Levels** (`committed`, `verified-auxiliary`, `preview`, `unverified`) record actual verification status.
- **Supply-Chain Trust Levels (`C1–C4`)**: `nebis` verifies `C1–C3` offline (integrity/signature, policy/revocation, evidence/audit); `C4` (`runtimeConformance`) is always reported as `unobserved`.
- **Knowledge lifecycle states** (`Captured`/`Proposed`/`Active`/`Expiring`/`Paused`/`Archived`/`Revoked`) are orthogonal to verification levels (`L1`/`L2`/`L3`/`unverified`/`not-applicable`). `Active` does not mean applicable everywhere; `Verified` does not mean correct; a recall hit does not mean an agent should adopt it.

---

## Scenario 1 · Individual First Loop

**Applicable**: a single developer capturing a rule or imported note, reviewing it, exporting it, and verifying recall.

**Not applicable**: expecting automatic host capture from `add`/`import` (they record `source: "human"`/`"agent"`), or expecting automatic merge.

**Reproducible commands**:

```bash
nebis init --scope project --json
nebis add "Always run offline tests before release" --when "releasing" --tags release --draft --json
nebis import --file notes.md --draft --write --json
nebis proposal list --json
nebis proposal show <id> --json
nebis proposal accept <id> --json
nebis export --write --json
nebis recall "release" --json
```

**Success criteria**: `import --draft --write` creates pending proposals only (`applied: false` until accept); `proposal accept` returns `applied: true`; `export --write` writes `.nebis/skills/nebis-memory/SKILL.md` and host-visible links; `recall --json` returns `contract` and `details`.

**Limitations**: `AUTO_MERGE_MEMORY_ADD` defaults to `false`; exit `3` means a gate refusal (do not `--force` around structural checks). Manual capture does not produce native hook evidence.

**Evidence boundary**: maintainer-isolated rehearsal in temp dir with isolated `HOME`/`USERPROFILE`; not real-host E2E, not real-user trial, not L3.

---

## Scenario 2 · Individual Daily Maintenance & Governance

**Applicable**: reviewing `today`, conflicts/duplicates/expiry, rolling back a mistaken merge, and inspecting per-skill health.

**Not applicable**: automatic conflict repair, automatic recency weighting, or automatic ranking changes from feedback.

**Reproducible commands**:

```bash
nebis today --json
nebis knowledge --days 30 --json
nebis conflicts --json
nebis stale --days 30 --json
nebis health --json
nebis knowledge govern --action pause --id <versionId> --reason "review" --json < decision.json
nebis knowledge govern --write --json < decision.json
nebis proposal rollback <id> --write --json
```

**Success criteria**: `governance.items[]` carries previewable `nextCommand`/`commands[]`; preview returns `reviewToken`; `--write` with that token persists `reasonCodes`/context snapshots to audit; read-only commands do not mutate storage.

**Limitations**: duplicate detection is deterministic lexical (can miss semantic duplicates); cross-scope duplicates are outside a single `knowledge` review; feedback is read-only and never silently reorders recall.

**Evidence boundary**: isolated fixture tests (`governance`, `feedback-loop`, `knowledge-review`), not real-user trials or real-host E2E.

---

## Scenario 3 · Multi-Agent Cross-Host Sharing

**Applicable**: one store shared across committed hosts (Claude Code, Codex CLI, opencode) or MCP hosts.

**Not applicable**: automatic recall injection in `opencode 2.x` (manual recall only); hosts without adapters (VS Code Copilot, Windsurf, Cline, Zed); Cursor is `preview` config-only.

**Reproducible commands**:

```bash
nebis setup --tool claude-code --write
nebis adapters --apply --tool codex --scope project --write
nebis adapters --apply --tool opencode --scope project --write
nebis export --write --json
nebis doctor --json
nebis recall "keyword" --json
nebis mcp --examples --host workbuddy
```

**Success criteria**: `doctor --json` shows adapter state and diagnostics (`configured-never-triggered` is expected before a real session); exported files exist in host-visible directories; `recall` hits the same active knowledge.

**Limitations**: plugin/CLI calls use `PATH`/explicit command without automatic version negotiation; `configured-never-triggered` is not evidence of a successful hook run; loopback stub verification is not a real LLM evaluation.

**Evidence boundary**: fixture tests are not real-host E2E; committed host evidence (`2026-12-27`) used a local loopback model stub and only covers those tested versions. Auxiliary hosts carry historical evidence.

---

## Scenario 4 · Signed Team Git Catalogue & CI Gate

**Applicable**: teams sharing a read-only Git repo with `nebis-team.json`, `nebis-team.sig`, and `skills/<name>/`, checked in CI and on developer machines.

**Not applicable**: hosted SaaS RBAC/SSO, remote notarization, mid-turn runtime interception, or pulling team skills into user scope.

**Reproducible commands**:

```bash
export NEBIS_TEAM_DIR=/path/to/team-repo
nebis remote team validate --dir "$NEBIS_TEAM_DIR" --json
nebis doctor --skills --json
nebis export --write --json
nebis report --skill-admissions --json
```

**Success criteria**: validation verifies Ed25519 signature, `packageDigest`, revocations/mandatory digests; `doctor --skills` reports per-skill trust with `runtimeConformance: "unobserved"`; tampered/denied/revoked sources make `export --write` exit `3` and record `skill:admission` denial events.

**Limitations**: team policy is read-only and overrides same-name local security switches; user scope runs the same preflight for same-name collisions; revoked running-agent copies cannot be evicted mid-session; local hash chain is not remote notarization.

**Evidence boundary**: offline validation and isolated fixture tests; real-team pilots and RFC-0003 Stage 1→2 feedback remain uncollected.

---

## Scenario 5 · Verification & Promotion (Replay / Promotion)

**Applicable**: gating skill edits with L2 Evaluator Contract replays and promoting repeated claims across project stores.

**Not applicable**: claiming synthetic/mock benchmarks or `beforeAfter` material are L2/L3, or unisolated Docker/local replay without explicit opt-in.

**Reproducible commands**:

```bash
nebis replay --examples
nebis replay run <task> --allow-unsafe-local --json
nebis proposal show <id> --json
nebis propose --file proposal.json --json
nebis promote --projects /path/a,/path/b --json
```

**Success criteria**: L2 requires a valid Evaluator Contract/receipt, measured baseline, statistical significance, and no `state-contaminated`/`below-min-effect` refusal; `beforeAfter` alone is L1; rejections list stable reason codes (e.g. `replay-evaluator-unbound`, `replay-evaluator-contract-missing`).

**Limitations**: a declared checker emitting consistent valid receipts can still pass; the contract proves binding/assertions/receipt, not that assertions measure correct behavior. There is no recorded real L3 result; `mock-non-causal` benchmarks are not L3.

**Evidence boundary**: offline deterministic tests and synthetic benchmarks; not real LLM task benefit.

---

## Scenario 6 · Retention, Backup & Audit

**Applicable**: cleaning old history safely, backing up/restoring stores outside the store, verifying external ledger checkpoints, and auditing stale merged items.

**Not applicable**: remote notarization, cross-file atomic restore, overwriting existing backups, or automatic cleanup of quarantine archives.

**Reproducible commands**:

```bash
nebis gc --json
nebis gc --write --json
nebis ops backup "$HOME/nebis-backups/backup-1" --json
nebis ops backup "$HOME/nebis-backups/backup-1" --write --json
nebis ops restore "$HOME/nebis-backups/backup-1" --json
nebis ops ledger checkpoint create --out /safe/checkpoint.json --json
nebis ops ledger checkpoint sign --in /safe/checkpoint.json --key <private-key> --out /safe/signed.json --json
nebis ops ledger checkpoint verify --in /safe/signed.json --public-key <public-key> --json
nebis audit --json
nebis report --json
```

**Success criteria**: `gc` previews before `--write`; backup writes `manifest.json` with SHA-256 entries and never overwrites an existing backup; restore previews first and verifies manifest hashes; checkpoint create/sign/verify requires `--out` outside all stores and verification requires a trusted public key (legacy unchained checkpoints refused).

**Limitations**: restore reverts `ledger.jsonl` to backup time and is not a cross-file transaction; local checkpoints detect local tampering but are not third-party notarization; quarantine directories are retained until manual audit.

**Evidence boundary**: isolated backup/restore and ledger tests; real external notarization and production scheduling are not provided.

---

## Documentation & Feedback Status

All commands above were reproduced by maintainers in isolated temp dirs. Real-user feedback on copyability, completion time, conceptual burden, and applicability accuracy is **uncollected (`unverified`)** and left for the pilot stage. For the full Chinese step-by-step guide, see [first-value.zh-CN.md](../guides/first-value.zh-CN.md); for boundary details, see [known-limitations.md](./known-limitations.md).
