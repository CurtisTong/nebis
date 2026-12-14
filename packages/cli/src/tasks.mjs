import { BUILTIN_ADAPTERS, KNOWN_EXTERNAL } from './adapters.mjs'
import { die, out, resolvedScope } from './cli-core.mjs'
import { exposureWindow } from './exposure.mjs'
import { chineseText } from './locale.mjs'
import { isFixture } from './lifecycle.mjs'
import { isExplicitCorrection, origin, projectOf } from './observations.mjs'
import { billingOf } from './record.mjs'
import { discoverProjectRoot } from './scope.mjs'
import { readQueueSince, readUsage } from './store.mjs'
import { sha256 } from './util.mjs'

const knownTools = new Set([...BUILTIN_ADAPTERS, ...KNOWN_EXTERNAL].map(({ id }) => id))
const validTool = (tool) => typeof tool === 'string' && /^[a-z0-9][a-z0-9_-]{0,63}$/i.test(tool)
const digest = (value) => sha256(value).slice(0, 24)
const key = (project, tool, session) => JSON.stringify([project, tool, session])
const time = (row) => typeof row?.ts === 'string' ? Date.parse(row.ts) : NaN
const outcomes = ['success', 'partial', 'failed', 'aborted', 'unknown']
const minutes = (value) => Number.isFinite(value) && value >= 0 && value <= Number.MAX_SAFE_INTEGER

// 同一时间收到相互矛盾的终态或验收时，不能靠文件顺序决定结果。
function latest(rows, field, valid, fallback = null) {
  let at = -Infinity
  let value = fallback
  for (const row of rows) {
    if (!valid(row[field])) continue
    const ts = time(row)
    if (ts > at) {
      at = ts
      value = row[field]
    } else if (ts === at && value !== row[field]) value = fallback
  }
  return value
}

function reportedTokens(rows, warnings) {
  const requests = new Map()
  let snapshot = null
  function ambiguous() {
    warnings.add('Conflicting or overlapping token measurements were excluded.')
    return null
  }
  for (const row of rows) {
    const bill = billingOf(row.billing)
    const { in: input, out: output } = row.tokens ?? {}
    let count
    if (bill) count = bill.input + bill.cacheRead + bill.cacheWrite + bill.output
    else if (Number.isSafeInteger(input) && input >= 0 && Number.isSafeInteger(output) && output >= 0 && input + output > 0) {
      count = input + output
    } else continue
    const id = row.requestId ?? row.billing?.requestId
    if (id != null && (typeof id !== 'string' || !id.trim())) return ambiguous()
    // OpenCode 的完整计费按轮上报。旧版 tokens 和原生转录可能反复发送累计快照。
    if (id == null && !(bill && row.tool === 'opencode' && row.source === 'plugin')) {
      snapshot = Math.max(snapshot ?? 0, count)
      continue
    }
    const request = id == null ? `turn:${time(row)}` : `request:${id}`
    const signature = JSON.stringify(bill ?? [input, output])
    if (requests.has(request) && requests.get(request).signature !== signature) return ambiguous()
    requests.set(request, { count, signature })
  }
  if (snapshot !== null && requests.size) return ambiguous()
  const total = requests.size ? [...requests.values()].reduce((sum, item) => sum + item.count, 0) : snapshot
  return total === null || Number.isSafeInteger(total) ? total : ambiguous()
}

function summarize(tasks) {
  const count = (test) => tasks.filter(test).length
  const total = (field) => {
    const values = tasks.map((task) => task[field]).filter((value) => value !== null)
    const sum = values.reduce((a, b) => a + b, 0)
    return values.length && sum <= Number.MAX_SAFE_INTEGER ? Number(sum.toFixed(9)) : null
  }
  const rate = (n, d) => d ? Number((n / d).toFixed(4)) : null
  const accepted = count((task) => task.accepted === true)
  const rejected = count((task) => task.accepted === false)
  const known = accepted + rejected
  return {
    tasks: tasks.length, failedTasks: count((task) => task.failed), correctedTasks: count((task) => task.corrected),
    tokenTasks: count((task) => task.tokens !== null), reportedTokens: total('tokens'),
    humanMinutesTasks: count((task) => task.humanMinutes !== null), humanMinutes: total('humanMinutes'),
    exposedTasks: count((task) => task.exposed), usedTasks: count((task) => task.used),
    outcomes: Object.fromEntries(outcomes.map((name) => [name, count((task) => task.outcome === name)])),
    acceptance: { known, accepted, rejected, unknown: tasks.length - known, coverage: rate(known, tasks.length), rate: rate(accepted, known) },
  }
}

