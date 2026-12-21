import fs from 'node:fs'
import { BUILTIN_ADAPTERS, KNOWN_EXTERNAL } from './adapters.mjs'
import { die, loadConfig, out, resolvedScope } from './cli-core.mjs'
import { explicitTaskKey, readBoundaries, readTaskLog, taskDirectory, taskFile, taskKeyFromDigest, turnDigest } from './boundaries.mjs'
import { attachDecisions } from './decisions.mjs'
import { readSynced } from './sync.mjs'
import { readTestResult } from './test-results.mjs'
import { exposureWindow, versionedId } from './exposure-key.mjs'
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
const displayTool = (tool) => knownTools.has(tool) ? tool : `custom-${digest(tool)}`
const hostSource = (tool) => ['opencode', 'deepseek-harness'].includes(tool) ? 'plugin' : 'native-hook'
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
    // 同毫秒可有多轮。新插件显式标记逐轮增量，旧版 OpenCode 账单仍按时间去重。
    const legacyTurn = bill && row.tool === 'opencode' && row.source === 'plugin'
    if (id == null && row.usageKind !== 'turn' && !legacyTurn) {
      snapshot = Math.max(snapshot ?? 0, count)
      continue
    }
    const request = id != null ? `request:${id}` : row.usageKind === 'turn' ? Symbol() : `turn:${time(row)}`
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

function linkedTask(host, row) {
  const task = row.taskId ?? row.task_id
  const turn = row.turnId ?? row.turn_id
  if (row.taskHash != null) return host.tasks.get(taskKeyFromDigest(host, row.taskHash))
  if (task != null) return host.tasks.get(task) ?? host.tasks.get(explicitTaskKey(host, task))
  return host.turns.get(turn == null ? row.turn : turnDigest(turn))
}

// 同一会话可多次切回早先的任务。显式关联优先，其余记录落在最近一次提示的时间区间内。
function taskAt(host, row) {
  if (row.taskId === null) return null
  const ts = time(row)
  // 损坏的日志缺少可用边界时，不得将整个会话合并为一项旧任务。
  if (host.incomplete && !host.timeline.length) return null
  // DSH 中途开启召回时，首个提示之前的交付仍按原任务或轮次独立归属。
  if (host.tool === 'deepseek-harness' && (!host.timeline.length || ts < time(host.timeline[0]))) {
    if (row.taskHash != null) return taskKeyFromDigest(host, row.taskHash)
    if (row.task_id != null || row.taskId != null) return explicitTaskKey(host, row.task_id ?? row.taskId)
    const turn = row.turn ?? turnDigest(row.turn_id ?? row.turnId)
    if (turn != null) return typeof turn === 'string' && /^[a-f0-9]{24}$/.test(turn) ? digest(JSON.stringify([host.legacy, 'turn', turn])) : null
  }
  if (!host.timeline.length) return host.legacy
  if (host.incomplete && !(ts >= time(host.timeline[0]))) return null
  const linked = linkedTask(host, row)
  if (linked) return time(linked) <= ts ? linked.id : null
  // 截断后末段的结束时间未知，只有两条完整边界之间的事件才能按时间归属。
  if (host.incomplete && ts >= time(host.timeline.at(-1))) return null
  // 明确指向未知任务的记录不能借时间落到另一项任务上。同步用量的轮次可独立于提示轮次。
  if (row.taskId != null || row.task_id != null || row.taskHash != null) return null
  if (row.kind && (row.turn != null || row.turnId != null || row.turn_id != null)) return null
  const index = host.timeline.findLastIndex((item) => time(item) <= ts)
  if (index < 0) return host.legacy
  const last = host.timeline[index]
  for (let i = index - 1; i >= 0 && last.ts === host.timeline[i].ts; i--) {
    if (last.id !== host.timeline[i].id) return null
  }
  return last.id
}

function sessionSnapshot(host, row) {
  // 截断后即使只剩一项已知任务，也不能把整份转录的累计值归给它。
  if (!host || host.tasks.size < (host.incomplete ? 1 : 2) || row.source !== 'native-hook') return false
  // Codex 的 SessionEnd 读取整份转录，附带的末轮 ID 也不能定位累计用量和失败。
  if (row.tool === 'codex') return row.event === 'SessionEnd' || (!row.event && !row.requestId && !row.billing)
  if (row.tool !== 'claude-code') return false
  if (row.event === 'SessionEnd' || row.claude) return true
  // 早期记录未写事件名，只有带会话计数且没有直接关联的记录才视作快照。
  return !row.event && !linkedTask(host, row) && (row.billing || row.tokens?.in || row.tokens?.out || row.signals.some(isExplicitCorrection))
}

