/**
 * SPEC-23 / REPLAY-007: small-sample and outlier handling for numeric cards.
 *
 * n=3 used to use a fixed 2×SE rule (one-sided false positive ~5.7%). The gate
 * now uses Welch's t with Welch–Satterthwaite df, records median/MAD/trimmed
 * means, flags outliers, and requires an explicit min_effect for deterministic
 * (zero-variance) improvements.
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { replayVerificationOf, runReplay, validateReplayTask } from '../dist/replay.js'
import { classify, passesGate } from '../dist/risk.js'
import { decideReplayVerdict } from '../dist/replay-stats.js'
import { initScope, writeReplayRun } from '../dist/store.js'

const RECEIPT = 'nebis-evaluator-receipt/v1'

function mulberry32(seed) {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6d2b79f5) >>> 0
    let t = state
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

function normal(random) {
  const u = Math.max(random(), 1e-12)
  const v = random()
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v)
}

test('REPLAY-007: n=3 zero-effect normal samples are called improved <= 5% of the time', () => {
  const random = mulberry32(20261230)
  const trials = 20000
  let improved = 0
  for (let i = 0; i < trials; i += 1) {
    const baseline = Array.from({ length: 3 }, () => normal(random))
    const candidate = Array.from({ length: 3 }, () => normal(random))
    const decision = decideReplayVerdict({
      scoreType: 'number',
      baselineScores: baseline,
      candidateScores: candidate,
      runs: 3,
    })
    if (decision.verdict === 'improved') improved += 1
  }
  const rate = improved / trials
  assert.ok(rate <= 0.05, `n=3 zero-effect improved rate ${rate} exceeds 5%`)
  assert.ok(rate > 0.01, `the test should still have power at the nominal alpha, got ${rate}`)
})

test('REPLAY-007: [10,10,10] vs [10,10,100] is not improved and records an outlier', () => {
  const decision = decideReplayVerdict({
    scoreType: 'number',
    baselineScores: [10, 10, 10],
    candidateScores: [10, 10, 100],
    runs: 3,
  })
  assert.equal(decision.verdict, 'tie', 'one large point must not turn the mean into a gain')
  assert.equal(decision.test.significant, false)
  assert.deepEqual(decision.outliers, { baseline: [], candidate: [100] })
  assert.ok(
    decision.warnings.some((warning) => warning.startsWith('outlier(candidate: 100)')),
    JSON.stringify(decision.warnings),
  )
  assert.equal(decision.robust.baseline.median, 10)
  assert.equal(decision.robust.baseline.mad, 0)
  assert.equal(decision.robust.candidate.median, 10)
  assert.equal(decision.robust.candidate.mad, 0)
  assert.equal(decision.robust.candidate.trimmedMean, 10)
})

test('REPLAY-007: a stable deterministic gain passes only with an explicit min_effect', () => {
  const without = decideReplayVerdict({
    scoreType: 'number',
    baselineScores: [10, 10, 10],
    candidateScores: [20, 20, 20],
    runs: 3,
  })
  assert.equal(without.verdict, 'tie', 'zero measured variance is not a measured gain')
  assert.equal(without.test.significant, false)

  const withMin = decideReplayVerdict({
    scoreType: 'number',
    baselineScores: [10, 10, 10],
    candidateScores: [20, 20, 20],
    runs: 3,
    minEffect: 5,
  })
  assert.equal(withMin.verdict, 'improved')
  assert.equal(withMin.test.kind, 'deterministic')
  assert.equal(withMin.test.significant, true)
})

function fixture(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'nebis-spec23-robust-')))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const cwd = path.join(root, 'project')
  fs.mkdirSync(cwd, { recursive: true })
  const counter = path.join(root, 'counter.txt')
  const receipt = (passed, total = 1, failed = 0) => ({
    schema: RECEIPT,
    evaluatorDigest: process.env.NEBIS_EVALUATOR_DIGEST,
    inputDigest: process.env.NEBIS_EVALUATOR_INPUT_DIGEST,
    total,
    failed,
    assertions: [{ id: 'metric-reported', passed }],
  })
  fs.writeFileSync(
    path.join(cwd, 'metric.cjs'),
    `const fs = require('node:fs')
const value = Number(process.argv[2])
const receipt = ${JSON.stringify(receipt(true))}
receipt.evaluatorDigest = process.env.NEBIS_EVALUATOR_DIGEST
receipt.inputDigest = process.env.NEBIS_EVALUATOR_INPUT_DIGEST
fs.writeFileSync(process.env.NEBIS_EVALUATOR_RECEIPT, JSON.stringify(receipt))
console.log(value)
`,
  )
  fs.writeFileSync(
    path.join(cwd, 'outlier.cjs'),
    `const fs = require('node:fs')
const side = process.argv[2]
let value = 10
if (side === 'candidate') {
  let n = 0
  try { n = Number(fs.readFileSync(process.env.NEBIS_TEST_COUNTER, 'utf8')) || 0 } catch {}
  fs.writeFileSync(process.env.NEBIS_TEST_COUNTER, String(n + 1))
  value = n === 2 ? 100 : 10
}
const receipt = {
  schema: '${RECEIPT}',
  evaluatorDigest: process.env.NEBIS_EVALUATOR_DIGEST,
  inputDigest: process.env.NEBIS_EVALUATOR_INPUT_DIGEST,
  total: 1,
  failed: 0,
  assertions: [{ id: 'metric-reported', passed: true }],
}
fs.writeFileSync(process.env.NEBIS_EVALUATOR_RECEIPT, JSON.stringify(receipt))
console.log(value)
`,
  )
  return { root, cwd, counter }
}

const CONTRACT = {
  evaluatorPath: 'metric.cjs',
  assertions: [{ id: 'metric-reported', description: 'the metric is reported', required: true }],
  minAssertions: 1,
  receipt: { format: RECEIPT, required: true },
}
const proposal = { scope: 'skill', action: 'add', target: 'metric-skill', replay: { candidateVerified: true } }

test('REPLAY-007: runReplay records outlier warnings and the gate refuses the outlier gain', (t) => {
  const { cwd, counter } = fixture(t)
  const task = validateReplayTask(
    {
      id: 'rt-outlier',
      target: 'metric-skill',
      runs: 3,
      score: { type: 'number' },
      env: { NEBIS_TEST_COUNTER: counter },
      baseline: { cmd: 'node outlier.cjs baseline' },
      candidate: { cmd: 'node outlier.cjs candidate' },
      contract: { ...CONTRACT, evaluatorPath: 'outlier.cjs' },
    },
    'rt-outlier',
  )
  const run = runReplay(task, { cwd, config: {} })
  assert.equal(run.verdict, 'tie')
  assert.deepEqual(run.outliers.candidate, [100])
  assert.ok(
    (run.warnings ?? []).some((warning) => String(warning).startsWith('outlier(candidate: 100)')),
    JSON.stringify(run.warnings),
  )
  assert.equal(run.evaluator.ok, true)
  assert.equal(passesGate(proposal, {}, run).reason, 'replay-not-improved(tie)')

  // The deterministic stable gain with min_effect passes the new gate.
  const stable = validateReplayTask(
    {
      id: 'rt-stable',
      target: 'metric-skill',
      runs: 3,
      min_effect: 5,
      score: { type: 'number' },
      baseline: { cmd: 'node metric.cjs 10' },
      candidate: { cmd: 'node metric.cjs 20' },
      contract: CONTRACT,
    },
    'rt-stable',
  )
  const stableRun = runReplay(stable, { cwd, config: {} })
  assert.equal(stableRun.verdict, 'improved')
  assert.equal(stableRun.test.kind, 'deterministic')
  assert.equal(stableRun.test.significant, true)
  assert.equal(stableRun.evaluator.ok, true)
  assert.equal(passesGate(proposal, {}, stableRun).pass, true)

  // Without min_effect the same deterministic card is a tie, not a gain.
  const noMin = validateReplayTask(
    {
      id: 'rt-stable-nomin',
      target: 'metric-skill',
      runs: 3,
      score: { type: 'number' },
      baseline: { cmd: 'node metric.cjs 10' },
      candidate: { cmd: 'node metric.cjs 20' },
      contract: CONTRACT,
    },
    'rt-stable-nomin',
  )
  const noMinRun = runReplay(noMin, { cwd, config: {} })
  assert.equal(noMinRun.verdict, 'tie')
  assert.equal(passesGate(proposal, {}, noMinRun).pass, false)
})

test('REPLAY-007/REPLAY-004: a significant gain below min_effect is not L2 in show or gate', (t) => {
  const { cwd, counter } = fixture(t)
  fs.writeFileSync(
    path.join(cwd, 'varied.cjs'),
    `const fs = require('node:fs')
const side = process.argv[2]
let n = 0
try { n = Number(fs.readFileSync(process.env.NEBIS_TEST_COUNTER, 'utf8')) || 0 } catch {}
fs.writeFileSync(process.env.NEBIS_TEST_COUNTER, String(n + 1))
const value = (side === 'baseline' ? 10 : 20) + (n % 3)
const receipt = {
  schema: '${RECEIPT}',
  evaluatorDigest: process.env.NEBIS_EVALUATOR_DIGEST,
  inputDigest: process.env.NEBIS_EVALUATOR_INPUT_DIGEST,
  total: 1,
  failed: 0,
  assertions: [{ id: 'metric-reported', passed: true }],
}
fs.writeFileSync(process.env.NEBIS_EVALUATOR_RECEIPT, JSON.stringify(receipt))
console.log(value)
`,
  )
  initScope('project', { cwd })
  const task = validateReplayTask(
    {
      id: 'rt-below-min',
      target: 'metric-skill',
      runs: 3,
      min_effect: 50,
      score: { type: 'number' },
      env: { NEBIS_TEST_COUNTER: counter },
      baseline: { cmd: 'node varied.cjs baseline' },
      candidate: { cmd: 'node varied.cjs candidate' },
      contract: { ...CONTRACT, evaluatorPath: 'varied.cjs' },
    },
    'rt-below-min',
  )
  const run = runReplay(task, { cwd, config: {} })
  assert.equal(run.verdict, 'improved')
  assert.equal(run.test.significant, true)
  assert.ok(run.delta < 50, `delta=${run.delta}`)
  const gate = passesGate(proposal, {}, run)
  assert.equal(gate.pass, false)
  assert.match(gate.reason, /below-min-effect/)

  const stored = {
    ...run,
    id: 'r-20261230-921',
    task: 'rt-below-min',
    targetHash: null,
    started: new Date().toISOString(),
    finished: new Date().toISOString(),
  }
  writeReplayRun('project', stored, { cwd })
  assert.equal(replayVerificationOf(stored).level, 'unverified')
})

test('REPLAY-007: a legacy number run below 2 SE is unverified in show and refused by the gate', (t) => {
  const { cwd } = fixture(t)
  initScope('project', { cwd })
  const run = {
    id: 'r-20261230-931',
    task: 'rt-legacy-noise',
    target: 'metric-skill',
    targetHash: null,
    verdict: 'improved',
    runs: 10,
    runsRequested: 10,
    runsOverridden: false,
    score: 'number',
    delta: 0.85,
    se: 0.5,
    sigma: 0.5,
    baseline: { mean: 1 },
    candidate: { mean: 1.85 },
    legacyEvaluatorAllowed: true,
    started: new Date().toISOString(),
    finished: new Date().toISOString(),
  }
  writeReplayRun('project', run, { cwd })
  const gate = passesGate(proposal, {}, run)
  assert.equal(gate.pass, false)
  assert.match(gate.reason, /below-noise-floor/)
  assert.equal(
    replayVerificationOf(run).level,
    'unverified',
    'legacy show must apply the same 2-SE rule the legacy gate applies',
  )

  // The legacy min_effect rule is shared by gate, show and classify too.
  const minRun = {
    ...run,
    id: 'r-20261230-932',
    minEffect: 1,
    delta: 0.4,
    se: 0.1,
    sigma: 0.1,
    baseline: { mean: 1 },
    candidate: { mean: 1.4 },
  }
  writeReplayRun('project', minRun, { cwd })
  const minGate = passesGate(proposal, {}, minRun)
  assert.equal(minGate.pass, false)
  assert.match(minGate.reason, /below-min-effect/)
  assert.equal(replayVerificationOf(minRun).level, 'unverified')
  const classified = classify(
    {
      scope: 'skill',
      action: 'add',
      target: 'metric-skill',
      confidence: 'high',
      patch: { after: '---\nname: metric-skill\ndescription: x\n---\nbody\n' },
      replay: { ...minRun, candidateVerified: true },
    },
    {},
    {},
  )
  assert.ok(
    classified.escalate.some((reason) => String(reason).startsWith('below-min-effect')),
    JSON.stringify(classified.escalate),
  )

  // A custom legacy multiplier is recorded on the run; show, gate and classify
  // all use that recorded value rather than the default 2.
  const strictRun = {
    ...run,
    id: 'r-20261230-933',
    sigmaMultiplier: 3,
    delta: 1.2,
    se: 0.5,
    sigma: 0.5,
    baseline: { mean: 1 },
    candidate: { mean: 2.2 },
  }
  writeReplayRun('project', strictRun, { cwd })
  const strictGate = passesGate(proposal, {}, strictRun)
  assert.equal(strictGate.pass, false)
  assert.match(strictGate.reason, /below-noise-floor\(delta=1\.2000, 3se=1\.5000\)/)
  assert.equal(replayVerificationOf(strictRun).level, 'unverified')
  const strictClassified = classify(
    {
      scope: 'skill',
      action: 'add',
      target: 'metric-skill',
      confidence: 'high',
      patch: { after: '---\nname: metric-skill\ndescription: x\n---\nbody\n' },
      replay: { ...strictRun, candidateVerified: true },
    },
    {},
    {},
  )
  assert.ok(
    strictClassified.escalate.some((reason) => String(reason).startsWith('below-noise-floor(')),
    JSON.stringify(strictClassified.escalate),
  )
})
