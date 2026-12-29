/**
 * Unified knowledge state projection (SPEC-19).
 *
 * External lifecycle states are a projection over existing storage enums; the
 * on-disk formats (`memory.jsonl`, proposal files, skills/team manifests) do
 * not change. Verification is a separate, orthogonal property and is never
 * folded into the lifecycle state.
 */
import { dayOf, lifecycleOf } from './lifecycle.js'

export const KNOWLEDGE_STATES = Object.freeze([
  'Captured',
  'Proposed',
  'Active',
  'Expiring',
  'Paused',
  'Archived',
  'Revoked',
])

/** Internal enum values mapped to the external projection, for docs/tests. */
export const INTERNAL_STATE_MAP: any = Object.freeze({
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

function todayOf(value: any) {
  if (typeof value === 'string' && dayOf(value)) return dayOf(value)
  if (value instanceof Date && Number.isFinite(value.getTime())) return value.toISOString().slice(0, 10)
  if (typeof value === 'number' && Number.isFinite(value)) return new Date(value).toISOString().slice(0, 10)
  return new Date().toISOString().slice(0, 10)
}

function expiresSoon(validUntil: any, today: any, windowDays: any) {
  const until = dayOf(validUntil)
  if (!until) return false
  const delta = Math.round((Date.parse(`${until}T00:00:00Z`) - Date.parse(`${today}T00:00:00Z`)) / 86400000)
  return delta >= 0 && delta <= windowDays
}

export function normalizeExpiryWindow(value: any) {
  const days = Number(value)
  return Number.isSafeInteger(days) && days >= 1 && days <= 365 ? days : 7
}

/** Project an internal queue/observation record that has not become a proposal. */
export function projectCapturedState(_record: any = undefined, _options: any = undefined) {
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
export function projectMemoryState(entry: any, { today = null, expiryWindowDays = 7, policyAction = null }: any = {}) {
  if (!entry || typeof entry !== 'object') throw new TypeError('projectMemoryState needs a memory entry')
  const day = todayOf(today)
  const windowDays = normalizeExpiryWindow(expiryWindowDays)
  const lifecycle = lifecycleOf(entry, day)
  const status = typeof entry.status === 'string' ? entry.status : null
  const validFrom = typeof entry.validFrom === 'string' ? entry.validFrom : null
  const validUntil = typeof entry.validUntil === 'string' ? entry.validUntil : null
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
export function projectProposalState(proposal: any, { bucket = null }: any = {}) {
  if (!proposal || typeof proposal !== 'object') throw new TypeError('projectProposalState needs a proposal')
  const rawStatus = typeof proposal.status === 'string' ? proposal.status : null
  const key = bucket ??
    (['pending', 'merged', 'rejected', 'rolled_back'].includes(rawStatus) ? rawStatus :
      ['proposed', 'draft', 'pending'].includes(rawStatus) ? 'pending' :
        rawStatus === 'active' ? 'merged' : rawStatus)
  const state = INTERNAL_STATE_MAP.proposal[key] ?? INTERNAL_STATE_MAP.proposal.pending
  return {
    state,
    reason: key === 'pending' ? 'awaiting-review' : `proposal-${key}`,
    internal: { status: rawStatus, bucket: bucket ?? null },
  }
}

/** Project a local or team skill (or a stored historical version). */
export function projectSkillState(skill: any, { current = true, policyAction = null }: any = {}) {
  if (skill && typeof skill !== 'object') throw new TypeError('projectSkillState needs a skill object or null')
  const detail = {
    status: skill?.status ?? null,
    current,
    ...(policyAction ? { policyAction } : {}),
  }
  if (current === false) {
    return { state: INTERNAL_STATE_MAP.skill.historical, reason: 'historical-version', internal: { ...detail, status: skill?.status ?? null, current: false } }
  }
  const status = typeof skill?.status === 'string' ? skill.status : 'active'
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
export function projectVerification(verification: any = null) {
  if (!verification || typeof verification !== 'object') {
    return { level: 'unverified', verified: false, status: 'unverified', label: 'unverified' }
  }
  const status = typeof verification.status === 'string' ? verification.status : 'unverified'
  let level = verification.level ?? verification.verificationLevel
  if (level === 'structural') level = 'L1'
  else if (level === 'behavioral') level = 'L2'
  else if (level === 'effect') level = 'L3'
  else if (status === 'verified-replay') level = 'L2'
  else if (status === 'verified-effect') level = 'L3'
  else if (status === 'unverified-before-after' || status === 'unverified-evidence-only') level = 'L1'
  else if (status === 'not-applicable' || level === 'not-applicable') level = 'not-applicable'
  else if (!['L1', 'L2', 'L3'].includes(level)) level = 'unverified'
  return {
    level,
    verified: verification.verified === true,
    status,
    label: typeof verification.label === 'string' ? verification.label : status,
    // Additive P1-05 traceability fields: only passed through when the caller
    // supplied them, so existing projections keep their exact shape.
    ...(typeof verification.boundary === 'string' ? { boundary: verification.boundary } : {}),
    ...(verification.evidence && typeof verification.evidence === 'object' && !Array.isArray(verification.evidence)
      ? { evidence: verification.evidence }
      : {}),
  }
}

/** Combined external state + orthogonal verification for CLI/UI projections. */
export function projectKnowledgeState(kind: any, record: any, options: any = {}) {
  let projected: any
  if (kind === 'memory') projected = projectMemoryState(record, options)
  else if (kind === 'proposal') projected = projectProposalState(record, options)
  else if (kind === 'skill') projected = projectSkillState(record, options)
  else if (kind === 'captured') projected = projectCapturedState(record, options)
  else throw new TypeError(`unknown knowledge kind: ${kind}`)
  return {
    ...projected,
    verification: projectVerification(options.verification ?? null),
  }
}

/** Initialize/aggregate external lifecycle state counts. */
export function summarizeKnowledgeStates(items: any = []) {
  const counts = Object.fromEntries(KNOWLEDGE_STATES.map((state: any) => [state, 0]))
  for (const item of items) {
    const state = typeof item === 'string' ? item : item?.state
    if (Object.hasOwn(counts, state)) counts[state] += 1
  }
  return counts
}
