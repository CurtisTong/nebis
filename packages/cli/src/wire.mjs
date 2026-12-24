/**
 * Host wiring orchestration, backups and safe config persistence.
 */
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { isDeepStrictEqual } from 'node:util'

import { BUILTIN_ADAPTERS } from './adapters.mjs'
import { KERNEL_ROOT } from './cli-core.mjs'
import { oneLine } from './text.mjs'
import { resolveOnPath, sha256 } from './util.mjs'
import { MARK_RE, MARK, adapterWire, setupEvents, valueAt, hooksOf, requiresTrust, directCommand, reviewUpgrade, owns, quoteCommand, hookCommand, commandLooksInert, commandProgram, clone, repointCommand, zcodeCommand, taskEvents, mergeClaude, mergeZcode, CODEX_SESSION_END_TIMEOUT, mergeCodex, mergeCursor, unwireClaude, unwireZcode, createdTag, fileKey, receiptPath, zcodeOrigin, originBackup, zcodeRemovalText, unwireCodex, unwireCursor, PLUGIN_MARKER, PLUGIN_INSTALL, STRATEGIES, wiringShapeError, strategyOf, removalText, wiringPathError, planPluginWiring } from './wire-hosts.mjs'
import { isNebisMcpEntry, mcpServerName, planMcpWiring, planMcpUnwiring, plainObject } from './wire-mcp.mjs'

export * from './wire-hosts.mjs'
export * from './wire-mcp.mjs'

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

