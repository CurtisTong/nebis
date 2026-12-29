import { sha256Bytes } from './util.js'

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
export function dayOf(value: any) {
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
export function lifecycleOf(entry: any, today: any = null) {
  if (!entry || typeof entry !== 'object') return 'unreadable'
  if (entry.status === 'retired') return 'retired'
  if (entry.status === 'rolled_back') return 'rolled_back'
  if (entry.status === 'superseded') return 'superseded'
  if (entry.status !== 'merged') return 'proposed'
  const now = today ?? new Date().toISOString().slice(0, 10)
  const from = dayOf(entry.validFrom)
  if (from && from > now) return 'scheduled'
  const until = dayOf(entry.validUntil)
  // `validUntil` is the last day the claim applies, so it is expired the day
  // after. A date that equals today is still valid — retiring at midnight of the
  // day it was written for would make the field mean something else.
  if (until && until < now) return 'expired'
  return 'active'
}

/** Only these entries belong in what the agent reads. */
export function activeMemory(entries: any, today: any = null) {
  return (Array.isArray(entries) ? entries : []).filter((entry: any) => lifecycleOf(entry, today) === 'active')
}

/** Counts per lifecycle, for `status` and `doctor`. */
export function lifecycleSummary(entries: any, today: any = null) {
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
export function independentEvidenceOf(entry: any) {
  const evidence = Array.isArray(entry?.evidence) ? entry.evidence.filter(Boolean) : []
  const seenSessions = new Set()
  const seenTasks = new Set()
  const independent: any[] = []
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

export function confidenceOf(entry: any) {
  const { evidence, independent, duplicateSessions, duplicateTasks } = independentEvidenceOf(entry)
  const observations = independent.length
  const mechanical = independent.some((item: any) => item.signal === 'S1')
  const projects = Array.isArray(entry?.promotedFrom) ? entry.promotedFrom.filter(Boolean).length : 0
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
export function confidenceWordOf(entry: any) {
  const { confidence } = confidenceOf(entry)
  if (confidence >= 0.7) return 'high'
  if (confidence >= 0.45) return 'medium'
  return 'low'
}

const CONFIDENCE_RANK = Object.freeze({ low: 0, medium: 1, high: 2 })

/**
 * Distinguish a proposal's declared confidence from its evidence-derived
 * confidence without altering the proposal object.
 */
export function evaluateConfidence(entry: any) {
  const declared = typeof entry?.confidence === 'string' && Object.hasOwn(CONFIDENCE_RANK, entry.confidence)
    ? entry.confidence
    : null
  const derivedResult = confidenceOf(entry)
  const derived = confidenceWordOf(entry)
  const overclaimed = declared !== null && (CONFIDENCE_RANK as any)[declared] > (CONFIDENCE_RANK as any)[derived]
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
export function supersedesOf(entry: any) {
  return typeof entry?.supersedes === 'string' && entry.supersedes !== '' ? entry.supersedes : null
}

/** Total order for a lifecycle list: active first, dead last, stable inside. */
export function lifecycleRank(state: any) {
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
export function isFixture(proposal: any) {
  return proposal?.kind === 'fixture'
}
