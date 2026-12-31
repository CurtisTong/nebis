/**
 * SPEC-22: environment fingerprints include inherited values and dependency manifests.
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { environmentDigest, environmentHash } from '../dist/replay.js'
import { buildReplayEnv } from '../dist/replay-contract.js'

test('REPLAY-013: changing HOME/NODE_PATH/JAVA_HOME values changes the environment hash', () => {
  const opts = {
    cwd: null,
    passed: ['PATH', 'HOME', 'NODE_PATH', 'JAVA_HOME'],
    explicit: [],
    envValues: { PATH: '/bin', HOME: '/home/a', NODE_PATH: '/opt/a', JAVA_HOME: '/jdk/a' },
  }
  const a = environmentDigest({ PATH: '/bin', HOME: '/home/a', NODE_PATH: '/opt/a', JAVA_HOME: '/jdk/a' }, { type: 'local' }, opts)
  const b = environmentDigest(
    { PATH: '/bin', HOME: '/home/b', NODE_PATH: '/opt/b', JAVA_HOME: '/jdk/b' },
    { type: 'local' },
    { ...opts, envValues: { PATH: '/bin', HOME: '/home/b', NODE_PATH: '/opt/b', JAVA_HOME: '/jdk/b' } },
  )
  assert.notEqual(a.envValuesHash, b.envValuesHash)
  assert.notEqual(environmentHash(a), environmentHash(b))
  assert.equal(a.envKeysHash, b.envKeysHash)
})

test('REPLAY-013: production path records inherited NODE_PATH without passing it to the child', () => {
  const parentA = { PATH: '/bin', HOME: '/home/a', NODE_PATH: '/opt/node-a', JAVA_HOME: '/jdk/a' }
  const parentB = { PATH: '/bin', HOME: '/home/a', NODE_PATH: '/opt/node-b', JAVA_HOME: '/jdk/a' }
  const builtA = buildReplayEnv({}, parentA)
  const builtB = buildReplayEnv({}, parentB)
  assert.equal(builtA.env.NODE_PATH, undefined, 'NODE_PATH stays scrubbed from the child env')
  assert.equal(builtB.env.NODE_PATH, undefined, 'NODE_PATH stays scrubbed from the child env')
  const optsA = { cwd: null, passed: builtA.passed, explicit: builtA.explicit, envValues: builtA.env }
  const optsB = { cwd: null, passed: builtB.passed, explicit: builtB.explicit, envValues: builtB.env }
  const a = environmentDigest(parentA, { type: 'local' }, optsA)
  const b = environmentDigest(parentB, { type: 'local' }, optsB)
  assert.ok(a.inheritedEnvHash, 'inheritedEnvHash records scrubbed runtime variables')
  assert.notEqual(a.inheritedEnvHash, b.inheritedEnvHash)
  assert.equal(a.envValuesHash, b.envValuesHash, 'the child env itself is identical')
  assert.notEqual(environmentHash(a), environmentHash(b))
})

test('REPLAY-013: a package.json change is reflected in the environment fingerprint', (t) => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'nebis-spec22-env-')))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'demo', version: '1.0.0' }))
  const a = environmentDigest({ PATH: '/bin' }, { type: 'local' }, { cwd: dir, passed: ['PATH'], explicit: [], envValues: { PATH: '/bin' } })
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'demo', version: '1.0.1' }))
  const b = environmentDigest({ PATH: '/bin' }, { type: 'local' }, { cwd: dir, passed: ['PATH'], explicit: [], envValues: { PATH: '/bin' } })
  assert.ok(a.manifestHash, 'manifestHash missing')
  assert.notEqual(a.manifestHash, b.manifestHash)
  assert.notEqual(environmentHash(a), environmentHash(b))
})
