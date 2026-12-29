/**
 * Read-only mapping from local feedback to reviewable improvement items.
 *
 * The kernel already records adoption (`usage`), failures/corrections (queue
 * S1/S2) and rejection decisions (rejected proposals, ignored corrections).
 * This module joins those local records into stable items without changing
 * knowledge, writing feedback, calling a model or touching the network:
 *
 *   adoption   recorded reads of a skill, memory or merged proposal
 *   rejection  a rejected proposal or an ignored correction candidate
 *   correction an accepted correction candidate and its proposal
 *   failure    a skill health row with S1 or explicit S2 sessions
 *
 * Every item carries the command that reviews it and, where it exists, the
 * `trace` (or `recurrence`) command for its causal chain. Evidence is limited
 * to counts, hashes and public identifiers: raw sessions, references, claims,
 * skill bodies and rejection reasons never enter this payload.
 */

import { isFixture } from './lifecycle.js'
import { refusalOfProposal } from './refusal.js'
import { listProposals, readUsage } from './store.js'
import { readCorrectionHistory } from './correction-history.js'
import {
  adoptionItemId,
  correctionItemId,
  healthItemId,
  ignoredCorrectionItemId,
  rejectionItemId,
} from './feedback-ids.js'
import { PROPOSAL_ID } from './validate.js'

const DAY = 86400000
const KIND_ORDER = ['adoption', 'rejection', 'correction', 'failure']
const time = (value: any) => typeof value === 'string' ? Date.parse(value) : NaN
const iso = (ms: any) => new Date(ms).toISOString()
const limit = (value: any) => Array.isArray(value) ? value.filter((item: any) => typeof item === 'string').slice(0, 20) : []
const SAFE_NAME = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/
const SAFE_VERSION = /^[a-f0-9]{12}$/
const SAFE_FINGERPRINT = /^[a-f0-9]{16}$/
const SAFE_TOKEN = /^[a-z0-9-]{1,64}$/
const SAFE_CANDIDATE = /^[a-f0-9]{24}$/
const safeName = (value: any) => typeof value === 'string' && SAFE_NAME.test(value) ? value : null
const safeVersion = (value: any) => typeof value === 'string' && SAFE_VERSION.test(value) ? value : null
const safeFingerprint = (value: any) => typeof value === 'string' && SAFE_FINGERPRINT.test(value) ? value : null
const safeToken = (value: any) => typeof value === 'string' && SAFE_TOKEN.test(value) ? value : null
const safeEnum = (value: any, allowed: any) => allowed.includes(value) ? value : null

/** Maximum items emitted per feedback kind; counts still cover every item. */
export const FEEDBACK_ITEM_LIMIT = 50

