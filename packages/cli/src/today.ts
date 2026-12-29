import { die, out, resolvedScope } from './cli-core.js'
import { correctionCount } from './corrections.js'
import { buildKnowledgeReview, knowledgeActionsZh } from './knowledge-review.js'
import { readReflectionState } from './lifecycle-flow.js'
import { chineseText } from './locale.js'
import { listProposals } from './store.js'
import { oneLine } from './text.js'
import { PROPOSAL_ID } from './validate.js'
import type { ReflectionState } from './lifecycle-flow.js'
import type { CliFlags } from './types.js'

interface TodayOptions {
  now?: number
  days?: number
}

interface KnowledgePriorityItem {
  action: string
  id?: unknown
  command?: string
  reasonCodes?: unknown
  recommendedAction?: unknown
  nextCommand?: unknown
  [key: string]: unknown
}

interface KnowledgeReviewView {
  window?: { days: number; start: string; end: string } | null
  priority: KnowledgePriorityItem[]
  retireSuggestions?: unknown[]
  warnings: string[]
}

interface TodayReflection {
  due: boolean
  batchId: string | null
  records: number
  learnableInWindow: number
  reflectWouldOpen: boolean
}

interface TodayAction {
  action: string
  count?: number
  command?: string
  batchId?: string | null
  reason?: string
  id?: unknown
  reasonCodes?: unknown
  recommendedAction?: unknown
  nextCommand?: unknown
}

/**
 * Slim L1 `nebis today` (RFC-0002 D2):
 * aggregates actionable local asset items only — pending proposals, repeated
 * user corrections, and top knowledge review priorities — with zero BI, cost,
 * experiment, or delivery-feedback dependencies.
 */
export async function buildToday(scope: string, cwd: string, { now = Date.now(), days = 30 }: TodayOptions = {}) {
  const warnings = new Set<string>()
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

  let knowledge: KnowledgeReviewView = { priority: [], warnings: [] }
  try {
    knowledge = buildKnowledgeReview(scope, cwd, { now, days })
    for (const warning of knowledge.warnings) warnings.add(warning)
  } catch {
    warnings.add('Unable to verify knowledge review.')
  }

  let reflection: TodayReflection = { due: false, batchId: null, records: 0, learnableInWindow: 0, reflectWouldOpen: false }
  try {
    const state: ReflectionState = readReflectionState(scope, {
      cwd,
      onWarning: () => warnings.add('Unable to verify the reflection batch or queue.'),
    })
    reflection = {
      due: Boolean(state.batch),
      batchId: state.batch?.id ?? null,
      records: Array.isArray(state.batch?.records) ? state.batch.records.length : 0,
      learnableInWindow: state.learnableInWindow,
      reflectWouldOpen: state.reflectWouldOpen,
    }
  } catch {
    warnings.add('Unable to verify the reflection batch or queue.')
  }

  const actions: TodayAction[] = []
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
  if (reflection.due) {
    actions.push({
      action: 'reflect',
      count: reflection.records,
      batchId: reflection.batchId,
      command: `nebis reflect --compact --scope ${scope}`,
      reason: 'reflection-batch-open',
    })
  } else if (reflection.reflectWouldOpen && reflection.learnableInWindow > 0) {
    actions.push({
      action: 'reflect',
      count: reflection.learnableInWindow,
      command: `nebis reflect --compact --scope ${scope}`,
      reason: 'learnable-records-waiting',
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
    reflection,
    actions,
    warnings: [...warnings],
  }
}

export async function cmdToday(flags: CliFlags, args: string[], cwd: string): Promise<void> {
  if (args.length || Object.entries(flags).some(([key, v]) => v !== false && v !== undefined && !['scope', 'locale', 'json'].includes(key))) {
    die('today [--scope project|user] [--locale en|zh] [--json]', 2)
  }
  const scope = resolvedScope(flags, cwd)
  const result = await buildToday(scope, cwd)
  const t = (zh: string, en: string) => (chineseText(flags) ? zh : en)
  const labels: Record<string, string> = {
    ...knowledgeActionsZh,
    'review-proposals': '审阅待处理提案',
    'review-corrections': '核对重复纠正',
    reflect: '处理复盘批次',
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
