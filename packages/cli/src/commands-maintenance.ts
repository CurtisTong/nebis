/**
 * `init` and `gc` command implementations.
 *
 * Store creation and retention, both in the ops group.
 *
 * Extracted from cli.mjs (batch 7b) without behaviour changes.
 */

import os from 'node:os'
import { applyGc, planGc } from './gc.js'
import { JSONL_TAIL_STATES, StoreRecoveryError, assertNoPendingStoreTx, initScope, inspectJsonlTail, layout, withStoreLock } from './store.js'
import { exists, readJson, writeJson } from './util.js'
import { EXIT_CODES, assertProjectDirectory, die, finish, out, resolveContext } from './cli-core.js'
import { DEFAULT_SECURITY_PRESET, SECURITY_PRESETS, normalizeSecurityPreset } from './policy-presets.js'
import { checkConfigValues } from './risk-config.js'
import type { GcApplyResult } from './gc.js'
import type { CliFlags } from './types.js'

function readValidConfigKeys(file: string): Record<string, unknown> {
  if (!exists(file)) return {}
  try {
    const parsed = readJson<unknown>(file, null)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
    const valid: Record<string, unknown> = {}
    for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (checkConfigValues({ [key]: value }).length === 0) valid[key] = value
    }
    return valid
  } catch {
    return {}
  }
}

interface InitWarning {
  code: string
  errorCode: string
  file: string
  tailBytes: number
  tailStart: number
  parseable: boolean
  detail: string
  advice: string
}

export function cmdInit(flags: CliFlags, cwd: string) {
  // `init` creates a store, so it defaults to project rather than following
  // the write heuristic (which would look for an already-initialised root).
  const scope = flags.scope ?? 'project'
  if (scope === 'team') die('the team source is read-only; nothing writes to it', 2)
  if (!['project', 'user'].includes(scope)) die(`invalid --scope: ${scope}`, 2)
  const requestedPreset = flags.preset === undefined ? undefined : normalizeSecurityPreset(flags.preset)
  if (flags.preset !== undefined && requestedPreset === null) {
    die(`invalid --preset: ${flags.preset} (known: ${SECURITY_PRESETS.join(', ')})`, 2)
  }
  assertProjectDirectory(scope, cwd)
  const { created, root } = initScope(scope, { cwd })
  const paths = layout(scope, { cwd })
  const existingConfig = readValidConfigKeys(paths.config)
  const effectivePreset =
    requestedPreset ?? normalizeSecurityPreset(existingConfig.SECURITY_PRESET) ?? DEFAULT_SECURITY_PRESET
  if (requestedPreset !== null && requestedPreset !== undefined) {
    writeJson(paths.config, { ...existingConfig, SECURITY_PRESET: requestedPreset })
  }
  const ledger = paths.ledger
  const tail = inspectJsonlTail(ledger)
  const warnings: InitWarning[] =
    tail.state === JSONL_TAIL_STATES.TORN
      ? [
          {
            code: 'ledger-tail-torn',
            errorCode: 'ERR_LEDGER_TORN',
            file: ledger,
            tailBytes: tail.tailBytes,
            tailStart: tail.tailStart,
            parseable: tail.parseable,
            detail:
              `ledger.jsonl ends with ${tail.tailBytes} incomplete byte(s) at offset ${tail.tailStart}; ` +
              'writes will refuse until repaired',
            advice:
              'run `nebis doctor --repair-ledger --write` to preserve the tail in .ledger-quarantine/ and record the repair; ' +
              'quarantine archives are retained and never auto-pruned by gc or doctor',
          },
        ]
      : []
  const header = `${created ? 'created' : 'exists'}  ${scope}  ${root}`
  const text = [
    header,
    `preset  ${effectivePreset}`,
    ...warnings.flatMap((warning) => [
      `WARNING — ${warning.detail}`,
      `  ${warning.advice}`,
    ]),
  ].join('\n')
  out({ scope, root, created, preset: effectivePreset, warnings }, flags.json, text)
}

