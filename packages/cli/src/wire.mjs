import fs from 'node:fs'
import path from 'node:path'
import { isDeepStrictEqual } from 'node:util'

import { oneLine } from './text.mjs'
import { resolveOnPath } from './util.mjs'

/**
 * Wiring writes a hook entry into a tool's own configuration file.
 *
 *   1. Dry run is the default. `--write` is opt-in and always leaves a backup.
 *   2. Merging is additive and idempotent. An existing nebis entry is left
 *      alone; the file is rewritten only where we own the entry.
 *   3. Unwiring removes exactly the entries carrying our marker and cleans up
 *      the containers it emptied, so no sidecar state file is needed.
 *   4. If the command cannot be resolved on PATH, wiring refuses rather than
 *      installing a hook that will never fire.
 *
 * Each tool nests its hooks differently, so every adapter carries its own
 * merge and unwire function.
 */

// Both spellings are ours: `hook` is the native-payload entry point, `record`
// the normalized one used by plugins and older wiring. Uninstall and re-apply
// must recognise either, or a second hook is appended and never removed.
// A custom --command is often `node /abs/nebis.mjs record ...`; a plain
// substring check missed it, so `--apply` appended a second hook and
// `--uninstall` could not remove it.
// The command may be quoted: POSIX single quotes (`'/opt/my app/nebis' hook`)
// or Windows double quotes. Matching only a closing `"` meant nebis could not
// recognise the entries it had just written, so wiring was never idempotent.
const MARK_RE = /(?:^|[\s"'=/\\])nebis(?:\.mjs|\.cmd|\.exe)?['"]?\s+(?:record|hook)\b/
const MARK = 'nebis record | nebis hook'

export const setupEvents = {
  codex: ['SessionEnd', 'UserPromptSubmit'],
  zcode: ['Stop', 'UserPromptSubmit', 'PostToolUse', 'PostToolUseFailure'],
  'claude-code': ['SessionEnd', 'UserPromptSubmit', 'PostToolUse'],
}

// 仅识别直接调用。包装脚本、管道、跨宿主命令和用户追加的参数均不归 setup 管理。
export function directCommand(command, tool, scope) {
  const match = /^(.+?) +(?:hook|record)(?: +--tool +([\w-]+))?(?: +--scope +(user|project))?$/.exec(command)
  if (!match || (match[2] && match[2] !== tool) || (scope && match[3] && match[3] !== scope)) return false
  const words = match[1].match(/'[^']*'(?:\\''[^']*')*|"[^"$`]*"|[\p{L}\p{N}_@%+=:,./\\-]+/gu)
  if (!words || words.join(' ') !== match[1] || words.some((word) => /^['"]?-|^\w+=/.test(word))) return false
  const names = words.map((word) => word.replace(/^['"]|['"]$/g, '').split(/[/\\]/).at(-1))
  return (names.length === 1 || (names.length === 2 && /^node(?:\.exe)?$/.test(names[0]))) &&
    /^nebis(?:\.mjs|\.cmd|\.exe)?$/.test(names.at(-1))
}

// setup 和 adapters 自动固定内核路径时，只允许升级同一宿主、作用域的直接调用。
function reviewUpgrade(before, after, tool, scope, command) {
  const groups = (config) => tool === 'zcode' ? config.hooks?.events : config.hooks
  const current = groups(before)
  const proposed = groups(after)
  const staleEvents = []
  const missingEvents = []
  for (const name of setupEvents[tool]) {
    let found = false
    for (const [i, group] of proposed[name].entries()) {
      const previous = current?.[name]?.[i]
      if (previous === undefined) continue
      if (!Array.isArray(group?.hooks) || group.hooks.some((handler) => !handler)) return { reason: `Invalid ${name} hook group.` }
      const expected = clone(previous)
      for (const [j, handler] of group.hooks.entries()) {
        if (handler.type !== 'command' || handler.command !== command) continue
        if (name === 'PostToolUse' ? group.matcher !== '^Read$' : group.matcher) continue
        const old = expected.hooks[j]
        if (!old) continue
        if (handler.enabled === false || group.enabled === false) return { reason: `${name} is disabled.`, disabled: true }
        if (old.command !== command) {
          if (!directCommand(old.command, tool, scope)) return { reason: `Review the custom ${name} command before upgrading.` }
          staleEvents.push(name)
          old.command = command
        }
        found = true
      }
      // 结束事件的接线器递归查找命令，核对整个分组以保护嵌套的用户字段。
      if (!isDeepStrictEqual(expected, group)) return { reason: `Review the custom ${name} hook group.` }
    }
    if (!found) {
      if (proposed[name].length === current?.[name]?.length) return { reason: `Review the custom ${name} hook group.` }
      missingEvents.push(name)
    }
  }
  return { staleEvents, missingEvents }
}

function owns(entry) {
  try {
    return MARK_RE.test(JSON.stringify(entry))
  } catch {
    return false
  }
}

/**
 * Quote a path for the shell that will run the hook command.
 *
 * The old test was `/\s"'"/`: a path containing `$` or a backtick was left
 * unquoted, and wrapping it in double quotes would not have helped either —
 * both are still expanded inside them. So `/opt/$USER/bin` ran a different
 * program, and `/opt/$(…)/bin` ran whatever the substitution produced.
 *
 * POSIX: single quotes are literal; only `'` needs the `'\''` dance.
 * Windows: the command line is parsed by CommandLineToArgvW, where double
 * quotes are the only quoting and an embedded quote is `\"`.
 */
function quoteCommand(value) {
  const text = String(value)
  if (process.platform === 'win32') {
    return /[\s"]/.test(text) ? `"${text.replace(/"/g, '\\"')}"` : text
  }
  // The set most shells leave alone; anything else gets quoted.
  return /[^\w@%+=:,./-]/.test(text) ? `'${text.replace(/'/g, `'\\''`)}'` : text
}

export function hookCommand(adapterId, override, resolved = null) {
  // `hook` is the native-payload entry point: it reads the tool's own event and
  // translates it into the kernel's record shape. Prefer the absolute path the
  // installer found: a GUI-launched tool often has a different PATH.
  if (override) return override
  if (resolved) return `${quoteCommand(resolved)} hook --tool ${adapterId}`
  return `nebis hook --tool ${adapterId}`
}

/**
 * Does an override actually invoke the kernel?
 *
 * `--command` is a verbatim override, which is useful for a wrapper and easy to
 * get wrong: a bare path runs `nebis` with no arguments. This is a note, not a
 * refusal — a wrapper may call the kernel in a way the text does not show.
 */
export function commandLooksInert(override) {
  if (!override) return false
  return !/\b(hook|record)\b/.test(String(override))
}

/**
 * The first word of a hook command, if it is an absolute or relative path.
 *
 * Deliberately narrow: only a token containing a separator is considered, because
 * a bare word may be a shell builtin (`:`, `true`, `cd`) that exists without being
 * on PATH. Returns null for anything else, so this can only ever warn about a
 * command that names a file.
 */
export function commandProgram(override) {
  if (!override) return null
  const text = String(override).trim()
  const quoted = /^(['"])([^'"]*)\1/.exec(text)
  const first = quoted ? quoted[2] : text.split(/\s+/)[0] ?? ''
  if (!first.includes('/') && !first.includes('\\')) return null
  // `npx -y @nebis/cli hook …` starts with a bare program, correctly not a path.
  return first
}

function clone(value) {
  return value && typeof value === 'object' ? structuredClone(value) : {}
}

/* ------------------------------------------------------- merge: write */

/** Claude Code: settings.json → hooks.<Event>[].hooks[] */
/**
 * Point an existing entry's command at a new value, leaving everything else alone.
 *
 * `--command` changes were silently dropped: every merge short-circuits on
 * "an entry of ours is already here", so the plan said `unchanged` and the new
 * command never landed — while the docs tell you to re-trust Codex *after* a
 * `--command` change. Only an explicit override repoints: without one, the
 * resolved default must not overwrite a command a human edited by hand.
 *
 * Walks the entry because each adapter nests the command differently (Claude and
 * Codex put it inside `hooks[].hooks[]`, Cursor and ZCode keep it one level up),
 * and keeps every sibling field (`timeout`, `enabled`, a hand-added key).
 */
function repointCommand(value, command) {
  let changed = false
  const walk = (node) => {
    if (Array.isArray(node)) return node.map(walk)
    if (!node || typeof node !== 'object') return node
    const next = { ...node }
    if (typeof next.command === 'string' && MARK_RE.test(next.command) && next.command !== command) {
      next.command = command
      changed = true
    }
    for (const [key, child] of Object.entries(next)) {
      if (key === 'command') continue
      next[key] = walk(child)
    }
    return next
  }
  const updated = walk(value)
  return changed ? updated : null
}

// 任务钩子与原有结束事件独立安装。卸载时保留同一组内的第三方处理器。
function taskEvents(events, names, command = null, tool = null) {
  let changed = false
  for (const name of names) {
    const matcher = name === 'PostToolUse' ? '^Read$' : undefined
    const groups = events?.[name] ?? []
    if (!Array.isArray(groups)) throw new Error(`invalid ${name} hook groups`)
    const next = []
    let found = false
    for (const group of groups) {
      if (!Array.isArray(group?.hooks)) {
        next.push(group)
        continue
      }
      const hooks = group.hooks.filter((handler) => {
        if (handler?.type !== 'command' || !MARK_RE.test(handler.command)) return true
        if (tool === 'codex' && (group.matcher || !directCommand(handler.command, tool))) return true
        if (matcher && group.matcher !== matcher) return true
        if (!command) return false
        if (!matcher && group.matcher) return true
        found = true
        if (handler.command !== command) {
          handler.command = command
          changed = true
        }
        return true
      })
      if (hooks.length === group.hooks.length) next.push(group)
      else {
        changed = true
        if (hooks.length) next.push({ ...group, hooks })
      }
    }
    if (command && !found) {
      next.push({ ...(matcher ? { matcher } : {}), hooks: [{ type: 'command', command, timeout: 3 }] })
      changed = true
    }
    if (next.length) events[name] = next
    else if (groups.length) delete events[name]
  }
  return changed
}

function mergeClaude(config, command, { explicit = false } = {}) {
  const cfg = clone(config)
  cfg.hooks ??= {}
  cfg.hooks.SessionEnd ??= []
  const mine = cfg.hooks.SessionEnd.findIndex(owns)
  if (mine !== -1) {
    const repointed = explicit ? repointCommand(cfg.hooks.SessionEnd[mine], command) : null
    if (!repointed) return { cfg, changed: false }
    cfg.hooks.SessionEnd[mine] = repointed
    return { cfg, changed: true }
  }
  cfg.hooks.SessionEnd.push({ hooks: [{ type: 'command', command, timeout: 60 }] })
  return { cfg, changed: true }
}

/** ZCode: config.json → hooks.enabled + hooks.events.<Event>[].hooks[]
 *  ZCode has no SessionEnd, so this wires Stop: which is why its tier is T0*.
 *  Verified against ZCode 0.18.0 with a real `zcode -p` Stop payload. */
function mergeZcode(config, command, { explicit = false } = {}) {
  const cfg = clone(config)
  cfg.hooks ??= {}
  // ZCode defaults hooks to disabled; set true only when the user has not
  // explicitly turned the global switch off. An explicit false is a user
  // decision and is surfaced by planWiring instead of being overwritten.
  if (cfg.hooks.enabled !== false) cfg.hooks.enabled = true
  cfg.hooks.events ??= {}
  cfg.hooks.events.Stop ??= []
  const mine = cfg.hooks.events.Stop.findIndex(owns)
  if (mine !== -1) {
    const repointed = explicit ? repointCommand(cfg.hooks.events.Stop[mine], command) : null
    if (!repointed) return { cfg, changed: false }
    cfg.hooks.events.Stop[mine] = repointed
    return { cfg, changed: true }
  }
  cfg.hooks.events.Stop.push({ hooks: [{ type: 'command', command, enabled: true, timeout: 60 }] })
  return { cfg, changed: true }
}

/** Codex CLI: hooks.json → hooks.<Event>[].hooks[]. Wiring targets hooks.json
 *  rather than config.toml so the merge stays pure JSON and no TOML parser is
 *  needed. config.toml is still read for detection.
 *
 *  Codex clamps SessionEnd to 3 seconds and warns on every startup when the
 *  config asks for more, so the timeout is 3, not the 60 used elsewhere. */
const CODEX_SESSION_END_TIMEOUT = 3

function mergeCodex(config, command, { explicit = false } = {}) {
  const cfg = clone(config)
  cfg.hooks ??= {}
  cfg.hooks.SessionEnd ??= []
  const mine = cfg.hooks.SessionEnd.findIndex(owns)
  if (mine !== -1) {
    const repointed = explicit ? repointCommand(cfg.hooks.SessionEnd[mine], command) : null
    if (!repointed) return { cfg, changed: false }
    cfg.hooks.SessionEnd[mine] = repointed
    return { cfg, changed: true }
  }
  cfg.hooks.SessionEnd.push({
    hooks: [{ type: 'command', command, timeout: CODEX_SESSION_END_TIMEOUT }],
  })
  return { cfg, changed: true }
}

/** Cursor: hooks.json → hooks.<event>[{ command }]. Event names are camelCase
 *  and entries are flat `{ command }`, not Claude's nested `hooks[]`.
 *  Schema confirmed against Cursor's hooks docs; not yet run on an install. */
function mergeCursor(config, command, { explicit = false } = {}) {
  const cfg = clone(config)
  if (cfg.version === undefined) cfg.version = 1
  cfg.hooks ??= {}
  cfg.hooks.sessionEnd ??= []
  const mine = cfg.hooks.sessionEnd.findIndex(owns)
  if (mine !== -1) {
    const repointed = explicit ? repointCommand(cfg.hooks.sessionEnd[mine], command) : null
    if (!repointed) return { cfg, changed: false }
    cfg.hooks.sessionEnd[mine] = repointed
    return { cfg, changed: true }
  }
  cfg.hooks.sessionEnd.push({ command })
  return { cfg, changed: true }
}

/* ----------------------------------------------------- merge: unwire */

function unwireClaude(config, names = ['SessionEnd', 'UserPromptSubmit', 'PostToolUse']) {
  const cfg = clone(config)
  return { cfg, changed: taskEvents(cfg.hooks, names) }
}

function unwireZcode(config) {
  const cfg = clone(config)
  if (!taskEvents(cfg.hooks?.events, ['Stop', 'UserPromptSubmit', 'PostToolUse', 'PostToolUseFailure'])) return { cfg, changed: false }
  // If nebis was the only config-file hook source, restore a pristine wrapper
  // instead of leaving hooks.enabled:true behind.
  const remaining = Object.keys(cfg.hooks.events ?? {}).filter(
    (event) => Array.isArray(cfg.hooks.events[event]) && cfg.hooks.events[event].length > 0,
  )
  if (remaining.length === 0) {
    delete cfg.hooks.events
    if (cfg.hooks.enabled === true) delete cfg.hooks.enabled
    if (Object.keys(cfg.hooks).length === 0) delete cfg.hooks
  }
  return { cfg, changed: true }
}

function unwireCodex(config) {
  const { cfg, changed } = unwireClaude(config, ['SessionEnd'])
  return { cfg, changed: taskEvents(cfg.hooks, ['UserPromptSubmit'], null, 'codex') || changed }
}

function unwireCursor(config) {
  const cfg = clone(config)
  if (!Array.isArray(cfg.hooks?.sessionEnd)) return { cfg, changed: false }
  const kept = cfg.hooks.sessionEnd.filter((e) => !owns(e))
  const changed = kept.length !== cfg.hooks.sessionEnd.length
  if (!changed) return { cfg, changed: false }
  if (kept.length > 0) cfg.hooks.sessionEnd = kept
  else delete cfg.hooks.sessionEnd
  // `hooks` and `version` stay: same reason as Claude Code above.
  return { cfg, changed: true }
}

/**
 * Plugin adapters are not a JSON merge: the host loads a JS file, so wiring is
 * "copy our plugin into the directory the host scans". `source` is resolved
 * from the kernel package, which keeps a single copy to maintain.
 */
const PLUGIN_MARKER = 'nebis-plugin'
const PLUGIN_INSTALL = {
  opencode: {
    // packages/cli/src → packages/opencode/nebis.js
    source: (kernelRoot) => path.join(kernelRoot, '..', 'opencode', 'nebis.js'),
    project: (cwd) => path.join(cwd, '.opencode', 'plugin', 'nebis.js'),
    user: (home) => path.join(home, '.config', 'opencode', 'plugin', 'nebis.js'),
  },
}

const STRATEGIES = {
  'claude-code': { merge: mergeClaude, unwire: unwireClaude, verified: true, documented: true },
  // Codex parses the file but refuses to run an untrusted non-managed hook, so
  // the plan has to say so instead of leaving the user with a silent no-op.
  codex: { merge: mergeCodex, unwire: unwireCodex, verified: false, documented: true, needsTrust: true },
  cursor: { merge: mergeCursor, unwire: unwireCursor, verified: false, documented: true },
  zcode: { merge: mergeZcode, unwire: unwireZcode, verified: true, documented: true },
}

/* ------------------------------------------------------------- planning */

function planPluginWiring(adapter, plugin, { cwd, home, scope, kernelRoot, verifyPath, env }) {
  const base = { id: adapter.id, label: adapter.label, tier: adapter.tier, mechanism: adapter.mechanism }
  if (!kernelRoot) {
    return { ...base, action: 'unsupported', reason: 'plugin source needs the kernel package path' }
  }
  const source = plugin.source(kernelRoot)
  let text
  try {
    text = fs.readFileSync(source, 'utf8')
  } catch {
    return {
      ...base,
      action: 'unsupported',
      reason: `plugin source not shipped with this install (${source}); install @nebis/opencode from npm`,
    }
  }

  const file = plugin[scope](scope === 'user' ? home : cwd)
  let before = null
  try {
    before = fs.readFileSync(file, 'utf8')
  } catch {
    before = null
  }

  const resolved = resolveOnPath('nebis', env)
  if (!resolved && verifyPath) {
    return {
      ...base,
      file,
      action: 'error',
      verified: false,
      documented: true,
      reason:
        '`nebis` is not on PATH, so the plugin would fail to record — install it globally ' +
        '(`npm i -g @nebis/cli`) or set NEBIS_CMD in the host environment',
    }
  }
  // Bake the resolved kernel path in so a GUI-launched host, whose PATH often
  // differs from the shell's, still finds it.
  const after = resolved
    ? text.replace(
        "const command = process.env.NEBIS_CMD ?? options.command ?? 'nebis'",
        `const command = process.env.NEBIS_CMD ?? options.command ?? ${JSON.stringify(resolved)}`,
      )
    : text

  const action = before === null ? 'create' : before === after ? 'unchanged' : 'update'
  return {
    ...base,
    file,
    exists: before !== null,
    action,
    verified: false,
    documented: true,
    command: resolved ?? 'nebis',
    before,
    after,
  }
}

export function planWiring(
  adapter,
  {
    cwd = process.cwd(),
    home = process.env.HOME,
    command,
    autoRecall = false,
    scope = 'user',
    env = process.env,
    verifyPath = true,
    kernelRoot = null,
  } = {},
) {
  const strategy = STRATEGIES[adapter.id]
  const plugin = PLUGIN_INSTALL[adapter.id]
  if (autoRecall && !Object.hasOwn(setupEvents, adapter.id)) {
    return { id: adapter.id, label: adapter.label, action: 'error', reason: 'No automatic recall wiring for this host. Check nebis adapters for plugin options.' }
  }
  if (!strategy && plugin) {
    return planPluginWiring(adapter, plugin, { cwd, home, scope, kernelRoot, verifyPath, env })
  }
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

  // A hook whose command cannot be resolved never fires, so refuse before
  // writing one. When it does resolve, write the absolute path.
  // 固定正在安装的内核，避免桌面进程的 PATH 命中旧版本。只有用户传入的命令可覆盖包装脚本。
  const pinned = autoRecall && !command && kernelRoot
    ? `${quoteCommand(process.execPath)} ${quoteCommand(path.join(kernelRoot, 'bin', 'nebis.mjs'))} hook --tool ${adapter.id}`
    : null
  const resolved = command || pinned ? null : resolveOnPath('nebis', env)
  let cmd = hookCommand(adapter.id, command || pinned, resolved)
  if (autoRecall && (!MARK_RE.test(cmd) || !cmd.endsWith(`hook --tool ${adapter.id}`) ||
      (adapter.id === 'codex' && !directCommand(cmd, adapter.id)))) {
    return { id: adapter.id, label: adapter.label, file, action: 'error', reason: `task hooks require nebis hook --tool ${adapter.id}` }
  }
  if (autoRecall && scope === 'project') cmd += ' --scope project'
  const { cfg, changed: wired } = strategy.merge(parsed, cmd, { explicit: Boolean(command || pinned) })
  const taskHooks = autoRecall && taskEvents(adapter.id === 'zcode' ? cfg.hooks.events : cfg.hooks,
    setupEvents[adapter.id].slice(1), cmd, adapter.id)
  const review = autoRecall && !command ? reviewUpgrade(parsed, cfg, adapter.id, scope, cmd) : null
  if (review?.reason) return { id: adapter.id, label: adapter.label, file, action: 'error', ...review }
  const changed = wired || taskHooks || (autoRecall && adapter.id === 'zcode' && parsed.hooks?.enabled !== true)

  if (adapter.id === 'zcode' && parsed?.hooks?.enabled === false) {
    return {
      id: adapter.id,
      label: adapter.label,
      file,
      action: 'error',
      verified: strategy.verified,
      documented: strategy.documented,
      reason:
        'ZCode hooks.enabled is false; enable hooks in ZCode Settings before wiring (nebis will not override a global opt-out)',
    }
  }

  if (changed && verifyPath && !command && !pinned && !resolved) {
    return {
      id: adapter.id,
      label: adapter.label,
      file,
      action: 'error',
      verified: strategy.verified,
      documented: strategy.documented,
      // The advice must be a command that works. `--command` replaces the whole
      // hook command, so a bare path yields `nebis` with no arguments: it prints
      // help, records nothing, and the hook looks wired.
      reason:
        '`nebis` is not on PATH, so this hook would never fire — install it globally ' +
        `(\`npm i -g @nebis/cli\`) or pass --command "<absolute path to nebis> hook --tool ${adapter.id}"`,
    }
  }

  return {
    id: adapter.id,
    label: adapter.label,
    tier: adapter.tier,
    file,
    exists,
    action: changed ? (exists ? 'update' : 'create') : 'unchanged',
    ...review,
    verified: strategy.verified,
    documented: strategy.documented,
    needsTrust: Boolean(strategy.needsTrust) || (adapter.id === 'zcode' && scope === 'project'),
    // `note` is one field, and two different things can be wrong with the same
    // override — a bare path *and* a path that does not exist are both common. They
    // were computed independently and the second overwrote the first, so only one
    // of the two problems was ever visible.
    note: (() => {
      const problems = []
      if (autoRecall && adapter.id === 'codex') problems.push('Return local matches on UserPromptSubmit. Review both prompt and session hooks in /hooks.')
      else if (autoRecall) problems.push(`Record managed SKILL.md reads and return up to 3 local matches on UserPromptSubmit${adapter.id === 'zcode' ? ' and collect correction and failure fingerprints' : ''}.`)
      if (commandLooksInert(command)) {
        problems.push(
          `--command does not mention \`hook\` or \`record\`: it runs the kernel with no subcommand, ` +
            `which prints help and records nothing. Expected something like "<path> hook --tool ${adapter.id}".`,
        )
      }
      // The default command is verified: unresolvable, it is refused. An override
      // is taken verbatim and was never checked, so `--command "/nope/nebis hook …"`
      // was written without a word — and so was the easy mistake of passing a path
      // with spaces unquoted, where the shell runs `/tmp/dir` and stops.
      const program = commandProgram(command)
      if (program) {
        const exists = program.startsWith('/')
          ? fs.existsSync(program)
          : fs.existsSync(path.resolve(cwd, program))
        if (!exists) {
          problems.push(
            `--command names ${program}, which does not exist: the hook would fail on every turn. ` +
              'Paths with spaces must be quoted (`"<path with spaces>/nebis" hook --tool ' +
              `${adapter.id}\`).`,
          )
        }
      }
      return problems.length > 0 ? problems.join(' ') : null
    })(),
    command: cmd,
    before,
    after: JSON.stringify(cfg, null, 2) + '\n',
  }
}

/**
 * Verification facts for an unwire plan.
 *
 * `planWiring` reports them, `planUnwiring` did not, so `formatPlan` fell through
 * to "(unverified schema)" — telling the operator that removing a hook from
 * Claude Code was based on an unverified schema, when the same adapter's wiring
 * is verified.
 */
function provenance(strategy) {
  return {
    verified: strategy?.verified ?? null,
    documented: strategy?.documented ?? null,
    needsTrust: Boolean(strategy?.needsTrust),
  }
}

export function planUnwiring(
  adapter,
  { cwd = process.cwd(), home = process.env.HOME, scope = 'user' } = {},
) {
  const strategy = STRATEGIES[adapter.id]
  const plugin = PLUGIN_INSTALL[adapter.id]
  if (!strategy && plugin) {
    const file = plugin[scope](scope === 'user' ? home : cwd)
    let before = null
    try {
      before = fs.readFileSync(file, 'utf8')
    } catch {
      before = null
    }
    if (before === null) {
      return {
        id: adapter.id,
        label: adapter.label,
        file,
        action: 'unchanged',
        reason: 'plugin is not installed',
        ...provenance(null),
      }
    }
    if (!before.includes(PLUGIN_MARKER)) {
      return {
        id: adapter.id,
        label: adapter.label,
        file,
        action: 'unchanged',
        reason: 'this file was not installed by nebis; leaving it alone',
        ...provenance(null),
      }
    }
    return {
      id: adapter.id,
      label: adapter.label,
      file,
      exists: true,
      action: 'remove',
      before,
      after: null,
      ...provenance(null),
    }
  }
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
    // How many entries went away, so the text view can say it instead of printing
    // `+ undefined` for a rewrite that adds no command.
    removed:
      typeof strategy.unwire === 'function'
        ? countMarkedEntries(JSON.parse(before)) - countMarkedEntries(cfg)
        : 0,
    ...provenance(strategy),
    // "unchanged" alone leaves the operator guessing. The common cause is a
    // command edited by hand: it no longer carries the mark nebis looks for, so
    // nothing is recognised as ours and nothing is removed.
    ...(changed
      ? {}
      : {
          reason:
            `no nebis hook entry found in ${path.basename(file)} — nothing to remove` +
            ' (if the command was edited by hand, remove that entry yourself)',
        }),
    before,
    after: JSON.stringify(cfg, null, 2) + '\n',
  }
}

/* -------------------------------------------------------------- writing */

/** Six base-36 characters: enough that a same-millisecond collision is not a thing. */
function randomSuffix() {
  return Math.random().toString(36).slice(2, 8)
}

/**
 * Backups this kernel left beside a file, oldest first.
 *
 * Named `<file>.nebis-<ts>[-rand].bak`, so they are identifiable without a
 * manifest — and a user's own `settings.json.bak` is not one of them.
 */
export function nebisBackups(file) {
  try {
    const dir = path.dirname(file)
    const base = path.basename(file)
    return fs
      .readdirSync(dir)
      .filter((name) => name.startsWith(`${base}.nebis-`) && name.endsWith('.bak'))
      .map((name) => path.join(dir, name))
      .sort()
  } catch {
    return []
  }
}

/**
 * Remove the backups that hold a nebis-era snapshot, keeping the user's original.
 *
 * `--uninstall` says "take it back out", and it left one more backup per run
 * instead: five `settings.json.nebis-*.bak` beside a config the command had just
 * cleaned. The ones that contain our marker are intermediate states of a config we
 * no longer wire; the one that does **not** is the file as it was before nebis ever
 * touched it, which is the only copy worth keeping.
 */
function pruneNebisBackups(file) {
  let removed = 0
  for (const backup of nebisBackups(file)) {
    let text
    try {
      text = fs.readFileSync(backup, 'utf8')
    } catch {
      continue
    }
    if (!MARK_RE.test(text)) continue
    try {
      fs.rmSync(backup, { force: true })
      removed += 1
    } catch {
      /* a read-only directory leaves the backup; nothing to report per file */
    }
  }
  return removed
}

export function applyPlan(plan, { write = false, now = Date.now(), pruneBackups = false } = {}) {
  if (plan.action === 'remove') {
    if (!write) return { ...plan, applied: false, dryRun: true }
    fs.rmSync(plan.file, { force: true })
    return { ...plan, applied: true, backup: null }
  }
  if (!['create', 'update'].includes(plan.action)) return { ...plan, applied: false }
  if (!write) return { ...plan, applied: false, dryRun: true }

  fs.mkdirSync(path.dirname(plan.file), { recursive: true })
  let backup = null
  if (plan.exists && plan.before !== null) {
    // Two rewires in the same millisecond asked for the same name, and the second
    // silently overwrote the first backup — a safety net that can be replaced is
    // not one. The random suffix makes the name unique and `wx` makes the
    // uniqueness a guarantee rather than an assumption.
    const base = `${plan.file}.nebis-${now}`
    for (let attempt = 0; attempt < 20 && backup === null; attempt += 1) {
      const candidate = attempt === 0 ? `${base}.bak` : `${base}-${randomSuffix()}.bak`
      try {
        fs.writeFileSync(candidate, plan.before, { encoding: 'utf8', flag: 'wx' })
        backup = candidate
      } catch (err) {
        if (err.code !== 'EEXIST') throw err
      }
    }
    if (backup === null) {
      // Better to refuse than to write the config without a copy of what it was.
      return {
        ...plan,
        applied: false,
        error: `cannot write a backup beside ${plan.file}; the file was left untouched`,
      }
    }
  }
  fs.writeFileSync(plan.file, plan.after, 'utf8')
  // Only after the file is safely written: a failure above must leave every backup
  // where it was.
  const pruned = pruneBackups ? pruneNebisBackups(plan.file) : 0
  return { ...plan, applied: true, backup, prunedBackups: pruned }
}

/* --------------------------------------------------------------- report */

/**
 * How many entries in a hook config carry the nebis mark.
 *
 * Used to describe an unwiring: the plan rewrites a file rather than adding a
 * command, so "1 entry removed" is the fact the operator needs. Counts command
 * objects, so a wrapper holding one marked command counts once.
 */
function countMarkedEntries(cfg) {
  if (Array.isArray(cfg)) return cfg.reduce((sum, item) => sum + countMarkedEntries(item), 0)
  if (cfg && typeof cfg === 'object') {
    if (typeof cfg.command === 'string' && MARK_RE.test(cfg.command)) return 1
    return Object.values(cfg).reduce((sum, item) => sum + countMarkedEntries(item), 0)
  }
  return 0
}

export function formatPlan(plan) {
  // `file` comes from HOME or cwd, `label` from an adapter; neither is a line.
  const head = `${oneLine(plan.label).padEnd(18)} ${oneLine(plan.action).padEnd(10)} ${oneLine(plan.file ?? '-')}`
  if (plan.action === 'unsupported' || plan.action === 'error') return `${head}\n                   ${plan.reason}`
  if (plan.action === 'unchanged') {
    return `${head}\n                   ${plan.reason ?? `already wired (found ${MARK}), nothing to do`}`
  }
  if (plan.action === 'remove') return `${head}\n                   - installed plugin file removed`
  const flag =
    plan.verified === true
      ? ''
      : plan.documented === true
        ? '  (schema documented, not run here)'
        : '  (unverified schema)'
  const trust = plan.needsTrust
    ? plan.id === 'zcode'
      ? '\n                   review workspace hook trust in ZCode Settings before use'
      : '\n                   run /hooks in Codex to trust it; trust follows the command, so re-trust after a --command change'
    : ''
  // A note is a warning about the command itself, so it has to be visible in the
  // text view too — not only in --json.
  const note = plan.note ? `\n                   ! ${plan.note}` : ''
  // Unwiring rewrites a file without adding a command, so `plan.command` is
  // undefined there — and the line printed `+ undefined`, which is what the
  // operator saw instead of "one entry removed".
  if (!plan.command) {
    const removed = Number.isInteger(plan.removed) && plan.removed > 0 ? plan.removed : null
    const what = removed === null ? 'nebis entries removed' : `${removed} nebis entr${removed === 1 ? 'y' : 'ies'} removed`
    return `${head}${flag}\n                   - ${what}${note}`
  }
  return `${head}${flag}\n                   + ${JSON.stringify(plan.command)}${trust}${note}`
}
