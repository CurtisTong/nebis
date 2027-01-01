/**
 * Data view aggregation for the offline asset library page.
 */
import path from 'node:path'

import { VERSION, loadConfig } from './cli-core.js'
import { normalizeBeforeAfter, safeEvidence, skillVersionHistory, memoryVersionHistory } from './assets-ui-diff.js'
import { conflictsSummary } from './conflicts.js'
import { INDEX_SKILL, MEMORY_SKILL, descriptionOf, tierOf } from './export.js'
import { manualPolicies } from './govern-policy.js'
import { effectivenessPenalties, healthSummary } from './health.js'
import { buildAuditReport } from './inspect-audit.js'
import { buildKnowledgeReview } from './knowledge-review.js'
import { activeMemory } from './lifecycle.js'
import { projectCapturedState, projectKnowledgeState, projectMemoryState, projectProposalState, projectSkillState, projectVerification } from './knowledge-state.js'
import { detectEnforcementTier } from './policy-compiler.js'
import { explainEffectivePolicy } from './policy-presets.js'
import { hydrateReplay, judgeProposal, proposalUsage, verificationStatusOf } from './proposal-validate.js'
import { evidenceStatusOf } from './evidence-chain.js'
import { evaluateMandatoryBudget } from './recall.js'
import { isLearnable } from './record.js'
import { readQuarantinedSkills } from './skill-quarantine.js'
import { readSkillLock } from './skill-lock.js'
import { diagnoseLocalSkills, diagnoseTeamSkills } from './skill-trust.js'
import {
  StoreRecoveryError,
  batchAge,
  droppedTurns,
  layout,
  listProposals,
  listSkills,
  memoryHash,
  readBatch,
  readMemory,
  readPendingStoreTx,
  readQueueSince,
  readSkill,
  readUsage,
  txJournalPath,
} from './store.js'
import { loadTeam } from './team.js'
import { mergedLiveState, observedSessions } from './views.js'
import { oneLine } from './text.js'
import { exists } from './util.js'
import type { AssetEvidence, AssetVersion, BeforeAfter } from './assets-ui-diff.js'
import type { PolicyEntry } from './govern-policy.js'
import type { MandatoryBudgetCheck } from './recall-helpers.js'
import type { ResolvedConfig } from './scope.js'
import type { BatchRecord, MemoryRecord, QueueRecord, QueueSignal, StoreError, StoredProposal, UsageRecord } from './store.js'
import type { SkillTrustSkill } from './skill-trust.js'
import type { LoadedTeam } from './team.js'

const GENERATED_SKILLS = new Set([MEMORY_SKILL, INDEX_SKILL])

export type AssetTier = 'T0' | 'T1' | 'T2' | 'T3'

export interface AssetBounds {
  when?: string
  notWhen?: string
  tags?: string[]
  validUntil?: string
}

export interface KnowledgeStateView {
  state: string
  reason: string
  internal: Record<string, unknown>
  verification: ReturnType<typeof projectVerification>
  [key: string]: unknown
}

export interface AssetAuditView {
  storageKind: 'memory' | 'skill'
  rawKind: string
  scope: string
  proposalId: string | null
  hash: string
  forced: boolean
  status: string
}

export interface AssetView extends AssetBounds {
  id: string
  kind: 'rule' | 'playbook'
  subkind: string
  title: string
  summary: string
  body: string
  category: string
  tier: AssetTier
  tierDetail: string
  reuses: number
  reusesTotal: number
  lastUsedAt: string | null
  updatedAt: string | null
  evidenceCount: number
  evidence: AssetEvidence[]
  beforeAfter: BeforeAfter | null
  shareReady: boolean
  shareReason: string
  copyPrompt?: string
  versions?: AssetVersion[]
  knowledgeState?: KnowledgeStateView
  verificationStatus?: ReturnType<typeof verificationStatusOf> | null
  evidenceStatus?: string
  superseded?: boolean
  runMissing?: boolean
  audit: AssetAuditView
}

export interface PendingAssetView extends AssetBounds {
  id: string
  sourceType: 'proposal' | 'signal'
  kind: 'rule' | 'playbook'
  title: string
  body: string
  category: string
  reason: string
  tier: AssetTier
  tool: string | null
  signalType?: string | null
  createdAt: string | null
  evidence: AssetEvidence[]
  beforeAfter: BeforeAfter | null
  batchId: string | null
  commandHint: string
  knowledgeState?: KnowledgeStateView
  verificationStatus?: ReturnType<typeof verificationStatusOf> | null
  evidenceStatus?: string
  wouldRefuse?: boolean
  runMissing?: boolean
  draftProposal: StoredProposal
}

export interface TeamAssetView {
  id: string
  kind: 'playbook'
  title: string
  summary: string
  body: string
  category: string
  tier: string
  tierDetail: string
  status: string
  copyPrompt?: string
  knowledgeState?: KnowledgeStateView
}

export interface AssetTeamView {
  configured: boolean
  usable: boolean
  assets: TeamAssetView[]
}

export interface DecaySuggestionView {
  knowledgeId: string
  kind: 'memory' | 'skill'
  status: string
  reasonCodes: string[]
  scopeWarnings: string[]
  recommendedAction: string | null
  nextCommand: string | null
}

export interface GovernanceHistoryView {
  memory: unknown[]
  policies: unknown[]
}

type PenaltyInfo = ReturnType<typeof effectivenessPenalties> extends Map<string, infer V> ? V : never
export type IneffectiveSkillView = { name: string } & PenaltyInfo

export interface PendingTransactionView {
  status: string
  txId: string | null
  proposalId: string | null
  detail?: string
}

export interface GovernanceView {
  team: {
    configured: boolean
    usable: boolean
    chain: string[]
    policyHash?: string | null
    mandatoryCount: number
    mandatoryBudget?: MandatoryBudgetCheck
    revokedCount: number
    requireDigest: boolean
    requireSignature: boolean
    requireIsolation: boolean
  }
  channels: {
    capture: { captured: number; dropped: number; total: number; successRate: number | null }
    recall: { sessionsWithCapture: number; sessionsWithRecall: number; usageEvents: number; injectionRate: number | null }
  }
  pendingTransaction?: PendingTransactionView | null
  ineffectiveSkills: IneffectiveSkillView[]
}

