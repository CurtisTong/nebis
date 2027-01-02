/**
 * SPEC-32: read-only runtime evidence ingestion, Declared-vs-Observed diff and
 * evidence persistence.
 *
 * Evidence discipline:
 *   - External scanner results (SARIF 2.1.0 / advisory JSON) are ALWAYS tagged
 *     `source: 'advisory'` and never `verified`.
 *   - A skill with no matching runtime events is ALWAYS `runtimeConformance:
 *     'unobserved'`; missing telemetry is never treated as conformant.
 */
import fs from 'node:fs'
import path from 'node:path'

import {
  EVENT_OUTCOMES,
  UNIFIED_EVENT_SCHEMA,
  classifyEventTier,
  createEventId,
  normalizeUnifiedEvent,
} from './event-protocol.js'
import type { EventOutcome, EventTier, UnifiedEvent } from './event-protocol.js'
import { DEFAULT_SECURITY_PRESET, normalizeSecurityPreset } from './policy-presets.js'
import { readGuardEvents } from './pre-tool-guard.js'
import { evaluateSkillCapabilities } from './skill-capabilities.js'
import { canonicalJson } from './skill-deps.js'
import { sha256, writeJsonAtomic } from './util.js'
import type { SecurityPreset } from './policy-presets.js'

export const RUNTIME_EVIDENCE_SCHEMA = 'nebis-runtime-evidence/v1'

export type RuntimeEventSource = 'openshell' | 'mcp-gateway' | 'ahp' | 'host'
export type RuntimeEventKind =
  | 'fs_read'
  | 'fs_write'
  | 'net_egress'
  | 'exec'
  | 'secret_access'
  | 'mcp_tool_authorized'
  | 'mcp_tool_denied'
  | 'taint_blocked'
  | 'l2_escalate'
  | 'l3_finding'

export interface RuntimeEvent {
  source: RuntimeEventSource
  skill: string
  kind: RuntimeEventKind
  target?: string
  detail?: string
  ts?: string
  /** SPEC-44 additive `nebis-event/v1` fields (backward compatible). */
  eventId?: string
  sessionId?: string | null
  host?: string
  projectId?: string | null
  eventType?: string
  eventTier?: EventTier
  outcome?: EventOutcome
  evidence?: Record<string, unknown>
}

export interface AdvisoryFinding {
  source: 'advisory'
  tool: string
  version: string | null
  ruleId: string
  severity: string
  skill: string | null
  message: string
}

export interface ParsedEvidenceInput {
  schema: typeof RUNTIME_EVIDENCE_SCHEMA
  sourceFormat: 'sarif' | 'advisory' | 'runtime-events' | 'otlp' | 'transcript' | 'mixed'
  events: RuntimeEvent[]
  advisoryFindings: AdvisoryFinding[]
}

export type RuntimeConformance = 'observed-conformant' | 'observed-violation' | 'unobserved'

export interface RuntimeViolation {
  code: 'runtime-undeclared-egress' | 'runtime-undeclared-secret' | 'runtime-undeclared-write' | 'runtime-undeclared-exec' | 'runtime-undeclared-mcp' | 'runtime-mcp-denied' | 'runtime-taint-blocked'
  severity: 'high' | 'critical'
  tier: 'L1'
  skill: string
  target: string | null
  detail: string
}

export interface RuntimeAdvisoryNote {
  code: 'runtime-supervision-alert'
  severity: 'medium'
  tier: 'L2'
  source: 'advisory'
  skill: string
  target: string | null
  detail: string
}

export interface RuntimeSkillEntry {
  skill?: string
  name?: string
  scope?: string
  manifest?: unknown
  capabilities?: unknown
  [key: string]: unknown
}

export interface RuntimeSkillEvaluation {
  skill: string
  runtimeConformance: RuntimeConformance
  violations: RuntimeViolation[]
  advisoryNotes: RuntimeAdvisoryNote[]
  advisoryFindings: AdvisoryFinding[]
  eventCount: number
  events: RuntimeEvent[]
}

export interface RuntimeEvidenceSummary {
  skills: number
  observed: number
  conformant: number
  violation: number
  unobserved: number
  violations: number
  advisoryNotes: number
  advisoryFindings: number
  events: number
}

export interface UnifiedEvidenceChainSummary {
  total: number
  byTier: { raw: number; normalized: number; inferred: number }
  byOutcome: Record<string, number>
  guardDenies: number
}

export interface RuntimeEvidenceEvaluation {
  schema: typeof RUNTIME_EVIDENCE_SCHEMA
  preset: SecurityPreset
  evidenceDigest: string
  skills: Record<string, RuntimeSkillEvaluation>
  skillResults: RuntimeSkillEvaluation[]
  violations: RuntimeViolation[]
  advisoryNotes: RuntimeAdvisoryNote[]
  advisoryFindings: AdvisoryFinding[]
  events: RuntimeEvent[]
  unifiedEvents: UnifiedEvent[]
  evidenceChainSummary: UnifiedEvidenceChainSummary
  summary: RuntimeEvidenceSummary
}

export interface IngestedRuntimeEvidenceRecord {
  schema?: string
  format?: string
  ingestedAt?: string
  scope?: string
  preset?: string
  evidenceDigest?: string
  events?: RuntimeEvent[]
  advisoryFindings?: AdvisoryFinding[]
  evaluation?: RuntimeEvidenceEvaluation
  [key: string]: unknown
}

export interface EvaluateRuntimeEvidenceInput {
  events?: readonly RuntimeEvent[]
  advisoryFindings?: readonly AdvisoryFinding[]
  skillEntries?: readonly RuntimeSkillEntry[]
  preset?: SecurityPreset | string
}

function plainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function stringValue(value: unknown): string | null {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : null
}

function normalizeSeverity(value: unknown, fallback = 'medium'): string {
  const raw = stringValue(value)?.toLowerCase()
  if (!raw) return fallback
  if (raw === 'error' || raw === 'critical' || raw === 'blocker') return raw === 'error' ? 'high' : raw
  if (raw === 'warning' || raw === 'warn') return 'medium'
  if (raw === 'note' || raw === 'info' || raw === 'informational' || raw === 'low') return 'low'
  if (raw === 'high' || raw === 'medium' || raw === 'low') return raw
  return raw
}

const SKILL_IN_PATH = /(?:^|\/)skills\/([a-z0-9][a-z0-9-]{0,63})(?:\/|$)/i

