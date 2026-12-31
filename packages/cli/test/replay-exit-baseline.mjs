/**
 * SPEC-23 / REPLAY-014: a real non-stdin 0/3 -> 3/3 exit card with a valid
 * evaluator receipt passes; spawn errors, timeouts and receipt-less baselines
 * stay `baselineUnscored` and are refused. Builtin examples and docs describe
 * the Evaluator Contract / receipt requirement.
 */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import { isBaselineUnscored } from '../dist/risk.js'
import { runReplay, validateReplayTask } from '../dist/replay.js'
import { passesGate } from '../dist/risk.js'

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..')
const BIN = path.join(REPO, 'packages', 'cli', 'bin', 'nebis.mjs')
const RECEIPT = 'nebis-evaluator-receipt/v1'

function fixture(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'nebis-spec23-exitbase-')))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const cwd = path.join(root, 'project')
  const home = path.join(root, 'home')
  fs.mkdirSync(cwd, { recursive: true })
  fs.mkdirSync(home, { recursive: true })
  fs.writeFileSync(path.join(cwd, 'before.md'), 'old body\n')
  fs.writeFileSync(path.join(cwd, 'after.md'), 'new body with MARKER\n')
  fs.writeFileSync(
    path.join(cwd, 'check.cjs'),
    `const fs = require('node:fs')
const body = fs.readFileSync(process.argv[2], 'utf8')
const passed = body.includes('MARKER')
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
  const env = { ...process.env, HOME: home, USERPROFILE: home }
  for (const key of ['DSH_PROFILE_DIR', 'NEBIS_TEAM_DIR', 'NEBIS_REMOTE_DIR', 'NEBIS_REMOTE_PROVIDER', 'REMOTE_PROVIDER']) {
    delete env[key]
  }
  return { root, cwd, home, env }
}

function card(cwd, overrides = {}) {
  const base = {
    id: 'rt-exitbase',
    target: 'exitbase-skill',
    runs: 3,
    score: { type: 'exit' },
    baseline: { cmd: 'node check.cjs before.md' },
    candidate: { cmd: 'node check.cjs after.md', artifact: 'after.md' },
    contract: {
      evaluatorPath: 'check.cjs',
      assertions: [{ id: 'candidate-behavior', description: 'candidate behavior', required: true }],
      minAssertions: 1,
      receipt: { format: RECEIPT, required: true },
    },
    ...overrides,
  }
  return validateReplayTask(base, base.id)
}

const proposal = { scope: 'skill', action: 'add', target: 'exitbase-skill', replay: { candidateVerified: true } }

test('REPLAY-014: non-stdin 0/3 -> 3/3 with a valid receipt passes (baseline was measured, not unscored)', (t) => {
  const { cwd } = fixture(t)
  const run = runReplay(card(cwd), { cwd, config: {} })
  assert.equal(run.input, undefined)
  assert.equal(run.verdict, 'improved')
  assert.deepEqual(run.passes, { baseline: 0, candidate: 3 })
  assert.equal(run.evaluator.ok, true, JSON.stringify(run.evaluator))
  assert.equal(run.baselineUnscored, undefined, JSON.stringify({ baselineUnscored: run.baselineUnscored }))
  assert.equal(isBaselineUnscored(run), false)
  assert.equal(run.test.kind, 'fisher')
  assert.equal(run.test.significant, true)
  assert.equal(passesGate(proposal, {}, run).pass, true)
})

test('REPLAY-014: no receipt, spawn error and timeout keep the baseline unscored and refused', (t) => {
  const { cwd } = fixture(t)
  // No receipt: the card runs but the baseline 0/3 cannot be called measured.
  const noReceipt = runReplay(
    card(cwd, {
      id: 'rt-no-receipt',
      baseline: { cmd: 'false' },
      candidate: { cmd: 'true', artifact: 'after.md' },
      contract: {
        assertions: [{ id: 'candidate-behavior', description: 'x', required: true }],
        minAssertions: 1,
        receipt: { format: RECEIPT, required: true },
      },
    }),
    { cwd, config: {} },
  )
  assert.equal(noReceipt.baselineUnscored, true)
  assert.equal(isBaselineUnscored(noReceipt), true)
  const noReceiptGate = passesGate(proposal, {}, noReceipt)
  assert.equal(noReceiptGate.pass, false)
  assert.match(noReceiptGate.reason, /replay-baseline-unmeasured\(0\/3 passes\)/)

  const unboundContract = {
    assertions: [{ id: 'candidate-behavior', description: 'x', required: true }],
    minAssertions: 1,
    receipt: { format: RECEIPT, required: true },
  }
  // Spawn error: the baseline cwd does not exist.
  const spawnError = runReplay(
    card(cwd, {
      id: 'rt-spawn-error',
      baseline: { cmd: 'node check.cjs before.md', cwd: 'missing-dir' },
      contract: unboundContract,
    }),
    { cwd, config: {} },
  )
  assert.equal(spawnError.baselineUnscored, true)
  assert.equal(isBaselineUnscored(spawnError), true)
  assert.ok(spawnError.baseline.results.every((entry) => Boolean(entry.runError)), JSON.stringify(spawnError.baseline.results))
  const spawnGate = passesGate(proposal, {}, spawnError)
  assert.equal(spawnGate.pass, false)
  assert.match(spawnGate.reason, /replay-command-did-not-run|replay-baseline-unmeasured/)

  // Timeout: baseline never finishes.
  const timedOut = runReplay(
    card(cwd, {
      id: 'rt-timeout',
      timeout_ms: 1000,
      baseline: { cmd: 'node -e "setTimeout(() => {}, 3000)"' },
      contract: unboundContract,
    }),
    { cwd, config: {} },
  )
  assert.equal(timedOut.baselineUnscored, true)
  assert.equal(isBaselineUnscored(timedOut), true)
  assert.equal(timedOut.runsTimedOut, 3)
  const timeoutGate = passesGate(proposal, {}, timedOut)
  assert.equal(timeoutGate.pass, false)
  assert.match(timeoutGate.reason, /replay-command-did-not-run|replay-baseline-unmeasured/)

  // artifact-stdin keeps its existing exception.
  assert.equal(isBaselineUnscored({ input: 'artifact-stdin', baseline: { results: [{ score: 0 }] } }), false)
})

test('REPLAY-014: builtin examples and docs carry the Evaluator Contract / receipt requirement', (t) => {
  const { cwd, env } = fixture(t)
  const run = (args) =>
    spawnSync(process.execPath, [BIN, ...args], { cwd, env, encoding: 'utf8', timeout: 60_000 })
  assert.equal(run(['init', '--json']).status, 0)
  const examples = run(['replay', '--examples', '--json'])
  assert.equal(examples.status, 0, examples.stderr)
  const payload = JSON.parse(examples.stdout)
  assert.equal(payload.examples.length, 3)
  const exitExample = payload.examples.find((entry) => entry.file === 'rt-example-exit.json')
  assert.ok(exitExample, JSON.stringify(payload.examples.map((entry) => entry.file)))
  assert.ok(Array.isArray(exitExample.task.contract?.assertions) && exitExample.task.contract.assertions.length >= 1)
  assert.equal(exitExample.task.contract?.receipt?.format, RECEIPT)
  const text = run(['replay', '--examples'])
  assert.equal(text.status, 0, text.stderr)
  assert.match(text.stdout, /nebis-evaluator-receipt\/v1/)
  assert.match(text.stdout, /artifact-stdin/)

  const read = (rel) => fs.readFileSync(path.join(REPO, rel), 'utf8')
  const guide = read('docs/guides/replay-and-promotion.zh-CN.md')
  for (const needle of [
    'Evaluator Contract',
    RECEIPT,
    'replay-evaluator-contract-missing',
    'replay-empty-assertions',
    'replay-evaluator-invalid',
    'replay-not-significant',
    'min_pass_delta',
    'REPLAY_SAMPLE_ISOLATION',
  ]) {
    assert.ok(guide.includes(needle), `replay guide is missing ${needle}`)
  }
  const readmeEn = read('README.md')
  const readmeZh = read('README.zh-CN.md')
  for (const [name, readme] of [['README.md', readmeEn], ['README.zh-CN.md', readmeZh]]) {
    assert.ok(/Evaluator Contract/.test(readme), `${name} mentions the Evaluator Contract`)
    assert.ok(readme.includes(RECEIPT), `${name} mentions the receipt schema`)
  }
  const limitations = read('docs/product/known-limitations.zh-CN.md')
  assert.ok(limitations.includes('Evaluator Contract'), 'known limitations mention the Evaluator Contract')
  const riskRules = read('packages/skill/skills/nebis/references/risk-rules.md')
  for (const reason of [
    'replay-evaluator-contract-missing',
    'replay-empty-assertions',
    'replay-evaluator-invalid',
    'replay-evaluator-unbound',
    'replay-not-significant',
    'replay-state-contaminated',
  ]) {
    assert.ok(riskRules.includes(reason), `risk-rules.md is missing ${reason}`)
  }
})