// Claude 的结束事件覆盖完整会话。消息时间、显式任务或轮次才可将分项归回某个任务。
function messageTask(host, part, end) {
  if (!part || typeof part !== 'object') return null
  const ts = time(part)
  if (part.ts != null && !(ts <= end)) return null
  const task = part.task && host.tasks.get(taskKeyFromDigest(host, part.task))
  const turn = part.turn && host.turns.get(part.turn)
  if (part.task && !task || part.turn && !turn || task && turn && task.id !== turn.id) return null
  const linked = task ?? turn
  if (linked) return time(linked) <= (part.ts == null ? end : ts) ? linked.id : null
  const id = taskAt(host, part)
  return host.tasks.has(id) ? id : null
}

// 同模型逐项核对缓存和普通计数。多模型没有合并账单，只能核对未含缓存的原始输入、输出。
function consistentUsage(row, parts) {
  if (!Array.isArray(parts) || !parts.length || parts.some((p) => typeof p?.requestId !== 'string' || !p.requestId.trim()) ||
      new Set(parts.map((p) => p.requestId)).size !== parts.length) return false
  const bill = billingOf(row.billing)
  if (!bill) {
    return ['in', 'out'].every((k) => parts.every((p) => Number.isSafeInteger(p.tokens?.[k]) && p.tokens[k] >= 0) &&
      parts.reduce((sum, p) => sum + p.tokens[k], 0) === row.tokens?.[k])
  }
  const bills = parts.map((p) => billingOf(p.billing))
  return bills.every((p) => p?.model === bill.model && p.provider === bill.provider) &&
    ['input', 'cacheRead', 'cacheWrite', 'output'].every((k) => bills.reduce((sum, p) => sum + p[k], 0) === bill[k])
}

function distributeSession(host, groups, start, warnings) {
  const rows = host.snapshots
  const targets = [...host.tasks.keys()].map((id) => groups.get(id))
  const prompts = host.timeline.filter((p) => p.correction).length
  const failed = host.tool === 'codex' && rows.some((row) => row.signals.some((s) => s?.type === 'S1'))
  let corrections = 0
  let matched = new Map()
  const requests = new Map()
  let unresolved = false
  let sessionTokens = null
  for (const row of rows) {
    // 顶层验收只有显式关联时才归入任务，不能沿用整份转录的计费或信号。
    const linked = linkedTask(host, row)
    if (linked && time(linked) <= time(row) && (typeof row.accepted === 'boolean' || minutes(row.humanMinutes))) {
      const { ts, accepted, humanMinutes } = row
      groups.get(linked.id).rows.push({ ts, accepted, humanMinutes, signals: [] })
    }
    const count = row.signals.reduce((n, s) => isExplicitCorrection(s) ? Math.max(n, s.categories.explicit) : n, 0)
    if (count > corrections) {
      corrections = count
      matched = new Map()
      const parts = row.claude?.corrections
      if (Array.isArray(parts) && parts.length === count) for (const part of parts) {
        const id = messageTask(host, part, time(row))
        if (!id) continue
        if (!matched.has(id)) matched.set(id, [])
        matched.get(id).push(part)
      }
    }
    const total = reportedTokens([row], warnings)
    if (total === null) continue
    const usage = row.claude?.usage
    const consistent = consistentUsage(row, usage)
    const measured = consistent ? reportedTokens(usage, warnings) : null
    sessionTokens = Math.max(sessionTokens ?? 0, measured ?? total)
    if (measured === null) {
      unresolved = true
      continue
    }
    for (const part of usage) {
      const id = messageTask(host, part, time(row))
      const prior = requests.get(part.requestId)
      if (!id || (prior && (prior.id !== id || reportedTokens([prior.part, part], warnings) === null))) unresolved = true
      requests.set(part.requestId, { part, id })
    }
  }
  // 提示已覆盖全量纠正时，不能再用可能有时钟偏差的转录把它记到别的任务。
  let located = prompts
  if (corrections > prompts) {
    for (const [id, parts] of matched) {
      const group = groups.get(id)
      located += Math.max(0, parts.length - group.prompts.filter((p) => p.correction).length)
    }
    if (located <= corrections) {
      for (const [id, parts] of matched) groups.get(id).claudeCorrections = parts
    } else located = prompts
  }
  for (const group of targets) {
    group.claudeUsage = []
    group.unassignedTokens = unresolved
    group.unassignedCorrections = located < corrections
    group.unassignedFailure = failed
  }
  if (!unresolved) for (const { id, part } of requests.values()) {
    if (part.ts === null || time(part) >= start) groups.get(id).claudeUsage.push(part)
  }
  if (!unresolved && located >= corrections && !failed) return null
  return { id: host.legacy, tool: host.tool, tokens: unresolved ? sessionTokens : null,
    corrections: located < corrections ? corrections : null, ...(failed && { failed }), reason: 'insufficient-message-evidence' }
}

