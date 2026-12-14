import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { isDeepStrictEqual } from 'node:util'

import { BUILTIN_ADAPTERS } from './adapters.mjs'
import { assertProjectDirectory, die, KERNEL_ROOT, out, VERSION } from './cli-core.mjs'
import { chineseText } from './locale.mjs'
import { resolveOnPath } from './util.mjs'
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
  const files = [file, store.memory, store.ledger, path.join(store.root, '.gitignore')]
  const directories = [store.skills, store.queue, store.pending, store.merged, store.rejected, store.rolledBack,
    store.batches, store.replayTasks, store.replayRuns, store.publishJobs, store.versions]
  for (const target of [...files, ...directories]) {
    let entry = base
    for (const segment of path.relative(base, target).split(path.sep)) {
      entry = path.join(entry, segment)
      const info = fs.lstatSync(entry, { throwIfNoEntry: false })
      if (!info) break
      if (info.isSymbolicLink() || (info.isFile() && info.nlink > 1)) return refuse('Review linked configuration or store paths before setup.')
      if (files.includes(entry) ? !info.isFile() : !info.isDirectory()) return refuse('Check configuration and store path types before setup.')
    }
  }
  const stat = fs.lstatSync(file, { throwIfNoEntry: false })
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

function detectTools(project, home) {
  return BUILTIN_ADAPTERS.filter(({ id, wire }) => {
    if (!Object.hasOwn(events, id)) return false
    if (fs.existsSync(wire.project(project)) || fs.existsSync(wire.user(home))) return true
    const command = resolveOnPath(id === 'claude-code' ? 'claude' : id)
    return command && fs.statSync(command, { throwIfNoEntry: false })?.isFile()
  }).map(({ id }) => id)
}

// 只读本地包元数据，不执行项目和 PATH 中的程序，也不查询远端版本。
function checkUpgrade(project) {
  const candidates = [path.join(project, 'node_modules', '@nebis', 'cli', 'package.json')]
  const binary = resolveOnPath('nebis')
  if (binary) {
    try {
      candidates.push(path.resolve(path.dirname(fs.realpathSync(binary)), '..', 'package.json'))
    } catch { /* 无法解析的入口不能证明版本 */ }
  }
  const stable = /^\d{1,9}\.\d{1,9}\.\d{1,9}$/
  const upgrade = { current: VERSION, local: null, status: 'unknown', offline: true }
  for (const file of candidates) {
    try {
      const stat = fs.lstatSync(file)
      if (!stat.isFile() || stat.size > 256 * 1024) continue
      const { name, version } = JSON.parse(fs.readFileSync(file, 'utf8'))
      if (!['@nebis/cli', 'nebis'].includes(name) || typeof version !== 'string' || !stable.test(version)) continue
      upgrade.local = version
      if (stable.test(VERSION)) {
        const current = VERSION.split('.').map(Number)
        const diff = version.split('.').map((n, i) => Number(n) - current[i]).find(Boolean)
        upgrade.status = !diff ? 'current' : diff > 0 ? 'local-newer' : 'local-older'
      }
      break
    } catch { /* 本地包可能不存在或无法读取 */ }
  }
  return upgrade
}

function setupReason(reason) {
  const messages = {
    'Review linked configuration or store paths before setup.': '发现链接路径，请先检查配置或存储目录。',
    'Check configuration and store path types before setup.': '请检查宿主配置和存储路径的文件与目录类型。',
    'Setup requires Node.js >=20 and a local nebis CLI entry point.': '请使用 Node.js 20 或更高版本并检查本地 nebis CLI 入口。',
    'Invalid JSON. Repair the host configuration before running setup.': '宿主配置 JSON 无效，请修复后重试。',
    'Invalid configuration or hooks object.': '宿主配置或 hooks 字段必须是对象。',
    'Invalid hook enable switch.': '钩子开关必须是布尔值。',
    'ZCode hooks.enabled is false.': 'ZCode 已禁用钩子，请检查 hooks.enabled。',
    'Claude Code disableAllHooks is true.': 'Claude Code 已禁用钩子，请检查 disableAllHooks。',
    'Invalid hook events object.': '钩子 events 字段必须是对象。',
    'Cannot plan hooks. Check the configuration and retry.': '无法生成钩子配置，请检查后重试。',
    'Setup verification failed.': '安装校验失败，请检查存储和钩子配置。',
  }
  if (!reason || messages[reason]) return messages[reason]
  const event = reason.match(/\b(Stop|SessionEnd|UserPromptSubmit|PostToolUseFailure|PostToolUse)\b/)?.[1]
  if (event) return `请检查 ${event} 钩子的开关、分组和自定义命令。`
  return `安装失败，请检查权限和本地环境（${reason}）`
}

