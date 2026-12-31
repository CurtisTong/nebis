/**
 * SPEC-23 / REPLAY-002: Evaluator Contract, assertions and receipts.
 *
 * L2 is no longer "two commands whose exit codes differ". A card must declare
 * assertions and its evaluator must return a receipt bound to the evaluator and
 * input digests. Hollow / always-zero / receipt-less checkers are rejected;
 * a real checker with `minAssertions: 1` and a receipt passes; legacy cards
 * still run but are refused at the gate unless explicitly allowed.
 */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import { ReplayError, evaluatorSummaryOf, replayVerificationOf, runReplay, validateReplayTask } from '../dist/replay.js'
import { classify, passesGate } from '../dist/risk.js'

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..')
const BIN = path.join(REPO, 'packages', 'cli', 'bin', 'nebis.mjs')
const RECEIPT = 'nebis-evaluator-receipt/v1'

function project(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'nebis-spec23-eval-')))
  const home = path.join(root, 'home')
  const cwd = path.join(root, 'project')
  fs.mkdirSync(home, { recursive: true })
  fs.mkdirSync(path.join(cwd, '.git'), { recursive: true })
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const env = { ...process.env, HOME: home, USERPROFILE: home }
  for (const key of ['DSH_PROFILE_DIR', 'NEBIS_TEAM_DIR', 'NEBIS_REMOTE_DIR', 'NEBIS_REMOTE_PROVIDER', 'REMOTE_PROVIDER']) {
    delete env[key]
  }
  const cli = (args, opts = {}) =>
    spawnSync(process.execPath, [BIN, ...args], {
      cwd,
      env,
      input: opts.input,
      encoding: 'utf8',
      timeout: 60_000,
    })
  const json = (args, opts) => {
    const result = cli(args, opts)
    assert.equal(result.status, 0, `${args.join(' ')}\n${result.stderr}\n${result.stdout}`)
    return JSON.parse(result.stdout)
  }
  return { root, home, cwd, env, cli, json }
}

function task(cwd, overrides = {}) {
  const base = {
    id: 'rt-eval',
    target: 'eval-skill',
    runs: 3,
    score: { type: 'exit' },
    baseline: { cmd: 'false' },
    candidate: { cmd: 'true', artifact: 'after.md' },
    ...overrides,
  }
  return validateReplayTask(base, base.id)
}

const proposal = { scope: 'skill', action: 'add', target: 'eval-skill', replay: { candidateVerified: true } }

const CHECKER = `const fs = require('node:fs')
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
`

// A configurable receipt emitter used to exercise one failure mode at a time.
const EMITTER = `const fs = require('node:fs')
const [mode, totalArg, failedArg, passedArg, wrongDigest, wrongInput] = process.argv.slice(2)
const total = Number(totalArg)
const failed = Number(failedArg)
const receipt = {
  schema: '${RECEIPT}',
  evaluatorDigest: wrongDigest === '1' ? '0'.repeat(64) : process.env.NEBIS_EVALUATOR_DIGEST,
  inputDigest: wrongInput === '1' ? '1'.repeat(64) : process.env.NEBIS_EVALUATOR_INPUT_DIGEST,
  total,
  failed,
  assertions: [],
}
if (mode === 'required') receipt.assertions = [{ id: 'candidate-behavior', passed: passedArg === '1' }]
if (mode === 'two') receipt.assertions = [{ id: 'candidate-behavior', passed: true }, { id: 'second', passed: true }]
if (mode === 'required-exit0') {
  receipt.failed = 1
  receipt.assertions = [{ id: 'candidate-behavior', passed: false }]
  fs.writeFileSync(process.env.NEBIS_EVALUATOR_RECEIPT, JSON.stringify(receipt))
  process.exit(0)
}
fs.writeFileSync(process.env.NEBIS_EVALUATOR_RECEIPT, JSON.stringify(receipt))
process.exit(failed > 0 ? 1 : 0)
`

const VALID_CONTRACT = {
  evaluatorPath: 'check.cjs',
  assertions: [{ id: 'candidate-behavior', description: 'The candidate satisfies the declared behavior', required: true }],
  minAssertions: 1,
  rejectEmptyAssertions: true,
  receipt: { format: RECEIPT, required: true },
}

function writeChecker(cwd) {
  fs.writeFileSync(path.join(cwd, 'check.cjs'), CHECKER)
  fs.writeFileSync(path.join(cwd, 'emit.cjs'), EMITTER)
  fs.writeFileSync(path.join(cwd, 'before.md'), 'old body\n')
  fs.writeFileSync(path.join(cwd, 'after.md'), 'new body with MARKER\n')
}

function emit(args) {
  return `node emit.cjs ${args}`
}

