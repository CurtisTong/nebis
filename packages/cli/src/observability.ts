/**
 * SPEC-51: unified read-only runtime observability projection (`nebis-health/v1`).
 *
 * This module is the single source of truth for the six runtime health
 * dimensions shared by `doctor`, `status` and `report`. It only reads store
 * files and adapter metadata; it never writes, locks, spawns or mutates state.
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { inspectAll } from './adapters.js'
import { KERNEL_ROOT, loadConfig } from './cli-core.js'
import { classifyEventTier, normalizeUnifiedEvent } from './event-protocol.js'
import { readHostManifest } from './export-links.js'
import { reconcileLedgerWithStore, verifyLedgerIntegrity } from './ledger.js'
import { explainEffectivePolicy } from './policy-presets.js'
import { detectEnforcementTier } from './policy-compiler.js'
import { checkConfigValues } from './risk-config.js'
import {
  RUNTIME_EVIDENCE_SCHEMA,
  evaluateRuntimeEvidence,
  readIngestedRuntimeEvidence,
  readRuntimeEvidenceChain,
  summarizeUnifiedEvents,
} from './runtime-evidence.js'
import { defaultWriteScope, resolutionOrder, resolveConfig } from './scope.js'
import { readQuarantinedSkills, readRevokedTokens } from './skill-quarantine.js'
import { verifySkillLock } from './skill-lock.js'
import {
  JSONL_TAIL_STATES,
  TX_STATES,
  droppedTurns,
  inspectJsonlTail,
  inspectStoreTx,
  layout,
  listProposals,
  listSkills,
  readMemory,
  readQueueSince,
  readUsage,
} from './store.js'
import { loadTeam } from './team.js'
import type { EventOutcome, UnifiedEvent } from './event-protocol.js'
import type { QueueRecord, StoredProposal, UsageRecord } from './store.js'
import type { RuntimeEvidenceEvaluation, RuntimeSkillEvaluation } from './runtime-evidence.js'

export const OBSERVABILITY_SCHEMA = 'nebis-health/v1'

export type HealthLevel = 'healthy' | 'degraded' | 'unobserved' | 'blocked'

export interface DimensionStatus {
  status: HealthLevel
  code: string
  summary: string
  metrics: Record<string, unknown>
  nextCommand: string | null
}

export interface ObservabilitySnapshot {
  schema: 'nebis-health/v1'
  scope: string
  generatedAt: string
  overallHealth: HealthLevel
  dimensions: {
    agentConnection: DimensionStatus
    hookTrigger: DimensionStatus
    eventCapture: DimensionStatus
    knowledgeInjection: DimensionStatus
    policyEnforcement: DimensionStatus
    ledgerIntegrity: DimensionStatus
  }
  nextActions: Array<{ dimension: string; code: string; command: string }>
}

export type ObservabilityDimension = keyof ObservabilitySnapshot['dimensions']

export const OBSERVABILITY_DIMENSIONS: readonly ObservabilityDimension[] = [
  'agentConnection',
  'hookTrigger',
  'eventCapture',
  'knowledgeInjection',
  'policyEnforcement',
  'ledgerIntegrity',
]

export interface ObservabilityOptions {
  scope?: string
  cwd?: string
  home?: string
  config?: Record<string, unknown> | null
  now?: number
  env?: NodeJS.ProcessEnv
}

const DIMENSION_LABELS: Record<ObservabilityDimension, { en: string; zh: string }> = {
  agentConnection: { en: 'Agent connection', zh: 'Agent 连接' },
  hookTrigger: { en: 'Hook trigger', zh: 'Hook 触发' },
  eventCapture: { en: 'Event capture', zh: '事件采集' },
  knowledgeInjection: { en: 'Knowledge injection', zh: '知识注入' },
  policyEnforcement: { en: 'Policy enforcement', zh: '策略执行' },
  ledgerIntegrity: { en: 'Ledger integrity', zh: '账本完整性' },
}

export function observabilityDimensionLabel(dimension: ObservabilityDimension, { zh = false }: { zh?: boolean } = {}): string {
  const label = DIMENSION_LABELS[dimension]
  return zh ? label.zh : label.en
}

function safe<T>(fn: () => T, fallback: T): T {
  try {
    return fn()
  } catch {
    return fallback
  }
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

function dimension(
  status: HealthLevel,
  code: string,
  summary: string,
  metrics: Record<string, unknown>,
  nextCommand: string | null = null,
): DimensionStatus {
  return { status, code, summary, metrics, nextCommand }
}

function queueRecordOutcome(value: unknown): EventOutcome {
  if (typeof value !== 'string') return 'observed'
  const normalized = value.toLowerCase()
  if (normalized === 'failed' || normalized === 'failure' || normalized === 'error' || normalized === 'partial') return 'error'
  if (normalized === 'ok' || normalized === 'success' || normalized === 'passed') return 'allow'
  if (normalized === 'denied' || normalized === 'blocked') return 'deny'
  return 'observed'
}

function queueRecordToUnified(record: QueueRecord): UnifiedEvent {
  const source = typeof record.source === 'string' && record.source.trim() !== '' ? record.source : 'unknown'
  return normalizeUnifiedEvent({
    eventType: typeof record.event === 'string' && record.event.trim() !== '' ? record.event : 'record.observation',
    host: typeof record.tool === 'string' && record.tool.trim() !== '' ? record.tool : 'unknown',
    sessionId: typeof record.session === 'string' && record.session.trim() !== '' ? record.session : null,
    projectId: typeof record.project === 'string' && record.project.trim() !== '' ? record.project : null,
    timestamp: typeof record.ts === 'string' && record.ts.trim() !== '' ? record.ts : new Date(0).toISOString(),
    source,
    eventTier: classifyEventTier(source, 'record'),
    outcome: queueRecordOutcome(record.outcome),
    evidence: {
      recordId: typeof record.id === 'string' ? record.id : null,
      signals: Array.isArray(record.signals) ? record.signals : [],
    },
  })
}

function countBy(values: Iterable<string>): Record<string, number> {
  const counts: Record<string, number> = {}
  for (const value of values) counts[value] = (counts[value] ?? 0) + 1
  return Object.fromEntries(Object.entries(counts).sort(([a], [b]) => a.localeCompare(b)))
}

function newestTimestamp(values: unknown[]): string | null {
  let newest: string | null = null
  let newestMs = -Infinity
  for (const value of values) {
    if (typeof value !== 'string' || value === '') continue
    const when = Date.parse(value)
    if (!Number.isFinite(when)) continue
    if (newest === null || when > newestMs || (when === newestMs && value > newest)) {
      newest = value
      newestMs = when
    }
  }
  return newest
}

function configProblemsFor(
  cwd: string,
  home: string,
  resolved: Record<string, unknown>,
): { errors: Array<{ scope: string; file: string; error: string | undefined }>; warnings: Array<Record<string, unknown>> } {
  const sources = Array.isArray(resolved.__sources) ? (resolved.__sources as Array<Record<string, unknown>>) : []
  const errors = sources
    .filter((source) => Boolean(source.error))
    .map((source) => ({
      scope: String(source.scope ?? 'unknown'),
      file: String(source.file ?? 'config.json'),
      error: typeof source.error === 'string' ? source.error : undefined,
    }))
  const warnings: Array<Record<string, unknown>> = []
  for (const { scope, root } of resolutionOrder({ cwd, home })) {
    const file = scope === 'builtin' ? path.join(root, 'defaults.json') : path.join(root, 'config.json')
    let raw: unknown
    try {
      raw = JSON.parse(fs.readFileSync(file, 'utf8'))
    } catch {
      continue
    }
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue
    for (const problem of checkConfigValues(raw as Record<string, unknown>)) {
      warnings.push({ scope, file, ...problem })
    }
  }
  return { errors, warnings }
}

function buildAgentConnectionDimension(
  rows: ReturnType<typeof inspectAll>,
  queueRecords: QueueRecord[],
): DimensionStatus {
  const observedByTool: Record<string, number> = {}
  const lastSeenByTool: Record<string, string> = {}
  for (const record of queueRecords) {
    const tool = typeof record.tool === 'string' && record.tool !== '' ? record.tool : null
    if (!tool) continue
    observedByTool[tool] = (observedByTool[tool] ?? 0) + 1
    if (typeof record.ts === 'string' && (!lastSeenByTool[tool] || record.ts > lastSeenByTool[tool])) {
      lastSeenByTool[tool] = record.ts
    }
  }
  const configured = rows.filter((row) => row.status === 'configured')
  const invalidMcp = rows.filter(
    (row) =>
      row.status === 'mcp-config-invalid' ||
      (Array.isArray(row.mcp?.entries) && row.mcp.entries.some((entry) => entry.problem !== null)),
  )
  const pluginMissing = rows.filter((row) => row.status === 'plugin-not-installed')
  const hosts = rows.map((row) => {
    const recorded = observedByTool[row.id] ?? 0
    const trustRule = row.degradation.some((rule) =>
      /trust|授信/i.test(`${rule.capability} ${rule.limitation} ${rule.fallbackBehavior} ${rule.userAction ?? ''}`),
    )
    const verdict = invalidMcp.some((item) => item.id === row.id)
      ? 'mcp-config-invalid'
      : recorded > 0
        ? 'live'
        : row.status === 'configured'
          ? 'configured-never-triggered'
          : row.status
    const entry: Record<string, unknown> = {
      id: row.id,
      label: row.label,
      status: row.status,
      verdict,
      recorded,
      lastSeen: lastSeenByTool[row.id] ?? null,
      supportLevel: row.supportLevel,
      tier: row.tier ?? null,
      mechanism: row.mechanism,
      capabilityMatrix: row.capabilityMatrix ?? null,
      degradation: row.degradation,
      degraded: trustRule && row.status === 'configured' && recorded === 0,
    }
    return entry
  })
  const configuredRows = configured.map((row) => {
    const recorded = observedByTool[row.id] ?? 0
    const trustRule = row.degradation.some((rule) =>
      /trust|授信/i.test(`${rule.capability} ${rule.limitation} ${rule.fallbackBehavior} ${rule.userAction ?? ''}`),
    )
    return { row, recorded, trustRule }
  })
  const untrusted = configuredRows.filter((item) => item.trustRule && item.recorded === 0)
  const live = rows.filter((row) => (observedByTool[row.id] ?? 0) > 0)
  const metrics = {
    total: rows.length,
    configured: configured.length,
    live: live.length,
    observed: live.map((row) => row.id).sort(),
    invalidMcp: invalidMcp.length,
    pluginMissing: pluginMissing.length,
    untrustedHosts: untrusted.map((item) => item.row.id).sort(),
    hosts,
    adapters: hosts,
  }
  if (rows.length === 0) {
    return dimension('unobserved', 'no-adapters', 'no host adapters discovered', metrics, 'nebis adapters --json')
  }
  if (invalidMcp.length > 0) {
    return dimension(
      'degraded',
      'mcp-config-invalid',
      `${invalidMcp.length} MCP host configuration(s) are invalid: ${invalidMcp.map((row) => row.id).join(', ')}`,
      metrics,
      'nebis doctor --json',
    )
  }
  if (untrusted.length > 0) {
    return dimension(
      'degraded',
      'host-degraded-untrusted',
      `${untrusted.length} configured host(s) require hook trust before firing: ${untrusted.map((item) => item.row.id).join(', ')}`,
      metrics,
      'nebis doctor --json',
    )
  }
  if (live.length > 0) {
    return dimension(
      'healthy',
      'agent-connected',
      `${live.length} host adapter(s) have recorded activity: ${live.map((row) => row.id).sort().join(', ')}`,
      metrics,
    )
  }
  if (configured.length > 0) {
    return dimension(
      'unobserved',
      'agent-configured-awaiting-trigger',
      `${configured.length} host adapter(s) configured but no retained record yet: ${configured.map((row) => row.id).join(', ')}`,
      metrics,
      'nebis setup --write',
    )
  }
  return dimension(
    'unobserved',
    'agent-not-configured',
    'no host adapter is configured yet',
    metrics,
    'nebis setup --write',
  )
}

function buildEventDimensions(
  queueRecords: QueueRecord[],
  drops: ReturnType<typeof droppedTurns>,
  chain: UnifiedEvent[],
  now: number,
): { hookTrigger: DimensionStatus; eventCapture: DimensionStatus; unified: Record<string, unknown>; guardEvents: UnifiedEvent[] } {
  const hookRecords = queueRecords.filter((record) => record.source === 'native-hook' || record.source === 'plugin')
  const lastRecorded = newestTimestamp(queueRecords.map((record) => record.ts))
  const lastHookRecorded = newestTimestamp(hookRecords.map((record) => record.ts))
  const newestDrop = newestTimestamp(drops.map((drop) => drop.ts))
  const lastRecordedMs = lastRecorded === null ? -Infinity : Date.parse(lastRecorded)
  const newestDropMs = newestDrop === null ? -Infinity : Date.parse(newestDrop)
  const dropsCurrent = newestDrop !== null && (!Number.isFinite(lastRecordedMs) || !Number.isFinite(newestDropMs) || newestDropMs > lastRecordedMs)
  const sourceCounts = countBy(queueRecords.map((record) => String(record.source ?? 'unknown')))
  const toolCounts = countBy(queueRecords.map((record) => String(record.tool ?? 'unknown')))
  const dropsByReason = countBy(drops.map((drop) => drop.reason ?? 'unknown'))
  const queueEvents = queueRecords.map(queueRecordToUnified)
  const byEventId = new Map<string, UnifiedEvent>()
  for (const event of [...queueEvents, ...chain]) {
    if (!byEventId.has(event.eventId)) byEventId.set(event.eventId, event)
  }
  const combined = [...byEventId.values()].sort((a, b) => String(a.timestamp).localeCompare(String(b.timestamp)))
  const summary = summarizeUnifiedEvents(combined)
  const unifiedSources = countBy(combined.map((event) => event.source))
  const guardEvents = chain.filter(
    (event) =>
      event.source === 'pre-tool-guard' ||
      /(^|\.)guard/.test(event.eventType) ||
      typeof event.evidence?.decision === 'string',
  )
  const unified = {
    ...summary,
    sources: unifiedSources,
  }

  const hookMetrics = {
    records: queueRecords.length,
    hookRecords: hookRecords.length,
    lastRecorded,
    lastHookRecorded,
    sources: sourceCounts,
    tools: toolCounts,
    drops: {
      count: drops.length,
      last: newestDrop,
      current: dropsCurrent,
      byReason: dropsByReason,
    },
  }
  let hookTrigger: DimensionStatus
  if (dropsCurrent) {
    hookTrigger = dimension(
      'degraded',
      'hook-dropping',
      `${drops.length} hook turn(s) were dropped in the last 7 days and the newest drop is newer than the newest record`,
      hookMetrics,
      'nebis doctor --json',
    )
  } else if (hookRecords.length > 0) {
    hookTrigger = dimension(
      'healthy',
      'hook-triggered',
      `${hookRecords.length} hook/plugin record(s) in the retained queue; last ${lastHookRecorded ?? 'unknown'}`,
      hookMetrics,
    )
  } else if (queueRecords.length > 0) {
    hookTrigger = dimension(
      'unobserved',
      'hook-unobserved',
      `${queueRecords.length} record(s) were captured, none from a native hook or plugin`,
      hookMetrics,
      'nebis setup --write',
    )
  } else if (drops.length > 0) {
    hookTrigger = dimension(
      'degraded',
      'hook-dropping',
      `${drops.length} hook turn(s) were dropped in the last 7 days`,
      hookMetrics,
      'nebis doctor --json',
    )
  } else {
    hookTrigger = dimension(
      'unobserved',
      'hook-not-triggered',
      'no hook or plugin record in the retained queue',
      hookMetrics,
      'nebis setup --write',
    )
  }

  const captureMetrics = {
    records: queueRecords.length,
    lastRecorded,
    learnable: queueRecords.filter((record) => Array.isArray(record.signals) && record.signals.some((signal) => signal?.type === 'S1' || signal?.type === 'S2')).length,
    sources: sourceCounts,
    tools: toolCounts,
    drops: {
      count: drops.length,
      last: newestDrop,
      current: dropsCurrent,
      byReason: dropsByReason,
    },
    unified: {
      total: summary.total,
      byTier: summary.byTier,
      byOutcome: summary.byOutcome,
      guardDenies: summary.guardDenies,
      sources: unifiedSources,
    },
  }
  let eventCapture: DimensionStatus
  if (dropsCurrent) {
    eventCapture = dimension(
      'degraded',
      'capture-dropping',
      `event capture is losing turns: ${drops.length} dropped in the last 7 days, newest ${newestDrop ?? 'unknown'}`,
      captureMetrics,
      'nebis doctor --json',
    )
  } else if (queueRecords.length > 0 || chain.length > 0) {
    eventCapture = dimension(
      'healthy',
      'capture-active',
      `${queueRecords.length} queued record(s) and ${summary.total} unified event(s) observed${drops.length > 0 ? `; ${drops.length} historical drop(s) recovered` : ''}`,
      captureMetrics,
    )
  } else {
    eventCapture = dimension(
      'unobserved',
      'capture-unobserved',
      'no captured turns or runtime events yet',
      captureMetrics,
      'nebis setup --write',
    )
  }
  return { hookTrigger, eventCapture, unified, guardEvents }
}

function buildKnowledgeDimension(
  scope: string,
  usageRows: UsageRecord[],
  queueRecords: QueueRecord[],
  skills: string[],
  memoryEntries: Array<{ status?: unknown; id?: unknown }>,
  hostManifest: { entries?: Record<string, unknown> },
  now: number,
): DimensionStatus {
  const usageByKind = countBy(usageRows.map((row) => String(row.kind ?? 'unknown')))
  const skillUsageNames = new Set(
    usageRows.filter((row) => row.kind === 'skill' && typeof row.name === 'string' && row.name !== '').map((row) => row.name),
  )
  const capturedSessions = new Set(
    queueRecords.map((record) => record.session).filter((session): session is string => typeof session === 'string' && session !== ''),
  )
  const recalledSessions = new Set<string>()
  for (const row of usageRows) {
    if (typeof row.session === 'string' && row.session !== '') recalledSessions.add(row.session)
  }
  for (const record of queueRecords) {
    const artifacts = asRecord(record.artifacts)
    if (Array.isArray(artifacts?.skills_used) && artifacts.skills_used.length > 0 && typeof record.session === 'string' && record.session !== '') {
      recalledSessions.add(record.session)
    }
  }
  const exportedEntries = Object.values(hostManifest.entries ?? {})
  const exportedSkills = new Set(
    exportedEntries
      .map((entry) => (asRecord(entry)?.skill as string | undefined) ?? null)
      .filter((name): name is string => typeof name === 'string' && name !== ''),
  )
  const memoryMerged = memoryEntries.filter((entry) => entry?.status === 'merged').length
  const lastUsedAt = newestTimestamp(usageRows.map((row) => row.ts))
  const lastRecorded = newestTimestamp(queueRecords.map((record) => record.ts))
  const metrics = {
    scope,
    skills: skills.length,
    memoryActive: memoryMerged,
    usageEvents: usageRows.length,
    usageByKind,
    skillReads: skillUsageNames.size,
    skillUsageEvents: usageByKind.skill ?? 0,
    memoryUsageEvents: usageByKind.memory ?? 0,
    proposalUsageEvents: usageByKind.proposal ?? 0,
    sessionsWithCapture: capturedSessions.size,
    sessionsWithRecall: recalledSessions.size,
    injectionRate: capturedSessions.size > 0
      ? Number(Math.min(1, recalledSessions.size / capturedSessions.size).toFixed(4))
      : null,
    exportedSkills: exportedSkills.size,
    exportedEntries: exportedEntries.length,
    lastUsedAt,
    lastRecorded,
    asOf: new Date(now).toISOString(),
  }
  if (usageRows.length > 0 || recalledSessions.size > 0) {
    return dimension(
      'healthy',
      'knowledge-injected',
      `${usageRows.length} usage event(s) across ${recalledSessions.size} session(s); ${skills.length} skill(s) visible`,
      metrics,
    )
  }
  if (skills.length > 0 || memoryMerged > 0 || exportedSkills.size > 0) {
    return dimension(
      'unobserved',
      'knowledge-injection-unobserved',
      `${skills.length} skill(s) and ${memoryMerged} active memory item(s) visible, but no recall/usage event observed yet`,
      metrics,
      'nebis export --write',
    )
  }
  return dimension(
    'unobserved',
    'knowledge-unobserved',
    'no skills, memory or exported knowledge visible yet',
    metrics,
    'nebis export --write',
  )
}

function buildPolicyDimension(
  scope: string,
  cwd: string,
  home: string,
  config: Record<string, unknown>,
  team: ReturnType<typeof loadTeam> | null,
  configErrors: Array<{ scope: string; file: string; error?: string }>,
  configWarnings: Array<Record<string, unknown>>,
  guardEvents: UnifiedEvent[],
  skills: string[],
): DimensionStatus {
  const storeRoot = safe(() => layout(scope, { cwd, home }).root, path.join(cwd, '.nebis'))
  const effective = safe(
    () =>
      explainEffectivePolicy({
        preset: config.SECURITY_PRESET,
        teamPolicy: (team as { policy?: unknown } | null)?.policy ?? null,
        localConfig: config,
      }),
    null,
  )
  const preset = effective?.preset ?? 'balanced'
  const enforcementTier = safe(() => detectEnforcementTier(storeRoot), 'tier0-admission-only')
  const quarantined = safe(() => readQuarantinedSkills(scope, { cwd, home }), {})
  const revokedTokens = safe(() => readRevokedTokens(scope, { cwd, home }).tokens, [])
  const lock = safe(() => verifySkillLock(scope, { cwd, home, preset }), null)
  const ingested = safe(() => readIngestedRuntimeEvidence(storeRoot), null)
  let evaluation: RuntimeEvidenceEvaluation | null = null
  if (ingested && typeof ingested === 'object') {
    const storedEvaluation = asRecord(ingested.evaluation)
    if (storedEvaluation && (storedEvaluation.skills || storedEvaluation.skillResults || storedEvaluation.summary || storedEvaluation.schema === RUNTIME_EVIDENCE_SCHEMA)) {
      evaluation = (ingested.evaluation as RuntimeEvidenceEvaluation | undefined) ?? null
    } else if (Array.isArray(ingested.events) || Array.isArray(ingested.advisoryFindings)) {
      evaluation = safe(
        () =>
          evaluateRuntimeEvidence({
            events: Array.isArray(ingested.events) ? ingested.events : [],
            advisoryFindings: Array.isArray(ingested.advisoryFindings) ? ingested.advisoryFindings : [],
            preset,
          }),
        null,
      )
    }
  }
  const skillEvaluations = evaluation?.skills
    ? Object.values(evaluation.skills as Record<string, RuntimeSkillEvaluation>)
    : []
  const conformant = skillEvaluations.filter((skill) => skill?.runtimeConformance === 'observed-conformant').length
  const violationSkills = skillEvaluations.filter((skill) => skill?.runtimeConformance === 'observed-violation').length
  const observed = conformant + violationSkills
  const violations = Math.max(
    Number(evaluation?.violations?.length ?? 0),
    Number(evaluation?.summary?.violations ?? 0),
  )
  const unobserved = Math.max(
    skillEvaluations.filter((skill) => skill?.runtimeConformance === 'unobserved').length,
    Math.max(0, skills.length - observed),
  )
  const runtimeStatus = violations > 0 || violationSkills > 0
    ? 'observed-violation'
    : observed > 0
      ? 'observed-conformant'
      : 'unobserved'
  const guardDecisions = { allow: 0, ask: 0, deny: 0, unknown: 0 }
  const guardCodes: Record<string, number> = {}
  let guardLastAt: string | null = null
  for (const event of guardEvents) {
    const decision =
      typeof event.evidence?.decision === 'string'
        ? event.evidence.decision
        : event.outcome === 'deny' || event.outcome === 'ask' || event.outcome === 'allow'
          ? event.outcome
          : 'unknown'
    if (decision in guardDecisions) guardDecisions[decision as keyof typeof guardDecisions] += 1
    else guardDecisions.unknown += 1
    const code = typeof event.evidence?.code === 'string' && event.evidence.code !== '' ? event.evidence.code : null
    if (code) guardCodes[code] = (guardCodes[code] ?? 0) + 1
    if (!guardLastAt || event.timestamp > guardLastAt) guardLastAt = event.timestamp
  }
  const quarantinedSkills = Object.keys(quarantined)
  const lockIssues = lock?.issues ?? []
  const lockMetrics = {
    exists: Boolean(lock?.lockExists),
    ok: lock?.ok ?? true,
    verified: lock?.verified ?? [],
    drifted: lock?.drifted ?? [],
    missing: lock?.missing ?? [],
    unpinned: lock?.unpinned ?? [],
    issues: lockIssues.map((issue) => ({ code: issue.code, skill: issue.skill, detail: issue.detail })),
  }
  const metrics = {
    preset,
    enforcementTier,
    quarantined: quarantinedSkills.length,
    quarantinedSkills: quarantinedSkills.length,
    revokedTokens: revokedTokens.length,
    quarantineSkills: quarantinedSkills.sort(),
    lock: lockMetrics,
    preToolUse: {
      total: guardEvents.length,
      allow: guardDecisions.allow,
      ask: guardDecisions.ask,
      deny: guardDecisions.deny,
      unknown: guardDecisions.unknown,
      codes: guardCodes,
      lastAt: guardLastAt,
    },
    runtimeConformance: runtimeStatus,
    runtimeConformanceDetails: {
      status: runtimeStatus,
      evidencePresent: Boolean(evaluation),
      observed,
      conformant,
      violation: violationSkills,
      unobserved,
      violations,
      advisoryFindings: Number(evaluation?.summary?.advisoryFindings ?? 0),
      evidenceDigest: typeof ingested?.evidenceDigest === 'string' ? ingested.evidenceDigest : null,
    },
    configErrors: configErrors.length,
    configWarnings: configWarnings.length,
    team: {
      configured: Boolean(team?.configured),
      usable: Boolean(team?.usable),
      problems: team?.problems?.length ?? 0,
    },
  }

  if (quarantinedSkills.length > 0) {
    return dimension(
      'blocked',
      'skills-quarantined',
      `${quarantinedSkills.length} skill(s) are quarantined: ${quarantinedSkills.sort().join(', ')}`,
      metrics,
      'nebis doctor --skills --json',
    )
  }
  if (lock && !lock.ok) {
    const codes = new Set(lockIssues.map((issue) => issue.code))
    const code = codes.has('skill-lock-corrupt')
      ? 'skill-lock-corrupt'
      : lock.drifted.length > 0 || lock.missing.length > 0 || codes.has('skill-lock-content-drift') || codes.has('skill-lock-package-drift')
        ? 'skill-lock-drift'
        : lock.unpinned.length > 0
          ? 'skill-lock-unpinned'
          : 'skill-lock-invalid'
    return dimension(
      'blocked',
      code,
      `local skill lock verification failed with ${lockIssues.length} issue(s)`,
      metrics,
      'nebis doctor --skills --json',
    )
  }
  if (runtimeStatus === 'observed-violation') {
    return dimension(
      'blocked',
      'runtime-violation',
      `${violations} runtime violation(s) observed across ${violationSkills} skill(s)`,
      metrics,
      'nebis doctor --skills --json',
    )
  }
  if (configErrors.length > 0) {
    return dimension(
      'degraded',
      'config-invalid',
      `${configErrors.length} config file(s) could not be parsed; defaults are in use`,
      metrics,
      'nebis doctor --json',
    )
  }
  if (configWarnings.length > 0) {
    return dimension(
      'degraded',
      'config-values-invalid',
      `${configWarnings.length} config value(s) are invalid and fall back to defaults`,
      metrics,
      'nebis doctor --json',
    )
  }
  if (team?.configured && !team.usable) {
    return dimension(
      'degraded',
      'team-unavailable',
      `team knowledge source is configured but unusable (${team.problems?.length ?? 0} problem(s))`,
      metrics,
      'nebis doctor --json',
    )
  }
  return dimension(
    'healthy',
    'policy-enforced',
    `preset ${preset} at ${enforcementTier}; ${quarantinedSkills.length} quarantined, lock ${lock?.ok === false ? 'failed' : 'ok'}`,
    metrics,
  )
}

function buildLedgerDimension(
  scope: string,
  cwd: string,
  home: string,
  config: Record<string, unknown>,
): DimensionStatus {
  const paths = safe(() => layout(scope, { cwd, home }), null)
  const storeRoot = paths?.root ?? path.join(cwd, '.nebis')
  const ledgerFile = paths?.ledger ?? path.join(storeRoot, 'ledger.jsonl')
  const exists = safe(() => fs.existsSync(ledgerFile), false)
  const tail = safe(() => inspectJsonlTail(ledgerFile), null)
  const verified = safe(() => verifyLedgerIntegrity(ledgerFile), null)
  const tx = safe(() => inspectStoreTx(scope, { cwd, home }), null)
  const restoreJournalFile = path.join(storeRoot, '.restore-journal', 'active.json')
  const restoreJournalPending = safe(() => fs.existsSync(restoreJournalFile), false)
  const pendingTxs: Array<{ state: string; file: string; txId: string | null; error: string | null }> =
    tx && tx.state !== TX_STATES.ABSENT
      ? [{ state: tx.state, file: tx.file, txId: tx.tx?.txId ?? null, error: tx.error ?? null }]
      : []
  if (restoreJournalPending) {
    pendingTxs.push({ state: 'restore-pending', file: restoreJournalFile, txId: null, error: null })
  }
  const proposals = {
    merged: safe(() => listProposals(scope, 'merged', { cwd, home, onError: () => {} }), [] as StoredProposal[]),
    rolledBack: safe(() => listProposals(scope, 'rolled_back', { cwd, home, onError: () => {} }), [] as StoredProposal[]),
    rejected: safe(() => listProposals(scope, 'rejected', { cwd, home, onError: () => {} }), [] as StoredProposal[]),
    pending: safe(() => listProposals(scope, 'pending', { cwd, home, onError: () => {} }), [] as StoredProposal[]),
  }
  const memoryEntries = safe(() => readMemory(scope, { cwd, home, onError: () => {} }), [])
  const skills = safe(() => listSkills(scope, { cwd, home }), [])
  const reconciled = safe(
    () =>
      reconcileLedgerWithStore({
        ledgerFile,
        mergedProposals: proposals.merged,
        rolledBackProposals: proposals.rolledBack,
        rejectedProposals: proposals.rejected,
        pendingProposals: proposals.pending,
        memoryEntries,
        skills,
      }),
    null,
  )
  const mismatches = reconciled?.mismatches ?? []
  const chainIssues = verified?.issues ?? []
  const metrics = {
    exists,
    file: ledgerFile,
    tail: {
      state: tail?.state ?? JSONL_TAIL_STATES.ABSENT,
      bytes: tail?.tailBytes ?? 0,
      start: tail?.tailStart ?? 0,
      parseable: tail?.parseable ?? false,
    },
    chain: {
      ok: verified?.ok ?? true,
      mode: verified?.mode ?? 'absent',
      records: verified?.records ?? 0,
      chainedRecords: verified?.chainedRecords ?? 0,
      issues: chainIssues.map((issue) => ({ code: issue.code, line: issue.line ?? null, detail: issue.detail })),
    },
    reconciliation: {
      ok: reconciled?.ok ?? true,
      mismatches: mismatches.length,
      codes: mismatches.map((mismatch) => mismatch.code),
    },
    pendingTransactions: pendingTxs.length,
    transactions: pendingTxs,
    restoreJournalPending,
    ledgerWritable: exists ? tail?.state !== JSONL_TAIL_STATES.TORN && Boolean(verified?.ok) : false,
    configKeys: Object.keys(config).length,
  }

  if (!exists) {
    return dimension(
      'unobserved',
      'ledger-absent',
      'no ledger.jsonl in this scope yet',
      metrics,
      'nebis init',
    )
  }
  if (tail?.state === JSONL_TAIL_STATES.TORN) {
    return dimension(
      'blocked',
      'ledger-torn',
      `ledger.jsonl ends with ${tail.tailBytes} incomplete byte(s); writes are refused until repaired`,
      metrics,
      'nebis doctor --repair-ledger --write',
    )
  }
  if (verified && !verified.ok) {
    return dimension(
      'blocked',
      'ledger-chain-mismatch',
      `ledger hash-chain verification failed with ${chainIssues.length} issue(s)`,
      metrics,
      null,
    )
  }
  if (pendingTxs.length > 0) {
    return dimension(
      'degraded',
      'pending-transaction',
      `${pendingTxs.length} unfinished or corrupted transaction journal(s) present`,
      metrics,
      'nebis doctor --recover-tx --write',
    )
  }
  if (mismatches.length > 0) {
    return dimension(
      'degraded',
      'ledger-reconciliation-drift',
      `store and ledger disagree on ${mismatches.length} item(s)`,
      metrics,
      'nebis doctor --json',
    )
  }
  return dimension(
    'healthy',
    'ledger-intact',
    `ledger chain verified (${verified?.records ?? 0} record(s)) and reconciles with the store`,
    metrics,
  )
}

export function buildObservabilitySnapshot(
  scopeOrOptions: string | ObservabilityOptions = {},
  maybeOptions: ObservabilityOptions | string = {},
  moreOptions: ObservabilityOptions = {},
): ObservabilitySnapshot {
  const options: ObservabilityOptions =
    typeof scopeOrOptions === 'string'
      ? typeof maybeOptions === 'string'
        ? { ...moreOptions, scope: scopeOrOptions, cwd: maybeOptions }
        : { ...(maybeOptions ?? {}), scope: scopeOrOptions }
      : (scopeOrOptions ?? {})
  const cwd = options.cwd ?? process.cwd()
  const home = options.home ?? os.homedir()
  const scope = options.scope ?? defaultWriteScope({ cwd, home })
  const now = typeof options.now === 'number' && Number.isFinite(options.now) ? options.now : Date.now()
  const config =
    options.config && Object.keys(options.config).length > 0
      ? options.config
      : loadConfig(cwd, home, options.env)
  const resolvedConfig = safe(() => resolveConfig({ cwd, home }) as Record<string, unknown>, config)
  const { errors: configErrors, warnings: configWarnings } = configProblemsFor(cwd, home, resolvedConfig)
  const team = safe(
    () =>
      loadTeam({
        cwd,
        home,
        config,
        ...(options.env ? { env: options.env } : {}),
      }),
    null,
  )
  const storeRoot = safe(() => layout(scope, { cwd, home }).root, path.join(cwd, '.nebis'))
  const storeOpts = { cwd, home }
  const queueRecords = safe(
    () => readQueueSince(scope, 0, { ...storeOpts, onError: () => {} }) as QueueRecord[],
    [] as QueueRecord[],
  )
  const drops = safe(() => droppedTurns(scope, { ...storeOpts, days: 7, now }), [])
  const usageRows = safe(() => readUsage(scope, { ...storeOpts, onError: () => {} }), [] as UsageRecord[])
  const skills = safe(() => listSkills(scope, storeOpts), [] as string[])
  const memoryEntries = safe(() => readMemory(scope, { ...storeOpts, onError: () => {} }), [])
  const chain = safe(() => readRuntimeEvidenceChain(storeRoot), [] as UnifiedEvent[])
  const hostManifest = safe(() => readHostManifest(storeRoot), { schema: 1, entries: {} })
  const rows = safe(() => inspectAll({ cwd, kernelRoot: KERNEL_ROOT }), [])

  const agentConnection = buildAgentConnectionDimension(rows, queueRecords)
  const { hookTrigger, eventCapture, guardEvents } = buildEventDimensions(queueRecords, drops, chain, now)
  const knowledgeInjection = buildKnowledgeDimension(
    scope,
    usageRows,
    queueRecords,
    skills,
    memoryEntries as Array<{ status?: unknown; id?: unknown }>,
    hostManifest,
    now,
  )
  const policyEnforcement = buildPolicyDimension(
    scope,
    cwd,
    home,
    config,
    team,
    configErrors,
    configWarnings,
    guardEvents,
    skills,
  )
  const ledgerIntegrity = buildLedgerDimension(scope, cwd, home, config)
  const dimensions: ObservabilitySnapshot['dimensions'] = {
    agentConnection,
    hookTrigger,
    eventCapture,
    knowledgeInjection,
    policyEnforcement,
    ledgerIntegrity,
  }
  const statuses = OBSERVABILITY_DIMENSIONS.map((key) => dimensions[key].status)
  let overallHealth: HealthLevel
  if (statuses.includes('blocked')) overallHealth = 'blocked'
  else if (statuses.includes('degraded')) overallHealth = 'degraded'
  else if (statuses.includes('unobserved')) overallHealth = 'unobserved'
  else overallHealth = 'healthy'
  const nextActions = OBSERVABILITY_DIMENSIONS.flatMap((key) => {
    const entry = dimensions[key]
    return entry.nextCommand === null
      ? []
      : [{ dimension: key, code: entry.code, command: entry.nextCommand }]
  })
  return {
    schema: OBSERVABILITY_SCHEMA,
    scope,
    generatedAt: new Date(now).toISOString(),
    overallHealth,
    dimensions,
    nextActions,
  }
}

/** Compact text lines shared by `doctor`, `status`, and `report` renderers. */
export function renderObservabilityLines(
  snapshot: ObservabilitySnapshot | null | undefined,
  { zh = false, heading = true }: { zh?: boolean; heading?: boolean } = {},
): string[] {
  if (!snapshot) return []
  const lines: string[] = []
  if (heading) {
    lines.push(
      zh
        ? `健康状态: ${snapshot.overallHealth} (${snapshot.schema})`
        : `health: ${snapshot.overallHealth} (${snapshot.schema})`,
    )
  }
  for (const key of OBSERVABILITY_DIMENSIONS) {
    const entry = snapshot.dimensions[key]
    const label = observabilityDimensionLabel(key, { zh })
    lines.push(
      `  ${key.padEnd(19)} ${entry.status.padEnd(10)} ${entry.code.padEnd(28)} ${zh ? `${label}：` : `${label}: `}${entry.summary}`,
    )
  }
  return lines
}
