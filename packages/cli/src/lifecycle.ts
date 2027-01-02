import { sha256Bytes } from './util.js'

export type LifecycleState = 'unreadable' | 'retired' | 'rolled_back' | 'superseded' | 'proposed' | 'scheduled' | 'expired' | 'active'
export type ConfidenceWord = 'low' | 'medium' | 'high'
/** SPEC-49: deterministic freshness tiers and their default lifetimes (days). */
export type FreshnessClass = 'ephemeral' | 'standard' | 'evergreen'
export type FreshnessState = 'fresh' | 'aging' | 'stale' | 'expired'

export const FRESHNESS_TTL_DAYS: Readonly<Record<FreshnessClass, number | null>> = Object.freeze({
  ephemeral: 30,
  standard: 90,
  evergreen: null,
})

export interface FreshnessOptions {
  nowMs?: number
  lastUsedMs?: number | null
  expiryWindowDays?: number
  staleDays?: number
  pathMissing?: boolean
}

export interface LifecycleEntry {
  status?: unknown
  validFrom?: unknown
  validUntil?: unknown
  evidence?: unknown
  promotedFrom?: unknown
  confidence?: unknown
  supersedes?: unknown
  kind?: unknown
}

export interface EvidenceItem {
  session?: unknown
  taskId?: unknown
  signal?: unknown
  [key: string]: unknown
}

export interface IndependentEvidence {
  evidence: EvidenceItem[]
  independent: EvidenceItem[]
  duplicateSessions: number
  duplicateTasks: number
  distinctSessions: number
  distinctTasks: number
}

export interface ConfidenceBasis {
  observations: number
  rawObservations: number
  duplicateSessions: number
  duplicateTasks: number
  mechanical: boolean
  projects: number
}

export interface ConfidenceResult {
  confidence: number
  basis: ConfidenceBasis
}

/**
 * Memory lifecycle.
 *
 * A claim is not true forever. A skill body carries its own version fence — the
 * hash and the version history — but a memory row had only `status`, so the two
 * ways a claim dies quietly were invisible: it stopped applying (a JDK pin for a
 * build that no longer uses that JDK) or it was never true yet (a rule adopted
 * ahead of the migration that makes it true).
 *
 * Two optional dates fix that, and are the only new state:
 *
 *   validFrom   the claim starts applying (absent: it always did)
 *   validUntil  the claim stops applying (absent: no known end)
 *
 * Everything else here is *derived* and never stored, because the audit was
 * right about confidence: a number an agent types into its own proposal is not
 * evidence of anything. `confidenceOf` computes it from the observations the
 * proposal already had to cite, so it cannot be inflated without inventing
 * evidence — which the gate already refuses.
 */

/** The date component of an ISO string, or null when it is not a usable date. */
export function dayOf(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const match = /^(\d{4}-\d{2}-\d{2})/.exec(value)
  if (!match) return null
  const day = match[1]
  const parsed = Date.parse(`${day}T00:00:00Z`)
  return Number.isFinite(parsed) ? day : null
}

/**
 * Where a memory row sits in its life.
 *
 * `status` says what a human or the kernel did to it; the dates say whether it
 * still applies. Both are needed: an `expired` claim is still merged (nobody
 * retired it), and a `retired` claim is retired whatever its dates say.
 */
export function lifecycleOf(entry: unknown, today: string | null = null): LifecycleState {
  if (!entry || typeof entry !== 'object') return 'unreadable'
  const row = entry as LifecycleEntry
  if (row.status === 'retired') return 'retired'
  if (row.status === 'rolled_back') return 'rolled_back'
  if (row.status === 'superseded') return 'superseded'
  if (row.status !== 'merged') return 'proposed'
  const now = today ?? new Date().toISOString().slice(0, 10)
  const from = dayOf(row.validFrom)
  if (from && from > now) return 'scheduled'
  const until = dayOf(row.validUntil)
  // `validUntil` is the last day the claim applies, so it is expired the day
  // after. A date that equals today is still valid — retiring at midnight of the
  // day it was written for would make the field mean something else.
  if (until && until < now) return 'expired'
  return 'active'
}

/**
 * SPEC-49: deterministic freshness classification.
 *
 * `expired` follows the lifecycle date; `stale` covers the expiry warning
 * window, declared project paths that disappeared, and long-unused entries;
 * `aging` is the earlier warning band. No randomness, clock reads when `nowMs`
 * is supplied, or I/O happen here.
 */
