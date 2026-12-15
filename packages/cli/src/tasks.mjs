import { BUILTIN_ADAPTERS, KNOWN_EXTERNAL } from './adapters.mjs'
import { die, out, resolvedScope } from './cli-core.mjs'
import { explicitTaskKey, readBoundaries, readTaskLog, taskDirectory, taskFile, turnDigest } from './boundaries.mjs'
import { exposureWindow, versionedId } from './exposure.mjs'
import { chineseText } from './locale.mjs'
import { isFixture } from './lifecycle.mjs'
import { isExplicitCorrection, origin, projectOf } from './observations.mjs'
import { billingOf } from './record.mjs'
import { discoverProjectRoot } from './scope.mjs'
import { readQueueSince, readUsage } from './store.mjs'
import { sha256, shortSessionId } from './util.mjs'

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

export function summarize(tasks) {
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
  const passed = count((task) => task.firstPass === true)
  const failed = count((task) => task.firstPass === false)
  const measured = passed + failed
  const turnTasks = count((task) => task.turns != null)
  const feedbackTasks = count((task) => task.feedback?.length)
  return {
    turnTasks, averageTurns: rate(total('turns'), turnTasks), turnCoverage: rate(turnTasks, tasks.length),
    feedbackTasks, feedbackCoverage: rate(feedbackTasks, tasks.length),
    firstPass: { known: measured, passed, failed, unknown: tasks.length - measured, coverage: rate(measured, tasks.length), rate: rate(passed, measured) },
    tasks: tasks.length, failedTasks: count((task) => task.failed), correctedTasks: count((task) => task.corrected),
    tokenTasks: count((task) => task.tokens !== null), reportedTokens: total('tokens'),
    humanMinutesTasks: count((task) => task.humanMinutes !== null), humanMinutes: total('humanMinutes'),
    exposedTasks: count((task) => task.exposed), usedTasks: count((task) => task.used),
    outcomes: Object.fromEntries(outcomes.map((name) => [name, count((task) => task.outcome === name)])),
    acceptance: { known, accepted, rejected, unknown: tasks.length - known, coverage: rate(known, tasks.length), rate: rate(accepted, known) },
  }
}

// 同一会话可多次切回早先的任务。显式关联优先，其余记录落在最近一次提示的时间区间内。
function taskAt(host, row) {
  if (!host.timeline.length) return host.legacy
  const task = row.taskId ?? row.task_id
  const turn = row.turnId ?? row.turn_id
  const explicit = task == null ? null : host.tasks.get(task) ?? host.tasks.get(explicitTaskKey(host, task))
  const linked = explicit ?? host.turns.get(turn == null ? row.turn : turnDigest(turn))
  const ts = time(row)
  if (linked) return time(linked) <= ts ? linked.id : null
  const index = host.timeline.findLastIndex((item) => time(item) <= ts)
  if (index < 0) return host.legacy
  const last = host.timeline[index]
  if (index && last.ts === host.timeline[index - 1].ts && last.id !== host.timeline[index - 1].id) return null
  return last.id
}

function evidence(scope, cwd, project, start, now, hosts, groups, warnings) {
  const bySession = new Map()
  for (const host of hosts.values()) {
    if (!bySession.has(host.session)) bySession.set(host.session, [])
    bySession.get(host.session).push(host)
  }
  for (const event of exposureWindow(scope, cwd, start, now, warnings)) {
    if (isFixture(event) || (event.scope != null && event.scope !== scope)) continue
    const host = hosts.get(key(event.project, event.tool, event.session))
    const group = host && groups.get(taskAt(host, event))
    if (group?.source !== 'native-hook' || !event.items.length) continue
    group.exposed = true
    if (group.prompts.length) for (const item of event.items) group.knowledgeIds.add(item.knowledgeId)
  }
  // 老版 usage 可能没有工具名。必须先排除歧义，再应用报表筛选条件。
  for (const read of readUsage(scope, { cwd, onError: () => warnings.add('Incomplete usage history.') })) {
    const ts = time(read)
    if (!(ts >= start && ts <= now) || isFixture(read) || read.scope !== scope || !['skill', 'memory'].includes(read.kind) ||
        typeof read.name !== 'string' || !read.name.trim() || typeof read.session !== 'string' ||
        (scope === 'user' && !read.projectHash)) continue
    if (read.project != null) {
      const root = projectOf(read, project)
      if (!root || (read.projectHash && digest(root) !== read.projectHash)) continue
    }
    const matches = bySession.get(digest(shortSessionId(read.session)))?.filter((host) =>
      (read.tool == null || read.tool === host.tool) && (read.projectHash == null || read.projectHash === host.project))
      .map((host) => groups.get(taskAt(host, read))).filter((group) => group && (read.source == null || read.source === group.source))
    if (matches?.length === 1) {
      const group = matches[0]
      group.used = true
      if (read.kind === 'skill') group.skills?.add(read.name)
      const id = `${read.kind}:${read.name}@${read.version}`
      if (group.prompts.length && versionedId.test(id)) group.readIds.add(id)
    } else if (matches?.length > 1) warnings.add('Skipped reads with ambiguous host sessions.')
  }
}

