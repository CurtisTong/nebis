import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { BUILTIN_ADAPTERS } from './adapters.js'
import type { Adapter } from './adapters-catalog.js'
import { readBoundaries } from './task-log.js'
import { assertProjectDirectory, die, KERNEL_ROOT, out, VERSION } from './cli-core.js'
import { chineseText } from './locale.js'
import { readJsonl, resolveOnPath } from './util.js'
import { discoverProjectRoot } from './scope.js'
import { initScope, layout } from './store.js'
import { oneLine } from './text.js'
import { applyPlan, directCommand, planWiring, removalText, requiresTrust, setupEvents as events } from './wire.js'
import type { AppliedPlan, WirePlan } from './wire.js'
import type { HookEvents, HookGroup, HookHandler, HostConfig } from './wire-hosts.js'
import type { CliFlags } from './types.js'

interface ToolDetection {
  tool: string
  detectedBy: string[]
  command: string
}

interface UpgradeInfo {
  current: string
  local: string | null
  status: string
  offline: boolean
}

interface SetupEnvironment {
  platform: string
  node: string
  detectedTools: string[]
  autoDetected: boolean
  recommendations: ToolDetection[]
}

interface SetupCompatibility {
  node: boolean
  cli: boolean
  hooks: boolean
  compatible: boolean
}

interface SetupWiring {
  file: string | null
  action: string
  status: string
  missingEvents: string[]
  staleEvents: string[]
  uninstall: boolean
  removed: number
  removedEvents: string[]
  needsTrust: boolean
  applied: boolean
  backup: string | null
  verified: boolean
  reason: string | null
  command?: string | null
  environment?: SetupEnvironment
  privacy?: Record<string, unknown>
  upgrade?: UpgradeInfo
  compatibility?: SetupCompatibility
}

interface SetupStore {
  root: string
  initialized: boolean
  created: boolean
}

interface SetupActivity {
  lastSeenAt: string | null
  incomplete: boolean
  events: Record<string, { count: number; lastSeenAt: string | null }>
}

interface SetupReportInput {
  version: string
  tool: string
  scope: string
  write: boolean
  store: SetupStore
  wiring: SetupWiring
  activity: SetupActivity
  suggestions: string[]
}

type SetupOptions = {
  cwd: string
  home: string
  scope: string
  uninstall: boolean
  autoRecall?: boolean
  kernelRoot?: string
}

type Refuse = (reason: string, status?: string) => { pathsChecked: boolean; wiring: SetupWiring }

interface SetupInspection {
  pathsChecked: boolean
  wiring: SetupWiring
  plan?: WirePlan
}

interface ActivityRow {
  ts?: string
  tool?: string
  source?: string
  kind?: string
  event?: string
  scope?: string
}

const object = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value)
const valueAt = (object: unknown, keys: string[]): unknown => keys.reduce<unknown>((node, key) => (node as Record<string, unknown> | null | undefined)?.[key], object)
const hooksOf = (config: unknown, adapter: Adapter): Record<string, unknown> | undefined => valueAt(config, adapter.wire?.hooksPath ?? ['hooks']) as Record<string, unknown> | undefined

function planRemoval(config: HostConfig, before: string | null, wiring: SetupWiring, adapter: Adapter, scope: string, refuse: Refuse) {
  const tool = adapter.id
  const current = hooksOf(config, adapter)
  const removedEvents: string[] = []
  let removed = 0
  for (const name of events[tool]) {
    if (!current?.[name]) continue
    const kept: HookGroup[] = []
    const previous = removed
    for (const group of current[name] as HookGroup[]) {
      const matches = name === 'PostToolUse' ? group.matcher === '^Read$' : [undefined, ''].includes(group.matcher)
      const hooks: HookHandler[] = []
      for (const handler of group.hooks as HookHandler[]) {
        if (!matches || handler.type !== 'command' || !directCommand(handler.command, tool, scope)) {
          hooks.push(handler)
          continue
        }
        // Disabled is a reason not to *install*, not a reason to refuse a
        // removal: the same hook is removable through `adapters --uninstall`.
        removed++
      }
      if (hooks.length || !(group.hooks as HookHandler[]).length) kept.push({ ...group, hooks })
    }
    if (removed > previous) {
      removedEvents.push(name)
      if (kept.length) current[name] = kept
      else delete current[name]
    }
  }
  const action = removed ? 'update' : 'unchanged'
  const after = removed ? removalText(adapter, wiring.file as string, config, removedEvents) : JSON.stringify(config, null, 2) + '\n'
  return {
    plan: { id: tool, file: wiring.file, exists: before !== null, action, before, after },
    wiring: { ...wiring, action, removed, removedEvents, verified: !removed, status: removed ? 'installed' : 'uninstalled' },
  }
}