function evidence(scope, cwd, project, start, now, groups, warnings) {
  const bySession = new Map()
  for (const group of groups.values()) {
    if (!bySession.has(group.session)) bySession.set(group.session, [])
    bySession.get(group.session).push(group)
  }
  for (const event of exposureWindow(scope, cwd, start, now, warnings)) {
    if (isFixture(event) || (event.scope != null && event.scope !== scope)) continue
    const group = groups.get(key(event.project, event.tool, event.session))
    if (group?.source === 'native-hook') group.exposed ||= event.items.length > 0
  }
  // 老版 usage 可能没有工具名。必须先排除歧义，再应用报表筛选条件。
  for (const read of readUsage(scope, { cwd, onError: () => warnings.add('Incomplete usage history.') })) {
    const ts = time(read)
    if (!(ts >= start && ts <= now) || read.scope !== scope || !['skill', 'memory'].includes(read.kind) ||
        typeof read.name !== 'string' || !read.name.trim() || typeof read.session !== 'string' ||
        (scope === 'user' && !read.projectHash)) continue
    if (read.project != null) {
      const root = projectOf(read, project)
      if (!root || (read.projectHash && digest(root) !== read.projectHash)) continue
    }
    const matches = bySession.get(digest(read.session))?.filter((group) =>
      (read.tool == null || read.tool === group.tool) && (read.source == null || read.source === group.source) &&
      (read.projectHash == null || read.projectHash === group.project))
    if (matches?.length === 1) {
      matches[0].used = true
      if (read.kind === 'skill') matches[0].skills?.add(read.name)
    } else if (matches?.length > 1) warnings.add('Skipped reads with ambiguous host sessions.')
  }
}

export function buildTasks(scope, cwd, { days = 7, now = Date.now(), rows, tool, model, onTask } = {}) {
  const start = now - days * 86400000
  const window = { days, start: new Date(start).toISOString(), end: new Date(now).toISOString() }
  const warnings = new Set()
  const project = scope === 'project' ? discoverProjectRoot(cwd) : null
  const onError = () => warnings.add('Incomplete host queue.')
  let records = rows
  try { records ??= readQueueSince(scope, start, { cwd, onError }) } catch { onError() }
  const groups = new Map()
  let excluded = 0
  for (const row of records ?? []) {
    const ts = time(row)
    if (ts < start) continue
    if (!(ts <= now) || !origin(row, project) || isFixture(row) || row.session.startsWith('anon-') ||
        !validTool(row.tool) || (row.scope != null && row.scope !== scope)) {
      excluded++
      continue
    }
    const root = digest(projectOf(row, project))
    const session = digest(row.session)
    const id = key(root, row.tool, session)
    if (!groups.has(id)) groups.set(id, { project: root, session, tool: row.tool, source: row.source, rows: [], exposed: null, used: null })
    const group = groups.get(id)
    if (onTask) group.skills ??= new Set()
    if (row.source !== group.source) group.source = null
    group.rows.push(row)
  }
  if (groups.size) evidence(scope, cwd, project, start, now, groups, warnings)
  const tasks = []
  for (const [id, group] of groups) {
    if (tool && group.tool !== tool) continue
    if (!group.source) {
      warnings.add('Skipped tasks with conflicting host sources.')
      excluded += group.rows.length
      continue
    }
    const events = group.rows
    if (model) {
      const models = new Set(events.map((row) => billingOf(row.billing)?.model).filter(Boolean))
      if (!models.has(model)) continue
      if (models.size > 1) {
        warnings.add('Excluded multi-model tasks from the model filter.')
        excluded += events.length
        continue
      }
    }
    tasks.push({
      id: digest(id), tool: knownTools.has(group.tool) ? group.tool : `custom-${digest(group.tool)}`,
      failed: events.some((row) => row.signals.some((signal) => signal?.type === 'S1')),
      corrected: events.some((row) => row.signals.some(isExplicitCorrection)),
      tokens: reportedTokens(events, warnings), humanMinutes: latest(events, 'humanMinutes', minutes),
      exposed: group.exposed, used: group.used,
      outcome: latest(events, 'outcome', (value) => outcomes.includes(value), 'unknown'),
      accepted: latest(events, 'accepted', (value) => typeof value === 'boolean'),
    })
    onTask?.(tasks.at(-1), group)
  }
  tasks.sort((a, b) => a.id.localeCompare(b.id))
  const tools = [...new Set(tasks.map((task) => task.tool))].sort().map((name) => ({
    tool: name, ...summarize(tasks.filter((task) => task.tool === name)),
  }))
  const note = 'One task per project, tool and session. S1 and explicit S2 count once. Exposure and usage count matching logs only. Execution success does not imply acceptance. Latest explicit acceptance and human minutes are independent. Tokens include cache when reported. Requests count once. Unidentified snapshots use the maximum, except per-turn OpenCode billing. Missing measurements are unknown.'
  return { scope, window, summary: summarize(tasks), tools, tasks, excluded, warnings: [...warnings].sort(), note }
}