export function validFeedback(row) {
  return row?.source === 'manual' && ['accepted', 'rejected', 'corrected'].includes(row.status) &&
    ['user', 'test', 'ci', 'commit'].includes(row.evidence) && (row.minutes === null || minutes(row.minutes)) &&
    (row.knowledgeId === null || (typeof row.knowledgeId === 'string' && versionedId.test(row.knowledgeId))) &&
    (row.purpose === undefined || ['delivery', 'maintenance', 'experiment'].includes(row.purpose)) &&
    (row.maintenanceMinutes === undefined || minutes(row.maintenanceMinutes)) &&
    (row.proofHash === undefined || (typeof row.proofHash === 'string' && /^[a-f0-9]{64}$/.test(row.proofHash) &&
      row.knowledgeId !== null && row.evidence !== 'user'))
}

function manualFeedback(dir, id, since, now, warnings) {
  if (!dir) return []
  try {
    const rows = readTaskLog(taskFile(dir, id))
    if (rows.every((row) => validFeedback(row) && Number.isFinite(time(row)) && new Date(time(row)).toISOString() === row.ts &&
        Object.keys(row).every((key) => ['ts', 'status', 'source', 'evidence', 'minutes', 'knowledgeId', 'purpose', 'maintenanceMinutes', 'proofHash'].includes(key)))) {
      return rows.filter((row) => time(row) >= since && time(row) <= now).sort((a, b) => time(a) - time(b))
    }
  } catch { /* 损坏的证据不参与验收。 */ }
  warnings.add('Incomplete manual feedback.')
  return []
}

function quality(group, feedback) {
  const events = [...group.rows, ...feedback.map(({ ts, status, minutes }) => ({
    ts, accepted: status === 'corrected' ? null : status === 'accepted', humanMinutes: minutes,
  }))]
  const verdict = (value) => typeof value === 'boolean'
  const accepted = latest(events, 'accepted', verdict)
  const first = events.reduce((at, row) => verdict(row.accepted) ? Math.min(at, time(row)) : at, Infinity)
  // 提示、转录累计快照、手工报告可能描述同一次纠正，只计有证据的下界。
  let corrections = Math.max(group.prompts.filter((row) => row.correction).length, feedback.filter((row) => row.status === 'corrected').length)
  for (const row of group.rows) {
    for (const signal of row.signals) if (isExplicitCorrection(signal)) corrections = Math.max(corrections, signal.categories.explicit)
  }
  const firstPass = corrections ? false : latest(events.filter((row) => time(row) === first), 'accepted', verdict)
  return { accepted, firstPass, corrections, corrected: corrections > 0, humanMinutes: latest(events, 'humanMinutes', minutes), feedback }
}

