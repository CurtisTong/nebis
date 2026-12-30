/**
 * Phase 2 Replay Environment Contract (NEBIS-014) and Sample Accounting (NEBIS-017) Tests.
 */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import { runReplay, validateReplayTask, verifyReplayContract } from '../dist/replay.js'

const CLI = fileURLToPath(new URL('../bin/nebis.mjs', import.meta.url))

test('NEBIS-014: environment contract records lockfileHash, envKeysHash, and effectivePolicyHash', (t) => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'nebis-p2-contract-')))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  fs.writeFileSync(path.join(root, 'package-lock.json'), JSON.stringify({ name: 'demo', lockfileVersion: 3 }), 'utf8')
  fs.writeFileSync(path.join(root, 'fixture.txt'), 'fixture-v1\n', 'utf8')

  const task = validateReplayTask(
    {
      id: 'rt-contract',
      target: 'contract-skill',
      runs: 3,
      score: { type: 'exit' },
      baseline: { cmd: 'exit 1' },
      candidate: { cmd: 'exit 0' },
      env: { CUSTOM_MODE: 'strict' },
      contract: { fixturePaths: ['fixture.txt'], evaluatorVersion: '2.0.0' },
    },
    'rt-contract',
  )

  const run = runReplay(task, { cwd: root, config: {} })
  assert.equal(run.environment.lockfile, 'package-lock.json')
  assert.match(run.environment.lockfileHash, /^[a-f0-9]{16}$/)
  assert.match(run.environment.envKeysHash, /^[a-f0-9]{12}$/)
  assert.match(run.effectivePolicyHash, /^[a-f0-9]{16}$/)
  assert.equal(run.contract.effectivePolicyHash, run.effectivePolicyHash)
  assert.equal(run.evidence.effectivePolicyHash, run.effectivePolicyHash)
  assert.equal(verifyReplayContract(run, task, root, { expectedEffectivePolicyHash: run.effectivePolicyHash }).ok, true)
})

test('NEBIS-017: replay records requested vs executed, succeeded, failed, timedOut, and skipped sample counts', (t) => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'nebis-p2-counts-')))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))

  // Clean passing run: 3 pairs = 6 executed, 6 succeeded, 0 failed, 0 timedOut, 0 skipped
  const okTask = validateReplayTask(
    {
      id: 'rt-ok',
      target: 'count-skill',
      runs: 3,
      score: { type: 'exit' },
      baseline: { cmd: 'exit 1' },
      candidate: { cmd: 'exit 0' },
    },
    'rt-ok',
  )
  const okRun = runReplay(okTask, { cwd: root, config: {} })
  assert.equal(okRun.runsRequested, 3)
  assert.equal(okRun.runsExecuted, 6)
  assert.equal(okRun.runsSucceeded, 6)
  assert.equal(okRun.runsFailed, 0)
  assert.equal(okRun.runsTimedOut, 0)
  assert.equal(okRun.runsSkipped, 0)

  // Timeout run: candidate times out -> runsTimedOut = 3
  const timeoutTask = validateReplayTask(
    {
      id: 'rt-timeout',
      target: 'count-skill',
      runs: 3,
      timeout_ms: 1000,
      score: { type: 'number' },
      baseline: { cmd: 'echo 1' },
      candidate: { cmd: 'node -e "setTimeout(() => console.log(5), 3000)"' },
    },
    'rt-timeout',
  )
  const timeoutRun = runReplay(timeoutTask, { cwd: root, config: {} })
  assert.equal(timeoutRun.runsRequested, 3)
  assert.equal(timeoutRun.runsExecuted, 6)
  assert.equal(timeoutRun.runsSucceeded, 3)
  assert.equal(timeoutRun.runsTimedOut, 3)
  assert.equal(timeoutRun.runsFailed, 0)
  assert.equal(timeoutRun.runsSkipped, 0)
})

