/**
 * Real Docker-daemon integration tests for replay isolation.
 *
 * Skipped unless `NEBIS_TEST_DOCKER=1` and a reachable Docker daemon exists, so
 * the offline `npm test` suite never needs Docker or the network. CI runs it in
 * a dedicated Ubuntu job (see `.github/workflows/test.yml`).
 */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'

import { dockerArgs, runReplay, validateReplayTask } from '../src/replay.mjs'
import { passesGate, runBlocker } from '../src/risk.mjs'

delete process.env.NEBIS_REMOTE_DIR

const enabled = process.env.NEBIS_TEST_DOCKER === '1'
let daemonReady = false
if (enabled) {
  const info = spawnSync('docker', ['info'], { encoding: 'utf8', timeout: 20000 })
  daemonReady = info.status === 0
}
const skip = !enabled
  ? 'set NEBIS_TEST_DOCKER=1 to run real Docker replay tests'
  : (!daemonReady ? 'Docker daemon is not reachable' : false)
const IMAGE = process.env.NEBIS_TEST_DOCKER_IMAGE || 'alpine:3.20'

function sandbox(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'nebis-docker-it-')))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const cwd = path.join(root, 'project')
  fs.mkdirSync(cwd, { recursive: true })
  fs.writeFileSync(path.join(cwd, 'host-marker.txt'), 'original\n')
  return { root, cwd }
}

function card(overrides = {}) {
  const id = overrides.id ?? 'rt-docker-it'
  const task = {
    id,
    target: 'probe',
    runs: 3,
    score: { type: 'exit' },
    baseline: { cmd: 'false' },
    candidate: { cmd: 'true' },
    executor: { type: 'docker', image: IMAGE, mount: 'ro' },
    timeout_ms: 60000,
    ...overrides,
  }
  return validateReplayTask(task, id)
}

test('docker replay positive: exit and number cards run interleaved and improve', { skip }, (t) => {
  const { cwd } = sandbox(t)

  const exitTask = card()
  const exitRun = runReplay(exitTask, { cwd, parentEnv: process.env })
  assert.deepEqual(exitRun.passes, { baseline: 0, candidate: 3 })
  assert.equal(exitRun.verdict, 'improved')
  assert.equal(exitRun.executor.mount, 'ro')
  assert.equal(exitRun.executor.network, 'none')
  assert.equal(exitRun.executor.securityBaseline.capDrop, 'ALL')
  assert.equal(exitRun.executor.securityBaseline.pidsLimit, '256')
  assert.equal(exitRun.executor.securityBaseline.memory, '1g')
  assert.equal(runBlocker(exitRun), null)

  const baselineCmd = "n=$(od -An -N1 -tu1 /dev/urandom | tr -d ' \\n'); echo $((n%100))"
  const candidateCmd = "n=$(od -An -N1 -tu1 /dev/urandom | tr -d ' \\n'); echo $((1000 + n%100))"
  const numberTask = card({
    id: 'rt-docker-it-number',
    score: { type: 'number' },
    baseline: { cmd: baselineCmd },
    candidate: { cmd: candidateCmd },
  })
  const numberRun = runReplay(numberTask, { cwd, parentEnv: process.env })
  assert.equal(numberRun.verdict, 'improved')
  assert.ok(numberRun.delta > 800)
  assert.equal(runBlocker(numberRun), null)
})

test('docker replay negative: ro denies host writes and snapshot leaves host untouched', { skip }, (t) => {
  const { cwd } = sandbox(t)
  const marker = path.join(cwd, 'host-marker.txt')

  const roTask = card({
    id: 'rt-docker-it-ro',
    baseline: { cmd: 'true' },
    candidate: { cmd: 'echo changed > host-marker.txt' },
  })
  const roRun = runReplay(roTask, { cwd, parentEnv: process.env })
  assert.equal(fs.readFileSync(marker, 'utf8'), 'original\n', 'ro mount must not alter host files')
  assert.ok(roRun.candidate.results.every((entry) => entry.exit !== 0), JSON.stringify(roRun.candidate.results))

  const snapshotTask = card({
    id: 'rt-docker-it-snapshot',
    baseline: { cmd: 'true' },
    candidate: { cmd: 'echo changed > snapshot-only.txt && test -f snapshot-only.txt' },
    executor: { type: 'docker', image: IMAGE, mount: 'snapshot', snapshot: { include: ['host-marker.txt'] } },
  })
  const snapshotRun = runReplay(snapshotTask, { cwd, parentEnv: process.env })
  assert.equal(fs.readFileSync(marker, 'utf8'), 'original\n', 'snapshot must not alter host files')
  assert.ok(!fs.existsSync(path.join(cwd, 'snapshot-only.txt')), 'snapshot writes stay in the temp copy')
  assert.deepEqual(snapshotRun.passes, { baseline: 3, candidate: 3 })
  assert.equal(snapshotRun.executor.mount, 'snapshot')
})