export function buildTasks(scope, cwd, { days = 7, now = Date.now(), rows, synced = [], tool, model, onTask } = {}) {
  const start = now - days * 86400000
  const window = { days, start: new Date(start).toISOString(), end: new Date(now).toISOString() }
  const warnings = new Set()
  const project = scope === 'project' ? discoverProjectRoot(cwd) : null
  const onError = () => warnings.add('Incomplete host queue.')
  let records = rows
  try { records ??= readQueueSince(scope, start, { cwd, onError }) } catch { onError() }
  const hosts = new Map()
  const groups = new Map()
  function hostFor(project, tool, session) {
    const identifier = key(project, tool, session)
    if (!hosts.has(identifier)) hosts.set(identifier, { project, tool, session, legacy: digest(identifier), timeline: [], tasks: new Map(), turns: new Map() })
    return hosts.get(identifier)
  }
  function groupFor(host, id, source) {
    if (!groups.has(id)) {
      const { project, tool, session } = host
      groups.set(id, { project, tool, session, source, rows: [], synced: [], prompts: [], exposed: null, used: null,
        skills: onTask ? new Set() : null, knowledgeIds: new Set(), readIds: new Set() })
    }
    const group = groups.get(id)
    if (group.source !== source || group.session !== host.session || group.project !== host.project || group.tool !== host.tool) group.source = null
    return group
  }
  const boundaries = readBoundaries(scope, cwd, now)
  for (const warning of boundaries.warnings) warnings.add(warning)
  for (const row of boundaries.rows) {
    const host = hostFor(row.project, row.tool, row.session)
    host.timeline.push(row)
    if (!host.tasks.has(row.id)) host.tasks.set(row.id, row)
    if (row.turn) host.turns.set(row.turn, row)
    groupFor(host, row.id, 'native-hook').prompts.push(row)
  }
  let excluded = 0
  for (const row of records ?? []) {
    const ts = time(row)
    if (ts < start) continue
    if (!(ts <= now) || !origin(row, project) || isFixture(row) || row.session.startsWith('anon-') ||
        !validTool(row.tool) || (row.scope != null && row.scope !== scope)) {
      excluded++
      continue
    }
    const host = hostFor(digest(projectOf(row, project)), row.tool, digest(shortSessionId(row.session)))
    const id = taskAt(host, row)
    if (!id) {
      warnings.add('Skipped ambiguous task events.')
      excluded++
      continue
    }
    groupFor(host, id, row.source).rows.push(row)
  }
  const projectHash = project && digest(project)
  for (const row of synced) {
    const ts = time(row)
    if (!(ts >= start && ts <= now) || !projectHash || row.project !== projectHash || row.tool !== 'zcode' ||
        typeof row.session !== 'string' || !/^[a-f0-9]{24}$/.test(row.session) || isFixture(row)) continue
    const host = hostFor(row.project, 'zcode', row.session)
    const id = taskAt(host, row)
    if (!id) {
      warnings.add('Skipped ambiguous task events.')
      excluded++
      continue
    }
    const group = groups.get(id) ?? groupFor(host, id, 'sync')
    group.synced.push(row)
  }
  for (const [id, group] of groups) {
    if (!group.rows.length && !group.synced.length && time(group.prompts.at(-1)) < start) groups.delete(id)
  }
  if (groups.size) evidence(scope, cwd, project, start, now, hosts, groups, warnings)
  let dir
  try { dir = taskDirectory(scope, cwd, 'feedback') } catch { warnings.add('Incomplete manual feedback.') }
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
    const prompt = group.prompts[0]
    const startedAt = prompt?.startedAt ?? new Date([...events, ...group.synced].reduce((at, row) => Math.min(at, time(row)), Infinity)).toISOString()
    const feedback = manualFeedback(dir, id, Date.parse(startedAt), now, warnings)
    tasks.push({
      id, tool: knownTools.has(group.tool) ? group.tool : `custom-${digest(group.tool)}`,
      type: prompt?.type ?? 'default', startedAt, turns: group.prompts.length || null,
      failed: events.some((row) => row.signals.some((signal) => signal?.type === 'S1')),
      ...quality(group, feedback), tokens: reportedTokens(events, warnings),
      exposed: group.exposed, used: group.used,
      purpose: latest(feedback, 'purpose', (v) => typeof v === 'string', 'delivery'),
      maintenanceMinutes: latest(feedback, 'maintenanceMinutes', minutes),
      knowledgeIds: [...group.knowledgeIds].sort(), readIds: [...group.readIds].sort(),
      adoptedIds: [...new Set(feedback.filter((row) => row.proofHash &&
        (group.knowledgeIds.has(row.knowledgeId) || group.readIds.has(row.knowledgeId))).map((row) => row.knowledgeId))].sort(),
      outcome: latest(events, 'outcome', (value) => outcomes.includes(value), 'unknown'),
    })
    onTask?.(tasks.at(-1), group)
  }
  tasks.sort((a, b) => a.id.localeCompare(b.id))
  const tools = [...new Set(tasks.map((task) => task.tool))].sort().map((name) => ({
    tool: name, ...summarize(tasks.filter((task) => task.tool === name)),
  }))
  const note = 'Prompts separate tasks within a host session. Legacy sessions have unknown turns. First pass uses the first explicit verdict and excludes corrected work. Exposure, reading and manual claims do not establish adoption. Execution success does not imply acceptance. Latest explicit acceptance and human minutes are independent. Tokens include cache when reported. Requests count once. Unidentified snapshots use the maximum, except per-turn OpenCode billing. Missing measurements are unknown.'
  return { scope, window, summary: summarize(tasks), tools, tasks, excluded, warnings: [...warnings].sort(), note }
}

