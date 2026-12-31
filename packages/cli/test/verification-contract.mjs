/**
 * N-004: Verification Contract (structural vs behavioral + fixture/evaluator hash lock).
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import { replayRunDigest, runReplay, validateReplayTask, verifyReplayContract } from '../dist/replay.js'
import { hydrateReplay, verificationStatusOf } from '../dist/proposal-validate.js'
import {
  GATE_TIERS,
  VERIFICATION_LEVELS,
  classifyEffectEvidence,
  replayVerificationOf,
  verificationLevelOf,
} from '../dist/verification-contract.js'
import { evaluateE2E } from '../../../benchmarks/eval-e2e.mjs'
import { classify, passesGate } from '../dist/risk.js'
import { initScope, layout, writeReplayRun } from '../dist/store.js'
import { sha256 } from '../dist/util.js'

// SPEC-23: synthetic replay metadata must carry the Evaluator Contract summary
// and statistical decision the real gate now requires.
const VALID_EVALUATOR = {
  contractPresent: true,
  assertions: [{ id: 'candidate-behavior', description: 'candidate behavior', required: true }],
  assertionCount: 1,
  minAssertions: 1,
  rejectEmptyAssertions: true,
  receiptRequired: true,
  legacy: false,
  legacyAllowed: false,
  evidenceLevel: 'independent',
  mode: 'independent',
  kernelExecuted: true,
  snapshotVerified: true,
  ok: true,
  reason: null,
  reasons: [],
  requiredAssertions: ['candidate-behavior'],
  failedRequired: [],
  receipts: { baseline: 3, candidate: 3, valid: 6, expected: 6 },
}
const VALID_TEST = { kind: 'fisher', alpha: 0.05, pValue: 0.05, significant: true }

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
  const behavioralProposal = {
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
      evaluator: VALID_EVALUATOR,
      test: VALID_TEST,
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
  }
  // SPEC-24: L2 needs the full run re-read; the stored replay snapshot alone is
  // not proof.
  const behavioral = verificationStatusOf(behavioralProposal, { replayRun: behavioralProposal.replay })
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
  // The sample counter lives outside the workspace: this legacy fixture must
  // not be state-contaminated (contamination is refused even in legacy mode).
  const counter = path.join(root, 'n004-counter.txt')
  fs.writeFileSync(
    evalScript,
    'import fs from "node:fs"; const f = process.env.NEBIS_TEST_COUNTER; const n = fs.existsSync(f) ? Number(fs.readFileSync(f,"utf8")) : 0; fs.writeFileSync(f, String(n+1)); console.log(process.argv[2] === "candidate" ? (((n >> 1) % 2 === 0) ? 10 : 9) : (((n >> 1) % 2 === 0) ? 2 : 1));\n',
    'utf8',
  )

  const skillBody = '---\nname: contract-skill\ndescription: contract test.\n---\n\nAlways pass.\n'
  const candFile = path.join(project, 'candidate.md')
  fs.writeFileSync(candFile, skillBody, 'utf8')

  const task = validateReplayTask(
    {
      id: 'rt-contract',
      target: 'contract-skill',
      runs: 3,
      score: { type: 'number' },
      env: { NEBIS_TEST_COUNTER: counter },
      baseline: { cmd: `node fixtures/eval.mjs baseline` },
      candidate: { cmd: `node fixtures/eval.mjs candidate`, artifact: candFile },
      contract: {
        fixturePaths: ['fixtures/case.json'],
        evaluatorPath: 'fixtures/eval.mjs',
        evaluatorVersion: '1.0.0',
      },
    },
    'rt-contract',
  )
  fs.writeFileSync(
    path.join(layout('project', { cwd: project }).replayTasks, 'rt-contract.json'),
    JSON.stringify(task, null, 2),
    'utf8',
  )

  // This N-004 fixture predates the Evaluator Contract (assertions/receipt);
  // opt into explicit legacy mode so the contract-hash tamper checks stay under
  // test. The contract/receipt path is covered by replay-evaluator-contract.
  const run = runReplay(task, { cwd: project, config: { REPLAY_ALLOW_LEGACY_EVALUATOR: true } })
  assert.equal(run.verdict, 'improved')
  assert.ok(run.contract?.fixtureHash, 'expected fixtureHash')
  assert.ok(run.contract?.evaluatorHash, 'expected evaluatorHash')
  assert.equal(run.contract.evaluatorVersion, '1.0.0')
  assert.equal(verifyReplayContract(run, task, project).ok, true)

  const saved = writeReplayRun(
    'project',
    { ...run, id: 'r-20261224-001', task: 'rt-contract', targetHash: null },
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
  assert.equal(verificationStatusOf(pClean, { replayRun: hydratedClean }).level, 'behavioral')

  // Tamper fixture after replay run -> gate and classify must fail
  fs.writeFileSync(fixtureFile, JSON.stringify({ input: 'tampered' }), 'utf8')
  const pFixtureTampered = makeProposal()
  const hydratedFix = hydrateReplay('project', pFixtureTampered, { cwd: project })
  assert.equal(pFixtureTampered.replay.contractChanged, true)
  assert.equal(pFixtureTampered.replay.contractReason, 'replay-fixture-changed')
  assert.equal(passesGate(pFixtureTampered, {}, hydratedFix).pass, false)
  assert.ok(classify(pFixtureTampered, {}, {}).escalate.includes('replay-fixture-changed'))
  assert.equal(verificationStatusOf(pFixtureTampered, { replayRun: hydratedFix }).level, 'unverified')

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

test('P1-05: L1 claims carry before-after/observed evidence and are never marked verified', () => {
  const structural = verificationStatusOf({
    scope: 'skill',
    action: 'add',
    verification: 'before-after',
    beforeAfter: { before: 'old answer', after: 'new answer' },
  })
  assert.equal(structural.level, 'structural', 'legacy level stays for compatibility')
  assert.equal(structural.verificationLevel, 'L1')
  assert.equal(structural.verified, false)
  assert.equal(structural.evidence.kind, 'before-after')
  assert.equal(structural.evidence.distinct, true)
  assert.match(structural.boundary, /not behavioral or effect proof/)
  assert.doesNotMatch(structural.boundary, /behavioral evidence/)

  const identical = verificationStatusOf({
    scope: 'skill',
    action: 'add',
    verification: 'before-after',
    beforeAfter: { before: 'same', after: 'same' },
  })
  assert.equal(identical.verificationLevel, 'L1')
  assert.equal(identical.verified, false)
  assert.equal(identical.evidence.distinct, false)

  const emptyMemory = verificationStatusOf({ scope: 'memory', action: 'add', evidence: [] })
  assert.equal(emptyMemory.status, 'unverified')
  assert.equal(emptyMemory.verificationLevel, 'unverified')
  assert.equal(emptyMemory.verified, false)
  assert.equal(emptyMemory.evidence.kind, 'none')

  const observedMemory = verificationStatusOf({
    scope: 'memory',
    action: 'add',
    evidence: [{ session: 's1', step: 1, signal: 'S1' }],
  })
  assert.equal(observedMemory.status, 'unverified-evidence-only')
  assert.equal(observedMemory.verificationLevel, 'L1')
  assert.equal(observedMemory.verified, false)
  assert.deepEqual(observedMemory.evidence, { kind: 'observed-evidence', count: 1 })

  const retire = verificationStatusOf({ scope: 'memory', action: 'retire' })
  assert.equal(retire.verificationLevel, 'not-applicable')
  assert.equal(retire.evidence.kind, 'not-applicable')
})

test('P1-05: L2 claims point at the replay run and never at an effect claim', () => {
  const body = '---\nname: check-skill\ndescription: check.\n---\n\nBody.\n'
  const l2Proposal = {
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
      candidateHash: 'candidate-hash',
      taskHash: 'task-hash',
      candidateVerified: true,
      evaluator: VALID_EVALUATOR,
      test: VALID_TEST,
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
  }
  const l2 = verificationStatusOf(l2Proposal, { replayRun: l2Proposal.replay })
  assert.equal(l2.verificationLevel, 'L2')
  assert.equal(l2.verified, true)
  assert.equal(l2.evidence.kind, 'replay')
  assert.equal(l2.evidence.runId, 'r-ok')
  assert.equal(l2.evidence.verdict, 'improved')
  assert.equal(l2.evidence.candidateHash, 'candidate-hash')
  assert.equal(l2.evidence.taskHash, 'task-hash')
  assert.match(l2.boundary, /not general effect proof/)
  assert.doesNotMatch(l2.boundary, /L3 effect evidence/)

  const overlayRun = {
    id: 'r-1',
    task: 'rt-check',
    verdict: 'improved',
    candidateHash: 'candidate-hash',
    taskHash: 'task-hash',
    runs: 3,
    score: 'exit',
    evaluator: VALID_EVALUATOR,
    test: VALID_TEST,
    evidence: { level: 'isolated' },
  }
  const overlay = replayVerificationOf({ ...overlayRun, runDigest: replayRunDigest(overlayRun) })
  assert.equal(overlay.level, 'L2')
  assert.equal(overlay.status, 'behavioral')
  assert.equal(overlay.scope, 'task-card')
  assert.equal(Object.hasOwn(overlay, 'verified'), false, 'a run is evidence, not a gate-approved claim')
  assert.deepEqual(overlay.evidence, {
    kind: 'replay-run',
    runId: 'r-1',
    taskId: 'rt-check',
    verdict: 'improved',
    candidateHash: 'candidate-hash',
    taskHash: 'task-hash',
    runs: 3,
    score: 'exit',
    isolation: 'isolated',
  })
  assert.match(overlay.label, /not L3 effect proof/)

  // A tie or regressed run did not show improved behavior, so it must not keep
  // an L2 label; the evidence pointer still reaches the recorded run.
  for (const verdict of ['tie', 'regressed']) {
    const failed = replayVerificationOf({
      id: `r-${verdict}`,
      task: 'rt-check',
      verdict,
      candidateHash: 'candidate-hash',
      taskHash: 'task-hash',
      runs: 3,
      score: 'exit',
      evidence: { level: 'isolated' },
    })
    assert.equal(failed.level, 'unverified', `${verdict} must not be L2`)
    assert.equal(failed.status, 'unverified')
    assert.equal(failed.scope, 'task-card')
    assert.equal(failed.evidence.kind, 'replay-run')
    assert.equal(failed.evidence.verdict, verdict)
    assert.equal(Object.hasOwn(failed, 'verified'), false)
  }
  assert.equal(replayVerificationOf({ id: 'r-unscored', task: 'rt-check', verdict: 'improved', baselineUnscored: true }).level, 'unverified')
  assert.equal(
    replayVerificationOf({
      id: 'r-legacy-unscored',
      task: 'rt-check',
      verdict: 'improved',
      score: 'exit',
      passes: { baseline: 0, candidate: 3 },
      baseline: { results: [{ score: 0 }, { score: 0 }, { score: 0 }] },
    }).level,
    'unverified',
  )
  assert.equal(
    replayVerificationOf({ id: 'r-legacy', task: 'rt-check', verdict: 'improved', runs: 3, score: 'exit' }).level,
    'unverified',
    'a legacy run without runDigest must not be labelled L2',
  )
})

test('P1-05: T0–T3 gate tiers stay separate from L1–L3 proof levels', () => {
  assert.equal(VERIFICATION_LEVELS.L1.name, 'structural')
  assert.equal(VERIFICATION_LEVELS.L2.name, 'behavioral')
  assert.equal(VERIFICATION_LEVELS.L3.name, 'effect')
  assert.equal(GATE_TIERS.T2.proofLevel, 'L1', 'T2 before-after is L1 material, not L2 behavior')
  assert.equal(GATE_TIERS.T3.proofLevel, 'L2', 'T3 replay is L2 behavior, not L3 effect')
  assert.notEqual(GATE_TIERS.T3.proofLevel, 'L3')
  assert.deepEqual(VERIFICATION_LEVELS.L3.gateTiers, [])
  assert.equal(verificationLevelOf('verified-replay', 'behavioral'), 'L2')
  assert.equal(verificationLevelOf('verified-effect', 'effect'), 'L3')
  assert.equal(verificationLevelOf('unverified-before-after', 'structural'), 'L1')
  assert.equal(verificationLevelOf('unverified', 'unverified'), 'unverified')
})

test('P1-05: only external, held-out, multi-run baseline/control reports are L3', () => {
  const mock = classifyEffectEvidence({
    driver: 'mock',
    causalValidity: 'mock-non-causal',
    heldOut: true,
    tasks: 10,
    runsPerTask: 3,
    off: { passRate: 0 },
    on: { passRate: 90 },
    counts: { offFailing: 30, fixedOn: 27 },
  })
  assert.equal(mock.level, 'not-claimed')
  assert.equal(mock.verified, false)
  assert.equal(mock.reason, 'mock-non-causal')
  assert.doesNotMatch(JSON.stringify(mock), /"level":"L3"/)

  const simulated = classifyEffectEvidence({
    driver: 'node driver.mjs --simulate-agent',
    causalValidity: 'external-driver',
    heldOut: true,
    tasks: 10,
    runsPerTask: 3,
    off: {},
    on: {},
    counts: {},
  })
  assert.equal(simulated.level, 'not-claimed')
  assert.equal(simulated.reason, 'mock-non-causal')

  const defaultTasks = classifyEffectEvidence({
    driver: 'node driver.mjs',
    causalValidity: 'external-driver',
    heldOut: false,
    tasks: 10,
    runsPerTask: 3,
    off: {},
    on: {},
    counts: {},
  })
  assert.equal(defaultTasks.level, 'not-claimed')
  assert.equal(defaultTasks.reason, 'tasks-not-marked-held-out')

  const tooFew = classifyEffectEvidence({
    driver: 'node driver.mjs',
    causalValidity: 'external-driver',
    heldOut: true,
    tasks: 1,
    runsPerTask: 1,
    off: {},
    on: {},
    counts: {},
  })
  assert.equal(tooFew.level, 'not-claimed')
  assert.equal(tooFew.reason, 'tasks-or-runs-insufficient')

  const effect = classifyEffectEvidence({
    driver: 'node independent-agent.mjs',
    causalValidity: 'external-driver',
    heldOut: true,
    tasks: 10,
    runsPerTask: 3,
    off: { passRate: 10 },
    on: { passRate: 90 },
    counts: { offFailing: 30, fixedOn: 27, offPassing: 0, regressedOn: 0 },
  })
  assert.equal(effect.level, 'L3')
  assert.equal(effect.status, 'verified-effect')
  assert.equal(effect.verified, true)
  assert.equal(effect.evidence.kind, 'effect-benchmark')
  assert.equal(effect.evidence.heldOut, true)
  assert.equal(effect.evidence.tasks, 10)
  assert.equal(effect.evidence.runsPerTask, 3)
  assert.match(effect.boundary, /not universal correctness/)

  // Empty stats objects are not recorded baseline/control results.
  const emptyStats = classifyEffectEvidence({
    driver: 'node driver.mjs',
    causalValidity: 'external-driver',
    heldOut: true,
    tasks: 10,
    runsPerTask: 3,
    off: {},
    on: {},
    counts: {},
  })
  assert.equal(emptyStats.level, 'not-claimed')
  assert.equal(emptyStats.reason, 'control-or-treatment-missing')
  const emptyResults = classifyEffectEvidence({
    driver: 'node driver.mjs',
    causalValidity: 'external-driver',
    heldOut: true,
    tasks: 10,
    runsPerTask: 3,
    off: { passRate: 10 },
    on: { passRate: 90 },
    counts: {},
  })
  assert.equal(emptyResults.level, 'not-claimed')
  assert.equal(emptyResults.reason, 'results-missing')
})

test('P1-05: eval-e2e mock report carries the not-claimed verification overlay', () => {
  const report = evaluateE2E({ runs: 1, driver: 'mock', limit: 1 })
  assert.equal(report.causalValidity, 'mock-non-causal')
  assert.equal(report.heldOut, false)
  assert.equal(report.verification.level, 'not-claimed')
  assert.equal(report.verification.status, 'not-claimed')
  assert.equal(report.verification.reason, 'mock-non-causal')
  assert.equal(report.verification.verified, false)
  assert.doesNotMatch(JSON.stringify(report.verification), /"level":"L3"/)
})

test('P1-05: copying the default task set to another path is not held-out', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nebis-heldout-'))
  try {
    const defaultPath = fileURLToPath(new URL('../../../benchmarks/e2e/tasks.json', import.meta.url))
    const copy = path.join(root, 'tasks.json')
    fs.copyFileSync(defaultPath, copy)
    const copied = evaluateE2E({ runs: 1, driver: 'mock', limit: 1, tasksPath: copy })
    assert.equal(copied.heldOut, false)
    assert.equal(copied.verification.level, 'not-claimed')

    const changed = JSON.parse(fs.readFileSync(defaultPath, 'utf8'))
    changed[0] = { ...changed[0], id: `${changed[0].id}-holdout` }
    fs.writeFileSync(copy, JSON.stringify(changed))
    const holdout = evaluateE2E({ runs: 1, driver: 'mock', limit: 1, tasksPath: copy })
    assert.equal(holdout.heldOut, true)
    assert.equal(holdout.verification.level, 'not-claimed')
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})