function inspectWiring(adapter: Adapter, opts: SetupOptions): SetupInspection {
  const tool = adapter.id
  const file = (adapter.wire as Record<string, (root: string) => string>)[opts.scope](opts.scope === 'project' ? opts.cwd : opts.home)
  const wiring: SetupWiring = { file, action: 'error', status: 'invalid', missingEvents: [], staleEvents: [],
    uninstall: opts.uninstall, removed: 0, removedEvents: [], needsTrust: !opts.uninstall && requiresTrust(adapter, opts.scope),
    applied: false, backup: null, verified: false, reason: null }
  let pathsChecked = false
  const refuse: Refuse = (reason, status = 'invalid') => ({ pathsChecked, wiring: { ...wiring, status, reason } })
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
  pathsChecked = true
  const stat = fs.lstatSync(file, { throwIfNoEntry: false })
  const before = stat ? fs.readFileSync(file, 'utf8') : null
  let config: unknown
  try {
    config = JSON.parse(before ?? '{}')
  } catch {
    return refuse('Invalid JSON. Repair the host configuration before running setup.')
  }
  if (!object(config) || ('hooks' in config && !object(config.hooks))) return refuse('Invalid configuration or hooks object.')
  const hookSwitch = adapter.wire?.enableSwitch
  const enabled = hookSwitch ? valueAt(config, hookSwitch.path) : undefined
  if (enabled !== undefined && typeof enabled !== 'boolean') return refuse('Invalid hook enable switch.')
  // The global disable switch blocks installing/upgrading; uninstalling must
  // still be possible or a user who disabled the hooks could never remove them.
  if (!opts.uninstall && hookSwitch && enabled === hookSwitch.off) return refuse(hookSwitch.reason as string, 'disabled')
  const current = hooksOf(config, adapter)
  if (current !== undefined && !object(current)) return refuse('Invalid hook events object.')
  for (const name of events[tool]) {
    const list = current?.[name]
    if (list === undefined) continue
    if (!Array.isArray(list) || list.some((group: unknown) => {
      const row = group as { hooks?: unknown } | null | undefined
      const hooks = row?.hooks
      return !Array.isArray(hooks) || hooks.some((h: unknown) => {
        const handler = h as Record<string, unknown> | null | undefined
        return !object(handler) || typeof handler.type !== 'string' || (handler.type === 'command' && typeof handler.command !== 'string')
      })
    })) {
      return refuse(`Invalid ${name} hook groups.`)
    }
  }

  if (opts.uninstall) return { pathsChecked, ...planRemoval(config, before, wiring, adapter, opts.scope, refuse) }
  const plan = planWiring(adapter, opts)
  if (plan.action === 'error') return refuse(plan.reason as string, plan.disabled ? 'disabled' : 'invalid')
  if (plan.before !== before) return refuse('Cannot plan hooks. Check the configuration and retry.')
  wiring.staleEvents = plan.staleEvents as string[]
  wiring.missingEvents = plan.missingEvents as string[]
  wiring.action = plan.action
  wiring.command = plan.command
  wiring.verified = plan.action === 'unchanged'
  wiring.status = wiring.verified ? 'installed' : wiring.missingEvents.length === events[tool].length ? 'missing' : 'outdated'
  return { plan, wiring, pathsChecked }
}

