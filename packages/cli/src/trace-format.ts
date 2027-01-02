import type { UnifiedEvent } from './event-protocol.js'

export interface TraceEvidenceChainSummary {
  total: number
  byTier: { raw: number; normalized: number; inferred: number }
  byOutcome: Record<string, number>
  guardDenies: number
}

export interface ScopedSkill {
  scope: string
  hash: string
  file: string
}

export interface TraceEvidenceEntry {
  session: string | null
  step: number | null
  signal: string | null
  observed: boolean | null
  producedSignal: boolean | null
  sources: unknown
}

export interface TraceMemoryMerge {
  kind: 'memory'
  id: string
  present: boolean
  status: string | null
  lifecycle: string | null
  kindOfClaim: string | null
  claim: string | null
  validFrom: string | null
  validUntil: string | null
  supersedes: string | null
}

export interface TraceSkillMerge {
  kind: 'skill'
  target: string | null
  before: unknown
  after: unknown
  live: boolean | null
  liveHash: string | null
}

export type TraceMerge = TraceMemoryMerge | TraceSkillMerge

export interface TraceReads {
  count: number
  last: string | null
}

export interface TraceHistoryEntry {
  ts: string | null
  event: string | null
  reason: string | null
  risk: string | null
}

export interface TraceProposalRecord {
  id: string | null
  ts: string | null
  scope: string | null
  action: string | null
  target: string | null
  claim: string
  kind: string | null
  confidence: number | null
  risk: string | null
  status: string | null
  escalate: unknown[]
  forced: boolean
  overrode: unknown[]
  appliedAt: string | null
  rejectedAt: string | null
  rolledBackAt: string | null
  reason: string | null
  beforeHash: string | null
  afterHash: string | null
  memoryId: string | null
}

export interface TraceRefusal {
  code: string
  category: string
  tone: string
  advice: string | null
}

export interface TraceVersion {
  hash: string
  at: string | null
  reason: string | null
}

export interface TraceSkillProposal {
  id: string | null
  bucket: string
  action: string | null
  risk: string | null
  forced: boolean
  at: string | null
  refusal: string | null
}

export interface TraceSkillView {
  name: string
  live: { scope: string; hash: string; file: string; bytes: number; description: string | null }
  shadowed: ScopedSkill[]
  versions: TraceVersion[]
  proposals: TraceSkillProposal[]
  reads: { count: number; last: string | null; inWindow: number }
}

export interface TraceSessionSignal {
  type: string | null
  name: string | null
  count: number | null
  refs: string[]
}

export interface TraceSessionRecord {
  store: string
  ts: string | null
  tool: string | null
  outcome: string | null
  source: string | null
  signals: TraceSessionSignal[]
}

export interface TraceBatch {
  id: string
  created: string | null
  closedAt: string | null
  closeReason: string | null
  produced: number | null
}

export interface TraceSessionProposal {
  id: string | null
  storeScope: string
  bucket: string
  scope: string | null
  action: string | null
  target: string | null
  risk: string | null
  signals: unknown[]
}

export interface TraceSessionView {
  id: string
  records: TraceSessionRecord[]
  learnable: boolean
  batches: TraceBatch[]
  proposals: TraceSessionProposal[]
}

export type TraceKind = 'proposal' | 'skill' | 'session' | 'event'

export interface TraceBase {
  format: string
  formatVersion: number
  generatedAt: string
  kernel: { version: string }
  ref: string
  kind: TraceKind
  storeScope: string
  locale: string
  unifiedEvents?: UnifiedEvent[]
  evidenceChainSummary?: TraceEvidenceChainSummary
}

export interface TraceProposalFoundBody {
  found: true
  storeScope: string
  bucket: string
  proposal: TraceProposalRecord
  refusal: TraceRefusal | null
  refusalAgeDays: number | null
  evidence: TraceEvidenceEntry[]
  merge: TraceMerge | null
  reads: TraceReads
  history: TraceHistoryEntry[]
  gaps: string[]
  warnings: string[]
}

export interface TraceProposalMissingBody {
  found: false
  storeScope: string
  elsewhere: { scope: string; bucket: string } | null
  gaps: string[]
  warnings: string[]
}

export interface TraceSkillFoundBody {
  found: true
  storeScope: string
  skill: TraceSkillView
  gaps: string[]
  warnings: string[]
}

export interface TraceSkillMissingBody {
  found: false
  storeScope: string
  gaps: string[]
  warnings: string[]
}

export interface TraceSessionBody {
  found: boolean
  storeScope: string
  observedIn: string[]
  session: TraceSessionView
  gaps: string[]
  warnings: string[]
}

