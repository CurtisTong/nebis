/**
 * SPEC-23 / REPLAY-004: semantic scoring and the gate agree.
 *
 * Binary semantic now follows the same Fisher rule as exit; ratio semantic
 * follows the same Welch-t / deterministic-min_effect rule as number. A
 * measured 0/3 baseline with valid receipts is not "unscored", and a
 * deterministic ratio gain is admitted when the card declares min_effect.
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { replayVerificationOf, runReplay, validateReplayTask } from '../dist/replay.js'
import { passesGate } from '../dist/risk.js'
import { initScope, writeReplayRun } from '../dist/store.js'

const RECEIPT = 'nebis-evaluator-receipt/v1'

function fixture(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'nebis-spec23-semgate-')))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const cwd = path.join(root, 'project')
  fs.mkdirSync(path.join(cwd, '.git'), { recursive: true })
  initScope('project', { cwd })
  const counter = path.join(root, 'counter.txt')
  fs.writeFileSync(
    path.join(cwd, 'sem.cjs'),
    `const fs = require('node:fs')
const [side, mode] = process.argv.slice(2)
let output = 'ok'
if (side === 'baseline') {
  if (mode === 'once') {
    let n = 0
    try { n = Number(fs.readFileSync(process.env.NEBIS_TEST_COUNTER, 'utf8')) || 0 } catch {}
    fs.writeFileSync(process.env.NEBIS_TEST_COUNTER, String(n + 1))
    output = n === 0 ? 'ok' : 'bad'
  } else {
    output = 'bad'
  }
}
const passed = output === 'ok'
const receipt = {
  schema: '${RECEIPT}',
  evaluatorDigest: process.env.NEBIS_EVALUATOR_DIGEST,
  inputDigest: process.env.NEBIS_EVALUATOR_INPUT_DIGEST,
  total: 1,
  failed: passed ? 0 : 1,
  assertions: [{ id: 'binary-output', passed }],
}
fs.writeFileSync(process.env.NEBIS_EVALUATOR_RECEIPT, JSON.stringify(receipt))
console.log(output)
`,
  )
  fs.writeFileSync(
    path.join(cwd, 'ratio.cjs'),
    `const fs = require('node:fs')
const side = process.argv[2]
const output = side === 'baseline'
  ? JSON.stringify({ status: 'ok', coverage: 40, warnings: 3 })
  : JSON.stringify({ status: 'ok', coverage: 92, warnings: 0 })
const passed = side === 'candidate'
const receipt = {
  schema: '${RECEIPT}',
  evaluatorDigest: process.env.NEBIS_EVALUATOR_DIGEST,
  inputDigest: process.env.NEBIS_EVALUATOR_INPUT_DIGEST,
  total: 1,
  failed: passed ? 0 : 1,
  assertions: [{ id: 'structured-output', passed }],
}
fs.writeFileSync(process.env.NEBIS_EVALUATOR_RECEIPT, JSON.stringify(receipt))
console.log(output)
`,
  )
  return { root, cwd, counter }
}

function storeRun(cwd, run, id) {
  const stored = {
    ...run,
    id,
    task: 'rt-sem',
    target: run.target,
    targetHash: null,
    started: new Date().toISOString(),
    finished: new Date().toISOString(),
  }
  writeReplayRun('project', stored, { cwd })
  return stored
}

function binaryCard(cwd, counter, { id = 'rt-sem-binary', mode = 'never', extra = {} } = {}) {
  return validateReplayTask(
    {
      id,
      target: 'sem-skill',
      runs: 3,
      score: { type: 'semantic', mode: 'binary', must_match: ['ok'] },
      env: { NEBIS_TEST_COUNTER: counter },
      baseline: { cmd: `node sem.cjs baseline ${mode}` },
      candidate: { cmd: 'node sem.cjs candidate ok' },
      contract: {
        evaluatorPath: 'sem.cjs',
        assertions: [{ id: 'binary-output', description: 'candidate output is ok', required: true }],
        minAssertions: 1,
        receipt: { format: RECEIPT, required: true },
      },
      ...extra,
    },
    id,
  )
}

function ratioCard(cwd, { id = 'rt-sem-ratio', extra = {} } = {}) {
  return validateReplayTask(
    {
      id,
      target: 'sem-skill',
      runs: 3,
      score: {
        type: 'semantic',
        mode: 'ratio',
        json_fields: {
          status: 'ok',
          coverage: { min: 80 },
          warnings: { max: 0 },
        },
      },
      baseline: { cmd: 'node ratio.cjs baseline' },
      candidate: { cmd: 'node ratio.cjs candidate' },
      contract: {
        evaluatorPath: 'ratio.cjs',
        assertions: [{ id: 'structured-output', description: 'structured report is valid', required: true }],
        minAssertions: 1,
        receipt: { format: RECEIPT, required: true },
      },
      ...extra,
    },
    id,
  )
}

const proposal = { scope: 'skill', action: 'add', target: 'sem-skill', replay: { candidateVerified: true } }

test('REPLAY-004: binary semantic 0/3 -> 3/3 passes; a measured 0/3 baseline is not unscored', (t) => {
  const { cwd, counter } = fixture(t)
  const run = runReplay(binaryCard(cwd, counter, { mode: 'never' }), { cwd, config: {} })
  assert.equal(run.score, 'semantic')
  assert.equal(run.verdict, 'improved')
  assert.deepEqual(run.passes, { baseline: 0, candidate: 3 })
  assert.equal(run.baselineUnscored, undefined, 'valid receipts make the 0/3 baseline a measured failure')
  assert.equal(run.evaluator.ok, true, JSON.stringify(run.evaluator))
  assert.equal(run.test.kind, 'fisher')
  assert.equal(run.test.significant, true)
  assert.equal(passesGate(proposal, {}, run).pass, true)
  assert.equal(replayVerificationOf(storeRun(cwd, run, 'r-20261230-901')).level, 'L2')
})

test('REPLAY-004: binary semantic 1/3 -> 3/3 is improved; the default gate needs min_pass_delta', (t) => {
  const { cwd, counter } = fixture(t)
  const run = runReplay(binaryCard(cwd, counter, { id: 'rt-sem-once', mode: 'once' }), { cwd, config: {} })
  assert.equal(run.verdict, 'improved')
  assert.deepEqual(run.passes, { baseline: 1, candidate: 3 })
  assert.equal(run.evaluator.ok, true)
  assert.equal(run.test.significant, false)
  assert.equal(run.baselineUnscored, undefined)
  const refused = passesGate(proposal, {}, run)
  assert.equal(refused.pass, false)
  assert.match(refused.reason, /replay-not-significant\(p=0\.2000, alpha=0\.05\)/)
  assert.equal(
    replayVerificationOf(storeRun(cwd, run, 'r-20261230-902')).level,
    'unverified',
    'show must not call it L2 when the gate refuses it',
  )

  fs.rmSync(counter, { force: true })
  const preRegistered = runReplay(
    binaryCard(cwd, counter, { id: 'rt-sem-once-min', mode: 'once', extra: { min_pass_delta: 0.5 } }),
    { cwd, config: {} },
  )
  assert.equal(preRegistered.test.significant, true)
  assert.equal(preRegistered.verdict, 'improved')
  assert.equal(passesGate(proposal, {}, preRegistered).pass, true)
  assert.equal(replayVerificationOf(storeRun(cwd, preRegistered, 'r-20261230-903')).level, 'L2')
})

test('REPLAY-004: deterministic ratio 1/3 -> 3/3 passes with min_effect; without min_effect it is a tie', (t) => {
  const { cwd } = fixture(t)
  const run = runReplay(ratioCard(cwd, { extra: { min_effect: 0.3 } }), { cwd, config: {} })
  assert.equal(run.score, 'semantic')
  assert.equal(run.verdict, 'improved')
  assert.equal(run.se, 0)
  assert.ok(run.baseline.mean < 0.4, `baseline mean=${run.baseline.mean}`)
  assert.equal(run.candidate.mean, 1)
  assert.ok(run.delta > 0.6)
  assert.equal(run.evaluator.ok, true)
  assert.equal(run.test.kind, 'deterministic')
  assert.equal(run.test.significant, true)
  assert.equal(run.baselineUnscored, undefined)
  assert.equal(passesGate(proposal, {}, run).pass, true)
  assert.equal(replayVerificationOf(storeRun(cwd, run, 'r-20261230-904')).level, 'L2')

  // No declared effect size: zero measured variance is not a measured gain.
  const noMin = runReplay(ratioCard(cwd, { id: 'rt-sem-ratio-nomin' }), { cwd, config: {} })
  assert.equal(noMin.se, 0)
  assert.equal(noMin.verdict, 'tie')
  assert.equal(noMin.test.significant, false)
  assert.equal(passesGate(proposal, {}, noMin).pass, false)
  assert.equal(replayVerificationOf(storeRun(cwd, noMin, 'r-20261230-905')).level, 'unverified')
})

test('REPLAY-004/005: the gate judges a run by its recorded alpha/min_pass_delta, not live config', (t) => {
  const { cwd, counter } = fixture(t)
  const run = runReplay(binaryCard(cwd, counter, { id: 'rt-sem-live', mode: 'once' }), { cwd, config: {} })
  assert.equal(run.test.significant, false)
  // Raising alpha or adding a min_pass_delta at accept time must not turn a
  // run whose pre-registered decision was "not significant" into L2.
  const refused = passesGate(proposal, { REPLAY_ALPHA: 0.9, REPLAY_MIN_PASS_DELTA: 0.5 }, run)
  assert.equal(refused.pass, false)
  assert.match(refused.reason, /replay-not-significant\(p=0\.2000, alpha=0\.05\)/)
  assert.equal(replayVerificationOf(storeRun(cwd, run, 'r-20261230-911')).level, 'unverified')

  // A run executed under a stricter alpha stays refused even if the live config
  // later relaxes it to the default 0.05.
  fs.rmSync(counter, { force: true })
  const strict = runReplay(binaryCard(cwd, counter, { id: 'rt-sem-strict', mode: 'never' }), {
    cwd,
    config: { REPLAY_ALPHA: 0.01 },
  })
  assert.equal(strict.test.alpha, 0.01)
  assert.equal(strict.test.significant, false)
  const relaxed = passesGate(proposal, { REPLAY_ALPHA: 0.05 }, strict)
  assert.equal(relaxed.pass, false)
  assert.match(relaxed.reason, /replay-not-significant\(p=0\.0500, alpha=0\.01\)/)
  assert.equal(replayVerificationOf(storeRun(cwd, strict, 'r-20261230-912')).level, 'unverified')
})