export function computeFreshness(entry: unknown, options: FreshnessOptions = {}): FreshnessState {
  const nowMs = typeof options.nowMs === 'number' && Number.isFinite(options.nowMs) ? options.nowMs : Date.now()
  const expiryWindowDays = typeof options.expiryWindowDays === 'number' && Number.isFinite(options.expiryWindowDays)
    ? Math.max(0, options.expiryWindowDays)
    : 7
  const staleDays = typeof options.staleDays === 'number' && Number.isFinite(options.staleDays)
    ? Math.max(0, options.staleDays)
    : 30
  const today = new Date(nowMs).toISOString().slice(0, 10)
  if (lifecycleOf(entry, today) === 'expired') return 'expired'
  const until = dayOf((entry as LifecycleEntry | null | undefined)?.validUntil)
  let daysToExpiry = Infinity
  if (until) {
    const expiryMs = Date.parse(`${until}T00:00:00Z`)
    const todayMs = Date.parse(`${today}T00:00:00Z`)
    daysToExpiry = Math.round((expiryMs - todayMs) / 86400000)
  }
  let lastUsedMs = typeof options.lastUsedMs === 'number' && Number.isFinite(options.lastUsedMs)
    ? options.lastUsedMs
    : null
  if (lastUsedMs === null) {
    const createdAt = Date.parse((entry as { ts?: unknown } | null | undefined)?.ts as string)
    lastUsedMs = Number.isFinite(createdAt) ? createdAt : nowMs
  }
  const idleDays = Math.max(0, (nowMs - lastUsedMs) / 86400000)
  if (daysToExpiry <= expiryWindowDays || options.pathMissing === true || idleDays > staleDays) return 'stale'
  if (idleDays > staleDays * 0.6 || daysToExpiry <= expiryWindowDays * 2) return 'aging'
  return 'fresh'
}

/** Only these entries belong in what the agent reads. */
export function activeMemory<T extends readonly unknown[]>(entries: T, today: string | null = null): T {
  return (Array.isArray(entries) ? entries : []).filter((entry: unknown) => lifecycleOf(entry, today) === 'active') as unknown as T
}

/** Counts per lifecycle, for `status` and `doctor`. */
export function lifecycleSummary(entries: unknown, today: string | null = null): Record<string, number> {
  const counts: Record<string, number> = { active: 0, scheduled: 0, expired: 0, retired: 0, rolled_back: 0, superseded: 0, proposed: 0 }
  for (const entry of Array.isArray(entries) ? entries : []) {
    const state = lifecycleOf(entry, today)
    counts[state] = (counts[state] ?? 0) + 1
  }
  return counts
}

/**
 * A confidence the kernel computes, not one an agent asserts.
 *
 * The inputs are the ones the proposal could not avoid producing: how many
 * observations it cited, whether any of them was mechanical (S1 — a compiler or
 * a test said so, not a person), and whether the same claim was independently
 * seen in more than one repository (a promotion). There is no term for "the
 * model felt sure", because that is the term the whole project exists to remove.
 *
 * `replay` is accepted for future use and deliberately unused: a replay measures
 * a skill body, and a memory claim has none.
 */
/**
 * Deduplicate proposal evidence by independent session (and taskId when
 * present) so multiple citations from the same session or task cannot inflate
 * derived confidence.
 */
export function independentEvidenceOf(entry: unknown): IndependentEvidence {
  const rawEvidence = (entry as LifecycleEntry | null | undefined)?.evidence
  const evidence: EvidenceItem[] = Array.isArray(rawEvidence) ? rawEvidence.filter(Boolean) as EvidenceItem[] : []
  const seenSessions = new Set<string>()
  const seenTasks = new Set<string>()
  const independent: EvidenceItem[] = []
  let duplicateSessions = 0
  let duplicateTasks = 0
  for (const item of evidence) {
    const session = typeof item?.session === 'string' && item.session.trim() !== '' ? item.session.trim() : null
    const taskId = typeof item?.taskId === 'string' && item.taskId.trim() !== '' ? item.taskId.trim() : null
    if (session && seenSessions.has(session)) {
      duplicateSessions += 1
      continue
    }
    if (taskId && seenTasks.has(taskId)) {
      duplicateTasks += 1
      continue
    }
    if (session) seenSessions.add(session)
    if (taskId) seenTasks.add(taskId)
    independent.push(item)
  }
  return {
    evidence,
    independent,
    duplicateSessions,
    duplicateTasks,
    distinctSessions: seenSessions.size,
    distinctTasks: seenTasks.size,
  }
}

