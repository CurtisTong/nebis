# @nebis/registry

**English** | [简体中文](README.zh-CN.md)

Reference implementation of nebis’s read-only **team knowledge level**. Collects skills across project `.nebis/` stores and publishes a clean `nebis-team.json` + `skills/<name>/SKILL.md` directory without touching the kernel.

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

## Commands & flags

- `plan` / `publish [--write]` — preview or write team directory (manifest written last; unchanged content writes no diff; `deprecated`/`revoked` states preserved).
- `status` — show currently published skills.
- `verify [--expect <digest>]` — verify directory integrity and show notices (exits `3` on mismatch).
- `receipt --consumer <alias>` / `feedback --from <files>` — generate consumer verification receipts and compare rollout freshness.

Key flags: `--from <paths>`, `--out <dir>`, `--id` / `--name`, `--min-stores <n>` (default `2`), `--allow` / `--deny`, `--review <file>` (require offline JSON approval matching `manifest.digest`), `--version-string <v>`, `--write`, `--json`.

MIT. See [the main README](../../README.md).