export interface ControlPlaneSkillView {
  name: string
  scope: string
  admission: string
  lockStatus: string
  capabilityStatus: string
  deterministicDeps: number
  heuristicDeps: number
  runtimeConformance: string
  advisoryCount: number
  quarantined: boolean
  quarantineReason: string | null
}

export interface ControlPlaneView {
  preset: string
  enforcementTier: string
  pinnedSkills: number
  quarantinedSkills: number
  observedViolations: number
  skills: ControlPlaneSkillView[]
}

export type HealthView = ReturnType<typeof healthSummary>
export type ConflictsView = ReturnType<typeof conflictsSummary>
export type AuditRowView = ReturnType<typeof buildAuditReport>['rows'][number]

export interface BatchMetaView {
  id: string
  records: number
  learnable: number
  attempts: number
  ageHours: number | null
}

export interface AssetViewPayload {
  scope: string
  locale: string
  source: 'store' | 'example'
  generatedAt: string
  days: number
  projectName: string
  summary: {
    totalAssets: number
    rules: number
    playbooks: number
    reusesInWindow: number
    reusesTotal: number
    pendingCount: number
    teamCount: number
    verifiedCount: number
    generatedSkipped: number
  }
  assets: AssetView[]
  pending: PendingAssetView[]
  team: AssetTeamView
  health: HealthView
  conflicts: ConflictsView
  governance: GovernanceView
  controlPlane: ControlPlaneView
  auditEntries: AuditRowView[]
  decaySuggestions: DecaySuggestionView[]
  governanceHistory: GovernanceHistoryView
  audit: {
    version: string
    storePath: string
    storeExists: boolean
    batch: BatchMetaView | null
    usageRows: number
    memorySkillReads: number
    queueTokensIn: number
    queueTokensOut: number
    queueRecords: number
    mergedProposals: number
  }
  warnings: string[]
  note: string
}

interface BoundsSource {
  when?: unknown
  notWhen?: unknown
  tags?: unknown
  validUntil?: unknown
}

interface UsageStat {
  total: number
  recent: number
  lastUsedAt: string | null
}

interface UsageCounts {
  skills: Map<string, UsageStat>
  memories: Map<string, UsageStat>
  reusesInWindow: number
  reusesTotal: number
  memorySkillReads: number
}

interface TierInfo {
  tier: AssetTier
  tierDetail: string
}

interface ReviewVersionLike {
  knowledgeId: string
  decay?: {
    status: string
    reasonCodes: string[]
    scopeWarnings: string[]
    recommendedAction: string | null
    nextCommand: string | null
  } | null
}

export interface BuildAssetViewOptions {
  days?: number
  now?: number
  locale?: string
  home?: string
  env?: NodeJS.ProcessEnv
}

export interface BuildControlPlaneViewOptions {
  scope: string
  cwd: string
  home?: string
  env?: NodeJS.ProcessEnv
  config?: unknown
  team?: Partial<LoadedTeam> | null
}

function controlPlaneSkillRow(skill: SkillTrustSkill): ControlPlaneSkillView {
  const capabilityStatus =
    typeof skill.capabilities?.status === 'string' && skill.capabilities.status
      ? skill.capabilities.status
      : typeof skill.capabilitySummary === 'string' && skill.capabilitySummary.trim()
        ? skill.capabilitySummary.trim().split(/\s+/)[0]
        : 'unknown'
  const dependencyCounts = skill.dependencies as { deterministicCount?: unknown; heuristicCount?: unknown } | undefined
  const quarantine = skill.quarantine as { reason?: unknown } | null | undefined
  const quarantineReason =
    typeof skill.quarantineReason === 'string' && skill.quarantineReason
      ? skill.quarantineReason
      : typeof quarantine?.reason === 'string' && quarantine.reason
        ? quarantine.reason
        : null
  const runtimeConformance =
    typeof skill.checks?.runtimeConformance === 'string' && skill.checks.runtimeConformance
      ? skill.checks.runtimeConformance
      : 'unobserved'
  return {
    name: String(skill.skill ?? ''),
    scope: String(skill.scope ?? ''),
    admission: String(skill.admission ?? 'unknown'),
    lockStatus: typeof skill.lockStatus === 'string' && skill.lockStatus ? skill.lockStatus : 'unpinned',
    capabilityStatus,
    deterministicDeps: typeof dependencyCounts?.deterministicCount === 'number' ? dependencyCounts.deterministicCount : 0,
    heuristicDeps: typeof dependencyCounts?.heuristicCount === 'number' ? dependencyCounts.heuristicCount : 0,
    runtimeConformance,
    advisoryCount: Array.isArray(skill.advisoryFindings) ? skill.advisoryFindings.length : 0,
    quarantined: Boolean(skill.quarantined),
    quarantineReason,
  }
}

/**
 * Read-only security control-plane summary sourced entirely from the existing
 * kernel primitives (no writes, no network). Any individual diagnostic failure
 * degrades to an empty section rather than breaking the asset library page.
 */
export function buildControlPlaneView({
  scope,
  cwd,
  home,
  env,
  config,
  team,
}: BuildControlPlaneViewOptions): ControlPlaneView {
  const storeOpts = { cwd, ...(home !== undefined ? { home } : {}) }
  const effective = explainEffectivePolicy({
    preset: (config as { SECURITY_PRESET?: unknown } | undefined)?.SECURITY_PRESET,
    teamPolicy: team?.policy ?? null,
    localConfig: config,
  })
  const preset = effective.preset
  const enforcementTier = detectEnforcementTier(layout(scope, storeOpts).root)

  const pinnedNames = new Set<string>()
  const quarantinedNames = new Set<string>()
  for (const localScope of ['project', 'user']) {
    const lock = readSkillLock(localScope, storeOpts)
    if (lock.ok && lock.lock) {
      for (const name of Object.keys(lock.lock.skills)) pinnedNames.add(name)
    }
    for (const name of Object.keys(readQuarantinedSkills(localScope, storeOpts))) {
      quarantinedNames.add(name)
    }
  }

  const rows: ControlPlaneSkillView[] = []
  const pushRows = (skills: readonly SkillTrustSkill[] | undefined) => {
    for (const skill of skills ?? []) rows.push(controlPlaneSkillRow(skill))
  }

  try {
    const reports = diagnoseLocalSkills({
      cwd,
      ...(home !== undefined ? { home } : {}),
      scopes: ['project', 'user'],
      preset,
    })
    for (const report of reports) pushRows(report.skills)
  } catch {
    /* fail closed: an unreadable local store leaves the table empty */
  }

  if (team?.configured && typeof team.root === 'string' && team.root) {
    try {
      const report = diagnoseTeamSkills({
        root: team.root,
        cwd,
        ...(home !== undefined ? { home } : {}),
        ...(env !== undefined ? { env } : {}),
        preset,
        sourceProblems: team.problems ?? [],
        node: team,
        ...(team.usable
          ? { manifest: team.manifest ?? undefined, effectivePolicy: team.policy ?? null }
          : {}),
      })
      pushRows(report.skills)
    } catch {
      /* team diagnosis is additive */
    }
  }

  rows.sort((a, b) => a.scope.localeCompare(b.scope) || a.name.localeCompare(b.name))
  const observedViolations = rows.filter((row) => row.runtimeConformance === 'observed-violation').length
  return {
    preset,
    enforcementTier,
    pinnedSkills: pinnedNames.size,
    quarantinedSkills: quarantinedNames.size,
    observedViolations,
    skills: rows,
  }
}

