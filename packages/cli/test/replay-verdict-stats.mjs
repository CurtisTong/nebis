/**
 * SPEC-23 / REPLAY-005: exit verdict statistics.
 *
 * The old "candidate sweeps, baseline does not" rule had a ~25% false-positive
 * rate under the null. The gate now requires a one-sided Fisher exact test
 * (alpha=0.05) or an explicit `min_pass_delta`; 0/3 -> 3/3 is exactly p=0.05,
 * 1/3 -> 3/3 is p=0.2 and stays out unless the card pre-registers the delta.
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { runReplay, validateReplayTask } from '../dist/replay.js'
import { checkConfigValues, classify, passesGate } from '../dist/risk.js'
import { decideReplayVerdict, exitVerdict } from '../dist/replay-stats.js'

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

function bernoulli(random, p, n) {
  return Array.from({ length: n }, () => (random() < p ? 1 : 0))
}

test('REPLAY-005: under a null p=0.8 / n=3, the old rule over-reports and the Fisher gate stays <= 5%', () => {
  const random = mulberry32(20261230)
  const trials = 20000
  let oldImproved = 0
  let gatedImproved = 0
  for (let i = 0; i < trials; i += 1) {
    const baseline = bernoulli(random, 0.8, 3)
    const candidate = bernoulli(random, 0.8, 3)
    const baselinePasses = baseline.filter((value) => value === 1).length
    const candidatePasses = candidate.filter((value) => value === 1).length
    if (exitVerdict(baselinePasses, candidatePasses, 3) === 'improved') oldImproved += 1
    const decision = decideReplayVerdict({
      scoreType: 'exit',
      baselineScores: baseline,
      candidateScores: candidate,
      runs: 3,
    })
    if (decision.verdict === 'improved' && decision.test.significant) gatedImproved += 1
  }
  const oldRate = oldImproved / trials
  const gatedRate = gatedImproved / trials
  assert.ok(oldRate > 0.15, `expected the old rule to over-report (~25%), got ${oldRate}`)
  assert.ok(gatedRate <= 0.05, `gated improved rate ${gatedRate} exceeds 5%`)
  assert.ok(gatedRate < oldRate / 10, `gated ${gatedRate} should be far below old ${oldRate}`)
})

test('REPLAY-005: a real 0/3 -> 3/3 sweep is significant; 1/3 -> 3/3 needs min_pass_delta', () => {
  const zeroToThree = decideReplayVerdict({
    scoreType: 'exit',
    baselineScores: [0, 0, 0],
    candidateScores: [1, 1, 1],
    runs: 3,
  })
  assert.equal(zeroToThree.verdict, 'improved')
  assert.equal(zeroToThree.test.kind, 'fisher')
  assert.ok(Math.abs(zeroToThree.test.pValue - 0.05) < 1e-9, `p=${zeroToThree.test.pValue}`)
  assert.equal(zeroToThree.test.significant, true)

  const oneToThree = decideReplayVerdict({
    scoreType: 'exit',
    baselineScores: [1, 0, 0],
    candidateScores: [1, 1, 1],
    runs: 3,
  })
  assert.equal(oneToThree.verdict, 'improved', 'the verdict rule still records the sweep')
  assert.ok(Math.abs(oneToThree.test.pValue - 0.2) < 1e-9, `p=${oneToThree.test.pValue}`)
  assert.equal(oneToThree.test.significant, false, 'a flaky 1/3 -> 3/3 sweep is not L2 by default')

  const preRegistered = decideReplayVerdict({
    scoreType: 'exit',
    baselineScores: [1, 0, 0],
    candidateScores: [1, 1, 1],
    runs: 3,
    minPassDelta: 0.5,
  })
  assert.equal(preRegistered.test.significant, true)
  const tooSmall = decideReplayVerdict({
    scoreType: 'exit',
    baselineScores: [1, 0, 0],
    candidateScores: [1, 1, 1],
    runs: 3,
    minPassDelta: 0.7,
  })
  assert.equal(tooSmall.test.significant, false)
})

function fixture(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'nebis-spec23-verdict-')))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const cwd = path.join(root, 'project')
  fs.mkdirSync(cwd, { recursive: true })
  fs.writeFileSync(path.join(cwd, 'before.md'), 'old body\n')
  fs.writeFileSync(path.join(cwd, 'after.md'), 'new body with MARKER\n')
  const counter = path.join(root, 'counter.txt')
  fs.writeFileSync(
    path.join(cwd, 'counter-check.cjs'),
    `const fs = require('node:fs')
const body = fs.readFileSync(process.argv[2], 'utf8')
const side = process.argv[3]
let passed = true
if (side === 'baseline') {
  let n = 0
  try { n = Number(fs.readFileSync(process.env.NEBIS_TEST_COUNTER, 'utf8')) || 0 } catch {}
  fs.writeFileSync(process.env.NEBIS_TEST_COUNTER, String(n + 1))
  passed = n === 0
} else {
  passed = body.includes('MARKER')
}
const receipt = {
  schema: '${RECEIPT}',
  evaluatorDigest: process.env.NEBIS_EVALUATOR_DIGEST,
  inputDigest: process.env.NEBIS_EVALUATOR_INPUT_DIGEST,
  total: 1,
  failed: passed ? 0 : 1,
  assertions: [{ id: 'candidate-behavior', passed }],
}
fs.writeFileSync(process.env.NEBIS_EVALUATOR_RECEIPT, JSON.stringify(receipt))
process.exit(passed ? 0 : 1)
`,
  )
  return { root, cwd, counter }
}

function card(cwd, counter, extra = {}) {
  const id = extra.id ?? 'rt-stats'
  return validateReplayTask(
    {
      id,
      target: 'stats-skill',
      runs: 3,
      score: { type: 'exit' },
      env: { NEBIS_TEST_COUNTER: counter },
      baseline: { cmd: 'node counter-check.cjs before.md baseline' },
      candidate: { cmd: 'node counter-check.cjs after.md candidate', artifact: 'after.md' },
      contract: {
        evaluatorPath: 'counter-check.cjs',
        assertions: [{ id: 'candidate-behavior', description: 'candidate passes', required: true }],
        minAssertions: 1,
        receipt: { format: RECEIPT, required: true },
      },
      ...extra,
    },
    id,
  )
}

const proposal = { scope: 'skill', action: 'add', target: 'stats-skill', replay: { candidateVerified: true } }

test('REPLAY-005: min_pass_delta is recorded and admits a pre-registered 1/3 -> 3/3; default rejects it', (t) => {
  const { cwd, counter } = fixture(t)
  // Default: Fisher p=0.2, so a first run that happens to sweep is not L2.
  fs.rmSync(counter, { force: true })
  const defaultRun = runReplay(card(cwd, counter), { cwd, config: {} })
  assert.equal(defaultRun.verdict, 'improved')
  assert.deepEqual(defaultRun.passes, { baseline: 1, candidate: 3 })
  assert.equal(defaultRun.evaluator.ok, true, JSON.stringify(defaultRun.evaluator))
  assert.equal(defaultRun.test.significant, false)
  const refused = passesGate(proposal, {}, defaultRun)
  assert.equal(refused.pass, false)
  assert.match(refused.reason, /replay-not-significant\(p=0\.2000, alpha=0\.05\)/)
  assert.equal(defaultRun.stateContaminated, false, 'the counter lives outside the workspace')

  // A first run that only looks improved is escalated, not silently low risk.
  const classified = classify(
    {
      scope: 'skill',
      action: 'add',
      target: 'stats-skill',
      confidence: 'high',
      patch: { after: '---\nname: stats-skill\ndescription: x\n---\nbody\n' },
      replay: {
        verdict: 'improved',
        candidateVerified: true,
        evaluator: defaultRun.evaluator,
        test: defaultRun.test,
        scoreSpec: defaultRun.scoreSpec,
        score: 'exit',
        stateContaminated: false,
        runs: 3,
      },
    },
    {},
    {},
  )
  assert.equal(classified.risk, 'high')
  assert.ok(
    classified.escalate.some((reason) => reason.startsWith('replay-not-significant(')),
    JSON.stringify(classified.escalate),
  )

  // The same card with a pre-registered minimum pass-rate difference is admitted.
  fs.rmSync(counter, { force: true })
  const preRegistered = runReplay(card(cwd, counter, { id: 'rt-stats-min', min_pass_delta: 0.5 }), { cwd, config: {} })
  assert.equal(preRegistered.minPassDelta, 0.5)
  assert.equal(preRegistered.test.significant, true)
  assert.equal(preRegistered.verdict, 'improved')
  assert.equal(passesGate(proposal, {}, preRegistered).pass, true)

  // The threshold can also come from operator config, recorded on the run.
  fs.rmSync(counter, { force: true })
  const configured = runReplay(card(cwd, counter, { id: 'rt-stats-cfg' }), {
    cwd,
    config: { REPLAY_MIN_PASS_DELTA: 0.5 },
  })
  assert.equal(configured.minPassDelta, 0.5)
  assert.equal(configured.test.significant, true)
  assert.equal(passesGate(proposal, {}, configured).pass, true)
})

test('REPLAY-005: replay statistics settings are validated and cannot relax the default gate', () => {
  assert.equal(checkConfigValues({ REPLAY_ALPHA: 0.05 }).length, 0)
  assert.equal(checkConfigValues({ REPLAY_ALPHA: 0.01 }).length, 0)
  assert.equal(checkConfigValues({ REPLAY_ALPHA: 0.9 })[0].key, 'REPLAY_ALPHA')
  assert.equal(checkConfigValues({ REPLAY_ALPHA: 0 })[0].key, 'REPLAY_ALPHA')
  assert.equal(checkConfigValues({ REPLAY_ORDER_SEED: 'seed-1' }).length, 0)
  assert.equal(checkConfigValues({ REPLAY_ORDER_SEED: '' })[0].key, 'REPLAY_ORDER_SEED')
})