export function buildFeedback(scope: any, cwd: any, { days = 30, now = Date.now(), home, skills = [] }: any = {}) {
  const windowDays = Number.isFinite(days) && days > 0 ? days : 30
  const clock = Number.isFinite(now) ? now : Date.now()
  const start = clock - windowDays * DAY
  const warnings = new Set()
  const byKind: any = { adoption: [], rejection: [], correction: [], failure: [] }
  const withScope = (command: any) => `${command} --scope ${scope}`
  const rows = Array.isArray(skills) ? skills.filter((row: any) => row && safeName(row.name) !== null) : []
  const healthByName = new Map(rows.map((row: any) => [row.name, row]))

  try {
    const groups = new Map()
    const usage = readUsage(scope, {
      cwd,
      ...(home ? { home } : {}),
      sinceMs: start,
      onError: () => warnings.add('Unreadable usage history; adoption feedback may be incomplete.'),
    })
    for (const row of Array.isArray(usage) ? usage : []) {
      const at = time(row?.ts)
      const name = safeName(row?.name)
      if (!row || !(at >= start && at <= clock) || isFixture(row) || row.scope !== scope ||
          !['skill', 'memory', 'proposal'].includes(row.kind) || !name) continue
      const key = `${row.kind}:${name}`
      if (!groups.has(key)) {
        groups.set(key, { kind: row.kind, name, count: 0, sessions: new Set(), hostSessions: new Set(), versions: new Set(), last: -Infinity })
      }
      const group = groups.get(key)
      group.count += 1
      const session = typeof row.session === 'string' && row.session.trim() !== '' ? row.session : null
      if (session) group.sessions.add(session)
      if (session && row.tool && ['native-hook', 'plugin'].includes(row.source)) group.hostSessions.add(session)
      const version = safeVersion(row.version)
      if (version) group.versions.add(version)
      group.last = Math.max(group.last, at)
    }
    for (const group of groups.values()) {
      const health = group.kind === 'skill' ? healthByName.get(group.name) : null
      const open = Boolean(health && ((health.failedSessions ?? 0) > 0 || (health.correctedSessions ?? 0) > 0))
      const versions = [...group.versions].sort()
      const knowledgeId = ['skill', 'memory'].includes(group.kind) && versions.length === 1
        ? `${group.kind}:${group.name}@${versions[0]}` : null
      const trace = ['skill', 'proposal'].includes(group.kind) ? withScope(`nebis trace ${group.name}`) : null
      byKind.adoption.push({
        itemId: adoptionItemId(scope, group.kind, group.name),
        kind: 'adoption',
        status: open ? 'open' : 'observed',
        target: {
          kind: group.kind,
          name: group.name,
          ...(versions.length ? { versions } : {}),
          ...(knowledgeId ? { knowledgeId } : {}),
        },
        evidence: {
          count: group.count,
          sessions: group.sessions.size,
          hostSessions: group.hostSessions.size,
          lastReadAt: Number.isFinite(group.last) ? iso(group.last) : null,
          ...(health ? { healthItemId: health.itemId ?? healthItemId(scope, group.name) } : {}),
        },
        review: {
          action: 'review-adoption',
          command: withScope(`nebis knowledge --days ${windowDays}`),
          ...(trace ? { trace } : {}),
        },
      })
    }
  } catch {
    warnings.add('Adoption feedback could not be read.')
  }

  try {
    const rejected = listProposals(scope, 'rejected', {
      cwd,
      ...(home ? { home } : {}),
      onError: () => warnings.add('Unreadable rejected proposal history; rejection feedback may be incomplete.'),
    })
    for (const proposal of Array.isArray(rejected) ? rejected : []) {
      if (!proposal || typeof proposal.id !== 'string' || !PROPOSAL_ID.test(proposal.id) || isFixture(proposal)) continue
      const at = time(proposal.rejectedAt ?? proposal.ts)
      if (!(at >= start && at <= clock)) continue
      const refusal = refusalOfProposal(proposal)
      const correctionId = typeof proposal.feedback?.candidateId === 'string' && SAFE_CANDIDATE.test(proposal.feedback.candidateId)
        ? proposal.feedback.candidateId : null
      const code = safeToken(refusal.code)
      const category = safeToken(refusal.category)
      const tone = safeToken(refusal.tone)
      byKind.rejection.push({
        itemId: rejectionItemId(scope, proposal.id),
        kind: 'rejection',
        status: 'settled',
        target: {
          proposalId: proposal.id,
          scope: safeEnum(proposal.scope, ['memory', 'skill', 'preset']),
          action: safeEnum(proposal.action, ['add', 'amend', 'retire', 'config']),
          ...(correctionId ? { correctionId } : {}),
        },
        evidence: {
          at: iso(at),
          refusal: { code, category, tone },
          reasonSource: safeEnum(proposal.reasonSource, ['human', 'kernel']),
        },
        review: {
          action: 'review-rejection',
          command: withScope(`nebis proposal show ${proposal.id}`),
          trace: withScope(`nebis trace ${proposal.id}`),
          ...(code ? { explain: `nebis explain ${code}` } : {}),
        },
      })
    }
  } catch {
    warnings.add('Rejected proposal feedback could not be read.')
  }

  try {
    const { history } = readCorrectionHistory(scope, cwd, home ? { home } : {})
    for (const row of Array.isArray(history) ? history : []) {
      if (!row || typeof row.id !== 'string') continue
      const at = time(row.at)
      if (!(at >= start && at <= clock)) continue
      if (row.action === 'ignore') {
        byKind.rejection.push({
          itemId: ignoredCorrectionItemId(scope, row.id),
          kind: 'rejection',
          status: 'settled',
          target: { correctionId: row.id, decision: 'ignore' },
          evidence: { at: iso(at) },
          review: {
            action: 'review-rejection',
            command: withScope('nebis corrections'),
            trace: withScope('nebis corrections'),
          },
        })
      } else if (row.action === 'accept') {
        const proposalId = typeof row.proposalId === 'string' && PROPOSAL_ID.test(row.proposalId) ? row.proposalId : null
        byKind.correction.push({
          itemId: correctionItemId(scope, row.id),
          kind: 'correction',
          status: 'reviewed',
          target: {
            correctionId: row.id,
            ...(proposalId ? { proposalId } : {}),
          },
          evidence: {
            at: iso(at),
            solution: safeEnum(row.solution, ['memory', 'rule', 'skill', 'test', 'lint']),
            kind: safeEnum(row.kind, ['exact', 'verify']),
            fingerprints: limit(row.fingerprints).map(safeFingerprint).filter(Boolean),
            sessions: Array.isArray(row.evidence) ? row.evidence.length : 0,
          },
          review: {
            action: 'review-decision',
            command: proposalId ? withScope(`nebis proposal show ${proposalId}`) : withScope('nebis corrections'),
            trace: proposalId ? withScope(`nebis trace ${proposalId}`) : withScope('nebis corrections'),
            ...(proposalId ? { recurrence: withScope(`nebis recurrence ${proposalId}`) } : {}),
          },
        })
      }
    }
  } catch {
    warnings.add('Unreadable correction review history; correction feedback may be incomplete.')
  }

  try {
    for (const row of rows) {
      const name = safeName(row.name)
      if (!name) continue
      const failed = Number.isFinite(row.failedSessions) ? row.failedSessions : 0
      const corrected = Number.isFinite(row.correctedSessions) ? row.correctedSessions : 0
      if (failed <= 0 && corrected <= 0) continue
      const itemId = healthItemId(scope, name)
      byKind.failure.push({
        itemId,
        kind: 'failure',
        status: row.priority === 'review' ? 'open' : 'observed',
        target: { skill: name },
        evidence: {
          sessions: Number.isFinite(row.sessions) ? row.sessions : 0,
          failedSessions: failed,
          correctedSessions: corrected,
          failureRate: row.failureRate ?? null,
          correctionRate: row.correctionRate ?? null,
          lastReadAt: typeof row.lastReadAt === 'string' ? row.lastReadAt : null,
          status: typeof row.status === 'string' ? row.status : null,
          priority: typeof row.priority === 'string' ? row.priority : null,
          reasons: Array.isArray(row.reasons) ? row.reasons.filter((value: any) => typeof value === 'string').slice(0, 3) : [],
        },
        review: {
          action: 'improve',
          command: withScope(`nebis improve --skill ${name} --draft`),
          trace: withScope(`nebis trace ${name}`),
        },
      })
    }
  } catch {
    warnings.add('Skill health feedback could not be mapped.')
  }

  const sorters = {
    adoption: (a: any, b: any) => String(b.evidence.lastReadAt ?? '').localeCompare(String(a.evidence.lastReadAt ?? '')) || a.itemId.localeCompare(b.itemId),
    rejection: (a: any, b: any) => String(b.evidence.at ?? '').localeCompare(String(a.evidence.at ?? '')) || a.itemId.localeCompare(b.itemId),
    correction: (a: any, b: any) => String(b.evidence.at ?? '').localeCompare(String(a.evidence.at ?? '')) || a.itemId.localeCompare(b.itemId),
    failure: (a: any, b: any) => Number(b.status === 'open') - Number(a.status === 'open') || a.itemId.localeCompare(b.itemId),
  }
  const counts: any = {}
  const open: any = {}
  const truncated: any = {}
  const items: any[] = []
  for (const kind of KIND_ORDER) {
    const list = byKind[kind].sort((sorters as any)[kind])
    counts[kind] = list.length
    open[kind] = list.filter((item: any) => item.status === 'open').length
    const kept = list.slice(0, FEEDBACK_ITEM_LIMIT)
    truncated[kind] = list.length - kept.length
    items.push(...kept)
  }

  return {
    items,
    counts,
    open,
    truncated,
    warnings: [...warnings],
    note: 'Read-only feedback mapping. IDs are stable per target; evidence uses counts, hashes and public IDs only. Adoption is recorded read evidence, not proof of effectiveness. No automatic knowledge change, no network, no ranking or auto-merge change. Raw sessions, references, claim/body text and rejection reasons are never copied here.',
  }
}
