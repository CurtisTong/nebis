/**
 * P1-08: feedback -> reviewable improvement items, end to end.
 *
 * Runs the documented local flows in an isolated temporary project and HOME:
 * adoption (`usage`), failures (`health`/`improve`), corrections (`corrections`)
 * and rejections (`proposal reject` / `corrections review --write` ignore).
 * The feedback mapping is read-only; it must never change knowledge, recall
 * ranking or auto-merge behaviour, and must not copy raw feedback text.
 */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { projectDigest } from '../src/exposure-key.mjs'
import { sha256 } from '../src/util.mjs'

const CLI = fileURLToPath(new URL('../bin/nebis.mjs', import.meta.url))
const BODY = '---\nname: demo\ndescription: demo skill\n---\nCheck ENOENT here.\n校验表格列名。\n'
const VERSION = sha256(BODY).slice(0, 12)

function sandbox(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'nebis-feedback-')))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const home = path.join(root, 'home')
  const cwd = path.join(root, 'repo')
  fs.mkdirSync(home)
  fs.mkdirSync(path.join(cwd, '.git'), { recursive: true })
  const env = { ...process.env, HOME: home, USERPROFILE: home }
  for (const key of ['DSH_PROFILE_DIR', 'NEBIS_TEAM_DIR', 'NEBIS_REMOTE_DIR', 'NEBIS_REMOTE_PROVIDER', 'REMOTE_PROVIDER', 'NODE_OPTIONS']) {
    delete env[key]
  }
  const store = path.join(cwd, '.nebis')
  const run = (args, opts = {}) => {
    const result = spawnSync(process.execPath, [CLI, ...args, '--scope', 'project', ...(opts.json === false ? [] : ['--json'])], {
      cwd,
      env,
      input: opts.input,
      encoding: 'utf8',
      timeout: 30_000,
    })
    assert.equal(result.status, opts.status ?? 0, `nebis ${args.join(' ')} failed\n${result.stdout}\n${result.stderr}`)
    return result
  }
  const json = (args, opts) => {
    const result = run(args, opts)
    try {
      return JSON.parse(result.stdout)
    } catch (err) {
      throw new Error(`expected JSON from nebis ${args.join(' ')}: ${err.message}\n${result.stdout}`)
    }
  }
  const snapshot = () => fs.readdirSync(store, { recursive: true }).sort().map((file) => {
    const full = path.join(store, file)
    const stat = fs.statSync(full)
    return [file, stat.isFile() ? sha256(fs.readFileSync(full)) : 'dir']
  })
  function init() {
    assert.equal(json(['init']).scope, 'project')
    fs.mkdirSync(path.join(store, 'skills', 'demo'), { recursive: true })
    fs.writeFileSync(path.join(store, 'skills', 'demo', 'SKILL.md'), BODY)
  }
  function record(session, signals, turn = 1) {
    return json(['record', '--tool', 'deepseek-harness', '--source', 'plugin'], {
      input: JSON.stringify({ session, turn_id: turn, signals }),
    })
  }
  const failure = { type: 'S1', name: 'tool_exit_nonzero', count: 1, refs: ['private-output ENOENT'] }
  const correction = (ref) => ({ type: 'S2', name: 'user_correction', count: 1, categories: { explicit: 1 }, refs: [ref] })
  const read = (session) => json(['usage', 'skill', 'demo', '--tool', 'deepseek-harness', '--source', 'plugin', '--session', session])
  function review(input, write = false) {
    const preview = json(['corrections', 'review'], { input: JSON.stringify(input) })
    if (!write) return preview
    return json(['corrections', 'review', '--write'], { input: JSON.stringify({ ...input, reviewToken: preview.reviewToken }) })
  }
  return { root, cwd, home, store, run, json, snapshot, init, record, failure, correction, read, review }
}

