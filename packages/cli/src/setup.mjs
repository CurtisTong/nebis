import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { isDeepStrictEqual } from 'node:util'

import { BUILTIN_ADAPTERS } from './adapters.mjs'
import { assertProjectDirectory, die, KERNEL_ROOT, out, VERSION } from './cli-core.mjs'
import { discoverProjectRoot } from './scope.mjs'
import { initScope, layout, readQueueSince } from './store.mjs'
import { oneLine } from './text.mjs'
import { applyPlan, planWiring } from './wire.mjs'

const events = {
  zcode: ['Stop', 'UserPromptSubmit', 'PostToolUse', 'PostToolUseFailure'],
  'claude-code': ['SessionEnd', 'UserPromptSubmit', 'PostToolUse'],
}
const object = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)
const groups = (config, tool) => tool === 'zcode' ? config.hooks?.events : config.hooks

// 只迁移旧版直接调用。包装脚本、管道及用户添加的参数需要人工审阅。
function legacy(command, tool) {
  const match = /^(.+?)\s+(?:hook|record)(?:\s+--tool\s+([\w-]+))?(?:\s+--scope\s+(?:user|project))?$/.exec(command)
  if (!match || (match[2] && match[2] !== tool)) return false
  const words = match[1].match(/'[^']*'|"[^"]*"|[^\s'";&|`$]+/g)
  if (!words || words.join(' ') !== match[1]) return false
  const names = words.map((word) => word.replace(/^['"]|['"]$/g, '').split(/[/\\]/).at(-1))
  return (names.length === 1 || (names.length === 2 && /^node(?:\.exe)?$/.test(names[0]))) &&
    /^nebis(?:\.mjs|\.cmd|\.exe)?$/.test(names.at(-1))
}

function inspectWiring(adapter, opts) {
  const tool = adapter.id
  const file = adapter.wire[opts.scope](opts.scope === 'project' ? opts.cwd : opts.home)
  const wiring = { file, action: 'error', status: 'invalid', missingEvents: [], staleEvents: [],
    needsTrust: tool === 'zcode' && opts.scope === 'project', applied: false, backup: null, verified: false, reason: null }
  const refuse = (reason, status = 'invalid') => ({ wiring: { ...wiring, status, reason } })
  // 项目中的链接不能把安装重定向到用户配置或其他文件。
  const base = path.resolve(opts.scope === 'project' ? opts.cwd : opts.home)
  const store = layout(opts.scope, opts)
  const targets = [file, store.memory, store.ledger, path.join(store.root, '.gitignore'), store.skills, store.queue,
    store.pending, store.merged, store.rejected, store.rolledBack, store.batches, store.replayTasks, store.replayRuns, store.publishJobs, store.versions]
  for (const target of targets) {
    for (let entry = target; entry !== base; entry = path.dirname(entry)) {
      const info = fs.lstatSync(entry, { throwIfNoEntry: false })
      if (info && (info.isSymbolicLink() || (info.isFile() && info.nlink > 1))) return refuse('Review linked configuration or store paths before setup.')
    }
  }
  const stat = fs.lstatSync(file, { throwIfNoEntry: false })
  if (stat && !stat.isFile()) return refuse('Expected a regular configuration file.')
  const before = stat ? fs.readFileSync(file, 'utf8') : null
  let config
  try {
    config = JSON.parse(before ?? '{}')
  } catch {
    return refuse('Invalid JSON. Repair the host configuration before running setup.')
  }
  if (!object(config) || ('hooks' in config && !object(config.hooks))) return refuse('Invalid configuration or hooks object.')
  const enabled = tool === 'zcode' ? config.hooks?.enabled : config.disableAllHooks
  if (enabled !== undefined && typeof enabled !== 'boolean') return refuse('Invalid hook enable switch.')
  if (tool === 'zcode' ? enabled === false : enabled === true) {
    return refuse(tool === 'zcode' ? 'ZCode hooks.enabled is false.' : 'Claude Code disableAllHooks is true.', 'disabled')
  }
  const current = groups(config, tool)
  if (current !== undefined && !object(current)) return refuse('Invalid hook events object.')
  for (const name of events[tool]) {
    const list = current?.[name]
    if (list === undefined) continue
    if (!Array.isArray(list) || list.some((group) => !Array.isArray(group?.hooks) || group.hooks.some((h) =>
      !object(h) || typeof h.type !== 'string' || (h.type === 'command' && typeof h.command !== 'string')))) {
      return refuse(`Invalid ${name} hook groups.`)
    }
  }

  const plan = planWiring(adapter, opts)
  if (plan.action === 'error' || plan.before !== before) return refuse('Cannot plan hooks. Check the configuration and retry.')
  const proposed = groups(JSON.parse(plan.after), tool)
  for (const name of events[tool]) {
    let found = false
    for (const [i, group] of proposed[name].entries()) {
      for (const [j, handler] of group.hooks.entries()) {
        if (handler.type !== 'command' || handler.command !== plan.command) continue
        if (name === 'PostToolUse' ? group.matcher !== '^Read$' : group.matcher) continue
        const old = current?.[name]?.[i]?.hooks[j]
        if (!old) continue
        if (handler.enabled === false || group.enabled === false) return refuse(`${name} is disabled.`, 'disabled')
        if (old.command !== plan.command) {
          if (!legacy(old.command, tool)) return refuse(`Review the custom ${name} command before upgrading.`)
          wiring.staleEvents.push(name)
          old.command = plan.command
        }
        found = true
      }
      // 接线器会递归替换命令。核对整个旧分组，防止连带修改嵌套的用户字段。
      if (current?.[name]?.[i] && !isDeepStrictEqual(current[name][i], group)) {
        return refuse(`Review the custom ${name} hook group.`)
      }
    }
    if (!found) {
      if (proposed[name].length === current?.[name]?.length) return refuse(`Review the custom ${name} hook group.`)
      wiring.missingEvents.push(name)
    }
  }
  wiring.action = plan.action
  wiring.command = plan.command
  wiring.verified = plan.action === 'unchanged'
  wiring.status = wiring.verified ? 'installed' : wiring.missingEvents.length === events[tool].length ? 'missing' : 'outdated'
  return { plan, wiring }
}

function activity(scope, tool, opts) {
  let incomplete = false
  const now = Date.now()
  const rows = readQueueSince(scope, 0, { ...opts, onError: () => { incomplete = true } })
  const last = rows.findLast((row) => row?.tool === tool && row.source === 'native-hook' && Date.parse(row.ts) <= now)
  return { lastSeenAt: last ? new Date(last.ts).toISOString() : null, incomplete }
}

function report({ version, tool, scope, write, store, wiring, activity, suggestions }) {
  return [
    `nebis ${version} · ${tool} · ${scope} · ${write ? 'setup' : 'preview (dry run)'}`,
    `Store ${store.initialized ? 'initialized' : 'missing'}  ${store.root}`,
    `Hooks ${wiring.status} (${wiring.action})  ${wiring.file}`,
    wiring.command && `Target  ${wiring.command}`,
    wiring.missingEvents.length && `Missing events  ${wiring.missingEvents.join(', ')}`,
    wiring.staleEvents.length && `Outdated commands  ${wiring.staleEvents.join(', ')}`,
    wiring.reason, wiring.backup && `Backup  ${wiring.backup}`,
    wiring.verified && 'Hook configuration verified on disk.',
    `Last native hook in this store  ${activity.lastSeenAt ?? 'not observed'}`,
    activity.incomplete && 'Some queue records could not be read.', ...suggestions,
  ].filter(Boolean).map((line) => oneLine(line)).join('\n')
}

export function cmdSetup(flags, args, cwd) {
  const { tool, scope = 'project', write = false } = flags
  const extra = Object.keys(flags).find((key) => flags[key] !== false && !['tool', 'scope', 'write', 'json'].includes(key))
  if (args.length || extra || !Object.hasOwn(events, tool) || !['project', 'user'].includes(scope)) {
    die('usage: nebis setup --tool zcode|claude-code [--scope project|user] [--write] [--json]', 2)
  }
  assertProjectDirectory(scope, cwd)
  const home = os.homedir()
  const opts = { cwd: scope === 'project' ? discoverProjectRoot(cwd, { home }) : cwd, home, scope, autoRecall: true, kernelRoot: KERNEL_ROOT }
  const adapter = BUILTIN_ADAPTERS.find((item) => item.id === tool)
  const paths = layout(scope, opts)
  const initialized = () => [paths.memory, paths.ledger, paths.queue, paths.skills].every((file) => fs.existsSync(file))
  const store = { root: paths.root, initialized: initialized(), created: false }
  const { plan, wiring } = inspectWiring(adapter, opts)
  if (write && plan) {
    store.created = initScope(scope, opts).created
    store.initialized = initialized()
    const result = applyPlan(plan, { write })
    wiring.applied = result.applied
    wiring.backup = result.backup ?? null
    const check = inspectWiring(adapter, opts).wiring
    wiring.verified = !result.error && check.verified
    wiring.status = check.status
    wiring.reason = result.error ?? check.reason ?? (wiring.verified && store.initialized ? null : 'Setup verification failed.')
  }
  const suggestions = []
  const target = `--tool ${tool} --scope ${scope}`
  if (wiring.reason) {
    process.exitCode = 3
    suggestions.push('Review hook settings and permissions in the host before retrying setup.')
  } else if (!wiring.verified || !store.initialized) {
    suggestions.push(`Initialize the store and install or repair hooks with nebis setup ${target} --write`)
  } else {
    suggestions.push(`After upgrading or moving the CLI, check the pinned path with nebis setup ${target}.`)
  }
  if (wiring.needsTrust) suggestions.push('Review workspace hook trust in ZCode Settings. Setup never grants trust.')
  const seen = plan ? activity(scope, tool, opts) : { lastSeenAt: null, incomplete: true }
  if (!seen.lastSeenAt || wiring.applied) suggestions.push('Check host permissions, complete a real session, then rerun setup to check for activity.')
  if (!wiring.reason) suggestions.push(`Optional: preview nebis export ${target} for native skill discovery. Automatic recall works without export.`)
  const result = { version: VERSION, tool, scope, write, store, wiring, activity: seen, suggestions }
  out(result, flags.json, report(result))
}