function evidence(scope, cwd, project, start, now, hosts, groups, warnings, evidenceRows) {
  const bySession = new Map()
  for (const host of hosts.values()) {
    if (!bySession.has(host.session)) bySession.set(host.session, [])
    bySession.get(host.session).push(host)
  }
  for (const event of evidenceRows?.exposures ?? exposureWindow(scope, cwd, start, now, warnings)) {
    if (isFixture(event) || (event.scope != null && event.scope !== scope)) continue
    const host = hosts.get(key(event.project, event.tool, event.session))
    const group = host && groups.get(taskAt(host, event))
    if (group?.source !== hostSource(event.tool) || !event.items.length) continue
    group.exposed = true
    if (!group.prompts.length) continue
    if (evidenceRows) (group.exposures ??= []).push(event)
    for (const item of event.items) {
      group.knowledgeIds.add(item.knowledgeId)
      group.knowledgeSources[item.knowledgeId] = item.scope ?? scope
    }
  }
  // 老版 usage 可能没有工具名。必须先排除歧义，再应用报表筛选条件。
  for (const read of evidenceRows?.reads ?? readUsage(scope, { cwd, onError: () => warnings.add('Incomplete usage history.') })) {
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
      if (group.prompts.length && versionedId.test(id)) {
        group.readIds.add(id)
        if (evidenceRows) (group.reads ??= []).push({ id, ts })
      }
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

function manualFeedback(dir, id, now, warnings) {
  try {
    const rows = readTaskLog(taskFile(dir, id))
    if (rows.every((row) => validFeedback(row) && Number.isFinite(time(row)) && new Date(time(row)).toISOString() === row.ts &&
        Object.keys(row).every((key) => ['ts', 'status', 'source', 'evidence', 'minutes', 'knowledgeId', 'purpose', 'maintenanceMinutes', 'proofHash'].includes(key)))) {
      return rows.filter((row) => time(row) <= now).sort((a, b) => time(a) - time(b))
    }
  } catch { /* 损坏的证据不参与验收。 */ }
  warnings.add('Incomplete manual feedback.')
  return []
}

export { quality as taskQuality }

function quality(group, feedback, correctionEvents) {
  const events = [...group.rows, ...feedback.map(({ ts, status, minutes }) => ({
    ts, accepted: status === 'corrected' ? null : status === 'accepted', humanMinutes: minutes,
  }))]
  const verdict = (value) => typeof value === 'boolean'
  const reviews = feedback.filter((row) => row.status === 'corrected')
  const prompts = group.prompts.filter((row) => row.correction)
  const startedAt = group.prompts.length ? Date.parse(group.prompts[0].startedAt) : -Infinity
  let lastCorrection = -Infinity
  function recordCorrection(ts, knowledgeId = null) {
    lastCorrection = Math.max(lastCorrection, ts)
    correctionEvents?.push({ ts, knowledgeId, corrected: true })
  }
  for (const row of reviews) recordCorrection(time(row), row.knowledgeId)
  // 同轮提示和逐轮信号只认一次纠正。重送的入队时间不能撤销之后的复验。
  const byTurn = new Map()
  for (const row of prompts) {
    if (row.turn) byTurn.set(row.turn, time(row))
    else recordCorrection(time(row))
  }
  // 提示、转录累计快照、手工报告可能描述同一次纠正，只计有证据的下界。
  let corrections = Math.max(prompts.length, reviews.length, group.claudeCorrections?.length ?? 0)
  // 只采用原消息时间。重复的 Stop 或 SessionEnd 不能用快照时间撤销复验。
  function considerMessages(parts, end) {
    if (!Array.isArray(parts) || parts.length <= prompts.length) return
    for (const part of parts) {
      const at = time(part)
      if (at <= end && at >= startedAt) recordCorrection(at)
    }
  }
  considerMessages(group.claudeCorrections, Infinity)
  for (const row of group.rows) {
    for (const signal of row.signals) if (isExplicitCorrection(signal)) {
      corrections = Math.max(corrections, signal.categories.explicit)
      if (row.claude?.corrections?.length === signal.categories.explicit) considerMessages(row.claude.corrections, time(row))
      // 已有提示纠正后仍可能出现新一轮纠正。逐轮信号不依赖宿主是否同时上报用量。
      const direct = row.event === 'UserPromptSubmit' || (!row.event && (row.usageKind === 'turn' ||
        (row.tool === 'deepseek-harness' && row.source === 'plugin') ||
        (row.tool === 'zcode' && row.source === 'native-hook' && row.outcome === 'partial')))
      if (!direct) continue
      const turn = row.turn ?? turnDigest(row.turnId ?? row.turn_id)
      if (turn) byTurn.set(turn, Math.min(byTurn.get(turn) ?? Infinity, time(row)))
      else recordCorrection(time(row))
    }
  }
  for (const ts of byTurn.values()) recordCorrection(ts)
  corrections = Math.max(corrections, byTurn.size)
  const accepted = latest(events.filter((row) => time(row) > lastCorrection), 'accepted', verdict)
  const first = events.reduce((at, row) => verdict(row.accepted) ? Math.min(at, time(row)) : at, Infinity)
  if (!corrections && group.unassignedCorrections) corrections = null
  const initial = latest(events.filter((row) => time(row) === first), 'accepted', verdict)
  const firstPass = corrections || initial === false ? false : corrections === null ? null : initial
  return { accepted, firstPass, corrections, corrected: corrections === null ? null : corrections > 0,
    lastCorrectionAt: Number.isFinite(lastCorrection) ? new Date(lastCorrection).toISOString() : null,
    humanMinutes: latest(events, 'humanMinutes', minutes), feedback }
}

// DSH 同一任务可能先有独立交付，稍后才首次记录提示，早期验收仍有效。
function taskStart(group, events, previous = Infinity) {
  const prompt = group.prompts?.[0]?.startedAt
  if (prompt && group.tool !== 'deepseek-harness') return prompt
  const first = events.reduce((at, row) => Math.min(at, time(row)), previous)
  return new Date(Math.min(first, prompt ? Date.parse(prompt) : Infinity)).toISOString()
}

// 补录验收按反馈时间入窗。旧会话可能只有队列或同步记录，只读取它的身份，不并入用量。
function feedbackWindow(scope, cwd, dir, groups, { start, now, tool, model, project, records, synced, hostFor, warnings }) {
  const entries = []
  const pending = new Map()
  const history = new Map()
  try {
    if (dir && fs.existsSync(dir)) for (const name of fs.readdirSync(dir)) {
      if (!/^[a-f0-9]{24}\.jsonl$/.test(name)) continue
      const id = name.slice(0, -6)
      const historyRows = manualFeedback(dir, id, now, warnings)
      const group = groups.get(id)
      if (group) group.feedback = historyRows
      const feedback = historyRows.filter((row) => time(row) >= start)
      if (feedback.length) pending.set(id, feedback)
    }
  } catch { warnings.add('Incomplete manual feedback.') }
  const retention = loadConfig(cwd).QUEUE_RETENTION_DAYS
  const since = now - retention * 86400000
  if (since < start && [...pending.keys()].some((id) => !groups.has(id) || model)) {
    function remember(row, root, session, source) {
      const host = hostFor(root, row.tool, session)
      function rememberTask(id, name) {
        if (!pending.has(id)) return
        if (!history.has(id)) history.set(id, { tool: row.tool, source, startedAt: time(row), models: new Set() })
        const task = history.get(id)
        if (task.source !== source && source !== 'sync') task.source = null
        task.startedAt = Math.min(task.startedAt, time(row))
        if (name) task.models.add(name)
      }
      if (sessionSnapshot(host, row)) {
        const parts = row.claude?.usage
        if (consistentUsage(row, parts)) for (const part of parts) {
          rememberTask(messageTask(host, part, time(row)), billingOf(part.billing)?.model)
        }
      } else {
        rememberTask(taskAt(host, row), source === 'sync' ? row.model : billingOf(row.billing)?.model)
      }
    }
    const onError = () => warnings.add('Incomplete host queue.')
    try {
      for (const row of [...records, ...readQueueSince(scope, since, { cwd, onError })]) {
        if (!(time(row) >= since && time(row) < start) || !origin(row, project) || isFixture(row) || row.session.startsWith('anon-') ||
            !validTool(row.tool) || (row.scope != null && row.scope !== scope)) continue
        remember(row, digest(projectOf(row, project)), digest(shortSessionId(row.session)), row.source)
      }
    } catch { onError() }
    const previous = readSynced(scope, cwd, { now, days: retention })
    for (const warning of previous.warnings) warnings.add(warning)
    for (const row of [...synced, ...previous.rows]) {
      if (project && row.project === digest(project) && row.tool === 'zcode' && !isFixture(row) && time(row) >= since && time(row) < start) {
        remember(row, row.project, row.session, 'sync')
      }
    }
  }
  for (const [taskId, feedback] of pending) {
    const previous = history.get(taskId)
    const group = groups.get(taskId) ?? previous
    if (!group?.source || (tool && group.tool !== tool)) continue
    const prompt = group.prompts?.[0]
    const events = [...(group.rows ?? []), ...(group.synced ?? []), ...(group.claudeUsage ?? [])]
    if (model) {
      const models = new Set(previous?.models)
      for (const event of events) {
        const name = event.model ?? billingOf(event.billing)?.model
        if (name) models.add(name)
      }
      if (models.size !== 1 || !models.has(model)) continue
    }
    const startedAt = taskStart(group, events, previous?.startedAt)
    const historical = !events.length && (!prompt || time(group.prompts.at(-1)) < start)
    for (const row of feedback) if (time(row) >= Date.parse(startedAt)) {
      entries.push({ taskId, tool: displayTool(group.tool), type: prompt?.type ?? 'default', startedAt, historical, ...row })
    }
  }
  entries.sort((a, b) => a.ts.localeCompare(b.ts) || a.taskId.localeCompare(b.taskId))
  const unique = (rows) => new Set(rows.map((r) => r.taskId)).size
  const count = (status) => entries.filter((r) => r.status === status).length
  return { entries, summary: { events: entries.length, tasks: unique(entries), historicalTasks: unique(entries.filter((r) => r.historical)),
    accepted: count('accepted'), rejected: count('rejected'), corrected: count('corrected') } }
}

export function buildTasks(scope, cwd, { days = 7, now = Date.now(), rows, synced = [], tool, model, feedbackModel = model, onTask, evidenceRows, onlyProject } = {}) {
  const start = now - days * 86400000
  const window = { days, start: new Date(start).toISOString(), end: new Date(now).toISOString() }
  const warnings = new Set()
  const project = scope === 'project' ? discoverProjectRoot(cwd) : null
  const onError = () => warnings.add('Incomplete host queue.')
  let records = rows
  try { records ??= readQueueSince(scope, start, { cwd, onError }) } catch { onError() }
  const hosts = new Map()
  const groups = new Map()
  const boundaries = readBoundaries(scope, cwd, now)
  function hostFor(project, tool, session) {
    const identifier = key(project, tool, session)
    if (!hosts.has(identifier)) {
      const legacy = digest(identifier)
      hosts.set(identifier, { project, tool, session, legacy, incomplete: boundaries.incomplete.has(legacy),
        timeline: [], tasks: new Map(), turns: new Map() })
    }
    return hosts.get(identifier)
  }
  function groupFor(host, id, source) {
    if (!groups.has(id)) {
      const { project, tool, session } = host
      groups.set(id, { project, tool, session, source, rows: [], synced: [], prompts: [], exposed: null, used: null,
        skills: onTask ? new Set() : null, knowledgeIds: new Set(), knowledgeSources: {}, readIds: new Set() })
    }
    const group = groups.get(id)
    if (group.source !== source || group.session !== host.session || group.project !== host.project || group.tool !== host.tool) group.source = null
    return group
  }
  for (const warning of boundaries.warnings) warnings.add(warning)
  // 用户库验收只归并目标项目。先校验日志，损坏的历史仍阻止写入。
  for (const row of boundaries.rows) {
    if (onlyProject && row.project !== onlyProject) continue
    const host = hostFor(row.project, row.tool, row.session)
    host.timeline.push(row)
    if (!host.tasks.has(row.id)) host.tasks.set(row.id, row)
    if (row.turn) host.turns.set(row.turn, row)
    groupFor(host, row.id, hostSource(row.tool)).prompts.push(row)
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
    const root = digest(projectOf(row, project))
    if (onlyProject && root !== onlyProject) continue
    const host = hostFor(root, row.tool, digest(shortSessionId(row.session)))
    if (sessionSnapshot(host, row)) {
      host.snapshots ??= []
      host.snapshots.push(row)
      continue
    }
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
  const sessionUsage = []
  for (const host of hosts.values()) {
    if (!host.snapshots || (tool && host.tool !== tool)) continue
    const usage = distributeSession(host, groups, start, warnings)
    if (usage && (!feedbackModel || host.snapshots.every((row) => billingOf(row.billing)?.model === feedbackModel))) sessionUsage.push(usage)
  }
  sessionUsage.sort((a, b) => a.id.localeCompare(b.id))
  let dir, tests
  try { dir = taskDirectory(scope, cwd, 'feedback') } catch { warnings.add('Incomplete manual feedback.') }
  try { tests = taskDirectory(scope, cwd, 'test-results') } catch { warnings.add('Incomplete technical test results.') }
  const periodFeedback = feedbackWindow(scope, cwd, dir, groups, { start, now, tool, model: feedbackModel, project,
    records: records ?? [], synced, hostFor, warnings })
  for (const [id, group] of groups) {
    if (!group.rows.length && !group.synced.length && !group.claudeUsage?.length && time(group.prompts.at(-1)) < start) groups.delete(id)
  }
  if (groups.size) evidence(scope, cwd, project, start, now, hosts, groups, warnings, evidenceRows)
  attachDecisions(scope, cwd, groups, start, now, warnings)
  const tasks = []
  for (const [id, group] of groups) {
    if (tool && group.tool !== tool) continue
    if (!group.source) {
      warnings.add('Skipped tasks with conflicting host sources.')
      excluded += group.rows.length
      continue
    }
    const events = group.rows
    const measurements = group.claudeUsage ? [...events, ...group.claudeUsage] : events
    if (model) {
      const models = new Set(measurements.map((row) => billingOf(row.billing)?.model).filter(Boolean))
      if (!models.has(model)) continue
      if (models.size > 1) {
        warnings.add('Excluded multi-model tasks from the model filter.')
        excluded += events.length
        continue
      }
    }
    const prompt = group.prompts[0]
    const startedAt = taskStart(group, [...events, ...group.synced])
    const feedback = (group.feedback ?? []).filter((row) => time(row) >= Date.parse(startedAt))
    const tokens = group.unassignedTokens ? null : reportedTokens(measurements, warnings)
    if (group.exposures) group.correctionEvents = []
    const verdict = quality(group, feedback, group.correctionEvents)
    let testResult = null
    try { testResult = readTestResult(tests, id, now) } catch { warnings.add('Incomplete technical test results.') }
    tasks.push({
      id, tool: displayTool(group.tool), testResult,
      type: prompt?.type ?? 'default', startedAt, turns: group.prompts.length || null,
      failed: events.some((row) => row.signals.some((signal) => signal?.type === 'S1')) || (group.unassignedFailure ? null : false),
      ...verdict, tokens,
      attribution: { tokens: group.unassignedTokens ? 'session' : tokens === null ? 'unknown' : 'task',
        corrections: verdict.corrected === null ? 'session' : 'task' },
      exposed: group.exposed, used: group.used, recall: group.recall ?? null, knowledgeSources: group.knowledgeSources,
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
  const note = 'Prompts separate tasks within a host session. Legacy sessions have unknown turns. First pass uses the first explicit verdict and excludes corrected work. Exposure, reading and manual claims do not establish adoption. Execution success does not imply acceptance. Latest explicit acceptance and human minutes are independent. Tokens include cache when reported. Requests count once. Unidentified snapshots use the maximum. Explicit per-turn usage and legacy OpenCode bills accumulate. Missing measurements are unknown.'
  return { scope, window, summary: summarize(tasks), tools, tasks, periodFeedback, sessionUsage, excluded, warnings: [...warnings].sort(), note }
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
  const { scope, summary: s, excluded, warnings, note, sessionUsage } = report
  const feedback = report.periodFeedback.summary
  const a = s.acceptance
  const ids = report.tasks.map((task) => `  ${task.id}  ${task.startedAt}  ${task.tool}  ${task.type}`)
  if (chineseText(flags)) return out(report, false, [
    `近 ${days} 天共 ${s.tasks} 个任务，排除 ${excluded} 条记录`,
    `失败 ${s.failedTasks}，明确纠正 ${s.correctedTasks}，曝光 ${s.exposedTasks}，匹配读取 ${s.usedTasks}`,
    `已上报 Token ${s.reportedTokens ?? '未知'}（${s.tokenTasks} 项），人工分钟 ${s.humanMinutes ?? '未知'}（${s.humanMinutesTasks} 项）`,
    `执行成功 ${s.outcomes.success}，部分完成 ${s.outcomes.partial}，失败 ${s.outcomes.failed}，中断 ${s.outcomes.aborted}，未知 ${s.outcomes.unknown}`,
    `明确验收通过 ${a.accepted}，拒绝 ${a.rejected}，未知 ${a.unknown}。执行成功不代表验收通过。`,
    `首次通过 ${s.firstPass.passed}/${s.firstPass.known}，平均轮次 ${s.averageTurns ?? '未知'}（${s.turnTasks} 项），人工反馈 ${s.feedbackTasks} 项`,
    `本期人工反馈 ${feedback.events} 条，涉及 ${feedback.tasks} 项任务，其中历史任务 ${feedback.historicalTasks} 项`,
    ...sessionUsage.map((r) => `仅可归属会话 ${r.id}  ${[r.tokens != null && `Token ${r.tokens}`, r.corrections != null && `纠正 ${r.corrections} 次`, r.failed && '发生失败'].filter(Boolean).join('，')}`),
    ...ids, ...warnings.map((w) => w.startsWith('ZCode usage is missing') ? 'ZCode 同步明细未覆盖全部用量，请按报告窗口重新同步。' : w),
  ].join('\n'))
  const lines = [
    `Tasks (${scope}, last ${days}d)  ${s.tasks} observed, ${excluded} records excluded`,
    `S1 ${s.failedTasks}, explicit S2 ${s.correctedTasks}, exposed ${s.exposedTasks}, used ${s.usedTasks}`,
    `Reported tokens ${s.reportedTokens ?? 'n/a'} (${s.tokenTasks} tasks), human minutes ${s.humanMinutes ?? 'n/a'} (${s.humanMinutesTasks} tasks)`,
    `Execution  ${Object.entries(s.outcomes).map(([name, n]) => `${name} ${n}`).join(', ')}`,
    `Acceptance  ${a.accepted} accepted, ${a.rejected} rejected, ${a.unknown} unknown, coverage ${a.coverage ?? 'n/a'}, rate ${a.rate ?? 'n/a'}`,
    `First pass ${s.firstPass.passed}/${s.firstPass.known}, average turns ${s.averageTurns ?? 'n/a'} (${s.turnTasks} tasks), manual feedback ${s.feedbackTasks} tasks`,
    `Manual feedback in this period  ${feedback.events} events for ${feedback.tasks} tasks, including ${feedback.historicalTasks} earlier tasks`,
    ...sessionUsage.map((r) => `Session only ${r.id}  ${[r.tokens != null && `${r.tokens} tokens`, r.corrections != null && `${r.corrections} corrections`, r.failed && 'failure observed'].filter(Boolean).join(', ')}`),
    ...ids, ...warnings, note,
  ]
  out(report, false, lines.join('\n'))
}