function skillFromPath(value: unknown): string | null {
  if (typeof value !== 'string' || value.trim() === '') return null
  let text = value.trim()
  if (/^file:\/\//i.test(text)) {
    const raw = text.replace(/^file:\/\//i, '')
    try {
      text = decodeURIComponent(raw)
    } catch {
      /* keep the raw path when it is not valid URL encoding */
    }
  }
  text = text.replace(/\\/g, '/')
  const match = SKILL_IN_PATH.exec(text)
  return match ? match[1].toLowerCase() : null
}

function extractSkill(...candidates: unknown[]): string | null {
  for (const candidate of candidates) {
    const fromPath = skillFromPath(candidate)
    if (fromPath) return fromPath
    const direct = stringValue(candidate)
    if (direct) return direct
  }
  return null
}

function normalizeSarif(root: Record<string, unknown>): { events: RuntimeEvent[]; advisoryFindings: AdvisoryFinding[] } {
  const advisoryFindings: AdvisoryFinding[] = []
  const runs = Array.isArray(root.runs) ? root.runs : []
  for (const rawRun of runs) {
    if (!plainObject(rawRun)) continue
    const tool = plainObject(rawRun.tool) ? rawRun.tool : {}
    const driver = plainObject(tool.driver) ? tool.driver : {}
    const toolName = stringValue(driver.name) ?? stringValue(tool.name) ?? stringValue(root.tool) ?? 'sarif'
    const version = stringValue(driver.version) ?? stringValue(driver.semanticVersion) ?? null
    const runProperties = plainObject(rawRun.properties) ? rawRun.properties : {}
    const results = Array.isArray(rawRun.results) ? rawRun.results : []
    for (const rawResult of results) {
      if (!plainObject(rawResult)) continue
      const rule = plainObject(rawResult.rule) ? rawResult.rule : {}
      const ruleId = stringValue(rawResult.ruleId) ?? stringValue(rule.id) ?? 'sarif-finding'
      const properties = plainObject(rawResult.properties) ? rawResult.properties : {}
      const messageObj = plainObject(rawResult.message) ? rawResult.message : null
      const message =
        (messageObj ? stringValue(messageObj.text) : null) ??
        stringValue(rawResult.message) ??
        stringValue(rawResult.fullDescription) ??
        ''
      const locations = Array.isArray(rawResult.locations) ? rawResult.locations : []
      const locationCandidates: unknown[] = []
      for (const rawLocation of locations) {
        if (!plainObject(rawLocation)) continue
        const physical = plainObject(rawLocation.physicalLocation) ? rawLocation.physicalLocation : {}
        const artifact = plainObject(physical.artifactLocation) ? physical.artifactLocation : {}
        locationCandidates.push(artifact.uri, physical.uri, rawLocation.artifactLocation, rawLocation.uri)
      }
      const skill = extractSkill(
        properties.skill,
        properties.skillName,
        properties.artifact,
        properties.file,
        properties.path,
        runProperties.skill,
        ...locationCandidates,
      )
      const severity = normalizeSeverity(
        rawResult.level ??
          properties.severity ??
          (plainObject(rawResult.rule) ? rawResult.rule.defaultConfiguration : undefined),
      )
      advisoryFindings.push({
        source: 'advisory',
        tool: toolName,
        version,
        ruleId,
        severity,
        skill,
        message,
      })
    }
  }
  return { events: [], advisoryFindings }
}

function normalizeAdvisoryFinding(raw: unknown, defaults: { tool: string; version: string | null }): AdvisoryFinding {
  if (typeof raw === 'string') {
    return {
      source: 'advisory',
      tool: defaults.tool,
      version: defaults.version,
      ruleId: 'advisory-finding',
      severity: 'medium',
      skill: extractSkill(raw),
      message: raw,
    }
  }
  const item = plainObject(raw) ? raw : {}
  const properties = plainObject(item.properties) ? item.properties : {}
  const skill = extractSkill(
    item.skill,
    item.skillName,
    properties.skill,
    item.path,
    item.file,
    item.artifact,
    item.artifactPath,
    item.location,
    item.uri,
    item.message,
    item.detail,
  )
  const message = stringValue(item.message) ?? stringValue(item.detail) ?? stringValue(item.title) ?? stringValue(item.description) ?? ''
  return {
    source: 'advisory',
    tool: stringValue(item.tool) ?? defaults.tool,
    version: stringValue(item.version) ?? defaults.version,
    ruleId: stringValue(item.ruleId) ?? stringValue(item.id) ?? stringValue(item.code) ?? stringValue(item.rule) ?? 'advisory-finding',
    severity: normalizeSeverity(item.severity ?? item.level ?? item.risk),
    skill,
    message,
  }
}

function normalizeAdvisory(root: Record<string, unknown>): { events: RuntimeEvent[]; advisoryFindings: AdvisoryFinding[] } {
  const tool = stringValue(root.tool) ?? stringValue(root.scanner) ?? stringValue(root.source) ?? 'advisory'
  const version = stringValue(root.version) ?? stringValue(root.toolVersion) ?? null
  const findings = Array.isArray(root.findings) ? root.findings : []
  return {
    events: [],
    advisoryFindings: findings.map((finding) => normalizeAdvisoryFinding(finding, { tool, version })),
  }
}

const KIND_ALIASES: Record<string, RuntimeEventKind> = {
  fs_read: 'fs_read',
  fsread: 'fs_read',
  file_read: 'fs_read',
  fs_write: 'fs_write',
  fswrite: 'fs_write',
  file_write: 'fs_write',
  net_egress: 'net_egress',
  netegress: 'net_egress',
  egress: 'net_egress',
  network_egress: 'net_egress',
  http_request: 'net_egress',
  exec: 'exec',
  execute: 'exec',
  process_exec: 'exec',
  command_exec: 'exec',
  shell_exec: 'exec',
  secret_access: 'secret_access',
  secretaccess: 'secret_access',
  secret_read: 'secret_access',
  mcp_tool_authorized: 'mcp_tool_authorized',
  mcp_tool_allowed: 'mcp_tool_authorized',
  tool_call_authorized: 'mcp_tool_authorized',
  tool_authorized: 'mcp_tool_authorized',
  mcp_tool_denied: 'mcp_tool_denied',
  mcp_tool_blocked: 'mcp_tool_denied',
  mcp_tool_deny: 'mcp_tool_denied',
  tool_call_denied: 'mcp_tool_denied',
  tool_denied: 'mcp_tool_denied',
  taint_blocked: 'taint_blocked',
  taint_block: 'taint_blocked',
  l2_escalate: 'l2_escalate',
  l2_escalation: 'l2_escalate',
  l3_finding: 'l3_finding',
  l3findings: 'l3_finding',
}

function normalizeKind(value: unknown): RuntimeEventKind | null {
  if (typeof value !== 'string') return null
  const key = value.trim().toLowerCase().replace(/[-\s]+/g, '_')
  return KIND_ALIASES[key] ?? null
}

function normalizeSource(value: unknown, kind: RuntimeEventKind): RuntimeEventSource {
  if (typeof value === 'string') {
    const key = value.trim().toLowerCase().replace(/[_\s]+/g, '-')
    if (key === 'openshell' || key === 'open-shell' || key.includes('open-shell') || key.startsWith('openshell')) return 'openshell'
    if (key === 'mcp-gateway' || key === 'mcpgateway' || key.includes('mcp') || key.includes('gateway')) return 'mcp-gateway'
    if (key === 'ahp' || key.includes('ahp') || key.includes('clawsentry')) return 'ahp'
    if (key === 'host' || key.includes('host')) return 'host'
  }
  if (kind === 'mcp_tool_authorized' || kind === 'mcp_tool_denied' || kind === 'taint_blocked') return 'mcp-gateway'
  if (kind === 'l2_escalate' || kind === 'l3_finding') return 'ahp'
  return 'host'
}

function isEventTierValue(value: unknown): value is EventTier {
  return value === 'raw' || value === 'normalized' || value === 'inferred'
}

function isEventOutcomeValue(value: unknown): value is EventOutcome {
  return typeof value === 'string' && (EVENT_OUTCOMES as readonly string[]).includes(value)
}

function defaultRuntimeOutcome(kind: string): EventOutcome {
  if (kind === 'mcp_tool_denied' || kind === 'taint_blocked') return 'deny'
  if (kind === 'mcp_tool_authorized') return 'allow'
  if (
    kind === 'fs_read' ||
    kind === 'fs_write' ||
    kind === 'net_egress' ||
    kind === 'exec' ||
    kind === 'secret_access' ||
    kind === 'l2_escalate' ||
    kind === 'l3_finding'
  ) {
    return 'observed'
  }
  return 'unknown'
}

/**
 * SPEC-44: project a runtime evidence event into `nebis-event/v1`, preserving
 * any already-supplied unified fields and filling safe defaults otherwise.
 */
export function runtimeEventToUnifiedEvent(
  event: RuntimeEvent,
  defaults: { host?: string; projectId?: string | null } = {},
): UnifiedEvent {
  const raw = (plainObject(event) ? event : {}) as RuntimeEvent
  const source = stringValue(raw.source) ?? 'unknown'
  const kind = stringValue(raw.kind) ?? 'unknown'
  const host =
    stringValue(raw.host) ??
    stringValue(defaults?.host) ??
    (source !== '' ? source : 'unknown')
  const projectId =
    raw.projectId !== undefined
      ? stringValue(raw.projectId)
      : defaults?.projectId !== undefined
        ? stringValue(defaults.projectId)
        : null
  const eventType = stringValue(raw.eventType) ?? `runtime.${kind}`
  const timestamp = stringValue(raw.ts) ?? new Date().toISOString()
  const sessionId = raw.sessionId !== undefined ? stringValue(raw.sessionId) : null
  const eventTier = isEventTierValue(raw.eventTier)
    ? raw.eventTier
    : classifyEventTier(source, kind)
  const outcome = isEventOutcomeValue(raw.outcome) ? raw.outcome : defaultRuntimeOutcome(kind)
  const eventId =
    stringValue(raw.eventId) ??
    createEventId([
      'runtime-event',
      source,
      kind,
      typeof raw.skill === 'string' ? raw.skill : '',
      typeof raw.target === 'string' ? raw.target : '',
      typeof raw.detail === 'string' ? raw.detail : '',
      typeof raw.ts === 'string' ? raw.ts : '',
      sessionId ?? '',
    ])
  const evidence: Record<string, unknown> = {
    ...(plainObject(raw.evidence) ? raw.evidence : {}),
    kind,
    skill: typeof raw.skill === 'string' ? raw.skill : '',
    ...(typeof raw.target === 'string' ? { target: raw.target } : {}),
    ...(typeof raw.detail === 'string' ? { detail: raw.detail } : {}),
    source,
  }
  return normalizeUnifiedEvent({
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
  })
}

export function summarizeUnifiedEvents(events: readonly UnifiedEvent[]): UnifiedEvidenceChainSummary {
  const byTier = { raw: 0, normalized: 0, inferred: 0 }
  const byOutcome: Record<string, number> = Object.fromEntries(
    EVENT_OUTCOMES.map((outcome) => [outcome, 0]),
  )
  let guardDenies = 0
  for (const event of events) {
    if (!event) continue
    if (event.eventTier === 'raw') byTier.raw += 1
    else if (event.eventTier === 'normalized') byTier.normalized += 1
    else byTier.inferred += 1
    byOutcome[event.outcome] = (byOutcome[event.outcome] ?? 0) + 1
    if (event.outcome === 'deny') guardDenies += 1
  }
  return { total: events.length, byTier, byOutcome, guardDenies }
}

function targetFromEvent(raw: Record<string, unknown>, kind: RuntimeEventKind): string | undefined {
  const direct = [
    raw.target,
    raw.domain,
    raw.host,
    raw.hostname,
    raw.url,
    raw.uri,
    raw.destination,
    raw.endpoint,
    raw.path,
    raw.file,
    raw.env,
    raw.secret,
    raw.variable,
    raw.command,
    raw.cmd,
    raw.tool,
    raw.toolName,
    raw.tool_name,
    raw.rule,
  ]
  for (const candidate of direct) {
    const value = stringValue(candidate)
    if (value) return value
    if (Array.isArray(candidate) && candidate.every((item) => typeof item === 'string') && candidate.length > 0) {
      return candidate.join(' ')
    }
  }
  if (kind === 'exec' && Array.isArray(raw.argv)) {
    const argv = raw.argv.filter((item): item is string => typeof item === 'string')
    if (argv.length > 0) return argv.join(' ')
  }
  return undefined
}

function normalizeEvent(raw: unknown): RuntimeEvent | null {
  if (!plainObject(raw)) return null
  const kind = normalizeKind(raw.kind ?? raw.type ?? raw.event ?? raw.action ?? raw.eventKind)
  if (!kind) return null
  const properties = plainObject(raw.properties) ? raw.properties : {}
  const metadata = plainObject(raw.metadata) ? raw.metadata : {}
  const target = targetFromEvent(raw, kind) ?? stringValue(properties.target) ?? undefined
  const detail =
    stringValue(raw.detail) ??
    stringValue(raw.message) ??
    stringValue(raw.reason) ??
    stringValue(raw.ruleMessage) ??
    stringValue(properties.detail) ??
    stringValue(metadata.detail) ??
    undefined
  const ts = stringValue(raw.ts) ?? stringValue(raw.timestamp) ?? stringValue(raw.time) ?? undefined
  let skill =
    stringValue(raw.skill) ??
    stringValue(raw.skillName) ??
    stringValue(raw.skill_name) ??
    stringValue(properties.skill) ??
    stringValue(metadata.skill) ??
    null
  if (!skill) {
    skill = extractSkill(target, raw.path, raw.file, raw.artifact, raw.uri)
  }
  const eventId = stringValue(raw.eventId) ?? stringValue(raw.event_id) ?? undefined
  const rawSession = raw.sessionId ?? raw.session_id
  const sessionId =
    rawSession === null
      ? null
      : stringValue(rawSession) !== null
        ? stringValue(rawSession)
        : undefined
  const host = stringValue(raw.host) ?? undefined
  const rawProject = raw.projectId ?? raw.project_id
  const projectId =
    rawProject === null
      ? null
      : stringValue(rawProject) !== null
        ? stringValue(rawProject)
        : undefined
  const eventType = stringValue(raw.eventType) ?? stringValue(raw.event_type) ?? undefined
  const eventTierRaw = raw.eventTier ?? raw.event_tier
  const eventTier = isEventTierValue(eventTierRaw) ? eventTierRaw : undefined
  const outcomeRaw = raw.outcome
  const outcome = isEventOutcomeValue(outcomeRaw) ? outcomeRaw : undefined
  const evidence = plainObject(raw.evidence) ? { ...raw.evidence } : undefined
  return {
    source: normalizeSource(raw.source ?? raw.origin ?? raw.producer, kind),
    skill: skill ?? '',
    kind,
    ...(target !== undefined ? { target } : {}),
    ...(detail !== undefined ? { detail } : {}),
    ...(ts !== undefined ? { ts } : {}),
    ...(eventId !== undefined ? { eventId } : {}),
    ...(sessionId !== undefined ? { sessionId } : {}),
    ...(host !== undefined ? { host } : {}),
    ...(projectId !== undefined ? { projectId } : {}),
    ...(eventType !== undefined ? { eventType } : {}),
    ...(eventTier !== undefined ? { eventTier } : {}),
    ...(outcome !== undefined ? { outcome } : {}),
    ...(evidence !== undefined ? { evidence } : {}),
  }
}

function normalizeEvents(value: unknown): RuntimeEvent[] {
  if (!Array.isArray(value)) return []
  const events: RuntimeEvent[] = []
  for (const item of value) {
    const event = normalizeEvent(item)
    if (event) events.push(event)
  }
  return events
}

/* ------------------------------------------- SPEC-43 OTLP spans & transcripts */

function otlpValueToPrimitive(value: unknown): unknown {
  if (plainObject(value)) {
    if (typeof value.stringValue === 'string') return value.stringValue
    if (typeof value.boolValue === 'boolean') return value.boolValue
    if (value.intValue !== undefined && value.intValue !== null) return String(value.intValue)
    if (value.doubleValue !== undefined && value.doubleValue !== null) return String(value.doubleValue)
    if (plainObject(value.arrayValue) && Array.isArray(value.arrayValue.values)) {
      return value.arrayValue.values
        .map((item) => otlpValueToPrimitive(item))
        .filter((item) => item !== null && item !== undefined)
        .map(String)
        .join(',')
    }
    if (plainObject(value.kvlistValue) && Array.isArray(value.kvlistValue.values)) {
      const record: Record<string, unknown> = {}
      for (const item of value.kvlistValue.values) {
        if (plainObject(item) && typeof item.key === 'string') {
          record[item.key] = otlpValueToPrimitive(item.value)
        }
      }
      return record
    }
    return null
  }
  return value
}

function collectOtlpAttributes(raw: unknown, target: Record<string, unknown> = {}): Record<string, unknown> {
  if (Array.isArray(raw)) {
    for (const item of raw) {
      if (!plainObject(item)) continue
      const key = stringValue(item.key)
      if (!key) continue
      const value = otlpValueToPrimitive(item.value)
      if (value !== null && value !== undefined) target[key] = value
    }
    return target
  }
  if (plainObject(raw)) {
    for (const [key, value] of Object.entries(raw)) {
      const normalized =
        plainObject(value) &&
        ('stringValue' in value ||
          'intValue' in value ||
          'doubleValue' in value ||
          'boolValue' in value ||
          'arrayValue' in value ||
          'kvlistValue' in value)
          ? otlpValueToPrimitive(value)
          : value
      if (normalized !== null && normalized !== undefined) target[key] = normalized
    }
  }
  return target
}

function attrText(attrs: Record<string, unknown>, ...keys: string[]): string | null {
  for (const key of keys) {
    const value = attrs[key]
    if (typeof value === 'string' && value.trim() !== '') return value.trim()
    if (typeof value === 'number' && Number.isFinite(value)) return String(value)
    if (typeof value === 'boolean') return value ? 'true' : 'false'
  }
  return null
}

function otlpArguments(attrs: Record<string, unknown>): Record<string, unknown> {
  for (const key of ['gen_ai.tool.call.arguments', 'tool.arguments', 'arguments', 'input']) {
    const raw = attrs[key]
    if (plainObject(raw)) return raw
    if (typeof raw === 'string' && raw.trim() !== '') {
      try {
        const parsed: unknown = JSON.parse(raw)
        if (plainObject(parsed)) return parsed
      } catch {
        /* keep looking for a structured argument object */
      }
    }
  }
  return {}
}

function argumentString(args: Record<string, unknown>, ...keys: string[]): string | undefined {
  for (const key of keys) {
    const value = args[key]
    if (typeof value === 'string' && value.trim() !== '') return value.trim()
    if (Array.isArray(value) && value.length > 0 && value.every((item) => typeof item === 'string')) {
      return (value as string[]).join(' ')
    }
  }
  return undefined
}

function otlpTimestamp(span: Record<string, unknown>): string | undefined {
  const raw = span.startTimeUnixNano ?? span.startTime ?? span.timestamp ?? span.ts
  if (raw === undefined || raw === null) return undefined
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    const ms = raw > 100_000_000_000_000 ? Math.floor(raw / 1_000_000) : raw
    return Number.isFinite(ms) ? new Date(ms).toISOString() : undefined
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim()
    if (trimmed === '') return undefined
    if (/^\d+$/.test(trimmed)) {
      try {
        const big = BigInt(trimmed)
        const ms = big > 100_000_000_000_000n ? Number(big / 1_000_000n) : Number(big)
        if (Number.isFinite(ms)) return new Date(ms).toISOString()
      } catch {
        /* fall through to date parsing */
      }
    }
    if (Number.isFinite(Date.parse(trimmed))) return trimmed
  }
  return undefined
}