export function cmdGc(flags: CliFlags, cwd: string) {
  const { scope, root, config } = resolveContext({ flags, cwd })
  if (!exists(root)) {
    die(`no ${scope} store at ${root} — run nebis init first`, 2)
  }
  const home = os.homedir()
  let result: GcApplyResult
  try {
    result = withStoreLock(
      scope,
      () => {
        if (flags.write) assertNoPendingStoreTx(scope, { cwd, home })
        return applyGc(planGc(scope, { cwd, home, config }), { write: flags.write })
      },
      { cwd },
    )
  } catch (err) {
    if (err instanceof StoreRecoveryError) die(err.message, 3)
    throw err
  }
  const planned = Object.values(result.plans).reduce((sum: number, files: string[]) => sum + files.length, 0)
  const text = [
    flags.write
      ? result.failed > 0
        ? `gc (${result.removed.length - (result.usageDropped > 0 ? 1 : 0)} of ${planned} removed, ${result.failed} failed)`
        : 'gc (files removed)'
      : 'gc plan (dry run — add --write to apply)',
    `scope: ${scope}`,
    ...Object.entries(result.plans).map(([name, files]) => `${name.padEnd(12)} ${String(files.length).padStart(4)}`),
    `usage        ${String(result.usage.dropped).padStart(4)}`,
    ...(result.pinnedQueueDays?.length
      ? [`pinned queue ${String(result.pinnedQueueDays.length).padStart(4)}  (${result.pinnedQueueDays.join(', ')})`]
      : []),
    // What `gc` kept of the removed files: the only record of a window that
    // retention just deleted. A dry run prints the count it would write.
    `stats        ${String(result.stats?.planned ?? 0).padStart(4)}` +
      `${flags.write ? `  (${result.stats?.recorded ?? 0} recorded)` : '  (planned rows)'}`,
    '',
    result.failed > 0
      ? `${result.failed} file(s) could not be removed; they are still in the store.`
      : result.removed.length > 0
        ? `${result.removed.length} file(s) updated/removed.`
        : 'nothing removed.',
    ...(result.unmanagedReports?.length
      ? [
          '',
          `note — ${result.unmanagedReports.length} director${result.unmanagedReports.length === 1 ? 'y' : 'ies'} in reports/ ${result.unmanagedReports.length === 1 ? 'is' : 'are'} not pruned:`,
          ...result.unmanagedReports.map((entry) => `  ${entry}`),
          '  the retention window covers files directly inside reports/ only',
        ]
      : []),
    ...(result.warnings?.length ? ['', ...result.warnings.map((warning) => `WARNING: ${warning}`)] : []),
  ].join('\n')
  const payload = {
    dryRun: !flags.write,
    scope,
    counts: {
      ...Object.fromEntries(Object.entries(result.plans).map(([name, files]): [string, number] => [name, files.length])),
      usage: result.usage.dropped,
    },
    plans: result.plans,
    pinned: {
      queueDays: result.pinnedQueueDays ?? [],
    },
    usage: { file: result.usage.file, dropped: result.usage.dropped },
    // `planned` counts the rows this run would write, `recorded` the ones it
    // wrote: a difference is a store the report will under-count, and saying
    // which is which is the whole point of keeping the count at all.
    stats: result.stats ?? { file: null, planned: 0, recorded: 0 },
    removed: result.removed,
    // Directories in reports/ are outside the retention window; saying so is
    // better than a count that reads as "the whole directory is managed".
    unmanagedReports: result.unmanagedReports ?? [],
    warnings: result.warnings ?? [],
    failed: result.failed ?? 0,
  }
  // A deletion that did not happen is a runtime failure, not a success with a
  // warning: a cron job pruning the store needs to notice.
  finish(
    payload,
    flags.json,
    text,
    (result.failed ?? 0) > 0
      ? { code: EXIT_CODES.FAILURE, error: `${result.failed} deletion(s) failed` }
      : {},
  )
}
