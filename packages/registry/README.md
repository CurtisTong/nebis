# @nebis/registry

[English](README.md) | [简体中文](README.zh-CN.md)

The reference implementation of the **team knowledge level** nebis reserves.

The kernel owns two levels — project (`.nebis/`) and personal (`~/.nebis/`) — and
reads a third, a team directory, without owning it. This package is what produces
that directory: it collects skills across project stores, decides which ones a
team should actually publish, and writes the `nebis-team.json` +
`skills/<name>/SKILL.md` layout the kernel already knows how to read.

```bash
npx @nebis/registry plan    --from ./api,./web --out ../team-knowledge --id platform --name Platform
npx @nebis/registry publish --from ./api,./web --out ../team-knowledge --id platform --name Platform --write
```

Then point a machine at it:

```bash
export NEBIS_TEAM_DIR=../team-knowledge
nebis skills   # project > team > personal > builtin, shadowed copies marked
```

## Why it is a separate package

The kernel is inert on purpose: no network, no daemon, no model call, plain
files. A registry is the opposite kind of program — it runs on a schedule, reads
other people's directories, and writes somewhere nobody's kernel owns. Keeping it
out of the kernel means the kernel's promise ("everything it does is a file
operation you could have done by hand") stays true.

It also imports nothing from the kernel. What it reads is the **documented store
format**, so it works against a store written by any version of the kernel — which
is what a team that upgrades machine by machine actually has.

## What it decides

| Situation | What it does |
|---|---|
| the same skill body in 2+ stores | publishes it, and records which stores arrived at it |
| a skill only one store has | skips it (`seen-in-1-store(s), needs 2`) — unless `--allow` |
| two stores with different bodies | reports a **conflict** with both hashes and exits `5`; never picks |
| a skill a human revoked | keeps it revoked. A republish does not resurrect it |
| a skill no store has any more | removes it from the published directory |
| a memory claim in 2+ stores | reports it as a promotion candidate; never publishes it |

The `2+` rule is the one the kernel already applies to promotion: a rule is worth
widening when more than one project arrived at it independently. For a skill the
bar is higher — the bodies must be **byte-identical** — because a team skill is
loaded by everyone, and a subtle difference between two projects' copies is how a
shared rule turns into a rule nobody can reason about.

Memory claims are reported and not published on purpose: a claim carries the
project it came from, and a team that wants it as a rule should publish it as a
skill, where it has a body, a description and a tier.

## Commands

```
plan      show what would be published, what was skipped and why, and any conflict
publish   write the directory (a dry run unless --write)
status    show what the directory currently publishes
verify    check a release and show deprecations and revocations
receipt   print a JSON receipt after verifying the release
feedback  compare local receipts with the verified release
```

| Flag | Meaning |
|---|---|
| `--from <paths>` | Pass once. comma-separated stores or repositories containing `.nebis`. For `feedback`, pass receipt files |
| `--review <file>` | require approval of this exact digest on `plan` or `publish` |
| `--expect <digest>` | check a trusted SHA-256 on `verify`, `receipt` or `feedback` |
| `--consumer <alias>` | receipt alias, up to 64 ASCII letters, digits, dots, underscores or hyphens, starting with a letter or digit |
| `--out <dir>` | the team directory to write |
| `--id` / `--name` | identity for a new directory (kept from the manifest afterwards) |
| `--version-string <v>` | stamp a version; default is derived from the published bodies |
| `--min-stores <n>` | how many stores must carry the same body (default 2) |
| `--allow` / `--deny` | publish from one store anyway / never publish |
| `--write` | actually write |
| `--json` | machine-readable output |

## What it guarantees

- **The manifest is written last.** A reader looking at the directory mid-publish
  never sees a manifest naming a skill whose body is not there yet. This is the
  one ordering the format asks of any provider.
- **An unchanged publish writes nothing.** Version and `publishedAt` only move
  when the content does, so running it on a schedule leaves git clean instead of
  producing a diff every hour.
- **Governance survives.** `deprecated` and `revoked` are a human's decisions and
  are carried forward; a revoked skill is not republished because it is still in
  some store.
- **Bad input is named, not skipped.** A body the kernel would refuse (wrong
  frontmatter name, oversized, a merge conflict) is reported in `problems` and
  kept out of the directory; a root that is not a store is a refusal, not an
  input to ignore.

## Optional offline review and verification

The default workflow above requires no review. To review a release, inspect the
bodies, sources, governance and removals in `plan --json`. Copy the full 64-digit
lowercase `manifest.digest` into `review.json` outside the team directory. Use
`approved` or `rejected` for `decision`. A `reviewer` is required and `reason`
is optional.

```json
{
  "schema": 1,
  "digest": "replace with manifest.digest from the reviewed plan",
  "decision": "approved",
  "reviewer": "ops",
  "reason": "Checked sources and skill bodies"
}
```

```bash
nebis-registry publish --from ./api,./web --out ../team-knowledge --id platform --name Platform --review review.json --write
nebis-registry verify --out ../team-knowledge --expect "$APPROVED_DIGEST" --json
```

Pass `--review` on every run that requires approval. CI can enforce the flag and
protect the decision file with repository permissions. Missing, malformed,
rejected or stale decisions exit `3` before any writes. In review mode a conflict
blocks the whole release and exits `5`. `--allow` cannot bypass review. The file
supplies the reviewer name. The registry does not authenticate reviewers or
check signatures.

`version` remains a display label. Schema 1 adds `sha256` for each distributed
skill and a release `digest` covering body hashes, team identity, version,
governance and source evidence including paths. It excludes `publishedAt`.
Existing directories remain readable. Republish once to add hashes. `verify`
checks the skill set and bodies on disk and exits `3` on a mismatch. Supply an
independently saved approval digest with `--expect` to detect replacement of both
the manifest and the bodies.

## Consumer feedback and notices

```bash
nebis-registry receipt --out ../team-knowledge --consumer web --expect "$APPROVED_DIGEST" --json > web.json
nebis-registry feedback --out ../team-knowledge --from web.json,api.json --json
```

Consumers save and share receipts themselves. Receipts contain an alias, team ID,
version and hashes. They omit skill text and source paths. `feedback` compares
one receipt per alias and counts `current` and `outdated` releases by digest.
It counts duplicates once and rejects conflicting receipts for one alias,
foreign teams and corrupt receipts. Receipts report verification only. They do
not establish that a skill was loaded or helped.

`verify` and `feedback` list `deprecated` and `revoked` skills with reasons in
`notices`. `feedback` also lists `removed` and `changed` skills for older copies
in `consumers[].notices`. Notices are generated on demand. The registry never
uses the network, sends notifications, calls a model or scans usage logs.
