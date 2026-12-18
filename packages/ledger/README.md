# @nebis/ledger

**English** | [简体中文](README.zh-CN.md)

Offline team analytics merger and static HTML renderer for nebis. Collects `nebis analytics --json` files from multiple machines and merges them according to `x-nebis-aggregate` rules in `packages/cli/builtin/analytics.schema.json`.

## Quick start

```bash
nebis analytics --json > machine-a.json
nebis-ledger merge --from ./reports --out ledger.json
nebis-ledger evidence --from ./reports
nebis-ledger render --from ./reports --out team.html    # or --in ledger.json
```

`render` outputs a single self-contained HTML page (no external scripts, network calls, or stylesheets), preserving source field names and `"lower bound"` warnings when any input was refused.

## Commands & flags

| Command | Exit codes | Purpose |
|---|---|---|
| `merge` | `0` merged · `1` refused with `--strict` · `2` invalid | Merge reports to stdout or `--out` |
| `check` | `0` all valid · `1` any refused · `2` invalid | Validate reports without merging |
| `evidence` | Same as `merge` | Output the 7-item evidence summary only |
| `rules` | `0` | Print schema-checked derived/ratio rules |

Key flags: `--days` / `--scope` select matching reports when mixed; `--map <file>` maps `project.id` to a shared team project key; `--strict` fails `merge` if any input report is refused.

## Aggregation guarantees

- **Offline & schema-driven**: No network, no daemon, no model calls. Merge rules come from `analytics.schema.json`, verified against `src/rules.mjs` (`assertCoverage`).
- **Four aggregation traps avoided**: Rates sum counts before dividing (never average rates); skill counts union names; decay buckets recompute from merged `lastRead` against one clock; mismatched windows or mixed scopes (`project` vs `user`) are refused.
- **`skills.neverRead` correction**: Computed as `names − readNames` (recorded in `deviations[]`) so a skill read on one machine is not counted as never-read globally.
- **Refusals & deduplication**: Non-JSON or schema-invalid files are recorded in `refusals[]` and mark totals as a lower bound. Set a unique `NEBIS_MACHINE_LABEL` per machine so repeated runs keep the newest snapshot per store without double-counting.

## Tests & limits

```bash
node packages/ledger/test/merge.mjs
node packages/ledger/test/cli.mjs
```

Merges one scope (`project` or `user`) and one window (`--days`) at a time; carries no business metrics (`not-carried`).

MIT. See [the main README](../../README.md).
