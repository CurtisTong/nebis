/**
 * Evidence trust tiers for review surfaces.
 *
 * The admission gate historically asks one question — was this signal observed
 * in a real session — so four different kinds of support were printed as the
 * same "observed" label. Their strength is not the same: a model asserting a
 * correction it made, a host hook parsing native events, a human explicitly
 * confirming an outcome, and an independent replay measurement answer
 * different questions.
 *
 * This module only classifies evidence for display and downstream policy
 * input. It does not change default acceptance semantics: existing gates con-
 * tinue to read the same observed-session contracts.
 */
export const EVIDENCE_TIERS = Object.freeze([
  'unseen',
  'agent-claim',
  'host-hook',
  'user-confirmed',
  'replay-measured',
])

export const EVIDENCE_TIER_RANK = Object.freeze({
  unseen: 0,
  'agent-claim': 1,
  'host-hook': 2,
  'user-confirmed': 3,
  'replay-measured': 4,
})

export function classifyEvidenceTier({
  layers = {},
  observed = 0,
  replayVerified = false,
  userConfirmed = false,
}: any = {}) {
  if (replayVerified) return 'replay-measured'
  const native = Number(layers['native-hook'] ?? 0)
  const plugin = Number(layers.plugin ?? 0)
  const human = Number(layers.human ?? 0)
  const agent = Number(layers.agent ?? 0)
  const total = Number(observed) || native + plugin + human + agent
  if (userConfirmed || human > 0) return 'user-confirmed'
  if (native > 0 || plugin > 0) return 'host-hook'
  if (agent > 0 || total > 0) return 'agent-claim'
  return 'unseen'
}

export function summarizeEvidenceTrust(entries: any[] = [], { replayVerified = false }: any = {}) {
  const counts: any = {}
  for (const tier of EVIDENCE_TIERS) counts[tier] = 0
  for (const entry of entries) {
    const tier = EVIDENCE_TIERS.includes(entry?.tier) ? entry.tier : 'unseen'
    counts[tier] += 1
  }
  let highest = 'unseen'
  for (const tier of EVIDENCE_TIERS) {
    if ((counts[tier] ?? 0) > 0 && ((EVIDENCE_TIER_RANK as any)[tier] ?? 0) > ((EVIDENCE_TIER_RANK as any)[highest] ?? 0)) {
      highest = tier
    }
  }
  if (replayVerified && ((EVIDENCE_TIER_RANK as any)['replay-measured'] ?? 0) > ((EVIDENCE_TIER_RANK as any)[highest] ?? 0)) {
    highest = 'replay-measured'
  }
  return {
    schema: 1,
    highest,
    counts,
    replayVerified: Boolean(replayVerified),
  }
}

/**
 * Evaluate whether a proposal's evidence entries come from independent
 * sessions (and tasks, when taskId is recorded).
 */
export function evaluateEvidenceIndependence(evidence: any = [], observedRecords: any = {}) {
  const items = Array.isArray(evidence) ? evidence.filter(Boolean) : []
  const sessions = new Map()
  const tasks = new Map()
  const duplicateSessions = new Set()
  const duplicateTasks = new Set()
  for (const item of items) {
    const rec = typeof item?.observationId === 'string' && observedRecords && Object.hasOwn(observedRecords, item.observationId)
      ? observedRecords[item.observationId]
      : null
    const session = typeof item?.session === 'string' && item.session.trim() !== ''
      ? item.session.trim()
      : typeof rec?.session === 'string' && rec.session.trim() !== ''
        ? rec.session.trim()
        : null
    const taskId = typeof item?.taskId === 'string' && item.taskId.trim() !== ''
      ? item.taskId.trim()
      : typeof rec?.taskId === 'string' && rec.taskId.trim() !== ''
        ? rec.taskId.trim()
        : null
    if (session) {
      const count = (sessions.get(session) ?? 0) + 1
      sessions.set(session, count)
      if (count > 1) duplicateSessions.add(session)
    }
    if (taskId) {
      const count = (tasks.get(taskId) ?? 0) + 1
      tasks.set(taskId, count)
      if (count > 1) duplicateTasks.add(taskId)
    }
  }
  return {
    independent: duplicateSessions.size === 0 && duplicateTasks.size === 0,
    total: items.length,
    distinctSessions: sessions.size,
    distinctTasks: tasks.size,
    duplicateSessions: [...duplicateSessions],
    duplicateTasks: [...duplicateTasks],
  }
}
