import { die, out, resolvedScope } from './cli-core.mjs'
import { correctionCount } from './corrections.mjs'
import { buildKnowledgeReview, knowledgeActionsZh } from './knowledge-review.mjs'
import { chineseText } from './locale.mjs'
import { listProposals } from './store.mjs'
import { oneLine } from './text.mjs'
import { PROPOSAL_ID } from './validate.mjs'

/**
 * Slim L1 `nebis today` (RFC-0002 D2):
 * aggregates actionable local asset items only — pending proposals, repeated
 * user corrections, and top knowledge review priorities — with zero BI, cost,
 * experiment, or delivery-feedback dependencies.
 */
export async function buildToday(scope, cwd, { now = Date.now(), days = 30 } = {}) {
  const warnings = new Set()
  const proposals = listProposals(scope, 'pending', {
    cwd,
    onError: () => warnings.add('Unreadable pending proposals.'),
  })
    .map((p) => p.id)
    .filter((id) => typeof id === 'string' && PROPOSAL_ID.test(id))
    .sort()

  let corrections = 0
  try {
    corrections = await correctionCount(scope, cwd, now)
  } catch {
    warnings.add('Unable to verify corrections.')
  }

  let knowledge = { priority: [], warnings: [] }
  try {
    knowledge = buildKnowledgeReview(scope, cwd, { now, days })
    for (const warning of knowledge.warnings) warnings.add(warning)
  } catch {
    warnings.add('Unable to verify knowledge review.')
  }

  const actions = []
  if (proposals.length) {
    actions.push({
      action: 'review-proposals',
      count: proposals.length,
      command: `nebis proposal list --scope ${scope}`,
    })
  }
  if (corrections) {
    actions.push({
      action: 'review-corrections',
      count: corrections,
      command: `nebis corrections --scope ${scope}`,
    })
  }
  for (const item of knowledge.priority) {
    if (actions.length >= 5) break
    actions.push({
      action: item.action,
      id: item.id,
      command: item.command,
      ...(item.reasonCodes ? { reasonCodes: item.reasonCodes } : {}),
      ...(item.recommendedAction !== undefined ? { recommendedAction: item.recommendedAction } : {}),
      ...(item.nextCommand !== undefined ? { nextCommand: item.nextCommand } : {}),
    })
  }

  return {
    scope,
    window: knowledge.window ?? null,
    proposals: proposals.length,
    proposalIds: proposals,
    corrections,
    retireSuggestions: Array.isArray(knowledge.retireSuggestions) ? knowledge.retireSuggestions.length : 0,
    priority: knowledge.priority,
    actions,
    warnings: [...warnings],
  }
}

export async function cmdToday(flags, args, cwd) {
  if (args.length || Object.entries(flags).some(([key, v]) => v !== false && v !== undefined && !['scope', 'locale', 'json'].includes(key))) {
    die('today [--scope project|user] [--locale en|zh] [--json]', 2)
  }
  const scope = resolvedScope(flags, cwd)
  const result = await buildToday(scope, cwd)
  const t = (zh, en) => (chineseText(flags) ? zh : en)
  const labels = {
    ...knowledgeActionsZh,
    'review-proposals': '审阅待处理提案',
    'review-corrections': '核对重复纠正',
  }
  const lines = [
    t(
      `今日待办（${scope === 'project' ? '项目库' : '个人库'}）· 待审提案 ${result.proposals}，重复纠正 ${result.corrections}，知识复核 ${result.priority.length}`,
      `Today (${scope}) · ${result.proposals} pending proposals, ${result.corrections} repeated corrections, ${result.priority.length} knowledge review items`,
    ),
  ]
  if (!result.actions.length) {
    lines.push(t('当前没有待处理事项。', 'Nothing waiting for review right now.'))
  }
  for (const item of result.actions) {
    const label = t(labels[item.action] ?? item.action, item.action.replaceAll('-', ' '))
    lines.push(`- ${label} (${item.id ?? item.count}) · ${item.command}`)
  }
  for (const warning of result.warnings) {
    lines.push(`${t('注意', 'Warning')} · ${warning}`)
  }
  out(result, flags.json, lines.map((line) => oneLine(line)).join('\n'))
}