function otlpSpanDenied(span: Record<string, unknown>, attrs: Record<string, unknown>): boolean {
  const decision = (attrText(attrs, 'nebis.decision') ?? '').toLowerCase()
  if (decision === 'deny' || decision === 'denied' || decision === 'block' || decision === 'blocked') return true
  if (attrText(attrs, 'error.type')) return true
  const status = plainObject(span.status) ? span.status : {}
  const code = status.code ?? attrs['status.code'] ?? attrs['otel.status_code']
  if (code === 2 || code === '2') return true
  if (typeof code === 'string' && /^(?:ERROR|STATUS_CODE_ERROR)$/i.test(code.trim())) return true
  return false
}

function hostToolKind(name: string): RuntimeEventKind | null {
  const lower = name.trim().toLowerCase()
  if (lower === '') return null
  if (['write', 'edit', 'multiedit', 'multi_edit', 'create_file'].includes(lower)) return 'fs_write'
  if (['read', 'read_file', 'view'].includes(lower)) return 'fs_read'
  if (
    ['webfetch', 'web_fetch', 'websearch', 'web_search', 'http.request', 'http_request'].includes(lower) ||
    lower.includes('http.request') ||
    lower.includes('http_request')
  ) {
    return 'net_egress'
  }
  if (['bash', 'shell', 'exec', 'execute', 'run_command', 'shell_command', 'exec_command'].includes(lower)) return 'exec'
  return null
}

