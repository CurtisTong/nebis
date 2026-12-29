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

const solutions = ['memory', 'rule', 'skill', 'test', 'lint']
const digest = (value: any) => sha256(JSON.stringify(value))
const id = (value: any) => typeof value === 'string' && /^[a-f0-9]{24}$/.test(value)
const validText = (value: any, length: any) => typeof value === 'string' && value.trim() && value.length <= length && !/[\x00-\x1f\x7f]/.test(value)
const fields = (row: any, keys: any) => row && typeof row === 'object' && !Array.isArray(row) && Object.keys(row).every((key: any) => keys.includes(key))

async function reviewed(scope: any, cwd: any, history: any, now: any) {
  return Promise.all(history.filter((row: any) => row.action === 'accept').map(async (row: any) => {
    const binding = resolveCorrectionBinding(scope, cwd, row.proposalId)
    const checks = history.filter((item: any) => item.id === row.id && item.action === 'check')
    const latest = new Map(checks.map((check: any) => [check.taskId, check]))
    const rule = { ...row, knowledgeId: binding?.knowledgeId ?? null, checks: [...latest.values()] }
    const followup = await correctionFollowup(scope, cwd, { ...rule, appliedAt: binding?.appliedAt }, { now })
    return { ...rule, followup }
  }))
}

async function discover(scope: any, cwd: any, now: any) {
  const { project, history } = readCorrectionHistory(scope, cwd)
  const discovery = await correctionCandidates(scope, cwd, { now })
  const settled = new Set(history.map((row: any) => row.id))
  const candidates = discovery.candidates.filter((row: any) => row.project === project && !settled.has(row.id))
  return { project, history, candidates, warnings: discovery.warnings }
}

export async function correctionCount(scope: any, cwd: any, now: any) {
  return (await discover(scope, cwd, now)).candidates.length
}

