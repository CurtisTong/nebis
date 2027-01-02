/**
 * SPEC-44: unified internal event protocol (`nebis-event/v1`).
 *
 * Pure leaf module: no network, no daemon, no runtime dependencies beyond
 * Node's built-in crypto. Every runtime surface projects into one of these
 * records while keeping its existing on-disk format backward compatible.
 */
import { createHash } from 'node:crypto'

export const UNIFIED_EVENT_SCHEMA = 'nebis-event/v1'

export type EventTier = 'raw' | 'normalized' | 'inferred'

export type EventOutcome =
  | 'allow'
  | 'deny'
  | 'ask'
  | 'observed'
  | 'violation'
  | 'error'
  | 'unknown'

export interface UnifiedEvent {
  schema: 'nebis-event/v1'
  eventId: string
  sessionId: string | null
  host: string
  projectId: string | null
  eventType: string
  timestamp: string
  source: string
  eventTier: EventTier
  evidence: Record<string, unknown>
  outcome: EventOutcome
}

export const EVENT_TIERS: readonly EventTier[] = ['raw', 'normalized', 'inferred']

export const EVENT_OUTCOMES: readonly EventOutcome[] = [
  'allow',
  'deny',
  'ask',
  'observed',
  'violation',
  'error',
  'unknown',
]

const TIER_SET = new Set<string>(EVENT_TIERS)
const OUTCOME_SET = new Set<string>(EVENT_OUTCOMES)

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function isTier(value: unknown): value is EventTier {
  return typeof value === 'string' && TIER_SET.has(value)
}

function isOutcome(value: unknown): value is EventOutcome {
  return typeof value === 'string' && OUTCOME_SET.has(value)
}

function nonEmptyString(value: unknown): string | null {
  return typeof value === 'string' && value.trim() !== '' ? value : null
}

function stableSerialize(value: unknown, seen: WeakSet<object>): string {
  if (value === null) return 'null'
  if (value === undefined) return 'null'
  const type = typeof value
  if (type === 'string') return JSON.stringify(value)
  if (type === 'number') return Number.isFinite(value as number) ? String(value) : 'null'
  if (type === 'boolean') return value ? 'true' : 'false'
  if (type === 'bigint') return JSON.stringify(String(value))
  if (type !== 'object') return 'null'
  if (seen.has(value as object)) return '"[Circular]"'
  seen.add(value as object)
  try {
    if (Array.isArray(value)) {
      return `[${value.map((item) => stableSerialize(item, seen)).join(',')}]`
    }
    const record = value as Record<string, unknown>
    const keys = Object.keys(record).sort()
    return `{${keys
      .map((key) => `${JSON.stringify(key)}:${stableSerialize(record[key], seen)}`)
      .join(',')}}`
  } finally {
    seen.delete(value as object)
  }
}

/**
 * Deterministic event id: `ev-<16 hex>` derived from the SHA-256 of the seed
 * parts. Pure and offline, so replaying the same input yields the same id.
 */
export function createEventId(seedParts: readonly unknown[]): string {
  const serialized = stableSerialize(seedParts, new WeakSet<object>())
  return `ev-${createHash('sha256').update(serialized).digest('hex').slice(0, 16)}`
}

/**
 * Classify an event source into an evidence tier.
 *
 * Unrecognised and advisory/heuristic inputs fall into `inferred` so they can
 * never masquerade as verified execution evidence.
 */
