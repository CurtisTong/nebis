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
] as const)

export type EvidenceTier = (typeof EVIDENCE_TIERS)[number]

export const EVIDENCE_TIER_RANK: Readonly<Record<EvidenceTier, number>> = Object.freeze({
  unseen: 0,
  'agent-claim': 1,
  'host-hook': 2,
  'user-confirmed': 3,
  'replay-measured': 4,
})

export interface EvidenceLayerCounts {
  'native-hook'?: number
  plugin?: number
  human?: number
  agent?: number
  [key: string]: number | undefined
}

export interface ClassifyEvidenceTierInput {
  layers?: EvidenceLayerCounts
  observed?: number
  replayVerified?: boolean
  userConfirmed?: boolean
}

export interface EvidenceProvenanceEntry {
  tier?: string
  [key: string]: unknown
}

export interface EvidenceItemRef {
  observationId?: string
  session?: string
  taskId?: string
  [key: string]: unknown
}

export interface ObservedRecordRef {
  session?: string
  taskId?: string
  [key: string]: unknown
}

function isEvidenceTier(value: unknown): value is EvidenceTier {
  return typeof value === 'string' && (EVIDENCE_TIERS as readonly string[]).includes(value)
}

export function classifyEvidenceTier({
  layers = {},
  observed = 0,
  replayVerified = false,
  userConfirmed = false,
}: ClassifyEvidenceTierInput = {}): EvidenceTier {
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

export function summarizeEvidenceTrust(
  entries: readonly EvidenceProvenanceEntry[] = [],
  { replayVerified = false }: { replayVerified?: boolean } = {},
) {
  const counts: Record<EvidenceTier, number> = {
    unseen: 0,
    'agent-claim': 0,
    'host-hook': 0,
    'user-confirmed': 0,
    'replay-measured': 0,
  }
  for (const entry of entries) {
    const tier: EvidenceTier = isEvidenceTier(entry?.tier) ? entry.tier : 'unseen'
    counts[tier] += 1
  }
  let highest: EvidenceTier = 'unseen'
  for (const tier of EVIDENCE_TIERS) {
    if (counts[tier] > 0 && EVIDENCE_TIER_RANK[tier] > EVIDENCE_TIER_RANK[highest]) {
      highest = tier
    }
  }
  if (replayVerified && EVIDENCE_TIER_RANK['replay-measured'] > EVIDENCE_TIER_RANK[highest]) {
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
export function evaluateEvidenceIndependence(
  evidence: readonly (EvidenceItemRef | null | undefined)[] | unknown = [],
  observedRecords: Record<string, ObservedRecordRef | undefined> | null | undefined = {},
) {
  const items = Array.isArray(evidence) ? (evidence.filter(Boolean) as EvidenceItemRef[]) : []
  const sessions = new Map<string, number>()
  const tasks = new Map<string, number>()
  const duplicateSessions = new Set<string>()
  const duplicateTasks = new Set<string>()
  for (const item of items) {
    let rec: ObservedRecordRef | null = null
    if (typeof item?.observationId === 'string' && observedRecords) {
      if (Object.hasOwn(observedRecords, item.observationId)) {
        rec = observedRecords[item.observationId] ?? null
      } else {
        // `observedRecords` is namespaced (`store:id`) so the same id in two
        // stores is not last-writer-wins. Resolve the unique matching row; more
        // than one match is ambiguous and deliberately yields no record.
        const matches = Object.entries(observedRecords)
          .filter(([key, value]) => value && key.endsWith(`:${item.observationId}`))
          .map(([, value]) => value!)
        rec = matches.length === 1 ? matches[0] : null
      }
    }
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
