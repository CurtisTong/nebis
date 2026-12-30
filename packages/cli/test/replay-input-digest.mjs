/**
 * SPEC-22: replay input digests — pre/post contract binding and environment values.
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { runReplay, validateReplayTask } from '../dist/replay.js'
import { environmentDigest, environmentHash, replayTaskDigest } from '../dist/replay.js'
import { runBlocker } from '../dist/risk.js'

function root(t) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'nebis-spec22-input-')))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  return dir
}

function task(dir, { mutate = false } = {}) {
  fs.writeFileSync(path.join(dir, 'fixture.txt'), 'fixture-v1\n')
  fs.writeFileSync(
    path.join(dir, 'eval.mjs'),
    [
      "import fs from 'node:fs'",
      "if (process.argv[2] === 'candidate' && " + String(mutate) + ") fs.writeFileSync('fixture.txt', 'tampered-during-run')",
      "console.log(process.argv[2] === 'candidate' ? 10 : 1)",
      '',
    ].join('\n'),
  )
  return validateReplayTask(
    {
      id: 'rt-input',
      target: 'input-skill',
      runs: 3,
      score: { type: 'number' },
      baseline: { cmd: 'node eval.mjs baseline' },
      candidate: { cmd: 'node eval.mjs candidate' },
      contract: { evaluatorPath: 'eval.mjs', fixturePaths: ['fixture.txt'] },
    },
    'rt-input',
  )
}

test('REPLAY-003/011: unchanged contract inputs keep pre/post digests equal', (t) => {
  const dir = root(t)
  const run = runReplay(task(dir), { cwd: dir, config: {} })
  assert.equal(run.inputDigestBefore, run.inputDigestAfter)
  assert.match(run.inputDigestBefore, /^[a-f0-9]{64}$/)
  assert.match(run.taskDigest, /^[a-f0-9]{64}$/)
  assert.equal(run.taskHash.length, 12)
  assert.equal(runBlocker(run), null)
  assert.equal(run.contract?.evaluatorDigest?.length, 64)
  assert.equal(run.contract?.fixtureDigest?.length, 64)
})

test('REPLAY-003/011: mutating an evaluator/fixture during execution is detected', (t) => {
  const dir = root(t)
  const run = runReplay(task(dir, { mutate: true }), { cwd: dir, config: {} })
  assert.notEqual(run.inputDigestBefore, run.inputDigestAfter)
  assert.ok(
    (run.warnings ?? []).some((warning) => String(warning).startsWith('replay-input-changed-during-run')),
    JSON.stringify(run.warnings),
  )
  assert.equal(runBlocker(run)?.label, 'replay-input-changed-during-run')
})

test('REPLAY-013: inherited environment values change the environment fingerprint', () => {
  const base = environmentDigest(
    { PATH: '/bin', HOME: '/home/a', NODE_PATH: '/opt/a' },
    { type: 'local' },
    { cwd: null, passed: ['PATH', 'HOME', 'NODE_PATH'], explicit: [], envValues: { PATH: '/bin', HOME: '/home/a', NODE_PATH: '/opt/a' } },
  )
  const changed = environmentDigest(
    { PATH: '/bin', HOME: '/home/b', NODE_PATH: '/opt/b' },
    { type: 'local' },
    { cwd: null, passed: ['PATH', 'HOME', 'NODE_PATH'], explicit: [], envValues: { PATH: '/bin', HOME: '/home/b', NODE_PATH: '/opt/b' } },
  )
  assert.notEqual(base.envValuesHash, changed.envValuesHash)
  assert.notEqual(environmentHash(base), environmentHash(changed))
  assert.equal(base.envKeysHash, changed.envKeysHash, 'the name list is unchanged; the value hash is what changes')
})

test('REPLAY-013: full task digest is 64 hex while the legacy taskHash remains 12 hex', (t) => {
  const dir = root(t)
  const normalized = task(dir)
  assert.match(replayTaskDigest(normalized), /^[a-f0-9]{64}$/)
})