function report({ version, tool, scope, write, store, wiring, activity, suggestions }, zh) {
  const { environment, upgrade, compatibility } = wiring
  const states = { installed: '已安装', missing: '未安装', outdated: '需要更新', disabled: '已禁用', invalid: '无效', create: '新建', update: '更新', unchanged: '无需修改', error: '拒绝', current: '版本一致', 'local-newer': '本地版本较新', 'local-older': '本地版本较旧', unknown: '无法确认本地版本' }
  return (zh ? [
    `nebis ${version} · ${tool} · ${scope === 'project' ? '项目' : '用户'} · ${write ? '安装' : '预览（不会写入）'}`,
    `${environment.autoDetected ? '自动识别' : '指定宿主'} ${tool} · ${environment.platform} · Node.js ${environment.node} · ${compatibility.compatible ? '本地兼容性检查通过' : '本地兼容性检查未通过'}`,
    `离线版本检查  ${states[upgrade.status]} ${upgrade.local ?? ''}`,
    `存储${store.initialized ? '已初始化' : '未初始化'}  ${store.root}`,
    `钩子${states[wiring.status]}（${states[wiring.action]}）  ${wiring.file}`,
    wiring.command && `目标命令  ${wiring.command}`,
    wiring.missingEvents.length && `缺少事件  ${wiring.missingEvents.join(', ')}`,
    wiring.staleEvents.length && `旧版命令  ${wiring.staleEvents.join(', ')}`,
    setupReason(wiring.reason), wiring.backup && `备份  ${wiring.backup}`,
    wiring.verified && '已核验磁盘上的钩子配置。',
    `此存储最近一次原生钩子记录  ${activity.lastSeenAt ?? '尚未观测到'}`,
    activity.incomplete && '部分队列记录无法读取。', ...suggestions,
  ] : [
    `nebis ${version} · ${tool} · ${scope} · ${write ? 'setup' : 'preview (dry run)'}`,
    `${environment.autoDetected ? 'Detected' : 'Selected'} ${tool} · ${environment.platform} · Node.js ${environment.node} · local compatibility ${compatibility.compatible ? 'OK' : 'failed'}`,
    `Offline version check  ${upgrade.status} ${upgrade.local ?? ''}`,
    `Store ${store.initialized ? 'initialized' : 'missing'}  ${store.root}`,
    `Hooks ${wiring.status} (${wiring.action})  ${wiring.file}`,
    wiring.command && `Target  ${wiring.command}`,
    wiring.missingEvents.length && `Missing events  ${wiring.missingEvents.join(', ')}`,
    wiring.staleEvents.length && `Outdated commands  ${wiring.staleEvents.join(', ')}`,
    wiring.reason, wiring.backup && `Backup  ${wiring.backup}`,
    wiring.verified && 'Hook configuration verified on disk.',
    `Last native hook in this store  ${activity.lastSeenAt ?? 'not observed'}`,
    activity.incomplete && 'Some queue records could not be read.', ...suggestions,
  ]).filter(Boolean).map((line) => oneLine(line)).join('\n')
}

