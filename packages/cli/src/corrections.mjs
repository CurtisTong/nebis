import fs from 'node:fs'
import path from 'node:path'
import { correctionCandidates, correctionSessions } from './correction-candidates.mjs'
import { correctionFollowup } from './correction-followup.mjs'
import { prepareCorrectionProposal, resolveCorrectionBinding } from './correction-proposal.mjs'
import { projectDigest } from './exposure-key.mjs'
import { assertNoPendingStoreTx, layout, protectStats, withStoreLock, writeProposal } from './store.mjs'
import { sha256, writeJsonAtomic } from './util.mjs'
import { die, out, resolvedScope } from './cli-core.mjs'

const solutions = ['memory', 'rule', 'skill', 'test', 'lint']
const digest = (value) => sha256(JSON.stringify(value))
const id = (value) => typeof value === 'string' && /^[a-f0-9]{24}$/.test(value)
const validText = (value, length) => typeof value === 'string' && value.trim() && value.length <= length && !/[\x00-\x1f\x7f]/.test(value)
const fields = (row, keys) => row && typeof row === 'object' && !Array.isArray(row) && Object.keys(row).every((key) => keys.includes(key))

function requireReview(condition) {
  if (!condition) throw new Error('Invalid or stale correction review. Refresh corrections and verify scope.')
}

function snapshot(scope, cwd) {
  const project = projectDigest(cwd)
  const paths = layout(scope, { cwd })
  const file = path.join(paths.stats, `corrections-${project}.json`)
  const info = (name) => fs.lstatSync(name, { throwIfNoEntry: false })
  for (const dir of [paths.root, paths.stats]) requireReview(info(dir)?.isDirectory() !== false)
  const stat = info(file)
  if (!stat) return { project, paths, file, history: [] }
  requireReview(stat.isFile() && stat.nlink === 1)
  const { history, hash } = JSON.parse(fs.readFileSync(file, 'utf8'))
  requireReview(Array.isArray(history) && digest([scope, project, history]) === hash && history.every((item) =>
    id(item.id) && item.project === project && ['accept', 'ignore', 'check'].includes(item.action) &&
    Number.isFinite(Date.parse(item.at)) && (!item.proposalId || /^p-\d{8}-\d{3}$/.test(item.proposalId))))
  return { project, paths, file, history }
}

async function reviewed(scope, cwd, history, now) {
  return Promise.all(history.filter((row) => row.action === 'accept').map(async (row) => {
    const binding = resolveCorrectionBinding(scope, cwd, row.proposalId)
    const checks = history.filter((item) => item.id === row.id && item.action === 'check')
    const latest = new Map(checks.map((check) => [check.taskId, check]))
    const rule = { ...row, knowledgeId: binding?.knowledgeId ?? null, checks: [...latest.values()] }
    const followup = await correctionFollowup(scope, cwd, { ...rule, appliedAt: binding?.appliedAt }, { now })
    return { ...rule, followup }
  }))
}

async function discover(scope, cwd, now) {
  const { project, history } = snapshot(scope, cwd)
  const discovery = await correctionCandidates(scope, cwd, { now })
  const settled = new Set(history.map((row) => row.id))
  const candidates = discovery.candidates.filter((row) => row.project === project && !settled.has(row.id))
  return { project, history, candidates, warnings: discovery.warnings }
}

export async function correctionCount(scope, cwd, now) {
  return (await discover(scope, cwd, now)).candidates.length
}

export async function buildCorrections(scope, cwd, { now = Date.now() } = {}) {
  const { project, history, candidates, warnings } = await discover(scope, cwd, now)
  const rules = await reviewed(scope, cwd, history, now)
  const ignored = history.filter((row) => row.action === 'ignore').length
  return { scope, project, candidates, rules, ignored, warnings: [...new Set([...warnings, ...rules.flatMap((r) => r.followup.warnings)])] }
}

function decision(input) {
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

export async function reviewCorrection(scope, cwd, input, { write = false, now = Date.now() } = {}) {
  const choice = decision(input)
  requireReview(write ? /^[0-9a-f]{64}$/.test(input.reviewToken) : input.reviewToken === undefined)
  const apply = async () => {
    if (write) assertNoPendingStoreTx(scope, { cwd })
    const { paths, project, file, history } = snapshot(scope, cwd)
    const report = await buildCorrections(scope, cwd, { now })
    const check = choice.action === 'check'
    const candidate = (check ? report.rules : report.candidates).find((row) => row.id === choice.id)
    requireReview(candidate)
    const task = check && candidate.followup.tasks.find((row) => row.taskId === choice.taskId)
    if (check) requireReview(task)
    const at = new Date(now).toISOString()
    const entry = { ...choice, project, at }
    if (check) entry.activity = task.activity
    let proposal = null
    if (choice.action === 'accept') {
      const sessions = await correctionSessions(scope, cwd, candidate, { now })
      requireReview(new Set(sessions).size >= 2)
      const { tool, source, fingerprints, evidence, kind } = candidate
      Object.assign(entry, { tool, source, fingerprints, evidence, kind })
      const prepared = prepareCorrectionProposal(scope, cwd, entry, sessions, { now })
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
    return { scope, project, decision: choice, reviewToken, written: write, proposalId: write ? entry.proposalId ?? null : null,
      next: entry.next ?? null, claim: proposal?.claim ?? null, proposalScope: proposal?.scope ?? null }
  }
  return write ? withStoreLock(scope, apply, { cwd }) : apply()
}

export async function cmdCorrections(flags, args, cwd, readStdin) {
  const review = args.length === 1 && args[0] === 'review'
  if ((!review && (args.length || flags.write)) || Object.entries(flags).some(([key, value]) =>
    value !== undefined && value !== false && !['scope', 'json', 'write', 'locale'].includes(key))) die('Use corrections or corrections review with JSON on stdin.', 2)
  const scope = resolvedScope(flags, cwd)
  let report
  try {
    report = review ? await reviewCorrection(scope, cwd, JSON.parse(await readStdin({ maxBytes: 8192 })), { write: flags.write }) : await buildCorrections(scope, cwd)
  } catch { die('Cannot verify correction evidence, scope or review. Refresh corrections and check local storage.', 3) }
  const lines = review ? [report.written ? 'Saved' : 'Preview', report.next, report.proposalId, report.reviewToken] : [
    `Corrections (${scope}) · ${report.candidates.length} to verify · ${report.rules.length} reviewed`,
    ...report.candidates.map((c) => `${c.id}  ${c.tool}  ${c.kind}  ${c.evidence.length} sessions  ${c.fingerprints.join(' ')}`),
    ...report.rules.map((r) => `${r.id}  ${r.object}  ${r.constraint}  ${r.followup.summary.repeated}/${r.followup.summary.known} repeated`),
    ...report.warnings,
  ]
  out(report, flags.json, lines.filter(Boolean).join('\n'))
}