export interface TraceEventBody {
  found: boolean
  storeScope: string
  event: UnifiedEvent | null
  gaps: string[]
  warnings: string[]
}

export type TraceProposalFound = TraceBase & TraceProposalFoundBody & { kind: 'proposal' }
export type TraceProposalMissing = TraceBase & TraceProposalMissingBody & { kind: 'proposal' }
export type TraceSkillFound = TraceBase & TraceSkillFoundBody & { kind: 'skill' }
export type TraceSkillMissing = TraceBase & TraceSkillMissingBody & { kind: 'skill' }
export type TraceSessionResult = TraceBase & TraceSessionBody & { kind: 'session' }
export type TraceEventResult = TraceBase & TraceEventBody & { kind: 'event' }
export type TraceDocument = TraceProposalFound | TraceProposalMissing | TraceSkillFound | TraceSkillMissing | TraceSessionResult | TraceEventResult


/** `null` and `undefined` print as an absence, not as the word "null". */
function shown(value: unknown, fallback: string = '—'): string {
  return value === null || value === undefined || value === '' ? fallback : String(value)
}

/** The chain as a terminal-readable tree. One line per fact, no box drawing. */
export function formatTrace(trace: TraceDocument): string {
  const lines: string[] = []
  const store = `(${trace.storeScope} store)`
  if (trace.kind === 'proposal') {
    if (!trace.found) {
      lines.push(`proposal ${trace.ref}  ${store}`, '')
      for (const gap of trace.gaps) lines.push(`  ${gap}`)
      return lines.join('\n')
    }
    const p = trace.proposal
    const decidedAt = p.appliedAt ?? p.rejectedAt ?? p.rolledBackAt ?? null
    const reads =
      trace.reads.count === 0 ? '0' : `${trace.reads.count} (last ${shown(String(trace.reads.last ?? '').slice(0, 10))})`
    lines.push(
      `proposal ${p.id}  ${p.scope}/${p.action}  ${p.target ?? ''}  ${store}`,
      '',
      `  claim      ${p.claim}`,
      `  risk       ${p.risk}${trace.refusal ? `  — ${trace.refusal.code}` : ''}` +
        `${p.forced ? `  forced${p.overrode.length > 0 ? ` (${p.overrode.join(', ')})` : ''}` : ''}` +
        `${p.escalate.length > 0 ? `  escalate ${p.escalate.join(', ')}` : ''}`,
      `  status     ${shown(p.status)}${decidedAt === null ? '' : `  at ${decidedAt}`}`,
    )
    if (trace.refusal) lines.push(`  refusal    ${trace.refusal.category}  ${trace.refusal.advice ?? ''}`)
    if (trace.evidence.length === 0) {
      lines.push('  evidence   (none recorded — the shape check refuses this today)')
    } else {
      lines.push('  evidence')
      for (const entry of trace.evidence) {
        const seen =
          entry.observed === null
            ? 'no session named'
            : entry.observed
              ? `observed${entry.producedSignal === false ? ', but that signal was not produced' : ''}`
              : 'not in the retained queue'
        const layers = Array.isArray(entry.sources) && entry.sources.length > 0 ? ` [${entry.sources.join(', ')}]` : ''
        lines.push(`    ${String(entry.session ?? 'unknown').slice(0, 48)}  step ${entry.step ?? '?'}  ${entry.signal ?? '?'}  ${seen}${layers}`)
      }
    }
    if (trace.merge) {
      lines.push(
        trace.merge.kind === 'memory'
          ? `  memory     ${trace.merge.id}  ${trace.merge.lifecycle}${trace.merge.validUntil ? `  until ${trace.merge.validUntil}` : ''}` +
              `${trace.merge.supersedes ? `  supersedes ${trace.merge.supersedes}` : ''}`
          : `  skill      ${trace.merge.target}  ${trace.merge.live === null ? 'unknown' : trace.merge.live ? 'this body is live' : `live body is ${trace.merge.liveHash}`}`,
      )
    }
    lines.push(`  reads      ${reads}`)
    if (trace.history.length > 0) {
      lines.push('  history')
      for (const row of trace.history) {
        lines.push(`    ${row.ts ?? ''}  ${row.event ?? ''}${row.reason ? `  reason=${row.reason}` : ''}${row.risk ? `  risk=${row.risk}` : ''}`)
      }
    }
    if (trace.gaps.length > 0) {
      lines.push('  gaps')
      for (const gap of trace.gaps) lines.push(`    ${gap}`)
    }
    // The skill and session branches print these; the proposal branch did not, so
    // an unreadable ledger or usage log was visible in `--json` and invisible on
    // screen — the one place the reader was actually looking.
    if (trace.warnings.length > 0) {
      for (const warning of trace.warnings) lines.push(`  warning    ${warning}`)
    }
    return lines.join('\n')
  }

  if (trace.kind === 'event') {
    lines.push(`event ${trace.ref}  ${store}`, '')
    if (!trace.found || !trace.event) {
      for (const gap of trace.gaps) lines.push(`  ${gap}`)
      return lines.join('\n')
    }
    const e = trace.event
    lines.push(
      `  type       ${e.eventType}`,
      `  source     ${e.source}  tier=${e.eventTier}  outcome=${e.outcome}`,
      `  timestamp  ${e.timestamp}`,
      `  session    ${shown(e.sessionId)}`,
      `  host       ${e.host}`,
      `  project    ${shown(e.projectId)}`,
      `  eventId    ${e.eventId}`,
    )
    if (trace.unifiedEvents && trace.unifiedEvents.length > 0) {
      lines.push(`  chain      ${trace.evidenceChainSummary?.total ?? trace.unifiedEvents.length} event(s)`)
    }
    for (const gap of trace.gaps) lines.push(`  gap        ${gap}`)
    if (trace.warnings.length > 0) for (const warning of trace.warnings) lines.push(`  warning    ${warning}`)
    return lines.join('\n')
  }

  if (trace.kind === 'skill') {
    lines.push(`skill ${trace.ref}  ${store}`, '')
    if (!trace.found) {
      for (const gap of trace.gaps) lines.push(`  ${gap}`)
      return lines.join('\n')
    }
    const s = trace.skill
    lines.push(
      `  live       ${s.live.hash}  ${s.live.scope}  ${s.live.bytes} bytes`,
      `  reads      ${s.reads.count}  last ${shown(String(s.reads.last ?? '').slice(0, 10))}  (${s.reads.inWindow} in the usage window)`,
    )
    if (s.shadowed.length > 0) {
      lines.push(`  shadowed   ${s.shadowed.map((item) => `${item.scope}:${item.hash}`).join(', ')} (never loaded here)`)
    }
    if (s.versions.length > 0) {
      lines.push('  versions')
      for (const version of s.versions) {
        lines.push(`    ${version.hash}  ${String(version.at ?? '').slice(0, 10)}  ${version.reason ?? '(no ledger entry)'}`)
      }
    } else {
      lines.push('  versions   (none stored: written before version files, or by hand)')
    }
    if (s.proposals.length > 0) {
      lines.push('  proposals')
      for (const proposal of s.proposals) {
        lines.push(
          `    ${proposal.id}  ${proposal.bucket.padEnd(12)} ${String(proposal.at ?? '').slice(0, 10)}  ${proposal.action}` +
            `${proposal.forced ? '  forced' : ''}${proposal.refusal ? `  ${proposal.refusal}` : ''}`,
        )
      }
    }
    for (const gap of trace.gaps) lines.push(`  gap        ${gap}`)
    if (trace.warnings.length > 0) for (const warning of trace.warnings) lines.push(`  warning    ${warning}`)
    return lines.join('\n')
  }

  lines.push(`session ${trace.ref}  ${store}`, '')
  if (!trace.found) {
    for (const gap of trace.gaps) lines.push(`  ${gap}`)
    return lines.join('\n')
  }
  const s = trace.session
  if (s.records.length > 0) {
    lines.push('  turns')
    for (const row of s.records) {
      const signals = row.signals.map((signal) => `${signal.type}:${signal.name}${signal.count ? ` x${signal.count}` : ''}`).join(' ')
      lines.push(
        `    ${row.ts ?? ''}  ${String(row.tool ?? 'unknown').padEnd(16)} ${String(row.outcome ?? '').padEnd(8)} ` +
          `${signals || '(no signal)'}${row.source ? `  [${row.source}]` : ''}`,
      )
    }
  }
  if (s.batches.length > 0) {
    lines.push('  batches')
    for (const batch of s.batches) {
      lines.push(
        `    ${batch.id}  ${batch.closeReason ?? 'open'}  produced ${batch.produced ?? '?'}  ${batch.closedAt ?? batch.created ?? ''}`,
      )
    }
  }
  if (s.proposals.length > 0) {
    lines.push('  proposals')
    for (const proposal of s.proposals) {
      lines.push(
        `    ${proposal.id}  ${proposal.bucket.padEnd(12)} ${proposal.scope}/${proposal.action}  ${proposal.target ?? ''}`,
      )
    }
  }
  for (const gap of trace.gaps) lines.push(`  gap        ${gap}`)
  if (trace.warnings.length > 0) for (const warning of trace.warnings) lines.push(`  warning    ${warning}`)
  return lines.join('\n')
}