export function cmdSetup(flags, args, cwd) {
  const { scope = 'project', write = false } = flags
  const zh = chineseText(flags)
  const extra = Object.keys(flags).find((key) => flags[key] !== false && !['tool', 'scope', 'write', 'json', 'locale'].includes(key))
  if (args.length || extra || (flags.tool !== undefined && !Object.hasOwn(events, flags.tool)) || !['project', 'user'].includes(scope)) {
    die('usage: nebis setup [--tool zcode|claude-code] [--scope project|user] [--write] [--json]', 2)
  }
  assertProjectDirectory(scope, cwd)
  const home = os.homedir()
  const project = discoverProjectRoot(cwd, { home })
  const detectedTools = detectTools(project, home)
  if (flags.tool === undefined && detectedTools.length !== 1) {
    die('Cannot determine a unique host. Specify --tool zcode or --tool claude-code.', 2)
  }
  const tool = flags.tool ?? detectedTools[0]
  const opts = { cwd: scope === 'project' ? project : cwd, home, scope, autoRecall: true, kernelRoot: KERNEL_ROOT }
  const adapter = BUILTIN_ADAPTERS.find((item) => item.id === tool)
  const paths = layout(scope, opts)
  const initialized = () => [paths.memory, paths.ledger, paths.queue, paths.skills].every((file) => fs.existsSync(file))
  const store = { root: paths.root, initialized: initialized(), created: false }
  const { plan, wiring } = inspectWiring(adapter, opts)
  wiring.environment = { platform: process.platform, node: process.versions.node, detectedTools, autoDetected: flags.tool === undefined }
  wiring.upgrade = checkUpgrade(project)
  const node = Number(process.versions.node.split('.')[0]) >= 20
  const cli = fs.statSync(path.join(KERNEL_ROOT, 'bin/nebis.mjs'), { throwIfNoEntry: false })?.isFile() === true
  wiring.compatibility = { node, cli, hooks: Boolean(plan), compatible: node && cli && Boolean(plan) }
  if (!node || !cli) {
    wiring.action = 'error'
    wiring.reason = 'Setup requires Node.js >=20 and a local nebis CLI entry point.'
  }
  if (write && wiring.compatibility.compatible) {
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
  const suggest = (en, cn) => suggestions.push(zh ? cn : en)
  if (wiring.reason) {
    process.exitCode = 3
    suggest('Review hook settings and permissions in the host before retrying setup.', '请检查宿主钩子设置与权限后重试。')
  } else if (!wiring.verified || !store.initialized) {
    suggest(`Initialize the store and install or repair hooks with nebis setup ${target} --write`, `确认预览后，运行 nebis setup ${target} --write 初始化存储并安装或修复钩子。`)
  } else {
    suggest(`After upgrading or moving the CLI, check the pinned path with nebis setup ${target}.`, `升级或移动 CLI 后，请运行 nebis setup ${target} 检查固定路径。`)
  }
  if (wiring.needsTrust) suggest('Review workspace hook trust in ZCode Settings. Setup never grants trust.', '请在 ZCode 设置中审查工作区钩子信任，setup 不会自动授信。')
  const seen = plan ? activity(scope, tool, opts) : { lastSeenAt: null, incomplete: true }
  if (!wiring.reason && (!seen.lastSeenAt || wiring.applied)) suggest('Check host permissions, complete a real session, then rerun setup to check for activity.', '请确认宿主权限，完成一次真实会话后重新运行 setup 检查记录。')
  if (wiring.upgrade.status.startsWith('local-')) suggest('Check the local CLI version with nebis --version before re-wiring.', '本地版本与当前 CLI 不同，请先用 nebis --version 核对版本和路径。')
  if (!wiring.reason) {
    suggest(`Optional: preview nebis export ${target} for native skill discovery. Automatic recall works without export.`, `可选运行 nebis export ${target} 预览技能导出。自动召回无需导出。`)
    suggest('Run nebis doctor to diagnose hooks and nebis status to review recorded activity.', '运行 nebis doctor 诊断钩子，运行 nebis status 查看记录状态。')
  }
  const result = { version: VERSION, tool, scope, write, store, wiring, activity: seen, suggestions }
  out(result, flags.json, flags.json ? undefined : report(result, zh))
}
