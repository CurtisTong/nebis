import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { isDeepStrictEqual } from 'node:util'

import { BUILTIN_ADAPTERS } from './adapters.mjs'
import { KERNEL_ROOT } from './cli-core.mjs'
import { oneLine } from './text.mjs'
import { resolveOnPath, sha256 } from './util.mjs'

/**
 * Wiring writes a hook entry into a tool's own configuration file.
 *
 *   1. Dry run is the default. `--write` is opt-in and always leaves a backup.
 *   2. Merging is additive and idempotent. An existing nebis entry is left
 *      alone; the file is rewritten only where we own the entry.
 *   3. Unwiring removes exactly the entries carrying our marker and cleans up
 *      the containers it emptied.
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

// 宿主策略来自 adapters.mjs 的 `wire` 元数据：钩子事件、分组位置、全局开关与
// 授信要求。setup 与 wire 共用这一份声明，不再各自按 adapter id 分支。
const adapterWire = (id) => BUILTIN_ADAPTERS.find((adapter) => adapter.id === id)?.wire ?? {}

// 只列出可一键接入（声明了 setup 事件）的宿主。事件顺序即安装顺序：第一个是
// 轮次结束事件，其余是任务钩子。
export const setupEvents = Object.fromEntries(
  BUILTIN_ADAPTERS
    .filter((adapter) => Array.isArray(adapter.wire?.events) && adapter.wire.events.length > 0)
    .map((adapter) => [adapter.id, adapter.wire.events]),
)

function valueAt(object, keys) {
  return keys.reduce((node, key) => node?.[key], object)
}

// 钩子分组在宿主配置里的位置：zcode 是 hooks.events，其余是 hooks。
function hooksOf(config, id) {
  return valueAt(config, adapterWire(id).hooksPath ?? ['hooks'])
}

/** 该宿主在这个作用域是否需要用户在宿主界面里手动授信（声明式，不按 id 判断）。 */
export function requiresTrust(adapter, scope) {
  return adapter?.wire?.trust?.[scope] === true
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
  const current = hooksOf(before, tool)
  const proposed = hooksOf(after, tool)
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

// adapters 兼容旧版直接命令和附加参数。包装脚本只能凭本次显式安装的摘要认领。
function zcodeCommand(command, scope, custom) {
  if (typeof command !== 'string') return false
  if (custom && sha256(command) === custom) return true
  const normalized = command.replace(/^npx (?:-y )?@nebis\/(?:cli|nebis) /, 'nebis ')
  if (directCommand(normalized, 'zcode', scope)) return true
  const match = /^(.+? +(?:hook|record))((?: +[\w@%=:,./\\-]+)*(?: +#.*)?)$/.exec(normalized)
  if (!match || !directCommand(match[1], 'zcode')) return false
  for (const [, option, value] of match[2].matchAll(/ +--(scope|tool)(?:=| +)([^ ]+)/g)) {
    if (value !== (option === 'tool' ? 'zcode' : scope)) return false
  }
  return true
}

// 任务钩子与原有结束事件独立安装。卸载时保留同一组内的第三方处理器。
function taskEvents(events, names, command = null, tool = null, accepts = null) {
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
        if (handler?.type !== 'command') return true
        if (matcher && group.matcher !== matcher) return true
        if (accepts && !matcher && group.matcher) return true
        if (accepts ? !accepts(handler.command) : !MARK_RE.test(handler.command)) return true
        if (adapterWire(tool).strictTaskHooks && (group.matcher || !directCommand(handler.command, tool))) return true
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
function mergeZcode(config, command, { explicit = false, accepts } = {}) {
  const cfg = clone(config)
  cfg.hooks ??= {}
  // ZCode defaults hooks to disabled; set true only when the user has not
  // explicitly turned the global switch off. An explicit false is a user
  // decision and is surfaced by planWiring instead of being overwritten.
  if (cfg.hooks.enabled !== false) cfg.hooks.enabled = true
  cfg.hooks.events ??= {}
  cfg.hooks.events.Stop ??= []
  if (accepts) {
    for (const group of cfg.hooks.events.Stop) {
      if (group?.matcher || !Array.isArray(group?.hooks)) continue
      const handler = group.hooks.find((h) => h?.type === 'command' && accepts(h.command))
      if (!handler) continue
      if (!explicit || handler.command === command) return { cfg, changed: false }
      handler.command = command
      return { cfg, changed: true }
    }
  } else {
    // 自动升级仍由 reviewUpgrade 对照原分组，遇到包装命令或嵌套改动时拒绝。
    const mine = cfg.hooks.events.Stop.findIndex(owns)
    if (mine !== -1) {
      const repointed = explicit ? repointCommand(cfg.hooks.events.Stop[mine], command) : null
      if (!repointed) return { cfg, changed: false }
      cfg.hooks.events.Stop[mine] = repointed
      return { cfg, changed: true }
    }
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

function unwireZcode(config, { scope, file }) {
  const cfg = clone(config)
  const { custom } = zcodeOrigin(file, fs.lstatSync(file))
  const accepts = (command) => zcodeCommand(command, scope, custom)
  return { cfg, changed: taskEvents(cfg.hooks?.events, setupEvents.zcode, null, 'zcode', accepts) }
}

// 只采信与本次安装文件身份相符的备份。新建配置没有原件，用独占凭据标识。
const createdTag = 'nebis.zcode.created.v1\n'
const fileKey = (stat) => sha256(`${stat.dev}:${stat.ino}:${stat.birthtimeMs}`).slice(0, 24)
const receiptPath = (file, stat, created) => `${file}.nebis-${fileKey(stat)}.${created ? 'created' : 'origin'}`

// 重装只传递首次备份的身份，不复制或覆盖原件。自定义命令只记录摘要。
function zcodeOrigin(file, stat) {
  const key = fileKey(stat)
  for (const created of [true, false]) {
    const receipt = receiptPath(file, stat, created)
    try {
      const info = fs.lstatSync(receipt)
      if (!info.isFile() || info.nlink !== 1 || info.size > 256) continue
      const text = fs.readFileSync(receipt, 'utf8')
      if (created && text === createdTag) return { receipt, created }
      const match = /^nebis\.zcode\.origin\.v1\n([a-f0-9]{24})\n([a-f0-9]{64})?\n$/.exec(text)
      if (match) return { receipt, created, key: match[1], custom: match[2] }
    } catch { /* 无凭据时只核对当前文件身份 */ }
  }
  return { key }
}

function originBackup(file, key) {
  return nebisBackups(file).find((name) => name.endsWith(`${key}.bak`))
}

// 两种卸载只共享外层清理。保留各自的命令匹配规则，不从备份覆盖用户后续编辑。
export function zcodeRemovalText(file, cfg, removedEvents) {
  const stat = fs.lstatSync(file)
  let original
  let text
  try {
    const origin = zcodeOrigin(file, stat)
    if (origin.created) text = '{}\n'
    else {
      const backup = originBackup(file, origin.key)
      if (backup) text = fs.readFileSync(backup, 'utf8')
    }
    if (text) original = JSON.parse(text)
  } catch { /* 缺失或损坏的备份不能参与还原 */ }
  if (!original) return JSON.stringify(cfg, null, 2) + '\n'
  const hooks = cfg.hooks
  const previous = original?.hooks
  for (const name of removedEvents) {
    if (!(name in hooks.events) && isDeepStrictEqual(previous?.events?.[name], [])) hooks.events[name] = []
  }
  if (hooks.enabled === true && previous?.enabled !== true &&
      (!Object.keys(hooks.events).length || isDeepStrictEqual(hooks.events, previous?.events))) delete hooks.enabled
  if (!Object.keys(hooks.events).length && !previous?.events) delete hooks.events
  if (!Object.keys(hooks).length && !previous) delete cfg.hooks
  return isDeepStrictEqual(cfg, original) ? text : JSON.stringify(cfg, null, 2) + '\n'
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
  codex: { merge: mergeCodex, unwire: unwireCodex, verified: false, documented: true },
  cursor: { merge: mergeCursor, unwire: unwireCursor, verified: false, documented: true },
  zcode: { merge: mergeZcode, unwire: unwireZcode, verified: true, documented: true, removalText: zcodeRemovalText },
}

// 从元数据补齐策略上的通用字段，避免两份授信/提示文案。
for (const [id, strategy] of Object.entries(STRATEGIES)) {
  const wire = adapterWire(id)
  // An unwire plan has no scope, so it can only say "trust is required
  // everywhere"; a scope-limited requirement is reported by planWiring.
  strategy.needsTrust = Boolean(wire.trust?.user && wire.trust?.project)
  strategy.trustNote = wire.trust?.plan ?? null
}


/**
 * The hook fields a merge is about to touch must already have the shape it
 * assumes. `adapters --apply` does not run setup's structural checks, so a
 * malformed config (for example `hooks.SessionEnd = {}`) reached
 * `.findIndex(...)` and surfaced a raw TypeError instead of a plan error.
 */
function wiringShapeError(parsed, adapter) {
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return 'host configuration must be a JSON object'
  const id = adapter.id
  const hookPath = adapterWire(id).hooksPath ?? ['hooks']
  let node = parsed
  for (const key of hookPath) {
    const next = node?.[key]
    if (next === undefined) return null
    if (!next || typeof next !== 'object' || Array.isArray(next)) return `${hookPath.join('.')} must be an object`
    node = next
  }
  if (id === 'cursor') {
    const list = node.sessionEnd
    if (list !== undefined && !Array.isArray(list)) return 'hooks.sessionEnd must be an array'
    return null
  }
  for (const name of setupEvents[id] ?? []) {
    const groups = node[name]
    if (groups === undefined) continue
    if (!Array.isArray(groups)) return `${name} hook groups must be an array`
    for (const group of groups) {
      if (!group || typeof group !== 'object' || Array.isArray(group)) return `${name} hook groups contain a non-object entry`
      if (group.hooks !== undefined && !Array.isArray(group.hooks)) return `${name} hook group has a non-array hooks field`
    }
  }
  return null
}

function strategyOf(adapter) {
  return STRATEGIES[adapter.id]
}

/**
 * The text to write after removing hook entries. Most hosts are a plain JSON
 * re-serialise; a strategy may supply its own restoration (zcode restores the
 * pre-install file from its receipt rather than leaving its enabled switch on).
 */
export function removalText(adapter, file, config, removedEvents) {
  const strategy = strategyOf(adapter)
  return typeof strategy?.removalText === 'function'
    ? strategy.removalText(file, config, removedEvents)
    : JSON.stringify(config, null, 2) + '\n'
}

/* ------------------------------------------------------------- planning */

// 规划前拒绝读取重定向的宿主文件，落盘前再检查一次，避免 rename 替换链接本身。
export function wiringPathError(file, base = path.resolve(file, '../..')) {
  let entry = path.resolve(base)
  const target = path.resolve(file)
  for (const segment of path.relative(entry, target).split(path.sep)) {
    entry = path.join(entry, segment)
    const stat = fs.lstatSync(entry, { throwIfNoEntry: false })
    if (!stat) break
    if (stat.isSymbolicLink() || (stat.isFile() && stat.nlink > 1)) return 'Review linked configuration paths before wiring.'
    if (entry === target ? !stat.isFile() : !stat.isDirectory()) return 'Check configuration path types before wiring.'
  }
  return null
}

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

  const scopeRoot = scope === 'user' ? home : cwd
  const file = plugin[scope](scopeRoot)
  const reason = wiringPathError(file, scopeRoot)
  if (reason) return { ...base, file, action: 'error', reason }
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
    scopeRoot,
    exists: before !== null,
    action,
    verified: false,
    documented: true,
    command: resolved ?? 'nebis',
    before,
    after,
  }
}

/* ---------------------------------------------------------- mcp wiring */

function plainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function mcpPathBase(value) {
  return String(value ?? '').trim().split(/[\\/]/).filter(Boolean).pop()?.toLowerCase() ?? ''
}

/**
 * Whether an existing `mcpServers.nebis` entry is one nebis wrote or pinned.
 *
 * Both POSIX and Windows separators are accepted so a config created on one
 * platform (or by an older install) can still be updated instead of being
 * mistaken for someone else's server. Unknown content is never overwritten.
 */
export function isNebisMcpEntry(entry) {
  if (!plainObject(entry) || typeof entry.command !== 'string') return false
  const command = mcpPathBase(entry.command)
  const launcher = ['nebis', 'nebis.cmd', 'nebis.exe', 'nebis-mcp', 'nebis-mcp.cmd', 'nebis-mcp.exe']
  if (!launcher.includes(command) && command !== 'node' && command !== 'node.exe') return false
  if (command === 'nebis-mcp' || command.startsWith('nebis-mcp.')) return true
  const args = Array.isArray(entry.args) ? entry.args.filter((arg) => typeof arg === 'string') : []
  const hasMcp = args.some((arg) => arg === 'mcp' || mcpPathBase(arg) === 'mcp')
  if (!hasMcp) return false
  if (command === 'node' || command === 'node.exe') {
    return args.some((arg) => /^nebis(?:-mcp)?(?:\.mjs|\.cmd|\.exe)?$/i.test(mcpPathBase(arg)))
  }
  return true
}

function mcpServersPath(adapter) {
  const declared = adapter?.mcpConfig?.serversPath
  return Array.isArray(declared) && declared.length > 0 ? declared : ['mcpServers']
}

function mcpServerName(adapter) {
  return typeof adapter?.mcpConfig?.server === 'string' && adapter.mcpConfig.server
    ? adapter.mcpConfig.server
    : 'nebis'
}

function mcpConfigPath(adapter, scope, scopeRoot) {
  return adapter?.mcpConfig?.[scope]?.(scopeRoot) ?? null
}

function mcpPinnedEntry(adapter, scope) {
  const host = adapter?.mcpConfig?.host ?? adapter.id
  return {
    command: process.execPath,
    args: [path.join(KERNEL_ROOT, 'bin', 'nebis.mjs'), 'mcp', '--scope', scope, '--host', host],
  }
}

function mcpEntryEqual(entry, desired) {
  return isDeepStrictEqual(entry?.command, desired.command) && isDeepStrictEqual(entry?.args, desired.args)
}

function planMcpWiring(
  adapter,
  { cwd = process.cwd(), home = process.env.HOME, scope = 'user', command, explicit = true } = {},
) {
  const base = { id: adapter.id, label: adapter.label, tier: adapter.tier, mechanism: 'mcp' }
  if (!explicit) {
    return { ...base, action: 'unsupported', reason: `MCP host requires explicit --tool ${adapter.id}` }
  }
  if (command !== undefined) {
    return {
      ...base,
      action: 'error',
      reason:
        `--command is for hook commands; ${adapter.label} uses MCP with the installed Node/CLI ` +
        `absolute path (${process.execPath} ${path.join(KERNEL_ROOT, 'bin', 'nebis.mjs')} mcp ...)`,
    }
  }
  const scopeRoot = scope === 'user' ? home : cwd
  const file = mcpConfigPath(adapter, scope, scopeRoot)
  if (!file) return { ...base, action: 'unsupported', reason: `no ${scope}-scope MCP config path` }
  const reason = wiringPathError(file, scopeRoot)
  if (reason) return { ...base, file, action: 'error', reason }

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
          ...base,
          file,
          action: 'error',
          reason: `existing file is not valid JSON (${err.message}); refusing to touch it`,
        }
      }
    }
    if (!plainObject(parsed)) {
      return { ...base, file, action: 'error', reason: 'existing file is not a JSON object; refusing to touch it' }
    }
  }

  const serversPath = mcpServersPath(adapter)
  const serversKey = serversPath[0]
  const server = mcpServerName(adapter)
  const desired = mcpPinnedEntry(adapter, scope)
  const cfg = structuredClone(parsed)
  if (serversPath.length !== 1) {
    return { ...base, file, action: 'unsupported', reason: 'nested MCP server paths are not supported' }
  }
  if (cfg[serversKey] !== undefined && !plainObject(cfg[serversKey])) {
    return {
      ...base,
      file,
      action: 'error',
      reason: `${serversPath.join('.')} in existing file is not an object; refusing to touch it`,
    }
  }
  if (!cfg[serversKey]) cfg[serversKey] = {}
  const servers = cfg[serversKey]
  let action = 'unchanged'
  if (!Object.prototype.hasOwnProperty.call(servers, server) || servers[server] === undefined) {
    servers[server] = desired
    action = exists ? 'update' : 'create'
  } else if (mcpEntryEqual(servers[server], desired)) {
    action = 'unchanged'
  } else if (isNebisMcpEntry(servers[server])) {
    // Preserve user fields (env, type, disabled, ...) while re-pinning paths.
    servers[server] = { ...servers[server], command: desired.command, args: desired.args }
    action = 'update'
  } else {
    return {
      ...base,
      file,
      action: 'error',
      reason:
        `existing ${serversPath.join('.')}.${server} is not recognised as a nebis MCP server; ` +
        'review or remove it manually before wiring',
    }
  }
  const after = action === 'unchanged'
    ? before ?? JSON.stringify(cfg, null, 2) + '\n'
    : JSON.stringify(cfg, null, 2) + '\n'
  return {
    ...base,
    file,
    scopeRoot,
    exists,
    action,
    server,
    serversPath,
    verified: false,
    documented: true,
    needsTrust: false,
    command: desired.command,
    args: desired.args,
    note:
      adapter.mcpConfig?.reloadNote ??
      `Reload or restart ${adapter.label} or confirm the MCP connection turns green.`,
    before,
    after,
  }
}

