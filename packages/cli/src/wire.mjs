import fs from 'node:fs'
import path from 'node:path'

/**
 * Wiring writes a hook entry into a tool's own configuration file.
 *
 * Two rules decide everything here:
 *
 *   1. Dry run is the default. `--write` is opt-in and always leaves a backup.
 *   2. Merging is additive and idempotent. An existing `nebis record` entry,
 *      however it was written, is left alone — we never rewrite a file we
 *      cannot prove we own.
 *
 * Every tool nests its hook differently, so each adapter carries its own
 * merge function rather than sharing a generic one. A generic merge would be
 * shorter and wrong.
 */

const MARK = 'nebis record'

export function hookCommand(adapterId, override) {
  return override ?? `nebis record --tool ${adapterId} --stdin`
}

function quote(s) {
  return /[\s'"]/.test(s) ? JSON.stringify(s) : s
}

/* ------------------------------------------------- per-adapter merges */

/** Claude Code: settings.json → hooks.<Event>[].hooks[] */
function mergeClaude(existing, command) {
  const cfg = clone(existing)
  cfg.hooks ??= {}
  cfg.hooks.SessionEnd ??= []
  if (JSON.stringify(cfg.hooks.SessionEnd).includes(MARK)) return { cfg, changed: false }
  cfg.hooks.SessionEnd.push({ hooks: [{ type: 'command', command, timeout: 60 }] })
  return { cfg, changed: true }
}

/** ZCode: config.json → hooks.enabled + hooks.events.<Event>[].hooks[]
 *  ZCode has no SessionEnd, so this wires Stop — that is why its tier is T0*. */
function mergeZcode(existing, command) {
  const cfg = clone(existing)
  cfg.hooks ??= {}
  cfg.hooks.enabled = true
  cfg.hooks.events ??= {}
  cfg.hooks.events.Stop ??= []
  if (JSON.stringify(cfg.hooks.events.Stop).includes(MARK)) return { cfg, changed: false }
  cfg.hooks.events.Stop.push({
    hooks: [{ type: 'command', command, enabled: true, timeout: 60 }],
  })
  return { cfg, changed: true }
}

/** Codex CLI: hooks.json → hooks.<Event>[].hooks[] (config.toml also works,
 *  but hooks.json keeps this a pure-JSON merge with no TOML dependency). */
function mergeCodex(existing, command) {
  const cfg = clone(existing)
  cfg.hooks ??= {}
  cfg.hooks.SessionEnd ??= []
  if (JSON.stringify(cfg.hooks.SessionEnd).includes(MARK)) return { cfg, changed: false }
  cfg.hooks.SessionEnd.push({ hooks: [{ type: 'command', command, timeout: 60 }] })
  return { cfg, changed: true }
}

/** Cursor: hooks.json → hooks.<event>[{ command }]. Event names are camelCase. */
function mergeCursor(existing, command) {
  const cfg = clone(existing)
  if (cfg.version === undefined) cfg.version = 1
  cfg.hooks ??= {}
  cfg.hooks.sessionEnd ??= []
  if (JSON.stringify(cfg.hooks.sessionEnd).includes(MARK)) return { cfg, changed: false }
  cfg.hooks.sessionEnd.push({ command })
  return { cfg, changed: true }
}

function clone(value) {
  return value && typeof value === 'object' ? structuredClone(value) : {}
}

const MERGERS = {
  'claude-code': mergeClaude,
  codex: mergeCodex,
  cursor: mergeCursor,
  zcode: mergeZcode,
}

/* ------------------------------------------------------------- planning */

/**
 * Work out what wiring an adapter would change, without changing it.
 * Returns action = 'unsupported' for plugin adapters: those are npm installs,
 * not config edits, and pretending otherwise would be the exact kind of
 * silent no-op this tool exists to catch.
 */
export function planWiring(adapter, { cwd = process.cwd(), home, command, scope = 'project' } = {}) {
  const merge = MERGERS[adapter.id]
  if (!merge) {
    return {
      id: adapter.id,
      label: adapter.label,
      action: 'unsupported',
      reason:
        adapter.mechanism === 'plugin'
          ? `no config file — install the plugin package instead (${adapter.packageName ?? 'npm i @nebis/<adapter>'})`
          : 'no wiring strategy for this adapter',
    }
  }

  const file =
    adapter.wire?.[scope]?.(scope === 'user' ? home : cwd) ??
    (scope === 'user' ? (adapter.homeFiles?.(home)?.[0] ?? null) : (adapter.projectFiles?.(cwd)?.[0] ?? null))

  if (!file) {
    return { id: adapter.id, label: adapter.label, action: 'unsupported', reason: `no ${scope}-scope config path` }
  }

  const exists = fs.existsSync(file)
  let before = null
  let parsed = {}
  if (exists) {
    before = fs.readFileSync(file, 'utf8')
    if (before.trim() !== '') {
      try {
        parsed = JSON.parse(before)
      } catch (err) {
        return {
          id: adapter.id,
          label: adapter.label,
          file,
          action: 'error',
          reason: `existing file is not valid JSON (${err.message}); refusing to touch it`,
        }
      }
    }
  }

  const cmd = hookCommand(adapter.id, command)
  const { cfg, changed } = merge(parsed, cmd)
  const after = JSON.stringify(cfg, null, 2) + '\n'

  return {
    id: adapter.id,
    label: adapter.label,
    tier: adapter.tier,
    file,
    exists,
    action: changed ? (exists ? 'update' : 'create') : 'unchanged',
    command: cmd,
    before,
    after,
  }
}

/* -------------------------------------------------------------- writing */

export function applyWiring(plan, { write = false, now = Date.now() } = {}) {
  if (!['create', 'update'].includes(plan.action)) {
    return { ...plan, applied: false }
  }
  if (!write) return { ...plan, applied: false, dryRun: true }

  fs.mkdirSync(path.dirname(plan.file), { recursive: true })

  let backup = null
  if (plan.exists && plan.before !== null) {
    backup = `${plan.file}.nebis-${now}.bak`
    fs.writeFileSync(backup, plan.before, 'utf8')
  }
  fs.writeFileSync(plan.file, plan.after, 'utf8')
  return { ...plan, applied: true, backup }
}

/* --------------------------------------------------------------- report */

export function formatPlan(plan) {
  const head = `${plan.label.padEnd(18)} ${plan.action.padEnd(10)} ${plan.file ?? '-'}`
  if (plan.action === 'unsupported' || plan.action === 'error') {
    return `${head}\n                   ${plan.reason}`
  }
  if (plan.action === 'unchanged') {
    return `${head}\n                   already wired (found "${MARK}"), nothing to do`
  }
  return `${head}\n                   + ${JSON.stringify(plan.command)}`
}

export { quote }
