# Team Onboarding Guide (团队从零接入指南)

| Field | Value |
| --- | --- |
| **Document ID** | TEAM-ONBOARDING |
| **Status** | Active (SPEC-52, 2027-01-02) |
| **Applies to** | CLI `0.7.0-beta.1` / offline kernel (zero network, zero model calls, no daemons) |
| **Audience** | Team leads, platform engineers and first-time team members |
| **Related** | [Team Git repository contract](../team-git-repo.zh-CN.md) · [Multi-team governance](../team-multi-team-governance.zh-CN.md) · [CI control-plane quickstart](./ci-control-plane-quickstart.zh-CN.md) · [First-value walkthrough](./first-value.md) · [Troubleshooting](../operations/troubleshooting.md) · [Runtime evidence & conformance](../testing/runtime-conformance.md) · [Scenario validation standard](../product/scenario-validation.md) |

> **What this guide proves**: a small team can create a signed, digest-pinned Git skill catalogue, put the same offline gates in CI, wire members' hosts, verify daily capture/review/export and rehearse conflict and revocation handling using only local files and the CLI.
>
> **What this guide does not prove**: it is not a real team pilot result, not a hosted RBAC/approval service, and not proof that a skill is safe or that hosts obey declared permissions at runtime. `approvedBy`/`ticket` are repository review declarations, not authenticated identities; `runtimeConformance` stays `"unobserved"` until runtime telemetry is explicitly ingested. Real independent team pilots and new-user trials remain uncollected.

---

## 1. Initialize the team Git repository (初始化团队 Git 仓)

Create one Git repository per team (or an organization baseline plus child teams that use `extends`; see [Multi-team governance](../team-multi-team-governance.zh-CN.md)). The repository is the shared, read-only team catalogue:

```text
team-knowledge/
  nebis-team.json          # manifest + team policy
  nebis-team.sig           # optional but recommended Ed25519 release signature
  skills/<name>/SKILL.md   # shared skill packages (plus auxiliary files)
  assets/index.json        # published knowledge pages
```

Start with a minimal manifest. Keep the private signing key outside the repository and outside any store:

```json
{
  "schema": 1,
  "id": "team-example",
  "name": "Example Team",
  "policy": {
    "autoMergeMemoryAdd": false,
    "replay": { "requireIsolation": true, "requireImageDigest": true },
    "skills": {
      "requireDigest": true,
      "requirePackageDigest": true,
      "requireSignature": true,
      "trustedPublicKeys": ["-----BEGIN PUBLIC KEY-----\n...\n-----END PUBLIC KEY-----\n"],
      "allowedSkills": ["team-release-checklist"],
      "staticFindings": "block"
    }
  },
  "skills": {}
}
```

For local member stores, start from a documented security preset rather than editing `.nebis/config.json` ad hoc:

```bash
nebis init --scope project --preset balanced --json
# or a stricter baseline for new repositories:
nebis init --scope project --preset strict --json
```

Team mode is read-only from members' machines: `--scope team` writes are refused, and the team manifest `policy` overrides same-name local security/publish switches. Local config can only tighten, never relax, team constraints.

### 1.1 Publish a skill package and pin its digest

A published skill directory must contain a valid `SKILL.md`; when whole-package digests are required, every regular file in `skills/<name>/` is covered by `packageDigest`:

```bash
# Preview then publish from project stores (registry CLI is a separate package/binary)
npx @nebis/registry plan --from ./api,./web --out ../team-knowledge --id platform --name Platform
npx @nebis/registry publish --from ./api,./web --out ../team-knowledge --id platform --name Platform --write

# Verify the catalogue offline
nebis remote team validate --dir ../team-knowledge --json
nebis doctor --skills --json
```

## 2. Policy presets and release signatures (策略预设与签名)

1. **Choose the baseline preset** with `init --preset` and/or the team `policy` block (`strict` / `balanced` / `permissive`). In team mode the effective policy is the monotonic tightening of the preset, parent `extends` policies and explicit team overrides. Inspect it with:

   ```bash
   nebis remote team validate --dir ../team-knowledge --explain --json
   ```

