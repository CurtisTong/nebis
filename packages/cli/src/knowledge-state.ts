/**
 * Unified knowledge state projection (SPEC-19).
 *
 * External lifecycle states are a projection over existing storage enums; the
 * on-disk formats (`memory.jsonl`, proposal files, skills/team manifests) do
 * not change. Verification is a separate, orthogonal property and is never
 * folded into the lifecycle state.
 */
import { dayOf, lifecycleOf } from './lifecycle.js'

export type KnowledgeState = 'Captured' | 'Proposed' | 'Active' | 'Expiring' | 'Paused' | 'Archived' | 'Revoked'

export const KNOWLEDGE_STATES: readonly KnowledgeState[] = Object.freeze([
  'Captured',
  'Proposed',
  'Active',
  'Expiring',
  'Paused',
  'Archived',
  'Revoked',
] as KnowledgeState[])

interface InternalStateMap {
  memory: Record<string, KnowledgeState>
  proposal: Record<string, KnowledgeState>
  skill: Record<string, KnowledgeState>
  captured: { queued: KnowledgeState }
}

/** Internal enum values mapped to the external projection, for docs/tests. */
export const INTERNAL_STATE_MAP: InternalStateMap = Object.freeze({
  memory: Object.freeze({
    proposed: 'Proposed',
    merged_active: 'Active',
    merged_expiring: 'Expiring',
    merged_scheduled: 'Paused',
    merged_expired: 'Archived',
    paused: 'Paused',
    retired: 'Archived',
    superseded: 'Archived',
    rolled_back: 'Revoked',
  }),
  proposal: Object.freeze({
    pending: 'Proposed',
    draft: 'Proposed',
    merged: 'Active',
    rejected: 'Archived',
    rolled_back: 'Revoked',
  }),
  skill: Object.freeze({
    active: 'Active',
    published: 'Active',
    proposed: 'Proposed',
    deprecated: 'Archived',
    archived: 'Archived',
    historical: 'Archived',
    revoked: 'Revoked',
    rolled_back: 'Revoked',
  }),
  captured: Object.freeze({
    queued: 'Captured',
  }),
})

function todayOf(value: unknown): string {
  if (typeof value === 'string') {
    const day = dayOf(value)
    if (typeof day === 'string' && day) return day
  }
  if (value instanceof Date && Number.isFinite(value.getTime())) return value.toISOString().slice(0, 10)
  if (typeof value === 'number' && Number.isFinite(value)) return new Date(value).toISOString().slice(0, 10)
  return new Date().toISOString().slice(0, 10)
}

function expiresSoon(validUntil: unknown, today: string, windowDays: number): boolean {
  const until = dayOf(validUntil)
  if (!until) return false
  const delta = Math.round((Date.parse(`${until}T00:00:00Z`) - Date.parse(`${today}T00:00:00Z`)) / 86400000)
  return delta >= 0 && delta <= windowDays
}

export function normalizeExpiryWindow(value: unknown): number {
  const days = Number(value)
  return Number.isSafeInteger(days) && days >= 1 && days <= 365 ? days : 7
}

/** Project an internal queue/observation record that has not become a proposal. */
export function projectCapturedState(_record: unknown = undefined, _options: unknown = undefined) {
  return {
    state: INTERNAL_STATE_MAP.captured.queued,
    reason: 'queued-observation',
    internal: { status: 'queued' },
  }
}

/**
 * Project a memory row. `policyAction` is the active governance action for this
 * exact version (`pause` makes a merged active claim Paused; `demote` does not
 * change lifecycle).
 */