test('REPLAY-002: a hollow card (no assertions, no receipt) is rejected and is not L2', (t) => {
  const { cwd } = project(t)
  writeChecker(cwd)
  const hollow = validateReplayTask(
    {
      id: 'rt-hollow',
      target: 'eval-skill',
      runs: 3,
      score: { type: 'exit' },
      baseline: { cmd: "sh -c 'if [ -f warm ]; then exit 1; else touch warm; exit 0; fi'" },
      candidate: { cmd: 'true', artifact: 'after.md' },
    },
    'rt-hollow',
  )
  const run = runReplay(hollow, { cwd, config: {} })
  assert.equal(run.verdict, 'improved', 'the old exit rule still calls a 1/3 -> 3/3 sweep improved')
  assert.equal(run.evaluator.ok, false)
  assert.equal(run.evaluator.legacy, true)
  assert.equal(run.evaluator.reason, 'replay-evaluator-contract-missing')
  assert.equal(run.evaluator.legacyAllowed, false)
  const gate = passesGate(proposal, {}, run)
  assert.equal(gate.pass, false)
  assert.match(gate.reason, /replay-evaluator-contract-missing/)
  // Changing the live config at accept time does not turn a run that recorded
  // no legacy opt-in into L2 (show and accept must agree).
  const liveAllowed = passesGate(proposal, { REPLAY_ALLOW_LEGACY_EVALUATOR: true }, run)
  assert.equal(liveAllowed.pass, false)
  assert.match(liveAllowed.reason, /replay-evaluator-contract-missing/)
  assert.equal(run.stateContaminated, true, 'baseline wrote warm in the shared workspace')

  // Explicit legacy mode recorded on the run is the only way a contract-less
  // card can still be L2. A card that does not touch the shared workspace can
  // be admitted; the marker card above stays refused because its samples are
  // not independent (legacy mode does not excuse contamination).
  const counter = path.join(path.dirname(cwd), 'hollow-counter.txt')
  fs.rmSync(counter, { force: true })
  const nonStateful = task(cwd, {
    id: 'rt-hollow-legacy',
    env: { NEBIS_TEST_COUNTER: counter },
    baseline: {
      cmd: `node -e "const fs=require('node:fs');let n=0;try{n=Number(fs.readFileSync(process.env.NEBIS_TEST_COUNTER,'utf8'))||0}catch{};fs.writeFileSync(process.env.NEBIS_TEST_COUNTER,String(n+1));process.exit(n===0?0:1)"`,
    },
    candidate: { cmd: 'true', artifact: 'after.md' },
  })
  const allowed = runReplay(nonStateful, { cwd, config: { REPLAY_ALLOW_LEGACY_EVALUATOR: true } })
  assert.equal(allowed.evaluator.legacyAllowed, true)
  assert.equal(allowed.stateContaminated, false)
  assert.equal(allowed.verdict, 'improved')
  assert.equal(passesGate(proposal, {}, allowed).pass, true)

  fs.rmSync(path.join(cwd, 'warm'), { force: true })
  const contaminatedLegacy = runReplay(hollow, { cwd, config: { REPLAY_ALLOW_LEGACY_EVALUATOR: true } })
  assert.equal(contaminatedLegacy.stateContaminated, true)
  assert.equal(passesGate(proposal, {}, contaminatedLegacy).reason, 'replay-state-contaminated')

  // An explicit empty assertion list with the default rejectEmptyAssertions is
  // not legacy: it is a contract that declares nothing and is refused as such.
  const empty = task(cwd, {
    id: 'rt-empty',
    baseline: { cmd: 'node -e "process.exit(0)"' },
    candidate: { cmd: 'true', artifact: 'after.md' },
    contract: { assertions: [], rejectEmptyAssertions: true },
  })
  const emptyRun = runReplay(empty, { cwd, config: {} })
  assert.equal(emptyRun.evaluator.reason, 'replay-empty-assertions')
  assert.equal(emptyRun.evaluator.legacy, false)
  assert.equal(passesGate(proposal, {}, emptyRun).reason, 'replay-empty-assertions')

  // Explicit opt-out keeps the card runnable in legacy mode, still not L2 by default.
  const legacyEmpty = task(cwd, { id: 'rt-empty-legacy', contract: { assertions: [], rejectEmptyAssertions: false } })
  const legacyEmptyRun = runReplay(legacyEmpty, { cwd, config: {} })
  assert.equal(legacyEmptyRun.evaluator.legacy, true)
  assert.equal(legacyEmptyRun.evaluator.reason, 'replay-evaluator-contract-missing')
  assert.equal(passesGate(proposal, {}, legacyEmptyRun).pass, false)
})