2. **Generate an offline Ed25519 keypair** and keep the private key outside the repository:

   ```bash
   node packages/registry/bin/nebis-registry.mjs keygen --json
   ```

   Put only the public key into `policy.skills.trustedPublicKeys`; the kernel trusts only keys in that policy list (never a local environment variable).

3. **Sign the release manifest** after every manifest/skill change:

   ```bash
   node packages/registry/bin/nebis-registry.mjs sign \
     --out ../team-knowledge --key /secure/path/team-private.pem --write --json
   node packages/registry/bin/nebis-registry.mjs verify \
     --out ../team-knowledge --public-key /secure/path/team-public.pem --json
   ```

4. **Verify through the kernel** with `nebis remote team validate --dir ../team-knowledge --json`. A missing/tampered signature, digest mismatch, denied or revoked skill fails closed; `nebis export --write` then exits `3` with `ERR_SKILL_ADMISSION` and records a `skill:admission` event in `ledger.jsonl`.

5. **Signing rotation**: keep old and new public keys in `trustedPublicKeys`, re-sign with the new key, confirm verification, then remove the old key. Old signatures must fail after the old key is removed.

## 3. CI gate (CI 门禁)

Compute the canonical policy hash once for the repository and store it in the CI platform as a trusted variable outside the repo:

```bash
nebis remote team policy-hash --dir .
```

Then run the offline gate on every pull/merge request. Use the ready templates for [GitHub Actions](../templates/github-actions-nebis-gate.yml) or [GitLab CI](../templates/gitlab-ci-nebis-gate.yml); the team repository PR template lives at [team-repo-pr-gate.yml](../templates/team-repo-pr-gate.yml).

```bash
CHANGED=$(git diff --name-only "$CI_BASE_SHA" "$CI_HEAD_SHA" | paste -sd, -)
nebis remote team validate \
  --dir . \
  --trusted-policy-hash "$NEBIS_TRUSTED_POLICY_HASH" \
  --changed "$CHANGED" --json > nebis-team-trust-report.json

# After checking out the member project and setting NEBIS_TEAM_DIR:
nebis init --scope project --json
nebis doctor --skills --strict --json
nebis report --skill-admissions --provenance --json > admission-provenance.json
```

- Pass: `remote team validate` exits `0`; `doctor --skills --strict` exits `0`; `report --skill-admissions` produces the offline report/provenance.
- Failure: repository validation exits `1`; policy/admission refusal from `doctor --strict` or `export --write` exits `3`; bad invocation exits `2`. Never use `--force` to bypass structural admission gates.
- CI proves manifest/signature/digest/policy conformance for the repository tree. It does not prove that a host obeyed compiled policies at runtime or that a skill is safe.

## 4. Member onboarding and daily acceptance (成员接入与日常验收)

1. **Install and point at the team repository** (Node.js 20+):

   ```bash
   npm i -g @nebis/cli
   export NEBIS_TEAM_DIR=/path/to/team-knowledge
   nebis init --scope project --json
   ```

2. **Connect a committed host** (`claude-code`, `codex`, `opencode`). Preview first, then add `--write`:

   ```bash
   nebis setup --tool claude-code --preset balanced --write --json
   # Codex: after wiring, run /hooks inside Codex to trust the hook.
   # opencode 2.x: plugin records turns; recall injection stays manual.
   ```

3. **Follow the 5-step daily workflow**: `init/setup -> doctor -> work -> review -> improve`.

   ```bash
   # doctor: host verdict, executable diagnostics and 6-dimension health snapshot
   nebis doctor --json

   # work: capture or recall
   nebis recall "release checklist" --json
   nebis add "Run offline tests before tagging a release" --draft --json

   # review: inspect, accept/reject, export
   nebis today --json
   nebis proposal list --json
   nebis proposal show <proposal-id> --json
   nebis proposal accept <proposal-id> --json
   nebis export --write --json

   # improve: reflect on failures/corrections and review health
   nebis reflect --compact --json
   nebis health --json
   ```