export function projectMemoryState(
  entry: unknown,
  { today = null, expiryWindowDays = 7, policyAction = null }: { today?: unknown; expiryWindowDays?: unknown; policyAction?: unknown } = {},
) {
  if (!entry || typeof entry !== 'object') throw new TypeError('projectMemoryState needs a memory entry')
  const item = entry as Record<string, unknown>
  const day = todayOf(today)
  const windowDays = normalizeExpiryWindow(expiryWindowDays)
  const lifecycle = lifecycleOf(entry, day)
  const status = typeof item.status === 'string' ? item.status : null
  const validFrom = typeof item.validFrom === 'string' ? item.validFrom : null
  const validUntil = typeof item.validUntil === 'string' ? item.validUntil : null
  const soon = lifecycle === 'active' && expiresSoon(validUntil, day, windowDays)
  const detail = {
    status,
    lifecycle,
    ...(policyAction ? { policyAction } : {}),
  }
  const base = {
    internal: detail,
    validFrom,
    validUntil,
    expiringSoon: soon,
  }
  if (status === 'rolled_back' || lifecycle === 'rolled_back') {
    return { ...base, state: INTERNAL_STATE_MAP.memory.rolled_back, reason: 'rolled-back' }
  }
  if (status === 'retired' || lifecycle === 'retired') {
    return { ...base, state: INTERNAL_STATE_MAP.memory.retired, reason: 'retired' }
  }
  if (status === 'superseded' || lifecycle === 'superseded') {
    return { ...base, state: INTERNAL_STATE_MAP.memory.superseded, reason: 'superseded' }
  }
  if (status === 'proposed' || lifecycle === 'proposed') {
    return { ...base, state: INTERNAL_STATE_MAP.memory.proposed, reason: 'proposed' }
  }
  if (lifecycle === 'expired') {
    return { ...base, state: INTERNAL_STATE_MAP.memory.merged_expired, reason: 'expired' }
  }
  if (lifecycle === 'scheduled') {
    return { ...base, state: INTERNAL_STATE_MAP.memory.merged_scheduled, reason: 'scheduled-not-yet-effective' }
  }
  if (policyAction === 'pause') {
    return { ...base, state: INTERNAL_STATE_MAP.memory.paused, reason: 'governance-pause' }
  }
  if (soon) {
    return { ...base, state: INTERNAL_STATE_MAP.memory.merged_expiring, reason: 'expiring-soon' }
  }
  return { ...base, state: INTERNAL_STATE_MAP.memory.merged_active, reason: 'merged-active' }
}

/** Project a proposal record (pending/merged/rejected/rolled_back buckets). */
export function projectProposalState(
  proposal: unknown,
  { bucket = null }: { bucket?: string | null } = {},
) {
  if (!proposal || typeof proposal !== 'object') throw new TypeError('projectProposalState needs a proposal')
  const item = proposal as Record<string, unknown>
  const rawStatus = typeof item.status === 'string' ? item.status : null
  const key = bucket ??
    (rawStatus !== null && ['pending', 'merged', 'rejected', 'rolled_back'].includes(rawStatus) ? rawStatus :
      rawStatus !== null && ['proposed', 'draft', 'pending'].includes(rawStatus) ? 'pending' :
        rawStatus === 'active' ? 'merged' : rawStatus)
  const state = (key !== null ? INTERNAL_STATE_MAP.proposal[key] : undefined) ?? INTERNAL_STATE_MAP.proposal.pending
  return {
    state,
    reason: key === 'pending' ? 'awaiting-review' : `proposal-${key}`,
    internal: { status: rawStatus, bucket: bucket ?? null },
  }
}

/** Project a local or team skill (or a stored historical version). */
export function projectSkillState(
  skill: unknown,
  { current = true, policyAction = null }: { current?: boolean; policyAction?: unknown } = {},
) {
  if (skill && typeof skill !== 'object') throw new TypeError('projectSkillState needs a skill object or null')
  const item = (skill ?? {}) as Record<string, unknown>
  const detail = {
    status: item.status ?? null,
    current,
    ...(policyAction ? { policyAction } : {}),
  }
  if (current === false) {
    return { state: INTERNAL_STATE_MAP.skill.historical, reason: 'historical-version', internal: { ...detail, status: item.status ?? null, current: false } }
  }
  const status = typeof item.status === 'string' ? item.status : 'active'
  if (status === 'revoked' || status === 'rolled_back') {
    return { state: INTERNAL_STATE_MAP.skill.revoked, reason: `skill-${status}`, internal: { ...detail, status } }
  }
  if (status === 'deprecated' || status === 'archived' || status === 'retired') {
    return { state: INTERNAL_STATE_MAP.skill.deprecated, reason: `skill-${status}`, internal: { ...detail, status } }
  }
  if (status === 'proposed' || status === 'pending') {
    return { state: INTERNAL_STATE_MAP.skill.proposed, reason: 'awaiting-review', internal: { ...detail, status } }
  }
  if (policyAction === 'pause') {
    return { state: 'Paused', reason: 'governance-pause', internal: { ...detail, status } }
  }
  return {
    state: INTERNAL_STATE_MAP.skill[status] ?? INTERNAL_STATE_MAP.skill.active,
    reason: status === 'published' ? 'team-published' : 'current-skill',
    internal: { ...detail, status },
  }
}

/**
 * Orthogonal verification projection. It never turns into a lifecycle state;
 * structural (L1), behavioral (L2) and effect (L3) evidence remain separate
 * from whether a rule is Active, Expiring, Paused, Archived or Revoked.
 */