test('P1-08: adoption, failure, correction and rejection feedback map to traceable review items', (t) => {
  const fx = sandbox(t)
  fx.init()

  // Adoption: two recorded reads of the current skill version.
  fx.read('s1')
  fx.read('s2')
  const usage = fx.json(['usage'])
  const adoption = usage.summary.find((row) => row.kind === 'skill' && row.name === 'demo')
  assert.equal(adoption.itemId, 'adoption:project:skill:demo')
  assert.equal(adoption.feedbackKind, 'adoption')
  assert.equal(adoption.review.action, 'review-adoption')
  assert.match(adoption.review.command, /nebis knowledge/)
  assert.equal(adoption.review.trace, 'nebis trace demo --scope project')

  // Failure: S1 after the read in two distinct sessions.
  for (const session of ['s1', 's2']) fx.record(session, [fx.failure])
  const health = fx.json(['health'])
  const healthRow = health.skills.find((row) => row.name === 'demo')
  assert.equal(healthRow.itemId, 'health:project:demo')
  assert.deepEqual(healthRow.review, {
    action: 'improve',
    command: 'nebis improve --skill demo --draft --scope project',
    trace: 'nebis trace demo --scope project',
  })
  assert.equal(health.feedback.counts.adoption, 1)
  assert.equal(health.feedback.counts.failure, 1)
  const adoptionItem = health.feedback.items.find((item) => item.itemId === 'adoption:project:skill:demo')
  assert.ok(adoptionItem)
  assert.equal(adoptionItem.kind, 'adoption')
  assert.equal(adoptionItem.status, 'open')
  assert.equal(adoptionItem.target.knowledgeId, `skill:demo@${VERSION}`)
  assert.equal(adoptionItem.evidence.count, 2)
  assert.equal(adoptionItem.evidence.hostSessions, 2)
  assert.equal(adoptionItem.evidence.healthItemId, 'health:project:demo')
  const failureItem = health.feedback.items.find((item) => item.itemId === 'health:project:demo')
  assert.ok(failureItem)
  assert.equal(failureItem.kind, 'failure')
  assert.equal(failureItem.status, 'open')
  assert.equal(failureItem.evidence.failedSessions, 2)
  assert.equal(failureItem.review.command, 'nebis improve --skill demo --draft --scope project')

  const improve = fx.json(['improve', '--skill', 'demo', '--draft'])
  const s1 = improve.suggestions.find((row) => row.signal === 'S1')
  assert.ok(s1)
  assert.match(s1.itemId, new RegExp(`^improve:project:demo@${VERSION}:S1:[a-f0-9]{16}$`))
  assert.equal(s1.feedbackKind, 'failure')
  assert.equal(s1.healthItemId, 'health:project:demo')
  assert.equal(s1.review.trace, 'nebis trace demo --scope project')

  // Correction: S2 explicit in two sessions -> candidate -> reviewed proposal.
  for (const session of ['s1', 's2']) fx.record(session, [fx.correction('explicit#0123456789abcdef')], 2)
  const discovered = fx.json(['corrections'])
  assert.equal(discovered.candidates.length, 1)
  const candidate = discovered.candidates[0]
  assert.equal(candidate.itemId, `correction:project:${candidate.id}`)
  assert.equal(candidate.feedbackKind, 'correction')
  assert.equal(candidate.review.action, 'review-correction')
  assert.equal(candidate.review.command, 'nebis corrections review --scope project --json')
  assert.deepEqual(discovered.ignoredItems, [])
  const choice = {
    id: candidate.id,
    action: 'accept',
    sameScope: true,
    object: '生产配置',
    constraint: '禁止覆盖',
    text: '保留已有配置文件',
    solution: 'rule',
  }
  const saved = fx.review(choice, true)
  assert.equal(saved.written, true)
  assert.match(saved.proposalId, /^p-\d{8}-\d{3}$/)
  const proposalFile = JSON.parse(fs.readFileSync(path.join(fx.store, 'proposals', 'pending', `${saved.proposalId}.json`), 'utf8'))
  assert.deepEqual(proposalFile.feedback, {
    kind: 'correction',
    candidateId: candidate.id,
    fingerprints: candidate.fingerprints,
  })
  const afterAccept = fx.json(['corrections'])
  assert.equal(afterAccept.rules.length, 1)
  assert.equal(afterAccept.rules[0].itemId, `correction:project:${candidate.id}`)
  assert.equal(afterAccept.rules[0].proposalId, saved.proposalId)
  assert.equal(afterAccept.rules[0].review.command, `nebis proposal show ${saved.proposalId} --scope project`)
  assert.equal(afterAccept.rules[0].review.trace, `nebis trace ${saved.proposalId} --scope project`)
  const traced = fx.json(['trace', saved.proposalId])
  assert.equal(traced.found, true)
  assert.equal(traced.bucket, 'pending')

  // Rejection: reject a pending proposal, and ignore a second correction.
  const added = fx.json(['add', 'Rejected guidance', '--draft'])
  const rejected = fx.json(['proposal', 'reject', added.id, '--reason', 'duplicate guidance'])
  assert.equal(rejected.rejected, true)
  for (const session of ['s3', 's4']) fx.record(session, [fx.correction('explicit#fedcba9876543210')])
  const second = fx.json(['corrections']).candidates[0]
  assert.ok(second)
  const ignored = fx.review({ id: second.id, action: 'ignore' }, true)
  assert.equal(ignored.written, true)
  const afterIgnore = fx.json(['corrections'])
  assert.equal(afterIgnore.ignored, 1)
  assert.equal(afterIgnore.ignoredItems.length, 1)
  assert.equal(afterIgnore.ignoredItems[0].id, second.id)
  assert.equal(afterIgnore.ignoredItems[0].itemId, `rejection:project:ignore:${second.id}`)
  assert.equal(afterIgnore.ignoredItems[0].feedbackKind, 'rejection')
  assert.equal(afterIgnore.candidates.length, 0)
  assert.equal(afterIgnore.rules.length, 1)

  const final = fx.json(['health'])
  assert.deepEqual(final.feedback.counts, { adoption: 1, rejection: 2, correction: 1, failure: 1 })
  const rejectedItem = final.feedback.items.find((item) => item.itemId === `rejection:project:${added.id}`)
  assert.ok(rejectedItem)
  assert.equal(rejectedItem.kind, 'rejection')
  assert.equal(rejectedItem.status, 'settled')
  assert.equal(rejectedItem.target.proposalId, added.id)
  assert.equal(rejectedItem.target.scope, 'memory')
  assert.equal(rejectedItem.target.action, 'add')
  assert.deepEqual(rejectedItem.evidence.refusal, { code: 'manual', category: 'manual', tone: 'expected' })
  assert.equal(rejectedItem.evidence.reasonSource, 'human')
  assert.equal(rejectedItem.review.command, `nebis proposal show ${added.id} --scope project`)
  assert.equal(rejectedItem.review.trace, `nebis trace ${added.id} --scope project`)
  assert.equal(rejectedItem.review.explain, 'nebis explain manual')
  const ignoredItem = final.feedback.items.find((item) => item.itemId === `rejection:project:ignore:${second.id}`)
  assert.ok(ignoredItem)
  assert.equal(ignoredItem.kind, 'rejection')
  assert.equal(ignoredItem.status, 'settled')
  assert.deepEqual(ignoredItem.target, { correctionId: second.id, decision: 'ignore' })
  assert.equal(ignoredItem.review.command, 'nebis corrections --scope project')
  const correctionItem = final.feedback.items.find((item) => item.itemId === `correction:project:${candidate.id}`)
  assert.ok(correctionItem)
  assert.equal(correctionItem.kind, 'correction')
  assert.equal(correctionItem.status, 'reviewed')
  assert.equal(correctionItem.target.proposalId, saved.proposalId)
  assert.equal(correctionItem.evidence.solution, 'rule')
  assert.deepEqual(correctionItem.evidence.fingerprints, candidate.fingerprints)
  assert.equal(correctionItem.review.command, `nebis proposal show ${saved.proposalId} --scope project`)
  assert.equal(correctionItem.review.trace, `nebis trace ${saved.proposalId} --scope project`)
  assert.equal(correctionItem.review.recurrence, `nebis recurrence ${saved.proposalId} --scope project`)
  assert.equal(final.feedback.open.adoption, 1)
  assert.equal(final.feedback.open.failure, 1)
  assert.equal(final.feedback.open.rejection, 0)
  assert.equal(final.feedback.open.correction, 0)

  // Rejection evidence agrees with the existing report and trace commands.
  const report = fx.json(['report'])
  const manual = report.gate.rejected.byCode.find((row) => row.code === 'manual')
  assert.ok(manual)
  assert.equal(manual.category, 'manual')
  assert.equal(manual.tone, 'expected')
  const rejectionTrace = fx.json(['trace', added.id])
  assert.equal(rejectionTrace.bucket, 'rejected')
  assert.equal(rejectionTrace.refusal.code, 'manual')
  assert.equal(rejectionTrace.refusal.category, 'manual')

  // The new payload is deterministic and never copies raw feedback text.
  assert.deepEqual(fx.json(['health']).feedback, final.feedback)
  const feedbackText = JSON.stringify(final.feedback)
  for (const raw of ['s1', 's2', 's3', 's4', 'explicit#', 'private-output', 'duplicate guidance', '生产配置', '禁止覆盖', '保留已有配置文件', 'Rejected guidance', 'Check ENOENT']) {
    assert.equal(feedbackText.includes(raw), false, `feedback leaked ${raw}`)
  }

  // Read-only commands leave every store file byte-for-byte unchanged.
  const before = fx.snapshot()
  fx.json(['usage'])
  fx.json(['health'])
  fx.json(['improve', '--skill', 'demo', '--draft'])
  fx.json(['corrections'])
  fx.json(['knowledge'])
  fx.json(['today'])
  assert.deepEqual(fx.snapshot(), before)
})