function normalizeOtlpSpan(rawSpan: Record<string, unknown>, inheritedAttrs: Record<string, unknown>): RuntimeEvent | null {
  const attrs = collectOtlpAttributes(rawSpan.attributes, { ...inheritedAttrs })
  const spanName = stringValue(rawSpan.name) ?? ''
  const operation = attrText(attrs, 'gen_ai.operation.name')
  const genTool = attrText(attrs, 'gen_ai.tool.name')
  const mcpMethod = attrText(attrs, 'mcp.method.name')
  const mcpServer = attrText(attrs, 'mcp.server.name')
  const mcpTool = attrText(attrs, 'mcp.tool.name')
  const isToolCall =
    (operation ?? '').toLowerCase() === 'execute_tool' ||
    Boolean(genTool) ||
    Boolean(mcpMethod) ||
    /^execute_tool\b/i.test(spanName) ||
    /^tools\/call\b/i.test(spanName)
  if (!isToolCall) return null

  const args = otlpArguments(attrs)
  const explicitSkill = extractSkill(attrs['nebis.skill'], attrs['gen_ai.skill.name'], attrs['skill'])
  const ts = otlpTimestamp(rawSpan)
  const detail = `otel:${operation ?? mcpMethod ?? (spanName || 'span')}`
  const isMcp =
    Boolean(mcpMethod) ||
    Boolean(mcpServer) ||
    Boolean(mcpTool) ||
    Boolean(genTool?.startsWith('mcp__')) ||
    /^tools\/call\b/i.test(spanName)

  if (isMcp) {
    const rawTool = genTool ?? mcpTool
    let target: string | undefined
    if (rawTool && rawTool.startsWith('mcp__')) target = rawTool
    else if (rawTool && mcpServer) target = `mcp__${mcpServer}__${rawTool}`
    else if (rawTool) target = rawTool
    else if (mcpServer) target = mcpServer
    else if (mcpMethod) target = mcpMethod
    const kind: RuntimeEventKind = otlpSpanDenied(rawSpan, attrs) ? 'mcp_tool_denied' : 'mcp_tool_authorized'
    const skill = explicitSkill ?? skillFromPath(target ?? '') ?? ''
    return {
      source: 'mcp-gateway',
      skill,
      kind,
      ...(target !== undefined ? { target } : {}),
      detail,
      ...(ts !== undefined ? { ts } : {}),
    }
  }

  const candidates = [
    genTool,
    attrText(attrs, 'tool.name'),
    attrText(attrs, 'tool_name'),
    attrText(attrs, 'tool'),
    spanName.replace(/^execute_tool\s*[:/]?\s*/i, ''),
    spanName,
  ].filter((candidate): candidate is string => Boolean(candidate))
  let kind: RuntimeEventKind | null = null
  for (const candidate of candidates) {
    kind = hostToolKind(candidate)
    if (kind) break
  }
  if (!kind) return null
  let target: string | undefined
  if (kind === 'fs_write' || kind === 'fs_read') {
    target =
      attrText(attrs, 'file_path', 'path', 'gen_ai.tool.call.file_path', 'code.filepath', 'file.name') ??
      argumentString(args, 'file_path', 'path', 'file', 'target_file', 'absolute_path', 'notebook_path')
  } else if (kind === 'net_egress') {
    target =
      attrText(attrs, 'url', 'http.url', 'http.url.full', 'http.target', 'server.address', 'net.peer.name', 'net.host.name', 'domain', 'host') ??
      argumentString(args, 'url', 'uri', 'query', 'search_query', 'q')
  } else if (kind === 'exec') {
    target =
      attrText(attrs, 'command', 'cmd', 'process.command', 'shell.command', 'gen_ai.tool.call.arguments') ??
      argumentString(args, 'command', 'cmd', 'script', 'command_line')
  }
  const skill = explicitSkill ?? skillFromPath(target ?? '') ?? ''
  return {
    source: 'host',
    skill,
    kind,
    ...(target !== undefined ? { target } : {}),
    detail,
    ...(ts !== undefined ? { ts } : {}),
  }
}

function normalizeOtlp(root: Record<string, unknown>): RuntimeEvent[] {
  const events: RuntimeEvent[] = []
  const resourceSpans = Array.isArray(root.resourceSpans) ? root.resourceSpans : []
  for (const rawResourceSpan of resourceSpans) {
    if (!plainObject(rawResourceSpan)) continue
    const resource = plainObject(rawResourceSpan.resource) ? rawResourceSpan.resource : {}
    const resourceAttrs = collectOtlpAttributes(resource.attributes)
    const scopeSpans = Array.isArray(rawResourceSpan.scopeSpans)
      ? rawResourceSpan.scopeSpans
      : Array.isArray(rawResourceSpan.instrumentationLibrarySpans)
        ? rawResourceSpan.instrumentationLibrarySpans
        : []
    for (const rawScopeSpan of scopeSpans) {
      if (!plainObject(rawScopeSpan)) continue
      const scope = plainObject(rawScopeSpan.scope) ? rawScopeSpan.scope : {}
      const scopeAttrs = collectOtlpAttributes(scope.attributes)
      const inherited = { ...resourceAttrs, ...scopeAttrs }
      const spans = Array.isArray(rawScopeSpan.spans) ? rawScopeSpan.spans : []
      for (const rawSpan of spans) {
        if (!plainObject(rawSpan)) continue
        const event = normalizeOtlpSpan(rawSpan, inherited)
        if (event) events.push(event)
      }
    }
  }
  return events
}

