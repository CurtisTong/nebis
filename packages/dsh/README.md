# @nebis/dsh

**English** | [简体中文](README.zh-CN.md)

DeepSeek Harness (DSH) Cordis adapter for nebis. Captures turns, skill reads, optional pre-step recall, and hosts the Web UI sidebar panel. Requires `@nebis/cli` on `PATH` (or an absolute `command` path).

## Install & configure

```bash
npm i -D @nebis/dsh
```

Register in `cordis.patch.yml` (reload the profile after editing; restart DSH if updating an installed copy):

```yaml
- id: nebis-dsh
  name: '@nebis/dsh'
  config:
    command: nebis
    commandArgs: []
    autoRecall: false          # set true after `nebis init --scope user`
    panel:
      enabled: true
      scope: user              # panel view + review/apply store; capture/recall always use the user store
      root: null
      ledger: null             # optional path to a pre-generated `nebis.ledger` JSON file
      # cwd: /absolute/path/to/project
      timeoutMs: 15000
```

## How capture & recall work

- **Turn recording (capability level H1)**: Listens to `session/event` (`turn/end`), pins `cwd` to `$HOME` (user store) with the session's working directory as project provenance, and accumulates per-message `billing`/`usage` when routes and counts are complete (`alwaysRecord` defaults to false, keeping signal/billing/acceptance turns; set true to record clean no-op turns toward `N_TASKS`). Timeout is 30 s (`recordTimeoutMs`, max 30000 ms). Set `NEBIS_DEBUG=1` to log failures.
- **Skill read tracking**: Records reads when the model calls the `skill` tool without error or when the user invokes a skill directly (`user/message` with `source.kind: "skill-invocation"`), via `nebis usage skill ... --any-scope --tool <id> --source plugin`. Set `usage: false` to disable.
- **Optional pre-step recall (`autoRecall: true`)**: On step 1 of a root agent, sends user text (`source.kind: "user"`) to `nebis hook --tool deepseek-harness --source plugin --scope user` (2.5 s timeout). Excluded `nebis-dsh` reference messages never count as corrections. Capture and recall are both pinned to the user store; `panel.scope` selects which store the panel displays, reviews and writes proposals in. To let project-scope sessions recall promoted user memories, set `RECALL_SOURCES: ["user"]` in the project config.
- **Chinese feedback classification**: Recognizes explicit corrections (e.g. `错了，应该用 pnpm`) and standing preferences (e.g. `以后提交前都要跑 npm test`), matching the CLI and opencode adapters.

## The panel

Open from the Web UI sidebar (`client.js` + `dist/panel.js`, polling `/api/nebis/revision` while visible):

- **Assets** (default): The same `nebis ui --json` document the standalone AI asset library renders, shown as a React view in the host slot. Summary cards (saved assets, 30-day reuse, pending leads, verification), **My assets** with category/type filters and search, **To capture** (capture a lead, edit a draft, accept into the library, or reject), and **Team & sharing** (share-ready assets, team catalog, manager audit). Captures go through `nebis import --draft --write` and only ever create a pending proposal; accepting a proposal still opens the full summary before the existing confirm action. The reuse figure counts single-asset use only: reads of the generated `nebis-memory` bundle are listed separately and never counted as reuse. Selecting the **To capture** summary opens that tab; the filter row shows the current result count, offers **Clear filters**, and explains when a filter hides every asset.
- **Inbox**: Shows connection status, turn receipts, and pending proposals. Actions use `nebis proposal accept` / `reject` under the hood (no `--force` or bulk approval).
- **Knowledge**: Search local experience, inspect **Knowledge impact** (30-day exposures, reads, adoption, recurrence, and governance), review **Repeated corrections**, and run **Source lookup** (`nebis trace`).
- **Activity**: Shows **Reflect now** (or **Fully automatic** mode, on by default for a fresh install, max 3 runs/day; transient failures back off automatically and repeated failures wait six hours instead of pausing), reversible memory **Undo**, recent decisions, run overview, and optional **Team ledger** (when `panel.ledger` points to a `nebis.ledger` file). Turn automatic mode off or switch to manual review at any time. After a failed reflection the problem card offers **Switch to manual** or **Reflect now**: a manual attempt keeps this host's retry receipt, so explicitly switching back to **Fully automatic** retries that batch instead of pausing as stale.

Notes:
- **Version check**: `@nebis/dsh` follows independent SemVer (RFC-0002 V1), so a different CLI version is not by itself a problem. The inbox and status bar warn only when the CLI is older than the plugin (it may lack commands the plugin calls).
- **Asset data model**: The asset view reads `nebis ui --json` (cached per revision and language on the host); it does not maintain a second definition of asset, tier, or reuse. `nebis ui --write` and `nebis-ui` (`packages/cli/ui/server.mjs`) remain the standalone/cross-host page and local write-back bridge.

MIT. See [the main README](../../README.md).
