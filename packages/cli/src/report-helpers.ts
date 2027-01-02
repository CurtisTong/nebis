/**
 * Window coverage, pruned history, usage reads, and proposal veto helpers
 * shared by `report.mjs` and `explain`.
 */
import fs from 'node:fs'
import path from 'node:path'

import { judgeProposal } from './proposal.js'
import { layout } from './store.js'
import { oneLine } from './util.js'
import type { RefusalTone } from './refusal.js'
import type { QueueSummary } from './views.js'
import type { SkillAdmissionsReport } from './skill-admission-audit.js'
import type { AdmissionDecisionRecord } from './skill-admission.js'
import type { MemoryRecord, StoredProposal, UsageRecord } from './store.js'
import type { ObservabilitySnapshot } from './observability.js'

export interface CategoryRow {
  category: string
  tone: RefusalTone
  count: number
}

export interface CodeRow {
  code: string
  category: string
  tone: RefusalTone
  label: string
  count: number
  lastAt: string | null
  example: string | null
  advice: string | null
}

export interface RecentDecisionRow {
  id: string | null
  bucket: string
  scope: string | null
  action: string | null
  target: string
  claim: string | null
  risk: string | null
  at: string | null
  forced: boolean
  autoMerged: boolean
  code: string | null
  category: string | null
  tone: RefusalTone | null
  advice: string | null
  reason: string | null
  reasonSource: string | null
}

export interface PendingRow {
  id: string | null
  scope: string | null
  action: string | null
  target: string
  claim: string | null
  risk: string | null
  confidence: string | null
  ageDays: number | null
  veto: (VetoInfo & { advice: string | null }) | null
}

export interface OpenBatchReport {
  id: string | null
  created: string | null
  records: number
  attempts: number
  lastAttempt: string | null
  ageHours: number | null
  produced: number | null
  producedUnknown: number | null
}

export interface ReportPayload {
  format: string
  formatVersion: number
  mergeable: boolean
  generatedAt: string
  kernel: { version: string }
  machine: { platform: string; arch: string; node: string }
  project: { id: string; label: string | null }
  store: { scope: string; path: string }
  locale: string
  days: number
  since: string
  retention: { queue: number; replay: number; batches: number; usage: number; reports: number }
  coverage: CoverageReport
  capture: {
    records: number
    learnable: number
    malformed: number
    learnableRate: number | null
    signals: QueueSummary['signals']
    corrections: QueueSummary['corrections']
    byTool: QueueSummary['byTool']
    dropped: { total: number; byReason: Record<string, number> }
  }
  reflection: {
    batches: { closed: number; productive: number; empty: number; undecided: number; unreadable: number }
    proposalsFiled: number
    proposalsPerBatch: number | null
    batch: OpenBatchReport | null
  }
  gate: {
    filed: number
    fixtures: number
    merged: { total: number; forced: number; autoMerged: number; forcedRate: number | null; acceptRate: number | null }
    rejected: {
      total: number
      byCategory: CategoryRow[]
      byCode: CodeRow[]
      unclassified: number
      unrecorded: number
    }
    rolledBack: { total: number; rate: number | null }
    pending: {
      total: number
      outsideWindow: number
      wouldPass: number
      refused: number
      oldestDays: number
      rows: PendingRow[]
    }
    recent: {
      total: number
      rows: RecentDecisionRow[]
      more: number
      truncated: boolean
    }
  }
  consumption: {
    skills: { names: string[]; total: number; read: number; neverRead: string[]; readRate: number | null }
    reads: { all: number; byKind: { skill: number; memory: number; proposal: number } }
    memory: Record<string, number>
  }
  history: HistoryReport
  observability: ObservabilitySnapshot
  warnings: string[]
  skillAdmissions?: SkillAdmissionsReport
  provenance?: {
    _type?: string
    format: string
    predicateType: string
    subject: Array<{
      name: string
      packageDigest: string | null
      skillSha256: string | null
      digest?: { sha256: string }
    }>
    predicate: {
      scope: string
      preset: string
      policyHash: string | null
      teamId: string | null
      decisions: AdmissionDecisionRecord[]
      generatedAt: string
    }
  }
  provenanceEnvelope?: {
    payloadType: string
    payload: string
    signatures: Array<{ keyid: string; sig: string }>
  }
  sbom?: {
    bomFormat: string
    specVersion: string
    version: number
    components: unknown[]
    dependencies: unknown[]
    metadata?: unknown
  }
}

const DAY_MS = 24 * 60 * 60 * 1000
const QUEUE_FILE = /^(\d{4}-\d{2}-\d{2})\.jsonl$/

