# @nebis/registry

**English** | [简体中文](README.zh-CN.md)

Reference implementation of nebis’s read-only **team catalogue level** for the Agent Skills security supply chain. Collects skills across project `.nebis/` stores, tracks versioned revocations (tombstones), and publishes a clean `nebis-team.json` + `skills/<name>/SKILL.md` directory (with optional offline Ed25519 release signing and whole-package digests) without touching the kernel.

## Quick start

```bash
npx @nebis/registry plan    --from ./api,./web --out ../team-knowledge --id platform --name Platform
npx @nebis/registry publish --from ./api,./web --out ../team-knowledge --id platform --name Platform --write
```

Point a machine at the published directory:

```bash
export NEBIS_TEAM_DIR=../team-knowledge
nebis skills   # Precedence: project > team > personal > builtin
```

## Decision rules

| Case | Behavior |
|---|---|
| Identical skill body in 2+ stores | Published with source attribution |
| Skill in only 1 store | Skipped (`seen-in-1-store(s), needs 2`) unless `--allow` |
| Differing bodies across stores | Reports conflict with hashes and exits `5` (never picks a side) |
| Unreadable or unusable store item | `publish` refuses to apply the plan and exits `5`; the published directory is left untouched (`plan` reports the problem) |
| Human-revoked skill / absent skill | Kept `revoked` or removed from output |
| Memory claim in 2+ stores | Reported as promotion candidate (never published as team skill) |

## Promotion assessment & conflict resolution (SPEC-11)

- `plan --json` / `publish --json` emit `promotions[]` with `kind` (`skill` / `memory`), `stores`, `sources[]` (evidence count, T0–T3 tier, decay status), `evidenceCount`, `verificationTier`, `decayStatus`, `readiness` (`ready` / `needs-review` / `blocked`) and `blockers[]` (`expired-in-source`, `post-read-failing-in-source`, `unresolved-conflict`, `unreadable-source`). Expired copies and post-read-failing sources block readiness.
- Skill body conflicts include full `sha256:` digests, `copies[]` with store aliases and line-level `diffs[]`; without `--resolution`, publish still exits `5` and leaves the published directory untouched.
- `--resolution <file>` (`schema: 1`) accepts explicit decisions: `pick` (verifies `winnerStore` + `winnerDigest`; digest drift fails closed with exit `5`), `defer` (keep previously published body), `deprecate` (remove body, mark deprecated). Uncovered conflicts remain blocking; malformed files exit `2`; decisions are recorded in `manifest.resolutions` and JSON reports.

## Team-side metadata (SPEC-13)

- `--owner <skill=owner>` (repeatable for `plan` / `publish`): writes `skills[name].owner`, preserved on later publishes when omitted; invalid owner or unknown skill exits `2`; included in release digest metadata.
- `status --from <receipts...> --json`: adds per-skill `consumers: { total, upToDate, outdated[] }`; without `--from`, `consumers` is omitted.
- `feedback --json` additionally returns `skillConsumers`.

## Versioning, revocation & rollback

- Each published skill gets a deterministic semantic version (`skills[name].version`, starting at `1.0.0`, auto-bumping minor when its `sha256` changes, idempotent when unchanged) and a `history[]` ledger.
- Every `--write` publish archives an immutable body snapshot under `.history/skills/<name>/<sha256>.md`.
- `revoke --out <dir> --skill <name> --reason <text> [--write]` marks a skill `revoked`, removes its active `skills/<name>` body while retaining `.history/`, and recomputes `manifest.digest`.
- `rollback --out <dir> --skill <name> [--to <ver|sha256>] --reason <text> [--write]` verifies the archived snapshot’s SHA-256 fail-closed, restores `skills/<name>/SKILL.md`, bumps patch version, and updates `manifest.digest`.
- `pr-summary --out <dir>` verifies the release and renders a Markdown PR review table (skill class, status, version, owner, digest) and reviewer checklist.

## Offline Ed25519 release signatures

- `keygen --json` generates an Ed25519 keypair (`publicKeyPem`, `privateKeyPem`, `keyId`) with built-in `node:crypto`; no network or extra dependencies. `keyId` is the first 16 lowercase hex chars of `SHA-256(SPKI DER)` (cross-platform invariant to PEM whitespace/line endings; full fingerprint is `sha256:<64-lowercase-hex>`).
- `sign --out <dir> --key <private-key.pem> [--publisher <name>] [--approver <name>] [--write] [--json]` verifies the release, signs its canonical digest into `nebis-team.sig` (`schema: 1`, algorithm `ed25519`, id/version/digest bound). `publisher`/`approver` are optional provenance metadata only — there is no RBAC or approval-identity gate in the registry; review remains a local digest-bound decision file (`--review`).
- `verify --out <dir> --public-key <public-key.pem> [--json]` verifies the release, Ed25519 signature, and `keyId` binding against the verified public key (`keyId` must be the canonical 16-char lowercase hex; full `sha256:` fingerprints are not accepted as `keyId`); a missing/tampered manifest, signature, invalid/mismatched `keyId`, or mismatched key exits `3`.
- Consumers running in team mode enforce the signature when `nebis-team.json` `policy.skills.requireSignature` is `true`; the kernel recomputes the manifest release digest and trusts only `policy.skills.trustedPublicKeys` (never a local environment key). Policy `extends` inheritance keeps only parent+child intersection keys when both pin keys, so a child team cannot broaden parent trust anchors.

## Commands & flags

- `plan` / `publish [--write]` — preview or write team directory (manifest written last; unchanged content writes no diff; `deprecated`/`revoked`/`mandatory`/`kind`/`policy`/`extends` states preserved).
- `revoke --skill <name> --reason <text> [--write]` — revoke a published skill and remove its active body.
- `rollback --skill <name> [--to <ver|sha256>] --reason <text> [--write]` — restore a skill from a verified `.history/` snapshot.
- `pr-summary` — render a Markdown PR review summary for GitHub/GitLab PR comments.
- `keygen` / `sign --key <path>` / `verify --public-key <path>` — offline Ed25519 signing and verification (`nebis-team.sig`).
- `status [--from <receipts...>]` — show currently published skills (including each skill's `version` and `history[]` from the manifest), owners and consumer coverage.
- `verify [--expect <digest>]` — verify directory integrity and show notices (exits `3` on mismatch).
- `receipt --consumer <alias>` / `feedback --from <files>` — generate consumer verification receipts and compare rollout freshness.

Key flags: `--from <paths>`, `--out <dir>`, `--id` / `--name`, `--min-stores <n>` (default `2`), `--allow` / `--deny`, `--owner <skill=owner>`, `--resolution <file>`, `--review <file>` (require offline JSON approval matching `manifest.digest`), `--skill <name>`, `--to <ver|sha256>`, `--reason <text>`, `--version-string <v>`, `--key <path>` (private key PEM for `sign`), `--public-key <path>` (public key PEM for `verify`), `--publisher <name>` / `--approver <name>` (optional signature provenance), `--write`, `--json`.

MIT. See [the main README](../../README.md).