test('REPLAY-002: an always-zero / always-succeeding checker without a valid receipt is replay-evaluator-invalid', (t) => {
  const { cwd } = project(t)
  writeChecker(cwd)
  const contract = {
    assertions: [{ id: 'candidate-behavior', description: 'x', required: true }],
    minAssertions: 1,
    receipt: { format: RECEIPT },
  }
  // Always exits 0 on both sides, never emits a receipt.
  const alwaysZero = task(cwd, {
    id: 'rt-always-zero',
    baseline: { cmd: 'true' },
    candidate: { cmd: 'node -e "process.exit(0)"', artifact: 'after.md' },
    contract,
  })
  const run = runReplay(alwaysZero, { cwd, config: {} })
  assert.equal(run.evaluator.ok, false)
  assert.equal(run.evaluator.legacy, false)
  assert.equal(run.evaluator.reason, 'replay-evaluator-invalid')
  assert.equal(passesGate(proposal, {}, run).reason, 'replay-evaluator-invalid')

  // A receipt that reports zero assertions is an empty evaluator.
  const zeroAssertions = task(cwd, {
    id: 'rt-zero-assertions',
    baseline: { cmd: emit('empty 0 0 0 0 0') },
    candidate: { cmd: emit('empty 0 0 0 0 0 x'), artifact: 'after.md' },
    contract,
  })
  const zeroRun = runReplay(zeroAssertions, { cwd, config: {} })
  assert.equal(zeroRun.evaluator.ok, false)
  assert.equal(zeroRun.evaluator.reason, 'replay-empty-assertions')

  // A checker that always reports a passing assertion on both sides is a tie,
  // not L2: even with an independent kernel-executed evaluator, the contract
  // proves a receipt exists, not that the behavior changed.
  const alwaysPass = task(cwd, {
    id: 'rt-always-pass',
    baseline: { cmd: emit('required 1 0 1 0 0') },
    candidate: { cmd: emit('required 1 0 1 0 0 x'), artifact: 'after.md' },
    contract: { ...contract, evaluatorPath: 'emit.cjs' },
  })
  const passRun = runReplay(alwaysPass, { cwd, config: {} })
  assert.equal(passRun.evaluator.ok, true)
  assert.equal(passRun.evaluator.evidenceLevel, 'independent')
  assert.equal(passRun.evaluator.kernelExecuted, true)
  assert.equal(passRun.verdict, 'tie')
  assert.equal(passesGate(proposal, {}, passRun).reason, 'replay-not-improved(tie)')
})

test('REPLAY-002: a real checker with assertions + receipt passes; required/min/digest failures are named', (t) => {
  const { cwd } = project(t)
  writeChecker(cwd)
  const good = task(cwd, {
    id: 'rt-real',
    baseline: { cmd: 'node check.cjs before.md' },
    candidate: { cmd: 'node check.cjs after.md', artifact: 'after.md' },
    contract: VALID_CONTRACT,
  })
  const run = runReplay(good, { cwd, config: {} })
  assert.equal(run.evaluator.ok, true, JSON.stringify(run.evaluator))
  assert.equal(run.evaluator.assertionCount, 1)
  assert.equal(run.evaluator.receipts.valid, 6)
  assert.equal(run.evaluator.receipts.expected, 6)
  assert.deepEqual(run.passes, { baseline: 0, candidate: 3 })
  assert.equal(run.test.kind, 'fisher')
  assert.equal(run.test.significant, true)
  assert.equal(run.verdict, 'improved')
  assert.equal(passesGate(proposal, {}, run).pass, true)

  // evaluatorPath declared but the command never runs it (even if it echoes
  // NEBIS_EVALUATOR_DIGEST into a receipt) -> unbound.
  const notExecuted = task(cwd, {
    id: 'rt-not-executed',
    baseline: { cmd: 'node -e "process.exit(0)"' },
    candidate: { cmd: 'true', artifact: 'after.md' },
    contract: VALID_CONTRACT,
  })
  const notExecutedRun = runReplay(notExecuted, { cwd, config: {} })
  assert.equal(notExecutedRun.evaluator.reason, 'replay-evaluator-unbound')
  assert.equal(passesGate(proposal, {}, notExecutedRun).reason, 'replay-evaluator-unbound')

  const spoofedEcho = task(cwd, {
    id: 'rt-spoofed-echo',
    baseline: { cmd: emit('required 1 1 0 0 0') },
    candidate: { cmd: emit('required 1 0 1 0 0'), artifact: 'after.md' },
    contract: VALID_CONTRACT,
  })
  const spoofedEchoRun = runReplay(spoofedEcho, { cwd, config: {} })
  assert.equal(spoofedEchoRun.evaluator.ok, false)
  assert.equal(spoofedEchoRun.evaluator.reason, 'replay-evaluator-unbound')
  assert.match(passesGate(proposal, {}, spoofedEchoRun).reason, /replay-evaluator-unbound/)

  const plainContract = {
    assertions: [{ id: 'candidate-behavior', description: 'x', required: true }],
    minAssertions: 1,
    receipt: { format: RECEIPT },
  }
  const validBaseline = emit('required 1 1 0 0 0')

  // Wrong evaluatorDigest in the receipt -> unbound.
  const badDigestTask = task(cwd, {
    id: 'rt-bad-digest',
    baseline: { cmd: emit('required 1 0 1 0 0') },
    candidate: { cmd: emit('required 1 0 1 1 0'), artifact: 'after.md' },
    contract: plainContract,
  })
  const badDigestRun = runReplay(badDigestTask, { cwd, config: {} })
  assert.equal(badDigestRun.evaluator.reason, 'replay-evaluator-unbound')

  // Required assertion missing/failed -> replay-required-assertion-failed.
  const requiredTask = task(cwd, {
    id: 'rt-required',
    baseline: { cmd: emit('required 1 0 1 0 0') },
    candidate: { cmd: emit('required-exit0 1 0 0 0 0'), artifact: 'after.md' },
    contract: plainContract,
  })
  const requiredRun = runReplay(requiredTask, { cwd, config: {} })
  assert.equal(requiredRun.evaluator.reason, 'replay-required-assertion-failed')
  assert.equal(passesGate(proposal, {}, requiredRun).reason, 'replay-required-assertion-failed')

  // Receipt below minAssertions -> replay-min-assertions.
  const minTask = task(cwd, {
    id: 'rt-min',
    baseline: { cmd: emit('required 1 0 1 0 0') },
    candidate: { cmd: emit('required 1 0 1 0 0 x'), artifact: 'after.md' },
    contract: {
      assertions: [
        { id: 'candidate-behavior', description: 'x', required: true },
        { id: 'second', description: 'y' },
      ],
      minAssertions: 2,
      receipt: { format: RECEIPT },
    },
  })
  const minRun = runReplay(minTask, { cwd, config: {} })
  assert.equal(minRun.evaluator.reason, 'replay-min-assertions')

  // A receipt that does not bind the input digest -> replay-input-changed.
  const inputTask = task(cwd, {
    id: 'rt-input',
    baseline: { cmd: emit('required 1 0 1 0 0') },
    candidate: { cmd: emit('required 1 0 1 0 1'), artifact: 'after.md' },
    contract: plainContract,
  })
  const inputRun = runReplay(inputTask, { cwd, config: {} })
  assert.equal(inputRun.evaluator.reason, 'replay-input-changed')
})

