import { die, loadConfig, out, resolvedScope } from './cli-core.js'
import { fingerprintsFor, origin } from './observations.js'
import { isFixture } from './lifecycle.js'
import { discoverProjectRoot } from './scope.js'
import { listProposals, readMemory, readQueueSince } from './store.js'
import { PROPOSAL_ID } from './validate.js'
import { mergedLiveState } from './views.js'
import type { CliFlags } from './types.js'
import type { Fingerprint } from './observations.js'
import type { ProposalEvidence, QueueRecord, QueueSignal, StoredProposal } from './store.js'

const day = 86400000
const time = (value: unknown): number => typeof value === 'string' ? Date.parse(value) : NaN
const iso = (ms: number): string => new Date(ms).toISOString()
const known = (value: unknown): value is string => typeof value === 'string' && value.trim() !== '' && value !== 'unknown'

/** A queued turn row that passed `readQueueSince`'s timestamp filter. */
export type QueueRow = QueueRecord & {
  ts: string
  session: string
  signals: QueueSignal[]
  tokens?: never
  billing?: never
  claude?: never
}

interface CompareEvent {
  source: string
  session: string
  refs: Fingerprint[]
  before: boolean
  signals: QueueSignal[]
}

export interface RecurrenceSample {
  sessions: number
  matchedSessions: number
  rate: number | null
}

interface RecurrenceHistory {
  merged: StoredProposal[]
  rolledBack: StoredProposal[]
  incomplete: boolean
}

interface BuildRecurrenceOptions {
  days?: number
  now?: number
  history?: RecurrenceHistory
  rows?: QueueRow[]
  queueIncomplete?: boolean
}

// 取第一次失效的时间。替换版本后来回滚也不能把中间的观测归给原版本。
function endOfVersion(scope: string, cwd: string, proposal: StoredProposal, history: StoredProposal[], rolledBack: boolean, start: number) {
  let end = rolledBack ? time(proposal.rolledBackAt ?? proposal.rollbackAt) : Infinity
  if (proposal.scope === 'skill') {
    for (const next of history) {
      if (next === proposal || next.scope !== 'skill' || next.target !== proposal.target) continue
      const applied = time(next.appliedAt)
      if (!(applied < start)) end = Math.min(end, applied)
    }
    if (end === Infinity && mergedLiveState(scope, proposal, { cwd }) !== 'live') return NaN
  }
  if (proposal.scope === 'memory' && proposal.memoryId && !rolledBack && proposal.action !== 'retire') {
    const entry = readMemory(scope, { cwd, onError: () => {} }).find((row) => row?.id === proposal.memoryId)
    if (entry?.status === 'superseded') return time(entry.supersededAt)
    if (entry?.status === 'retired') return time(entry.retiredAt)
    if (entry?.status !== 'merged') return NaN
  }
  return end
}

function compare(rows: QueueRow[], project: string | null, evidence: ProposalEvidence[], start: number, width: number, warnings: Set<string>) {
  const cited = new Map<string, Map<string, { source: string; ref: Fingerprint }>>()
  for (const item of evidence) {
    if (known(item?.session) && typeof item.signal === 'string' && ['S1', 'S2'].includes(item.signal)) {
      cited.set(JSON.stringify([item.session, item.signal]), new Map())
    }
  }
  const events: CompareEvent[] = []
  const old = new Set<string>()
  for (const row of rows) {
    const ts = time(row?.ts)
    if (!Number.isFinite(ts) || ts < start - width || ts >= start + width || isFixture(row)) continue
    const source = origin(row, project)
    if (!source) continue
    const session = JSON.stringify([source, row.session])
    if (ts < start) old.add(session)
    if (row.signals.length === 0 && row.outcome !== 'success') continue
    const refs = fingerprintsFor(row, source)
    events.push({ source, session, refs, before: ts < start, signals: row.signals })
    if (ts >= start) continue
    for (const ref of refs) {
      cited.get(JSON.stringify([row.session, ref.signal]))?.set(ref.hash, { source, ref })
    }
  }

  // 队列没有可验证的 step。一次引用对应多个具体错误时，不能任选其一或全部归因。
  const signatures = new Map<string, Fingerprint>()
  const sources = new Set<string>()
  for (const matches of cited.values()) {
    if (matches.size !== 1) {
      warnings.add('Some cited evidence is missing, ambiguous or lacks a specific host reference in the before window.')
      continue
    }
    const { source, ref } = matches.values().next().value!
    sources.add(source)
    signatures.set(ref.hash, ref)
  }
  const fingerprints = [...signatures.values()].sort((a, b) => a.hash.localeCompare(b.hash))
  if (!fingerprints.length) warnings.add('No specific fingerprint could be verified from cited pre-merge sessions.')
  function sample(before: boolean): RecurrenceSample {
    const sessions = new Set<string>()
    const matched = new Set<string>()
    for (const event of events) {
      if (event.before !== before || !sources.has(event.source)) continue
      if (!before && old.has(event.session)) continue
      sessions.add(event.session)
      if (event.refs.some((ref) => signatures.has(ref.hash))) matched.add(event.session)
      if (!before && event.signals.some((s) => fingerprints.some((f) => f.signal === s?.type) &&
          !event.refs.some((ref) => ref.signal === s.type))) warnings.add('Some later signals lack a comparable reference.')
    }
    return { sessions: sessions.size, matchedSessions: matched.size, rate: sessions.size ? Number((matched.size / sessions.size).toFixed(4)) : null }
  }
  return { fingerprints, before: sample(true), after: sample(false) }
}

