# Product Scenario Validation Standard (SPEC-47)

| Field | Value |
| --- | --- |
| **Document ID** | SCENARIO-VALIDATION |
| **Status** | Active (2027-01-02, SPEC-47; companion to [Problem Scenarios & Adoption Paths](./problem-scenarios.md)) |
| **Scope** | Standard acceptance contracts for six end-to-end product scenarios (S1–S6), evidence classes and unverified boundaries |
| **Aggregate driver** | `scripts/verify-scenarios.mjs` — `npm run verify:scenarios -- --json` |
| **Report schema** | `nebis-scenario-validation/v1` |
| **Related documents** | [Problem Scenarios & Adoption Paths](./problem-scenarios.md) · [Host Support Levels and Real E2E Validation](../testing/product-validation.zh-CN.md) · [Cross-Agent Knowledge Reuse Validation](../testing/cross-agent-reuse-validation.zh-CN.md) · [Known Limitations](./known-limitations.md) · [SPEC-47](../spec-47-scenario-validation-suite.zh-CN.md) |

> **Honesty note**: the default suite runs isolated CLI workflows only. Its report is
> explicit that `evidenceClass` is `isolated-cli-e2e`: it proves the local command,
> storage and gate contracts below, not real-model L3 task benefit, physical Windows
> behavior, real OpenShell/Conduit backends or real-user pilot results. The suite
> never turns fixtures into real-host or L3 claims.

---

## 1. Purpose and Evidence Classes

The six scenarios below are the product-level acceptance contract for a release
candidate. Each scenario has explicit inputs, reproducible commands, assertions,
failure/refusal conditions, an evidence level and an unverified list.

| Evidence class | What it covers | What it does **not** prove |
| --- | --- | --- |
| `isolated-cli-e2e` | Built `packages/cli/bin/nebis.mjs` run in a fresh `mkdtemp` root with isolated `HOME`/`USERPROFILE`, cleared `NEBIS_TEAM_DIR`/`NEBIS_REMOTE_DIR`/`NEBIS_REMOTE_PROVIDER`/`DSH_PROFILE_DIR`, local fixture inputs and deterministic assertions. | Real host binaries loading hooks/plugins; real model reasoning; L3 causal task effect; physical Windows; real external sandbox/gateway backends; real user trials. |
| `real-host-loopback` | Optional `--real-hosts` path that chains the existing real-host scripts against a local loopback model stub when host binaries are installed. | Real model/network/provider behavior or L3 task effect; skipped hosts stay `skipped`, never `passed`. |

`L3` (`verified-effect`) is **never** emitted by this suite. Synthetic benchmarks,
CLI fixtures and loopback model stubs are not L3 evidence. Static capability findings
remain `heuristic`; runtime conformance that was not observed stays `unobserved`
(`runtimeConformance: "unobserved"`).

### 1.1 Isolation and offline contract

`scripts/verify-scenarios.mjs`:

- creates one `mkdtemp` root under the OS temp directory and per-scenario
  workspaces inside it;
- sets isolated `HOME` and `USERPROFILE` plus isolated `TMPDIR`/`TMP`/`TEMP`;
- clears `NEBIS_TEAM_DIR`, `NEBIS_REMOTE_DIR`, `NEBIS_REMOTE_PROVIDER` and
  `DSH_PROFILE_DIR` (and other `NEBIS_`/`DSH_`/host vendor variables) before
  invoking the CLI;
- invokes only the built `packages/cli/bin/nebis.mjs`;
- makes **zero network calls** in the default run;
- removes the temporary root on normal completion, failure signals and process
  exit; no personal store, real home directory or credentials are read or written.

### 1.2 Report contract (`nebis-scenario-validation/v1`)

```json
{
  "schema": "nebis-scenario-validation/v1",
  "verifiedAt": "ISO-8601 timestamp",
  "cliVersion": "packages/cli/package.json version",
  "nodeVersion": "process.version",
  "platform": "process.platform",
  "evidenceClass": "isolated-cli-e2e | real-host-loopback",
  "summary": { "total": 6, "passed": 6, "failed": 0, "skipped": 0 },
  "scenarios": [
    {
      "id": "S1",
      "name": "Personal first-use loop",
      "status": "passed | failed | skipped",
      "durationMs": 0,
      "assertions": [{ "name": "assertion text", "ok": true, "passed": true, "detail": "optional" }],
      "evidenceClass": "isolated-cli-e2e | real-host-loopback",
      "error": "only when failed"
    }
  ],
  "unverified": [
    { "area": "area id", "reason": "why it remains unverified", "requiredAction": "how to verify" }
  ]
}
```

