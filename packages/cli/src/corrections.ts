import fs from 'node:fs'
import path from 'node:path'
import { correctionCandidates, correctionSessions } from './correction-candidates.js'
import { correctionFollowup } from './correction-followup.js'
import { readCorrectionHistory, requireReview } from './correction-history.js'
import { prepareCorrectionProposal, resolveCorrectionBinding } from './correction-proposal.js'
import { correctionItemId, ignoredCorrectionItemId } from './feedback-ids.js'
import { assertNoPendingStoreTx, protectStats, withStoreLock, writeProposal } from './store.js'
import { sha256, writeJsonAtomic } from './util.js'
import { die, out, resolvedScope } from './cli-core.js'
import { observedSessions } from './views.js'
import type { CorrectionCandidateView } from './correction-candidates.js'
import type { CorrectionHistoryEntry } from './correction-history.js'
import type { CorrectionProposal } from './correction-proposal.js'
import type { CliFlags } from './types.js'

type ReviewedRule = CorrectionHistoryEntry & {
  knowledgeId: string | null
  checks: CorrectionHistoryEntry[]
  followup: Awaited<ReturnType<typeof correctionFollowup>>
}

interface DecoratedCandidate extends CorrectionCandidateView {
  itemId: string
  feedbackKind: string
  review: { action: string; command: string; trace: string }
}

interface DecoratedRule extends ReviewedRule {
  itemId: string
  feedbackKind: string
  review: { action: string; command: string; trace: string; recurrence: string | null }
}

interface IgnoredItem {
  id: string
  itemId: string
  feedbackKind: string
  at: string
  review: { action: string; command: string; trace: string }
}

interface CorrectionsReport {
  scope: string
  project: string
  candidates: DecoratedCandidate[]
  rules: DecoratedRule[]
  ignored: number
  ignoredItems: IgnoredItem[]
  warnings: string[]
}

interface CorrectionDecision {
  action: string
  id: string
  object?: string
  constraint?: string
  solution?: string
  text?: string
  taskId?: string
  applicable?: boolean
  repeated?: boolean | null
  adopted?: boolean | null
}

interface CorrectionReviewResult {
  scope: string
  project: string
  decision: CorrectionDecision
  reviewToken: string
  written: boolean
  proposalId: string | null
  next: string | null
  claim: string | null
  proposalScope: string | null
}

const solutions = ['memory', 'rule', 'skill', 'test', 'lint']
const digest = (value: unknown) => sha256(JSON.stringify(value))
const id = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9]{24}$/.test(value)
const validText = (value: unknown, length: number) => typeof value === 'string' && value.trim() !== '' && value.length <= length && !/[\x00-\x1f\x7f]/.test(value)
const fields = (row: unknown, keys: string[]) => row !== null && typeof row === 'object' && !Array.isArray(row) && Object.keys(row).every((key) => keys.includes(key))

async function reviewed(scope: string, cwd: string, history: CorrectionHistoryEntry[], now: number): Promise<ReviewedRule[]> {
  return Promise.all(history.filter((row) => row.action === 'accept').map(async (row): Promise<ReviewedRule> => {
    const binding = resolveCorrectionBinding(scope, cwd, row.proposalId as string)
    const checks = history.filter((item) => item.id === row.id && item.action === 'check')
    const latest = new Map(checks.map((check) => [check.taskId, check]))
    const rule = { ...row, knowledgeId: binding?.knowledgeId ?? null, checks: [...latest.values()] }
    const followup = await correctionFollowup(scope, cwd, { ...rule, appliedAt: binding?.appliedAt }, { now })
    return { ...rule, followup }
  }))
}

async function discover(scope: string, cwd: string, now: number) {
  const { project, history } = readCorrectionHistory(scope, cwd)
  const discovery = await correctionCandidates(scope, cwd, { now })
  const settled = new Set(history.map((row) => row.id))
  const candidates = discovery.candidates.filter((row) => row.project === project && !settled.has(row.id))
  return { project, history, candidates, warnings: discovery.warnings }
}

export async function correctionCount(scope: string, cwd: string, now: number): Promise<number> {
  return (await discover(scope, cwd, now)).candidates.length
}

