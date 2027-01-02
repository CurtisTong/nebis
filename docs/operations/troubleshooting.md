# Common Issues and Troubleshooting Manual (故障排查与恢复总手册)

| Field | Value |
| --- | --- |
| **Document ID** | TROUBLESHOOTING |
| **Status** | Active (SPEC-52, 2027-01-02) |
| **Applies to** | CLI `0.7.0-beta.1` / offline kernel (zero network, zero model calls, no daemons) |
| **Audience** | Individual users, team members and operators |
| **Related** | [Doctor-linked recovery matrix](../guides/recovery.zh-CN.md) · [Team onboarding](../guides/team-onboarding.md) · [Backup and restore](../guides/backup-restore.zh-CN.md) · [Runtime evidence & conformance](../testing/runtime-conformance.md) · [Known limitations](../product/known-limitations.md) |

> **How to use this manual**: start with the symptom that matches your failure and run the diagnosis command before changing files. `nebis doctor --json` emits a `diagnostics[]` list and per-item `diagnosis` objects with `code`, `severity`, `reason`, `impact`, `remediation`, `nextCommand`, `expectedExitCode` and a `guide` field. The `guide` links intentionally point to anchors in [the doctor-linked recovery matrix](../guides/recovery.zh-CN.md) (for example `docs/guides/recovery.zh-CN.md#transaction-pending`); this page is the broader operator index and does not replace those guide paths. `doctor` never executes a remediation command automatically. Always preview (`--json` or no `--write`) before applying a repair.

## Symptom index