test('P1-08: negative feedback does not reorder recall or auto-merge proposals', (t) => {
  const fx = sandbox(t)
  fx.init()
  const added = fx.json(['add', '对外报价必须注明含税与有效期', '--when', '对外报价或合同', '--tags', 'pricing', '--aliases', '含税,报价', '--draft'])
  assert.equal(fx.json(['proposal', 'list']).pending.length, 1)
  const accepted = fx.json(['proposal', 'accept', added.id])
  assert.equal(accepted.applied, true)
  const before = fx.json(['recall', '对外报价 含税 有效期'])
  assert.ok(before.hits.length > 0)
  assert.ok(before.hits.every((hit) => hit.details?.reason?.ranking?.source !== 'effectiveness'))

  // Record negative feedback after the merge.
  for (const session of ['n1', 'n2']) {
    fx.read(session)
    fx.record(session, [fx.failure])
  }
  for (const session of ['n1', 'n2']) fx.record(session, [fx.correction('explicit#0123456789abcdef')], 2)
  const health = fx.json(['health'])
  assert.equal(health.skills.find((row) => row.name === 'demo').priority, 'review')
  assert.ok(fx.json(['improve', '--skill', 'demo', '--draft']).suggestions.length > 0)
  fx.json(['corrections'])
  fx.json(['knowledge'])

  const after = fx.json(['recall', '对外报价 含税 有效期'])
  assert.deepEqual(
    after.hits.map((hit) => [hit.kind, hit.id, hit.details?.reason?.ranking?.source ?? null]),
    before.hits.map((hit) => [hit.kind, hit.id, hit.details?.reason?.ranking?.source ?? null]),
  )
  assert.ok(after.hits.every((hit) => hit.details?.reason?.ranking?.source !== 'effectiveness'))
  const listed = fx.json(['proposal', 'list'])
  assert.equal(listed.pending.length, 0)
  assert.equal(listed.merged.length, 1)
})