function parseFrontmatter(text: unknown): { meta: Record<string, string>; body: string } {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(String(text ?? ''))
  if (!match) return { meta: {}, body: String(text ?? '').trim() }
  const meta: Record<string, string> = {}
  for (const line of match[1].split(/\r?\n/)) {
    const kv = /^([a-zA-Z0-9_-]+)\s*:\s*(.+)$/.exec(line.trim())
    if (!kv) continue
    let val = kv[2].trim()
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1)
    }
    meta[kv[1].toLowerCase()] = val
  }
  return { meta, body: match[2].trim() }
}

/**
 * Cut a one-line label without breaking the Latin word / identifier it ends in.
 * A token that only slightly overflows is kept whole; a longer one is dropped
 * from its start, so a title never reads `WEB_PROVIDER_ERR…` or `descripti…`.
 */
function clipLabel(text: unknown, max: number = 56): string {
  const clean = oneLine(String(text ?? ''))
  if (clean.length <= max) return clean
  const isWord = (ch: string | undefined) => /[A-Za-z0-9_\-./]/.test(ch ?? '')
  let end = max
  if (isWord(clean[end - 1]) && isWord(clean[end])) {
    let right = end
    while (right < clean.length && isWord(clean[right])) right += 1
    if (right - max <= 12) end = right
    else {
      let left = end
      while (left > 0 && isWord(clean[left - 1])) left -= 1
      if (left > 0) end = left
    }
  }
  const cut = clean.slice(0, end).replace(/[\s,.;:!?，。；：、/\\-]+$/u, '').trimEnd()
  return `${cut || clean.slice(0, max - 1)}…`
}

function firstSentence(text: unknown, max: number = 56): string {
  const clean = oneLine(String(text ?? ''))
  if (!clean) return ''
  const colon = clean.split('：')[0].trim()
  if (colon.length >= 8 && colon.length <= max && clean.includes('：')) return colon
  const split = clean.split(/[。！？；.!?;\n]/)[0].trim()
  const base = split.length >= 6 ? split : clean
  return clipLabel(base, max)
}

/**
 * A summary that only repeats the title (bar trailing punctuation) adds a line
 * of noise to every card: callers render it only when it says something more.
 */
function distinctSummary(title: unknown, summary: unknown): string {
  const clean = String(summary ?? '').trim()
  if (!clean) return ''
  const strip = (value: unknown) => String(value ?? '').replace(/[\s。．.!！?？…]+$/u, '').trim()
  return strip(clean) === strip(title) ? '' : clean
}

function inferCategory(text: unknown, meta: Record<string, unknown> = {}): string {
  const explicit = String(meta.category ?? '').toLowerCase()
  if (['dev', 'doc', 'review', 'comms', 'general'].includes(explicit)) return explicit
  const hay = String(text ?? '').toLowerCase()
  if (/(npm|git|commit|test|cli|api|sql|docker|bash|json|code|bug|build|deploy|exit|脚本|代码|接口|测试|提交|部署|退出码|版本号|仓库|回读|回放)/.test(hay)) return 'dev'
  if (/(合同|法务|审批|合规|核对|报销|审核|简历|免责|风险|条款|财务|隐私|disclosure|检查)/.test(hay)) return 'review'
  if (/(周报|prd|纪要|文档|模板|sop|制度|方案|报告|复盘|大纲|招标|手册|checklist|清单)/.test(hay)) return 'doc'
  if (/(邮件|语气|文案|公关|回复|口径|客服|沟通|标题|汇报|致谢|公告)/.test(hay)) return 'comms'
  return 'general'
}

export function buildCopyPrompt(
  title: unknown,
  body: unknown,
  kind: string,
  locale: string,
  { when = '', notWhen = '' }: { when?: string; notWhen?: string } = {},
): string {
  const zh = locale === 'zh'
  const cleanTitle = oneLine(title)
  const cleanBody = String(body ?? '').trim()
  const bounds = [
    when ? (zh ? `适用场景：${oneLine(when)}` : `Applies when: ${oneLine(when)}`) : '',
    notWhen ? (zh ? `不适用：${oneLine(notWhen)}` : `Does not apply when: ${oneLine(notWhen)}`) : '',
  ].filter(Boolean)
  const suffix = bounds.length > 0 ? `\n${bounds.map((line) => `- ${line}`).join('\n')}` : ''
  if (zh) {
    return kind === 'playbook'
      ? `请按以下模板/流程执行本次任务（${cleanTitle}）：\n\n${cleanBody}`
      : `请在本轮任务中遵守以下经验约束：\n- ${cleanBody}${suffix}`
  }
  return kind === 'playbook'
    ? `Follow this playbook (${cleanTitle}) for the current task:\n\n${cleanBody}`
    : `Apply this rule during the current task:\n- ${cleanBody}${suffix}`
}

