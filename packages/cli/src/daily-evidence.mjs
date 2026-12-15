import { fingerprintsFor } from './observations.mjs'
import { buildRecurrence, readRecurrenceSnapshot } from './recurrence.mjs'
import { efficiencyScore } from './score.mjs'
import { buildStale } from './stale.mjs'
import { buildMeasuredTasks } from './usage-tasks.mjs'
import { isFixture } from './lifecycle.mjs'
import { PROPOSAL_ID } from './validate.mjs'

const day = 86400000
const round = (n) => Number(n.toPrecision(12))
const sum = (rows, field) => rows.length && rows.every((r) => Number.isFinite(r[field]))
  ? round(rows.reduce((n, r) => n + r[field], 0)) : null

// 计价基础相同且所有尝试可核对时，才给出含维护和编排的单位交付成本。
export function accounting(tasks, cost) {
  const delivery = tasks.filter((t) => t.purpose === 'delivery')
  const accepted = delivery.filter((t) => t.accepted === true).length
  const missing = delivery.filter((t) => t.accepted === null).length
  const reflection = cost.usage?.reflection
  const purposes = ['delivery', 'maintenance', 'experiment'].map((purpose) => {
    const rows = tasks.filter((t) => t.purpose === purpose)
    const currencies = new Set(rows.map((t) => t.currency).filter(Boolean))
    const extra = purpose === 'maintenance' && reflection?.attempts ? reflection : null
    for (const charge of extra?.costs ?? []) currencies.add(charge.currency)
    const costs = [...currencies].sort().map((currency) => {
      const subset = rows.filter((t) => t.currency === currency)
      const charge = extra?.costs.find((r) => r.currency === currency)
      const base = subset.length ? sum(subset, 'amount') : 0
      return { currency, tasks: subset.length, amount: base === null ? null : round(base + (charge?.amount ?? 0)) }
    })
    const tokens = rows.length ? sum(rows, 'tokens') : 0
    return { purpose, tasks: rows.length, ...(extra && { reflection: extra }), priced: rows.filter((t) => t.amount !== null).length, costs,
      tokens: extra ? (tokens === null || extra.tokens === null ? null : tokens + extra.tokens) : sum(rows, 'tokens'),
      humanMinutes: sum(rows, 'humanMinutes'), maintenanceMinutes: sum(rows, 'maintenanceMinutes') }
  })
  const [money] = cost.subtotals
  const taskAmount = tasks.length ? sum(tasks, 'amount') : 0
  const total = taskAmount === null ? null : round(taskAmount + (reflection?.costs[0]?.amount ?? 0))
  const complete = total !== null && !reflection?.incomplete && cost.subtotals.length === 1 && !cost.coverage.unpriced &&
    round(money.amount) === total && tasks.every((t) => t.currency === money.currency && t.purpose)
  return { basis: cost.basis, purposes, acceptedDeliveries: accepted, unknownDeliveries: missing,
    currency: complete ? money.currency : null, total: complete ? total : null,
    perAcceptedDelivery: complete && accepted && !missing ? round(total / accepted) : null,
    humanMinutes: sum(tasks, 'humanMinutes'), maintenanceMinutes: sum(tasks, 'maintenanceMinutes'),
    note: 'All observed attempts, including overhead, divided by explicitly accepted delivery tasks. Time is separate. Missing measurements remain unknown.' }
}

