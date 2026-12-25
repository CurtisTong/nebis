/**
 * Replay workspace path boundary security & isolation evidence classification tests.
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { ReplayError, computeContractHashes, resolveReplayPath, runReplay, validateReplayTask } from '../src/replay.mjs'
import { evaluateReplayIsolation, isolatedExecutor } from '../src/risk.mjs'

function makeSandbox(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'nebis-replay-path-')))
  const project = path.join(root, 'project')
  const outside = path.join(root, 'outside')
  fs.mkdirSync(path.join(project, 'sub'), { recursive: true })
  fs.mkdirSync(outside, { recursive: true })
  fs.writeFileSync(path.join(outside, 'secret.txt'), 'top-secret\n', 'utf8')
  fs.writeFileSync(path.join(project, 'candidate.md'), '---\nname: demo\ndescription: demo.\n---\n\nBody.\n', 'utf8')
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  return { root, project, outside }
}

test('resolveReplayPath blocks parent traversal, absolute paths outside root, and symlinks', (t) => {
  const { project, outside } = makeSandbox(t)

  // Valid relative paths inside root succeed
  assert.equal(resolveReplayPath(project, '.', 'task.cwd'), project)
  assert.equal(resolveReplayPath(project, 'sub', 'task.cwd'), path.join(project, 'sub'))

  // Traversal and absolute paths outside root fail
  assert.throws(() => resolveReplayPath(project, '../outside', 'task.cwd'), ReplayError)
  assert.throws(() => resolveReplayPath(project, outside, 'task.cwd'), ReplayError)

  // Symlink directory pointing outside root fails
  const linkDir = path.join(project, 'escape-dir')
  fs.symlinkSync(outside, linkDir)
  assert.throws(() => resolveReplayPath(project, 'escape-dir', 'task.cwd'), /resolves outside project root/)
  assert.throws(() => resolveReplayPath(project, 'escape-dir/nonexistent', 'task.cwd'), /resolves outside project root/)

  // Symlink file pointing outside root fails
  const linkFile = path.join(project, 'escape-file.txt')
  fs.symlinkSync(path.join(outside, 'secret.txt'), linkFile)
  assert.throws(() => resolveReplayPath(project, 'escape-file.txt', 'candidate.artifact'), /resolves outside project root/)
})

test('runReplay rejects cwd and artifact paths escaping project root', (t) => {
  const { project, outside } = makeSandbox(t)
  const linkDir = path.join(project, 'linked-outside')
  fs.symlinkSync(outside, linkDir)
  const linkArtifact = path.join(project, 'linked-secret.txt')
  fs.symlinkSync(path.join(outside, 'secret.txt'), linkArtifact)

  const baseTask = {
    id: 'path-check',
    target: 'demo',
    baseline: { cmd: 'true' },
    candidate: { cmd: 'true && echo ok', artifact: 'candidate.md' },
  }

  for (const patch of [
    { cwd: '../outside' },
    { cwd: outside },
    { cwd: 'linked-outside' },
    { baseline: { cmd: 'true', cwd: '../outside' } },
    { candidate: { cmd: 'true && echo ok', cwd: 'linked-outside', artifact: 'candidate.md' } },
    { candidate: { cmd: 'true && echo ok', artifact: '../outside/secret.txt' } },
    { candidate: { cmd: 'true && echo ok', artifact: 'linked-secret.txt' } },
  ]) {
    const task = validateReplayTask({ ...baseTask, ...patch }, 'path-check')
    assert.throws(() => runReplay(task, { cwd: project }), ReplayError)
  }

  // Valid in-project run records evidence.level = 'local'
  const valid = validateReplayTask(baseTask, 'path-check')
  const run = runReplay(valid, { cwd: project })
  assert.equal(run.evidence.level, 'local')
  assert.equal(run.evidence.isolated, false)
  assert.equal(run.evidence.environmentHash, run.environmentHash)
})

test('computeContractHashes blocks symlinked parent directories escaping task cwd', (t) => {
  const { project, outside } = makeSandbox(t)
  fs.symlinkSync(outside, path.join(project, 'linked-fixtures'))

  assert.throws(
    () => computeContractHashes({ fixturePaths: ['linked-fixtures/secret.txt'] }, project, {}),
    ReplayError,
  )
})

test('evaluateReplayIsolation and isolatedExecutor classify local, container, isolated, and invalid', () => {
  const digest = `node:22-alpine@sha256:${'a'.repeat(64)}`
  assert.equal(evaluateReplayIsolation(null).level, 'invalid')
  assert.equal(evaluateReplayIsolation({ type: 'local' }).level, 'local')
  assert.equal(evaluateReplayIsolation({ type: 'local' }, { REPLAY_REQUIRE_ISOLATION: true }).isolated, false)

  // Docker with host network, rw mount, or missing mount is only `container`, never `isolated`
  assert.equal(evaluateReplayIsolation({ type: 'docker', image: digest, network: 'host', mount: 'ro', args: [] }).level, 'container')
  assert.equal(evaluateReplayIsolation({ type: 'docker', image: digest, network: 'none', mount: 'rw', args: [] }).level, 'container')
  assert.equal(evaluateReplayIsolation({ type: 'docker', image: digest, network: 'none', args: [] }).level, 'container')
  assert.equal(isolatedExecutor({ type: 'docker', image: digest, network: 'none', args: [] }), false)

  // Docker with tag-only image when digest is required is `container`
  const tagOnly = { type: 'docker', image: 'node:22-alpine', network: 'none', mount: 'snapshot', args: [] }
  assert.equal(evaluateReplayIsolation(tagOnly, { REPLAY_REQUIRE_IMAGE_DIGEST: false }).level, 'isolated')
  assert.equal(evaluateReplayIsolation(tagOnly, { REPLAY_REQUIRE_IMAGE_DIGEST: true }).level, 'container')

  // Fully pinned isolated docker
  const strong = { type: 'docker', image: digest, network: 'none', mount: 'snapshot', args: ['--cpus', '2'] }
  const res = evaluateReplayIsolation(strong, { REPLAY_REQUIRE_ISOLATION: true, REPLAY_REQUIRE_IMAGE_DIGEST: true })
  assert.equal(res.level, 'isolated')
  assert.equal(res.isolated, true)
  assert.equal(res.digestPinned, true)
  assert.deepEqual(res.reasons, [])
})
