/**
 * SPEC-22: replay run integrity — verdict recomputation and run-digest/ledger binding.
 */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { replayRunDigest } from '../dist/replay.js'

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..')
const BIN = path.join(REPO, 'packages', 'cli', 'bin', 'nebis.mjs')

function sandbox(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'nebis-spec22-int-')))
  const home = path.join(root, 'home')
  const project = path.join(root, 'project')
  fs.mkdirSync(home, { recursive: true })
  fs.mkdirSync(path.join(project, '.git'), { recursive: true })
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const env = { ...process.env, HOME: home, USERPROFILE: home }
  for (const key of ['DSH_PROFILE_DIR', 'NEBIS_TEAM_DIR', 'NEBIS_REMOTE_DIR', 'NEBIS_REMOTE_PROVIDER', 'REMOTE_PROVIDER']) delete env[key]
  const run = (args, opts = {}) =>
    spawnSync(process.execPath, [BIN, ...args], {
      cwd: project,
      env,
      input: opts.input,
      encoding: 'utf8',
      timeout: 60_000,
    })
  const json = (args, opts) => {
    const res = run(args, opts)
    assert.equal(res.status, 0, `${args.join(' ')}\n${res.stderr}\n${res.stdout}`)
    return JSON.parse(res.stdout)
  }
  return { root, project, run, json }
}

function setupTask(project, { baseline = 'fail', candidate = 'pass', id = 'rt-int' } = {}) {
  const body = (word) => `---\nname: int-skill\ndescription: replay integrity target\n---\n\n${word}\n`
  fs.mkdirSync(path.join(project, '.nebis', 'replay', 'tasks'), { recursive: true })
  fs.writeFileSync(path.join(project, 'check.cjs'), [
    "const fs = require('node:fs')",
    "const file = process.argv[2]",
    "const bytes = file ? fs.readFileSync(file) : fs.readFileSync(0)",
    "const passed = bytes.toString().includes('pass')",
    "process.exitCode = passed ? 0 : 1",
    "if (!file) console.log(require('node:crypto').createHash('sha256').update(bytes).digest('hex'))",
    "fs.writeFileSync(process.env.NEBIS_EVALUATOR_RECEIPT, JSON.stringify({",
    "  schema: 'nebis-evaluator-receipt/v1',",
    "  evaluatorDigest: process.env.NEBIS_EVALUATOR_DIGEST,",
    "  inputDigest: process.env.NEBIS_EVALUATOR_INPUT_DIGEST,",
    "  total: 1,",
    "  failed: passed ? 0 : 1,",
    "  assertions: [{ id: 'candidate-behavior', passed }],",
    "}))",
    '',
  ].join('\n'))
  fs.writeFileSync(path.join(project, 'before.md'), body(baseline))
  fs.writeFileSync(path.join(project, 'after.md'), body(candidate))
  fs.writeFileSync(
    path.join(project, '.nebis', 'replay', 'tasks', `${id}.json`),
    JSON.stringify({
      id,
      target: 'int-skill',
      runs: 3,
      score: { type: 'exit' },
      input: 'artifact-stdin',
      baseline: { cmd: 'node check.cjs', artifact: 'before.md' },
      candidate: { cmd: 'node check.cjs', artifact: 'after.md' },
      contract: {
        evaluatorPath: 'check.cjs',
        assertions: [{ id: 'candidate-behavior', description: 'candidate passes the check', required: true }],
        minAssertions: 1,
        receipt: { format: 'nebis-evaluator-receipt/v1', required: true },
      },
    }),
  )
  return { body: body(candidate), before: body(baseline), after: body(candidate) }
}

function propose(fx, id, body, runId) {
  const file = path.join(fx.project, `${id}.json`)
  fs.writeFileSync(file, JSON.stringify({
    id,
    scope: 'skill',
    action: 'add',
    target: 'int-skill',
    confidence: 'high',
    claim: 'Replay integrity probe.',
    evidence: [{ session: 'int-s1', step: 1, signal: 'S1' }],
    replay: { runId },
    patch: { after: body },
  }))
  return fx.run(['propose', '--file', file, '--json'])
}

function setupStatefulTask(project, body) {
  fs.mkdirSync(path.join(project, '.nebis', 'replay', 'candidates'), { recursive: true })
  fs.mkdirSync(path.join(project, '.nebis', 'replay', 'tasks'), { recursive: true })
  fs.writeFileSync(path.join(project, '.nebis', 'replay', 'candidates', 'int-skill.md'), body)
  fs.writeFileSync(
    path.join(project, '.nebis', 'replay', 'tasks', 'rt-ok.json'),
    JSON.stringify({
      id: 'rt-ok',
      target: 'int-skill',
      runs: 3,
      score: { type: 'exit' },
      baseline: { cmd: 'node check.cjs before.md' },
      candidate: { cmd: 'node check.cjs after.md', artifact: '.nebis/replay/candidates/int-skill.md' },
      contract: {
        evaluatorPath: 'check.cjs',
        assertions: [{ id: 'candidate-behavior', description: 'candidate passes the check', required: true }],
        minAssertions: 1,
        receipt: { format: 'nebis-evaluator-receipt/v1', required: true },
      },
    }),
  )
}

