/**
 * P1 Enhancements Verification:
 *   - N-008 / N-009: Pluggable RecallProvider & explainable score breakdown
 *   - N-012: Offline Ed25519 registry signing, verification, and tamper detection
 *   - N-014: Deterministic Release Manifest across all 7 workspace packages
 */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import { createHybridRecallProvider, resolveRecallProvider } from '../dist/recall-hybrid.js'
import { generateSigningKeyPair, signRelease, verifyReleaseSignature } from '../../registry/dist/sign.js'
import { buildReleaseManifest } from '../../../.github/scripts/release.mjs'

const repoRoot = path.resolve(fileURLToPath(new URL('../../../', import.meta.url)))
const registryBin = path.join(repoRoot, 'packages', 'registry', 'bin', 'nebis-registry.mjs')

test('N-008/N-009: RecallProvider abstraction returns explainable score breakdowns and supports custom providers', () => {
  const builtin = resolveRecallProvider()
  assert.equal(builtin.id, 'hybrid-offline')
  const scored = builtin.score(
    '数据库迁移 rollback',
    [
      { title: 'db-migration', text: 'Always test migration rollback before deploying.' },
      { title: 'css-grid', text: 'Use CSS grid for page layout.' },
    ],
    {},
  )
  assert.ok(scored[0].score > 0)
  assert.equal(typeof scored[0].breakdown?.lexical, 'number')
  assert.equal(typeof scored[0].breakdown?.bm25, 'number')
  assert.equal(typeof scored[0].breakdown?.bilingual, 'number')
  assert.equal(scored[1].score, 0)

  const custom = resolveRecallProvider({
    id: 'custom-mock',
    score: (_q, docs) => docs.map(() => ({ score: 42, breakdown: { custom: 42 } })),
  })
  assert.equal(custom.id, 'custom-mock')
  assert.equal(custom.score('anything', [{ label: 'a', content: 'b' }])[0].score, 42)
  assert.equal(createHybridRecallProvider().id, 'hybrid-offline')
})

test('N-012: Registry Ed25519 offline signing verifies intact releases and fails closed on tampering or untrusted keys', (t) => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'nebis-n012-')))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))

  const body = '---\nname: sec-policy\ndescription: security policy.\n---\n\nAlways validate input.\n'
  const makeStore = (name) => {
    const dir = path.join(root, name, '.nebis')
    fs.mkdirSync(path.join(dir, 'skills', 'sec-policy'), { recursive: true })
    fs.writeFileSync(path.join(dir, 'skills', 'sec-policy', 'SKILL.md'), body, 'utf8')
    return dir
  }
  const s1 = makeStore('a')
  const s2 = makeStore('b')
  const outDir = path.join(root, 'team-out')

  const pub = spawnSync(
    process.execPath,
    [registryBin, 'publish', '--from', `${s1},${s2}`, '--out', outDir, '--id', 'sec', '--name', 'Sec', '--write'],
    { cwd: root, encoding: 'utf8' },
  )
  assert.equal(pub.status, 0, pub.stderr)

  const kp = generateSigningKeyPair()
  const untrusted = generateSigningKeyPair()

  const signed = signRelease(outDir, {
    privateKeyPem: kp.privateKeyPem,
    publisher: 'ci-bot',
    approver: 'security-lead',
    write: true,
  })
  assert.equal(signed.written, true)
  assert.equal(signed.envelope.algorithm, 'ed25519')
  assert.equal(signed.envelope.provenance.approver, 'security-lead')

  // Valid key verifies
  const ok = verifyReleaseSignature(outDir, { publicKeys: [kp.publicKeyPem] })
  assert.equal(ok.ok, true)
  assert.equal(ok.keyId, kp.keyId)

  // Untrusted key fails closed
  assert.throws(
    () => verifyReleaseSignature(outDir, { publicKeys: [untrusted.publicKeyPem] }),
    /signature verification failed/,
  )

  // F-03: envelope keyId must be canonical 16-hex and bound to the verified signer.
  // signRelease accepts any caller-provided 16-hex keyId; verification rejects the mismatch.
  signRelease(outDir, { privateKeyPem: kp.privateKeyPem, keyId: untrusted.keyId, write: true })
  assert.throws(
    () => verifyReleaseSignature(outDir, { publicKeys: [kp.publicKeyPem] }),
    /does not match verified signer/,
  )
  assert.throws(
    () => signRelease(outDir, { privateKeyPem: kp.privateKeyPem, keyId: `sha256:${'a'.repeat(64)}`, write: true }),
    /keyId must be a 16-char lowercase hex/,
  )
  // Re-sign with the canonical keyId for the tampered-body check below.
  signRelease(outDir, { privateKeyPem: kp.privateKeyPem, write: true })

  // Tampered skill body fails closed even with trusted key
  fs.writeFileSync(path.join(outDir, 'skills', 'sec-policy', 'SKILL.md'), `${body}\nTampered.\n`, 'utf8')
  assert.throws(
    () => verifyReleaseSignature(outDir, { publicKeys: [kp.publicKeyPem] }),
    /digest mismatch/,
  )
})

test('N-014: buildReleaseManifest produces consistent 7-package & v1-contract compatibility matrix', () => {
  const manifest = buildReleaseManifest({ rootDir: repoRoot, gitSha: 'deadbeef' })
  assert.equal(manifest.schema, 1)
  assert.equal(manifest.node, '>=20')
  assert.equal(manifest.contracts.team, 'nebis-team/v1')
  assert.equal(manifest.contracts.mcp, 'nebis-mcp/v1')
  assert.equal(manifest.contracts.data, 'nebis-data/v1')
  assert.equal(Object.keys(manifest.packages).length, 7)
  assert.equal(manifest.packages['@nebis/cli'].version, manifest.packages['@nebis/nebis'].version)
  assert.equal(manifest.kernel, manifest.packages['@nebis/cli'].version)
  assert.equal(manifest.coreLockstep.cli, manifest.kernel)
  assert.equal(manifest.coreLockstep.nebis, manifest.kernel)
  assert.equal(manifest.coreLockstep.dep, manifest.kernel)
})
