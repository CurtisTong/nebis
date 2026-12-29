/**
 * Recall result contract (SPEC-18): additive details per hit/selected item.
 *
 * Everything here is derived from data already loaded for recall. It does not
 * change ranking, budgets, prompt text or exposure writes, and never includes
 * private filesystem paths or evidence session IDs.
 */
import { dayOf } from './lifecycle.js'
import { normalizeExpiryWindow, projectMemoryState, projectSkillState } from './knowledge-state.js'

export const RECALL_CONTRACT = Object.freeze({ name: 'nebis.recall', version: 1 })

export interface RecallContractInfo {
  name: string
  version: number
  mode: string
}

export interface RecallRanking {
  source?: string
  factor?: number
  reason?: string
  tasks?: number
  taskType?: string
  manualOnly?: boolean
  [key: string]: unknown
}

export interface RecallMatch {
  lexicalScore?: number
  semanticScore?: number
  bm25Score?: number
  stemScore?: number
  groups?: number[]
  aliases?: unknown
  [key: string]: unknown
}

export interface RecallReview {
  status?: string | null
  proposalId?: string | null
  proposalHash?: string | null
  evidenceCount?: number
  verificationTier?: string | null
  promoted?: boolean
  mandatory?: boolean
  packageDigest?: string | null
  expectedHash?: string | null
  packageCoverage?: string | null
}

export interface RecallApplicability {
  paths?: string[]
  taskTypes?: string[]
  os?: string[]
  stack?: string[]
  matchedPaths?: string[]
  [key: string]: unknown
}

/** The loaded memory/skill seed a recall detail is derived from. */
export interface RecallSeed {
  kind?: string
  id?: string
  scope?: string
  tier?: string | null
  review?: RecallReview | null
  applicability?: RecallApplicability | null
  validFrom?: string | null
  validUntil?: string | null
  confidence?: number | null
  conflict?: boolean
  duplicate?: boolean
  lifecycleState?: string
  rawStatus?: string
  when?: string | null
  notWhen?: string | null
  recordedAt?: string | null
  [key: string]: unknown
}

/** The candidate hit the recall details describe. */
export interface RecallHit {
  version?: string | null
  knowledgeId?: string
  match?: RecallMatch | null
  score?: number
  confidence?: number | null
  mandatory?: boolean
  tier?: string | null
  text?: string
  when?: string | null
  notWhen?: string | null
  ranking?: RecallRanking | null
  matchedPaths?: unknown
  [key: string]: unknown
}

export interface RecallNotice {
  code: string
  severity: 'warning' | 'info'
  message: string
}

export function recallContract(mode: string): RecallContractInfo {
  return { name: RECALL_CONTRACT.name, version: RECALL_CONTRACT.version, mode }
}

function strings(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string').slice() : []
}

function expiresSoon(validUntil: unknown, now: number, windowDays: number): boolean {
  const until = dayOf(validUntil)
  if (!until) return false
  const today = new Date(now).toISOString().slice(0, 10)
  const delta = Math.round((Date.parse(`${until}T00:00:00Z`) - Date.parse(`${today}T00:00:00Z`)) / 86400000)
  return delta >= 0 && delta <= windowDays
}

function reviewOf(seed: RecallSeed) {
  const review: RecallReview = seed.review ?? {}
  return {
    status: review.status ?? null,
    proposalId: review.proposalId ?? null,
    proposalHash: review.proposalHash ?? null,
    evidenceCount: typeof review.evidenceCount === 'number' && Number.isInteger(review.evidenceCount) ? review.evidenceCount : 0,
    verificationTier: review.verificationTier ?? null,
    promoted: review.promoted === true,
    mandatory: review.mandatory === true,
    packageDigest: review.packageDigest ?? null,
    expectedHash: review.expectedHash ?? null,
    packageCoverage: review.packageCoverage ?? null,
  }
}