function countUsage(rows: UsageRecord[], sinceMs: number): UsageCounts {
  const skills = new Map<string, UsageStat>()
  const memories = new Map<string, UsageStat>()
  let reusesInWindow = 0
  let reusesTotal = 0
  let memorySkillReads = 0
  for (const row of rows) {
    if (!row || typeof row !== 'object') continue
    const tsMs = Date.parse(row.ts ?? '')
    const inWindow = Number.isFinite(tsMs) && tsMs >= sinceMs
    if (row.kind === 'skill' && typeof row.name === 'string') {
      // Generated bundles (nebis-memory / nebis-index) are read as a whole: one
      // read covers every entry and cannot be attributed to a single asset.
      // They are reported as bundle reads, never as asset reuse, so the headline
      // reuse total is the sum of the per-asset counts.
      if (GENERATED_SKILLS.has(row.name)) {
        if (inWindow && row.name === MEMORY_SKILL) memorySkillReads += 1
        continue
      }
      const cur: UsageStat = skills.get(row.name) ?? { total: 0, recent: 0, lastUsedAt: null }
      cur.total += 1
      if (inWindow) cur.recent += 1
      if (row.ts && (!cur.lastUsedAt || row.ts > cur.lastUsedAt)) cur.lastUsedAt = row.ts
      skills.set(row.name, cur)
      reusesTotal += 1
      if (inWindow) reusesInWindow += 1
    } else if (row.kind === 'memory' && typeof row.name === 'string') {
      const cur: UsageStat = memories.get(row.name) ?? { total: 0, recent: 0, lastUsedAt: null }
      cur.total += 1
      if (inWindow) cur.recent += 1
      if (row.ts && (!cur.lastUsedAt || row.ts > cur.lastUsedAt)) cur.lastUsedAt = row.ts
      memories.set(row.name, cur)
      reusesTotal += 1
      if (inWindow) reusesInWindow += 1
    }
  }
  return { skills, memories, reusesInWindow, reusesTotal, memorySkillReads }
}

function tierForMemory(entry: MemoryRecord, mergedProposal: StoredProposal | null | undefined, locale: string): TierInfo {
  const zh = locale === 'zh'
  const ev = safeEvidence(entry.evidence)
  const sessions = new Set(ev.map((e) => e.session).filter(Boolean)).size
  if (sessions > 0) {
    return {
      tier: 'T1',
      tierDetail: zh ? `${sessions} 次对话提及` : `seen in ${sessions} session(s)`,
    }
  }
  if (mergedProposal?.evidence?.length) {
    const n = new Set(mergedProposal.evidence.map((e) => e.session).filter(Boolean)).size || 1
    return {
      tier: 'T1',
      tierDetail: zh ? `${n} 次对话提及` : `seen in ${n} session(s)`,
    }
  }
  return {
    tier: 'T0',
    tierDetail: zh ? '人工直录' : 'self-authored',
  }
}

function tierForSkill(mergedProposal: StoredProposal | null | undefined, locale: string): TierInfo {
  const zh = locale === 'zh'
  const replay = mergedProposal?.replay
  if (replay && (replay.passed === true || replay.runId || replay.id)) {
    const runs = typeof replay.runs === 'number' ? replay.runs : null
    return {
      tier: 'T3',
      tierDetail: zh ? (runs ? `实测通过 · ${runs} 轮` : '实测通过') : (runs ? `replay passed · ${runs} runs` : 'replay passed'),
    }
  }
  const beforeAfter = mergedProposal?.beforeAfter as { before?: unknown; after?: unknown } | null | undefined
  if (beforeAfter?.before && beforeAfter?.after) {
    return {
      tier: 'T2',
      tierDetail: zh ? '案例已验' : 'before/after reviewed',
    }
  }
  const ev = safeEvidence(mergedProposal?.evidence)
  if (ev.length > 0) {
    const n = new Set(ev.map((e) => e.session).filter(Boolean)).size || ev.length
    return {
      tier: 'T1',
      tierDetail: zh ? `${n} 次对话来源` : `${n} session(s) cited`,
    }
  }
  return {
    tier: 'T0',
    tierDetail: zh ? '人工编写' : 'manual',
  }
}

function memoryBounds(entry: BoundsSource | null | undefined): AssetBounds {
  const when = typeof entry?.when === 'string' && entry.when.trim() ? oneLine(entry.when).trim() : null
  const notWhen = typeof entry?.notWhen === 'string' && entry.notWhen.trim() ? oneLine(entry.notWhen).trim() : null
  const tags = Array.isArray(entry?.tags) ? entry.tags.filter((tag): tag is string => typeof tag === 'string' && Boolean(tag.trim())) : []
  const validUntil = typeof entry?.validUntil === 'string' && entry.validUntil.trim() ? entry.validUntil.trim() : null
  return {
    ...(when ? { when } : {}),
    ...(notWhen ? { notWhen } : {}),
    ...(tags.length > 0 ? { tags } : {}),
    ...(validUntil ? { validUntil } : {}),
  }
}