/** One `stats/daily.jsonl` row written by `gc` before it prunes a day. */
export interface DailyStatsRow {
  date?: string
  kind?: string
  records?: number
  learnable?: number
  signals?: { S1?: number; S2?: number }
  batches?: number
  productive?: number
  [key: string]: unknown
}

export interface CoverageReport {
  queue: { firstDay: string | null; lastDay: string | null; days: number; complete: boolean | null }
  usage: { first: string | null; complete: boolean | null }
  batches: { first: string | null; complete: boolean | null }
  stats: { firstDay: string | null; lastDay: string | null; rows: number }
}

export interface HistoryReport {
  from: string | null
  to: string | null
  days: number
  rows: number
  records: number
  learnable: number
  signals: { S1: number; S2: number }
  batches: number
  productiveBatches: number
  replayRuns: number
  reports: number
  rowsInsideWindow: number
}

export interface ReadStat {
  name: string
  reads: number
  inWindow: number
  lastRead: string | null
}

export interface ReadTotals {
  all: number
  byKind: { skill: number; memory: number; proposal: number }
}

export interface ReadsBySkill {
  byName: Map<string, ReadStat>
  totals: ReadTotals
}

export interface VetoInfo {
  type: string
  settles: boolean
  code: string
  category: string
  tone: RefusalTone
  detail: string
}

export interface VetoOptions {
  cwd: string
  config?: Record<string, unknown>
  usageBase?: unknown
  memory?: readonly MemoryRecord[] | null
}

export function days(value: unknown, fallback: number): number {
  const number = Number(value)
  return Number.isFinite(number) && number > 0 ? number : fallback
}

export function pct(part: number, whole: number): number | null {
  return whole > 0 ? Number((part / whole).toFixed(3)) : null
}

export function dayOf(value: unknown): string | null {
  const when = typeof value === 'string' ? Date.parse(value) : NaN
  return Number.isFinite(when) ? new Date(when).toISOString().slice(0, 10) : null
}

/** When a proposal was decided, in the sense that belongs to its bucket. */
export function decidedWhen(proposal: StoredProposal | null | undefined, bucket: string): number {
  const value =
    bucket === 'rolled_back'
      ? proposal?.rolledBackAt ?? proposal?.appliedAt ?? proposal?.ts
      : bucket === 'rejected'
        ? proposal?.rejectedAt ?? proposal?.ts
        : proposal?.appliedAt ?? proposal?.ts
  const when = typeof value === 'string' ? Date.parse(value) : NaN
  return Number.isFinite(when) ? when : NaN
}

/** When a proposal was written, which is not when it was decided. */
export function filedWhen(proposal: StoredProposal | null | undefined): number {
  const when = typeof proposal?.ts === 'string' ? Date.parse(proposal.ts) : NaN
  return Number.isFinite(when) ? when : NaN
}

/** How much of the requested window the store still holds. */
export function coverageOf(
  scope: string,
  { cwd, home }: { cwd?: string; home?: string },
  sinceMs: number,
  usageRows: UsageRecord[],
  statsRows: DailyStatsRow[],
  warnings: string[],
): CoverageReport {
  const paths = layout(scope, { cwd, home })

  const queueDays: string[] = []
  try {
    for (const name of fs.readdirSync(paths.queue)) {
      const match = QUEUE_FILE.exec(name)
      if (match) queueDays.push(match[1])
    }
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code
    if (code !== 'ENOENT') warnings.push(`could not read ${oneLine(paths.queue)} (${oneLine(code ?? (err as Error).message)})`)
  }
  queueDays.sort()

  const oldestOf = (values: unknown[]) => {
    let oldest: { when: number; at: string } | null = null
    for (const value of values) {
      if (typeof value !== 'string') continue
      const when = Date.parse(value)
      if (!Number.isFinite(when)) continue
      if (oldest === null || when < oldest.when) oldest = { when, at: value }
    }
    return oldest
  }

  const usageOldest = oldestOf(usageRows.map((row) => row?.ts))
  const batchDays: string[] = []
  try {
    for (const entry of fs.readdirSync(paths.batches)) {
      if (!entry.endsWith('.json')) continue
      try {
        const stat = fs.statSync(path.join(paths.batches, entry))
        batchDays.push(new Date(stat.mtimeMs).toISOString())
      } catch {
        /* a batch that vanished between readdir and stat is not a gap */
      }
    }
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code
    if (code !== 'ENOENT') warnings.push(`could not read ${oneLine(paths.batches)} (${oneLine(code ?? (err as Error).message)})`)
  }
  const batchOldest = oldestOf(batchDays)
  const statDays = statsRows.map((row) => row?.date).filter((day): day is string => typeof day === 'string').sort()

  const holds = (oldestIso: string | null) => (oldestIso === null ? null : Date.parse(oldestIso) <= sinceMs + DAY_MS)

  return {
    queue: {
      firstDay: queueDays[0] ?? null,
      lastDay: queueDays[queueDays.length - 1] ?? null,
      days: queueDays.length,
      complete: queueDays.length === 0 ? null : holds(`${queueDays[0]}T00:00:00Z`),
    },
    usage: { first: usageOldest?.at ?? null, complete: holds(usageOldest?.at ?? null) },
    batches: { first: batchOldest?.at ?? null, complete: holds(batchOldest?.at ?? null) },
    stats: { firstDay: statDays[0] ?? null, lastDay: statDays[statDays.length - 1] ?? null, rows: statsRows.length },
  }
}