export function buildRecallDetails({ seed, hit, now, expiryWindowDays = 7, policyAction = null }: {
  seed: RecallSeed
  hit: RecallHit
  now: number
  expiryWindowDays?: number
  policyAction?: string | null
}) {
  const windowDays = normalizeExpiryWindow(expiryWindowDays)
  const version = hit.version ?? null
  const knowledgeId = hit.knowledgeId ?? `${seed.kind}:${seed.id}@${version}`
  const match = hit.match ?? null
  const channels: string[] = []
  if (hit.mandatory === true) channels.push('mandatory')
  if ((match?.lexicalScore ?? 0) > 0) channels.push('lexical')
  if ((match?.semanticScore ?? 0) > 0) channels.push('semantic')
  if (Array.isArray(match?.aliases) && match.aliases.length > 0) channels.push('alias')
  if (channels.length === 0 && typeof hit.score === 'number' && hit.score > 0) channels.push('score')

  const declared = seed.applicability ?? {}
  const matchedPaths = strings(hit.matchedPaths ?? declared.matchedPaths)
  const validFrom = seed.validFrom ?? null
  const validUntil = seed.validUntil ?? null
  const soon = seed.kind === 'memory' && expiresSoon(validUntil, now, windowDays)
  const confidence = typeof hit.confidence === 'number' ? hit.confidence : (typeof seed.confidence === 'number' ? seed.confidence : null)

  const projectedState = seed.kind === 'memory'
    ? projectMemoryState(
        { status: seed.review?.status ?? 'merged', validFrom, validUntil },
        { today: now, expiryWindowDays: windowDays, policyAction },
      ).state
    : projectSkillState({ status: seed.lifecycleState ?? seed.rawStatus ?? 'active' }, { policyAction }).state

  const notices: RecallNotice[] = []
  if (seed.conflict === true) {
    notices.push({ code: 'conflict', severity: 'warning', message: 'Conflicts with another active rule; review with nebis conflicts.' })
  }
  if (seed.duplicate === true) {
    notices.push({ code: 'duplicate', severity: 'info', message: 'Another active item shares this normalized claim and was deduplicated; review duplicates before relying on it.' })
  }
  if (projectedState === 'Paused') {
    notices.push({
      code: 'paused',
      severity: 'warning',
      message: policyAction === 'pause'
        ? 'Paused by governance policy; withheld from automatic recall and available only for manual review.'
        : 'Not currently active; withheld from automatic recall.',
    })
  }
  if (soon) {
    notices.push({ code: 'expiring-soon', severity: 'info', message: `Valid until ${validUntil}; review or extend before it expires.` })
  }
  if (confidence !== null && confidence < 0.45) {
    notices.push({ code: 'low-confidence', severity: 'info', message: `Confidence ${confidence} is low; verify before relying on it.` })
  }
  const readCommand = `nebis usage ${seed.kind} ${seed.id}${seed.scope === 'project' ? '' : ` --scope ${seed.scope}`}`
  return {
    knowledgeId,
    content: {
      kind: seed.kind,
      id: seed.id,
      version,
      scope: seed.scope,
      tier: seed.tier ?? hit.tier ?? null,
      text: hit.text,
    },
    reason: {
      code: hit.mandatory === true ? 'mandatory-policy' : 'matched',
      channels,
      score: hit.score,
      lexicalScore: match?.lexicalScore ?? null,
      semanticScore: match?.semanticScore ?? null,
      groups: Array.isArray(match?.groups) ? match.groups.slice() : [],
      aliases: strings(match?.aliases),
      ranking: hit.ranking ?? null,
    },
    applicability: {
      scope: seed.scope,
      when: seed.when ?? hit.when ?? null,
      notWhen: seed.notWhen ?? hit.notWhen ?? null,
      paths: strings(declared.paths),
      taskTypes: strings(declared.taskTypes),
      os: strings(declared.os),
      stack: strings(declared.stack),
      matchedPaths,
    },
    provenance: {
      source: seed.scope,
      kind: seed.kind,
      version,
      confidence,
      recordedAt: seed.recordedAt ?? null,
      review: reviewOf(seed),
    },
    lifecycle: {
      state: seed.lifecycleState ?? seed.rawStatus ?? 'active',
      projectedState,
      validFrom,
      validUntil,
      expiringSoon: soon,
    },
    notices,
    feedback: {
      readCommand,
      recorded: null,
      note: 'Recorded reads stay local; corrections are captured through host hooks and reviewed as proposals.',
    },
  }
}

/** Additive details attached to a recalled hit or selected item. */
export type RecallDetails = ReturnType<typeof buildRecallDetails>