export async function buildCorrections(scope: string, cwd: string, { now = Date.now() }: { now?: number } = {}): Promise<CorrectionsReport> {
  const { project, history, candidates, warnings } = await discover(scope, cwd, now)
  const rules = await reviewed(scope, cwd, history, now)
  const ignored = history.filter((row) => row.action === 'ignore').length
  const ignoredItems: IgnoredItem[] = history.filter((row) => row.action === 'ignore').map((row) => ({
    id: row.id,
    itemId: ignoredCorrectionItemId(scope, row.id),
    feedbackKind: 'rejection',
    at: row.at,
    review: {
      action: 'review-rejection',
      command: `nebis corrections --scope ${scope}`,
      trace: `nebis corrections --scope ${scope}`,
    },
  })).sort((a, b) => String(b.at).localeCompare(String(a.at)) || a.id.localeCompare(b.id))
  return {
    scope,
    project,
    candidates: candidates.map((candidate): DecoratedCandidate => ({
      ...candidate,
      itemId: correctionItemId(scope, candidate.id),
      feedbackKind: 'correction',
      review: {
        action: 'review-correction',
        command: `nebis corrections review --scope ${scope} --json`,
        trace: `nebis corrections --scope ${scope}`,
      },
    })),
    rules: rules.map((rule): DecoratedRule => ({
      ...rule,
      itemId: correctionItemId(scope, rule.id),
      feedbackKind: 'correction',
      review: {
        action: 'review-decision',
        command: rule.proposalId ? `nebis proposal show ${rule.proposalId} --scope ${scope}` : `nebis corrections --scope ${scope}`,
        trace: rule.proposalId ? `nebis trace ${rule.proposalId} --scope ${scope}` : `nebis corrections --scope ${scope}`,
        recurrence: rule.proposalId ? `nebis recurrence ${rule.proposalId} --scope ${scope}` : null,
      },
    })),
    ignored,
    ignoredItems,
    warnings: [...new Set([...warnings, ...rules.flatMap((r) => r.followup.warnings)])],
  }
}

function decision(input: unknown): CorrectionDecision {
  const { action, id: key, taskId, applicable, repeated, adopted, object, constraint, solution, text } = (input ?? {}) as Record<string, unknown>
  requireReview(id(key))
  const keys = ['action', 'id', 'reviewToken']
  if (action === 'ignore') {
    requireReview(fields(input, keys))
    return { action, id: key }
  }
  if (action === 'check') {
    requireReview(fields(input, [...keys, 'taskId', 'applicable', 'repeated', 'adopted']) && id(taskId) &&
      typeof applicable === 'boolean' && [true, false, null].includes(repeated as boolean | null) && [true, false, null].includes(adopted as boolean | null) &&
      (applicable || (repeated === null && adopted === null)))
    return { action, id: key, taskId, applicable, repeated: repeated as boolean | null, adopted: adopted as boolean | null }
  }
  requireReview(action === 'accept' && fields(input, [...keys, 'sameScope', 'object', 'constraint', 'solution', 'text']) &&
    (input as Record<string, unknown>).sameScope === true && solutions.includes(solution as string) && validText(object, 120) && validText(constraint, 240) && validText(text, ['memory', 'rule'].includes(solution as string) ? 300 : 500))
  return { action, id: key, object: (object as string).trim(), constraint: (constraint as string).trim(), solution: solution as string, text: (text as string).trim() }
}

