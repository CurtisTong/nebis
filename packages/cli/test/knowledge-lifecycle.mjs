/**
 * P1-02: Knowledge Lifecycle end-to-end script.
 *
 * Covers Capture -> Reflect -> Propose -> Verify -> Review -> Recall plus zero
 * proposal, missing evidence, reject and rollback fallbacks in an isolated
 * temp project with its own HOME/USERPROFILE and cleared NEBIS_* / DSH env.
 *
 * The manual add/import/record entries used here are maintenance-test inputs,
 * not real host-hook E2E evidence.
 */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { discoverTestPlan } from '../../../scripts/run-tests.mjs'

const ROOT = path.resolve(fileURLToPath(new URL('../../..', import.meta.url)))
const BIN = path.join(ROOT, 'packages/cli/bin/nebis.mjs')
const readText = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8')
const readJson = (rel) => JSON.parse(readText(rel))
const hash12 = (text) => createHash('sha256').update(text).digest('hex').slice(0, 12)
const dayStamp = () => new Date().toISOString().slice(0, 10).replaceAll('-', '')

function fixture(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'nebis-lifecycle-')))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const home = path.join(root, 'home')
  const project = path.join(root, 'project')
  const binDir = path.join(root, 'bin')
  const tmp = path.join(root, 'tmp')
  for (const dir of [home, binDir, tmp, path.join(project, '.git')]) fs.mkdirSync(dir, { recursive: true })

  const wrapper = path.join(binDir, process.platform === 'win32' ? 'nebis.cmd' : 'nebis')
  fs.writeFileSync(
    wrapper,
    process.platform === 'win32'
      ? `@"${process.execPath}" "${BIN}" %*\r\n`
      : `#!/bin/sh\nexec "${process.execPath}" "${BIN}" "$@"\n`,
    { mode: 0o755 },
  )
  const env = { ...process.env }
  for (const key of Object.keys(env)) if (/^NEBIS_/.test(key)) delete env[key]
  for (const key of [
    'DSH_PROFILE_DIR', 'NEBIS_TEAM_DIR', 'NEBIS_REMOTE_DIR', 'NEBIS_REMOTE_PROVIDER',
    'REMOTE_PROVIDER', 'NODE_OPTIONS',
  ]) delete env[key]
  Object.assign(env, {
    HOME: home,
    USERPROFILE: home,
    TMPDIR: tmp,
    TMP: tmp,
    TEMP: tmp,
    PATH: [binDir, path.dirname(process.execPath), '/usr/bin', '/bin'].join(path.delimiter),
    NO_COLOR: '1',
    FORCE_COLOR: '0',
  })
  if (process.platform === 'win32') env.SystemRoot = process.env.SystemRoot

  const run = (args, opts = {}) => {
    const result = spawnSync('nebis', args, {
      cwd: opts.cwd ?? project,
      env: { ...env, ...(opts.env ?? {}) },
      input: opts.input,
      encoding: 'utf8',
      timeout: 30_000,
      shell: process.platform === 'win32',
    })
    assert.equal(
      result.status,
      opts.status ?? 0,
      `nebis ${args.join(' ')} exited ${result.status}\n${result.stdout ?? ''}\n${result.stderr ?? ''}`,
    )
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
  const init = () => {
    const result = json(['init', '--scope', 'project', '--json'])
    assert.equal(result.created, true)
  }
  const config = (values) => {
    fs.writeFileSync(path.join(project, '.nebis', 'config.json'), JSON.stringify(values))
  }
  const record = ({ session, source = 'plugin', signal = 'S1', name = 'tests_failed', refs = ['npm test'] }) => {
    const input = JSON.stringify({
      tool: 'claude-code',
      session,
      outcome: 'failed',
      signals: [{ type: signal, name, count: 1, refs }],
    })
    return json(['record', '--source', source, '--json'], { input })
  }
  const writeProposal = (name, proposal) => {
    const file = path.join(project, name)
    fs.writeFileSync(file, JSON.stringify(proposal))
    return file
  }
  const proposalList = () => json(['proposal', 'list', '--json'])
  const status = () => json(['status', '--json'])
  const ledgerEvents = () => fs.readFileSync(path.join(project, '.nebis', 'ledger.jsonl'), 'utf8')
    .trim().split('\n').filter(Boolean).map((line) => JSON.parse(line))

  return {
    root, home, project, env, run, json, init, config, record,
    writeProposal, proposalList, status, ledgerEvents,
    store: path.join(project, '.nebis'),
  }
}