test('docker replay negative: network none blocks outbound access', { skip }, (t) => {
  const { cwd } = sandbox(t)
  const task = card({
    id: 'rt-docker-it-network',
    baseline: { cmd: 'true' },
    candidate: { cmd: 'wget -T 2 -q -O /dev/null http://1.1.1.1 || exit 1' },
  })
  const run = runReplay(task, { cwd, parentEnv: process.env })
  assert.notEqual(run.verdict, 'improved')
  assert.ok(run.candidate.results.every((entry) => entry.exit !== 0), JSON.stringify(run.candidate.results))
})

test('docker replay negative: host credentials are neither passed nor mounted', { skip }, (t) => {
  const { root, cwd } = sandbox(t)
  const fakeHome = path.join(root, 'home')
  fs.mkdirSync(path.join(fakeHome, '.ssh'), { recursive: true })
  fs.writeFileSync(path.join(fakeHome, '.ssh', 'id_rsa'), 'secret')
  const parentEnv = { ...process.env, HOME: fakeHome, GITHUB_TOKEN: 'secret-token' }
  const task = card({
    id: 'rt-docker-it-secrets',
    baseline: { cmd: 'false' },
    candidate: { cmd: 'test -z "${GITHUB_TOKEN:-}" && test ! -e "$HOME/.ssh" && test ! -e /root/.ssh' },
  })
  const run = runReplay(task, { cwd, parentEnv })
  assert.deepEqual(run.passes, { baseline: 0, candidate: 3 })
  assert.ok(!run.env.passed.includes('GITHUB_TOKEN'))
  assert.ok(!run.env.explicit.includes('GITHUB_TOKEN'))
})

test('docker replay negative: unsafe args are rejected and OOM is fail-closed', { skip }, (t) => {
  const { cwd } = sandbox(t)
  for (const args of [['--privileged'], ['-v', '/:/host']]) {
    assert.throws(
      () => validateReplayTask({
        ...card(),
        executor: { type: 'docker', image: IMAGE, args },
      }, 'rt-docker-it'),
      /executor\.args/,
    )
  }
  // The default baseline is visible in the argv as well as the run record.
  const argv = dockerArgs({ cwd, image: IMAGE, cmd: 'true', mount: 'ro' })
  for (const expected of ['--cap-drop', 'ALL', '--security-opt', 'no-new-privileges', '--pids-limit', '256', '--memory', '1g']) {
    assert.ok(argv.includes(expected), `dockerArgs is missing ${expected}: ${argv.join(' ')}`)
  }

  const oomTask = card({
    id: 'rt-docker-it-oom',
    baseline: { cmd: 'true' },
    candidate: { cmd: 'x=$(yes); echo "$x"' },
    timeout_ms: 30000,
  })
  const run = runReplay(oomTask, { cwd, parentEnv: process.env })
  const errors = run.candidate.results.map((entry) => entry.runError).filter(Boolean)
  assert.ok(errors.length > 0, `expected a killed/failed candidate sample, got ${JSON.stringify(run.candidate.results)}`)
  assert.ok(errors.every((code) => /docker-oom|terminated|ETIMEDOUT|non-zero-exit/.test(code)), JSON.stringify(errors))
  assert.equal(runBlocker(run)?.label, 'replay-command-did-not-run')
  assert.equal(passesGate({ scope: 'skill', action: 'add', target: 'probe', replay: { candidateVerified: true } }, {}, run).pass, false)
})

test('docker replay negative: path traversal and symlinked cwd/artifact are rejected before container spawn', { skip }, (t) => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'nebis-docker-path-')))
  const cwd = path.join(root, 'project')
  const outside = path.join(root, 'outside')
  fs.mkdirSync(cwd, { recursive: true })
  fs.mkdirSync(outside, { recursive: true })
  fs.writeFileSync(path.join(outside, 'secret.txt'), 'outside-secret\n', 'utf8')
  fs.symlinkSync(outside, path.join(cwd, 'escape-dir'))
  fs.symlinkSync(path.join(outside, 'secret.txt'), path.join(cwd, 'escape-artifact.txt'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))

  for (const patch of [
    { cwd: '../outside' },
    { cwd: 'escape-dir' },
    { candidate: { cmd: 'cat escape-artifact.txt', artifact: 'escape-artifact.txt' } },
  ]) {
    const task = card({ id: 'rt-docker-it-escape', ...patch })
    assert.throws(() => runReplay(task, { cwd, parentEnv: process.env }), /escapes project root|resolves outside project root/)
  }
})