test('REPLAY-001: editing a run verdict is rejected by the gate and cannot merge a skill', (t) => {
  const fx = sandbox(t)
  fx.json(['init', '--json'])
  fx.json(['record', '--source', 'plugin', '--json'], {
    input: JSON.stringify({ tool: 'claude-code', session: 'int-s1', outcome: 'failed', signals: [{ type: 'S1', name: 'tests_failed', count: 1, refs: ['npm test'] }] }),
  })
  // A real regressed run: baseline passes, candidate fails.
  const { body } = setupTask(fx.project, { baseline: 'pass', candidate: 'fail' })
  const run = fx.json(['replay', 'run', 'rt-int', '--json', '--allow-unsafe-local'])
  assert.equal(run.verdict, 'regressed')
  const runFile = path.join(fx.project, '.nebis', 'replay', 'runs', `${run.id}.json`)
  const edited = JSON.parse(fs.readFileSync(runFile, 'utf8'))
  edited.verdict = 'improved'
  fs.writeFileSync(runFile, JSON.stringify(edited))

  const proposed = propose(fx, 'p-20261230-901', body, run.id)
  assert.equal(proposed.status, 0, proposed.stderr)
  const shown = fx.json(['proposal', 'show', 'p-20261230-901', '--json'])
  assert.equal(shown.verificationStatus.verified, false)
  assert.notEqual(shown.verificationStatus.verificationLevel, 'L2')
  assert.ok(
    shown.verificationStatus.evidence.kind === 'replay' || shown.proposal.replay?.integrity === 'bad',
    JSON.stringify(shown.verificationStatus),
  )
  const accepted = fx.run(['proposal', 'accept', 'p-20261230-901', '--json'])
  assert.notEqual(accepted.status, 0, accepted.stdout + accepted.stderr)
  assert.ok(/replay-run-integrity-failed|replay-verdict-inconsistent/.test(accepted.stderr + accepted.stdout), accepted.stderr)
  assert.equal(fs.existsSync(path.join(fx.project, '.nebis', 'skills', 'int-skill', 'SKILL.md')), false)
})

test('REPLAY-001: a run whose ledger verdict disagrees with the run file is rejected', (t) => {
  const fx = sandbox(t)
  fx.json(['init', '--json'])
  fx.json(['record', '--source', 'plugin', '--json'], {
    input: JSON.stringify({ tool: 'claude-code', session: 'int-s1', outcome: 'failed', signals: [{ type: 'S1', name: 'tests_failed', count: 1, refs: ['npm test'] }] }),
  })
  const { body } = setupTask(fx.project)
  setupStatefulTask(fx.project, body)
  const run = fx.json(['replay', 'run', 'rt-ok', '--json', '--allow-unsafe-local'])
  assert.equal(run.verdict, 'improved')
  // Edit the run file (keeping its own digest valid) while the ledger row still
  // records the original verdict: the chain stays valid, so only the
  // run↔ledger cross-check can catch the divergence.
  const runFile = path.join(fx.project, '.nebis', 'replay', 'runs', `${run.id}.json`)
  const edited = JSON.parse(fs.readFileSync(runFile, 'utf8'))
  edited.verdict = 'tie'
  edited.runDigest = replayRunDigest(edited)
  fs.writeFileSync(runFile, JSON.stringify(edited))

  const proposed = propose(fx, 'p-20261230-902', body, run.id)
  assert.equal(proposed.status, 0, proposed.stderr)
  const shown = fx.json(['proposal', 'show', 'p-20261230-902', '--json'])
  assert.equal(shown.verificationStatus.verified, false)
  const accepted = fx.run(['proposal', 'accept', 'p-20261230-902', '--json'])
  assert.notEqual(accepted.status, 0, accepted.stdout + accepted.stderr)
  assert.ok(/replay-run-integrity-failed|ledger-verdict-mismatch|ERR_LEDGER/.test(accepted.stderr + accepted.stdout), accepted.stderr)
  assert.equal(fs.existsSync(path.join(fx.project, '.nebis', 'skills', 'int-skill', 'SKILL.md')), false)
})

test('REPLAY-001: a genuine improved run with matching ledger evidence still merges as L2', (t) => {
  const fx = sandbox(t)
  fx.json(['init', '--json'])
  fx.json(['record', '--source', 'plugin', '--json'], {
    input: JSON.stringify({ tool: 'claude-code', session: 'int-s1', outcome: 'failed', signals: [{ type: 'S1', name: 'tests_failed', count: 1, refs: ['npm test'] }] }),
  })
  const { body } = setupTask(fx.project)
  setupStatefulTask(fx.project, body)
  const run = fx.json(['replay', 'run', 'rt-ok', '--json', '--allow-unsafe-local'])
  assert.equal(run.verdict, 'improved')
  assert.match(run.runDigest, /^[a-f0-9]{64}$/)
  assert.match(run.taskDigest, /^[a-f0-9]{64}$/)
  assert.match(run.inputDigestBefore, /^[a-f0-9]{64}$/)
  const proposed = propose(fx, 'p-20261230-903', body, run.id)
  assert.equal(proposed.status, 0, proposed.stderr)
  const shown = fx.json(['proposal', 'show', 'p-20261230-903', '--json'])
  assert.equal(shown.verificationStatus.status, 'verified-replay')
  assert.equal(shown.verificationStatus.verificationLevel, 'L2')
  assert.equal(shown.proposal.replay.integrity, 'verified')
  const accepted = fx.json(['proposal', 'accept', 'p-20261230-903', '--json'])
  assert.equal(accepted.applied, true)
  assert.equal(fs.existsSync(path.join(fx.project, '.nebis', 'skills', 'int-skill', 'SKILL.md')), true)
})
