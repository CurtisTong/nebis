/**
 * Offline aggregation of `skill:admission` events from a store ledger.
 *
 * Read-only: it never re-runs admission, never interprets policy and never
 * rewrites the ledger. The output is a stable JSON object rendered by report
 * text and the self-contained HTML artifact.
 */
import fs from 'node:fs'
import os from 'node:os'

import { JSONL_TAIL_STATES, inspectJsonlTail, verifyLedgerIntegrity } from './ledger.js'
import { layout } from './store.js'
import { exists, sha256Bytes } from './util.js'

export type SkillAdmissionVerdict = 'admitted' | 'denied' | 'excluded' | 'unknown' | 'not-applicable'

const ADMISSIONS = new Set<string>(['admitted', 'denied', 'excluded', 'unknown', 'not-applicable'])
const SUMMARY_KEYS = [
  'total', 'admitted', 'denied', 'excluded', 'unknown', 'notApplicable', 'withStaticFindings',
] as const

export interface NormalizedExemption {
  code: string
  approvedBy: string
  approvedAt: string
  expiresAt: string
  ticket?: string
}

export interface NormalizedDecision {
  skill: string
  admission: SkillAdmissionVerdict
  reasons: string[]
  exemptions?: NormalizedExemption[]
}

export interface NormalizedPolicyDecisionChain {
  schema: number
  preset?: string
  policyHash: string | null
  matchedRules: string[]
  packageDigests: Record<string, string>
  dependencyGraphDigests: Record<string, string>
  capabilitySummary: Record<string, string>
  advisoryDigests: string[]
}

export interface NormalizedAdmissionEvent {
  ts: string | null
  source: string | null
  teamId: string | null
  policyHash: string | null
  ok: boolean
  summary: Partial<Record<(typeof SUMMARY_KEYS)[number], number>> | null
  decisions: NormalizedDecision[]
  contentDigests?: Record<string, string>
  policyDecisionChain?: NormalizedPolicyDecisionChain
}

export interface SkillAuditWarning {
  code: string
  line?: number
  detail: string
}

export interface SkillAuditExemptionSummary extends NormalizedExemption {
  count: number
  lastTs: string | null
}

export interface SkillAuditBySkillRow {
  skill: string
  admitted: number
  denied: number
  excluded: number
  unknown: number
  lastAdmission: SkillAdmissionVerdict
  lastTs: string | null
  reasons: Array<{ code: string; count: number }>
  exemptions: SkillAuditExemptionSummary[]
}

export interface SkillAdmissionsReport {
  schema: 1
  source: {
    scope: string
    file: 'ledger.jsonl'
    sha256: string | null
    eventsScanned: number
    admissionEvents: number
    outsideWindow: number
  }
  window: {
    days: number | undefined
    since: string
    until: string
  }
  summary: {
    events: number
    admitted: number
    denied: number
    excluded: number
    unknown: number
    decisions: number
    skills: number
    exemptedDecisions: number
  }
  events: NormalizedAdmissionEvent[]
  bySkill: SkillAuditBySkillRow[]
  warnings: SkillAuditWarning[]
}

export interface BuildSkillAdmissionsReportOptions {
  scope?: string
  cwd?: string
  home?: string
  sinceMs?: number
  untilMs?: number
  days?: number
}

interface SkillAccumulatorExemption extends SkillAuditExemptionSummary {
  _lastMs: number
}

interface SkillAccumulatorRow {
  skill: string
  admitted: number
  denied: number
  excluded: number
  unknown: number
  lastAdmission: SkillAdmissionVerdict
  lastTs: string | null
  lastMs: number
  reasons: Map<string, number>
  exemptions: Map<string, SkillAccumulatorExemption>
}

export class SkillAuditError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options)
    this.name = 'SkillAuditError'
  }
}

function plainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function normalizeSummary(summary: unknown): Partial<Record<(typeof SUMMARY_KEYS)[number], number>> | null {
  if (!plainObject(summary)) return null
  const out: Partial<Record<(typeof SUMMARY_KEYS)[number], number>> = {}
  for (const key of SUMMARY_KEYS) {
    const val = summary[key]
    if (typeof val === 'number' && Number.isFinite(val)) out[key] = val
  }
  return Object.keys(out).length > 0 ? out : null
}

function normalizeExemption(entry: unknown): NormalizedExemption | null {
  if (!plainObject(entry)) return null
  if (typeof entry.code !== 'string' || entry.code === '') return null
  if (
    typeof entry.approvedBy !== 'string' || entry.approvedBy === '' ||
    typeof entry.approvedAt !== 'string' || entry.approvedAt === '' ||
    typeof entry.expiresAt !== 'string' || entry.expiresAt === ''
  ) {
    return null
  }
  return {
    code: entry.code,
    approvedBy: entry.approvedBy,
    approvedAt: entry.approvedAt,
    expiresAt: entry.expiresAt,
    ...(typeof entry.ticket === 'string' && entry.ticket !== '' ? { ticket: entry.ticket } : {}),
  }
}