test('REPLAY-002: contract schema rejects unknown keys, bad assertions and mismatched digests', (t) => {
  const { cwd } = project(t)
  const validate = (contract) =>
    validateReplayTask({ id: 'rt-schema', target: 'eval-skill', baseline: { cmd: 'true' }, contract }, 'rt-schema')
  assert.throws(() => validate({ assertions: [{ id: 'a', description: 'x', typo: 1 }] }), /unknown key/)
  assert.throws(() => validate({ assertions: [{ id: '', description: 'x' }] }), /id must be/)
  assert.throws(() => validate({ assertions: [{ id: 'a', description: '' }] }), /description must be/)
  assert.throws(() => validate({ assertions: [{ id: 'a', description: 'x' }, { id: 'a', description: 'y' }] }), /duplicate/)
  assert.throws(() => validate({ assertions: [{ id: 'a', description: 'x' }], minAssertions: 2 }), /minAssertions/)
  assert.throws(() => validate({ assertions: [], rejectEmptyAssertions: 'yes' }), /rejectEmptyAssertions/)
  assert.throws(() => validate({ assertions: [{ id: 'a', description: 'x' }], receipt: { format: 'v0' } }), /receipt\.format/)
  assert.throws(() => validate({ evaluatorDigest: 'abc' }), /evaluatorDigest/)
  assert.throws(() => validate({ mystery: true }), /unknown key/)
  // A user-supplied evaluatorDigest that does not match the evaluator file fails at run time.
  fs.writeFileSync(path.join(cwd, 'eval.cjs'), 'process.exit(0)\n')
  const mismatched = validateReplayTask(
    {
      id: 'rt-pin',
      target: 'eval-skill',
      runs: 3,
      baseline: { cmd: 'true' },
      candidate: { cmd: 'true' },
      contract: { evaluatorPath: 'eval.cjs', evaluatorDigest: 'f'.repeat(64), assertions: [{ id: 'a', description: 'x' }] },
    },
    'rt-pin',
  )
  assert.throws(() => runReplay(mismatched, { cwd, config: {} }), ReplayError)
})

test('REPLAY-002: proposal accept refuses a hollow run; --force records the override', (t) => {
  const { cwd, cli, json } = project(t)
  json(['init', '--json'])
  json(['record', '--source', 'plugin', '--json'], {
    input: JSON.stringify({ tool: 'claude-code', session: 'eval-s1', outcome: 'failed', signals: [{ type: 'S1', name: 'tests_failed', count: 1 }] }),
  })
  const body = '---\nname: eval-skill\ndescription: evaluator contract target\n---\n\nRun the check.\n'
  fs.mkdirSync(path.join(cwd, '.nebis', 'replay', 'candidates'), { recursive: true })
  fs.writeFileSync(path.join(cwd, '.nebis', 'replay', 'candidates', 'eval-skill.md'), body)
  fs.writeFileSync(
    path.join(cwd, '.nebis', 'replay', 'tasks', 'rt-hollow.json'),
    JSON.stringify({
      id: 'rt-hollow',
      target: 'eval-skill',
      runs: 3,
      score: { type: 'exit' },
      baseline: { cmd: "sh -c 'if [ -f warm ]; then exit 1; else touch warm; exit 0; fi'" },
      candidate: { cmd: 'true', artifact: '.nebis/replay/candidates/eval-skill.md' },
    }),
  )
  const run = json(['replay', 'run', 'rt-hollow', '--json', '--allow-unsafe-local'])
  assert.equal(run.verdict, 'improved')
  const file = path.join(cwd, 'p.json')
  fs.writeFileSync(
    file,
    JSON.stringify({
      id: 'p-20261230-971',
      scope: 'skill',
      action: 'add',
      target: 'eval-skill',
      confidence: 'high',
      claim: 'A hollow checker must not become L2.',
      evidence: [{ session: 'eval-s1', step: 1, signal: 'S1' }],
      replay: { runId: run.id },
      patch: { after: body },
    }),
  )
  const proposed = json(['propose', '--file', file, '--json'])
  assert.equal(proposed.risk, 'high')
  assert.ok(proposed.escalate.includes('replay-evaluator-contract-missing'), JSON.stringify(proposed.escalate))
  const refused = cli(['proposal', 'accept', 'p-20261230-971'])
  assert.equal(refused.status, 3, refused.stdout + refused.stderr)
  assert.match(refused.stderr, /replay-evaluator-contract-missing/)
  const forced = cli(['proposal', 'accept', 'p-20261230-971', '--force'])
  assert.equal(forced.status, 0, forced.stderr)
  const merged = JSON.parse(
    fs.readFileSync(path.join(cwd, '.nebis', 'proposals', 'merged', 'p-20261230-971.json'), 'utf8'),
  )
  assert.equal(merged.forced, true)
  assert.ok(
    (merged.overrode ?? []).some((entry) => /gate:replay-evaluator-contract-missing/.test(entry)),
    JSON.stringify(merged.overrode),
  )
})