// 复发只比较同一项目、宿主、来源和版本的后续独立会话。缺少可比指纹时保留未知。
export function adoption(tasks, groups, storeScope) {
  const versions = new Map()
  for (const task of tasks) {
    const group = groups.get(task.id)
    const source = JSON.stringify([group.project, group.tool, group.source])
    const events = group.rows.map((row) => ({ time: Date.parse(row.ts), refs: fingerprintsFor(row, source).map((f) => f.hash),
      observed: row.outcome === 'success' || row.signals.length > 0 }))
    for (const id of new Set([...task.knowledgeIds, ...task.readIds, ...task.adoptedIds])) {
      const scope = task.knowledgeSources?.[id] ?? storeScope
      const key = JSON.stringify([scope, id])
      if (!versions.has(key)) versions.set(key, { scope, knowledgeId: id, rows: [] })
      const proof = task.feedback.find((row) => row.knowledgeId === id && row.proofHash)
      versions.get(key).rows.push({ task, source, session: group.session, events, at: proof ? Date.parse(proof.ts) : null })
    }
  }
  return [...versions.values()].map(({ scope, knowledgeId, rows }) => {
    const proofs = rows.filter((r) => r.at !== null && r.task.adoptedIds.includes(knowledgeId))
    const accepted = proofs.filter((r) => r.task.accepted === true)
    const observed = new Set()
    const matched = new Set()
    for (const prior of accepted) {
      const refs = new Set(prior.events.filter((e) => e.time <= prior.at).flatMap((e) => e.refs))
      if (!refs.size) continue
      for (const next of rows) {
        if (next.source !== prior.source || next.session === prior.session || Date.parse(next.task.startedAt) <= prior.at) continue
        const key = JSON.stringify([next.source, next.session])
        for (const event of next.events) {
          if (!event.observed || event.time <= prior.at) continue
          observed.add(key)
          if (event.refs.some((ref) => refs.has(ref))) matched.add(key)
        }
      }
    }
    return { scope, knowledgeId, exposed: rows.filter((r) => r.task.knowledgeIds.includes(knowledgeId)).length,
      read: rows.filter((r) => r.task.readIds.includes(knowledgeId)).length, adopted: proofs.length, accepted: accepted.length,
      followUpSessions: observed.size, recurringSessions: matched.size, recurrenceRate: observed.size ? matched.size / observed.size : null }
  }).sort((a, b) => b.recurringSessions - a.recurringSessions || b.adopted - a.adopted || a.knowledgeId.localeCompare(b.knowledgeId))
}

export function priorityItems(scope, cwd, now, suggestions, adoptionRows) {
  const extra = []
  for (const row of adoptionRows) {
    if (row.recurringSessions) extra.push({ kind: 'adoption', action: 'check-recurrence', id: row.knowledgeId,
      evidence: { matched: row.recurringSessions, sessions: row.followUpSessions }, why: `The same fingerprint recurred in ${row.recurringSessions} of ${row.followUpSessions} later sessions.` })
  }
  for (const item of buildStale(scope, cwd, { now, days: 30 }).items) {
    if (item.reasons.includes('expired')) extra.push({ kind: 'stale', action: 'review-expiry', id: item.knowledgeId,
      evidence: { reasons: item.reasons }, why: 'The validity period ended. Check whether the rule still applies.' })
  }
  const urgent = new Set(['review-quality', 'review-conflict', 'check-acceptance', 'check-recurrence'])
  const all = [...suggestions.filter((s) => urgent.has(s.action)), ...extra, ...suggestions.filter((s) => !urgent.has(s.action))]
  const unique = new Map()
  for (const item of all) {
    const key = JSON.stringify([item.action, item.id])
    if (!unique.has(key)) unique.set(key, item)
    if (unique.size === 3) break
  }
  return [...unique.values()]
}

export function scoreWindow(scope, cwd, current, { days, now, pricesFile, basis }) {
  const previousEnd = now - days * day - 1
  const snapshot = readRecurrenceSnapshot(scope, cwd)
  // 当前窗口的正常记录不属于上期，不能让它们触发上期的未来时间拒绝。
  const rows = snapshot.rows.filter((row) => Date.parse(row.ts) <= previousEnd)
  const previous = buildMeasuredTasks(scope, cwd, { days, now: previousEnd, pricesFile, rows })
  const proposals = snapshot.history.merged.filter((p) => PROPOSAL_ID.test(p.id) && !isFixture(p) &&
    Date.parse(p.appliedAt) > now - days * 2 * day && Date.parse(p.appliedAt) <= now)
  const samples = (end) => proposals.filter((p) => Date.parse(p.appliedAt) <= end).map((p) => {
    try { return buildRecurrence(scope, cwd, p.id, { ...snapshot, days: days * 2, now: end }) }
    catch { return { proposalId: p.id, status: 'insufficient-data' } }
  })
  const result = efficiencyScore(current.tasks, previous.tasks, { days, basis,
    reflection: current.summary.reflectionUsage, previousReflection: previous.summary.reflectionUsage,
    recurrence: samples(now), previousRecurrence: samples(previousEnd) })
  if (snapshot.queueIncomplete || snapshot.history.incomplete || current.excluded || previous.excluded || current.warnings.length || previous.warnings.length) {
    result.coverage.pending.push('history')
    result.coverage.ready = false
    result.score = null
    result.status = 'insufficient-data'
    result.warnings.push('存在不完整的观测记录，请先核对覆盖率。')
  }
  return result
}