function stringRecord(value: unknown): Record<string, string> {
  if (!plainObject(value)) return {}
  return Object.fromEntries(
    Object.entries(value)
      .filter((entry): entry is [string, string] => typeof entry[1] === 'string')
      .sort(([a], [b]) => a.localeCompare(b)),
  )
}

function normalizePolicyDecisionChain(value: unknown): NormalizedPolicyDecisionChain | undefined {
  if (!plainObject(value)) return undefined
  const strings = (entry: unknown): string[] =>
    Array.isArray(entry) ? entry.filter((item): item is string => typeof item === 'string') : []
  return {
    schema: typeof value.schema === 'number' && Number.isFinite(value.schema) ? value.schema : 1,
    ...(typeof value.preset === 'string' && value.preset !== '' ? { preset: value.preset } : {}),
    policyHash: typeof value.policyHash === 'string' ? value.policyHash : null,
    matchedRules: strings(value.matchedRules),
    packageDigests: stringRecord(value.packageDigests),
    dependencyGraphDigests: stringRecord(value.dependencyGraphDigests),
    capabilitySummary: stringRecord(value.capabilitySummary),
    advisoryDigests: strings(value.advisoryDigests),
  }
}

function normalizeEvent(record: unknown): NormalizedAdmissionEvent | null {
  if (!plainObject(record) || !Array.isArray(record.decisions)) return null
  const decisions: NormalizedDecision[] = []
  for (const raw of record.decisions) {
    if (!plainObject(raw)) return null
    if (typeof raw.skill !== 'string' || raw.skill === '') return null
    if (typeof raw.admission !== 'string' || !ADMISSIONS.has(raw.admission)) return null
    if (!Array.isArray(raw.reasons) || raw.reasons.some((code: unknown) => typeof code !== 'string')) return null
    const decision: NormalizedDecision = {
      skill: raw.skill,
      admission: raw.admission as SkillAdmissionVerdict,
      reasons: [...new Set(raw.reasons as string[])].sort(),
    }
    if (raw.exemptions !== undefined) {
      if (!Array.isArray(raw.exemptions)) return null
      const parsedExemptions = raw.exemptions.map(normalizeExemption)
      if (parsedExemptions.some((entry): entry is null => entry === null)) return null
      const validExemptions = parsedExemptions as NormalizedExemption[]
      if (validExemptions.length > 0) {
        decision.exemptions = validExemptions.sort(
          (a, b) =>
            a.code.localeCompare(b.code) ||
            a.approvedBy.localeCompare(b.approvedBy) ||
            a.expiresAt.localeCompare(b.expiresAt),
        )
      }
    }
    decisions.push(decision)
  }
  const ts =
    typeof record.ts === 'string' && Number.isFinite(Date.parse(record.ts)) ? record.ts : null
  const contentDigests = stringRecord(record.contentDigests)
  const policyDecisionChain = normalizePolicyDecisionChain(record.policyDecisionChain)
  return {
    ts,
    source: typeof record.source === 'string' ? record.source : null,
    teamId: typeof record.teamId === 'string' ? record.teamId : null,
    policyHash: typeof record.policyHash === 'string' ? record.policyHash : null,
    ok: record.ok === true,
    summary: normalizeSummary(record.summary),
    decisions,
    ...(Object.keys(contentDigests).length > 0 ? { contentDigests } : {}),
    ...(policyDecisionChain !== undefined ? { policyDecisionChain } : {}),
  }
}

function emptyReport({
  scope,
  days,
  since,
  until,
}: {
  scope: string
  days: number | undefined
  since: string
  until: string
}): SkillAdmissionsReport {
  return {
    schema: 1,
    source: {
      scope,
      file: 'ledger.jsonl',
      sha256: null,
      eventsScanned: 0,
      admissionEvents: 0,
      outsideWindow: 0,
    },
    window: { days, since, until },
    summary: {
      events: 0,
      admitted: 0,
      denied: 0,
      excluded: 0,
      unknown: 0,
      decisions: 0,
      skills: 0,
      exemptedDecisions: 0,
    },
    events: [],
    bySkill: [],
    warnings: [],
  }
}