| Symptom | Typical code / field | Section | Detailed recovery entry |
| --- | --- | --- | --- |
| `nebis` not found / install failed | `not-on-path`, `kernelNotOnPath` | [1](#install-path) | [Install/PATH](../guides/recovery.zh-CN.md#install-failed) |
| Hook configured but never triggered | `configured-never-triggered`, `configured-mcp-awaiting-use` | [2](#hook-not-triggered) | [Hook not triggered](../guides/recovery.zh-CN.md#hook-not-triggered) |
| MCP server config rejected | `mcp-config-invalid`, `mcpConfigInvalid` | [3](#mcp-config) | [MCP invalid](../guides/recovery.zh-CN.md#mcp-config-invalid) |
| Export refused with exit code 3 | `ERR_SKILL_ADMISSION`, `skill:admission` | [4](#export-exit-3) | [Export exit 3](../guides/recovery.zh-CN.md#export-exit-3) |
| Skill quarantined / revoked / stale host copy | `staleExports`, `quarantine.json`, `revoked.json` | [5](#isolation-revocation) | [Revocation & admission](../guides/recovery.zh-CN.md#export-exit-3) |
| Ledger tail torn / chain broken / pending transaction | `ERR_LEDGER_*`, `ERR_TX_*`, `pendingTransactions` | [6](#ledger-transaction) | [Transaction](../guides/recovery.zh-CN.md#transaction-pending) · [Ledger torn](../guides/recovery.zh-CN.md#ledger-torn) · [Chain](../guides/recovery.zh-CN.md#ledger-chain) |
| Lock timeout, permission denied or dropped hook turn | `lock timeout`, `EACCES`, `droppedTurns` | [7](#lock-timeout) | [Permission & lock](../guides/recovery.zh-CN.md#permission-lock) |

Exit codes: `0` success, `1` runtime/validation failure, `2` bad invocation, `3` rule/policy refusal, `4` duplicate or settled proposal, `5` partial failure.

<a id="install-path"></a>
## 1. Install / PATH issues (安装与 PATH)

**Symptoms**: `nebis: command not found`; `doctor` shows `binary on PATH: NOT FOUND` or `kernel.diagnosis.code = "not-on-path"`; hooks silently skip because the host shell cannot find the command.

**Diagnose**:

```bash
node --version
nebis --version
nebis doctor --json
```

**Fix**:

1. Confirm Node.js `>=20`.
2. Install globally and ensure the npm global bin directory is on `PATH`: `npm i -g @nebis/cli`.
3. If you must use `npx` without a global install, pass an explicit `--command`; do not run `setup --write` through `npx` without one:
   ```bash
   npx @nebis/nebis adapters --apply --tool claude-code --scope project --command "npx -y @nebis/cli hook --tool claude-code" --write
   ```
4. Re-run `nebis setup --json` or check `preflight.remediationCommand` / `preflight.npxRisk` when `kernelOnPath` is false.

**Verify**: `nebis --version` exits `0`; `nebis doctor --json` has a non-empty `kernel.onPath` and `kernel.diagnosis.code = "kernel-on-path"`.

Full steps: [Install/PATH recovery matrix](../guides/recovery.zh-CN.md#install-failed).

<a id="hook-not-triggered"></a>
## 2. Hook not triggered / waiting for first use (Hook 未触发)

**Symptoms**: `doctor --json` adapter verdict is `configured-never-triggered` or `configured-mcp-awaiting-use`; `lastSeen` is empty; `status --json` shows no growth in `channels.capture`.

**Diagnose**:

```bash
nebis doctor --json
nebis status --json
```

**Fix**:

1. Read `diagnostics[]` for the adapter's `reason`, `nextCommand` and `guide`.
2. Claude Code / Codex / ZCode: preview and apply wiring, then complete host trust where required:
   ```bash
   nebis setup --tool codex --scope project --json
   nebis setup --tool codex --scope project --write
   # Then run /hooks inside Codex to trust the hook (re-trust if the command changes).
   ```
3. Other hosts: `nebis adapters --apply --tool <id> --scope project --write`.
4. Finish one real coding session. MCP-only hosts such as WorkBuddy must call `capture(write: true)`; read-only `recall` writes nothing. Manual `nebis record` is recorded as `source: "agent"` and does not prove a native hook fired.
5. Avoid wiring both project and user scope for the same host unless intentional; duplicate scopes can double-record.

**Verify**: adapter `verdict` becomes `live`, `recorded > 0`, `lastSeen` updates; `channels.capture` grows.

Full steps: [Hook not triggered](../guides/recovery.zh-CN.md#hook-not-triggered).

<a id="mcp-config"></a>
## 3. MCP configuration invalid (MCP 配置)

**Symptoms**: adapter verdict `mcp-config-invalid`; `defects.mcpConfigInvalid[]` is non-empty; the host cannot start the MCP server (`recall`, `capture`, `list_assets` unavailable).

**Diagnose**:

```bash
nebis doctor --json
nebis mcp --examples --host workbuddy
```

**Fix**:

1. Broken JSON or an unrecognized `mcpServers.nebis` entry must be repaired manually; the kernel never overwrites unmanaged content (`nextCommand` is `null` for this case).
2. If it is a recognized nebis entry whose absolute command path no longer exists, re-apply managed wiring (this backs up the existing file first):
   ```bash
   nebis adapters --apply --tool workbuddy --scope user --write
   ```
3. For any other host, use `nebis setup --tool <id> --scope project --write` or `nebis adapters --apply --tool <id> --scope project --write`.

**Verify**: `defects.mcpConfigInvalid` is empty; adapter verdict moves to `configured-mcp-awaiting-use` (or `live` if capture already happened); `nebis mcp --examples --host workbuddy` prints a valid snippet.

Full steps: [MCP config invalid](../guides/recovery.zh-CN.md#mcp-config-invalid).

<a id="export-exit-3"></a>
## 4. Export exit code 3 (导出退出码 3)

**Symptoms**: `nebis export --write`, `nebis export --pack --write` or auto-export returns exit code `3`; `--json` contains `errorCode: "ERR_SKILL_ADMISSION"`; `ledger.jsonl` records `skill:admission` with `ok: false`.

**Diagnose**:

```bash
nebis remote team validate --dir "$NEBIS_TEAM_DIR" --json
nebis doctor --skills --json
nebis report --skill-admissions --json
```

**Common causes**:

- manifest/skill digest mismatch or tampered file after signing;
- signature missing/invalid or public key not in `policy.skills.trustedPublicKeys`;
- skill denied, revoked, or not in `allowedSkills`;
- `staticFindings: "block"` turned a heuristic finding into a blocking finding;
- unusable `SKILL.md` (missing, bad frontmatter, oversized, merge conflict);
- stale host links/copies left from a revoked skill (`staleExports`).

**Fix**: repair the team repository (recompute digests, re-sign the manifest, update trusted keys/policy allow/deny lists, fix the skill body), validate it, then run `nebis export --write` again. Do not edit host directories by hand to impersonate an export, and do not rely on `--force` to bypass structural admission gates.

**Verify**: `remote team validate` exits `0` with `ok: true`; `export --write --json` exits `0`; `doctor --skills` has no denied items. If the ledger itself is torn or broken, first follow §6.

Full steps: [Export exit code 3](../guides/recovery.zh-CN.md#export-exit-3).

<a id="isolation-revocation"></a>
## 5. Isolation, quarantine and revocation (隔离与撤销)

**Symptoms**: a skill is blocked after quarantine or team revocation; `doctor --json` reports `staleExports`; a host still shows an old skill copy; a runtime event shows an undeclared capability.

**What is enforced**: Tier 0 admission/lock/quarantine, Tier 1 host policy and `PreToolUse` guard records, and Tier 2 imported external sandbox/gateway events follow [Runtime evidence & conformance](../testing/runtime-conformance.md). Evidence tiers `raw` / `normalized` / `inferred` are distinct; advisory/heuristic findings never become verified execution proof, and missing telemetry stays `runtimeConformance: "unobserved"`.

**Drill / recovery steps**:

```bash
nebis skills quarantine <name> --reason "incident" --write --json
nebis skills forensics <name> --write --json
nebis skills unquarantine <name> --reason "verified recovery" --write --json

# Team-side revocation in a registry copy:
node packages/registry/bin/nebis-registry.mjs revoke --out <team-dir> --skill <name> --reason "retired" --write
```

1. Inspect `ledger.jsonl`, `quarantine.json`, `revoked.json` and the sanitized forensic bundle; do not delete audit artifacts.
2. Preview host policy/host-copy cleanup: `nebis doctor --json` reports stale links/copies; `nebis export --write` prunes managed stale links and refuses with exit `3` while quarantine/revocation blocks admission. Unmanaged host copies are reported (`host-copy-unmanaged`) and never deleted automatically.
3. Start a new host session or reload/re-upload the skill after cleanup. Revocation blocks future exports, loads and sessions; it cannot instantly retract a skill already loaded into a running agent's context window.
4. For runtime violations, inspect `skills ingest --file <path> --write --json` output and the unified `nebis-event/v1` chain. Real OpenShell/Conduit enforcement remains unverified unless actually installed and exercised.

**Verify**: `doctor --json` reports expected admission/quarantine state and `staleExports` after cleanup; `--strict` exits non-zero while active refusal remains; forensic bundle redacts secrets and local paths. These boundaries do not claim runtime permission conformance or universal prompt-injection detection.

<a id="ledger-transaction"></a>
## 6. Ledger / transaction corruption (账本与事务损坏)

**Symptoms**: writes blocked with `ERR_TX_PENDING` or `ERR_TX_CORRUPT`; appends fail with `ERR_LEDGER_TORN`, `ERR_LEDGER_CORRUPT` or `ERR_LEDGER_CHAIN`; `doctor --json` reports `defects.pendingTransactions`, `incompleteLedgers`, `ledgerIntegrity` or `ledgerReconciliation`; `doctor --strict` exits non-zero.

**Diagnose**:

```bash
nebis ops backup /tmp/nebis-pre-repair --write --json
nebis doctor --json
nebis doctor --recover-tx --json
nebis doctor --repair-ledger --json
```

**Fix**:

1. **Pending transaction** (`.nebis/.tx/active.json`): preview `nebis doctor --recover-tx --json`; apply `nebis doctor --recover-tx --write --json`. VALID committed journals roll forward and VALID prepared journals roll back; CORRUPT/INVALID/UNKNOWN or explicit `--abandon` are quarantined to `.tx/quarantine/` and may leave partial state. Retry `nebis proposal accept` for a valid prepared memory transaction if appropriate.
2. **Torn ledger tail**: preview then apply `nebis doctor --repair-ledger --write --json`. The repair archives raw bytes into `.ledger-quarantine/`, fsyncs, truncates, and appends `ledger:tail-repaired`. Quarantine archives are never auto-pruned.
3. **Broken hash chain**: there is no automatic repair (`nextCommand` is `null`). Preserve the store for audit, inspect `defects.ledgerIntegrity[].issues`, and restore from a trusted backup only if you have one; do not continue appending to hide the break.
4. **Store↔ledger drift**: inspect `ledgerReconciliation.<scope>.mismatches[]`; fix the underlying proposal/skill/memory/ledger inconsistency manually, then re-check with `doctor --json` and `doctor --strict --json`.
5. **External checkpoints**: verify full-chain rewrite/truncation with `nebis ops ledger checkpoint verify --checkpoint <path> --public-key <pem> --key-id <id> --scope project`. Keep checkpoints outside the store.

**Verify**: `defects.pendingTransactions`, `incompleteLedgers`, `ledgerIntegrity` and `ledgerReconciliation` are empty; `doctor --strict --json` exits `0`; the previously blocked write succeeds.

Detailed steps: [Transaction](../guides/recovery.zh-CN.md#transaction-pending) · [Ledger torn](../guides/recovery.zh-CN.md#ledger-torn) · [Ledger chain](../guides/recovery.zh-CN.md#ledger-chain) · [Checkpoint](../guides/recovery.zh-CN.md#ledger-checkpoint).

<a id="lock-timeout"></a>
## 7. Lock timeout and permissions (锁超时与权限)

**Symptoms**: `EACCES` / `permission denied`; `lock timeout after 2000ms`; `defects.droppedTurns`; `status --json` shows `channels.capture.dropped > 0` or `DROPPED:` in text.

**Diagnose**:

```bash
ls -ld .nebis .nebis/.lock ~/.nebis 2>/dev/null
df -h .
nebis status --json
```

**Fix**:

1. Confirm the current user can read/write the store directory and that disk space is available.
2. Check for another concurrent writer; wait for it to finish rather than deleting its lock.
3. Stale locks from dead processes are recovered automatically by the next writer with `lock:stale-recovered` in the ledger. Do not delete `.lock` while its owner is alive.
4. Hooks intentionally use `timeoutMs: 0`: when the store is busy they skip the turn and record `hook:dropped` instead of blocking the host. Persistent drops indicate permission or concurrency problems.

**Verify**: the previously failing command exits `0`; `channels.capture.dropped` stops increasing after a successful write/session; new `doctor --json` shows no fresh drops.

Full steps: [Permission and lock timeout](../guides/recovery.zh-CN.md#permission-lock).

---

## Quick commands

```bash
# Overall snapshot (same source as doctor/status/report)
nebis doctor --json
nebis status --json
nebis report --json

# Preview repairs before writing
nebis doctor --recover-tx --json
nebis doctor --repair-ledger --json
nebis ops restore <backup-dir> --json
```

Real new-user and team pilot feedback on this manual is uncollected; maintainer commands are verified in isolated temporary directories and are not real-host E2E or L3 effect evidence. For scenario-level checks run `npm run verify:scenarios -- --json`; see [Scenario validation standard](../product/scenario-validation.md).

## Revision history

- **2027-01-02 (SPEC-52)**: first edition; symptom-indexed troubleshooting manual complementing the doctor-linked [recovery matrix](../guides/recovery.zh-CN.md) (which remains the `doctor-diagnosis.ts` `guide` target), covering install/PATH, hooks, MCP, export exit 3, quarantine/revocation, ledger/transaction damage and lock timeouts.
