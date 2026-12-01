import fs from 'node:fs'
import path from 'node:path'

import { resolveOnPath } from './util.mjs'

/**
 * Wiring writes a hook entry into a tool's own configuration file.
 *
 * Four rules decide everything here:
 *
 *   1. Dry run is the default. `--write` is opt-in and always leaves a backup.
 *   2. Merging is additive and idempotent. An existing `nebis record` entry,
 *      however it was written, is left alone — we never rewrite a file we
 *      cannot prove we own.
 *   3. Unwiring removes exactly the entries carrying our marker, and cleans
 *      up the containers it emptied. That is what makes this reversible
 *      without a sidecar state file that could drift from the config.
 *   4. If the command we would write cannot be resolved on PATH, wiring
 *      refuses instead of installing a hook that will silently never fire.
 *
 * Every tool nests its hook differently, so each adapter carries its own
 * merge and unwire function rather than sharing a generic one. A generic
 * merge would be shorter and wrong.
 */

const MARK = 'nebis record'

function owns(entry) {
  try {
    return JSON.stringify(entry).includes(MARK)
  } catch {
    return false
  }
}

export function hookCommand(adapterId, override) {
  return override ?? `nebis record --tool ${adapterId} --stdin`
}

function clone(value) {
  return value && typeof value === 'object' ? structuredClone(value) : {}
}

/* ------------------------------------------------------- merge: write */

/** Claude Code: settings.json → hooks.<Event>[].hooks[] */
function mergeClaude(config, command) {
  const cfg = clone(config)
  cfg.hooks ??= {}
  cfg.hooks.SessionEnd ??= []
  if (cfg.hooks.SessionEnd.some(owns)) return { cfg, changed: false }
  cfg.hooks.SessionEnd.push({ hooks: [{ type: 'command', command, timeout: 60 }] })
  return { cfg, changed: true }
}

/** ZCode: config.json → hooks.enabled + hooks.events.<Event>[].hooks[]
 *  ZCode has no SessionEnd, so this wires Stop — which is why its tier is T0*. */
function mergeZcode(config, command) {
  const cfg = clone(config)
  cfg.hooks ??= {}
  cfg.hooks.enabled = true
  cfg.hooks.events ??= {}
  cfg.hooks.events.Stop ??= []
  if (cfg.hooks.events.Stop.some(owns)) return { cfg, changed: false }
  cfg.hooks.events.Stop.push({ hooks: [{ type: 'command', command, enabled: true, timeout: 60 }] })
  return { cfg, changed: true }
}

/** Codex CLI: hooks.json → hooks.<Event>[].hooks[]. Wiring targets hooks.json
 *  rather than config.toml so the merge stays pure JSON and no TOML parser is
 *  needed. config.toml is still read for detection. */
function mergeCodex(config, command) {
  const cfg = clone(config)
  cfg.hooks ??= {}
  cfg.hooks.SessionEnd ??= []
  if (cfg.hooks.SessionEnd.some(owns)) return { cfg, changed: false }
  cfg.hooks.SessionEnd.push({ hooks: [{ type: 'command', command, timeout: 60 }] })
  return { cfg, changed: true }
}

/** Cursor: hooks.json → hooks.<event>[{ command }]. Event names are camelCase.
 *  NOTE: this shape is documented but unverified — no Cursor install was
 *  available to diff against. Remove the entry with --uninstall if wrong. */
function mergeCursor(config, command) {
  const cfg = clone(config)
  if (cfg.version === undefined) cfg.version = 1
  cfg.hooks ??= {}
  cfg.hooks.sessionEnd ??= []
  if (cfg.hooks.sessionEnd.some(owns)) return { cfg, changed: false }
  cfg.hooks.sessionEnd.push({ command })
  return { cfg, changed: true }
}

/* ----------------------------------------------------- merge: unwire */

function unwireClaude(config) {
  const cfg = clone(config)
  if (!Array.isArray(cfg.hooks?.SessionEnd)) return { cfg, changed: false }
  const kept = cfg.hooks.SessionEnd.filter((e) => !owns(e))
  const changed = kept.length !== cfg.hooks.SessionEnd.length
  if (!changed) return { cfg, changed: false }
  if (kept.length > 0) cfg.hooks.SessionEnd = kept
  else delete cfg.hooks.SessionEnd
  // `hooks` itself is left even when empty: it may have been there before us,
  // and unwiring must restore what was, not what we wish had been.
  return { cfg, changed: true }
}