export function classifyEventTier(source: string, kind?: string): EventTier {
  const sourceText = typeof source === 'string' ? source.trim().toLowerCase() : ''
  const kindText = typeof kind === 'string' ? kind.trim().toLowerCase() : ''
  const combined = `${sourceText} ${kindText}`

  if (
    sourceText === 'raw' ||
    sourceText.startsWith('raw-') ||
    sourceText.startsWith('raw_') ||
    kindText === 'raw' ||
    kindText.startsWith('raw-') ||
    kindText.startsWith('raw_')
  ) {
    return 'raw'
  }

  if (
    combined.includes('advisory') ||
    combined.includes('heuristic') ||
    sourceText === 'agent' ||
    kindText === 'agent'
  ) {
    return 'inferred'
  }

  const normalizedTokens = [
    'openshell',
    'mcp-gateway',
    'mcp_gateway',
    'pre-tool-guard',
    'pre_tool_guard',
    'native-hook',
    'native_hook',
    'plugin',
    'human',
    'host',
    'ahp',
  ]
  if (normalizedTokens.some((token) => combined.includes(token))) return 'normalized'

  return 'inferred'
}

/**
 * Normalize an arbitrary input into a complete `UnifiedEvent`. Missing fields
 * receive safe defaults; an invalid `eventTier` is forced into `'inferred'`.
 */
export function normalizeUnifiedEvent(
  input: Partial<UnifiedEvent> & Record<string, unknown>,
): UnifiedEvent {
  const raw = isPlainObject(input) ? input : {}
  const source = nonEmptyString(raw.source) ?? 'unknown'
  const eventType = nonEmptyString(raw.eventType) ?? 'unknown'
  const timestamp = nonEmptyString(raw.timestamp) ?? new Date().toISOString()
  const host = nonEmptyString(raw.host) ?? 'unknown'
  const sessionId = nonEmptyString(raw.sessionId)
  const projectId = nonEmptyString(raw.projectId)

  let eventTier: EventTier
  const rawTier: unknown = raw.eventTier
  if (rawTier === undefined || rawTier === null || rawTier === '') {
    eventTier = classifyEventTier(source, eventType)
  } else if (isTier(rawTier)) {
    eventTier = rawTier
  } else {
    eventTier = 'inferred'
  }

  const outcome: EventOutcome = isOutcome(raw.outcome) ? raw.outcome : 'unknown'
  const evidence: Record<string, unknown> = isPlainObject(raw.evidence) ? { ...raw.evidence } : {}

  const eventId =
    nonEmptyString(raw.eventId) ??
    createEventId([
      'unified-event',
      source,
      eventType,
      host,
      sessionId ?? '',
      projectId ?? '',
      nonEmptyString(raw.timestamp) ?? '',
      evidence,
    ])

  return {
    schema: UNIFIED_EVENT_SCHEMA,
    eventId,
    sessionId,
    host,
    projectId,
    eventType,
    timestamp,
    source,
    eventTier,
    evidence,
    outcome,
  }
}

export function validateUnifiedEvent(value: unknown): { ok: boolean; errors: string[] } {
  const errors: string[] = []
  if (!isPlainObject(value)) {
    return { ok: false, errors: ['event must be a JSON object'] }
  }
  if (value.schema !== UNIFIED_EVENT_SCHEMA) {
    errors.push(`schema must be ${UNIFIED_EVENT_SCHEMA}`)
  }
  if (nonEmptyString(value.eventId) === null) errors.push('eventId must be a non-empty string')
  if (value.sessionId !== null && nonEmptyString(value.sessionId) === null) {
    errors.push('sessionId must be a non-empty string or null')
  }
  if (nonEmptyString(value.host) === null) errors.push('host must be a non-empty string')
  if (value.projectId !== null && nonEmptyString(value.projectId) === null) {
    errors.push('projectId must be a non-empty string or null')
  }
  if (nonEmptyString(value.eventType) === null) errors.push('eventType must be a non-empty string')
  if (nonEmptyString(value.timestamp) === null) errors.push('timestamp must be a non-empty string')
  if (nonEmptyString(value.source) === null) errors.push('source must be a non-empty string')
  if (!isTier(value.eventTier)) errors.push('eventTier must be raw, normalized or inferred')
  if (!isPlainObject(value.evidence)) errors.push('evidence must be a JSON object')
  if (!isOutcome(value.outcome)) errors.push('outcome is not a known event outcome')
  return { ok: errors.length === 0, errors }
}
