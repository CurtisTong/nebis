/**
 * Phase 2 Replay Security & Isolation Tests (NEBIS-005 / 4.2 / 5.2).
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import {
  ReplayError,
  assertDockerAvailable,
  resolveEffectiveReplayPolicy,
  runReplay,
  validateReplayTask,
  verifyReplayContract,
} from '../src/replay.mjs'

const DIGEST_IMAGE = `node:22-alpine@sha256:${'b'.repeat(64)}`

function makeTask(overrides = {}) {
  return validateReplayTask(
    {
      id: 'rt-iso',
      target: 'iso-skill',
      runs: 3,
      score: { type: 'exit' },
      baseline: { cmd: 'false' },
      candidate: { cmd: 'true' },
      ...overrides,
    },
    'rt-iso',
  )
}

test('NEBIS-005: team mandatory isolation rejects local, network!=none, rw mount, and non-digest image before spawn', (t) => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'nebis-p2-iso-')))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const marker = path.join(root, 'should-not-exist.txt')
  const markerCmd = `touch ${JSON.stringify(marker)}`

  const strictConfig = {
    REPLAY_REQUIRE_ISOLATION: true,
    REPLAY_REQUIRE_IMAGE_DIGEST: true,
    __teamState: { policyHash: 'a'.repeat(64), replayPolicyHash: 'c'.repeat(64) },
  }

  // 1. Task local -> rejected before spawn
  assert.throws(
    () => runReplay(makeTask({ baseline: { cmd: markerCmd }, executor: { type: 'local' } }), { cwd: root, config: strictConfig }),
    ReplayError,
  )
  // 2. Docker network enabled -> rejected before spawn
  assert.throws(
    () =>
      runReplay(
        makeTask({
          baseline: { cmd: markerCmd },
          executor: { type: 'docker', image: DIGEST_IMAGE, network: 'bridge', mount: 'ro' },
        }),
        { cwd: root, config: strictConfig },
      ),
    /network/,
  )
  // 3. Docker rw mount -> rejected before spawn
  assert.throws(
    () =>
      runReplay(
        makeTask({
          baseline: { cmd: markerCmd },
          executor: { type: 'docker', image: DIGEST_IMAGE, network: 'none', mount: 'rw' },
        }),
        { cwd: root, config: strictConfig },
      ),
    /mount/,
  )
  // 4. Non-digest image when digest required -> rejected before spawn
  assert.throws(
    () =>
      runReplay(
        makeTask({
          baseline: { cmd: markerCmd },
          executor: { type: 'docker', image: 'node:22-alpine', network: 'none', mount: 'ro' },
        }),
        { cwd: root, config: strictConfig },
      ),
    /digest/,
  )
  // 5. Invalid team manifest -> rejected before spawn
  assert.throws(
    () => resolveEffectiveReplayPolicy(makeTask({ executor: { type: 'local' } }), { teamPolicyInvalid: true }),
    /team-manifest-invalid/,
  )
  assert.equal(fs.existsSync(marker), false, 'no subprocess may spawn when policy validation fails')
})

test('NEBIS-005: Docker unavailable under mandatory isolation fails closed and never falls back to local', (t) => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'nebis-p2-nodocker-')))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const marker = path.join(root, 'local-fallback.txt')
  const task = makeTask({
    baseline: { cmd: `touch ${JSON.stringify(marker)}` },
    executor: { type: 'docker', image: DIGEST_IMAGE, network: 'none', mount: 'ro' },
  })
  const strictConfig = {
    REPLAY_REQUIRE_ISOLATION: true,
    REPLAY_REQUIRE_IMAGE_DIGEST: true,
  }
  const unavailableProbe = () => ({ ok: false, detail: 'ENOENT' })

  assert.throws(() => assertDockerAvailable(unavailableProbe), /docker-unavailable/)
  assert.throws(
    () => runReplay(task, { cwd: root, config: strictConfig, checkDocker: true, dockerProbe: unavailableProbe }),
    /docker-unavailable/,
  )
  assert.equal(fs.existsSync(marker), false, 'must never fall back to local execution when Docker is unavailable')
})

test('NEBIS-005/014: effectivePolicyHash changes on policy drift and invalidates old Replay Evidence', () => {
  const task = makeTask({
    executor: { type: 'docker', image: DIGEST_IMAGE, network: 'none', mount: 'ro' },
  })
  const policyV1 = {
    REPLAY_REQUIRE_ISOLATION: true,
    REPLAY_REQUIRE_IMAGE_DIGEST: true,
    __teamState: { policyHash: '1'.repeat(64), replayPolicyHash: '2'.repeat(64) },
  }
  const policyV2 = {
    REPLAY_REQUIRE_ISOLATION: true,
    REPLAY_REQUIRE_IMAGE_DIGEST: true,
    __teamState: { policyHash: '3'.repeat(64), replayPolicyHash: '4'.repeat(64) },
  }

  const eff1 = resolveEffectiveReplayPolicy(task, policyV1)
  const eff2 = resolveEffectiveReplayPolicy(task, policyV2)
  assert.notEqual(eff1.effectivePolicyHash, eff2.effectivePolicyHash)

  const fakeRunFromV1 = {
    effectivePolicyHash: eff1.effectivePolicyHash,
    evidence: { replayPolicyHash: policyV1.__teamState.replayPolicyHash, effectivePolicyHash: eff1.effectivePolicyHash },
    contract: { effectivePolicyHash: eff1.effectivePolicyHash },
  }
  assert.equal(
    verifyReplayContract(fakeRunFromV1, task, process.cwd(), { config: policyV1, expectedEffectivePolicyHash: eff1.effectivePolicyHash }).ok,
    true,
  )
  const driftedByConfig = verifyReplayContract(fakeRunFromV1, task, process.cwd(), { config: policyV2 })
  assert.equal(driftedByConfig.ok, false)
  assert.equal(driftedByConfig.reason, 'replay-policy-changed')

  const driftedByHash = verifyReplayContract(fakeRunFromV1, task, process.cwd(), {
    expectedEffectivePolicyHash: eff2.effectivePolicyHash,
  })
  assert.equal(driftedByHash.ok, false)
  assert.equal(driftedByHash.reason, 'replay-policy-changed')
})