function activity(scope: string, tool: string, opts: SetupOptions, readable: boolean): SetupActivity {
  const byEvent: Record<string, { count: number; lastSeenAt: string | null }> = Object.fromEntries(events[tool].map((name) => [name, { count: 0, lastSeenAt: null }]))
  const result: SetupActivity = { lastSeenAt: null, incomplete: !readable, events: byEvent }
  if (!readable) return result
  const now = Date.now()
  const observe = (row: ActivityRow | null | undefined, name: string | null) => {
    const time = typeof row?.ts === 'string' ? Date.parse(row.ts) : NaN
    if (!Number.isFinite(time)) result.incomplete = true
    if (row?.tool !== tool || !Number.isFinite(time) || time > now || time < 0) return
    const ts = new Date(time).toISOString()
    if (!result.lastSeenAt || result.lastSeenAt < ts) result.lastSeenAt = ts
    if (name === null || !Object.hasOwn(byEvent, name)) return
    const event = byEvent[name]
    event.count++
    if (!event.lastSeenAt || event.lastSeenAt < ts) event.lastSeenAt = ts
  }
  // 单独检查每份日志，链接或损坏的文件不应掩盖其他日期的活动。
  const readLog = (file: string): ActivityRow[] => {
    try {
      const info = fs.lstatSync(file, { throwIfNoEntry: false })
      if (!info) return []
      if (info.isFile() && info.nlink === 1) return readJsonl<ActivityRow>(file)
    } catch { /* 仅汇报不完整，不回显文件正文 */ }
    result.incomplete = true
    return []
  }
  const paths = layout(scope, opts)
  // 旧队列未留事件名，只证明有原生记录。提交与读取分别按任务摘要和实际技能读取计数。
  try {
    for (const file of fs.readdirSync(paths.queue)) {
      if (!file.endsWith('.jsonl')) continue
      for (const row of readLog(path.join(paths.queue, file))) {
        if (row?.source !== 'native-hook' || row.kind === 'fixture') continue
        observe(row, row.event && ['Stop', 'SessionEnd', 'PostToolUseFailure'].includes(row.event) ? row.event : null)
      }
    }
  } catch (err) { if ((err as NodeJS.ErrnoException).code !== 'ENOENT') result.incomplete = true }
  for (const row of readLog(paths.usage)) {
    if (row?.scope === scope && row.source === 'native-hook' && row.kind === 'skill') observe(row, 'PostToolUse')
  }
  const { rows, warnings } = readBoundaries(scope, opts.cwd, now)
  if (warnings.length) result.incomplete = true
  for (const row of rows) observe(row, 'UserPromptSubmit')
  return result
}

function detectTools(project: string, home: string, scope: string, uninstall: boolean): ToolDetection[] {
  return BUILTIN_ADAPTERS.filter(({ id }) => Object.hasOwn(events, id)).map(({ id, binary, projectFiles, homeFiles }) => {
    const detectedBy: string[] = []
    if (projectFiles!(project).some(fs.existsSync)) detectedBy.push('project')
    if (homeFiles!(home).some(fs.existsSync)) detectedBy.push('user')
    const command = resolveOnPath(binary ?? id)
    if (command && fs.statSync(command, { throwIfNoEntry: false })?.isFile()) detectedBy.push('PATH')
    return { tool: id, detectedBy, command: `nebis setup --tool ${id} --scope ${scope}${uninstall ? ' --uninstall' : ''}` }
  })
}