export function projectVerification(verification: unknown = null) {
  if (!verification || typeof verification !== 'object') {
    return { level: 'unverified', verified: false, status: 'unverified', label: 'unverified' }
  }
  const item = verification as Record<string, unknown>
  const status = typeof item.status === 'string' ? item.status : 'unverified'
  let level: unknown = item.level ?? item.verificationLevel
  if (level === 'structural') level = 'L1'
  else if (level === 'behavioral') level = 'L2'
  else if (level === 'effect') level = 'L3'
  else if (status === 'verified-replay') level = 'L2'
  else if (status === 'verified-effect') level = 'L3'
  else if (status === 'unverified-before-after' || status === 'unverified-evidence-only') level = 'L1'
  else if (status === 'not-applicable' || level === 'not-applicable') level = 'not-applicable'
  else if (typeof level !== 'string' || !['L1', 'L2', 'L3'].includes(level)) level = 'unverified'
  const projectedLevel = typeof level === 'string' ? level : 'unverified'
  return {
    level: projectedLevel,
    verified: item.verified === true,
    status,
    label: typeof item.label === 'string' ? item.label : status,
    // Additive P1-05 traceability fields: only passed through when the caller
    // supplied them, so existing projections keep their exact shape.
    ...(typeof item.boundary === 'string' ? { boundary: item.boundary } : {}),
    ...(item.evidence && typeof item.evidence === 'object' && !Array.isArray(item.evidence)
      ? { evidence: item.evidence }
      : {}),
    // Evidence availability is orthogonal to the proof level: a claim whose
    // observations were pruned keeps its historical status, but the review
    // surface must be able to say the rows are no longer there.
    ...(typeof item.evidenceStatus === 'string' ? { evidenceStatus: item.evidenceStatus } : {}),
    ...(typeof item.evidenceIncomplete === 'boolean' ? { evidenceIncomplete: item.evidenceIncomplete } : {}),
    ...(typeof item.liveState === 'string' ? { liveState: item.liveState } : {}),
    ...(item.runMissing === true ? { runMissing: true } : {}),
  }
}

/** Combined external state + orthogonal verification for CLI/UI projections. */
export function projectKnowledgeState(
  kind: string,
  record: unknown,
  options: { verification?: unknown } & Record<string, unknown> = {},
): { state: string; reason: string; internal: Record<string, unknown>; verification: ReturnType<typeof projectVerification>; [key: string]: unknown } {
  let projected: Record<string, unknown>
  if (kind === 'memory') projected = projectMemoryState(record, options as { today?: unknown; expiryWindowDays?: unknown; policyAction?: unknown })
  else if (kind === 'proposal') projected = projectProposalState(record, options as { bucket?: string | null })
  else if (kind === 'skill') projected = projectSkillState(record, options as { current?: boolean; policyAction?: unknown })
  else if (kind === 'captured') projected = projectCapturedState(record, options)
  else throw new TypeError(`unknown knowledge kind: ${kind}`)
  const verification = projectVerification(options.verification ?? null)
  const evidenceStatus = typeof options.evidenceStatus === 'string'
    ? options.evidenceStatus
    : typeof verification.evidenceStatus === 'string'
      ? verification.evidenceStatus
      : undefined
  const evidenceIncomplete = typeof options.evidenceIncomplete === 'boolean'
    ? options.evidenceIncomplete
    : typeof verification.evidenceIncomplete === 'boolean'
      ? verification.evidenceIncomplete
      : undefined
  const evidenceLegacy = typeof options.evidenceLegacy === 'boolean' ? options.evidenceLegacy : undefined
  return {
    ...projected,
    verification,
    ...(evidenceStatus !== undefined ? { evidenceStatus } : {}),
    ...(evidenceIncomplete !== undefined ? { evidenceIncomplete } : {}),
    ...(evidenceLegacy !== undefined ? { evidenceLegacy } : {}),
  } as { state: string; reason: string; internal: Record<string, unknown>; verification: ReturnType<typeof projectVerification>; [key: string]: unknown }
}

/** Initialize/aggregate external lifecycle state counts. */
export function summarizeKnowledgeStates(items: unknown[] = []) {
  const counts = Object.fromEntries(KNOWLEDGE_STATES.map((state) => [state, 0])) as Record<string, number>
  for (const item of items) {
    const state = typeof item === 'string' ? item : (item && typeof item === 'object' ? (item as { state?: unknown }).state : undefined)
    if (typeof state === 'string' && Object.hasOwn(counts, state)) counts[state] += 1
  }
  return counts
}