test('P1-08: unreadable history becomes feedback warnings and never breaks health', (t) => {
  const fx = sandbox(t)
  fx.init()
  fx.read('s1')
  fx.read('s2')
  for (const session of ['s1', 's2']) fx.record(session, [fx.failure])
  const stats = path.join(fx.store, 'stats')
  const rejectedDir = path.join(fx.store, 'proposals', 'rejected')
  fs.mkdirSync(stats, { recursive: true })
  fs.mkdirSync(rejectedDir, { recursive: true })
  fs.writeFileSync(path.join(stats, `corrections-${projectDigest(fx.cwd)}.json`), '{}')
  fs.writeFileSync(path.join(rejectedDir, 'p-20261228-999.json'), '{')

  const health = fx.json(['health'])
  assert.equal(health.skills[0].itemId, 'health:project:demo')
  assert.equal(health.feedback.counts.adoption, 1)
  assert.equal(health.feedback.counts.failure, 1)
  assert.ok(health.feedback.warnings.some((warning) => /correction review history/i.test(warning)))
  assert.ok(health.feedback.warnings.some((warning) => /rejected proposal/i.test(warning)))
  const text = fx.run(['health'], { json: false }).stdout
  assert.match(text, /Feedback warning/)
  for (const secret of [fx.root, fx.cwd, fx.home, 's1', 's2', 'private-output', 'Check ENOENT']) {
    assert.equal(JSON.stringify(health.feedback).includes(secret), false, `feedback leaked ${secret}`)
  }
})