// 只读本地包元数据，不执行项目和 PATH 中的程序，也不查询远端版本。
function checkUpgrade(project: string): UpgradeInfo {
  const candidates = [path.join(project, 'node_modules', '@nebis', 'cli', 'package.json')]
  const binary = resolveOnPath('nebis')
  if (binary) {
    try {
      candidates.push(path.resolve(path.dirname(fs.realpathSync(binary)), '..', 'package.json'))
    } catch { /* 无法解析的入口不能证明版本 */ }
  }
  const stable = /^\d{1,9}\.\d{1,9}\.\d{1,9}$/
  const upgrade: UpgradeInfo = { current: VERSION, local: null, status: 'unknown', offline: true }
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

function setupReason(reason: string | null | undefined): string | undefined {
  const messages: Record<string, string> = {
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
  if (!reason) return undefined
  if (messages[reason]) return messages[reason]
  const event = reason.match(/\b(Stop|SessionEnd|UserPromptSubmit|PostToolUseFailure|PostToolUse)\b/)?.[1]
  if (event) return `请检查 ${event} 钩子的开关、分组和自定义命令。`
  return `安装失败，请检查权限和本地环境（${reason}）`
}

function report({ version, tool, scope, write, store, wiring, activity, suggestions }: SetupReportInput, zh: boolean, adapter: Adapter): string {
  const { environment, upgrade, compatibility, uninstall } = wiring
  const skillReads = adapter.capabilities?.skillRead === true
  const states: Record<string, string> = { installed: '已安装', uninstalled: '无受管命令', missing: '未安装', outdated: '需要更新', disabled: '已禁用', invalid: '无效', create: '新建', update: '更新', unchanged: '无需修改', error: '拒绝', current: '版本一致', 'local-newer': '本地版本较新', 'local-older': '本地版本较旧', unknown: '无法确认本地版本' }
  const sources: Record<string, string> = { project: '项目配置', user: '用户配置', PATH: 'PATH' }
  const recommendations = environment!.recommendations.map(({ detectedBy, command }) => {
    const source = detectedBy.map((key) => zh ? sources[key] : key).join(', ')
    return zh ? `检测依据  ${source || '未检测到宿主'} · 预览  ${command}` : `Detection  ${source || 'host not detected'} · preview  ${command}`
  })
  const history = (Object.entries(activity.events) as Array<[string, { count: number; lastSeenAt: string | null }]>).map(([name, { count, lastSeenAt }]) =>
    `${name}  ${count} · ${lastSeenAt ?? (zh ? '尚未观测到' : 'not observed')}`)
  return (zh ? [
    `nebis ${version} · ${tool} · ${scope === 'project' ? '项目' : '用户'} · ${uninstall ? '卸载' : '安装'}${write ? '' : '预览（不会写入）'}`,
    `${environment!.autoDetected ? '自动识别' : '指定宿主'} ${tool} · ${environment!.platform} · Node.js ${environment!.node} · ${compatibility!.compatible ? '本地兼容性检查通过' : '本地兼容性检查未通过'}`,
    ...recommendations,
    `离线版本检查  ${states[upgrade!.status]} ${upgrade!.local ?? ''}`,
    '隐私范围  接入后，真实 UserPromptSubmit 在本地记录任务摘要统计，不保存提示正文。召回的资料可能发送给宿主模型。',
    `本地记录包含会话信号、用量${skillReads ? '和受管技能读取' : ''}。sync 仅在显式指定 --db 时读取数据库。实验需要主动启用。`,
    `存储${store.initialized ? '已初始化' : '未初始化'}  ${store.root}`,
    `钩子${states[wiring.status]}（${states[wiring.action]}）  ${wiring.file}`,
    wiring.command && `目标命令  ${wiring.command}`,
    wiring.missingEvents.length && `缺少事件  ${wiring.missingEvents.join(', ')}`,
    wiring.staleEvents.length && `旧版命令  ${wiring.staleEvents.join(', ')}`,
    setupReason(wiring.reason), wiring.backup && `备份  ${wiring.backup}`,
    uninstall && `受管命令  ${wiring.applied ? '已移除' : '计划移除'} ${wiring.removed} 条  ${wiring.removedEvents.join(', ')}`,
    wiring.applied && '已写入宿主配置。',
    wiring.verified && '已核验磁盘上的钩子配置。',
    `此存储最近一次原生钩子记录  ${activity.lastSeenAt ?? '尚未观测到'}`,
    '各事件历史记录次数与最近时间（配置写入不计入）', ...history,
    activity.incomplete && '部分活动记录无法读取。', ...suggestions,
  ] : [
    `nebis ${version} · ${tool} · ${scope} · ${uninstall ? 'uninstall' : 'setup'}${write ? '' : ' preview (dry run)'}`,
    `${environment!.autoDetected ? 'Detected' : 'Selected'} ${tool} · ${environment!.platform} · Node.js ${environment!.node} · local compatibility ${compatibility!.compatible ? 'OK' : 'failed'}`,
    ...recommendations,
    `Offline version check  ${upgrade!.status} ${upgrade!.local ?? ''}`,
    'Privacy  Live UserPromptSubmit hooks store local task summaries with no prompt text. Recalled material may reach the host model.',
    `Local records include session signals${skillReads ? ', usage and managed skill reads' : ' and usage'}. sync requires an explicit --db. Experiments are opt-in.`,
    `Store ${store.initialized ? 'initialized' : 'missing'}  ${store.root}`,
    `Hooks ${wiring.status} (${wiring.action})  ${wiring.file}`,
    wiring.command && `Target  ${wiring.command}`,
    wiring.missingEvents.length && `Missing events  ${wiring.missingEvents.join(', ')}`,
    wiring.staleEvents.length && `Outdated commands  ${wiring.staleEvents.join(', ')}`,
    wiring.reason, wiring.backup && `Backup  ${wiring.backup}`,
    uninstall && `Managed commands ${wiring.applied ? 'removed' : 'to remove'}  ${wiring.removed}  ${wiring.removedEvents.join(', ')}`,
    wiring.applied && 'Host configuration written.',
    wiring.verified && 'Hook configuration verified on disk.',
    `Last native hook in this store  ${activity.lastSeenAt ?? 'not observed'}`,
    'Historical event counts and last observation (configuration writes excluded)', ...history,
    activity.incomplete && 'Some activity records could not be read.', ...suggestions,
  ]).filter(Boolean).map((line) => oneLine(line)).join('\n')
}

export function cmdSetup(flags: CliFlags, args: string[], cwd: string) {
  const { scope = 'project', write = false, uninstall = false } = flags
  const zh = chineseText(flags)
  const extra = Object.keys(flags).find((key) => flags[key] !== false && !['tool', 'scope', 'write', 'uninstall', 'json', 'locale'].includes(key))
  if (args.length || extra || (flags.tool !== undefined && !Object.hasOwn(events, flags.tool)) || !['project', 'user'].includes(scope)) {
    die(`usage: nebis setup [--tool ${Object.keys(events).join('|')}] [--scope project|user] [--uninstall] [--write] [--json]`, 2)
  }
  assertProjectDirectory(scope, cwd)
  const home = os.homedir()
  const project = discoverProjectRoot(cwd, { home })
  const candidates: ToolDetection[] = detectTools(project, home, scope, uninstall)
  const detectedTools = candidates.filter((item) => item.detectedBy.length).map((item) => item.tool)
  if (flags.tool === undefined && detectedTools.length !== 1) {
    const commands = candidates.map((item) => item.command).join(zh ? ' 或 ' : ' or ')
    const detected = detectedTools.join(', ')
    die(zh ? `检测到的宿主为 ${detected || '无'}。请指定一个宿主预览。${commands}` :
      `Detected ${detected || 'no supported host'}. Preview one with ${commands}`, 2)
  }
  const tool = (flags.tool ?? detectedTools[0]) as string
  const recommendations = candidates.filter((item) => item.tool === tool || item.detectedBy.length)
  const opts: SetupOptions = { cwd: scope === 'project' ? project : cwd, home, scope, uninstall, autoRecall: true, kernelRoot: KERNEL_ROOT }
  const adapter = BUILTIN_ADAPTERS.find((item) => item.id === tool) as Adapter
  const paths = layout(scope, opts)
  const initialized = () => [paths.memory, paths.ledger, paths.queue, paths.skills].every((file) => fs.existsSync(file))
  const store = { root: paths.root, initialized: initialized(), created: false }
  const { plan, wiring, pathsChecked } = inspectWiring(adapter, opts)
  wiring.environment = { platform: process.platform, node: process.versions.node, detectedTools, autoDetected: flags.tool === undefined, recommendations }
  wiring.privacy = {
    events: events[tool], taskSummaries: 'UserPromptSubmit', promptBodyStored: false,
    recalledContextSentToHost: true, sync: 'explicit --db', experiments: 'opt-in',
  }
  wiring.upgrade = checkUpgrade(project)
  const node = Number(process.versions.node.split('.')[0]) >= 20
  const cli = fs.statSync(path.join(KERNEL_ROOT, 'bin/nebis.mjs'), { throwIfNoEntry: false })?.isFile() === true
  wiring.compatibility = { node, cli, hooks: Boolean(plan), compatible: node && cli && Boolean(plan) }
  if (!node || !cli) {
    wiring.action = 'error'
    wiring.reason = 'Setup requires Node.js >=20 and a local nebis CLI entry point.'
  }
  if (write && wiring.compatibility.compatible) {
    if (!uninstall) {
      store.created = initScope(scope, opts).created
      store.initialized = initialized()
    }
    const result: AppliedPlan = applyPlan({ ...(plan as WirePlan), scopeRoot: scope === 'project' ? project : home }, { write })
    wiring.applied = result.applied
    wiring.backup = result.backup ?? null
    const check = inspectWiring(adapter, opts).wiring
    wiring.verified = !result.error && check.verified
    wiring.status = check.status
    wiring.missingEvents = check.missingEvents
    wiring.staleEvents = check.staleEvents
    wiring.reason = result.error ?? check.reason ?? (wiring.verified && (uninstall || store.initialized) ? null : 'Setup verification failed.')
  }
  const suggestions: string[] = []
  const target = `--tool ${tool} --scope ${scope}`
  const suggest = (en: string, cn: string) => suggestions.push(zh ? cn : en)
  if (wiring.reason) {
    process.exitCode = 3
    suggest('Review hook settings and permissions in the host before retrying setup.', '请检查宿主钩子设置与权限后重试。')
  } else if (uninstall) {
    if (!wiring.verified) suggest(`Back up and remove the listed hooks with nebis setup ${target} --uninstall --write`, `确认后运行 nebis setup ${target} --uninstall --write 备份配置并卸载所列钩子。`)
    suggest('Setup preserves custom hooks, trust settings and stored data.', '保留自定义钩子、信任设置和存储数据。')
  } else if (!wiring.verified || !store.initialized) {
    suggest(`Initialize the store and install or repair hooks with nebis setup ${target} --write`, `确认预览后，运行 nebis setup ${target} --write 初始化存储并安装或修复钩子。`)
  } else {
    suggest(`After upgrading or moving the CLI, check the pinned path with nebis setup ${target}.`, `升级或移动 CLI 后，请运行 nebis setup ${target} 检查固定路径。`)
  }
  const trustHint = wiring.needsTrust ? adapter!.wire?.trust?.hint : null
  if (trustHint) suggest(trustHint.en, trustHint.zh)
  const seen = activity(scope, tool, opts, pathsChecked)
  if (!uninstall && wiring.upgrade!.status.startsWith('local-')) suggest('Check the local CLI version with nebis --version before re-wiring.', '本地版本与当前 CLI 不同，请先用 nebis --version 核对版本和路径。')
  if (!uninstall && !wiring.reason) {
    if (!seen.lastSeenAt || wiring.applied) suggest('Check host permissions, complete a real session, then rerun setup to check for activity.', '请确认宿主权限，完成一次真实会话后重新运行 setup 检查记录。')
    suggest(`Optional: preview nebis export ${target} for native skill discovery. Automatic recall works without export.`, `可选运行 nebis export ${target} 预览技能导出。自动召回无需导出。`)
    suggest('Run nebis doctor to diagnose hooks and nebis status to review recorded activity.', '运行 nebis doctor 诊断钩子，运行 nebis status 查看记录状态。')
  }
  const result = { version: VERSION, tool, scope, write, store, wiring, activity: seen, suggestions }
  out(result, flags.json, flags.json ? undefined : report(result, zh, adapter))
}
