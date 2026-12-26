import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import {
  canonicalReleaseDigest,
  verifyManifest,
  verifyTeamNodeSignature,
} from '../src/team-signature.mjs'

function baseManifest() {
  return {
    schema: 1,
    id: 'team-example',
    version: '1.0.0',
    name: 'Example Team',
    skills: {
      alpha: { status: 'active', sha256: 'a'.repeat(64) },
    },
  }
}

function signEnvelope(manifest, privateKey) {
  const payload = Buffer.from(
    `nebis-team/v1:${manifest.id}:${manifest.version}:${manifest.digest}`,
    'utf8',
  )
  const signature = crypto.sign(null, payload, privateKey).toString('base64')
  return {
    schema: 1,
    algorithm: 'ed25519',
    id: manifest.id,
    version: manifest.version,
    digest: manifest.digest,
    signature,
  }
}

function signedFixture(overrides = {}) {
  const manifest = { ...baseManifest(), ...overrides }
  manifest.digest = canonicalReleaseDigest(manifest)
  const keys = crypto.generateKeyPairSync('ed25519')
  const envelope = signEnvelope(manifest, keys.privateKey)
  const publicKeyPem = keys.publicKey.export({ type: 'spki', format: 'pem' })
  return { manifest, keys, envelope, publicKeyPem }
}

test('verifyManifest accepts valid parsed and raw JSON envelopes', () => {
  const { manifest, envelope, publicKeyPem } = signedFixture()
  assert.equal(verifyManifest(manifest, [publicKeyPem], { envelope }), null)
  assert.equal(verifyManifest(manifest, [publicKeyPem], { envelope: JSON.stringify(envelope) }), null)
})

test('verifyManifest rejects tampered manifest digests', () => {
  const { manifest, envelope, publicKeyPem } = signedFixture()
  const tampered = { ...manifest, name: 'Tampered Team' }
  assert.deepEqual(verifyManifest(tampered, [publicKeyPem], { envelope }), {
    kind: 'signature-invalid',
    detail: 'nebis-team.json digest does not match its recomputed release digest',
  })
  const wrongDigest = { ...manifest, digest: '0'.repeat(64) }
  assert.deepEqual(verifyManifest(wrongDigest, [publicKeyPem], { envelope }), {
    kind: 'signature-invalid',
    detail: 'nebis-team.json digest does not match its recomputed release digest',
  })
  const missingDigest = { ...manifest }
  delete missingDigest.digest
  assert.deepEqual(verifyManifest(missingDigest, [publicKeyPem], { envelope }), {
    kind: 'signature-invalid',
    detail: 'nebis-team.json digest does not match its recomputed release digest',
  })
})

test('verifyManifest rejects envelopes with mismatched schema, algorithm, id, version, or digest', () => {
  const { manifest, envelope, publicKeyPem } = signedFixture()
  const mismatch = {
    kind: 'signature-invalid',
    detail: 'nebis-team.sig envelope does not match nebis-team.json',
  }
  for (const bad of [
    { ...envelope, schema: 2 },
    { ...envelope, algorithm: 'rsa' },
    { ...envelope, signature: 123 },
    { ...envelope, id: 'other-team' },
    { ...envelope, version: '2.0.0' },
    { ...envelope, digest: '0'.repeat(64) },
  ]) {
    assert.deepEqual(verifyManifest(manifest, [publicKeyPem], { envelope: bad }), mismatch)
  }
  assert.deepEqual(verifyManifest(manifest, [publicKeyPem], { envelope: null }), mismatch)
})

test('verifyManifest rejects malformed signature envelopes and signatures', () => {
  const { manifest, envelope, publicKeyPem } = signedFixture()
  assert.deepEqual(
    verifyManifest(manifest, [publicKeyPem], { envelope: '{not valid json' }),
    { kind: 'signature-invalid', detail: 'nebis-team.sig is not valid JSON' },
  )
  assert.deepEqual(
    verifyManifest(manifest, [publicKeyPem], { envelope: { ...envelope, signature: 'AAAA' } }),
    {
      kind: 'signature-invalid',
      detail: 'nebis-team.sig failed Ed25519 verification against trusted public keys',
    },
  )
})

