import { die, out, resolvedScope } from './cli-core.mjs'
import { correctionCount } from './corrections.mjs'
import { experimentProgress } from './experiment.mjs'
import { pendingFeedback, reviewGuide, reviewPendingInteractively } from './feedback.mjs'
import { buildKnowledgeReview, knowledgeActionsZh } from './knowledge-review.mjs'
import { chineseText } from './locale.mjs'
import { buildReview, warningZh } from './roi.mjs'
import { listProposals } from './store.mjs'
import { oneLine } from './text.mjs'
import { PROPOSAL_ID } from './validate.mjs'

// 日报采用滚动 24 小时。待验收与待审提案跨日保留，知识复查沿用 30 日窗口。
export async function buildToday(scope, cwd, { now = Date.now(), pricesFile } = {}) {
  const daily = buildReview(scope, cwd, { period: 'daily', days: 1, now, pricesFile })
  const pending = pendingFeedback(scope, cwd, { now })
  const knowledge = await buildKnowledgeReview(scope, cwd, { now, days: 30, pricesFile })
  const warnings = new Set([...daily.warnings, ...pending.warnings, ...knowledge.warnings])
  const proposals = listProposals(scope, 'pending', { cwd, onError: () => warnings.add('Unreadable pending proposals.') })
    .map((p) => p.id).filter((id) => typeof id === 'string' && PROPOSAL_ID.test(id)).sort()
  let experiment = null
  if (scope === 'project') {
    try { experiment = experimentProgress(cwd, now) } catch { warnings.add('Unable to verify the project experiment.') }
  }
  const actions = []
  if (pending.review) actions.push({ action: 'review-deliveries', count: pending.total, command: `nebis feedback --pending --scope ${scope}` })
  if (proposals.length) actions.push({ action: 'review-proposals', count: proposals.length, command: `nebis proposal list --scope ${scope}` })
  try {
    const count = await correctionCount(scope, cwd, now)
    if (count) actions.push({ action: 'review-corrections', count, command: `nebis corrections --scope ${scope}` })
  } catch { warnings.add('Unable to verify corrections.') }
  for (const item of knowledge.priority) {
    if (actions.length >= 3) break
    actions.push({ action: item.action, id: item.id, command: item.command })
  }
  const { window, tasks, recall, accounting, periodFeedback } = daily
  return { scope, window, tasks, recall, accounting, reflectionUsage: daily.cost.usage.reflection, periodFeedback: periodFeedback.summary,
    adoptedTasks: daily.adoptedTasks, pending: { total: pending.total, review: pending.review, recent: pending.tasks.slice(0, 5) },
    proposals: proposals.length, experiment, actions, warnings: [...warnings] }
}

export async function cmdToday(flags, args, cwd) {
  if (args.length || Object.entries(flags).some(([key, v]) => v !== false && !['scope', 'locale', 'json', 'prices', 'review'].includes(key))) {
    die('today [--scope project|user] [--prices <path>] [--locale en|zh] [--review] [--json]', 2)
  }
  const scope = resolvedScope(flags, cwd)
  if (flags.review) {
    if (flags.json || flags.prices) die('today --review is interactive; run today without --review for a report', 2)
    await reviewPendingInteractively(scope, cwd, { zh: chineseText(flags) })
    return
  }
  const result = await buildToday(scope, cwd, { pricesFile: flags.prices })
  const { tasks, pending, recall, accounting, proposals, experiment, actions, warnings } = result
  const t = (zh, en) => chineseText(flags) ? zh : en
  const unknown = t('未知', 'unknown')
  const first = tasks.firstPass
  const labels = { ...knowledgeActionsZh, 'review-deliveries': '核对待验收任务', 'review-proposals': '审阅待处理提案', 'review-corrections': '核对重复纠正' }
  const status = { active: '进行中', stopped: '已停止', expired: '已到期' }
  const basis = t(accounting.basis === 'scenario' ? '情景价' : '估算价', accounting.basis)
  const ratio = (n, d) => d ? `${n}/${d}` : unknown
  const lines = tasks.tasks ? [
    t(`近 24 小时 · ${tasks.tasks} 项任务，验收通过 ${tasks.acceptance.accepted}，首次通过 ${ratio(first.passed, first.known)}，纠正 ${tasks.correctedTasks} 项`,
      `Last 24 hours · ${tasks.tasks} tasks, ${tasks.acceptance.accepted} accepted, first pass ${ratio(first.passed, first.known)}, ${tasks.correctedTasks} corrected`),
    t(`已记录曝光 ${ratio(recall.exposed.positive, tasks.tasks)}，未知 ${recall.exposed.missing}，有读取记录 ${recall.used.positive}，有采用凭证 ${result.adoptedTasks}`,
      `Recorded exposure ${ratio(recall.exposed.positive, tasks.tasks)}, ${recall.exposed.missing} unknown, ${recall.used.positive} read, ${result.adoptedTasks} with adoption evidence`),
    `${t('每项通过交付的费用', 'Cost per accepted delivery')} (${basis}) ${accounting.currency ?? ''} ${accounting.perAcceptedDelivery ?? unknown}`,
  ] : [t('近 24 小时没有任务记录。', 'No tasks recorded in the last 24 hours.')]
  lines.push(t(`本期补录历史任务 ${result.periodFeedback.historicalTasks}，累计待验收 ${pending.total ?? unknown}，待审提案 ${proposals}`,
    `Feedback on ${result.periodFeedback.historicalTasks} earlier tasks, ${pending.total ?? unknown} pending reviews, ${proposals} pending proposals`))
  lines.push(...reviewGuide(pending.review, chineseText(flags)))
  const ref = result.reflectionUsage
  if (ref.attempts || ref.incomplete) {
    const costs = ref.costs.map((c) => `${c.currency} ${c.amount}`).join(', ') || unknown
    lines.push(t(`复盘 ${ref.attempts} 次，自动 ${ref.auto} 次，Token ${ref.tokens ?? unknown}，已计价 ${ref.priced}/${ref.attempts} · ${costs}`,
      `Reflections ${ref.attempts}, automatic ${ref.auto}, tokens ${ref.tokens ?? unknown}, priced ${ref.priced}/${ref.attempts} · ${costs}`))
  }
  if (experiment?.progress) lines.push(`${t('召回实验', 'Recall study')} ${t(status[experiment.status] ?? experiment.status, experiment.status)} · ${experiment.progress.completedDays}/${experiment.progress.plannedDays} ${t('天', 'days')} · nebis experiment report`)
  for (const item of actions) {
    const label = t(labels[item.action] ?? item.action, item.action.replaceAll('-', ' '))
    lines.push(`- ${label} (${item.id ?? item.count}) · ${item.command}`)
  }
  for (const warning of warnings) lines.push(`${t('注意', 'Warning')} · ${t(warningZh(warning), warning)}`)
  out(result, flags.json, lines.map((line) => oneLine(line)).join('\n'))
}