export function confidenceOf(entry: unknown): ConfidenceResult {
  const { evidence, independent, duplicateSessions, duplicateTasks } = independentEvidenceOf(entry)
  const observations = independent.length
  const mechanical = independent.some((item) => item.signal === 'S1')
  const promotedFrom = (entry as LifecycleEntry | null | undefined)?.promotedFrom
  const projects = Array.isArray(promotedFrom) ? promotedFrom.filter(Boolean).length : 0
  let score = 0.25 + 0.1 * Math.min(observations, 4)
  if (mechanical) score += 0.1
  if (projects >= 2) score += 0.1
  // Never 1.0: a claim is context, and "certain" would tell the agent to stop
  // checking it against the code, which the generated skill explicitly asks it
  // not to do.
  score = Math.min(0.95, Math.max(0.05, score))
  return {
    confidence: Number(score.toFixed(2)),
    basis: {
      observations,
      rawObservations: evidence.length,
      duplicateSessions,
      duplicateTasks,
      mechanical,
      projects,
    },
  }
}

/**
 * The word `confidenceOf` supports, so a derived number can be compared with
 * the word a proposal declares.
 *
 * The bands follow from the formula rather than from taste: `low` is an anecdote
 * (zero or one observation, nothing mechanical), `medium` is a pattern (two or
 * more observations, or one that was mechanical), and `high` needs the evidence
 * to be both wide and mechanical — three observations plus a promotion, or four
 * with a mechanical signal. A proposal may declare less than this and lose
 * nothing; declaring more is an overclaim, which the gate escalates.
 */
export function confidenceWordOf(entry: unknown): ConfidenceWord {
  const { confidence } = confidenceOf(entry)
  if (confidence >= 0.7) return 'high'
  if (confidence >= 0.45) return 'medium'
  return 'low'
}

const CONFIDENCE_RANK: Readonly<Record<ConfidenceWord, number>> = Object.freeze({ low: 0, medium: 1, high: 2 })

/**
 * Distinguish a proposal's declared confidence from its evidence-derived
 * confidence without altering the proposal object.
 */
export function evaluateConfidence(entry: unknown) {
  const row = entry as LifecycleEntry | null | undefined
  const declared = typeof row?.confidence === 'string' && Object.hasOwn(CONFIDENCE_RANK, row.confidence)
    ? row.confidence as ConfidenceWord
    : null
  const derivedResult = confidenceOf(entry)
  const derived = confidenceWordOf(entry)
  const overclaimed = declared !== null && CONFIDENCE_RANK[declared] > CONFIDENCE_RANK[derived]
  return {
    declared,
    derived,
    score: derivedResult.confidence,
    overclaimed,
    basis: derivedResult.basis,
  }
}

/**
 * The id of the row a memory entry supersedes, if any.
 *
 * `amendMemory` writes `supersedes: <old id>` on the replacement, so a chain is
 * readable in one direction. A claim that was never amended has none.
 */
export function supersedesOf(entry: unknown): string | null {
  const supersedes = (entry as LifecycleEntry | null | undefined)?.supersedes
  return typeof supersedes === 'string' && supersedes !== '' ? supersedes : null
}

/** Total order for a lifecycle list: active first, dead last, stable inside. */
export function lifecycleRank(state: string): number {
  return ['active', 'scheduled', 'expired', 'retired', 'rolled_back', 'superseded', 'proposed', 'unreadable'].indexOf(state)
}

/**
 * A proposal a maintainer filed to exercise the kernel, not one the loop learned.
 *
 * The mark is `kind: 'fixture'`, the same field the generated skill renders as
 * `[fixture]`, so it survives accept and rollback and stays visible in the
 * store. It is deliberately explicit: the store cannot tell a real claim from a
 * test one, and guessing from a short session id would also catch the kernel's
 * own smoke checks — every one of them cites `session: 's'`.
 */
export function isFixture(proposal: unknown): boolean {
  return (proposal as LifecycleEntry | null | undefined)?.kind === 'fixture'
}
