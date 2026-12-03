# @nebis/registry

[English](README.md) | [简体中文](README.zh-CN.md)

The reference implementation of the **team knowledge level** nebis reserves.

The kernel owns two levels — project (`.nebis/`) and personal (`~/.nebis/`) — and
reads a third, a team directory, without owning it. This package is what produces
that directory: it collects skills across project stores, decides which ones a
team should actually publish, and writes the `nebis-team.json` +
`skills/<name>/SKILL.md` layout the kernel already knows how to read.

```bash
npx @nebis/registry plan    --from ~/src/api,~/src/web --out ../team-knowledge
npx @nebis/registry publish --from ~/src/api,~/src/web --out ../team-knowledge --write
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
```

| Flag | Meaning |
|---|---|
| `--from <dirs>` | comma-separated store roots, or repositories containing `.nebis` |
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

## What it does not do

- No network, no model, no database: it reads directories and writes directories.
- No approval workflow. If you need one, run `publish` in CI behind whatever
  review your repository already has — the dry run and `--json` output exist for
  that gate.
- No usage analytics. The kernel's `nebis analytics` reports per-machine
  behaviour; collecting those across machines is your collector's job, and that
  JSON is the shape it would read.