function readHistory(scope: string, cwd: string): RecurrenceHistory {
  let incomplete = false
  const opts = { cwd, onError: () => { incomplete = true } }
  const rolledBack = listProposals(scope, 'rolled_back', opts)
  const merged = listProposals(scope, 'merged', opts)
  return { merged, rolledBack, incomplete }
}

function readRows(scope: string, cwd: string, since: number): { rows: QueueRow[]; queueIncomplete: boolean } {
  let queueIncomplete = false
  try {
    const rows = readQueueSince(scope, since, { cwd, onError: () => { queueIncomplete = true } }) as QueueRow[]
    return { rows, queueIncomplete }
  } catch {
    return { rows: [], queueIncomplete: true }
  }
}

// 多个提案共用原始记录和读取异常标记，各自按实际生效期截取对称窗口。
export function readRecurrenceSnapshot(scope: string, cwd: string) {
  return { history: readHistory(scope, cwd), ...readRows(scope, cwd, -Infinity) }
}

class ProposalLookupError extends Error {}

export function buildRecurrence(scope: string, cwd: string, proposalId: string, {
  days = 7, now = Date.now(), history = readHistory(scope, cwd), rows, queueIncomplete = false,
}: BuildRecurrenceOptions = {}) {
  const warnings = new Set<string>()
  if (history.incomplete) warnings.add('Unreadable proposal history may hide a replacement.')
  const proposals = [...history.merged, ...history.rolledBack]
  const found = proposals.filter((p) => p.id === proposalId)
  if (found.length !== 1 || isFixture(found[0])) throw new ProposalLookupError('recurrence needs one local merged or rolled-back proposal')
  const [proposal] = found
  const start = time(proposal.appliedAt)
  let until = NaN
  try {
    until = endOfVersion(scope, cwd, proposal, proposals, history.rolledBack.includes(proposal), start)
  } catch {
    warnings.add('Could not verify the current version of the merged artifact.')
  }
  const width = Math.min(days * day, now - start, until - start)
  let window: { days: number; beforeStart: string; appliedAt: string; afterEnd: string } | null = null
  const empty: RecurrenceSample = { sessions: 0, matchedSessions: 0, rate: null }
  let samples: { fingerprints: Fingerprint[]; before: RecurrenceSample; after: RecurrenceSample } = { fingerprints: [], before: empty, after: empty }
  let status = 'insufficient-data'
  if (!(width > 0)) {
    warnings.add('Missing or invalid appliedAt, rollback or replacement time, or no elapsed observation period.')
  } else {
    window = { days, beforeStart: iso(start - width), appliedAt: iso(start), afterEnd: iso(start + width) }
    if (start - width < now - (loadConfig(cwd).QUEUE_RETENTION_DAYS as number) * day) warnings.add('The comparison exceeds queue retention.')
    const queue = rows === undefined ? readRows(scope, cwd, start - width) : { rows, queueIncomplete }
    if (queue.queueIncomplete) warnings.add('Skipped unreadable queue data.')
    const project = scope === 'project' ? discoverProjectRoot(cwd) : null
    samples = compare(queue.rows, project, Array.isArray(proposal.evidence) ? proposal.evidence : [], start, width, warnings)
    if (samples.after.matchedSessions) status = 'observed'
    else if (!samples.after.sessions) warnings.add('No comparable new host sessions after the merge.')
    else if (!warnings.size) status = 'not-observed'
    if (width < days * day) warnings.add(until <= now ? 'Both windows shortened at rollback or replacement.' : 'Both windows shortened to elapsed time.')
  }
  const note = 'Exact normalized references within the same project, host and source. New sessions only after merge. Coverage varies and absence does not prove a fix.'
  return { scope, proposalId, status, window, ...samples, warnings: [...warnings], note }
}

export function cmdRecurrence(flags: CliFlags, args: string[], cwd: string) {
  const [proposalId] = args
  if (args.length !== 1 || !PROPOSAL_ID.test(proposalId)) die('recurrence needs one proposal id (p-YYYYMMDD-NNN)', 2)
  const days = Number(flags.days ?? 7)
  if (!Number.isInteger(days) || days < 1 || days > 3650) die('recurrence --days must be an integer from 1 to 3650', 2)
  const scope = resolvedScope(flags, cwd)
  let report: ReturnType<typeof buildRecurrence>
  try {
    report = buildRecurrence(scope, cwd, proposalId, { days })
  } catch (err: unknown) {
    if (err instanceof ProposalLookupError) die(err.message, 2)
    throw err
  }
  const { status, window, before, after, fingerprints, warnings, note } = report
  const count = (s: RecurrenceSample) => s.rate === null ? 'n/a' : `${s.matchedSessions}/${s.sessions}`
  const lines = [`${scope} ${proposalId}  ${status}`, `Matched sessions before ${count(before)} → after ${count(after)}`]
  if (window) lines.push(`${window.beforeStart} → ${window.appliedAt} → ${window.afterEnd}`)
  for (const f of fingerprints) lines.push(`${f.signal} ${f.source} ${f.hash}`)
  out(report, flags.json, [...lines, ...warnings, note].join('\n'))
}
