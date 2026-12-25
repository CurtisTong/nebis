/**
 * N-004: Verification Contract (structural vs behavioral + fixture/evaluator hash lock).
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { runReplay, validateReplayTask, verifyReplayContract } from '../src/replay.mjs'
import { hydrateReplay, verificationStatusOf } from '../src/proposal-validate.mjs'
import { classify, passesGate } from '../src/risk.mjs'
import { initScope, layout, writeReplayRun } from '../src/store.mjs'
import { sha256 } from '../src/util.mjs'

test('N-004: verificationStatusOf distinguishes behavioral vs structural vs unverified levels', () => {
  const structuralBeforeAfter = verificationStatusOf({
    scope: 'skill',
    action: 'add',
    verification: 'before-after',
    beforeAfter: { before: 'old answer', after: 'new answer' },
  })
  assert.equal(structuralBeforeAfter.level, 'structural')
  assert.equal(structuralBeforeAfter.verified, false)

  const unverified = verificationStatusOf({
    scope: 'skill',
    action: 'add',
  })
  assert.equal(unverified.level, 'unverified')

  const body = '---\nname: check-skill\ndescription: check.\n---\n\nBody.\n'
  const behavioral = verificationStatusOf({
    scope: 'skill',
    action: 'add',
    target: 'check-skill',
    patch: { before: null, after: body },
    replay: {
      runId: 'r-ok',
      verdict: 'improved',
      runs: 3,
      runsRequested: 3,
      runsOverridden: false,
      score: 'exit',
      delta: 1,
      sigma: 0,
      target: 'check-skill',
      candidateVerified: true,
      stale: false,
      verifiable: true,
      taskChanged: false,
      contractChanged: false,
      baselineUnscored: false,
      warnings: [],
      parseErrors: 0,
      baseline: 0,
      candidate: 1,
    },
  })
  assert.equal(behavioral.level, 'behavioral')
  assert.equal(behavioral.verified, true)
})

test('N-004: replay contract locks fixtureHash and evaluatorHash and detects post-run tampering', (t) => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'nebis-n004-')))
  const home = path.join(root, 'home')
  const project = path.join(root, 'project')
  fs.mkdirSync(home, { recursive: true })
  fs.mkdirSync(path.join(project, '.git'), { recursive: true })
  fs.mkdirSync(path.join(project, 'fixtures'), { recursive: true })
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))

  initScope('project', { cwd: project })

  const fixtureFile = path.join(project, 'fixtures', 'case.json')
  const evalScript = path.join(project, 'fixtures', 'eval.mjs')
  fs.writeFileSync(fixtureFile, JSON.stringify({ input: 'v1' }), 'utf8')
  fs.writeFileSync(
    evalScript,
    'import fs from "node:fs"; const f = "fixtures/.n"; const n = fs.existsSync(f) ? Number(fs.readFileSync(f,"utf8")) : 0; fs.writeFileSync(f, String(n+1)); console.log(process.argv[2] === "candidate" ? (((n >> 1) % 2 === 0) ? 10 : 9) : (((n >> 1) % 2 === 0) ? 2 : 1));\n',
    'utf8',
  )

  const skillBody = '---\nname: contract-skill\ndescription: contract test.\n---\n\nAlways pass.\n'
  const candFile = path.join(project, 'candidate.md')
  fs.writeFileSync(candFile, skillBody, 'utf8')

  const task = validateReplayTask(
    {
      id: 'contract-task',
      target: 'contract-skill',
      runs: 3,
      score: { type: 'number' },
      baseline: { cmd: `node fixtures/eval.mjs baseline` },
      candidate: { cmd: `node fixtures/eval.mjs candidate`, artifact: candFile },
      contract: {
        fixturePaths: ['fixtures/case.json'],
        evaluatorPath: 'fixtures/eval.mjs',
        evaluatorVersion: '1.0.0',
      },
    },
    'contract-task',
  )
  fs.writeFileSync(
    path.join(layout('project', { cwd: project }).replayTasks, 'contract-task.json'),
    JSON.stringify(task, null, 2),
    'utf8',
  )

  const run = runReplay(task, { cwd: project, config: {} })
  assert.equal(run.verdict, 'improved')
  assert.ok(run.contract?.fixtureHash, 'expected fixtureHash')
  assert.ok(run.contract?.evaluatorHash, 'expected evaluatorHash')
  assert.equal(run.contract.evaluatorVersion, '1.0.0')
  assert.equal(verifyReplayContract(run, task, project).ok, true)

  const saved = writeReplayRun(
    'project',
    { ...run, id: 'r-20261224-001', task: 'contract-task', targetHash: null },
    { cwd: project },
  )

  const makeProposal = () => ({
    id: 'p-20261224-010',
    scope: 'skill',
    action: 'add',
    target: 'contract-skill',
    claim: 'contract verified skill',
    confidence: 'high',
    patch: { before: null, after: skillBody },
    replay: { runId: 'r-20261224-001' },
    evidence: [{ session: 's1', step: 1, signal: 'S2' }],
  })

  // Clean run passes gate
  const pClean = makeProposal()
  const hydratedClean = hydrateReplay('project', pClean, { cwd: project })
  assert.equal(pClean.replay.contractChanged, false)
  assert.equal(passesGate(pClean, {}, hydratedClean).pass, true)
  assert.equal(verificationStatusOf(pClean).level, 'behavioral')

  // Tamper fixture after replay run -> gate and classify must fail
  fs.writeFileSync(fixtureFile, JSON.stringify({ input: 'tampered' }), 'utf8')
  const pFixtureTampered = makeProposal()
  const hydratedFix = hydrateReplay('project', pFixtureTampered, { cwd: project })
  assert.equal(pFixtureTampered.replay.contractChanged, true)
  assert.equal(pFixtureTampered.replay.contractReason, 'replay-fixture-changed')
  assert.equal(passesGate(pFixtureTampered, {}, hydratedFix).pass, false)
  assert.ok(classify(pFixtureTampered, {}, {}).escalate.includes('replay-fixture-changed'))
  assert.equal(verificationStatusOf(pFixtureTampered).level, 'unverified')

  // Restore fixture, tamper evaluator -> gate must fail with replay-evaluator-changed
  fs.writeFileSync(fixtureFile, JSON.stringify({ input: 'v1' }), 'utf8')
  fs.writeFileSync(evalScript, 'process.exit(0)\n', 'utf8')
  const pEvalTampered = makeProposal()
  const hydratedEval = hydrateReplay('project', pEvalTampered, { cwd: project })
  assert.equal(pEvalTampered.replay.contractChanged, true)
  assert.equal(pEvalTampered.replay.contractReason, 'replay-evaluator-changed')
  assert.equal(passesGate(pEvalTampered, {}, hydratedEval).pass, false)
})

test('N-004: evaluator hash fallback matches runtime for default exit, allow_nonzero_exit and min_effect cards', (t) => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'nebis-n004b-')))
  const home = path.join(root, 'home')
  const project = path.join(root, 'project')
  fs.mkdirSync(home, { recursive: true })
  fs.mkdirSync(path.join(project, '.git'), { recursive: true })
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  initScope('project', { cwd: project })

  const numberTask = validateReplayTask(
    {
      id: 'nonzero-task',
      target: 'contract-skill',
      runs: 3,
      score: { type: 'number', allow_nonzero_exit: true },
      min_effect: 1,
      baseline: { cmd: 'node -e "console.log(2); process.exit(1)"' },
      candidate: { cmd: 'node -e "console.log(10); process.exit(1)"' },
      contract: { evaluatorVersion: '1.0.0' },
    },
    'nonzero-task',
  )
  const numberRun = runReplay(numberTask, { cwd: project, config: {} })
  assert.ok(numberRun.contract?.evaluatorHash)
  assert.equal(verifyReplayContract(numberRun, numberTask, project).ok, true)
  assert.equal(verifyReplayContract(numberRun, null, project).ok, true, 'fallback must hash allow_nonzero_exit/min_effect identically')

  const exitTask = validateReplayTask(
    {
      id: 'exit-task',
      target: 'contract-skill',
      runs: 3,
      baseline: { cmd: 'node -e "process.exit(1)"' },
      candidate: { cmd: 'node -e "process.exit(0)"' },
      contract: { evaluatorVersion: '1.0.0' },
    },
    'exit-task',
  )
  const exitRun = runReplay(exitTask, { cwd: project, config: {} })
  assert.ok(exitRun.contract?.evaluatorHash)
  assert.equal(verifyReplayContract(exitRun, null, project).ok, true, 'default exit score must hash the same in fallback')
})