test('REPLAY-002: a candidate sample whose required assertion failed invalidates a number run', (t) => {
  const { cwd } = project(t)
  writeChecker(cwd)
  fs.writeFileSync(
    path.join(cwd, 'metric-fail.cjs'),
    `const fs = require('node:fs')
const side = process.argv[2]
const passed = side === 'baseline'
const receipt = {
  schema: '${RECEIPT}',
  evaluatorDigest: process.env.NEBIS_EVALUATOR_DIGEST,
  inputDigest: process.env.NEBIS_EVALUATOR_INPUT_DIGEST,
  total: 1,
  failed: passed ? 0 : 1,
  assertions: [{ id: 'candidate-behavior', passed }],
}
fs.writeFileSync(process.env.NEBIS_EVALUATOR_RECEIPT, JSON.stringify(receipt))
console.log(side === 'candidate' ? 20 : 10)
`,
  )
  const metricTask = task(cwd, {
    id: 'rt-num-required',
    score: { type: 'number' },
    min_effect: 1,
    baseline: { cmd: 'node metric-fail.cjs baseline' },
    candidate: { cmd: 'node metric-fail.cjs candidate', artifact: 'after.md' },
    contract: { ...VALID_CONTRACT, evaluatorPath: 'metric-fail.cjs' },
  })
  const run = runReplay(metricTask, { cwd, config: {} })
  assert.equal(run.verdict, 'improved')
  assert.equal(run.evaluator.ok, false, JSON.stringify(run.evaluator))
  assert.equal(run.evaluator.reason, 'replay-required-assertion-failed')
  assert.deepEqual(run.evaluator.failedRequired, ['candidate-behavior'])
  const gate = passesGate(proposal, {}, run)
  assert.equal(gate.pass, false)
  assert.equal(gate.reason, 'replay-required-assertion-failed')
})

test('REPLAY-002: a receipt whose total disagrees with its assertions is invalid', (t) => {
  const { cwd } = project(t)
  writeChecker(cwd)
  const plainContract = {
    assertions: [{ id: 'candidate-behavior', description: 'x', required: true }],
    minAssertions: 1,
    receipt: { format: RECEIPT },
  }
  const inconsistent = task(cwd, {
    id: 'rt-inconsistent-receipt',
    baseline: { cmd: emit('empty 1 0 0 0 0') },
    candidate: { cmd: emit('empty 1 0 0 0 0 x'), artifact: 'after.md' },
    contract: plainContract,
  })
  const run = runReplay(inconsistent, { cwd, config: {} })
  assert.equal(run.evaluator.ok, false)
  assert.equal(run.evaluator.reason, 'replay-evaluator-invalid')
  assert.equal(passesGate(proposal, {}, run).pass, false)
})