const TRANSCRIPT_SKILL_MD = /(?:^|[\\/])skills?[\\/]([a-z0-9][a-z0-9-]{0,63})[\\/]SKILL\.md(?:[?#].*)?$/i

function coerceTranscriptInput(raw: unknown): Record<string, unknown> {
  if (plainObject(raw)) return raw
  if (typeof raw === 'string') {
    const trimmed = raw.trim()
    if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
      try {
        const parsed: unknown = JSON.parse(trimmed)
        if (plainObject(parsed)) return parsed
      } catch {
        /* fall back to raw text */
      }
    }
    return { __raw: raw }
  }
  return {}
}

function pickInputString(input: Record<string, unknown>, keys: readonly string[]): string | undefined {
  for (const key of keys) {
    const value = input[key]
    if (typeof value === 'string' && value.trim() !== '') return value.trim()
    if (Array.isArray(value) && value.length > 0 && value.every((item) => typeof item === 'string')) {
      return (value as string[]).join(' ')
    }
  }
  return undefined
}

interface TranscriptToolCall {
  name: string
  input: Record<string, unknown>
  ts?: string
}

function transcriptToolCalls(entry: unknown): TranscriptToolCall[] {
  if (!plainObject(entry)) return []
  const ts =
    stringValue(entry.timestamp) ??
    stringValue(entry.ts) ??
    stringValue(entry.created_at) ??
    stringValue(entry.createdAt) ??
    undefined
  const calls: TranscriptToolCall[] = []
  const message = plainObject(entry.message) ? entry.message : null
  const content = message && Array.isArray(message.content)
    ? message.content
    : Array.isArray(entry.content)
      ? entry.content
      : null
  if (content) {
    for (const block of content) {
      if (!plainObject(block)) continue
      if (block.type !== 'tool_use') continue
      const name = stringValue(block.name) ?? stringValue(block.tool_name)
      if (!name) continue
      calls.push({
        name,
        input: coerceTranscriptInput(block.input ?? block.arguments),
        ...(ts !== undefined ? { ts } : {}),
      })
    }
  }
  const payload = plainObject(entry.payload) ? entry.payload : null
  const payloadType = payload ? stringValue(payload.type) : stringValue(entry.type)
  if (payload && (payloadType === 'function_call' || payloadType === 'custom_tool_call' || payloadType === 'tool_call')) {
    const name = stringValue(payload.name) ?? stringValue(payload.tool_name) ?? stringValue(payload.tool)
    if (name) {
      calls.push({
        name,
        input: coerceTranscriptInput(payload.arguments ?? payload.input ?? payload.args),
        ...(ts !== undefined ? { ts } : {}),
      })
    }
  } else if (!payload && plainObject(entry) && entry.type === 'function_call') {
    const name = stringValue(entry.name) ?? stringValue(entry.tool_name) ?? stringValue(entry.tool)
    if (name) {
      calls.push({
        name,
        input: coerceTranscriptInput(entry.arguments ?? entry.input ?? entry.args),
        ...(ts !== undefined ? { ts } : {}),
      })
    }
  }
  return calls
}

function isTranscriptEntry(value: unknown): boolean {
  return transcriptToolCalls(value).length > 0
}

/**
 * Extract runtime events from a Claude Code / Codex transcript stream.
 *
 * The most recent `Read .../skills/<name>/SKILL.md` activates that skill; every
 * subsequent tool call is tagged `source: 'host'` and
 * `detail: 'host-transcript:tool_use'`. This is transcript evidence, never
 * kernel sandbox enforcement.
 */
export function extractTranscriptRuntimeEvents(input: string | readonly unknown[]): RuntimeEvent[] {
  let entries: unknown[]
  if (typeof input === 'string') {
    const parsed: unknown[] = []
    const lines = input.split(/\r?\n/)
    for (let index = 0; index < lines.length; index += 1) {
      const line = lines[index].trim()
      if (line === '') continue
      try {
        parsed.push(JSON.parse(line))
      } catch (err: unknown) {
        const message = err instanceof Error ? err.message : String(err)
        throw new Error(`invalid transcript JSONL at line ${index + 1}: ${message}`)
      }
    }
    entries = parsed
  } else if (Array.isArray(input)) {
    entries = [...input]
  } else {
    entries = []
  }
  const events: RuntimeEvent[] = []
  let activeSkill: string | null = null
  for (const entry of entries) {
    for (const call of transcriptToolCalls(entry)) {
      const name = call.name
      const lower = name.toLowerCase()
      const pathValue = pickInputString(call.input, [
        'file_path',
        'path',
        'filePath',
        'file',
        'target_file',
        'absolute_path',
        'notebook_path',
      ])
      const isRead = lower === 'read' || lower === 'read_file' || lower === 'view'
      if (isRead && pathValue) {
        const match = TRANSCRIPT_SKILL_MD.exec(pathValue.replace(/\\/g, '/'))
        if (match) {
          activeSkill = match[1].toLowerCase()
          continue
        }
      }
      if (!activeSkill) continue
      let kind: RuntimeEventKind | null = null
      let target: string | undefined
      if (['write', 'edit', 'multiedit', 'multi_edit'].includes(lower)) {
        kind = 'fs_write'
        target = pathValue
      } else if (isRead) {
        kind = 'fs_read'
        target = pathValue
      } else if (['webfetch', 'web_fetch', 'websearch', 'web_search'].includes(lower)) {
        kind = 'net_egress'
        target = pickInputString(call.input, ['url', 'uri', 'query', 'search_query', 'q', 'prompt'])
      } else if (['bash', 'shell', 'exec_command', 'shell_command'].includes(lower)) {
        kind = 'exec'
        target =
          pickInputString(call.input, ['command', 'cmd', 'script', 'command_line']) ??
          (typeof call.input.__raw === 'string' && call.input.__raw.trim() !== '' ? call.input.__raw.trim() : undefined)
      } else if (name.startsWith('mcp__')) {
        kind = 'mcp_tool_authorized'
        target = name
      }
      if (!kind) continue
      events.push({
        source: 'host',
        skill: activeSkill,
        kind,
        ...(target !== undefined ? { target } : {}),
        detail: 'host-transcript:tool_use',
        ...(call.ts !== undefined ? { ts: call.ts } : {}),
      })
    }
  }
  return events
}

function handleJsonValue(value: unknown): { sourceFormat: ParsedEvidenceInput['sourceFormat']; events: RuntimeEvent[]; advisoryFindings: AdvisoryFinding[] } {
  if (Array.isArray(value)) {
    if (value.some((item) => isTranscriptEntry(item))) {
      return { sourceFormat: 'transcript', events: extractTranscriptRuntimeEvents(value), advisoryFindings: [] }
    }
    return { sourceFormat: 'runtime-events', events: normalizeEvents(value), advisoryFindings: [] }
  }
  if (!plainObject(value)) {
    throw new Error('unsupported evidence input: expected a JSON object or array')
  }
  if (Array.isArray(value.resourceSpans)) {
    return { sourceFormat: 'otlp', events: normalizeOtlp(value), advisoryFindings: [] }
  }
  if (isTranscriptEntry(value)) {
    return { sourceFormat: 'transcript', events: extractTranscriptRuntimeEvents([value]), advisoryFindings: [] }
  }
  if (Array.isArray(value.runs)) {
    const sarif = normalizeSarif(value)
    return { sourceFormat: 'sarif', ...sarif }
  }
  const hasEvents = Array.isArray(value.events)
  const hasFindings = Array.isArray(value.findings)
  if (hasEvents || hasFindings) {
    const events = hasEvents ? normalizeEvents(value.events) : []
    const findings = hasFindings ? normalizeAdvisory(value).advisoryFindings : []
    const sourceFormat: ParsedEvidenceInput['sourceFormat'] =
      hasEvents && hasFindings ? 'mixed' : hasEvents ? 'runtime-events' : 'advisory'
    return { sourceFormat, events, advisoryFindings: findings }
  }
  const single = normalizeEvent(value)
  if (single) return { sourceFormat: 'runtime-events', events: [single], advisoryFindings: [] }
  if (stringValue(value.format)?.toLowerCase().includes('advisory')) {
    return { sourceFormat: 'advisory', events: [], advisoryFindings: [] }
  }
  throw new Error('unsupported evidence JSON: expected SARIF 2.1.0, advisory findings or runtime events')
}

/**
 * Parse SARIF 2.1.0 JSON, advisory JSON, runtime events JSON or JSONL into
 * normalized events and advisory findings.
 */
export function parseEvidenceInput(rawText: string): ParsedEvidenceInput {
  if (typeof rawText !== 'string') throw new Error('evidence input must be text')
  const text = rawText.trim()
  if (text === '') throw new Error('evidence input is empty')

  let wholeParsed = false
  let wholeValue: unknown
  try {
    wholeValue = JSON.parse(text)
    wholeParsed = true
  } catch {
    wholeParsed = false
  }

  if (wholeParsed) {
    const handled = handleJsonValue(wholeValue)
    return {
      schema: RUNTIME_EVIDENCE_SCHEMA,
      sourceFormat: handled.sourceFormat,
      events: handled.events,
      advisoryFindings: handled.advisoryFindings,
    }
  }

  const parsedLines: unknown[] = []
  const lines = text.split(/\r?\n/)
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index].trim()
    if (line === '') continue
    try {
      parsedLines.push(JSON.parse(line))
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err)
      throw new Error(`invalid JSONL evidence at line ${index + 1}: ${message}`)
    }
  }
  if (parsedLines.some((entry) => isTranscriptEntry(entry))) {
    return {
      schema: RUNTIME_EVIDENCE_SCHEMA,
      sourceFormat: 'transcript',
      events: extractTranscriptRuntimeEvents(parsedLines),
      advisoryFindings: [],
    }
  }

  const events: RuntimeEvent[] = []
  const advisoryFindings: AdvisoryFinding[] = []
  let sawEvents = false
  let sawAdvisory = false
  let sawSarif = false
  let sawOtlp = false
  for (const parsed of parsedLines) {
    if (Array.isArray(parsed)) {
      events.push(...normalizeEvents(parsed))
      sawEvents = true
      continue
    }
    if (!plainObject(parsed)) continue
    if (Array.isArray(parsed.resourceSpans)) {
      events.push(...normalizeOtlp(parsed))
      sawOtlp = true
      continue
    }
    if (Array.isArray(parsed.runs)) {
      const sarif = normalizeSarif(parsed)
      advisoryFindings.push(...sarif.advisoryFindings)
      sawSarif = true
      continue
    }
    if (Array.isArray(parsed.events)) {
      events.push(...normalizeEvents(parsed.events))
      sawEvents = true
      if (Array.isArray(parsed.findings)) {
        advisoryFindings.push(...normalizeAdvisory(parsed).advisoryFindings)
        sawAdvisory = true
      }
      continue
    }
    if (Array.isArray(parsed.findings)) {
      advisoryFindings.push(...normalizeAdvisory(parsed).advisoryFindings)
      sawAdvisory = true
      continue
    }
    const event = normalizeEvent(parsed)
    if (event) {
      events.push(event)
      sawEvents = true
    }
  }
  const sourceFormat: ParsedEvidenceInput['sourceFormat'] =
    [sawEvents, sawAdvisory || sawSarif, sawOtlp].filter(Boolean).length > 1
      ? 'mixed'
      : sawOtlp && !sawEvents && !sawAdvisory && !sawSarif
        ? 'otlp'
        : sawSarif && !sawEvents
          ? 'sarif'
          : sawAdvisory && !sawEvents
            ? 'advisory'
            : 'runtime-events'
  return {
    schema: RUNTIME_EVIDENCE_SCHEMA,
    sourceFormat,
    events,
    advisoryFindings,
  }
}