test('P1-02: isolated Capture -> Reflect -> Propose -> Verify -> Review -> Recall -> rollback script', (t) => {
  const fx = fixture(t)
  fx.init()
  fx.config({ N_TASKS: 2 })
  const day = dayStamp()

  // Empty Reflect window is visible and not mistaken for an error.
  const noReflection = fx.json(['reflect', '--json'])
  assert.equal(noReflection.due, false)
  assert.equal(noReflection.reason, 'no-learnable-record')
  assert.equal(noReflection.nextCommand, null)

  // Capture: plugin and agent records, then a human add draft and import write.
  const firstRecord = fx.record({ session: 'lifecycle-s1', source: 'plugin' })
  assert.equal(firstRecord.queued, true)
  assert.equal(firstRecord.reflect, false)
  assert.equal(firstRecord.reason, 'below-threshold(1/2)')
  const secondRecord = fx.record({ session: 'lifecycle-s2', source: 'agent', signal: 'S2', name: 'correction' })
  assert.equal(secondRecord.queued, true)
  assert.equal(secondRecord.reflect, true)
  assert.match(secondRecord.batch, /^b-/)

  const afterCapture = fx.status()
  const projectScope = afterCapture.scopes.find((row) => row.scope === 'project')
  assert.equal(afterCapture.activeScope, 'project')
  assert.equal(afterCapture.lifecycle.stages.capture.recorded >= 2, true)
  assert.equal(afterCapture.lifecycle.stages.reflect.due, true)
  assert.equal(afterCapture.lifecycle.stages.reflect.batchId, secondRecord.batch)
  assert.ok(afterCapture.lifecycle.nextActions.some((item) => item.action === 'reflect' && item.stage === 'Reflect'))
  assert.equal(typeof projectScope.pendingVerification.total, 'number')

  const reviewWhileBatchOpen = fx.json(['today', '--json'])
  assert.equal(reviewWhileBatchOpen.proposals, 0)
  assert.equal(reviewWhileBatchOpen.reflection.due, true)
  assert.equal(reviewWhileBatchOpen.reflection.batchId, secondRecord.batch)
  assert.ok(reviewWhileBatchOpen.actions.some((item) => item.action === 'reflect' && item.batchId === secondRecord.batch))

  // Reflect: read the open batch.
  const compact = fx.json(['reflect', '--compact', '--json'])
  assert.equal(compact.due, true)
  assert.equal(compact.batch.id, secondRecord.batch)
  assert.match(compact.nextCommand, /^nebis propose --file /)

  const added = fx.json([
    'add', 'Always note tax on quotes',
    '--when', 'quotes', '--tags', 'pricing', '--aliases', '含税,报价',
    '--draft', '--json',
  ])
  assert.equal(added.draft, true)
  assert.equal(added.applied, false)
  const idA = added.id
  assert.match(idA, /^p-\d{8}-001$/)

  fs.writeFileSync(
    path.join(fx.project, 'notes.md'),
    '用户：内部包发布前必须运行离线测试，并记录结果。\n\n助手：好的，已在发布清单中加入离线测试步骤。\n',
  )
  const importPreview = fx.json(['import', '--file', 'notes.md', '--draft', '--json'])
  assert.equal(importPreview.write, false)
  assert.equal(importPreview.draft, true)
  assert.equal(importPreview.written, null)
  const imported = fx.json(['import', '--file', 'notes.md', '--draft', '--write', '--json'])
  assert.equal(imported.write, true)
  assert.equal(imported.source, 'human')
  assert.equal(imported.written.queue, 1)
  const idB = imported.written.proposals[0]
  assert.match(idB, /^p-\d{8}-002$/)

  // Propose: a valid evidenced proposal plus missing-evidence refusal.
  const proposalFile = fx.writeProposal('proposal-c.json', {
    id: `p-${day}-900`,
    scope: 'memory',
    action: 'add',
    target: 'memory.jsonl',
    confidence: 'high',
    claim: 'Run offline tests before publishing internal packages.',
    evidence: [{ session: 'lifecycle-s1', step: 1, signal: 'S1' }],
  })
  const proposed = fx.json(['propose', '--file', proposalFile, '--json'])
  assert.equal(proposed.storeScope, 'project')
  assert.equal(proposed.knowledgeState.state, 'Proposed')
  assert.notEqual(proposed.knowledgeState.verification.level, 'L3')
  const idC = proposed.id

  const noEvidenceFile = fx.writeProposal('proposal-no-evidence.json', {
    id: `p-${day}-901`,
    scope: 'memory',
    action: 'add',
    target: 'memory.jsonl',
    confidence: 'high',
    claim: 'Unsupported proposal.',
    evidence: [],
  })
  const noEvidence = fx.run(['propose', '--file', noEvidenceFile, '--json'], { status: 3 })
  assert.match(noEvidence.stderr, /no evidence/i)
  assert.equal(fx.proposalList().pending.some((row) => row.id === `p-${day}-901`), false)

  const listedBeforeReview = fx.proposalList()
  assert.deepEqual(listedBeforeReview.pending.map((row) => row.id).sort(), [idA, idB, idC].sort())
  assert.equal(listedBeforeReview.knowledgeStates.Proposed, 3)
  assert.equal(listedBeforeReview.pending.every((row) => row.knowledgeState.state === 'Proposed'), true)

  const statusBeforeReview = fx.status()
  assert.equal(statusBeforeReview.lifecycle.stages.verify.pending, 3)
  assert.equal(statusBeforeReview.lifecycle.stages.verify.levels.L3, 0)
  const levelTotal = Object.values(statusBeforeReview.lifecycle.stages.verify.levels).reduce((sum, n) => sum + n, 0)
  assert.equal(levelTotal, 3)

  // Close the batch with proposals filed during its life.
  const closed = fx.json(['reflect', '--done', '--json'])
  assert.equal(closed.closed, true)
  assert.equal(closed.id, secondRecord.batch)
  assert.equal(closed.reason, 'done')
  assert.equal(closed.produced, 3)
  assert.equal(closed.nextCommand, 'nebis proposal list --scope project')

  // Review: today, show with projection/verification, reject, accept.
  const today = fx.json(['today', '--json'])
  assert.equal(today.proposals, 3)
  assert.deepEqual([...today.proposalIds].sort(), [idA, idB, idC].sort())
  assert.ok(today.actions.some((item) => item.action === 'review-proposals' && item.count === 3))
  assert.equal(today.reflection.due, false)

  const shownA = fx.json(['proposal', 'show', idA, '--json'])
  assert.equal(shownA.bucket, 'pending')
  assert.equal(shownA.knowledgeState.state, 'Proposed')
  assert.ok(['L1', 'unverified'].includes(shownA.knowledgeState.verification.level))
  assert.equal(shownA.knowledgeState.verification.verified, false)
  assert.equal(shownA.knowledgeState.state, 'Proposed')
  const shownText = fx.run(['proposal', 'show', idA]).stdout
  assert.match(shownText, /knowledge state: Proposed \(verification /)

  const rejected = fx.json(['proposal', 'reject', idB, '--reason', 'duplicate guidance', '--json'])
  assert.equal(rejected.rejected, true)
  assert.equal(rejected.reason, 'duplicate guidance')
  const shownB = fx.json(['proposal', 'show', idB, '--json'])
  assert.equal(shownB.bucket, 'rejected')
  assert.equal(shownB.knowledgeState.state, 'Archived')

  // Verify L1 structural status: observed evidence exists, but no execution check ran.
  const shownC = fx.json(['proposal', 'show', idC, '--json'])
  assert.equal(shownC.verificationStatus.status, 'unverified-evidence-only')
  assert.equal(shownC.verificationStatus.level, 'structural')
  assert.equal(shownC.knowledgeState.verification.level, 'L1')
  assert.equal(shownC.knowledgeState.verification.verified, false)
  assert.doesNotMatch(JSON.stringify(shownC), /"level":"L3"|"verified-effect"/)

  const acceptedA = fx.json(['proposal', 'accept', idA, '--json'])
  assert.equal(acceptedA.applied, true)
  const acceptedC = fx.json(['proposal', 'accept', idC, '--json'])
  assert.equal(acceptedC.applied, true)
  const listedAfterAccept = fx.proposalList()
  assert.equal(listedAfterAccept.pending.length, 0)
  assert.deepEqual(listedAfterAccept.merged.map((row) => row.id).sort(), [idA, idC].sort())
  assert.equal(listedAfterAccept.rejected.some((row) => row.id === idB), true)
  assert.equal(listedAfterAccept.knowledgeStates.Active, 2)
  assert.equal(listedAfterAccept.merged.every((row) => row.knowledgeState.state === 'Active'), true)

  // Export and Recall: host-visible file + SPEC-18 contract + SPEC-19 projection.
  const exportPreview = fx.json(['export', '--json'])
  assert.equal(exportPreview.dryRun, true)
  const exported = fx.json(['export', '--write', '--json'])
  assert.equal(exported.dryRun, false)
  assert.equal(exported.memory.entries, 2)
  const memoryLink = path.join(fx.project, '.agents/skills/nebis-memory')
  assert.ok(fs.lstatSync(memoryLink).isSymbolicLink())
  const memorySkill = fs.readFileSync(path.join(memoryLink, 'SKILL.md'), 'utf8')
  assert.ok(memorySkill.includes('Always note tax on quotes'))
  assert.ok(memorySkill.includes('Run offline tests before publishing internal packages.'))

  const recalledA = fx.json(['recall', 'Always note tax on quotes', '--json'])
  assert.equal(recalledA.contract.name, 'nebis.recall')
  assert.equal(recalledA.contract.version, 1)
  assert.equal(recalledA.contract.mode, 'search')
  const hitA = recalledA.hits.find((row) => row.details?.content?.text === 'Always note tax on quotes')
  assert.ok(hitA, JSON.stringify(recalledA.hits))
  assert.equal(hitA.details.lifecycle.state, 'active')
  assert.equal(hitA.details.lifecycle.projectedState, 'Active')
  assert.equal(hitA.details.provenance.review.proposalId, idA)
  assert.equal(hitA.details.provenance.review.status, 'merged')

  const recalledC = fx.json(['recall', 'offline tests internal packages', '--json'])
  assert.ok(recalledC.hits.some((row) => row.details?.content?.text === 'Run offline tests before publishing internal packages.'))
  assert.equal(recalledC.hits.find((row) => row.details?.content?.text === 'Run offline tests before publishing internal packages.').details.lifecycle.projectedState, 'Active')

  const previewBefore = fs.existsSync(path.join(fx.store, 'stats/recalls'))
    ? fs.readdirSync(path.join(fx.store, 'stats/recalls')).join(',') : null
  const preview = fx.json(['recall', '--preview', '--task-type', 'simple-qa', '--json', 'pricing tax quotes'])
  assert.equal(preview.contract.mode, 'preview')
  assert.equal(preview.decision.action, 'inject')
  const selectedA = preview.selected.find((row) => row.details?.content?.text === 'Always note tax on quotes')
  assert.ok(selectedA, JSON.stringify(preview.selected))
  assert.equal(selectedA.details.lifecycle.projectedState, 'Active')
  assert.equal(selectedA.details.provenance.review.proposalId, idA)
  const previewAfter = fs.existsSync(path.join(fx.store, 'stats/recalls'))
    ? fs.readdirSync(path.join(fx.store, 'stats/recalls')).join(',') : null
  assert.equal(previewAfter, previewBefore)

  // Rollback path: proposal rollback revokes C and refreshes the exported memory skill.
  const rolledC = fx.json(['proposal', 'rollback', idC, '--json'])
  assert.equal(rolledC.rolledBack, true)
  const shownCRolled = fx.json(['proposal', 'show', idC, '--json'])
  assert.equal(shownCRolled.bucket, 'rolled_back')
  assert.equal(shownCRolled.knowledgeState.state, 'Revoked')
  const statusAfterRollback = fx.status()
  const projectAfterRollback = statusAfterRollback.scopes.find((row) => row.scope === 'project')
  // One active memory rule plus the exported nebis-memory skill remain active.
  assert.equal(projectAfterRollback.knowledgeStates.Active, 2)
  assert.equal(projectAfterRollback.knowledgeStates.Revoked, 1)
  assert.equal(projectAfterRollback.memoryLifecycle.rolledBack, 1)
  const recalledAfterRollback = fx.json(['recall', 'offline tests internal packages', '--json'])
  assert.equal(
    recalledAfterRollback.hits.some((row) => row.details?.content?.text === 'Run offline tests before publishing internal packages.'),
    false,
  )
  assert.ok(fs.readFileSync(path.join(memoryLink, 'SKILL.md'), 'utf8').includes('Always note tax on quotes'))
  assert.ok(!fs.readFileSync(path.join(memoryLink, 'SKILL.md'), 'utf8').includes('Run offline tests before publishing internal packages.'))
  const repeatedRollback = fx.run(['proposal', 'rollback', idC, '--json'], { status: 4 })
  assert.equal(repeatedRollback.status, 4)

  // Audit rollback path: age A, then audit --rollback revokes it with ledger/state consistency.
  const mergedA = path.join(fx.store, 'proposals/merged', `${idA}.json`)
  const proposalA = JSON.parse(fs.readFileSync(mergedA, 'utf8'))
  proposalA.appliedAt = new Date(Date.now() - 10 * 86400000).toISOString()
  fs.writeFileSync(mergedA, JSON.stringify(proposalA))
  const auditBefore = fx.json(['audit', '--json'])
  assert.equal(auditBefore.rows.find((row) => row.id === idA)?.stale, true)
  const auditRollback = fx.json(['audit', '--rollback', '--json'])
  assert.equal(auditRollback.rows.find((row) => row.id === idA)?.rolledBack, true)
  const shownAfterAudit = fx.json(['proposal', 'show', idA, '--json'])
  assert.equal(shownAfterAudit.bucket, 'rolled_back')
  assert.equal(shownAfterAudit.knowledgeState.state, 'Revoked')
  const memoryRows = fs.readFileSync(path.join(fx.store, 'memory.jsonl'), 'utf8').trim().split('\n').map((line) => JSON.parse(line))
  assert.deepEqual(memoryRows.map((row) => row.status).sort(), ['rolled_back', 'rolled_back'])
  const statusAfterAudit = fx.status()
  const projectAfterAudit = statusAfterAudit.scopes.find((row) => row.scope === 'project')
  assert.equal(projectAfterAudit.memoryLifecycle.rolledBack, 2)
  assert.equal(projectAfterAudit.knowledgeStates.Revoked, 2)
  assert.equal(projectAfterAudit.knowledgeStates.Active, 0)
  const events = fx.ledgerEvents()
  assert.ok(events.some((event) => event.event === 'proposal:rejected' && event.id === idB))
  assert.ok(events.some((event) => event.event === 'proposal:merged' && event.id === idA))
  assert.ok(events.some((event) => event.event === 'proposal:rolled_back' && event.id === idC))
  assert.ok(events.some((event) => event.event === 'proposal:rolled_back' && event.id === idA))
  assert.ok(events.some((event) => event.event === 'memory:rollback'))
})

test('P1-02: zero-proposal close, batch cancel and missing-evidence refusal stay auditable', (t) => {
  const fx = fixture(t)
  fx.init()
  fx.config({ N_TASKS: 1 })

  const emptyReflect = fx.json(['reflect', '--json'])
  assert.equal(emptyReflect.due, false)
  assert.equal(emptyReflect.reason, 'no-learnable-record')

  const recordOne = fx.record({ session: 'zero-s1' })
  assert.equal(recordOne.reflect, true)
  const closedEmpty = fx.json(['reflect', '--done', '--json'])
  assert.equal(closedEmpty.closed, true)
  assert.equal(closedEmpty.reason, 'done')
  assert.equal(closedEmpty.produced, 0)
  assert.match(closedEmpty.nextCommand, /^nebis add /)
  assert.equal(fx.status().reflectionDue, false)
  assert.equal(fx.status().lifecycle.nextActions.some((item) => item.action === 'reflect'), false)

  const recordTwo = fx.record({ session: 'zero-s2' })
  assert.equal(recordTwo.reflect, true)
  const cancelled = fx.json(['reflect', '--cancel', '--json'])
  assert.equal(cancelled.closed, true)
  assert.equal(cancelled.reason, 'cancelled')
  assert.equal(cancelled.produced, 0)
  assert.equal(cancelled.nextCommand, null)
  assert.equal(fx.status().reflectionDue, false)

  const day = dayStamp()
  const file = fx.writeProposal('proposal-no-evidence.json', {
    id: `p-${day}-910`,
    scope: 'memory',
    action: 'add',
    target: 'memory.jsonl',
    confidence: 'high',
    claim: 'No evidence proposal.',
    evidence: [],
  })
  const refused = fx.run(['propose', '--file', file, '--json'], { status: 3 })
  assert.match(refused.stderr, /no evidence/i)
  assert.equal(fx.proposalList().pending.length, 0)
  assert.equal(fs.existsSync(path.join(fx.store, 'proposals/pending', `p-${day}-910.json`)), false)
})

test('P1-02: L2 behavior verification projects consistently and never becomes a fake L3 claim', (t) => {
  const fx = fixture(t)
  fx.init()
  // SPEC-23: this fixture predates the Evaluator Contract; opt into the
  // explicit legacy evaluator mode so the L2 lifecycle projection is still
  // exercised end to end (the contract path is covered by replay-evaluator-contract).
  fx.config({ REPLAY_ALLOW_LEGACY_EVALUATOR: true })

  const body = '---\nname: l2-skill\ndescription: replay verified skill\n---\n\nRun the offline check first.\n'
  fs.mkdirSync(path.join(fx.store, 'replay/candidates'), { recursive: true })
  fs.mkdirSync(path.join(fx.store, 'replay/tasks'), { recursive: true })
  fs.writeFileSync(path.join(fx.store, 'replay/candidates/l2-skill.md'), body)
  // The counter lives outside the workspace: a legacy card may still be L2, but
  // a baseline that writes into the shared workspace is state-contaminated and
  // refused even in legacy mode.
  const counter = path.join(fx.root, 'l2-counter.txt')
  fs.writeFileSync(
    path.join(fx.store, 'replay/tasks/rt-l2.json'),
    JSON.stringify({
      id: 'rt-l2',
      target: 'l2-skill',
      runs: 3,
      score: { type: 'exit', expect: 0 },
      env: { NEBIS_TEST_COUNTER: counter },
      baseline: {
        cmd: `node -e "const fs=require('node:fs');let n=0;try{n=Number(fs.readFileSync(process.env.NEBIS_TEST_COUNTER,'utf8'))||0}catch{};fs.writeFileSync(process.env.NEBIS_TEST_COUNTER,String(n+1));process.exit(n===0?0:1)"`,
      },
      candidate: { cmd: 'exit 0', artifact: '.nebis/replay/candidates/l2-skill.md' },
    }),
  )
  fx.record({ session: 'replay-s1' })
  const replayRun = fx.json(['replay', 'run', 'rt-l2', '--runs', '3', '--json', '--allow-unsafe-local'])
  assert.equal(replayRun.verdict, 'improved')
  assert.equal(replayRun.candidateHash, hash12(body))
  assert.equal(replayRun.verification.level, 'L2')
  assert.equal(replayRun.verification.evidence.runId, replayRun.id)
  assert.equal(replayRun.verification.evidence.taskId, 'rt-l2')
  assert.equal(replayRun.verification.evidence.verdict, 'improved')
  assert.equal(replayRun.verification.evidence.candidateHash, replayRun.candidateHash)
  assert.equal(replayRun.verification.evidence.taskHash, replayRun.taskHash)
  const storedReplayRun = JSON.parse(
    fs.readFileSync(path.join(fx.store, 'replay', 'runs', `${replayRun.id}.json`), 'utf8'),
  )
  assert.equal(Object.hasOwn(storedReplayRun, 'verification'), false)

  const day = dayStamp()
  const proposalFile = fx.writeProposal('proposal-l2.json', {
    id: `p-${day}-920`,
    scope: 'skill',
    action: 'add',
    target: 'l2-skill',
    confidence: 'high',
    claim: 'Follow replay-checked offline procedure.',
    evidence: [{ session: 'replay-s1', step: 1, signal: 'S1' }],
    replay: { runId: replayRun.id },
    patch: { after: body },
  })
  const proposed = fx.json(['propose', '--file', proposalFile, '--json'])
  assert.equal(proposed.knowledgeState.state, 'Proposed')
  assert.equal(proposed.knowledgeState.verification.level, 'L2')
  assert.equal(proposed.knowledgeState.verification.verified, true)
  assert.equal(proposed.knowledgeState.verification.evidence.kind, 'replay')
  assert.equal(proposed.knowledgeState.verification.evidence.runId, replayRun.id)

  const shown = fx.json(['proposal', 'show', proposed.id, '--json'])
  assert.equal(shown.verificationStatus.status, 'verified-replay')
  assert.equal(shown.verificationStatus.level, 'behavioral')
  assert.equal(shown.verificationStatus.verificationLevel, 'L2')
  assert.equal(shown.verificationStatus.verified, true)
  assert.equal(shown.verificationStatus.evidence.kind, 'replay')
  assert.equal(shown.verificationStatus.evidence.runId, replayRun.id)
  assert.match(shown.verificationStatus.boundary, /not general effect proof/)
  assert.equal(shown.knowledgeState.verification.level, 'L2')
  assert.equal(shown.knowledgeState.verification.verified, true)
  assert.equal(shown.knowledgeState.verification.evidence.kind, 'replay')
  assert.doesNotMatch(JSON.stringify(shown), /"level":"L3"|"verified-effect"/)
  assert.match(fx.run(['proposal', 'show', proposed.id]).stdout, /verification L2 \(verified\)/)

  const accepted = fx.json(['proposal', 'accept', proposed.id, '--json'])
  assert.equal(accepted.applied, true)
  const knowledge = fx.json(['knowledge', '--json'])
  const version = knowledge.versions.find((row) => row.knowledgeId === `skill:l2-skill@${hash12(body)}`)
  assert.ok(version, JSON.stringify(knowledge.versions.map((row) => row.knowledgeId)))
  assert.equal(version.knowledgeState.state, 'Active')
  assert.equal(version.knowledgeState.verification.level, 'L2')
  assert.equal(version.knowledgeState.verification.verified, true)
  assert.equal(version.knowledgeState.verification.evidence.kind, 'replay')
  assert.equal(version.knowledgeState.verification.evidence.runId, replayRun.id)
  assert.doesNotMatch(JSON.stringify(version), /"level":"L3"|"verified-effect"/)

  const recall = fx.json(['recall', 'replay-checked offline procedure', '--json'])
  const hit = recall.hits.find((row) => row.kind === 'skill' && row.id === 'l2-skill')
  assert.ok(hit, JSON.stringify(recall.hits))
  assert.equal(hit.details.lifecycle.projectedState, 'Active')
})

test('P1-02: plan, guides, README and docs index record the lifecycle closure and its evidence boundary', () => {
  const plan = readText('docs/plan-2026-12-26-product-capability-remediation.zh-CN.md')
  assert.match(plan, /\| P1-02 Knowledge Lifecycle 闭环补全 \| 已完成（2026-12-27/)
  assert.match(plan, /P1-02 完成/)
  assert.match(plan, /维护者.*隔离.*测试|隔离.*维护者.*测试/)
  assert.match(plan, /不是真实宿主 E2E|不把.*测试.*说成真实宿主/)
  const guide = readText('docs/guides/first-value.zh-CN.md')
  for (const needle of ['Reflect', 'Verify', 'rollback', 'knowledge-lifecycle.mjs', 'status --json', 'lifecycle']) {
    assert.ok(guide.includes(needle), `first-value guide is missing ${needle}`)
  }
  assert.ok(readText('docs/README.md').includes('guides/first-value.zh-CN.md'))
  const limitations = readText('docs/product/known-limitations.zh-CN.md')
  assert.match(limitations, /P1-01\/P1-02/)
  assert.ok(!limitations.includes('统一状态投影、跨状态自动转换、冲突/重复知识自动修复、效果验证分级（L1/L2/L3）与用户反馈闭环属于后续 P1/Spec 范围，未在当前版本承诺'))
  for (const file of ['README.md', 'README.zh-CN.md']) {
    const text = readText(file)
    assert.ok(text.includes('knowledgeState'), `${file} documents knowledgeState`)
    assert.ok(text.includes('lifecycle'), `${file} documents lifecycle stage visibility`)
  }
  assert.ok(
    readJson('package.json').scripts.test.includes('scripts/run-tests.mjs') &&
      discoverTestPlan().files.includes('packages/cli/test/knowledge-lifecycle.mjs'),
  )
})

test('audit --rollback forwards --reason to proposal rollbacks and standalone memory retirements', (t) => {
  const fx = fixture(t)
  fx.init()

  // Without --rollback, --reason must be rejected by flag validation.
  const withoutRollback = fx.run(['audit', '--reason', 'should-fail', '--json'], { status: 2 })
  assert.match(withoutRollback.stderr, /--reason is only for proposal, audit --rollback or knowledge govern/)

  // Create one merged proposal and one standalone memory entry, then age both past T+7.
  fx.record({ session: 'audit-reason-s1' })
  const day = dayStamp()
  const proposalId = `p-${day}-701`
  const file = fx.writeProposal('audit-reason-proposal.json', {
    id: proposalId,
    scope: 'memory',
    action: 'add',
    target: 'memory.jsonl',
    confidence: 'high',
    claim: 'Always check audit reason propagation.',
    evidence: [{ session: 'audit-reason-s1', step: 1, signal: 'S1' }],
  })
  fx.json(['propose', '--file', file, '--json'])
  fx.json(['proposal', 'accept', proposalId, '--json'])

  const mergedPath = path.join(fx.store, 'proposals/merged', `${proposalId}.json`)
  const merged = JSON.parse(fs.readFileSync(mergedPath, 'utf8'))
  const oldTs = new Date(Date.now() - 10 * 86400000).toISOString()
  merged.appliedAt = oldTs
  fs.writeFileSync(mergedPath, JSON.stringify(merged))

  const standaloneId = 'm-audit-reason-standalone'
  const memoryPath = path.join(fx.store, 'memory.jsonl')
  fs.appendFileSync(
    memoryPath,
    `${JSON.stringify({
      id: standaloneId,
      ts: oldTs,
      status: 'merged',
      claim: 'Standalone rule retired with custom audit reason.',
      confidence: 'high',
      source: 'human',
    })}\n`,
  )

  const customReason = 'quarterly-cleanup: unused after 10d'
  const result = fx.json(['audit', '--rollback', '--reason', customReason, '--json'])
  assert.equal(result.rows.find((row) => row.id === proposalId)?.rolledBack, true)
  assert.equal(result.rows.find((row) => row.id === standaloneId)?.retired, true)

  const rolledBackProposal = JSON.parse(
    fs.readFileSync(path.join(fx.store, 'proposals/rolled_back', `${proposalId}.json`), 'utf8'),
  )
  assert.equal(rolledBackProposal.reason, customReason)

  const memoryRows = fs.readFileSync(memoryPath, 'utf8').trim().split('\n').map((line) => JSON.parse(line))
  const retiredStandalone = memoryRows.find((row) => row.id === standaloneId)
  assert.equal(retiredStandalone?.status, 'retired')
  assert.equal(retiredStandalone?.retiredReason, customReason)

  const events = fx.ledgerEvents()
  assert.ok(
    events.some((event) => event.event === 'proposal:rolled_back' && event.id === proposalId && event.reason === customReason),
    'ledger proposal:rolled_back must record the --reason passed to audit --rollback',
  )
  assert.ok(
    events.some((event) => event.event === 'memory:retire' && event.id === standaloneId && event.reason === customReason),
    'ledger memory:retire must record the --reason passed to audit --rollback',
  )
})