export function cmdTasks(flags, args, cwd) {
  if (args.length || Object.entries(flags).some(([name, value]) =>
    !['scope', 'days', 'tool', 'model', 'locale', 'json'].includes(name) && value !== false && value !== undefined)) {
    die('tasks is read-only and accepts --scope, --days, --tool, --model and --json', 2)
  }
  if (flags.scope !== undefined && !['project', 'user'].includes(flags.scope)) die('tasks --scope must be project or user', 2)
  const days = Number(flags.days ?? 7)
  if (!Number.isInteger(days) || days < 1 || days > 3650) die('tasks --days must be an integer from 1 to 3650', 2)
  if (flags.tool !== undefined && !validTool(flags.tool)) die('tasks requires an exact --tool identifier', 2)
  if (flags.model !== undefined && (typeof flags.model !== 'string' || !/^[a-z0-9][a-z0-9._:/@+$-]{0,159}$/i.test(flags.model) ||
      /\/\/|\.\./.test(flags.model))) die('tasks requires an exact --model identifier', 2)
  const report = buildTasks(resolvedScope(flags, cwd), cwd, { days, tool: flags.tool, model: flags.model })
  const { scope, summary: s, excluded, warnings, note } = report
  const a = s.acceptance
  if (chineseText(flags)) return out(report, false, [
    `近 ${days} 天共 ${s.tasks} 个任务，排除 ${excluded} 条记录`,
    `失败 ${s.failedTasks}，明确纠正 ${s.correctedTasks}，曝光 ${s.exposedTasks}，匹配读取 ${s.usedTasks}`,
    `已上报 Token ${s.reportedTokens ?? '未知'}（${s.tokenTasks} 项），人工分钟 ${s.humanMinutes ?? '未知'}（${s.humanMinutesTasks} 项）`,
    `执行成功 ${s.outcomes.success}，部分完成 ${s.outcomes.partial}，失败 ${s.outcomes.failed}，中断 ${s.outcomes.aborted}，未知 ${s.outcomes.unknown}`,
    `明确验收通过 ${a.accepted}，拒绝 ${a.rejected}，未知 ${a.unknown}。执行成功不代表验收通过。`, ...warnings,
  ].join('\n'))
  const lines = [
    `Tasks (${scope}, last ${days}d)  ${s.tasks} observed, ${excluded} records excluded`,
    `S1 ${s.failedTasks}, explicit S2 ${s.correctedTasks}, exposed ${s.exposedTasks}, used ${s.usedTasks}`,
    `Reported tokens ${s.reportedTokens ?? 'n/a'} (${s.tokenTasks} tasks), human minutes ${s.humanMinutes ?? 'n/a'} (${s.humanMinutesTasks} tasks)`,
    `Execution  ${Object.entries(s.outcomes).map(([name, n]) => `${name} ${n}`).join(', ')}`,
    `Acceptance  ${a.accepted} accepted, ${a.rejected} rejected, ${a.unknown} unknown, coverage ${a.coverage ?? 'n/a'}, rate ${a.rate ?? 'n/a'}`,
    ...warnings, note,
  ]
  out(report, flags.json, lines.join('\n'))
}