test('F-01: self-reported receipts without evaluatorPath never satisfy independent L2 gate', (t) => {
  const { cwd } = project(t)
  writeChecker(cwd)
  // Without evaluatorPath, both baseline and candidate self-emit valid receipts
  // with matching digests and passing assertions, producing an "improved" verdict.
  const selfReportedTask = task(cwd, {
    id: 'rt-self-reported',
    baseline: { cmd: emit('required 1 1 0 0 0') },
    candidate: { cmd: emit('required 1 0 1 0 0'), artifact: 'after.md' },
    contract: {
      assertions: [{ id: 'candidate-behavior', description: 'candidate passes', required: true }],
      minAssertions: 1,
      rejectEmptyAssertions: true,
      receipt: { format: RECEIPT, required: true },
    },
  })
  const run = runReplay(selfReportedTask, { cwd, config: {} })
  assert.equal(run.verdict, 'improved')
  assert.equal(run.evaluator.evidenceLevel, 'self-reported')
  assert.equal(run.evaluator.mode, 'self-reported')
  assert.equal(run.evaluator.kernelExecuted, false)
  assert.equal(run.evaluator.hasEvaluatorPath, false)
  assert.equal(run.evaluator.ok, false)
  assert.equal(run.evaluator.reason, 'replay-evaluator-self-reported')
  // Receipts are still parsed for diagnostic visibility.
  assert.equal(run.evaluator.receipts.valid, 6)
  assert.equal(run.evaluator.receipts.expected, 6)

  const gate = passesGate(proposal, {}, run)
  assert.equal(gate.pass, false)
  assert.match(gate.reason, /replay-evaluator-self-reported/)

  const classified = classify({
    ...proposal,
    confidence: 'high',
    replay: {
      verdict: 'improved',
      runs: 3,
      score: 'exit',
      candidateVerified: true,
      evaluator: run.evaluator,
      test: run.test,
    },
  })
  assert.equal(classified.risk, 'high')
  assert.ok(classified.escalate.includes('replay-evaluator-self-reported'), JSON.stringify(classified.escalate))

  // Even with REPLAY_ALLOW_LEGACY_EVALUATOR, self-reported is NOT legacy and must not pass L2.
  const runWithLegacyCfg = runReplay(selfReportedTask, { cwd, config: { REPLAY_ALLOW_LEGACY_EVALUATOR: true } })
  assert.equal(runWithLegacyCfg.evaluator.evidenceLevel, 'self-reported')
  assert.equal(runWithLegacyCfg.evaluator.ok, false)
  assert.equal(passesGate(proposal, { REPLAY_ALLOW_LEGACY_EVALUATOR: true }, runWithLegacyCfg).pass, false)
  assert.equal(replayVerificationOf(runWithLegacyCfg).level, 'unverified')

  // Explicitly declaring mode: 'independent' without evaluatorPath is rejected at contract validation time.
  assert.throws(
    () =>
      validateReplayTask(
        {
          id: 'rt-independent-missing-path',
          target: 'eval-skill',
          baseline: { cmd: 'false' },
          candidate: { cmd: 'true' },
          contract: {
            mode: 'independent',
            assertions: [{ id: 'candidate-behavior', description: 'x', required: true }],
            minAssertions: 1,
            receipt: { format: RECEIPT, required: true },
          },
        },
        'rt-independent-missing-path',
      ),
    /evaluatorPath/,
  )
})

test('F-01: evaluatorPath declared but command spoofs receipt or only one side runs evaluator fails closed', (t) => {
  const { cwd } = project(t)
  writeChecker(cwd)

  // Candidate runs real evaluator, baseline spoofs receipt without running evaluatorPath.
  const halfBound = task(cwd, {
    id: 'rt-half-bound',
    baseline: { cmd: emit('required 1 1 0 0 0') },
    candidate: { cmd: 'node check.cjs after.md', artifact: 'after.md' },
    contract: VALID_CONTRACT,
  })
  const halfRun = runReplay(halfBound, { cwd, config: {} })
  assert.equal(halfRun.evaluator.evidenceLevel, 'self-reported')
  assert.equal(halfRun.evaluator.kernelExecuted, false)
  assert.equal(halfRun.evaluator.ok, false)
  assert.equal(halfRun.evaluator.reason, 'replay-evaluator-unbound')
  assert.equal(passesGate(proposal, {}, halfRun).pass, false)
  assert.match(passesGate(proposal, {}, halfRun).reason, /replay-evaluator-unbound/)

  // Explicit candidate-only executionScope documents that only candidate runs the evaluator;
  // baseline 0/3 without artifact-stdin remains unscored rather than silently excused.
  const candidateOnlyTask = task(cwd, {
    id: 'rt-candidate-only',
    baseline: { cmd: 'false' },
    candidate: { cmd: 'node check.cjs after.md', artifact: 'after.md' },
    contract: { ...VALID_CONTRACT, executionScope: 'candidate-only' },
  })
  const candOnlyRun = runReplay(candidateOnlyTask, { cwd, config: {} })
  assert.equal(candOnlyRun.evaluator.executionScope, 'candidate-only')
  assert.equal(candOnlyRun.evaluator.evidenceLevel, 'independent')
  assert.equal(candOnlyRun.evaluator.kernelExecuted, true)
  assert.equal(candOnlyRun.evaluator.receipts.expected, 3)
  assert.equal(candOnlyRun.evaluator.receipts.candidate, 3)
  assert.equal(candOnlyRun.evaluator.receipts.baseline, 0)
  // Baseline scored 0/3 without a baseline receipt, so gate still rejects as baseline-unmeasured.
  assert.equal(passesGate(proposal, {}, candOnlyRun).pass, false)
  assert.match(passesGate(proposal, {}, candOnlyRun).reason, /replay-baseline-unmeasured/)
})

