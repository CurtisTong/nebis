/**
 * Window coverage, pruned history, usage reads, and proposal veto helpers
 * shared by `report.mjs` and `explain`.
 */
import fs from 'node:fs'
import path from 'node:path'

import { judgeProposal } from './proposal.js'
import { layout } from './store.js'
import { oneLine } from './util.js'

const DAY_MS = 24 * 60 * 60 * 1000
const QUEUE_FILE = /^(\d{4}-\d{2}-\d{2})\.jsonl$/

export function days(value: any, fallback: any) {
  const number = Number(value)
  return Number.isFinite(number) && number > 0 ? number : fallback
}

export function pct(part: any, whole: any) {
  return whole > 0 ? Number((part / whole).toFixed(3)) : null
}

export function dayOf(value: any) {
  const when = typeof value === 'string' ? Date.parse(value) : NaN
  return Number.isFinite(when) ? new Date(when).toISOString().slice(0, 10) : null
}

/** When a proposal was decided, in the sense that belongs to its bucket. */
export function decidedWhen(proposal: any, bucket: any) {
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
export function filedWhen(proposal: any) {
  const when = typeof proposal?.ts === 'string' ? Date.parse(proposal.ts) : NaN
  return Number.isFinite(when) ? when : NaN
}

/** How much of the requested window the store still holds. */
export function coverageOf(scope: any, { cwd, home }: any, sinceMs: any, usageRows: any, statsRows: any, warnings: any) {
  const paths = layout(scope, { cwd, home })

  const queueDays: any[] = []
  try {
    for (const name of fs.readdirSync(paths.queue)) {
      const match = QUEUE_FILE.exec(name)
      if (match) queueDays.push(match[1])
    }
  } catch (err: any) {
    if (err.code !== 'ENOENT') warnings.push(`could not read ${oneLine(paths.queue)} (${oneLine(err.code ?? err.message)})`)
  }
  queueDays.sort()

  const oldestOf = (values: any) => {
    let oldest = null
    for (const value of values) {
      const when = typeof value === 'string' ? Date.parse(value) : NaN
      if (!Number.isFinite(when)) continue
      if (oldest === null || when < oldest.when) oldest = { when, at: value }
    }
    return oldest
  }

  const usageOldest = oldestOf(usageRows.map((row: any) => row?.ts))
  const batchDays: any[] = []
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
  } catch (err: any) {
    if (err.code !== 'ENOENT') warnings.push(`could not read ${oneLine(paths.batches)} (${oneLine(err.code ?? err.message)})`)
  }
  const batchOldest = oldestOf(batchDays)
  const statDays = statsRows.map((row: any) => row?.date).filter((day: any) => typeof day === 'string').sort()

  const holds = (oldestIso: any) => (oldestIso === null ? null : Date.parse(oldestIso) <= sinceMs + DAY_MS)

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
export function historyOf(statsRows: any, sinceMs: any, warnings: any) {
  const before: any[] = []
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
  const sum = (rows: any, field: any) => rows.reduce((total: any, row: any) => total + (Number(row?.[field]) || 0), 0)
  const sumSignals = (rows: any, type: any) =>
    rows.reduce((total: any, row: any) => total + (Number(row?.signals?.[type]) || 0), 0)
  const dates = before.map((row: any) => row.date).sort()
  const distinctDays = new Set(dates).size
  const queueRows = before.filter((row: any) => row.kind === 'queue-day')
  const batchRows = before.filter((row: any) => row.kind === 'batch')
  const runRows = before.filter((row: any) => row.kind === 'replay-run')
  const reportRows = before.filter((row: any) => row.kind === 'report')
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
export function readsBySkill(usageRows: any, sinceMs: any) {
  const byName = new Map()
  const totals: any = { all: 0, byKind: { skill: 0, memory: 0, proposal: 0 } }
  for (const row of usageRows) {
    const kind = typeof row?.kind === 'string' ? row.kind : null
    const when = typeof row?.ts === 'string' ? Date.parse(row.ts) : NaN
    const windowed = Number.isFinite(when) && when >= sinceMs
    if (windowed) {
      totals.all += 1
      if (kind in totals.byKind) totals.byKind[kind] += 1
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
export function vetoOf(scope: any, proposal: any, { cwd, config, usageBase, memory = null }: any) {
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
export function vetoOfProposal(scope: any, proposal: any, { cwd = process.cwd(), config = {}, memory = null }: any = {}) {
  return vetoOf(scope, proposal, { cwd, config, memory })
}
