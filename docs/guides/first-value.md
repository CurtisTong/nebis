# First-Value Walkthrough (15-Minute Guide)

**English** | [简体中文](./first-value.zh-CN.md)

This guide takes you from zero to a verified offline store, reviewed rule, host export, and recall hit—plus a 30-second signed team supply-chain check—using **Node.js 20+** and no external accounts or network calls.

---

## 0. Try the Workflows in 30 Seconds (Zero Side Effects)

Run any demo in an isolated temporary directory (automatically cleaned up):

```bash
# Entry A — Signed team skill supply-chain gate (Ed25519 + packageDigest + tamper refusal exit 3)
npx @nebis/nebis demo --mode team --locale en

# Entry B — Local learning loop (record → recall → reflect → replay 0/3 → 3/3 → proposal)
npx @nebis/nebis demo --locale en

# Entry C — 30s control-plane demo (strict preset, policy compile, runtime quarantine, offline provenance)
npx @nebis/nebis demo --mode control-plane --locale en
```

The control-plane demo complements the [5-minute CI control-plane quickstart](./ci-control-plane-quickstart.zh-CN.md); it is an isolated demonstration, not a real team adoption record.

---

## 1. Install & Initialize a Project Store

```bash
npm i -g @nebis/cli
nebis --version
nebis init
```

- **Success check**: `.nebis/` is created in your project root and `nebis status --json` exits `0`.
- **Using `npx` without global install?** Do not run `npx @nebis/nebis setup --write` without an explicit `--command` (the host shell will not find `nebis` on `PATH`). Pass `--command "npx -y @nebis/cli hook --tool <id>"` instead.

---

## 2. Connect a Committed Host (Optional for Local Trial)

Official committed pilot hosts are **Claude Code**, **Codex CLI**, and **opencode**:

```bash
# Claude Code (preview first, then add --write)
nebis setup --tool claude-code
nebis setup --tool claude-code --write

# Codex CLI (then run `/hooks` inside Codex to trust the hook)
nebis adapters --apply --tool codex --scope project --write

# opencode (2.x records turns via plugin; recall is manual via `nebis recall` or exported skills)
nebis adapters --apply --tool opencode --scope project --write
```

Run `nebis doctor --json` after wiring. Seeing `configured-never-triggered` before your first real coding session is expected—manual `add` or `import` does not produce host hook evidence.

---

## 3. Capture, Review, Export, and Recall a Rule

```bash
# 0) Import a human note (preview first, then write a pending proposal)
cat > notes.md <<'EOF'
User: internal packages must run offline tests before publishing.
EOF
nebis import --file notes.md --draft --json
nebis import --file notes.md --draft --write --json

# 1) Create a draft rule with explicit applicability bounds
nebis add "Always run npm test before pushing a release tag" \
  --when "releasing or tagging a package" \
  --not-when "writing exploratory scratch scripts" \
  --tags release,ci \
  --draft

# 2) Inspect pending work and proposal details
nebis today --json
nebis proposal list --json
nebis proposal show <proposal-id> --json

# 3) Review and accept (human confirmation; never auto-merged by default)
nebis proposal accept <proposal-id> --json

# 4) Preview and write host exports
nebis export --json
nebis export --write --json

# 5) Verify recall returns the active rule
nebis recall "release tag" --json
nebis recall --preview --task-type simple-qa --json "release tag"
```

- `import --draft --write` records `source: "human"` and only creates a pending proposal; it never auto-merges and is **not** real host-hook evidence (`doctor` does not become `live`).
- `AUTO_MERGE_MEMORY_ADD` defaults to `false`; every proposal requires explicit `proposal accept`.

---

## 4. Verify a Managed Team Skill Catalogue (Entry A)

When pointing `NEBIS_TEAM_DIR` at a team Git repository containing `nebis-team.json`:

```bash
export NEBIS_TEAM_DIR=/path/to/team-repo
nebis remote team validate --dir "$NEBIS_TEAM_DIR" --json
nebis doctor --skills --json
nebis export --write --json
nebis report --skill-admissions --json
```

- `remote team validate` checks Ed25519 release signatures, whole-package digests, revocations, and policy; `doctor --skills` reports per-skill trust with `runtimeConformance: "unobserved"`.
- Any tampered file, invalid signature, missing `packageDigest`, policy denial, or revoked version fails closed with **exit code `3`** (no `--force` bypass) and writes a `skill:admission` event to `ledger.jsonl`.

---

## 5. Diagnose, Troubleshoot, and Back Up

```bash
nebis doctor --json
BACKUP="$HOME/nebis-backups/first-value-$(date +%Y%m%d-%H%M%S)"
nebis ops backup "$BACKUP"
nebis ops backup "$BACKUP" --write
nebis ops restore "$BACKUP"
```

- `doctor --json` reports `diagnostics[]` with `code`, `severity`, `reason`, `impact`, `remediation`, `guide`, `nextCommand`, and `expectedExitCode`; `defects.incompleteLedgers`/`pendingTransactions`/`unreadableMemory`/`mergeConflicts` should be empty in a healthy store.
- `configured-never-triggered` before a real host session is expected; manual `add`/`import` never fabricates `native-hook` or `plugin` evidence.
- Exit codes: `0` success, `1` run failure, `2` invalid arguments, `3` gate/rule refusal, `4` duplicate/finished proposal, `5` partial target failure.
- For every failure code and recovery step (torn ledger, pending transaction, corrupt memory, export exit 3), see the [recovery manual](./recovery.zh-CN.md); backup/restore details are in [backup-restore](./backup-restore.zh-CN.md).
- `ops restore` is file-by-file, not a cross-file transaction; preview before `--write` and run `nebis doctor --json` afterwards.

---

## 6. Evidence Boundaries & Next Steps

- This walkthrough verifies the local CLI store and manual workflow; it is **not** proof of real-host E2E execution, real new-user trial results, or L3 real-world LLM effectiveness. The 15-minute rehearsal was a maintainer isolated run; real new-user manual trials remain uncollected.
- For exhaustive JSON assertions and the full Chinese walkthrough, see [first-value.zh-CN.md](./first-value.zh-CN.md). Boundary details are in [Known Limitations](../product/known-limitations.md).
- To choose an adoption path (Individual, Team Git Catalogue, or Multi-Agent), see [Problem Scenarios](../product/problem-scenarios.md).