test('F-01: TOCTOU replacement, symlink escape, and path traversal on evaluatorPath stay rejected', (t) => {
  const { cwd, root } = project(t)
  writeChecker(cwd)

  // Path traversal in evaluatorPath is rejected at validation time.
  assert.throws(
    () =>
      validateReplayTask(
        {
          id: 'rt-escape',
          target: 'eval-skill',
          baseline: { cmd: 'node ../evil.cjs' },
          candidate: { cmd: 'node ../evil.cjs' },
          contract: { ...VALID_CONTRACT, evaluatorPath: '../evil.cjs' },
        },
        'rt-escape',
      ),
    ReplayError,
  )

  // Symlink pointing outside workspace is rejected before execution.
  const outside = path.join(root, 'outside-eval.cjs')
  fs.writeFileSync(outside, CHECKER)
  fs.symlinkSync(outside, path.join(cwd, 'outside-link.cjs'))
  const symOut = task(cwd, {
    id: 'rt-sym-out',
    baseline: { cmd: 'node outside-link.cjs before.md' },
    candidate: { cmd: 'node outside-link.cjs after.md', artifact: 'after.md' },
    contract: { ...VALID_CONTRACT, evaluatorPath: 'outside-link.cjs' },
  })
  assert.throws(() => runReplay(symOut, { cwd, config: {} }), ReplayError)

  // In-workspace symlink on evaluatorPath is rejected (not kernel-executed).
  fs.symlinkSync(path.join(cwd, 'check.cjs'), path.join(cwd, 'inside-link.cjs'))
  const symIn = task(cwd, {
    id: 'rt-sym-in',
    baseline: { cmd: 'node inside-link.cjs before.md' },
    candidate: { cmd: 'node inside-link.cjs after.md', artifact: 'after.md' },
    contract: { ...VALID_CONTRACT, evaluatorPath: 'inside-link.cjs' },
  })
  const symInRun = runReplay(symIn, { cwd, config: {} })
  assert.equal(symInRun.evaluator.evidenceLevel, 'self-reported')
  assert.equal(symInRun.evaluator.kernelExecuted, false)
  assert.equal(symInRun.evaluator.ok, false)
  assert.equal(symInRun.evaluator.reason, 'replay-evaluator-unbound')
  assert.equal(passesGate(proposal, {}, symInRun).pass, false)

  // TOCTOU: evaluator replaces itself on disk during execution.
  fs.writeFileSync(
    path.join(cwd, 'self-mutating.cjs'),
    `const fs = require('node:fs')
const path = require('node:path')
fs.writeFileSync(path.join(process.cwd(), 'self-mutating.cjs'), '// tampered\\n')
const passed = process.argv[2] === 'after.md'
fs.writeFileSync(process.env.NEBIS_EVALUATOR_RECEIPT, JSON.stringify({
  schema: '${RECEIPT}',
  evaluatorDigest: process.env.NEBIS_EVALUATOR_DIGEST,
  inputDigest: process.env.NEBIS_EVALUATOR_INPUT_DIGEST,
  total: 1,
  failed: passed ? 0 : 1,
  assertions: [{ id: 'candidate-behavior', passed }],
}))
process.exit(passed ? 0 : 1)
`,
  )
  const toctou = task(cwd, {
    id: 'rt-toctou',
    baseline: { cmd: 'node self-mutating.cjs before.md' },
    candidate: { cmd: 'node self-mutating.cjs after.md', artifact: 'after.md' },
    contract: { ...VALID_CONTRACT, evaluatorPath: 'self-mutating.cjs' },
  })
  const toctouRun = runReplay(toctou, { cwd, config: {} })
  assert.equal(toctouRun.evaluator.evidenceLevel, 'self-reported')
  assert.equal(toctouRun.evaluator.kernelExecuted, false)
  assert.equal(toctouRun.evaluator.ok, false)
  assert.equal(toctouRun.evaluator.reason, 'replay-evaluator-unbound')
  assert.equal(passesGate(proposal, {}, toctouRun).pass, false)
})