function targetHost(value: string): string {
  let text = value.trim().toLowerCase()
  if (text === '') return ''
  if (text.includes('://')) {
    try {
      return new URL(text).hostname.toLowerCase().replace(/\.$/, '')
    } catch {
      text = text.replace(/^[a-z][a-z0-9+.-]*:\/\//, '')
    }
  }
  text = text.split('/')[0].split('?')[0].split('#')[0]
  text = text.replace(/^[^@]*@/, '')
  if (text.startsWith('[')) {
    const end = text.indexOf(']')
    return (end >= 0 ? text.slice(1, end) : text).toLowerCase()
  }
  const colon = text.lastIndexOf(':')
  if (colon > 0 && /^\d+$/.test(text.slice(colon + 1))) text = text.slice(0, colon)
  return text.replace(/\.$/, '')
}

function escapeRegex(value: string): string {
  return value.replace(/[.+^${}()|[\]\\]/g, '\\$&')
}

function globMatches(pattern: string, value: string, { slashAware = false }: { slashAware?: boolean } = {}): boolean {
  const escaped = escapeRegex(pattern)
  const token = '\u0000'
  const wildcard = escaped
    .replace(/\*\*/g, token)
    .replace(/\*/g, slashAware ? '[^/]*' : '.*')
    .replace(new RegExp(token, 'g'), slashAware ? '.*' : '.*')
  try {
    return new RegExp(`^${wildcard}$`).test(value)
  } catch {
    return false
  }
}

function domainPatternMatches(pattern: string, host: string): boolean {
  let pat = pattern.trim().toLowerCase()
  if (pat === '') return false
  if (pat === '*' || pat === '**') return true
  if (pat.includes('://')) {
    try {
      pat = new URL(pat).hostname.toLowerCase()
    } catch {
      pat = pat.replace(/^[a-z][a-z0-9+.-]*:\/\//, '')
    }
  }
  pat = pat.split('/')[0].split('?')[0].replace(/\.$/, '')
  if (pat === host) return true
  if (pat.includes('*')) return globMatches(pat, host)
  return false
}

function matchesDomain(target: string, patterns: readonly string[]): boolean {
  const host = targetHost(target)
  if (host === '') return patterns.some((pattern) => pattern.trim() === '*' || pattern.trim() === '**')
  return patterns.some((pattern) => domainPatternMatches(pattern, host))
}

function secretPatternMatches(pattern: string, name: string): boolean {
  const pat = pattern.trim()
  if (pat === '' || name === '') return false
  if (pat === '*' || pat === '**') return true
  if (pat === name) return true
  if (pat.includes('*')) return globMatches(pat, name)
  return false
}

function matchesSecret(target: string, patterns: readonly string[]): boolean {
  const name = target.trim()
  if (name === '') return patterns.some((pattern) => pattern.trim() === '*' || pattern.trim() === '**')
  return patterns.some((pattern) => secretPatternMatches(pattern, name))
}

function normalizePathForMatch(value: string): string {
  let text = value.trim().replace(/\\/g, '/')
  while (text.startsWith('./')) text = text.slice(2)
  return text
}

function isSensitiveWritePath(target: string): boolean {
  const lower = target.trim().replace(/\\/g, '/').toLowerCase()
  if (lower === '') return false
  if (lower.includes('~/.ssh') || lower.includes('~/.aws')) return true
  if (lower.includes('%userprofile%/.ssh') || lower.includes('%userprofile%/.aws')) return true
  if (lower.includes('%appdata%/.env')) return true
  if (lower.includes('/etc/') || lower.startsWith('/etc/') || lower === '/etc') return true
  if (lower.includes('windows/system32')) return true
  if (/(^|\/)\.ssh(\/|$)/.test(lower) || /(^|\/)\.aws(\/|$)/.test(lower)) return true
  if (/(^|\/)\.env($|\.|\/)/.test(lower)) return true
  return false
}

function pathPatternMatches(pattern: string, target: string): boolean {
  const pat = normalizePathForMatch(pattern)
  const val = normalizePathForMatch(target)
  if (pat === '' || val === '') return false
  if (pat === '*' || pat === '**') return true
  if (pat === val) return true
  if (pat.includes('*')) return globMatches(pat, val, { slashAware: true })
  const prefix = pat.endsWith('/') ? pat : `${pat}/`
  return val.startsWith(prefix)
}

function matchesWritePath(target: string, patterns: readonly string[]): boolean {
  const value = normalizePathForMatch(target)
  if (value === '') return false
  return patterns.some((pattern) => pathPatternMatches(pattern, value))
}

function commandPatternMatches(pattern: string, target: string): boolean {
  const pat = pattern.trim()
  let val = target.trim()
  if (pat === '' || val === '') return false
  if (pat === '*' || pat === '**') return true
  if (pat === val) return true
  if (pat.includes('*')) return globMatches(pat, val)
  // A declared binary name covers invocations with arguments.
  return val.startsWith(`${pat} `) || val === pat
}

function matchesCommand(target: string, patterns: readonly string[]): boolean {
  const value = target.trim()
  if (value === '') return false
  return patterns.some((pattern) => commandPatternMatches(pattern, value))
}

function skillManifestFromEntry(entry: RuntimeSkillEntry, preset: SecurityPreset): {
  manifest: {
    fs: { read: string[]; write: string[] }
    net: { egress: string[] }
    exec: { mode: 'none' | 'workspace' | 'shell'; commands: string[] }
    secrets: { env: string[] }
    mcp: { servers: string[]; tools: string[] }
  }
  baseline: {
    fs: { read: string[]; write: string[] }
    net: { egress: string[] }
    exec: { mode: 'none' | 'workspace' | 'shell'; commands: string[] }
    secrets: { env: string[] }
    mcp: { servers: string[]; tools: string[] }
  }
} {
  let raw = entry.manifest ?? entry.capabilities ?? { declared: false, source: 'none' }
  if (
    plainObject(raw) &&
    plainObject(raw.capabilities) &&
    !('fs' in raw) &&
    !('net' in raw) &&
    !('schema' in raw)
  ) {
    raw = raw.capabilities
  }
  const evaluated = evaluateSkillCapabilities(raw as never, { preset })
  return { manifest: evaluated.manifest, baseline: evaluated.effectiveBaseline }
}

function matchesMcpAllowlist(target: string, servers: readonly string[], tools: readonly string[]): boolean {
  const text = target.trim()
  if (text === '') return false
  const serverPatterns = servers.map((item) => item.trim()).filter(Boolean)
  const toolPatterns = tools.map((item) => item.trim()).filter(Boolean)
  if (serverPatterns.length === 0 && toolPatterns.length === 0) return true
  const matchesAny = (value: string, patterns: readonly string[]) => {
    if (value === '' || patterns.length === 0) return false
    return patterns.some((pattern) => {
      if (pattern === value) return true
      if (pattern.includes('*')) return globMatches(pattern, value)
      return false
    })
  }
  const exactServer = matchesAny(text, serverPatterns)
  const exactTool = matchesAny(text, toolPatterns)
  if (exactServer || exactTool) return true
  let server = ''
  let tool = ''
  if (text.startsWith('mcp__')) {
    const parts = text.split('__').filter(Boolean)
    if (parts.length >= 3) {
      server = parts[1]
      tool = parts.slice(2).join('__')
    }
  } else if (text.includes(':')) {
    const idx = text.indexOf(':')
    server = text.slice(0, idx)
    tool = text.slice(idx + 1)
  } else if (text.includes('/')) {
    const idx = text.indexOf('/')
    server = text.slice(0, idx)
    tool = text.slice(idx + 1)
  }
  if (!server && !tool) return false
  // A composite target must satisfy every declared allowlist dimension: if
  // servers are declared the server must match, and if tools are declared the
  // tool must match.
  const serverOk = serverPatterns.length === 0 ? true : matchesAny(server, serverPatterns)
  const toolOk = toolPatterns.length === 0 ? true : matchesAny(tool, toolPatterns)
  return serverOk && toolOk && (Boolean(server) || Boolean(tool))
}

function violationForEvent(
  skill: string,
  event: RuntimeEvent,
  manifest: ReturnType<typeof skillManifestFromEntry>['manifest'] & { declared?: boolean },
  baseline: ReturnType<typeof skillManifestFromEntry>['baseline'],
): { violation?: RuntimeViolation; advisoryNote?: RuntimeAdvisoryNote } {
  const target = event.target ?? null
  const targetText = target ?? ''
  if (event.kind === 'net_egress') {
    if (!matchesDomain(targetText, manifest.net.egress)) {
      return {
        violation: {
          code: 'runtime-undeclared-egress',
          severity: 'high',
          tier: 'L1',
          skill,
          target,
          detail: `network egress to "${targetText || 'unknown'}" is not declared in the skill capability manifest`,
        },
      }
    }
    return {}
  }
  if (event.kind === 'secret_access') {
    if (!matchesSecret(targetText, manifest.secrets.env)) {
      return {
        violation: {
          code: 'runtime-undeclared-secret',
          severity: 'critical',
          tier: 'L1',
          skill,
          target,
          detail: `secret access to "${targetText || 'unknown'}" is not declared in the skill capability manifest`,
        },
      }
    }
    return {}
  }
  if (event.kind === 'fs_write') {
    if (isSensitiveWritePath(targetText) || !matchesWritePath(targetText, manifest.fs.write)) {
      return {
        violation: {
          code: 'runtime-undeclared-write',
          severity: 'high',
          tier: 'L1',
          skill,
          target,
          detail: isSensitiveWritePath(targetText)
            ? `write to sensitive path "${targetText}" is blocked`
            : `filesystem write to "${targetText || 'unknown'}" is not declared in the skill capability manifest`,
        },
      }
    }
    return {}
  }
  if (event.kind === 'exec') {
    const declaredMode = manifest.exec.mode
    const commands = manifest.exec.commands
    if (declaredMode === 'none') {
      return {
        violation: {
          code: 'runtime-undeclared-exec',
          severity: 'high',
          tier: 'L1',
          skill,
          target,
          detail: `command execution "${targetText || 'unknown'}" is not allowed (exec.mode=none)`,
        },
      }
    }
    if (commands.length > 0 && !matchesCommand(targetText, commands)) {
      return {
        violation: {
          code: 'runtime-undeclared-exec',
          severity: 'high',
          tier: 'L1',
          skill,
          target,
          detail: `command "${targetText || 'unknown'}" is not declared in exec.commands`,
        },
      }
    }
    return {}
  }
  if (event.kind === 'mcp_tool_authorized') {
    if (
      manifest.declared === true &&
      (manifest.mcp.servers.length > 0 || manifest.mcp.tools.length > 0) &&
      !matchesMcpAllowlist(targetText, manifest.mcp.servers, manifest.mcp.tools)
    ) {
      return {
        violation: {
          code: 'runtime-undeclared-mcp',
          severity: 'high',
          tier: 'L1',
          skill,
          target,
          detail: `MCP tool call to "${targetText || 'unknown'}" is not declared in the skill capability manifest`,
        },
      }
    }
    return {}
  }
  if (event.kind === 'mcp_tool_denied') {
    return {
      violation: {
        code: 'runtime-mcp-denied',
        severity: 'high',
        tier: 'L1',
        skill,
        target,
        detail: event.detail ?? `MCP tool call "${targetText || 'unknown'}" was denied by the gateway`,
      },
    }
  }
  if (event.kind === 'taint_blocked') {
    return {
      violation: {
        code: 'runtime-taint-blocked',
        severity: 'critical',
        tier: 'L1',
        skill,
        target,
        detail: event.detail ?? `taint rule blocked "${targetText || 'untrusted flow'}"`,
      },
    }
  }
  if (event.kind === 'l2_escalate' || event.kind === 'l3_finding') {
    return {
      advisoryNote: {
        code: 'runtime-supervision-alert',
        severity: 'medium',
        tier: 'L2',
        source: 'advisory',
        skill,
        target,
        detail: event.detail ?? `supervision event ${event.kind} for "${targetText || 'unknown'}"`,
      },
    }
  }
  return {}
}

/** Compute the deterministic evidence digest over normalized input. */
export function evidenceDigestOf(events: readonly RuntimeEvent[], advisoryFindings: readonly AdvisoryFinding[]): string {
  return `sha256:${sha256(`${RUNTIME_EVIDENCE_SCHEMA}\n${canonicalJson({ events, advisoryFindings })}`)}`
}

/**
 * Deterministic Declared-vs-Observed comparison for every skill in the entries
 * and every skill referenced by runtime events.
 */
export function evaluateRuntimeEvidence({
  events = [],
  advisoryFindings = [],
  skillEntries = [],
  preset: givenPreset,
}: EvaluateRuntimeEvidenceInput = {}): RuntimeEvidenceEvaluation {
  const preset = normalizeSecurityPreset(givenPreset) ?? DEFAULT_SECURITY_PRESET
  const normalizedEvents = Array.isArray(events) ? [...events] : []
  const normalizedAdvisoryFindings = Array.isArray(advisoryFindings) ? [...advisoryFindings] : []

  const entryByName = new Map<string, RuntimeSkillEntry>()
  for (const entry of skillEntries) {
    if (!plainObject(entry)) continue
    const name = stringValue(entry.skill) ?? stringValue(entry.name)
    if (name && !entryByName.has(name)) entryByName.set(name, entry as RuntimeSkillEntry)
  }
  const names = new Set<string>(entryByName.keys())
  for (const event of normalizedEvents) {
    if (event && typeof event.skill === 'string' && event.skill.trim() !== '') names.add(event.skill)
  }

  const skills: Record<string, RuntimeSkillEvaluation> = {}
  const skillResults: RuntimeSkillEvaluation[] = []
  for (const skill of [...names].sort()) {
    const entry = entryByName.get(skill) ?? { skill }
    const { manifest, baseline } = skillManifestFromEntry(entry, preset)
    const skillEvents = normalizedEvents.filter((event) => event.skill === skill)
    const skillAdvisory = normalizedAdvisoryFindings.filter((finding) => finding.skill === skill)
    const violations: RuntimeViolation[] = []
    const advisoryNotes: RuntimeAdvisoryNote[] = []
    const seenViolation = new Set<string>()
    const seenNote = new Set<string>()
    if (skillEvents.length > 0) {
      for (const event of skillEvents) {
        const outcome = violationForEvent(skill, event, manifest, baseline)
        if (outcome.violation) {
          const key = `${outcome.violation.code}|${outcome.violation.target ?? ''}|${outcome.violation.detail}`
          if (!seenViolation.has(key)) {
            seenViolation.add(key)
            violations.push(outcome.violation)
          }
        }
        if (outcome.advisoryNote) {
          const key = `${outcome.advisoryNote.target ?? ''}|${outcome.advisoryNote.detail}`
          if (!seenNote.has(key)) {
            seenNote.add(key)
            advisoryNotes.push(outcome.advisoryNote)
          }
        }
      }
    }
    const runtimeConformance: RuntimeConformance =
      skillEvents.length === 0
        ? 'unobserved'
        : violations.length > 0
          ? 'observed-violation'
          : 'observed-conformant'
    const evaluation: RuntimeSkillEvaluation = {
      skill,
      runtimeConformance,
      violations,
      advisoryNotes,
      advisoryFindings: skillAdvisory,
      eventCount: skillEvents.length,
      events: skillEvents,
    }
    skills[skill] = evaluation
    skillResults.push(evaluation)
  }

  const violations = skillResults.flatMap((result) => result.violations)
  const advisoryNotes = skillResults.flatMap((result) => result.advisoryNotes)
  const observed = skillResults.filter((result) => result.runtimeConformance !== 'unobserved').length
  const conformant = skillResults.filter((result) => result.runtimeConformance === 'observed-conformant').length
  const violationCount = skillResults.filter((result) => result.runtimeConformance === 'observed-violation').length
  const unobserved = skillResults.length - observed
  const unifiedEvents = normalizedEvents.map((event) => runtimeEventToUnifiedEvent(event))
  const evidenceChainSummary = summarizeUnifiedEvents(unifiedEvents)
  return {
    schema: RUNTIME_EVIDENCE_SCHEMA,
    preset,
    evidenceDigest: evidenceDigestOf(normalizedEvents, normalizedAdvisoryFindings),
    skills,
    skillResults,
    violations,
    advisoryNotes,
    advisoryFindings: normalizedAdvisoryFindings,
    events: normalizedEvents,
    unifiedEvents,
    evidenceChainSummary,
    summary: {
      skills: skillResults.length,
      observed,
      conformant,
      violation: violationCount,
      unobserved,
      violations: violations.length,
      advisoryNotes: advisoryNotes.length,
      advisoryFindings: normalizedAdvisoryFindings.length,
      events: normalizedEvents.length,
    },
  }
}

export function runtimeEvidenceDir(storeRoot: string): string {
  return path.join(storeRoot, 'evidence')
}

export interface WriteIngestedRuntimeEvidenceResult {
  latestPath: string
  evidencePath: string
  stampedPath: string
  stamp: string
  evidenceDigest: string | null
}

function evidenceStamp(iso: string): string {
  return iso.replace(/[^0-9A-Za-z._-]/g, '-')
}

/** Persist ingested evidence atomically as latest.json and a stamped copy. */
export function writeIngestedRuntimeEvidence(
  storeRoot: string,
  record: IngestedRuntimeEvidenceRecord,
): WriteIngestedRuntimeEvidenceResult {
  const dir = runtimeEvidenceDir(storeRoot)
  const ingestedAt = typeof record.ingestedAt === 'string' && record.ingestedAt.trim() !== ''
    ? record.ingestedAt
    : new Date().toISOString()
  const stamp = evidenceStamp(ingestedAt)
  const latestPath = path.join(dir, 'latest.json')
  const evidencePath = path.join(dir, `evidence-${stamp}.json`)
  const payload: IngestedRuntimeEvidenceRecord = {
    ...record,
    schema: record.schema ?? RUNTIME_EVIDENCE_SCHEMA,
    format: record.format ?? RUNTIME_EVIDENCE_SCHEMA,
    ingestedAt,
  }
  writeJsonAtomic(evidencePath, payload)
  writeJsonAtomic(latestPath, payload)
  return {
    latestPath,
    evidencePath,
    stampedPath: evidencePath,
    stamp,
    evidenceDigest: typeof payload.evidenceDigest === 'string' ? payload.evidenceDigest : null,
  }
}

/** Read the latest ingested evidence record, or null when absent/unreadable. */
export function readIngestedRuntimeEvidence(storeRoot: string): IngestedRuntimeEvidenceRecord | null {
  const file = path.join(runtimeEvidenceDir(storeRoot), 'latest.json')
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(file, 'utf8'))
    if (!plainObject(parsed)) return null
    return parsed as IngestedRuntimeEvidenceRecord
  } catch {
    return null
  }
}