export function buildAssetView(scope: string, cwd: string, { days = 30, now = Date.now(), locale = 'zh', home, env }: BuildAssetViewOptions = {}): AssetViewPayload {
  const zh = locale === 'zh'
  const opts = { cwd, ...(home !== undefined ? { home } : {}), ...(env !== undefined ? { env } : {}) }
  const paths = layout(scope, opts)
  const storeExists = exists(paths.root)
  const today = new Date(now).toISOString().slice(0, 10)
  const policyMap: Map<string, PolicyEntry> = (() => {
    try { return manualPolicies(scope, cwd) }
    catch { return new Map<string, PolicyEntry>() }
  })()
  const warnings: string[] = []
  const onError = (err: StoreError) => warnings.push(oneLine(`${err.file ? path.basename(err.file) : 'store'}: ${err.message}`))

  const rawMemory = storeExists ? readMemory(scope, { ...opts, onError }) : []
  const memories = activeMemory(rawMemory)
  const skillNames = storeExists ? listSkills(scope, opts) : []
  const usageRows = storeExists ? readUsage(scope, { ...opts, onError }) : []
  const pendingProposals = storeExists ? listProposals(scope, 'pending', { ...opts, onError }) : []
  const mergedProposals = storeExists ? listProposals(scope, 'merged', { ...opts, onError }) : []
  const observedQueue = storeExists ? observedSessions(scope, cwd) : null
  const config = loadConfig(cwd, home, env)
  const memoryById = new Map(rawMemory.filter((entry) => entry && typeof entry.id === 'string').map((entry) => [entry.id, entry]))
  const projectionFor = (proposal: StoredProposal | null | undefined, bucket: 'pending' | 'merged') => {
    if (!proposal) return null
    const view = structuredClone(proposal) as StoredProposal
    const replayRun = hydrateReplay(scope, view, { cwd, config, merged: bucket === 'merged' })
    const liveState = bucket === 'merged' ? mergedLiveState(scope, proposal, { cwd, memory: memoryById }) : undefined
    const verification = verificationStatusOf(view, {
      replayRun,
      observed: observedQueue,
      cwd,
      bucket,
      storeScope: scope,
      ...(liveState ? { liveState } : {}),
    })
    const evidenceState = evidenceStatusOf(view, observedQueue, { proposalScope: scope, cwd })
    let wouldRefuse: boolean | undefined
    if (bucket === 'pending') {
      try {
        const usage = proposalUsage(scope, view as unknown as Record<string, unknown>, cwd, config, observedQueue)
        const decision = judgeProposal(scope, structuredClone(view), { cwd, config, usage, memory: rawMemory })
        wouldRefuse = !decision.merge
      } catch {
        wouldRefuse = true
      }
    }
    return {
      verification,
      evidenceStatus: evidenceState.status,
      evidenceIncomplete: evidenceState.incomplete,
      evidenceLegacy: evidenceState.legacy,
      liveState,
      superseded: bucket === 'merged' ? liveState !== undefined && liveState !== 'live' : false,
      runMissing: verification.runMissing === true ||
        Boolean(view.replay && (view.replay as { runMissing?: unknown }).runMissing === true),
      ...(wouldRefuse !== undefined ? { wouldRefuse } : {}),
    }
  }
  const verificationFor = (proposal: StoredProposal | null | undefined, bucket: 'pending' | 'merged') =>
    projectionFor(proposal, bucket)?.verification ?? null

  let openBatch: BatchRecord | null = null
  if (storeExists && exists(paths.batch)) {
    try {
      openBatch = readBatch(scope, opts)
    } catch (err) {
      warnings.push(oneLine(`batch.json: ${(err as Error).message}`))
    }
  }

  const sinceMs = now - days * 86_400_000
  const queueRows = storeExists
    ? readQueueSince(scope, sinceMs, { ...opts, onError })
    : []

  let queueTokensIn = 0
  let queueTokensOut = 0
  for (const row of queueRows) {
    if (row?.tokens) {
      if (typeof row.tokens.in === 'number') queueTokensIn += row.tokens.in
      if (typeof row.tokens.out === 'number') queueTokensOut += row.tokens.out
    }
  }

  const usage = countUsage(usageRows, sinceMs)
  const mergedById = new Map<string, StoredProposal>(mergedProposals.map((p): [string, StoredProposal] => [p.id, p]))
  const latestMergedBySkill = new Map<string, StoredProposal>()
  for (const p of mergedProposals) {
    if (p.scope !== 'skill' || !p.target) continue
    const prev = latestMergedBySkill.get(p.target)
    if (!prev || String(p.appliedAt ?? p.ts ?? '') > String(prev.appliedAt ?? prev.ts ?? '')) {
      latestMergedBySkill.set(p.target, p)
    }
  }

  const assets: AssetView[] = []

  for (const entry of memories) {
    const proposal = entry.proposal ? mergedById.get(entry.proposal) : null
    const projection = proposal ? projectionFor(proposal, 'merged') : null
    const { tier, tierDetail } = tierForMemory(entry, proposal, locale)
    const stat: UsageStat = usage.memories.get(entry.id) ?? { total: 0, recent: 0, lastUsedAt: null }
    const claim = String(entry.claim ?? '').trim()
    const title = firstSentence(claim, 52) || entry.id
    const summary = claim.length > 140 ? clipLabel(claim, 140) : claim
    const category = inferCategory(`${entry.kind ?? ''} ${claim}`)
    const ev = safeEvidence(entry.evidence)
    const shareReady = ev.length >= 1 && !/[/\\](Users|home)[/\\]|[A-Z]:\\/i.test(claim)
    const bounds = memoryBounds(entry)
    assets.push({
      id: entry.id,
      kind: 'rule',
      subkind: entry.kind ?? 'memory',
      title,
      summary: distinctSummary(title, summary),
      body: claim,
      ...bounds,
      category,
      tier,
      tierDetail,
      reuses: stat.recent,
      reusesTotal: stat.total,
      lastUsedAt: stat.lastUsedAt,
      updatedAt: (entry.updatedAt ?? entry.ts ?? null) as string | null,
      evidenceCount: ev.length,
      evidence: ev,
      beforeAfter: normalizeBeforeAfter(entry.beforeAfter ?? proposal?.beforeAfter),
      shareReady,
      shareReason: shareReady
        ? (zh ? '已有来源记录且不含本机路径，可推荐给团队' : 'Backed by evidence with no local path; ready to share')
        : (zh ? '建议先补充来源或移除本机路径后再分享' : 'Add evidence and strip local paths before sharing'),
      copyPrompt: buildCopyPrompt(title, claim, 'rule', locale, { when: bounds.when ?? '', notWhen: bounds.notWhen ?? '' }),
      versions: memoryVersionHistory(entry, rawMemory),
      knowledgeState: {
        ...projectMemoryState(entry, {
          today,
          policyAction: policyMap.get(`memory:${entry.id}@${memoryHash(entry)}`)?.action ?? null,
        }),
        verification: projectVerification(projection?.verification ?? null),
        ...(projection ? { evidenceStatus: projection.evidenceStatus, evidenceIncomplete: projection.evidenceIncomplete } : {}),
      },
      verificationStatus: projection?.verification ?? null,
      ...(projection ? { evidenceStatus: projection.evidenceStatus, superseded: projection.superseded, runMissing: projection.runMissing } : {}),
      audit: {
        storageKind: 'memory',
        rawKind: entry.kind ?? 'memory',
        scope,
        proposalId: entry.proposal ?? null,
        hash: memoryHash(entry).slice(0, 12),
        forced: Boolean(proposal?.forced),
        status: entry.status ?? 'merged',
      },
    })
  }

  let generatedSkipped = 0
  for (const name of skillNames) {
    if (GENERATED_SKILLS.has(name)) {
      generatedSkipped += 1
      continue
    }
    const skill = readSkill(scope, name, opts)
    if (!skill) continue
    const skillHash = skill.hash.slice(0, 12)
    const { meta, body } = parseFrontmatter(skill.text)
    const proposal = latestMergedBySkill.get(name) ?? null
    const projection = proposal ? projectionFor(proposal, 'merged') : null
    const { tier, tierDetail } = tierForSkill(proposal, locale)
    const stat: UsageStat = usage.skills.get(name) ?? { total: 0, recent: 0, lastUsedAt: null }
    const title = meta.title || (meta.description ? `${name} · ${firstSentence(meta.description, 40)}` : name)
    const summary = distinctSummary(title, meta.description || firstSentence(body, 140) || name)
    const category = inferCategory(`${name} ${summary} ${body}`, meta)
    const ev = safeEvidence(proposal?.evidence)
    const shareReady = tier === 'T2' || tier === 'T3' || stat.total >= 2
    assets.push({
      id: `skill:${name}`,
      kind: 'playbook',
      subkind: meta.tier ?? 'skill',
      title,
      summary,
      body: body || skill.text,
      category,
      tier,
      tierDetail,
      reuses: stat.recent,
      reusesTotal: stat.total,
      lastUsedAt: stat.lastUsedAt,
      updatedAt: proposal?.appliedAt ?? proposal?.ts ?? null,
      evidenceCount: ev.length,
      evidence: ev,
      beforeAfter: normalizeBeforeAfter(proposal?.beforeAfter),
      shareReady,
      shareReason: shareReady
        ? (zh ? (tier === 'T3' ? '已通过实测核验，适合共享' : '已有复核或多次复用记录，可推荐给团队') : 'Verified or reused multiple times; ready to share')
        : (zh ? '建议先补充前后对比案例或通过实测后再分享' : 'Add a before/after example or replay check before sharing'),
      copyPrompt: buildCopyPrompt(name, body || skill.text, 'playbook', locale),
      versions: skillVersionHistory(scope, name, skill, mergedProposals, latestMergedBySkill.get(name) ?? null, opts),
      knowledgeState: {
        ...projectSkillState({ status: 'active' }, {
          policyAction: policyMap.get(`skill:${name}@${skillHash}`)?.action ?? null,
        }),
        verification: projectVerification(projection?.verification ?? null),
        ...(projection ? { evidenceStatus: projection.evidenceStatus, evidenceIncomplete: projection.evidenceIncomplete } : {}),
      },
      verificationStatus: projection?.verification ?? null,
      ...(projection ? { evidenceStatus: projection.evidenceStatus, superseded: projection.superseded, runMissing: projection.runMissing } : {}),
      audit: {
        storageKind: 'skill',
        rawKind: meta.tier ?? 'skill',
        scope,
        proposalId: proposal?.id ?? null,
        hash: skillHash,
        forced: Boolean(proposal?.forced),
        status: 'active',
      },
    })
  }

  assets.sort((a, b) => {
    if (b.reusesTotal !== a.reusesTotal) return b.reusesTotal - a.reusesTotal
    return String(b.updatedAt ?? '').localeCompare(String(a.updatedAt ?? ''))
  })

  const pending: PendingAssetView[] = []
  for (const p of pendingProposals) {
    const isSkill = p.scope === 'skill'
    const rawBody = isSkill ? (p.patch?.after ?? '') : (p.claim ?? '')
    const parsed: { meta: Record<string, string>; body: string } = isSkill ? parseFrontmatter(rawBody) : { meta: {}, body: String(rawBody) }
    const title = isSkill
      ? (p.target ? `${p.target} · ${firstSentence(parsed.meta.description || parsed.body, 36)}` : firstSentence(parsed.body, 48))
      : firstSentence(rawBody, 52)
    const ev = safeEvidence(p.evidence)
    const sessions = new Set(ev.map((e) => e.session).filter(Boolean)).size
    const tier: AssetTier = isSkill ? (p.replay ? 'T3' : p.beforeAfter ? 'T2' : 'T0') : (sessions > 0 ? 'T1' : 'T0')
    const bounds = isSkill ? {} : memoryBounds(p)
    const pendingProjection = projectionFor(p, 'pending')
    const pendingVerification = pendingProjection?.verification ?? null
    pending.push({
      id: p.id,
      sourceType: 'proposal',
      kind: isSkill ? 'playbook' : 'rule',
      title: title || p.id,
      body: parsed.body || String(rawBody),
      ...bounds,
      category: inferCategory(`${p.target ?? ''} ${rawBody}`, parsed.meta),
      reason: sessions > 0
        ? (zh ? `来自待审提案，关联 ${sessions} 次真实对话证据` : `Pending proposal backed by ${sessions} session(s)`)
        : (zh ? '来自待审提案（暂无会话证据）' : 'Pending proposal (no session evidence cited)'),
      tier,
      tool: (p.tool ?? null) as string | null,
      signalType: ev[0]?.signal ?? null,
      createdAt: p.ts ?? null,
      evidence: ev,
      beforeAfter: normalizeBeforeAfter(p.beforeAfter ?? (p.patch?.before && p.patch?.after ? { before: p.patch.before, after: p.patch.after } : null)),
      batchId: (p.batch ?? null) as string | null,
      commandHint: `nebis proposal show ${p.id} && nebis proposal accept ${p.id}`,
      knowledgeState: {
        ...projectKnowledgeState('proposal', p, {
          bucket: 'pending',
          verification: pendingVerification,
          ...(pendingProjection ? {
            evidenceStatus: pendingProjection.evidenceStatus,
            evidenceIncomplete: pendingProjection.evidenceIncomplete,
            evidenceLegacy: pendingProjection.evidenceLegacy,
          } : {}),
        }),
      },
      verificationStatus: pendingVerification,
      ...(pendingProjection ? {
        evidenceStatus: pendingProjection.evidenceStatus,
        ...(pendingProjection.wouldRefuse !== undefined ? { wouldRefuse: pendingProjection.wouldRefuse } : {}),
        runMissing: pendingProjection.runMissing,
      } : {}),
      draftProposal: p,
    })
  }

  let batchMeta: BatchMetaView | null = null
  if (openBatch && Array.isArray(openBatch.records)) {
    const batch = openBatch
    const records = batch.records as QueueRecord[]
    const learnable = records.filter((r) => isLearnable(r))
    const age = batchAge(batch, now)
    const meta: BatchMetaView = {
      id: batch.id ?? 'open-batch',
      records: records.length,
      learnable: learnable.length,
      attempts: batch.attempts ?? 0,
      ageHours: typeof age?.hours === 'number' ? age.hours : null,
    }
    batchMeta = meta
    learnable.forEach((rec, idx) => {
      const sigs = (rec.signals ?? []).filter((s): s is QueueSignal & { type: 'S1' | 'S2' } => s.type === 'S1' || s.type === 'S2')
      for (let sIdx = 0; sIdx < sigs.length; sIdx += 1) {
        const sig = sigs[sIdx]
        const refs = Array.isArray(sig.refs) ? sig.refs.filter(Boolean) : []
        const excerpt = refs.join(' · ')
        const isCorrection = sig.type === 'S2'
        const toolLabel = rec.tool || (zh ? '未知宿主' : 'unknown host')
        const isPointerOnly = /^(line|step|turn|msg):\d+$/i.test(excerpt.trim())
        const title = excerpt && !isPointerOnly
          ? firstSentence(excerpt, 52)
          : (isCorrection
              ? (zh ? `${toolLabel} 中的一次人工纠偏${excerpt ? `（${excerpt}）` : ''}` : `Correction in ${toolLabel}${excerpt ? ` (${excerpt})` : ''}`)
              : (zh ? `${toolLabel} 中的一次 ${sig.name || 'S1'} 失败${excerpt ? `（${excerpt}）` : ''}` : `${sig.name || 'S1'} failure in ${toolLabel}${excerpt ? ` (${excerpt})` : ''}`))
        const body = excerpt || (zh ? `来源：${toolLabel}（${sig.name || sig.type}）。请结合当时对话补充可复用的做法。` : `Source: ${toolLabel} (${sig.name || sig.type}). Summarize the reusable takeaway from this session.`)
        const draftId = `p-draft-${idx + 1}-${sIdx + 1}`
        pending.push({
          id: `${meta.id}:${idx}:${sIdx}`,
          sourceType: 'signal',
          kind: 'rule',
          title,
          body,
          category: inferCategory(`${sig.name ?? ''} ${excerpt}`),
          reason: isCorrection
            ? (zh ? `你在 ${toolLabel} 中纠偏了 AI，建议提炼为一条长期经验` : `You corrected the AI in ${toolLabel}; consider saving it as a rule`)
            : (zh ? `${toolLabel} 出现 ${sig.name || 'S1'} 失败，可确认是否值得记录避坑` : `${sig.name || 'S1'} failure observed in ${toolLabel}`),
          tier: rec.source === 'agent' ? 'T0' : 'T1',
          tool: rec.tool ?? null,
          signalType: sig.type,
          createdAt: rec.ts ?? batch.created ?? null,
          evidence: [{ session: rec.session ?? '', signal: sig.type, step: 1 }],
          beforeAfter: null,
          batchId: meta.id,
          commandHint: 'nebis reflect --compact',
          knowledgeState: {
            ...projectCapturedState(),
            verification: projectVerification(null),
          },
          draftProposal: {
            id: draftId,
            scope: 'memory',
            action: 'add',
            target: 'memory.jsonl',
            confidence: isCorrection ? 'medium' : 'low',
            kind: isCorrection ? 'rule' : 'gotcha',
            claim: body,
            evidence: rec.session ? [{ session: rec.session, step: 1, signal: sig.type }] : [],
          },
        })
      }
    })
  }

  let team: AssetTeamView = { configured: false, usable: false, assets: [] }
  try {
    const loaded = loadTeam({ cwd, ...(home !== undefined ? { home } : {}), ...(env !== undefined ? { env } : {}), config })
    team = {
      configured: Boolean(loaded.configured),
      usable: Boolean(loaded.usable),
      assets: (loaded.skills ?? []).map((skill) => {
        const { meta, body } = parseFrontmatter(skill.text ?? '')
        const title = meta.title || (meta.description ? `${skill.name} · ${firstSentence(meta.description, 40)}` : skill.name)
        return {
          id: `team:${skill.name}`,
          kind: 'playbook',
          title,
          summary: distinctSummary(title, meta.description || firstSentence(body, 140) || skill.name),
          body: body || skill.text || '',
          category: inferCategory(`${skill.name} ${body}`, meta),
          tier: 'T2',
          tierDetail: zh ? '团队已发布' : 'team published',
          status: skill.status ?? 'published',
          copyPrompt: buildCopyPrompt(skill.name, body || skill.text || '', 'playbook', locale),
          knowledgeState: {
            ...projectSkillState({ status: skill.status ?? 'published' }),
            verification: projectVerification(null),
          },
        }
      }),
    }
  } catch (err) {
    warnings.push(oneLine(`team: ${(err as Error).message}`))
  }

  const rules = assets.filter((a) => a.kind === 'rule').length
  const playbooks = assets.filter((a) => a.kind === 'playbook').length
  const verifiedCount = assets.filter((a) => a.tier !== 'T0').length

  let health: HealthView = {
    scope, window: { days, start: new Date(now - days * 86_400_000).toISOString(), end: new Date(now).toISOString() },
    days, totalSkills: 0, issueCount: 0, issues: [], warnings: [], note: '',
  }
  let conflicts: ConflictsView = { scope, total: 0, count: 0, items: [], warnings: [], note: '' }
  try {
    health = healthSummary(scope, cwd, { days, now, home })
  } catch (err) {
    warnings.push(oneLine(`health: ${(err as Error).message}`))
  }
  try {
    conflicts = conflictsSummary(scope, cwd, { home, env })
  } catch (err) {
    warnings.push(oneLine(`conflicts: ${(err as Error).message}`))
  }

  let auditEntries: AuditRowView[] = []
  try {
    auditEntries = buildAuditReport(scope, cwd, { now, ...(home !== undefined ? { home } : {}) }).rows
  } catch (err) {
    warnings.push(oneLine(`audit: ${(err as Error).message}`))
  }
  let decaySuggestions: DecaySuggestionView[] = []
  let governanceHistory: GovernanceHistoryView = { memory: [], policies: [] }
  try {
    const review = buildKnowledgeReview(scope, cwd, { days, now })
    const order = ['expired', 'post-read-failing', 'conflicting', 'scope-mismatch', 'unused-stale', 'expiring-soon']
    decaySuggestions = review.versions
      .filter((item: ReviewVersionLike) => item.decay?.reasonCodes?.length)
      .map((item: ReviewVersionLike): DecaySuggestionView => ({
        knowledgeId: item.knowledgeId,
        kind: item.knowledgeId.startsWith('memory:') ? 'memory' : 'skill',
        status: item.decay!.status,
        reasonCodes: item.decay!.reasonCodes,
        scopeWarnings: item.decay!.scopeWarnings,
        recommendedAction: item.decay!.recommendedAction,
        nextCommand: item.decay!.nextCommand,
      }))
      .sort((a: DecaySuggestionView, b: DecaySuggestionView) => order.indexOf(a.reasonCodes[0]) - order.indexOf(b.reasonCodes[0]) || a.knowledgeId.localeCompare(b.knowledgeId))
    governanceHistory = {
      memory: review.governance?.history ?? [],
      policies: review.governance?.policies ?? [],
    }
  } catch (err) {
    warnings.push(oneLine(`decay: ${(err as Error).message}`))
  }

  let loadedTeam: Partial<LoadedTeam> = { configured: false, usable: false, chain: [], mandatory: [], revoked: [], policy: null, skills: [] }
  let uiConfig: Partial<ResolvedConfig> = {}
  try {
    uiConfig = config
    loadedTeam = ((uiConfig.__teamState as { team?: unknown } | undefined)?.team as LoadedTeam | null | undefined) ?? loadTeam({ cwd, ...(home !== undefined ? { home } : {}), ...(env !== undefined ? { env } : {}), config: uiConfig })
  } catch {
    /* already reported via team block */
  }
  const storeOpts = { cwd, ...(home !== undefined ? { home } : {}) }
  const dropRows = (() => {
    try { return droppedTurns(scope, storeOpts) } catch { return [] }
  })()
  const captureTotal = queueRows.length + dropRows.length
  const capturedSessions = new Set(queueRows.map((r) => r?.session).filter((s) => typeof s === 'string' && s !== ''))
  const recalledSessions = new Set([
    ...usageRows.map((u) => u?.session),
    ...queueRows
      .filter((r) => {
        const artifacts = r?.artifacts as { skills_used?: unknown } | null | undefined
        return Array.isArray(artifacts?.skills_used) && artifacts.skills_used.length > 0
      })
      .map((r) => r?.session),
  ].filter((s) => typeof s === 'string' && s !== ''))
  const penalties = effectivenessPenalties(scope, cwd, { days, now, home })
  const activeMandatoryItems = (loadedTeam.skills ?? [])
    .filter((skill) => skill.mandatory === true && skill.status !== 'deprecated')
    .map((skill) => {
      const line = JSON.stringify({
        scope: 'team',
        kind: tierOf(skill.text ?? '') ?? 'skill',
        assetClass: 'policy',
        mandatory: true,
        id: skill.name,
        text: descriptionOf(skill.text ?? ''),
        file: `$NEBIS_TEAM_DIR/skills/${skill.name}/SKILL.md`,
      })
      return { bytes: Buffer.byteLength(line) + 1 }
    })
  const mandatoryBudget = evaluateMandatoryBudget(activeMandatoryItems, uiConfig)
  const pendingTransaction = (() => {
    const file = txJournalPath(scope, storeOpts)
    if (!exists(file)) return null
    try {
      const tx = readPendingStoreTx(scope, storeOpts)
      return tx
        ? { status: tx.phase, txId: tx.txId, proposalId: tx.proposalId ?? null }
        : null
    } catch (err) {
      return {
        status: 'corrupted',
        txId: null,
        proposalId: null,
        detail: err instanceof StoreRecoveryError ? err.message : String((err as { message?: unknown } | null)?.message ?? err),
      }
    }
  })()
  const governance: GovernanceView = {
    team: {
      configured: Boolean(loadedTeam.configured),
      usable: Boolean(loadedTeam.usable),
      chain: Array.isArray(loadedTeam.chain) ? loadedTeam.chain : [],
      policyHash: loadedTeam.policyHash ?? null,
      mandatoryCount: (loadedTeam.mandatory ?? []).length,
      mandatoryBudget,
      revokedCount: (loadedTeam.revoked ?? []).length,
      requireDigest: Boolean(loadedTeam.policy?.skills?.requireDigest),
      requireSignature: Boolean(loadedTeam.policy?.skills?.requireSignature),
      requireIsolation: Boolean(loadedTeam.policy?.replay?.requireIsolation),
    },
    channels: {
      capture: {
        captured: queueRows.length,
        dropped: dropRows.length,
        total: captureTotal,
        successRate: captureTotal > 0 ? Number((queueRows.length / captureTotal).toFixed(4)) : null,
      },
      recall: {
        sessionsWithCapture: capturedSessions.size,
        sessionsWithRecall: recalledSessions.size,
        usageEvents: usageRows.length,
        injectionRate:
          capturedSessions.size > 0
            ? Number(Math.min(1, recalledSessions.size / capturedSessions.size).toFixed(4))
            : null,
      },
    },
    pendingTransaction,
    ineffectiveSkills: [...penalties.entries()].map(([name, info]) => ({ name, ...info })),
  }
  let controlPlane: ControlPlaneView
  try {
    controlPlane = buildControlPlaneView({
      scope,
      cwd,
      ...(home !== undefined ? { home } : {}),
      ...(env !== undefined ? { env } : {}),
      config,
      team: loadedTeam,
    })
  } catch {
    controlPlane = {
      preset: 'balanced',
      enforcementTier: 'tier0-admission-only',
      pinnedSkills: 0,
      quarantinedSkills: 0,
      observedViolations: 0,
      skills: [],
    }
  }

  return {
    scope,
    locale,
    source: 'store',
    generatedAt: new Date(now).toISOString(),
    days,
    projectName: scope === 'project' ? path.basename(cwd) : (zh ? '个人库' : 'Personal'),
    summary: {
      totalAssets: assets.length,
      rules,
      playbooks,
      reusesInWindow: usage.reusesInWindow,
      reusesTotal: usage.reusesTotal,
      pendingCount: pending.length,
      teamCount: team.assets.length,
      verifiedCount,
      generatedSkipped,
    },
    assets,
    pending,
    team,
    health,
    conflicts,
    governance,
    controlPlane,
    auditEntries,
    decaySuggestions,
    governanceHistory,
    audit: {
      version: VERSION,
      storePath: paths.root,
      storeExists,
      batch: batchMeta,
      usageRows: usageRows.length,
      memorySkillReads: usage.memorySkillReads,
      queueTokensIn,
      queueTokensOut,
      queueRecords: queueRows.length,
      mergedProposals: mergedProposals.length,
    },
    warnings,
    note: zh
      ? '只读本地快照，不包含网络请求。页面内的编辑与收进操作仅用于预览，不会直接修改 .nebis/ 文件。'
      : 'Read-only local snapshot with no network calls. In-page edits and captures stay in preview and never modify .nebis/ directly.',
  }
}

/** Curated example view (engineering + non-engineering) clearly marked as non-real data. */