function unwireZcode(config) {
  const cfg = clone(config)
  if (!Array.isArray(cfg.hooks?.events?.Stop)) return { cfg, changed: false }
  const kept = cfg.hooks.events.Stop.filter((e) => !owns(e))
  const changed = kept.length !== cfg.hooks.events.Stop.length
  if (!changed) return { cfg, changed: false }
  if (kept.length > 0) cfg.hooks.events.Stop = kept
  else delete cfg.hooks.events.Stop
  // hooks.enabled is left as-is: we may have set it, but a user may rely on it.
  return { cfg, changed: true }
}

function unwireCodex(config) {
  return unwireClaude(config)
}

function unwireCursor(config) {
  const cfg = clone(config)
  if (!Array.isArray(cfg.hooks?.sessionEnd)) return { cfg, changed: false }
  const kept = cfg.hooks.sessionEnd.filter((e) => !owns(e))
  const changed = kept.length !== cfg.hooks.sessionEnd.length
  if (!changed) return { cfg, changed: false }
  if (kept.length > 0) cfg.hooks.sessionEnd = kept
  else delete cfg.hooks.sessionEnd
  return { cfg, changed: true }
}

const STRATEGIES = {
  'claude-code': { merge: mergeClaude, unwire: unwireClaude, verified: true },
  codex: { merge: mergeCodex, unwire: unwireCodex, verified: true },
  cursor: { merge: mergeCursor, unwire: unwireCursor, verified: false },
  zcode: { merge: mergeZcode, unwire: unwireZcode, verified: true },
}

/* ------------------------------------------------------------- planning */

export function planWiring(
  adapter,
  { cwd = process.cwd(), home = process.env.HOME, command, scope = 'user', env = process.env, verifyPath = true } = {},
) {
  const strategy = STRATEGIES[adapter.id]
  if (!strategy) {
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

  const file = adapter.wire?.[scope]?.(scope === 'user' ? home : cwd) ?? null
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
  const { cfg, changed } = strategy.merge(parsed, cmd)

  // A hook whose command cannot be resolved never fires. Refusing here is the
  // whole difference between "installed" and "working".
  if (changed && verifyPath && !command) {
    const resolved = resolveOnPath('nebis', env)
    if (!resolved) {
      return {
        id: adapter.id,
        label: adapter.label,
        file,
        action: 'error',
        verified: strategy.verified,
        reason:
          '`nebis` is not on PATH, so this hook would never fire — install it globally ' +
          '(`npm i -g @nebis/cli`) or pass --command with an explicit path',
      }
    }
  }

  return {
    id: adapter.id,
    label: adapter.label,
    tier: adapter.tier,
    file,
    exists,
    action: changed ? (exists ? 'update' : 'create') : 'unchanged',
    verified: strategy.verified,
    command: cmd,
    before,
    after: JSON.stringify(cfg, null, 2) + '\n',
  }
}

export function planUnwiring(adapter, { cwd = process.cwd(), home = process.env.HOME, scope = 'user' } = {}) {
  const strategy = STRATEGIES[adapter.id]
  if (!strategy) {
    return { id: adapter.id, label: adapter.label, action: 'unsupported', reason: 'nothing to unwire' }
  }
  const file = adapter.wire?.[scope]?.(scope === 'user' ? home : cwd) ?? null
  if (!file || !fs.existsSync(file)) {
    return { id: adapter.id, label: adapter.label, file, action: 'unchanged', reason: 'no config file' }
  }

  const before = fs.readFileSync(file, 'utf8')
  let parsed
  try {
    parsed = JSON.parse(before)
  } catch (err) {
    return { id: adapter.id, label: adapter.label, file, action: 'error', reason: `not valid JSON (${err.message})` }
  }
  const { cfg, changed } = strategy.unwire(parsed)
  return {
    id: adapter.id,
    label: adapter.label,
    file,
    exists: true,
    action: changed ? 'update' : 'unchanged',
    before,
    after: JSON.stringify(cfg, null, 2) + '\n',
  }
}

/* -------------------------------------------------------------- writing */

export function applyPlan(plan, { write = false, now = Date.now() } = {}) {
  if (!['create', 'update'].includes(plan.action)) return { ...plan, applied: false }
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
  if (plan.action === 'unsupported' || plan.action === 'error') return `${head}\n                   ${plan.reason}`
  if (plan.action === 'unchanged') {
    return `${head}\n                   ${plan.reason ?? `already wired (found "${MARK}"), nothing to do`}`
  }
  const flag = plan.verified === false ? '  (unverified schema)' : ''
  return `${head}${flag}\n                   + ${JSON.stringify(plan.command)}`
}