export async function buildCorrections(scope: any, cwd: any, { now = Date.now() }: any = {}) {
  const { project, history, candidates, warnings } = await discover(scope, cwd, now)
  const rules = await reviewed(scope, cwd, history, now)
  const ignored = history.filter((row: any) => row.action === 'ignore').length
  const ignoredItems = history.filter((row: any) => row.action === 'ignore').map((row: any) => ({
    id: row.id,
    itemId: ignoredCorrectionItemId(scope, row.id),
    feedbackKind: 'rejection',
    at: row.at,
    review: {
      action: 'review-rejection',
      command: `nebis corrections --scope ${scope}`,
      trace: `nebis corrections --scope ${scope}`,
    },
  })).sort((a: any, b: any) => String(b.at).localeCompare(String(a.at)) || a.id.localeCompare(b.id))
  return {
    scope,
    project,
    candidates: candidates.map((candidate: any) => ({
      ...candidate,
      itemId: correctionItemId(scope, candidate.id),
      feedbackKind: 'correction',
      review: {
        action: 'review-correction',
        command: `nebis corrections review --scope ${scope} --json`,
        trace: `nebis corrections --scope ${scope}`,
      },
    })),
    rules: rules.map((rule: any) => ({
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
    warnings: [...new Set([...warnings, ...rules.flatMap((r: any) => r.followup.warnings)])],
  }
}

function decision(input: any) {
  const { action, id: key, taskId, applicable, repeated, adopted, object, constraint, solution, text } = input ?? {}
  requireReview(id(key))
  const keys = ['action', 'id', 'reviewToken']
  if (action === 'ignore') {
    requireReview(fields(input, keys))
    return { action, id: key }
  }
  if (action === 'check') {
    requireReview(fields(input, [...keys, 'taskId', 'applicable', 'repeated', 'adopted']) && id(taskId) &&
      typeof applicable === 'boolean' && [true, false, null].includes(repeated) && [true, false, null].includes(adopted) &&
      (applicable || (repeated === null && adopted === null)))
    return { action, id: key, taskId, applicable, repeated, adopted }
  }
  requireReview(action === 'accept' && fields(input, [...keys, 'sameScope', 'object', 'constraint', 'solution', 'text']) &&
    input.sameScope === true && solutions.includes(solution) && validText(object, 120) && validText(constraint, 240) && validText(text, ['memory', 'rule'].includes(solution) ? 300 : 500))
  return { action, id: key, object: object.trim(), constraint: constraint.trim(), solution, text: text.trim() }
}

export async function reviewCorrection(scope: any, cwd: any, input: any, { write = false, now = Date.now() }: any = {}) {
  const choice: any = decision(input)
  requireReview(write ? /^[0-9a-f]{64}$/.test(input.reviewToken) : input.reviewToken === undefined)
  const apply = async () => {
    if (write) assertNoPendingStoreTx(scope, { cwd })
    const { paths, project, file, history } = readCorrectionHistory(scope, cwd)
    const report: any = await buildCorrections(scope, cwd, { now })
    const check = choice.action === 'check'
    const candidate: any = (check ? report.rules : report.candidates).find((row: any) => row.id === choice.id)
    requireReview(candidate)
    const task: any = check && candidate.followup.tasks.find((row: any) => row.taskId === choice.taskId)
    if (check) requireReview(task)
    const at = new Date(now).toISOString()
    const entry: any = { ...choice, project, at }
    if (check) entry.activity = task.activity
    let proposal: any = null
    if (choice.action === 'accept') {
      // `buildCorrections` decorates candidates with review metadata; the
      // session lookup re-discovers the raw candidate and must compare like
      // with like, so strip the presentation fields before asking.
      const { itemId, feedbackKind, review, ...identity } = candidate
      const sessions = await correctionSessions(scope, cwd, identity, { now })
      requireReview(new Set(sessions).size >= 2)
      const { tool, source, fingerprints, evidence, kind } = candidate
      Object.assign(entry, { tool, source, fingerprints, evidence, kind })
      const prepared: any = prepareCorrectionProposal(scope, cwd, entry, sessions, { now })
      proposal = prepared.proposal
      entry.proposalId = proposal?.id ?? null
      entry.next = prepared.next
    }
    const reviewToken = digest([scope, project, history, choice, check ? [candidate.knowledgeId, task] : candidate,
      proposal && [proposal.id, proposal.scope, proposal.target, proposal.claim, proposal.patch, proposal.risk], entry.next])
    if (write) {
      requireReview(reviewToken === input.reviewToken)
      fs.mkdirSync(paths.stats, { recursive: true })
      protectStats(paths.stats)
      const updated = [...history, entry]
      writeJsonAtomic(file, { history: updated, hash: digest([scope, project, updated]) })
      if (proposal) {
        try { writeProposal(scope, proposal, { cwd }) }
        catch (err: any) {
          // 若提案已落盘而台账失败，保留关联，防止重试生成第二份提案。
          if (!fs.existsSync(path.join(paths.pending, `${proposal.id}.json`))) {
            if (history.length) writeJsonAtomic(file, { history, hash: digest([scope, project, history]) })
            else fs.unlinkSync(file)
          }
          throw err
        }
      }
    }
    return { scope, project, decision: choice, reviewToken, written: write, proposalId: write ? entry.proposalId ?? null : null,
      next: entry.next ?? null, claim: proposal?.claim ?? null, proposalScope: proposal?.scope ?? null }
  }
  return write ? withStoreLock(scope, apply, { cwd }) : apply()
}

export async function cmdCorrections(flags: any, args: any, cwd: any, readStdin: any) {
  const review = args.length === 1 && args[0] === 'review'
  if ((!review && (args.length || flags.write)) || Object.entries(flags).some(([key, value]: any) =>
    value !== undefined && value !== false && !['scope', 'json', 'write', 'locale'].includes(key))) die('Use corrections or corrections review with JSON on stdin.', 2)
  const scope = resolvedScope(flags, cwd)
  let report: any
  try {
    report = review ? await reviewCorrection(scope, cwd, JSON.parse(await readStdin({ maxBytes: 8192 })), { write: flags.write }) : await buildCorrections(scope, cwd)
  } catch { die('Cannot verify correction evidence, scope or review. Refresh corrections and check local storage.', 3) }
  const lines = review ? [report.written ? 'Saved' : 'Preview', report.next, report.proposalId, report.reviewToken] : [
    `Corrections (${scope}) · ${report.candidates.length} to verify · ${report.rules.length} reviewed`,
    ...report.candidates.map((c: any) => `${c.id}  ${c.tool}  ${c.kind}  ${c.evidence.length} sessions  ${c.fingerprints.join(' ')}`),
    ...report.rules.map((r: any) => `${r.id}  ${r.object}  ${r.constraint}  ${r.followup.summary.repeated}/${r.followup.summary.known} repeated`),
    ...report.warnings,
  ]
  out(report, flags.json, lines.filter(Boolean).join('\n'))
}
