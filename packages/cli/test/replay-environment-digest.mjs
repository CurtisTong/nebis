/**
 * SPEC-22: environment fingerprints include inherited values and dependency manifests.
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { environmentDigest, environmentHash } from '../dist/replay.js'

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