export function buildSkillAdmissionsReport({
  scope = 'project',
  cwd = process.cwd(),
  home = os.homedir(),
  sinceMs = 0,
  untilMs = Date.now(),
  days,
}: BuildSkillAdmissionsReportOptions = {}): SkillAdmissionsReport {
  const since = new Date(sinceMs).toISOString()
  const until = new Date(untilMs).toISOString()
  const report = emptyReport({ scope, days, since, until })
  const ledgerFile = layout(scope, { cwd, home }).ledger
  if (!exists(ledgerFile)) {
    report.warnings.push({
      code: 'ledger-absent',
      detail: 'ledger.jsonl does not exist in this store yet',
    })
    return report
  }

  const tail = inspectJsonlTail(ledgerFile)
  if (tail.state === JSONL_TAIL_STATES.TORN) {
    throw new SkillAuditError(
      `ledger.jsonl has an incomplete final line (${tail.tailBytes} byte(s) at offset ${tail.tailStart}); ` +
        'run `nebis doctor --repair-ledger --write` before generating an audit report',
    )
  }
  const integrity = verifyLedgerIntegrity(ledgerFile)
  if (!integrity.ok) {
    throw new SkillAuditError(
      `ledger.jsonl hash-chain verification failed (${integrity.issues.slice(0, 3).map((item) => item.code).join(', ')}); ` +
        'refusing to generate an audit report from a tampered or damaged ledger',
    )
  }
  const bytes = fs.readFileSync(ledgerFile)
  report.source.sha256 = sha256Bytes(bytes)
  const text = bytes.toString('utf8')
  const lines = text.split('\n')
  const bySkill = new Map<string, SkillAccumulatorRow>()
  const summary = report.summary
  const warnings = report.warnings

  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]
    if (line.trim() === '') continue
    let record: unknown
    try {
      record = JSON.parse(line)
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err)
      throw new SkillAuditError(
        `ledger.jsonl is corrupt at line ${index + 1}: ${msg}; ` +
          'run `nebis doctor --repair-ledger --write` after inspecting the torn tail',
      )
    }
    report.source.eventsScanned += 1
    if (!plainObject(record) || record.event !== 'skill:admission') continue
    report.source.admissionEvents += 1
    const event = normalizeEvent(record)
    if (event === null) {
      warnings.push({
        code: 'event-invalid',
        line: index + 1,
        detail: 'skill:admission event has an invalid shape and was skipped',
      })
      continue
    }
    const parsedTs = typeof record.ts === 'string' ? Date.parse(record.ts) : Number.NaN
    if (!Number.isFinite(parsedTs)) {
      warnings.push({
        code: 'event-ts-invalid',
        line: index + 1,
        detail: 'skill:admission event timestamp cannot be parsed; it is kept outside window filtering',
      })
    } else if (parsedTs < sinceMs || parsedTs > untilMs) {
      report.source.outsideWindow += 1
      continue
    }

    summary.events += 1
    report.events.push(event)
    for (const decision of event.decisions) {
      summary.decisions += 1
      if (decision.admission === 'admitted') summary.admitted += 1
      else if (decision.admission === 'denied') summary.denied += 1
      else if (decision.admission === 'excluded') summary.excluded += 1
      else if (decision.admission === 'unknown') summary.unknown += 1
      if ((decision.exemptions?.length ?? 0) > 0) summary.exemptedDecisions += 1
      let row = bySkill.get(decision.skill)
      if (!row) {
        row = {
          skill: decision.skill,
          admitted: 0,
          denied: 0,
          excluded: 0,
          unknown: 0,
          lastAdmission: decision.admission,
          lastTs: event.ts,
          lastMs: Number.isFinite(parsedTs) ? parsedTs : -Infinity,
          reasons: new Map<string, number>(),
          exemptions: new Map<string, SkillAccumulatorExemption>(),
        }
        bySkill.set(decision.skill, row)
      }
      if (decision.admission === 'admitted') row.admitted += 1
      else if (decision.admission === 'denied') row.denied += 1
      else if (decision.admission === 'excluded') row.excluded += 1
      else if (decision.admission === 'unknown') row.unknown += 1
      if (Number.isFinite(parsedTs) && parsedTs >= row.lastMs) {
        row.lastMs = parsedTs
        row.lastAdmission = decision.admission
        row.lastTs = event.ts
      } else if (!Number.isFinite(parsedTs) && row.lastTs === null) {
        row.lastAdmission = decision.admission
      }
      for (const code of decision.reasons) {
        row.reasons.set(code, (row.reasons.get(code) ?? 0) + 1)
      }
      for (const exemption of decision.exemptions ?? []) {
        const key = `${exemption.code}\u0000${exemption.approvedBy}\u0000${exemption.approvedAt}\u0000${exemption.expiresAt}\u0000${exemption.ticket ?? ''}`
        const existing = row.exemptions.get(key)
        if (existing) {
          existing.count += 1
          if (Number.isFinite(parsedTs) && parsedTs >= existing._lastMs) {
            existing._lastMs = parsedTs
            existing.lastTs = event.ts
          }
        } else {
          row.exemptions.set(key, {
            ...exemption,
            count: 1,
            lastTs: event.ts,
            _lastMs: Number.isFinite(parsedTs) ? parsedTs : -Infinity,
          })
        }
      }
    }
  }

  report.bySkill = [...bySkill.values()]
    .map((row): SkillAuditBySkillRow => ({
      skill: row.skill,
      admitted: row.admitted,
      denied: row.denied,
      excluded: row.excluded,
      unknown: row.unknown,
      lastAdmission: row.lastAdmission,
      lastTs: row.lastTs,
      reasons: [...row.reasons.entries()]
        .map(([code, count]) => ({ code, count }))
        .sort((a, b) => a.code.localeCompare(b.code)),
      exemptions: [...row.exemptions.values()]
        .map(({ _lastMs: _ignored, ...entry }) => entry)
        .sort(
          (a, b) =>
            a.code.localeCompare(b.code) ||
            a.approvedBy.localeCompare(b.approvedBy) ||
            a.expiresAt.localeCompare(b.expiresAt),
        ),
    }))
    .sort((a, b) => a.skill.localeCompare(b.skill))
  report.summary.skills = report.bySkill.length
  return report
}