test('verifyManifest rejects untrusted keys and missing trusted keys', () => {
  const { manifest, envelope, publicKeyPem } = signedFixture()
  const otherKeys = crypto.generateKeyPairSync('ed25519')
  const otherPublicKeyPem = otherKeys.publicKey.export({ type: 'spki', format: 'pem' })
  const untrusted = verifyManifest(manifest, [otherPublicKeyPem], { envelope })
  assert.deepEqual(untrusted, {
    kind: 'signature-invalid',
    detail: 'nebis-team.sig failed Ed25519 verification against trusted public keys',
  })
  const failed = {
    kind: 'signature-invalid',
    detail: 'nebis-team.sig failed Ed25519 verification against trusted public keys',
  }
  // Invalid PEM entries are skipped while later trusted keys are still tried.
  assert.deepEqual(verifyManifest(manifest, ['not a key', publicKeyPem], { envelope }), null)
  assert.deepEqual(verifyManifest(manifest, ['not a key'], { envelope }), failed)

  const missing = {
    kind: 'signature-untrusted',
    detail: 'no trusted public keys configured to verify nebis-team.sig',
  }
  assert.deepEqual(verifyManifest(manifest, [], { envelope }), missing)
  assert.deepEqual(verifyManifest(manifest, undefined, { envelope }), missing)
})

test('verifyManifest fails closed when no signature envelope is supplied', () => {
  const { manifest, publicKeyPem } = signedFixture()
  assert.deepEqual(verifyManifest(manifest, [publicKeyPem]), {
    kind: 'signature-invalid',
    detail: 'nebis-team.sig envelope does not match nebis-team.json',
  })
})

test('verifyTeamNodeSignature preserves file-based signature problem semantics', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nebis-team-signature-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const sigFile = path.join(root, 'nebis-team.sig')
  const manifestFile = path.join(root, 'nebis-team.json')
  const { manifest, envelope, publicKeyPem } = signedFixture()
  const policy = { skills: { requireSignature: true, trustedPublicKeys: [publicKeyPem] } }

  // Policy disabled or missing returns null without reading any files.
  assert.equal(verifyTeamNodeSignature(root, manifest, {}), null)
  assert.equal(
    verifyTeamNodeSignature(root, manifest, { skills: { requireSignature: false } }),
    null,
  )

  fs.writeFileSync(manifestFile, JSON.stringify(manifest))
  assert.deepEqual(verifyTeamNodeSignature(root, manifest, policy), {
    kind: 'signature-missing',
    file: sigFile,
    detail: 'team policy requires a verified nebis-team.sig release signature',
  })

  fs.writeFileSync(sigFile, '{not valid json')
  assert.deepEqual(verifyTeamNodeSignature(root, manifest, policy), {
    kind: 'signature-invalid',
    file: sigFile,
    detail: 'nebis-team.sig is not valid JSON',
  })

  fs.writeFileSync(sigFile, JSON.stringify(envelope))
  fs.rmSync(manifestFile)
  assert.deepEqual(verifyTeamNodeSignature(root, manifest, policy), {
    kind: 'signature-invalid',
    file: sigFile,
    detail: 'nebis-team.json could not be re-read for digest verification',
  })

  fs.writeFileSync(manifestFile, JSON.stringify({ ...manifest, name: 'Tampered Team' }))
  assert.deepEqual(verifyTeamNodeSignature(root, manifest, policy), {
    kind: 'signature-invalid',
    file: sigFile,
    detail: 'nebis-team.json digest does not match its recomputed release digest',
  })

  fs.writeFileSync(manifestFile, JSON.stringify(manifest))
  assert.deepEqual(
    verifyTeamNodeSignature(root, manifest, { skills: { requireSignature: true } }),
    {
      kind: 'signature-untrusted',
      file: sigFile,
      detail: 'no trusted public keys configured to verify nebis-team.sig',
    },
  )

  assert.equal(verifyTeamNodeSignature(root, manifest, policy), null)

  const customManifestFile = 'custom-team.json'
  fs.writeFileSync(path.join(root, customManifestFile), JSON.stringify(manifest))
  assert.equal(
    verifyTeamNodeSignature(root, manifest, policy, customManifestFile),
    null,
  )
})