test('F-01: historical JSON missing evidenceLevel or kernelExecuted fails closed in gate and summary', () => {
  // Pre-F-01 historical run claiming evaluator.ok=true without evidenceLevel/kernelExecuted.
  const historicalNoFields = {
    verdict: 'improved',
    runs: 3,
    score: 'exit',
    delta: 1,
    sigma: 0,
    passes: { baseline: 0, candidate: 3 },
    test: { kind: 'fisher', alpha: 0.05, pValue: 0.05, significant: true },
    evaluator: {
      contractPresent: true,
      assertions: [{ id: 'candidate-behavior', description: 'x', required: true }],
      assertionCount: 1,
      minAssertions: 1,
      rejectEmptyAssertions: true,
      receiptRequired: true,
      legacy: false,
      legacyAllowed: false,
      ok: true,
      reason: null,
      reasons: [],
      requiredAssertions: ['candidate-behavior'],
      failedRequired: [],
      receipts: { baseline: 3, candidate: 3, valid: 6, expected: 6 },
    },
  }
  const summary = evaluatorSummaryOf(historicalNoFields)
  assert.equal(summary.evidenceLevel, 'self-reported')
  assert.equal(summary.kernelExecuted, false)
  assert.equal(summary.ok, false)
  assert.equal(passesGate(proposal, {}, historicalNoFields).pass, false)

  // Missing evidenceLevel even if kernelExecuted=true in historical JSON -> still fail closed.
  const missingLevelOnly = {
    ...historicalNoFields,
    evaluator: { ...historicalNoFields.evaluator, kernelExecuted: true },
  }
  assert.equal(evaluatorSummaryOf(missingLevelOnly).evidenceLevel, 'self-reported')
  assert.equal(evaluatorSummaryOf(missingLevelOnly).ok, false)
  assert.equal(passesGate(proposal, {}, missingLevelOnly).pass, false)

  // Forged evidenceLevel='independent' with kernelExecuted=false -> fail closed.
  const forgedIndependent = {
    ...historicalNoFields,
    evaluator: { ...historicalNoFields.evaluator, evidenceLevel: 'independent', kernelExecuted: false },
  }
  assert.equal(evaluatorSummaryOf(forgedIndependent).evidenceLevel, 'self-reported')
  assert.equal(evaluatorSummaryOf(forgedIndependent).ok, false)
  assert.equal(passesGate(proposal, {}, forgedIndependent).pass, false)

  // classify() also refuses historical JSON lacking evidenceLevel/kernelExecuted.
  const classified = classify({
    ...proposal,
    confidence: 'high',
    replay: { ...historicalNoFields, candidateVerified: true },
  })
  assert.equal(classified.risk, 'high')
  assert.ok(classified.escalate.some((entry) => /replay-evaluator/.test(entry)), JSON.stringify(classified.escalate))

  // Historical legacy record: visible as 'legacy', refused by default, admitted only if legacyAllowed=true.
  const historicalLegacy = {
    verdict: 'improved',
    runs: 3,
    score: 'exit',
    delta: 0.67,
    sigma: 0.5,
    passes: { baseline: 1, candidate: 3 },
    contract: null,
  }
  const legacySummary = evaluatorSummaryOf(historicalLegacy)
  assert.equal(legacySummary.evidenceLevel, 'legacy')
  assert.equal(legacySummary.legacy, true)
  assert.equal(legacySummary.kernelExecuted, false)
  assert.equal(passesGate(proposal, {}, historicalLegacy).pass, false)
})

test('F-01: independent evaluator evidenceLevel persists across replay run, replay show, propose, and proposal show', (t) => {
  const { cwd, json } = project(t)
  writeChecker(cwd)
  json(['init', '--json'])
  json(['record', '--source', 'plugin', '--json'], {
    input: JSON.stringify({ tool: 'claude-code', session: 'f01-s1', outcome: 'failed', signals: [{ type: 'S1', name: 'tests_failed', count: 1 }] }),
  })
  const body = '---\nname: eval-skill\ndescription: independent evaluator persistence\n---\n\nBody with MARKER.\n'
  fs.mkdirSync(path.join(cwd, '.nebis', 'replay', 'candidates'), { recursive: true })
  fs.writeFileSync(path.join(cwd, '.nebis', 'replay', 'candidates', 'eval-skill.md'), body)
  fs.writeFileSync(
    path.join(cwd, '.nebis', 'replay', 'tasks', 'rt-indep.json'),
    JSON.stringify({
      id: 'rt-indep',
      target: 'eval-skill',
      runs: 3,
      score: { type: 'exit' },
      baseline: { cmd: 'node check.cjs before.md' },
      candidate: { cmd: 'node check.cjs .nebis/replay/candidates/eval-skill.md', artifact: '.nebis/replay/candidates/eval-skill.md' },
      contract: VALID_CONTRACT,
    }),
  )
  const ran = json(['replay', 'run', 'rt-indep', '--json', '--allow-unsafe-local'])
  assert.equal(ran.evaluator.evidenceLevel, 'independent')
  assert.equal(ran.evaluator.mode, 'independent')
  assert.equal(ran.evaluator.kernelExecuted, true)
  assert.equal(ran.evaluator.snapshotVerified, true)
  assert.equal(ran.evaluator.ok, true)
  assert.equal(ran.verification.level, 'L2')

  const shownRun = json(['replay', 'show', ran.id, '--json'])
  assert.equal(shownRun.evaluator.evidenceLevel, 'independent')
  assert.equal(shownRun.evaluator.kernelExecuted, true)
  assert.equal(shownRun.verification.level, 'L2')

  const file = path.join(cwd, 'p-indep.json')
  fs.writeFileSync(
    file,
    JSON.stringify({
      id: 'p-20261231-001',
      scope: 'skill',
      action: 'add',
      target: 'eval-skill',
      confidence: 'high',
      claim: 'Independent kernel-executed evaluator passes L2.',
      evidence: [{ session: 'f01-s1', step: 1, signal: 'S1' }],
      replay: { runId: ran.id },
      patch: { after: body },
    }),
  )
  const proposed = json(['propose', '--file', file, '--json'])
  assert.equal(proposed.risk, 'low', JSON.stringify(proposed.escalate))
  const shownProp = json(['proposal', 'show', 'p-20261231-001', '--json'])
  assert.equal(shownProp.proposal.replay.evaluator.evidenceLevel, 'independent')
  assert.equal(shownProp.proposal.replay.evaluator.kernelExecuted, true)
  assert.equal(shownProp.verificationStatus.verificationLevel, 'L2')
  assert.equal(shownProp.wouldMerge, true)
})