export async function reviewCorrection(scope: string, cwd: string, input: unknown, { write = false, now = Date.now() }: { write?: boolean; now?: number } = {}): Promise<CorrectionReviewResult> {
  const record = (input ?? {}) as Record<string, unknown>
  const choice = decision(input)
  requireReview(write ? /^[0-9a-f]{64}$/.test(record.reviewToken as string) : record.reviewToken === undefined)
  const apply = async () => {
    if (write) assertNoPendingStoreTx(scope, { cwd })
    const { paths, project, file, history } = readCorrectionHistory(scope, cwd)
    const report = await buildCorrections(scope, cwd, { now })
    const check = choice.action === 'check'
    const candidate = (check ? report.rules : report.candidates).find((row) => row.id === choice.id)
    requireReview(candidate)
    const ruleCandidate = candidate as DecoratedRule
    const task = check && ruleCandidate.followup.tasks.find((row) => row.taskId === choice.taskId)
    if (check) requireReview(task)
    const at = new Date(now).toISOString()
    const entry: Record<string, unknown> = { ...choice, project, at }
    if (check) entry.activity = (task as { activity?: unknown }).activity
    let proposal: CorrectionProposal | null = null
    if (choice.action === 'accept') {
      // `buildCorrections` decorates candidates with review metadata; the
      // session lookup re-discovers the raw candidate and must compare like
      // with like, so strip the presentation fields before asking.
      const candidateView = candidate as DecoratedCandidate
      const { itemId, feedbackKind, review, ...identity } = candidateView
      const sessions = await correctionSessions(scope, cwd, identity, { now })
      requireReview(new Set(sessions).size >= 2)
      const { tool, source, fingerprints, evidence, kind } = candidateView
      Object.assign(entry, { tool, source, fingerprints, evidence, kind })
      const prepared = prepareCorrectionProposal(scope, cwd, entry, sessions, { now })
      proposal = prepared.proposal
      entry.proposalId = proposal?.id ?? null
      entry.next = prepared.next
    }
    const reviewToken = digest([scope, project, history, choice, check ? [(candidate as DecoratedRule).knowledgeId, task] : candidate,
      proposal && [proposal.id, proposal.scope, proposal.target, proposal.claim, proposal.patch, proposal.risk], entry.next])
    if (write) {
      requireReview(reviewToken === record.reviewToken)
      fs.mkdirSync(paths.stats, { recursive: true })
      protectStats(paths.stats)
      const updated = [...history, entry]
      writeJsonAtomic(file, { history: updated, hash: digest([scope, project, updated]) })
      if (proposal) {
        try { writeProposal(scope, proposal, { cwd, observed: observedSessions(scope, cwd) }) }
        catch (err) {
          // 若提案已落盘而台账失败，保留关联，防止重试生成第二份提案。
          if (!fs.existsSync(path.join(paths.pending, `${proposal.id}.json`))) {
            if (history.length) writeJsonAtomic(file, { history, hash: digest([scope, project, history]) })
            else fs.unlinkSync(file)
          }
          throw err
        }
      }
    }
    return { scope, project, decision: choice, reviewToken, written: write, proposalId: write ? (entry.proposalId ?? null) as string | null : null,
      next: (entry.next ?? null) as string | null, claim: proposal?.claim ?? null, proposalScope: proposal?.scope ?? null }
  }
  return write ? withStoreLock(scope, apply, { cwd }) : apply()
}

export async function cmdCorrections(flags: CliFlags, args: string[], cwd: string, readStdin: (opts?: { maxBytes?: number }) => Promise<string>): Promise<void> {
  const review = args.length === 1 && args[0] === 'review'
  if ((!review && (args.length || flags.write)) || Object.entries(flags).some(([key, value]) =>
    value !== undefined && value !== false && !['scope', 'json', 'write', 'locale'].includes(key))) die('Use corrections or corrections review with JSON on stdin.', 2)
  const scope = resolvedScope(flags, cwd)
  let report: CorrectionsReport | CorrectionReviewResult
  try {
    report = review ? await reviewCorrection(scope, cwd, JSON.parse(await readStdin({ maxBytes: 8192 })), { write: flags.write }) : await buildCorrections(scope, cwd)
  } catch { die('Cannot verify correction evidence, scope or review. Refresh corrections and check local storage.', 3) }
  const reviewReport = report as CorrectionReviewResult
  const correctionsReport = report as CorrectionsReport
  const lines = review ? [reviewReport.written ? 'Saved' : 'Preview', reviewReport.next, reviewReport.proposalId, reviewReport.reviewToken] : [
    `Corrections (${scope}) · ${correctionsReport.candidates.length} to verify · ${correctionsReport.rules.length} reviewed`,
    ...correctionsReport.candidates.map((c) => `${c.id}  ${c.tool}  ${c.kind}  ${c.evidence.length} sessions  ${c.fingerprints.join(' ')}`),
    ...correctionsReport.rules.map((r) => `${r.id}  ${r.object}  ${r.constraint}  ${r.followup.summary.repeated}/${r.followup.summary.known} repeated`),
    ...correctionsReport.warnings,
  ]
  out(report, flags.json, lines.filter(Boolean).join('\n'))
}
