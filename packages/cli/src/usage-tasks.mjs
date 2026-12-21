import { buildCost, loadPrices, quoteUnits, syncWarning } from './cost.mjs'
import { billingOf } from './record.mjs'
import { readQueueSince } from './store.mjs'
import { readSynced } from './sync.mjs'
import { buildTasks } from './tasks.mjs'
import { summarize } from './task-summary.mjs'

function sum(rows, key) {
  if (!rows.length || rows.some((row) => !Number.isSafeInteger(row[key]))) return null
  const total = rows.reduce((n, row) => n + row[key], 0)
  return Number.isSafeInteger(total) ? total : null
}

function toolCount(rows, field) {
  const turns = new Map()
  for (const row of rows) {
    const id = row.turn ? `${row.child}:${row.turn}` : row.requestId
    if (!turns.has(id)) turns.set(id, [])
    turns.get(id).push(row)
  }
  const parts = []
  for (const requests of turns.values()) {
    const totals = requests.filter((r) => r.turnTotals)
    const key = field === 'toolErrors' ? 'errors' : 'calls'
    const total = totals[0]?.turnTotals
    if (total && (totals.length !== 1 || total.requests !== requests.length)) return null
    parts.push({ value: total?.[key] ?? sum(requests, field) })
  }
  return sum(parts, 'value')
}

// 保留原始对象作为关联键，去重、跨来源替换和计价统一由 cost 处理。
export function buildMeasuredTasks(scope, cwd, { days = 7, now = Date.now(), rows, pricesFile, tool, model, onTask, onCost } = {}) {
  const warnings = new Set()
  const records = rows ?? readQueueSince(scope, now - days * 86400000, { cwd, onError: () => warnings.add('Incomplete host queue.') })
  const synced = readSynced(scope, cwd, { days, now })
  const roots = new Set(synced.rows.map((row) => row.session))
  const charges = new Map()
  const prices = loadPrices(scope, cwd, pricesFile)
  const cost = buildCost(scope, cwd, { days, now, prices, rows: records, synced, tool,
    onCharge(row, quote) { charges.set(row, quote) },
  })
  onCost?.(cost)
  if (cost.usage.reflection.incomplete) warnings.add('Incomplete reflection usage history.')
  if (cost.unpriced.incompleteSync) warnings.add(syncWarning)
  for (const w of synced.warnings) warnings.add(w)
  const tasks = []
  const report = buildTasks(scope, cwd, { days, now, rows: records, synced: synced.rows, tool, feedbackModel: model, onTask(task, group) {
    const imported = group.tool === 'zcode' && roots.has(group.session)
    const gaps = imported ? group.rows.filter((r) => charges.get(r)?.reason === 'incompleteSync') : []
    const claude = group.claudeUsage ?? []
    const events = imported ? group.synced : claude.length ? claude : group.rows
    const models = new Set(events.map((r) => imported ? r.model : billingOf(r.billing)?.model).filter(Boolean))
    for (const gap of gaps) {
      const model = billingOf(gap.billing)?.model
      if (model) models.add(model)
    }
    task.model = models.size > 1 ? 'mixed' : [...models][0] ?? null
    if (model && (models.size !== 1 || !models.has(model))) {
      if (models.has(model)) warnings.add('Excluded multi-model tasks from the model filter.')
      return
    }
    // Claude 多任务的增量请求已由任务边界校验和去重，不再计入会话累计值。
    const bills = claude.length ? claude.map((r) => quoteUnits(r, prices)) : events.map((r) => charges.get(r)).filter(Boolean)
    const currencies = new Set(bills.map((quote) => quote.currency))
    const complete = !gaps.length && !group.unassignedTokens && bills.length && currencies.size === 1 && bills.every((quote) => quote.priced)
    task.currency = complete ? bills[0].currency : null
    task.amount = complete ? prices.amount(bills.reduce((total, quote) => total + quote.units, 0n)) : null
    task.basis = cost.basis
    if (!group.rows.length && !group.synced.some((row) => row.toolErrors !== null)) task.failed = null
    if (!group.rows.length && !group.prompts.length && !task.feedback.length) task.corrected = null
    const measured = imported && !gaps.length && group.synced.length > 0
    task.requests = measured ? events.length : null
    task.childRequests = measured ? events.filter((r) => r.child).length : null
    task.retryRequests = measured ? events.filter((r) => r.retry).length : null
    task.toolCalls = measured ? toolCount(events, 'toolCalls') : null
    task.toolErrors = measured ? toolCount(events, 'toolErrors') : null
    if (imported) {
      task.tokens = measured ? sum(events, 'tokens') : null
      if (task.attribution) task.attribution.tokens = task.tokens === null ? 'unknown' : 'task'
      task.variants = [...new Set(group.synced.map((row) => row.variant).filter(Boolean))].sort()
      if (group.synced.some((row) => row.toolErrors > 0)) task.failed = true
    }
    tasks.push(task)
    onTask?.(task, group)
  } })
  const summary = summarize(tasks)
  summary.pricedTasks = tasks.filter((t) => t.amount !== null).length
  summary.basis = cost.basis
  summary.reflectionUsage = cost.usage.reflection
  const tools = [...new Set(tasks.map((t) => t.tool))].sort().map((name) => ({
    tool: name, ...summarize(tasks.filter((t) => t.tool === name)),
  }))
  return { ...report, tasks: tasks.sort((a, b) => a.id.localeCompare(b.id)), summary, tools,
    warnings: [...new Set([...warnings, ...report.warnings])].sort(),
    note: report.note + ' Synced ZCode requests replace same-session snapshots. Task amounts require complete single-currency pricing.' }
}
