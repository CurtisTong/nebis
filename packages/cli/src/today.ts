import { die, out, resolvedScope } from './cli-core.js'
import { correctionCount } from './corrections.js'
import { buildKnowledgeReview, knowledgeActionsZh } from './knowledge-review.js'
import { readReflectionState } from './lifecycle-flow.js'
import { chineseText } from './locale.js'
import { readIngestedRuntimeEvidence } from './runtime-evidence.js'
import { readQuarantinedSkills } from './skill-quarantine.js'
import { diagnoseLocalSkills } from './skill-trust.js'
import { layout, listProposals } from './store.js'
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

interface KnowledgeVersionView {
  knowledgeId?: unknown
  state?: unknown
  staleReasons?: unknown
  decay?: { reasonCodes?: unknown; recommendedAction?: unknown; nextCommand?: unknown } | null
  knowledgeState?: { state?: unknown } | null
}

interface KnowledgeGovernanceItemView {
  kind?: unknown
  action?: unknown
  ids?: unknown
  nextCommand?: unknown
  commands?: unknown
}

interface KnowledgeReviewView {
  window?: { days: number; start: string; end: string } | null
  priority: KnowledgePriorityItem[]
  retireSuggestions?: unknown[]
  governance?: { items?: KnowledgeGovernanceItemView[] } | null
  versions?: KnowledgeVersionView[]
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
  skill?: string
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

  // SPEC-49: compact freshness/retirement summary. Counts and preview commands
  // only; nothing is archived or paused here.
  const staleIds = new Set<string>()
  const expiredIds = new Set<string>()
  const expiringIds = new Set<string>()
  const retirementIds = new Set<string>()
  const freshnessCommands = new Set<string>()
  const addCommand = (value: unknown) => {
    if (typeof value === 'string' && value.trim()) freshnessCommands.add(value.trim())
  }
  for (const version of Array.isArray(knowledge.versions) ? knowledge.versions : []) {
    if (!version || typeof version !== 'object' || typeof version.knowledgeId !== 'string') continue
    const id = version.knowledgeId
    const codes = Array.isArray(version.decay?.reasonCodes)
      ? (version.decay!.reasonCodes as unknown[]).filter((code): code is string => typeof code === 'string')
      : []
    const staleReasons = Array.isArray(version.staleReasons)
      ? (version.staleReasons as unknown[]).filter((reason): reason is string => typeof reason === 'string')
      : []
    if (codes.includes('expired') || version.state === 'expired') expiredIds.add(id)
    if (codes.includes('expiring-soon') || version.knowledgeState?.state === 'Expiring') expiringIds.add(id)
    if (staleReasons.some((reason) => reason === 'inactive' || reason === 'applicability-path-missing')) staleIds.add(id)
    if (codes.some((code) => ['expired', 'unused-stale', 'expiring-soon'].includes(code))) addCommand(version.decay?.nextCommand)
  }
  for (const item of Array.isArray(knowledge.governance?.items) ? knowledge.governance.items : []) {
    if (!item || typeof item !== 'object' || !['expired', 'stale'].includes(String(item.kind))) continue
    const ids = Array.isArray(item.ids) ? item.ids : []
    for (const id of ids) {
      if (typeof id !== 'string') continue
      retirementIds.add(id)
      if (item.kind === 'expired') expiredIds.add(id)
      else staleIds.add(id)
    }
    addCommand(item.nextCommand)
    if (Array.isArray(item.commands)) {
      for (const entry of item.commands) {
        if (entry && typeof entry === 'object' && 'command' in entry) addCommand((entry as { command?: unknown }).command)
      }
    }
  }
  for (const suggestion of Array.isArray(knowledge.retireSuggestions) ? knowledge.retireSuggestions : []) {
    if (suggestion && typeof suggestion === 'object' && typeof (suggestion as { knowledgeId?: unknown }).knowledgeId === 'string') {
      retirementIds.add((suggestion as { knowledgeId: string }).knowledgeId)
    }
  }
  for (const id of staleIds) retirementIds.add(id)
  for (const id of expiredIds) retirementIds.add(id)
  const freshness = {
    stale: staleIds.size,
    expired: expiredIds.size,
    expiringSoon: expiringIds.size,
    retirementCandidates: retirementIds.size,
    commands: [...freshnessCommands].slice(0, 10),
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

  // SPEC-32: quarantined skills and observed runtime violations in the active
  // scope become actionable items. A clean store adds nothing here.
  try {
    const storeRoot = layout(scope, { cwd }).root
    const quarantined = readQuarantinedSkills(scope, { cwd })
    const quarantinedNames = Object.keys(quarantined).sort()
    const seenSkills = new Set<string>()
    for (const name of quarantinedNames) {
      seenSkills.add(name)
      const command = `nebis skills unquarantine ${name} --reason 'reviewed' --write`
      actions.push({
        action: 'review-quarantined-skill',
        id: name,
        skill: name,
        reason: 'skill-quarantined',
        command,
        nextCommand: command,
      })
    }
    const evidence = readIngestedRuntimeEvidence(storeRoot)
    if (evidence) {
      let results: Array<{ skill?: string; runtimeConformance?: string }> = []
      const stored = evidence.evaluation as
        | {
            skills?: Record<string, { skill?: string; runtimeConformance?: string }>
            skillResults?: Array<{ skill?: string; runtimeConformance?: string }>
          }
        | undefined
      if (stored && stored.skills && typeof stored.skills === 'object' && !Array.isArray(stored.skills)) {
        results = Object.values(stored.skills)
      } else if (stored && Array.isArray(stored.skillResults)) {
        results = stored.skillResults
      }
      if (
        results.length === 0 &&
        (Array.isArray(evidence.events) || Array.isArray(evidence.advisoryFindings))
      ) {
        const reports = diagnoseLocalSkills({ cwd, scopes: [scope] })
        results = reports.flatMap((report) =>
          report.skills.map((skill) => ({
            skill: skill.skill,
            runtimeConformance: skill.checks?.runtimeConformance,
          })),
        )
      }
      for (const result of results) {
        const name = typeof result?.skill === 'string' ? result.skill : ''
        if (!name || seenSkills.has(name)) continue
        if (result.runtimeConformance !== 'observed-violation') continue
        seenSkills.add(name)
        const command = `nebis skills quarantine ${name} --reason 'runtime violation' --write`
        actions.push({
          action: 'quarantine-skill',
          id: name,
          skill: name,
          reason: 'runtime-violation',
          command,
          nextCommand: command,
        })
      }
    }
  } catch {
    /* an unreadable evidence/quarantine path must not break today */
  }

  return {
    scope,
    window: knowledge.window ?? null,
    proposals: proposals.length,
    proposalIds: proposals,
    corrections,
    retireSuggestions: Array.isArray(knowledge.retireSuggestions) ? knowledge.retireSuggestions.length : 0,
    freshness,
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
    'quarantine-skill': '隔离运行时违规技能',
    'review-quarantined-skill': '审阅已隔离技能',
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