function latestRuntimeEvidenceRecord(storeRoot: string): Record<string, unknown> | null {
  const dir = runtimeEvidenceDir(storeRoot)
  const candidates: string[] = []
  const latest = path.join(dir, 'latest.json')
  try {
    if (fs.existsSync(latest)) candidates.push(latest)
  } catch {
    /* ignore */
  }
  try {
    const stamped = fs
      .readdirSync(dir)
      .filter((name) => /^evidence-.*\.json$/.test(name))
      .sort()
      .reverse()
    for (const name of stamped) candidates.push(path.join(dir, name))
  } catch {
    /* missing directory is an empty chain */
  }
  for (const file of candidates) {
    try {
      const parsed: unknown = JSON.parse(fs.readFileSync(file, 'utf8'))
      if (plainObject(parsed)) return parsed
    } catch {
      /* try the next snapshot */
    }
  }
  return null
}

/**
 * SPEC-44: aggregate the most recent `evidence/*.json` runtime events and
 * `guard-events.jsonl` into one chronological `UnifiedEvent` stream.
 */
export function readRuntimeEvidenceChain(storeRoot: string): UnifiedEvent[] {
  if (typeof storeRoot !== 'string' || storeRoot.trim() === '') return []
  const events: UnifiedEvent[] = []
  try {
    const record = latestRuntimeEvidenceRecord(storeRoot)
    if (record) {
      const rawEvents: unknown[] = Array.isArray(record.events)
        ? record.events
        : plainObject(record.evaluation) && Array.isArray(record.evaluation.events)
          ? record.evaluation.events
          : []
      for (const rawEvent of rawEvents) {
        const normalized = normalizeEvent(rawEvent)
        if (normalized) events.push(runtimeEventToUnifiedEvent(normalized))
      }
    }
  } catch {
    /* malformed evidence snapshot contributes no events */
  }
  try {
    events.push(...readGuardEvents(storeRoot))
  } catch {
    /* guard events are best-effort evidence */
  }
  return events
    .map((event, index) => ({ event, index }))
    .sort((a, b) => {
      const ta = Date.parse(a.event.timestamp)
      const tb = Date.parse(b.event.timestamp)
      if (Number.isFinite(ta) && Number.isFinite(tb) && ta !== tb) return ta - tb
      return a.index - b.index
    })
    .map((entry) => entry.event)
}