test('P1-05: replay run/show/list expose the L2 overlay without writing it to the stored run', (t) => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'nebis-p1-05-replay-')))
  const home = path.join(root, 'home')
  const project = path.join(root, 'project')
  fs.mkdirSync(home, { recursive: true })
  fs.mkdirSync(path.join(project, '.git'), { recursive: true })
  fs.mkdirSync(path.join(project, '.nebis', 'replay', 'tasks'), { recursive: true })
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const env = { ...process.env, HOME: home, USERPROFILE: home }
  for (const name of ['DSH_PROFILE_DIR', 'NEBIS_TEAM_DIR', 'NEBIS_REMOTE_DIR']) delete env[name]
  const run = (args) =>
    spawnSync(process.execPath, [CLI, ...args], { cwd: project, env, encoding: 'utf8', timeout: 30000 })

  assert.equal(run(['init', '--json']).status, 0)
  // SPEC-23: this P1-05 overlay fixture uses a contract-less card; opt into
  // explicit legacy mode so the L2 overlay shape stays under test.
  fs.writeFileSync(
    path.join(project, '.nebis', 'config.json'),
    JSON.stringify({ REPLAY_ALLOW_LEGACY_EVALUATOR: true }),
  )
  fs.writeFileSync(
    path.join(project, 'check.cjs'),
    "const bytes = require('node:fs').readFileSync(0)\n" +
      "process.exitCode = bytes.toString().includes('pass') ? 0 : 1\n" +
      "console.log(require('node:crypto').createHash('sha256').update(bytes).digest('hex'))\n",
  )
  fs.writeFileSync(path.join(project, 'before.md'), 'fail\n')
  fs.writeFileSync(path.join(project, 'after.md'), 'pass\n')
  fs.writeFileSync(
    path.join(project, '.nebis', 'replay', 'tasks', 'rt-overlay.json'),
    JSON.stringify({
      id: 'rt-overlay',
      target: 'overlay-skill',
      runs: 3,
      score: { type: 'exit' },
      input: 'artifact-stdin',
      baseline: { cmd: 'node check.cjs', artifact: 'before.md' },
      candidate: { cmd: 'node check.cjs', artifact: 'after.md' },
    }),
  )

  const ran = run(['replay', 'run', 'rt-overlay', '--json', '--allow-unsafe-local'])
  assert.equal(ran.status, 0, ran.stderr)
  const record = JSON.parse(ran.stdout)
  assert.equal(record.verdict, 'improved')
  assert.equal(record.baselineUnscored, undefined)
  assert.equal(record.verification.level, 'L2')
  assert.equal(record.verification.status, 'behavioral')
  assert.equal(record.verification.scope, 'task-card')
  assert.equal(record.verification.evidence.kind, 'replay-run')
  assert.equal(record.verification.evidence.runId, record.id)
  assert.equal(record.verification.evidence.taskId, 'rt-overlay')
  assert.equal(record.verification.evidence.verdict, 'improved')
  assert.equal(record.verification.evidence.candidateHash, record.candidateHash)
  assert.equal(record.verification.evidence.taskHash, record.taskHash)
  assert.equal(record.verification.evidence.isolation, record.evidence.level)
  assert.match(record.verification.label, /not L3 effect proof/)
  assert.equal(Object.hasOwn(record.verification, 'verified'), false)

  // The overlay is derived for display only; the stored run keeps its old shape.
  const stored = JSON.parse(fs.readFileSync(path.join(project, '.nebis', 'replay', 'runs', `${record.id}.json`), 'utf8'))
  assert.equal(Object.hasOwn(stored, 'verification'), false)
  assert.equal(stored.id, record.id)

  const shown = JSON.parse(run(['replay', 'show', record.id, '--json']).stdout)
  assert.deepEqual(shown.verification, record.verification)

  const listed = JSON.parse(run(['replay', '--json']).stdout)
  const listedRun = listed.runs.find((entry) => entry.id === record.id)
  assert.ok(listedRun, JSON.stringify(listed.runs.map((entry) => entry.id)))
  assert.equal(listedRun.verification.level, 'L2')
  assert.equal(listedRun.verification.evidence.runId, record.id)
  assert.match(run(['replay']).stdout, /\bL2\b/)

  const examples = run(['replay', '--examples'])
  assert.equal(examples.status, 0, examples.stderr)
  assert.match(examples.stdout, /L2 behavioral evidence on its task card, not L3 effect proof/)

  // A tie run is not improved behavior: the overlay and list line must not
  // label it L2.
  fs.writeFileSync(
    path.join(project, '.nebis', 'replay', 'tasks', 'rt-tie.json'),
    JSON.stringify({
      id: 'rt-tie',
      target: 'overlay-skill',
      runs: 3,
      score: { type: 'exit' },
      baseline: { cmd: 'exit 0' },
      candidate: { cmd: 'exit 0' },
    }),
  )
  const tied = run(['replay', 'run', 'rt-tie', '--json', '--allow-unsafe-local'])
  assert.equal(tied.status, 0, tied.stderr)
  const tieRecord = JSON.parse(tied.stdout)
  assert.equal(tieRecord.verdict, 'tie')
  assert.equal(tieRecord.verification.level, 'unverified')
  assert.equal(tieRecord.verification.evidence.verdict, 'tie')
  const tieListed = JSON.parse(run(['replay', '--json']).stdout).runs.find((entry) => entry.id === tieRecord.id)
  assert.equal(tieListed.verification.level, 'unverified')
  const tieLine = run(['replay']).stdout.split('\n').find((line) => line.includes(tieRecord.id))
  assert.ok(tieLine)
  assert.doesNotMatch(tieLine, /\bL2\b/)
  assert.match(tieLine, /unverified/)
})