export function cmdTasks(flags, args, cwd, build = buildTasks) {
  if (args.length || Object.entries(flags).some(([name, value]) =>
    !['scope', 'days', 'tool', 'model', 'prices', 'locale', 'json'].includes(name) && value !== false && value !== undefined)) {
    die('tasks is read-only and accepts --scope, --days, --tool, --model, --prices and --json', 2)
  }
  if (flags.scope !== undefined && !['project', 'user'].includes(flags.scope)) die('tasks --scope must be project or user', 2)
  const days = Number(flags.days ?? 7)
  if (!Number.isInteger(days) || days < 1 || days > 3650) die('tasks --days must be an integer from 1 to 3650', 2)
  if (flags.tool !== undefined && !validTool(flags.tool)) die('tasks requires an exact --tool identifier', 2)
  if (flags.model !== undefined && (typeof flags.model !== 'string' || !/^[a-z0-9][a-z0-9._:/@+$-]{0,159}$/i.test(flags.model) ||
      /\/\/|\.\./.test(flags.model))) die('tasks requires an exact --model identifier', 2)
  const report = build(resolvedScope(flags, cwd), cwd, { days, tool: flags.tool, model: flags.model, pricesFile: flags.prices })
  if (flags.json) return out(report, true)
  const { scope, summary: s, excluded, warnings, note } = report
  const a = s.acceptance
  const ids = report.tasks.map((task) => `  ${task.id}  ${task.startedAt}  ${task.tool}  ${task.type}`)
  if (chineseText(flags)) return out(report, false, [
    `近 ${days} 天共 ${s.tasks} 个任务，排除 ${excluded} 条记录`,
    `失败 ${s.failedTasks}，明确纠正 ${s.correctedTasks}，曝光 ${s.exposedTasks}，匹配读取 ${s.usedTasks}`,
    `已上报 Token ${s.reportedTokens ?? '未知'}（${s.tokenTasks} 项），人工分钟 ${s.humanMinutes ?? '未知'}（${s.humanMinutesTasks} 项）`,
    `执行成功 ${s.outcomes.success}，部分完成 ${s.outcomes.partial}，失败 ${s.outcomes.failed}，中断 ${s.outcomes.aborted}，未知 ${s.outcomes.unknown}`,
    `明确验收通过 ${a.accepted}，拒绝 ${a.rejected}，未知 ${a.unknown}。执行成功不代表验收通过。`,
    `首次通过 ${s.firstPass.passed}/${s.firstPass.known}，平均轮次 ${s.averageTurns ?? '未知'}（${s.turnTasks} 项），人工反馈 ${s.feedbackTasks} 项`,
    ...ids, ...warnings,
  ].join('\n'))
  const lines = [
    `Tasks (${scope}, last ${days}d)  ${s.tasks} observed, ${excluded} records excluded`,
    `S1 ${s.failedTasks}, explicit S2 ${s.correctedTasks}, exposed ${s.exposedTasks}, used ${s.usedTasks}`,
    `Reported tokens ${s.reportedTokens ?? 'n/a'} (${s.tokenTasks} tasks), human minutes ${s.humanMinutes ?? 'n/a'} (${s.humanMinutesTasks} tasks)`,
    `Execution  ${Object.entries(s.outcomes).map(([name, n]) => `${name} ${n}`).join(', ')}`,
    `Acceptance  ${a.accepted} accepted, ${a.rejected} rejected, ${a.unknown} unknown, coverage ${a.coverage ?? 'n/a'}, rate ${a.rate ?? 'n/a'}`,
    `First pass ${s.firstPass.passed}/${s.firstPass.known}, average turns ${s.averageTurns ?? 'n/a'} (${s.turnTasks} tasks), manual feedback ${s.feedbackTasks} tasks`,
    ...ids, ...warnings, note,
  ]
  out(report, false, lines.join('\n'))
}