/** What `gc` recorded on its way out, before it deleted anything. */
export function historyOf(statsRows: DailyStatsRow[], sinceMs: number, warnings: string[]): HistoryReport {
  const before: DailyStatsRow[] = []
  let inside = 0
  for (const row of statsRows) {
    const when = typeof row?.date === 'string' ? Date.parse(`${row.date}T00:00:00Z`) : NaN
    if (!Number.isFinite(when)) continue
    if (when < sinceMs) before.push(row)
    else inside += 1
  }
  if (inside > 0) {
    warnings.push(
      `${inside} pruned day(s) fall inside this window: retention is shorter than --days, ` +
        'so the counts here are a lower bound',
    )
  }
  const sum = (rows: DailyStatsRow[], field: string) => rows.reduce((total, row) => total + (Number(row?.[field]) || 0), 0)
  const sumSignals = (rows: DailyStatsRow[], type: 'S1' | 'S2') =>
    rows.reduce((total, row) => total + (Number(row?.signals?.[type]) || 0), 0)
  const dates = before.map((row) => row.date).sort()
  const distinctDays = new Set(dates).size
  const queueRows = before.filter((row) => row.kind === 'queue-day')
  const batchRows = before.filter((row) => row.kind === 'batch')
  const runRows = before.filter((row) => row.kind === 'replay-run')
  const reportRows = before.filter((row) => row.kind === 'report')
  return {
    from: dates[0] ?? null,
    to: dates[dates.length - 1] ?? null,
    days: distinctDays,
    rows: dates.length,
    records: sum(queueRows, 'records'),
    learnable: sum(queueRows, 'learnable'),
    signals: { S1: sumSignals(queueRows, 'S1'), S2: sumSignals(queueRows, 'S2') },
    batches: sum(batchRows, 'batches'),
    productiveBatches: sum(batchRows, 'productive'),
    replayRuns: runRows.length,
    reports: reportRows.length,
    rowsInsideWindow: inside,
  }
}

/** Skills the agent opened, per name, over every usage row the store still holds. */
export function readsBySkill(usageRows: UsageRecord[], sinceMs: number): ReadsBySkill {
  const byName = new Map<string, ReadStat>()
  const totals: ReadTotals = { all: 0, byKind: { skill: 0, memory: 0, proposal: 0 } }
  for (const row of usageRows) {
    const kind = typeof row?.kind === 'string' ? row.kind : null
    const when = typeof row?.ts === 'string' ? Date.parse(row.ts) : NaN
    const windowed = Number.isFinite(when) && when >= sinceMs
    if (windowed) {
      totals.all += 1
      if (kind !== null && kind in totals.byKind) (totals.byKind as Record<string, number>)[kind] += 1
    }
    if (kind !== 'skill') continue
    const name = String(row?.name ?? '')
    if (name === '') continue
    const entry = byName.get(name) ?? { name, reads: 0, inWindow: 0, lastRead: null }
    entry.reads += 1
    if (windowed) entry.inWindow += 1
    if (!entry.lastRead || String(row.ts) > entry.lastRead) entry.lastRead = String(row.ts)
    byName.set(name, entry)
  }
  return { byName, totals }
}

/** What `proposal accept` would do with a pending proposal, without doing it. */
export function vetoOf(scope: string, proposal: StoredProposal, { cwd, config, usageBase, memory = null }: VetoOptions): VetoInfo | null {
  const decision = judgeProposal(scope, proposal, { cwd, config, usage: usageBase, memory })
  if (decision.merge) return null
  return {
    type: decision.type,
    settles: decision.settle,
    code: decision.code,
    category: decision.category,
    tone: decision.tone,
    detail: oneLine(decision.reason, 200),
  }
}

/** Evaluate one pending proposal against the same rules `proposal accept` uses. */
export function vetoOfProposal(
  scope: string,
  proposal: StoredProposal,
  { cwd = process.cwd(), config = {}, memory = null }: { cwd?: string; config?: Record<string, unknown>; memory?: readonly MemoryRecord[] | null } = {},
): VetoInfo | null {
  return vetoOf(scope, proposal, { cwd, config, memory })
}
