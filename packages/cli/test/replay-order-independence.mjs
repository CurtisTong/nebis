/**
 * SPEC-23 / REPLAY-006: sample order and workspace isolation.
 *
 * The runner no longer always runs baseline before candidate in one shared
 * workspace. Each pair randomly runs B→C or C→B from a recorded seed (balanced
 * across pairs), the workspace is digested before/after every sample, and a
 * shared workspace that a sample changed is marked `replay-state-contaminated`.
 * With REPLAY_SAMPLE_ISOLATION each sample runs in a fresh copy instead.
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { runReplay, validateReplayTask } from '../dist/replay.js'
import { passesGate } from '../dist/risk.js'

const RECEIPT = 'nebis-evaluator-receipt/v1'

function fixture(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'nebis-spec23-order-')))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const cwd = path.join(root, 'project')
  fs.mkdirSync(cwd, { recursive: true })
  // A checker that writes a workspace marker on the baseline side and reads it
  // on the candidate side; both sides emit a valid receipt.
  fs.writeFileSync(
    path.join(cwd, 'marker.cjs'),
    `const fs = require('node:fs')
const side = process.argv[2]
let passed = false
if (side === 'baseline') {
  fs.writeFileSync('warm', '1')
  passed = false
} else {
  passed = fs.existsSync('warm')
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
  fs.writeFileSync(
    path.join(cwd, 'pass.cjs'),
    `const fs = require('node:fs')
const side = process.argv[2]
const passed = side === 'candidate'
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
  return { root, cwd }
}

function card(cwd, { id = 'rt-order', runs = 3, seed, marker = true, extra = {} } = {}) {
  const script = marker ? 'marker.cjs' : 'pass.cjs'
  const baselineCmd = marker ? `node ${script} baseline` : `node ${script} baseline`
  const candidateCmd = marker ? `node ${script} candidate` : `node ${script} candidate`
  return validateReplayTask(
    {
      id,
      target: 'order-skill',
      runs,
      ...(seed !== undefined ? { order_seed: seed } : {}),
      score: { type: 'exit' },
      baseline: { cmd: baselineCmd },
      candidate: { cmd: candidateCmd },
      contract: {
        evaluatorPath: script,
        assertions: [{ id: 'candidate-behavior', description: 'candidate behavior', required: true }],
        minAssertions: 1,
        receipt: { format: RECEIPT, required: true },
      },
      ...extra,
    },
    id,
  )
}

const proposal = { scope: 'skill', action: 'add', target: 'order-skill', replay: { candidateVerified: true } }

function pairDirections(runOrder) {
  let baselineFirst = 0
  let candidateFirst = 0
  for (let i = 0; i + 1 < runOrder.length; i += 2) {
    if (runOrder[i] === 'baseline' && runOrder[i + 1] === 'candidate') baselineFirst += 1
    else if (runOrder[i] === 'candidate' && runOrder[i + 1] === 'baseline') candidateFirst += 1
    else assert.fail(`unpaired runOrder: ${JSON.stringify(runOrder)}`)
  }
  return { baselineFirst, candidateFirst }
}

test('REPLAY-006: a baseline that writes a marker the candidate reads is state-contaminated and rejected', (t) => {
  const { cwd } = fixture(t)
  const run = runReplay(card(cwd, { seed: 'shared-marker' }), { cwd, config: {} })
  assert.equal(run.evaluator.ok, true, JSON.stringify(run.evaluator))
  assert.equal(run.stateChanged, true)
  assert.equal(run.stateContaminated, true)
  assert.equal(run.sampleIsolation, false)
  assert.ok(
    run.workdirDigest.baseline.some((entry) => entry.changed === true && entry.isolated === false),
    JSON.stringify(run.workdirDigest),
  )
  const gate = passesGate(proposal, {}, run)
  assert.equal(gate.pass, false)
  assert.equal(gate.reason, 'replay-state-contaminated')

  // Every sample ran in an isolated copy: baseline's write stays in its copy,
  // so the candidate cannot read it and the run is not contaminated.
  fs.rmSync(path.join(cwd, 'warm'), { force: true })
  const isolated = runReplay(card(cwd, { id: 'rt-order-isolated', seed: 'shared-marker' }), {
    cwd,
    config: { REPLAY_SAMPLE_ISOLATION: true },
  })
  assert.equal(isolated.evaluator.ok, true, JSON.stringify(isolated.evaluator))
  assert.equal(isolated.sampleIsolation, true)
  assert.equal(isolated.stateChanged, true, 'the copy changed, but it was a private copy')
  assert.equal(isolated.stateContaminated, false)
  assert.deepEqual(isolated.passes, { baseline: 0, candidate: 0 })
  assert.equal(isolated.verdict, 'tie')
  assert.ok(isolated.workdirDigest.baseline.every((entry) => entry.isolated === true))
  assert.equal(passesGate(proposal, {}, isolated).reason, 'replay-not-improved(tie)')
})

test('REPLAY-006: order is balanced, seeded and reproducible; a clean result does not flip', (t) => {
  const { cwd } = fixture(t)
  const runs = 4
  const orders = new Map()
  for (const seed of ['seed-a', 'seed-b', 'seed-c', 'seed-d', 'seed-e', 'seed-f']) {
    const run = runReplay(card(cwd, { id: 'rt-order-clean', runs, seed, marker: false }), { cwd, config: {} })
    assert.equal(run.orderSeed, seed)
    assert.equal(run.runOrder.length, runs * 2)
    const directions = pairDirections(run.runOrder)
    assert.equal(directions.baselineFirst, runs / 2, `balanced BC pairs for ${seed}`)
    assert.equal(directions.candidateFirst, runs / 2, `balanced CB pairs for ${seed}`)
    assert.equal(run.verdict, 'improved', `order must not flip the result for ${seed}`)
    assert.equal(run.evaluator.ok, true)
    assert.equal(run.stateContaminated, false)
    assert.equal(passesGate(proposal, {}, run).pass, true)
    orders.set(seed, run.runOrder.join(','))
  }
  // Same seed reproduces the same order.
  const repeated = runReplay(card(cwd, { id: 'rt-order-clean', runs, seed: 'seed-a', marker: false }), {
    cwd,
    config: {},
  })
  assert.equal(repeated.runOrder.join(','), orders.get('seed-a'))
  // Different seeds are not all identical.
  assert.ok(new Set(orders.values()).size > 1, 'seeded order should vary across seeds')
})

test('REPLAY-006: an odd sample count still balances pair directions', (t) => {
  const { cwd } = fixture(t)
  for (const seed of ['odd-1', 'odd-2', 'odd-3']) {
    const run = runReplay(card(cwd, { id: 'rt-order-odd', runs: 3, seed, marker: false }), { cwd, config: {} })
    const directions = pairDirections(run.runOrder)
    assert.equal(directions.baselineFirst + directions.candidateFirst, 3)
    assert.ok(Math.abs(directions.baselineFirst - directions.candidateFirst) <= 1)
    assert.equal(run.verdict, 'improved')
    assert.equal(passesGate(proposal, {}, run).pass, true)
  }
})