function planMcpUnwiring(adapter, { cwd = process.cwd(), home = process.env.HOME, scope = 'user', explicit = true } = {}) {
  const base = { id: adapter.id, label: adapter.label, tier: adapter.tier, mechanism: 'mcp' }
  if (!explicit) {
    return { ...base, action: 'unsupported', reason: `MCP host requires explicit --tool ${adapter.id}` }
  }
  const scopeRoot = scope === 'user' ? home : cwd
  const file = mcpConfigPath(adapter, scope, scopeRoot)
  if (!file) return { ...base, action: 'unsupported', reason: `no ${scope}-scope MCP config path` }
  const reason = wiringPathError(file, scopeRoot)
  if (reason) return { ...base, file, action: 'error', reason, verified: false, documented: true }
  if (!fs.existsSync(file)) {
    return { ...base, file, action: 'unchanged', reason: 'no config file', verified: false, documented: true }
  }
  let before
  let parsed
  try {
    before = fs.readFileSync(file, 'utf8')
    parsed = before.trim() === '' ? {} : JSON.parse(before)
  } catch (err) {
    return { ...base, file, action: 'error', reason: `not valid JSON (${err.message})`, verified: false, documented: true }
  }
  if (!plainObject(parsed)) {
    return { ...base, file, action: 'error', reason: 'existing file is not a JSON object', verified: false, documented: true }
  }
  const serversPath = mcpServersPath(adapter)
  const server = mcpServerName(adapter)
  if (serversPath.length !== 1) {
    return { ...base, file, action: 'unsupported', reason: 'nested MCP server paths are not supported' }
  }
  const serversKey = serversPath[0]
  if (parsed[serversKey] !== undefined && !plainObject(parsed[serversKey])) {
    return {
      ...base,
      file,
      action: 'error',
      reason: `${serversPath.join('.')} in existing file is not an object`,
      verified: false,
      documented: true,
    }
  }
  const servers = parsed[serversKey]
  if (!servers || !Object.prototype.hasOwnProperty.call(servers, server) || servers[server] === undefined) {
    return {
      ...base,
      file,
      action: 'unchanged',
      reason: `no ${serversPath.join('.')}.${server} entry found — nothing to remove`,
      verified: false,
      documented: true,
    }
  }
  if (!isNebisMcpEntry(servers[server])) {
    return {
      ...base,
      file,
      action: 'unchanged',
      reason: `existing ${serversPath.join('.')}.${server} is not recognised as a nebis MCP server; leaving it alone`,
      verified: false,
      documented: true,
    }
  }
  const cfg = structuredClone(parsed)
  delete cfg[serversKey][server]
  if (Object.keys(cfg[serversKey]).length === 0) delete cfg[serversKey]
  const after = Object.keys(cfg).length === 0 ? '{}\n' : JSON.stringify(cfg, null, 2) + '\n'
  return {
    ...base,
    file,
    scopeRoot,
    scope,
    exists: true,
    action: 'update',
    server,
    serversPath,
    removed: 1,
    verified: false,
    documented: true,
    needsTrust: false,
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
    explicit = true,
  } = {},
) {
  const strategy = strategyOf(adapter)
  const plugin = PLUGIN_INSTALL[adapter.id]
  if (autoRecall && !Object.hasOwn(setupEvents, adapter.id)) {
    return { id: adapter.id, label: adapter.label, action: 'error', reason: 'No automatic recall wiring for this host. Check nebis adapters for plugin options.' }
  }
  if (adapter.mechanism === 'mcp' || adapter.mcpConfig) {
    return planMcpWiring(adapter, { cwd, home, scope, command, explicit })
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

  const scopeRoot = scope === 'user' ? home : cwd
  const file = adapter.wire?.[scope]?.(scopeRoot) ?? null
  if (!file) {
    return { id: adapter.id, label: adapter.label, action: 'unsupported', reason: `no ${scope}-scope config path` }
  }

  const reason = wiringPathError(file, scopeRoot)
  if (reason) return { id: adapter.id, label: adapter.label, file, action: 'error', reason }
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

  const shapeError = wiringShapeError(parsed, adapter)
  if (shapeError) {
    return { id: adapter.id, label: adapter.label, file, action: 'error', reason: `invalid host configuration: ${shapeError}` }
  }

  // A hook whose command cannot be resolved never fires, so refuse before
  // writing one. When it does resolve, write the absolute path.
  // 固定正在安装的内核，避免桌面进程的 PATH 命中旧版本。只有用户传入的命令可覆盖包装脚本。
  const pinned = autoRecall && !command && kernelRoot
    ? `${quoteCommand(process.execPath)} ${quoteCommand(path.join(kernelRoot, 'bin', 'nebis.mjs'))} hook --tool ${adapter.id}`
    : null
  const resolved = command || pinned ? null : resolveOnPath('nebis', env)
  let cmd = hookCommand(adapter.id, command || pinned, resolved)
  const policy = adapterWire(adapter.id)
  if (autoRecall && (!MARK_RE.test(cmd) || !cmd.endsWith(`hook --tool ${adapter.id}`) ||
      (policy.strictTaskHooks && !directCommand(cmd, adapter.id)))) {
    return { id: adapter.id, label: adapter.label, file, action: 'error', reason: `task hooks require nebis hook --tool ${adapter.id}` }
  }
  if (autoRecall && scope === 'project') cmd += ' --scope project'
  let accepts
  if (policy.legacyCommandAccept && !pinned) {
    const custom = exists && zcodeOrigin(file, fs.lstatSync(file)).custom
    accepts = (value) => value === cmd || zcodeCommand(value, scope, custom)
  }
  const { cfg, changed: wired } = strategy.merge(parsed, cmd, { explicit: Boolean(command || pinned), accepts })
  const taskHooks = autoRecall && taskEvents(hooksOf(cfg, adapter.id),
    setupEvents[adapter.id].slice(1), cmd, adapter.id, accepts)
  const review = autoRecall && !command ? reviewUpgrade(parsed, cfg, adapter.id, scope, cmd) : null
  if (review?.reason) return { id: adapter.id, label: adapter.label, file, action: 'error', ...review }
  const hookSwitch = policy.enableSwitch
  const switchValue = hookSwitch ? valueAt(parsed, hookSwitch.path) : undefined
  const changed = wired || taskHooks ||
    Boolean(autoRecall && hookSwitch?.on !== undefined && switchValue !== hookSwitch.on)

  if (hookSwitch && switchValue === hookSwitch.off) {
    return {
      id: adapter.id,
      label: adapter.label,
      file,
      action: 'error',
      verified: strategy.verified,
      documented: strategy.documented,
      reason: hookSwitch.planReason ?? hookSwitch.reason,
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
    scopeRoot,
    exists,
    action: changed ? (exists ? 'update' : 'create') : 'unchanged',
    ...review,
    verified: strategy.verified,
    documented: strategy.documented,
    needsTrust: requiresTrust(adapter, scope),
    trustNote: strategy.trustNote,
    // `note` is one field, and two different things can be wrong with the same
    // override — a bare path *and* a path that does not exist are both common. They
    // were computed independently and the second overwrote the first, so only one
    // of the two problems was ever visible.
    note: (() => {
      const problems = []
      if (autoRecall && policy.recallNote) problems.push(policy.recallNote)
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
    trustNote: strategy?.trustNote ?? null,
  }
}

export function planUnwiring(
  adapter,
  { cwd = process.cwd(), home = process.env.HOME, scope = 'user', explicit = true } = {},
) {
  const strategy = strategyOf(adapter)
  const plugin = PLUGIN_INSTALL[adapter.id]
  if (adapter.mechanism === 'mcp' || adapter.mcpConfig) {
    return planMcpUnwiring(adapter, { cwd, home, scope, explicit })
  }
  const scopeRoot = scope === 'user' ? home : cwd
  const file = plugin ? plugin[scope](scopeRoot) : adapter.wire?.[scope]?.(scopeRoot) ?? null
  const reason = file && wiringPathError(file, scopeRoot)
  if (reason) return { id: adapter.id, label: adapter.label, file, action: 'error', reason, ...provenance(strategy) }
  if (!strategy && plugin) {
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
      scopeRoot,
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
  const shapeError = wiringShapeError(parsed, adapter)
  if (shapeError) {
    return { id: adapter.id, label: adapter.label, file, action: 'error', reason: `invalid host configuration: ${shapeError}` }
  }
  const { cfg, changed } = strategy.unwire(parsed, adapterWire(adapter.id).unwireArgs ? { scope, file } : undefined)
  const after = changed
    ? removalText(adapter, file, cfg,
        (setupEvents[adapter.id] ?? []).filter((name) => hooksOf(parsed, adapter.id)?.[name]?.length))
    : JSON.stringify(cfg, null, 2) + '\n'
  return {
    id: adapter.id,
    label: adapter.label,
    file,
    scopeRoot,
    scope,
    exists: true,
    action: changed ? 'update' : 'unchanged',
    // How many entries went away, so the text view can say it instead of printing
    // `+ undefined` for a rewrite that adds no command.
    removed: countCommands(parsed) - countCommands(cfg),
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
    after,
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
    const prefix = `${path.basename(file)}.nebis-`
    return fs
      .readdirSync(dir)
      .filter((name) => name.startsWith(prefix) && /^\d+(?:-[a-z0-9]+)?\.bak$/.test(name.slice(prefix.length)))
      .map((name) => path.join(dir, name))
      .filter((backup) => {
        const stat = fs.lstatSync(backup, { throwIfNoEntry: false })
        return stat?.isFile() && stat.nlink === 1
      })
      .sort()
  } catch {
    return []
  }
}

// 混合快照可能是用户修改的唯一副本，只清理纯受管事件的备份。
function onlyZcodeHooks(text, scope) {
  const entries = Object.entries(JSON.parse(text)?.hooks?.events ?? {})
  return entries.length > 0 && entries.every(([name, groups]) => setupEvents.zcode.includes(name) &&
    Array.isArray(groups) && groups.length > 0 && groups.every((group) =>
      (name === 'PostToolUse' ? group.matcher === '^Read$' : [undefined, ''].includes(group.matcher)) &&
      group.hooks.length > 0 && group.hooks.every((handler) => handler.type === 'command' && directCommand(handler.command, 'zcode', scope))))
}

function backupHasNebisMcp(text, plan) {
  try {
    const parsed = JSON.parse(text)
    if (!plainObject(parsed)) return false
    const serversPath = Array.isArray(plan.serversPath) && plan.serversPath.length > 0
      ? plan.serversPath
      : ['mcpServers']
    let container = parsed
    for (const segment of serversPath) {
      if (!plainObject(container) || !(segment in container)) return false
      container = container[segment]
    }
    if (!plainObject(container)) return false
    const entry = container[plan.server ?? mcpServerName({})]
    return isNebisMcpEntry(entry)
  } catch {
    return false
  }
}

function pruneNebisBackups({ file, id, scope, mechanism, serversPath, server }) {
  let removed = 0
  for (const backup of nebisBackups(file)) {
    let text
    try {
      text = fs.readFileSync(backup, 'utf8')
      const managed = mechanism === 'mcp'
        ? backupHasNebisMcp(text, { serversPath, server })
        : adapterWire(id).pruneOwnHooksOnly ? onlyZcodeHooks(text, scope) : MARK_RE.test(text)
      if (!managed) continue
    } catch {
      continue
    }
    try {
      fs.rmSync(backup, { force: true })
      removed += 1
    } catch {
      /* a read-only directory leaves the backup; nothing to report per file */
    }
  }
  return removed
}

// Node 的 stat 不含扩展 ACL。只在写入时调用固定系统程序，不经 shell 或 PATH。
function hasExtendedPermissions(file, stat) {
  if (stat.mode & 0o7000) return true
  if (!['darwin', 'linux'].includes(process.platform)) return false
  const flags = process.platform === 'darwin' ? '-lde' : '-ld'
  const { status, stdout } = spawnSync('/bin/ls', [flags, path.resolve(file)], { encoding: 'utf8', env: { LC_ALL: 'C' } })
  return status !== 0 || stdout[10] === '+' || /\n\s*\d+:/.test(stdout)
}

function sameFile(a, b) {
  return a && b && a.dev === b.dev && a.ino === b.ino
}

function writePrivate(file, text) {
  const fd = fs.openSync(file, 'wx', 0o600)
  let original
  try {
    try {
      original = fs.fstatSync(fd)
      fs.writeFileSync(fd, text, 'utf8')
      fs.fsyncSync(fd)
    } finally {
      fs.closeSync(fd)
    }
  } catch (err) {
    if (sameFile(original, fs.lstatSync(file, { throwIfNoEntry: false }))) fs.unlinkSync(file)
    throw err
  }
}

function saveBackup(file, before, now, key) {
  for (let attempt = 0; attempt < 20; attempt++) {
    const suffix = (attempt ? randomSuffix() : '') + key
    const candidate = `${file}.nebis-${now}${suffix ? `-${suffix}` : ''}.bak`
    try {
      writePrivate(candidate, before)
      return candidate
    } catch (err) {
      if (err.code !== 'EEXIST') throw err
    }
  }
  return null
}

function checkWiringTarget(plan, initial) {
  const reason = wiringPathError(plan.file, plan.scopeRoot)
  if (reason) return reason
  const stat = fs.lstatSync(plan.file, { throwIfNoEntry: false })
  const changed = initial && ['dev', 'ino', 'mode', 'uid', 'gid', 'ctimeMs'].some((key) => stat?.[key] !== initial[key])
  if (changed || (plan.action === 'create' ? stat : !stat || (plan.scopeRoot && fs.readFileSync(plan.file, 'utf8') !== plan.before))) {
    return 'Host configuration changed since planning. Review it and retry.'
  }
  return null
}

export function applyPlan(plan, { write = false, now = Date.now(), pruneBackups = false } = {}) {
  if (!['create', 'update', 'remove'].includes(plan.action)) return { ...plan, applied: false }
  if (!write) return { ...plan, applied: false, dryRun: true }
  const error = checkWiringTarget(plan)
  if (error) return { ...plan, applied: false, error, reason: error }
  if (plan.action === 'remove') {
    fs.rmSync(plan.file, { force: true })
    return { ...plan, applied: true, backup: null }
  }

  fs.mkdirSync(path.dirname(plan.file), { recursive: true })
  const stat = fs.lstatSync(plan.file, { throwIfNoEntry: false })
  const refuse = (reason) => ({ ...plan, applied: false, error: reason, reason })
  const permissions = 'Cannot safely preserve host configuration ACL or special permissions.'
  if (stat && hasExtendedPermissions(plan.file, stat)) return refuse(permissions)
  if (stat) fs.accessSync(plan.file, fs.constants.W_OK)
  const zcode = adapterWire(plan.id).originReceipt === true
  const previous = zcode && stat ? zcodeOrigin(plan.file, stat) : null
  const installing = zcode && plan.command
  const created = !stat || previous?.created
  const origin = installing && !created && originBackup(plan.file, previous.key) ? previous.key : null
  const custom = installing && !directCommand(plan.command, 'zcode') ? sha256(plan.command) : ''
  const tmp = `${plan.file}.tmp-${process.pid}-${randomSuffix()}`
  const fd = fs.openSync(tmp, 'wx', 0o600)
  let backup = null
  let receipt = null
  let next
  let replaced = false
  try {
    try {
      next = fs.fstatSync(fd)
      if (hasExtendedPermissions(tmp, next)) return refuse(permissions)
      if (stat && (next.uid !== stat.uid || next.gid !== stat.gid)) return refuse('Cannot preserve host configuration ownership.')
      if (plan.exists && plan.before !== null) {
        const key = installing && !created && !origin ? fileKey(next) : ''
        backup = saveBackup(plan.file, plan.before, now, key)
        if (!backup) return { ...plan, applied: false, error: `cannot write a backup beside ${plan.file}; the file was left untouched` }
      }
      fs.writeFileSync(fd, plan.after, 'utf8')
      if (stat) fs.fchmodSync(fd, stat.mode & 0o777)
      fs.fsyncSync(fd)
      if (installing && (created || origin || custom)) {
        const candidate = receiptPath(plan.file, next, created)
        const text = created && !custom ? createdTag : `nebis.zcode.origin.v1\n${origin ?? fileKey(next)}\n${custom}\n`
        writePrivate(candidate, text)
        receipt = candidate
      }
    } finally {
      fs.closeSync(fd)
    }
    const conflict = checkWiringTarget(plan, stat)
    if (conflict) return { ...refuse(conflict), backup }
    const staged = fs.lstatSync(tmp)
    if (!staged.isFile() || staged.nlink !== 1 || !sameFile(staged, next)) {
      return { ...refuse('Temporary configuration changed during wiring.'), backup }
    }
    fs.renameSync(tmp, plan.file)
    replaced = true
  } finally {
    if (!replaced) {
      const staged = fs.lstatSync(tmp, { throwIfNoEntry: false })
      if (sameFile(staged, next)) fs.unlinkSync(tmp)
      if (receipt && zcodeOrigin(plan.file, next).receipt === receipt) fs.unlinkSync(receipt)
    }
  }
  if (previous?.receipt && zcodeOrigin(plan.file, stat).receipt === previous.receipt) fs.unlinkSync(previous.receipt)
  // Only after the file is safely written: a failure above must leave every backup
  // where it was.
  const pruned = pruneBackups ? pruneNebisBackups(plan) : 0
  return { ...plan, applied: true, backup, prunedBackups: pruned }
}

/* --------------------------------------------------------------- report */

// 按卸载前后的处理器数量计算差值，显式安装的包装命令也只计一次。
function countCommands(cfg) {
  if (!cfg || typeof cfg !== 'object') return 0
  if (typeof cfg.command === 'string') return 1
  return Object.values(cfg).reduce((sum, item) => sum + countCommands(item), 0)
}

export function formatPlan(plan) {
  // `file` comes from HOME or cwd, `label` from an adapter; neither is a line.
  const head = `${oneLine(plan.label).padEnd(18)} ${oneLine(plan.action).padEnd(10)} ${oneLine(plan.file ?? '-')}`
  if (plan.action === 'unsupported' || plan.action === 'error') return `${head}\n                   ${plan.reason}`
  if (plan.mechanism === 'mcp') {
    const mcpNote = plan.note ? `\n                   ! ${plan.note}` : ''
    if (plan.action === 'unchanged') {
      return `${head}\n                   ${plan.reason ?? `already wired (found ${plan.serversPath?.join('.') ?? 'mcpServers'}.${plan.server ?? 'nebis'}), nothing to do`}${mcpNote}`
    }
    if (plan.command) {
      const args = Array.isArray(plan.args) ? plan.args : []
      return `${head}\n                   + ${plan.serversPath?.join('.') ?? 'mcpServers'}.${plan.server ?? 'nebis'} -> ${oneLine(plan.command)} ${args.map(oneLine).join(' ')}${mcpNote}`
    }
    const removed = Number.isInteger(plan.removed) && plan.removed > 0 ? plan.removed : null
    const what = removed === null ? 'nebis entry removed' : `${removed} nebis entry removed`
    return `${head}\n                   - ${what}${mcpNote}`
  }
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
    ? plan.trustNote
      ? `\n                   ${plan.trustNote}`
      : ''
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