4. **Daily team acceptance checklist**:

   | Check | Command | Expected |
   | --- | --- | --- |
   | Team catalogue validates | `nebis remote team validate --dir "$NEBIS_TEAM_DIR" --json` | exit `0`, `ok: true` |
   | Trust report is clean | `nebis doctor --skills --json` | admitted skills; `runtimeConformance: "unobserved"` |
   | Host wiring is live after one real session | `nebis doctor --json` | adapter `verdict: "live"`; manual `add`/`import` is not hook evidence |
   | Unified health is visible | `nebis doctor --json`, `nebis status --json`, `nebis report --json` | same `observability.schema = "nebis-health/v1"` and six dimensional statuses |
   | Workspace export matches policy | `nebis export --write --json` | exit `0` or fail-closed exit `3` with `skill:admission` denial |

## 5. Conflict and revocation drills (冲突与撤销演练)

Run these in a temporary clone/member project before relying on them. They are local offline drills, not production incident evidence.

### 5.1 Conflict handling

- **Cross-scope/duplicate governance**: use `nebis conflicts --json` and `nebis knowledge --json`; review `conflictKind`, `resolution` and suggested commands. Nothing is rewritten automatically: `knowledge govern` returns a `reviewToken`, and `--write` requires it.
- **Team-vs-local shadowing**: a mandatory team policy skill cannot be shadowed by a local proposal; the gate classifies it as `critical` and refuses `--force`. Rename or remove the local skill instead.
- **Policy inheritance conflicts**: `nebis remote team validate --explain --json` reports `policyInheritance.tighteningConflicts`, `exemptionIntersection` and `revocationPropagation`; parent policy wins when a child tries to loosen it.

### 5.2 Revocation and quarantine drill

```bash
# Preview then revoke a team skill in the registry copy
node packages/registry/bin/nebis-registry.mjs revoke \
  --out ../team-knowledge --skill team-release-checklist --reason "drill: retired" --write

# Validate/export in an isolated member project must fail closed
nebis remote team validate --dir ../team-knowledge --json   # expect exit 1
NEBIS_TEAM_DIR=../team-knowledge nebis export --write --json  # expect exit 3, ERR_SKILL_ADMISSION

# Local quarantine drill with a reason and sanitized forensics bundle
nebis skills quarantine team-release-checklist --reason "drill incident" --write --json
nebis skills forensics team-release-checklist --write --json
nebis skills unquarantine team-release-checklist --reason "drill complete" --write --json
```

Verification:

- `ledger.jsonl` contains the `skill:admission` denial and quarantine/unquarantine events.
- `nebis doctor --json` reports `staleExports` for stale host links/copies; `--strict` exits non-zero while active refusal remains.
- Revocation takes effect on the next export, load or new session. It cannot instantly retract a skill already loaded into a running agent's context; reload/new-session/re-upload or manual isolation is required, and `runtimeConformance` remains `"unobserved"`.

### 5.3 Rollback and backup handoff

Before destructive drills, create a manifest-checked backup outside the store:

```bash
nebis ops backup /tmp/team-drill-backup --write --json
nebis ops restore /tmp/team-drill-backup --json
```

For detailed symptom recovery, see [Troubleshooting](../operations/troubleshooting.md) and the doctor-linked [recovery matrix](./recovery.zh-CN.md). For backup boundaries see [Backup and restore](./backup-restore.zh-CN.md).

## 6. Team acceptance boundaries

- No built-in RBAC, SSO, central control plane or online approval workflow; Git branch protection, PR review and CI are the real access-control layer.
- `approvedBy` and `ticket` are declarations, not authenticated identities.
- Offline team validation, fixtures and local drills are not real team adoption evidence; collect pilot feedback separately with [the pilot feedback template](../pilot-feedback-template.zh-CN.md).
- Runtime telemetry that was not ingested stays `runtimeConformance: "unobserved"`; no document in this repository claims universal prompt-injection detection or proof of skill safety.

## 7. Revision history

- **2027-01-02 (SPEC-52)**: first edition; added end-to-end team onboarding path from team Git repository init through presets/signatures, CI gates, member daily acceptance and conflict/revocation drills, with links to troubleshooting, runtime evidence, scenario validation and multi-team governance.