CLI flags: `[--scenario S1|S2|S3|S4|S5|S6|all] [--json] [--real-hosts] [--help]`.
Default scenario selection is `all`; action failures set a nonzero exit code, and
invalid arguments exit `2`.

---

## 2. Scenario Acceptance Contracts

### S1 — Personal first-use loop

**Maps to**: [Problem Scenario 1 · Individual First Loop](./problem-scenarios.md#scenario-1--individual-first-loop).

**Inputs**: isolated project with `.git`; one human rule draft; a CLI name on the
isolated `PATH` so setup preflight is deterministic.

**Commands**:

```bash
nebis setup --tool claude-code --scope project --write --json
nebis add "<rule>" --when release --tags release,checklist --aliases release --draft --json
nebis today --scope project --json
nebis proposal accept <proposal-id> --scope project --json
nebis export --scope project --write --json
nebis recall "release offline tests checklist" --scope project --json
nebis doctor --scope project --json
```

**Assertions**:

- `setup` initializes the store, verifies host wiring and exposes preflight fields;
- `add --draft` creates a pending proposal (`draft: true`, `applied: false`);
- `today` lists the pending proposal;
- `proposal accept` applies it (`applied: true`);
- `export --write` writes `.nebis/skills/nebis-memory/SKILL.md` containing the rule;
- `recall --json` returns `contract.name = nebis.recall`, `contract.version = 1` and
  a hit containing the rule signature;
- `doctor --json` reports matching kernel version, reconciled project ledger and
  committed host metadata (`claude-code` support level `committed`).

**Failure / refusal conditions**: missing store initialization, draft applied
implicitly, proposal not listed by `today`, export missing the rule, recall miss, or
ledger reconciliation failure must fail the scenario.

**Evidence level**: `isolated-cli-e2e`. Setup wiring is a configuration check; no real
Claude Code process is invoked and no real-user 15-minute trial is claimed.

**Unverified**: real host trigger/capture, real model response, real-user trial.

### S2 — Personal knowledge maintenance and governance

**Maps to**: [Problem Scenario 2 · Individual Daily Maintenance & Governance](./problem-scenarios.md#scenario-2--individual-daily-maintenance--governance).

**Inputs**: isolated project, reflection threshold set to 2 for the fixture, two
recorded observations (S1 and S2 signals), two evidenced proposals (one rejected, one
accepted) and one expired candidate rule.

**Commands**:

```bash
nebis init --scope project --json
nebis record --source plugin --scope project --json   # two observations with S1/S2 signals
nebis reflect --compact --scope project --json
nebis propose --file <proposal.json> --scope project --json
nebis proposal reject <id> --reason "duplicate candidate" --scope project --json
nebis proposal accept <id> --force --scope project --json   # after human review of agent evidence
nebis reflect --done --scope project --json
nebis add "<expired rule>" --valid-until 2020-01-01 --draft --scope project --json
nebis proposal accept <expired-id> --scope project --json
nebis stale --scope project --json
nebis knowledge --scope project --json
nebis knowledge govern --scope project --action archive --id <knowledgeId> --reason expired --reason-codes expired --json
nebis knowledge govern --scope project --action archive --id <knowledgeId> --reason expired --reason-codes expired --write --review-token <token> --json
nebis audit --scope project --json
```

**Assertions**:

- two records open a reflection batch at threshold and `reflect` reports `due: true`
  with a `nebis propose --file ...` next command;
- evidenced proposals can be explicitly rejected and accepted into the active store;
- `stale` reports the expired version with reason `expired`;
- `knowledge` exposes governance preview items and version state;
- `knowledge govern` preview returns a 64-hex `reviewToken` with `written: false`;
- `knowledge govern --write` with that token archives the version and records an
  `audit` governance memory event.

**Failure / refusal conditions**: recording below threshold without an open batch,
missing evidence proposal accepted silently, `knowledge govern --write` without a
valid review token, stale mutation (read-only command changes data), or missing audit
event must fail the scenario. This scenario does not bypass human review gates; the
`--force` step is explicit human confirmation of agent-asserted evidence.

**Evidence level**: `isolated-cli-e2e`; records are manual fixture inputs with
`source: plugin`/`agent`, not real host-hook capture.

**Unverified**: real host capture quality, semantic duplicate detection accuracy,
real-user maintenance effort, L3 effect.

### S3 — Multi-agent cross-host reuse

**Maps to**: [Problem Scenario 3 · Multi-Agent Cross-Host Sharing](./problem-scenarios.md#scenario-3--multi-agent-cross-host-sharing).

**Inputs**: one source project store with an active rule (unique signature), an
expired decoy rule, a separate project with another rule, and three isolated host
projects (`.claude/skills`, `.codex/skills`, `.opencode/skill`) copied from the source
store.

**Commands**:

```bash
nebis init --scope project --json
nebis add "<active rule>" --when "neon deployment" --tags deploy,neon --aliases canary --draft --json
nebis proposal accept <active-id> --scope project --json
nebis add "<expired decoy>" --valid-until 2020-01-01 --draft --json
nebis proposal accept <decoy-id> --scope project --json
nebis export --scope project --tool agents --write --json
nebis export --scope project --tool claude-code --write --json
nebis export --scope project --tool codex --write --json
nebis export --scope project --tool opencode --write --json
nebis recall "neon deployment checklist" --scope project --json
```

**Assertions**:

- source export contains the active signature and omits the expired decoy;
- each host export writes `nebis-memory/SKILL.md` byte-identical to the source
  (SHA-256 equal), contains the active signature and omits the stale decoy;
- repeated export is idempotent (`unchanged`);
- `recall` on every host returns the same `knowledgeId` and version as the source;
- expired decoy recall never hits on any host;
- a rule from the separate project is not readable from any host project, while the
  separate project can recall its own rule.

**Failure / refusal conditions**: hash divergence across hosts, non-idempotent
export, stale decoy export/recall, cross-project leakage, or inconsistent
`knowledgeId`/version must fail the scenario.

**Evidence level**: `isolated-cli-e2e`. This verifies store export/recall consistency,
not real Claude Code/Codex/opencode processes or automatic recall injection in a
real host. Real-host loopback cross-agent evidence remains in
`scripts/verify-cross-agent-reuse.mjs` and the cross-agent validation record.

**Unverified**: real host process loading, `UserPromptSubmit` injection in a real
host, opencode 2.x automatic recall (known limitation), real model effect.

### S4 — Team Git skill supply-chain gate

**Maps to**: [Problem Scenario 4 · Signed Team Git Catalogue & CI Gate](./problem-scenarios.md#scenario-4--signed-team-git-catalogue--ci-gate).

**Inputs**: a temporary team repository with `skills/supply-gate/SKILL.md` plus an
auxiliary file, an Ed25519 keypair, a manifest pinning `sha256` and whole-package
`packageDigest`, policy requiring signatures and package digests, and a signed
`nebis-team.sig` envelope.

**Commands**:

```bash
nebis init --scope project --json
nebis remote team validate --dir <team-dir> --json
# tamper skills/supply-gate/SKILL.md after signing
NEBIS_TEAM_DIR=<team-dir> nebis export --tool agents --scope project --write --json
```

**Assertions**:

- `remote team validate` passes for the signed manifest and reports the skill as
  `admitted`;
- tampering the skill makes team validation exit `1`;
- `export --write` with `NEBIS_TEAM_DIR` set exits `3` and refuses admission;
- `ledger.jsonl` contains a `skill:admission` event with `ok: false`, decision
  `admission: "denied"` and non-empty mismatch reasons for `supply-gate`.

**Failure / refusal conditions**: signature/Digest validation false pass, tampered
skill export success (non-`3` exit), or missing `skill:admission` denial record must
fail the scenario. Do not use `--force` to bypass structural admission refusal.

**Evidence level**: `isolated-cli-e2e`; local Ed25519 crypto and policy validation.
No hosted RBAC/SSO, remote Git server or third-party notarization is involved.

**Unverified**: real team pilot, RFC-0003 Stage 1→2 feedback, real Git/CI remote,
modification of running-agent copies.

### S5 — Runtime policy compilation, PreToolUse and evidence isolation

**Maps to**: runtime security controls supporting [Problem Scenario 3](./problem-scenarios.md#scenario-3--multi-agent-cross-host-sharing)
and [Problem Scenario 4](./problem-scenarios.md#scenario-4--signed-team-git-catalogue--ci-gate);
this scenario is the product acceptance gate for the control-plane runtime chain.

**Inputs**: isolated project initialized with `--preset strict`; a local skill with a
declared capability manifest; an evidence file containing an undeclared `net_egress`
event; a dangerous `PreToolUse` hook payload.

**Commands**:

```bash
nebis init --scope project --preset strict --json
nebis export --scope project --policy-target all --write --json
nebis hook --tool claude-code --scope project --json < pretooluse.json
nebis skills ingest --file runtime-evidence.jsonl --scope project --write --json
nebis export --scope project --write --json
nebis doctor --strict --scope project --json
```

**Assertions**:

- `export --policy-target all --write` compiles policy artifacts for all core targets
  (`claude-code`, `codex`, `openshell`, `mcp-gateway`, `ahp`);
- `PreToolUse` denies the dangerous command (`decision: deny`,
  `code: dangerous-command-denied`);
- `guard-events.jsonl` records a `nebis-event/v1` event with
  `eventType: guard.pre_tool_use`, `eventTier: normalized`,
  `source: pre-tool-guard`, `outcome: deny` and `ev-<16hex>` event id;
- `skills ingest` reports `runtimeConformance.runtime-demo: observed-violation` with
  `runtime-undeclared-egress`, auto-quarantines the skill and writes its quarantine
  record;
- subsequent `export --write` exits `3` (quarantine refusal) and `doctor --strict`
  exits `3` while active quarantine remains.

**Failure / refusal conditions**: missing policy target artifact, guard allowed,
malformed/missing unified event fields, runtime violation not quarantined, or
`doctor --strict`/export not refusing with exit `3` must fail the scenario.

**Evidence level**: `isolated-cli-e2e`; compiled policies are checked as artifacts,
guard/ingest are deterministic offline commands, and no real OpenShell/Conduit
sandbox or host runtime enforcement is exercised.

**Unverified**: real host PreToolUse execution, real OpenShell/Conduit enforcement,
runtime conformance in production (`runtimeConformance` remains `unobserved` until
observed evidence exists).

### S6 — Audit ledger, backup/restore and offline forensics

**Maps to**: extends [Problem Scenario 6 · Retention, Backup & Audit](./problem-scenarios.md#scenario-6--retention-backup--audit).

**Inputs**: isolated project store with an audited memory rule and an audited skill;
a backup directory outside the store; simulated memory corruption after backup; a
quarantine reason containing a synthetic secret and local paths; a clean state before
strict doctor.

**Commands**:

```bash
nebis init --scope project --json
nebis add "<rule>" --no-export --scope project --json
nebis add "<skill>" --skill forensic-demo --file <body.md> --no-export --scope project --json
nebis ops backup <backup-dir> --scope project --write --json
# corrupt memory.jsonl after the backup
nebis ops restore <backup-dir> --scope project --write --json
nebis skills quarantine forensic-demo --reason "<incident with synthetic secret and paths>" --scope project --write --json
nebis skills forensics forensic-demo --scope project --write --json
nebis skills unquarantine forensic-demo --reason "forensic capture complete" --scope project --write --json
nebis doctor --strict --scope project --json
```

**Assertions**:

- `ops backup --write` writes `manifest.json` and reports `written: true`;
- after corrupting `memory.jsonl`, `ops restore --write` validates the backup and
  restores the original bytes;
- `skills forensics --write` creates a zip with
  `format: nebis-forensic-bundle/v1`, `skill-files-manifest.json`,
  `ledger-slice.jsonl`, `admission-provenance.json`, and `quarantine.json` whose
  reason is redacted (`<redacted>`, `<home>`); the synthetic secret and home path do
  not appear anywhere in the bundle text;
- after unquarantine, `doctor --strict --json` exits `0`, reports reconciled project
  ledger and zero ledger integrity defects.

**Failure / refusal conditions**: backup overwriting existing target, restore
accepting tampered manifest, forensic bundle leaking the secret/local path, or
`doctor --strict` non-zero on a clean restored store must fail the scenario.

**Evidence level**: `isolated-cli-e2e`; backup/restore/forensics run against local
temp files. No external notarization, production scheduling or third-party forensic
custody is provided.

**Unverified**: real external ledger checkpoint notarization, physical Windows
restore behavior, long-term production scheduling.

---

## 3. Cross-Reference Matrix vs Problem Scenarios

| SPEC-47 scenario | Product problem scenario | Automated driver | Fixture/evidence class |
| --- | --- | --- | --- |
| S1 Personal first-use loop | Scenario 1 Individual First Loop | `verify-scenarios.mjs --scenario S1` | isolated CLI E2E |
| S2 Knowledge maintenance & governance | Scenario 2 Individual Daily Maintenance & Governance | `verify-scenarios.mjs --scenario S2` | isolated CLI E2E |
| S3 Multi-agent cross-host reuse | Scenario 3 Multi-Agent Cross-Host Sharing | `verify-scenarios.mjs --scenario S3` | isolated CLI E2E (real host loopback remains separate) |
| S4 Team Git skill supply-chain gate | Scenario 4 Signed Team Git Catalogue & CI Gate | `verify-scenarios.mjs --scenario S4` | isolated CLI E2E |
| S5 Runtime policy/PreToolUse/evidence isolation | Runtime controls supporting Scenarios 3/4 | `verify-scenarios.mjs --scenario S5` | isolated CLI E2E |
| S6 Audit, backup/restore & offline forensics | Scenario 6 Retention, Backup & Audit (extended) | `verify-scenarios.mjs --scenario S6` | isolated CLI E2E |

[Problem Scenario 5 · Verification & Promotion](./problem-scenarios.md#scenario-5--verification--promotion-replay--promotion)
(Replay/Promotion) remains a separate product path and is not one of the six CLI
scenario workflows in this suite; mock/synthetic replay results are not L3.

---

## 4. Explicit Unverified List

The default report always includes these entries under `unverified[]`:

| Area | Reason | Required action |
| --- | --- | --- |
| `real-model-l3-task-effect` | Default runs are isolated offline CLI E2E and do not measure real LLM task benefit or causal L3 effects. | Run a three-arm real-model task-effect evaluation with declared evidence boundaries and raw trials; never treat fixtures/loopback stubs as L3. |
| `physical-windows-machine` | No physical Windows host is exercised by this suite; offline fixtures/CI on other platforms cover only coded paths. | Execute build, typecheck and `verify-scenarios.mjs --json` on a real Windows machine and record version/date/result. |
| `external-openshell-conduit-backends` | Policy compilation is verified offline; no real OpenShell or Conduit/MCP Gateway process or network path is exercised. | Install real binaries and run `node scripts/verify-runtime-backends.mjs --backend all --real --json`, recording results separately. |
| `real-host-loopback-hosts` | Default runs do not invoke real Claude Code, Codex CLI or opencode binaries. | Run `node scripts/verify-scenarios.mjs --real-hosts --json` (or the dedicated host scripts) with installed host binaries; skipped hosts remain unverified. |
| `real-user-pilot-trial` | No real new-user 15-minute pilot or team feedback is collected. | Run a documented human pilot with isolated setup and record timing/copyability/feedback separately. |

---

## 5. Release Acceptance and Maintenance

- **Offline acceptance command**: `npm run verify:scenarios -- --json` (runs
  `npm run build` first via `preverify:scenarios`, then all six scenarios). All six
  must be `passed` with exit code `0`.
- **Optional real-host command**: `node scripts/verify-scenarios.mjs --real-hosts --json`.
  Missing host binaries must be reported as `skipped`; they must never be counted as
  passed or used to upgrade host support levels.
- **Guard tests**: `node --test packages/cli/test/spec-47-scenario-validation.mjs`
  along with `docs-sync.mjs`, `host-support.mjs`, `version-compatibility.mjs` and
  `cross-agent-reuse.mjs` keep the report shape, documentation facts and evidence
  vocabulary synchronized.
- **When commands or storage formats change**: update this document, the product and
  cross-agent validation records, the driver script and the guard test together.
