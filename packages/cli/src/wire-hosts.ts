import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { isDeepStrictEqual } from 'node:util'

import { BUILTIN_ADAPTERS } from './adapters.js'
import { KERNEL_ROOT } from './cli-core.js'
import { oneLine } from './text.js'
import { resolveOnPath, sha256 } from './util.js'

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
export const MARK_RE = /(?:^|[\s"'=/\\])nebis(?:\.mjs|\.cmd|\.exe)?['"]?\s+(?:record|hook)\b/
export const MARK = 'nebis record | nebis hook'

// 宿主策略来自 adapters.mjs 的 `wire` 元数据：钩子事件、分组位置、全局开关与
// 授信要求。setup 与 wire 共用这一份声明，不再各自按 adapter id 分支。
export const adapterWire = (id: any): any => BUILTIN_ADAPTERS.find((adapter: any) => adapter.id === id)?.wire ?? {}

// 只列出可一键接入（声明了 setup 事件）的宿主。事件顺序即安装顺序：第一个是
// 轮次结束事件，其余是任务钩子。
export const setupEvents = Object.fromEntries(
  BUILTIN_ADAPTERS
    .filter((adapter: any) => Array.isArray(adapter.wire?.events) && adapter.wire.events.length > 0)
    .map((adapter: any) => [adapter.id, adapter.wire.events]),
)

export function valueAt(object: any, keys: any) {
  return keys.reduce((node: any, key: any) => node?.[key], object)
}

// 钩子分组在宿主配置里的位置：zcode 是 hooks.events，其余是 hooks。
export function hooksOf(config: any, id: any) {
  return valueAt(config, adapterWire(id).hooksPath ?? ['hooks'])
}

/** 该宿主在这个作用域是否需要用户在宿主界面里手动授信（声明式，不按 id 判断）。 */
export function requiresTrust(adapter: any, scope: any) {
  return adapter?.wire?.trust?.[scope] === true
}

// 仅识别直接调用。包装脚本、管道、跨宿主命令和用户追加的参数均不归 setup 管理。
export function directCommand(command: any, tool: any, scope: any = null) {
  const match = /^(.+?) +(?:hook|record)(?: +--tool +([\w-]+))?(?: +--scope +(user|project))?$/.exec(command)
  if (!match || (match[2] && match[2] !== tool) || (scope && match[3] && match[3] !== scope)) return false
  const words = match[1].match(/'[^']*'(?:\\''[^']*')*|"[^"$`]*"|[\p{L}\p{N}_@%+=:,./\\-]+/gu)
  if (!words || words.join(' ') !== match[1] || words.some((word: any) => /^['"]?-|^\w+=/.test(word))) return false
  const names = words.map((word: any) => word.replace(/^['"]|['"]$/g, '').split(/[/\\]/).at(-1))
  return (names.length === 1 || (names.length === 2 && /^node(?:\.exe)?$/.test(names[0]))) &&
    /^nebis(?:\.mjs|\.cmd|\.exe)?$/.test(names.at(-1))
}

// setup 和 adapters 自动固定内核路径时，只允许升级同一宿主、作用域的直接调用。
export function reviewUpgrade(before: any, after: any, tool: any, scope: any, command: any) {
  const current = hooksOf(before, tool)
  const proposed = hooksOf(after, tool)
  const staleEvents: any[] = []
  const missingEvents: any[] = []
  for (const name of setupEvents[tool]) {
    let found = false
    for (const [i, group] of proposed[name].entries()) {
      const previous = current?.[name]?.[i]
      if (previous === undefined) continue
      if (!Array.isArray(group?.hooks) || group.hooks.some((handler: any) => !handler)) return { reason: `Invalid ${name} hook group.` }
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

export function owns(entry: any) {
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
export function quoteCommand(value: any) {
  const text = String(value)
  if (process.platform === 'win32') {
    return /[\s"]/.test(text) ? `"${text.replace(/"/g, '\\"')}"` : text
  }
  // The set most shells leave alone; anything else gets quoted.
  return /[^\w@%+=:,./-]/.test(text) ? `'${text.replace(/'/g, `'\\''`)}'` : text
}

export function hookCommand(adapterId: any, override: any, resolved: any = null) {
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
export function commandLooksInert(override: any) {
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
export function commandProgram(override: any) {
  if (!override) return null
  const text = String(override).trim()
  const quoted = /^(['"])([^'"]*)\1/.exec(text)
  const first = quoted ? quoted[2] : text.split(/\s+/)[0] ?? ''
  if (!first.includes('/') && !first.includes('\\')) return null
  // `npx -y @nebis/cli hook …` starts with a bare program, correctly not a path.
  return first
}

export function clone(value: any) {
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
export function repointCommand(value: any, command: any) {
  let changed = false
  const walk = (node: any): any => {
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
export function zcodeCommand(command: any, scope: any, custom: any) {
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
export function taskEvents(events: any, names: any, command: any = null, tool: any = null, accepts: any = null) {
  let changed = false
  for (const name of names) {
    const matcher = name === 'PostToolUse' ? '^Read$' : undefined
    const groups = events?.[name] ?? []
    if (!Array.isArray(groups)) throw new Error(`invalid ${name} hook groups`)
    const next: any[] = []
    let found = false
    for (const group of groups) {
      if (!Array.isArray(group?.hooks)) {
        next.push(group)
        continue
      }
      const hooks = group.hooks.filter((handler: any) => {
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

export function mergeClaude(config: any, command: any, { explicit = false }: any = {}) {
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
export function mergeZcode(config: any, command: any, { explicit = false, accepts }: any = {}) {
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
      const handler = group.hooks.find((h: any) => h?.type === 'command' && accepts(h.command))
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
export const CODEX_SESSION_END_TIMEOUT = 3

export function mergeCodex(config: any, command: any, { explicit = false }: any = {}) {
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
export function mergeCursor(config: any, command: any, { explicit = false }: any = {}) {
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

export function unwireClaude(config: any, names: any = ['SessionEnd', 'UserPromptSubmit', 'PostToolUse']) {
  const cfg = clone(config)
  return { cfg, changed: taskEvents(cfg.hooks, names) }
}

export function unwireZcode(config: any, { scope, file }: any) {
  const cfg = clone(config)
  const { custom } = zcodeOrigin(file, fs.lstatSync(file))
  const accepts = (command: any) => zcodeCommand(command, scope, custom)
  return { cfg, changed: taskEvents(cfg.hooks?.events, setupEvents.zcode, null, 'zcode', accepts) }
}

// 只采信与本次安装文件身份相符的备份。新建配置没有原件，用独占凭据标识。
export const createdTag = 'nebis.zcode.created.v1\n'
export const fileKey = (stat: any) => sha256(`${stat.dev}:${stat.ino}:${stat.birthtimeMs}`).slice(0, 24)
export const receiptPath = (file: any, stat: any, created: any) => `${file}.nebis-${fileKey(stat)}.${created ? 'created' : 'origin'}`

// 重装只传递首次备份的身份，不复制或覆盖原件。自定义命令只记录摘要。
export function zcodeOrigin(file: any, stat: any) {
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

/**
 * Backups this kernel left beside a file, oldest first.
 *
 * Named `<file>.nebis-<ts>[-rand].bak`, so they are identifiable without a
 * manifest — and a user's own `settings.json.bak` is not one of them.
 */
export function nebisBackups(file: any) {
  try {
    const dir = path.dirname(file)
    const prefix = `${path.basename(file)}.nebis-`
    return fs
      .readdirSync(dir)
      .filter((name: any) => name.startsWith(prefix) && /^\d+(?:-[a-z0-9]+)?\.bak$/.test(name.slice(prefix.length)))
      .map((name: any) => path.join(dir, name))
      .filter((backup: any) => {
        const stat = fs.lstatSync(backup, { throwIfNoEntry: false })
        return stat?.isFile() && stat.nlink === 1
      })
      .sort()
  } catch {
    return []
  }
}

export function originBackup(file: any, key: any) {
  return nebisBackups(file).find((name: any) => name.endsWith(`${key}.bak`))
}

// 两种卸载只共享外层清理。保留各自的命令匹配规则，不从备份覆盖用户后续编辑。
export function zcodeRemovalText(file: any, cfg: any, removedEvents: any) {
  const stat = fs.lstatSync(file)
  let original: any
  let text: any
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

export function unwireCodex(config: any) {
  const { cfg, changed } = unwireClaude(config, ['SessionEnd'])
  return { cfg, changed: taskEvents(cfg.hooks, ['UserPromptSubmit'], null, 'codex') || changed }
}

export function unwireCursor(config: any) {
  const cfg = clone(config)
  if (!Array.isArray(cfg.hooks?.sessionEnd)) return { cfg, changed: false }
  const kept = cfg.hooks.sessionEnd.filter((e: any) => !owns(e))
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
export const PLUGIN_MARKER = 'nebis-plugin'
export const PLUGIN_INSTALL = {
  opencode: {
    // packages/cli/src → packages/opencode/nebis.js
    source: (kernelRoot: any) => path.join(kernelRoot, '..', 'opencode', 'nebis.js'),
    project: (cwd: any) => path.join(cwd, '.opencode', 'plugin', 'nebis.js'),
    user: (home: any) => path.join(home, '.config', 'opencode', 'plugin', 'nebis.js'),
  },
}

export const STRATEGIES = {
  'claude-code': { merge: mergeClaude, unwire: unwireClaude, verified: true, documented: true },
  // Codex parses the file and, after persisted /hooks trust, runs it for real;
  // an untrusted non-managed hook is still a silent no-op, so the plan keeps
  // needsTrust and the /hooks reminder.
  codex: { merge: mergeCodex, unwire: unwireCodex, verified: true, documented: true },
  cursor: { merge: mergeCursor, unwire: unwireCursor, verified: false, documented: true },
  zcode: { merge: mergeZcode, unwire: unwireZcode, verified: true, documented: true, removalText: zcodeRemovalText },
}

// 从元数据补齐策略上的通用字段，避免两份授信/提示文案。
for (const [id, strategy] of Object.entries(STRATEGIES) as Array<[string, any]>) {
  const wire: any = adapterWire(id)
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
export function wiringShapeError(parsed: any, adapter: any) {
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

export function strategyOf(adapter: any) {
  return (STRATEGIES as any)[adapter.id]
}

/**
 * The text to write after removing hook entries. Most hosts are a plain JSON
 * re-serialise; a strategy may supply its own restoration (zcode restores the
 * pre-install file from its receipt rather than leaving its enabled switch on).
 */
export function removalText(adapter: any, file: any, config: any, removedEvents: any) {
  const strategy = strategyOf(adapter)
  return typeof strategy?.removalText === 'function'
    ? strategy.removalText(file, config, removedEvents)
    : JSON.stringify(config, null, 2) + '\n'
}

/* ------------------------------------------------------------- planning */

// 规划前拒绝读取重定向的宿主文件，落盘前再检查一次，避免 rename 替换链接本身。
export function wiringPathError(file: any, base: any = path.resolve(file, '../..')) {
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

export function planPluginWiring(adapter: any, plugin: any, { cwd, home, scope, kernelRoot, verifyPath, env }: any) {
  const base = { id: adapter.id, label: adapter.label, tier: adapter.tier, mechanism: adapter.mechanism }
  if (!kernelRoot) {
    return { ...base, action: 'unsupported', reason: 'plugin source needs the kernel package path' }
  }
  const source = plugin.source(kernelRoot)
  let text: any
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
