import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import {
  canonicalReleaseDigest,
  publicKeyFingerprint,
  publicKeyId,
  verifyManifest,
  verifyManifestResult,
  verifyTeamNodeSignature,
  verifyTeamNodeSignatureResult,
} from '../dist/team-signature.js'
import { diagnoseTeamSkills } from '../dist/skill-trust.js'
import { validateTeamRepo } from '../dist/team-validate.js'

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

test('F-03: verifyManifestResult binds keyId and fingerprint to the actual verified public key', () => {
  const keyA = crypto.generateKeyPairSync('ed25519')
  const keyB = crypto.generateKeyPairSync('ed25519')
  const pubA = keyA.publicKey.export({ type: 'spki', format: 'pem' })
  const pubB = keyB.publicKey.export({ type: 'spki', format: 'pem' })
  const idA = publicKeyId(pubA)
  const fpA = publicKeyFingerprint(pubA)
  const idB = publicKeyId(pubB)
  const fpB = publicKeyFingerprint(pubB)
  assert.match(idA, /^[a-f0-9]{16}$/)
  assert.match(fpA, /^sha256:[a-f0-9]{64}$/)
  assert.notEqual(idA, idB)

  const manifest = { ...baseManifest() }
  manifest.digest = canonicalReleaseDigest(manifest)

  // 1. Key A signs, envelope declares Key A -> verified, reports A
  const envA = { ...signEnvelope(manifest, keyA.privateKey), keyId: idA }
  const resA = verifyManifestResult(manifest, [pubB, pubA], { envelope: envA })
  assert.equal(resA.ok, true, JSON.stringify(resA))
  assert.equal(resA.signerKeyId, idA)
  assert.equal(resA.signerFingerprint, fpA)
  assert.equal(resA.keyIdStatus, 'matched')
  assert.equal(resA.reason, null)

  // 2. Key A signs, envelope keyId tampered to Key B -> fail closed (NEVER reports B)
  const envSpoofed = { ...signEnvelope(manifest, keyA.privateKey), keyId: idB }
  const resSpoofed = verifyManifestResult(manifest, [pubA, pubB], { envelope: envSpoofed })
  assert.equal(resSpoofed.ok, false)
  assert.equal(resSpoofed.reason, 'signature-key-mismatch')
  assert.notEqual(resSpoofed.signerKeyId, idB)
  assert.equal(resSpoofed.signerKeyId, null)
  assert.equal(verifyManifest(manifest, [pubA, pubB], { envelope: envSpoofed })?.kind, 'signature-key-mismatch')

  // 3. Key A signs, envelope keyId omitted -> explicit legacy compatibility status, reports verified Key A
  const envMissingId = signEnvelope(manifest, keyA.privateKey)
  const resLegacy = verifyManifestResult(manifest, [pubB, pubA], { envelope: envMissingId })
  assert.equal(resLegacy.ok, true, JSON.stringify(resLegacy))
  assert.equal(resLegacy.signerKeyId, idA)
  assert.equal(resLegacy.signerFingerprint, fpA)
  assert.equal(resLegacy.keyIdStatus, 'missing-legacy')

  // 4. Key A is denied, Key B is trusted -> Key A signature is still rejected with signature-denied
  const resDenied = verifyManifestResult(manifest, [pubA, pubB], {
    envelope: envA,
    deniedKeys: [pubA],
  })
  assert.equal(resDenied.ok, false)
  assert.equal(resDenied.reason, 'signature-denied')
  assert.equal(resDenied.signerKeyId, null)

  // 5. Multiple trusted keys: Key B signs -> returns Key B's verified identity
  const envB = { ...signEnvelope(manifest, keyB.privateKey), keyId: idB }
  const resB = verifyManifestResult(manifest, [pubA, pubB], { envelope: envB })
  assert.equal(resB.ok, true)
  assert.equal(resB.signerKeyId, idB)
  assert.equal(resB.signerFingerprint, fpB)

  // 6. Malformed / uppercase / whitespace / non-canonical fingerprint keyId -> rejected fail closed
  for (const badKeyId of [
    idA.toUpperCase(),
    ` ${idA}`,
    `${idA} `,
    'test-key',
    '',
    123,
    'sha256:ZZZZ',
    fpA,
  ]) {
    const badRes = verifyManifestResult(manifest, [pubA], {
      envelope: { ...signEnvelope(manifest, keyA.privateKey), keyId: badKeyId },
    })
    assert.equal(badRes.ok, false, `expected reject for keyId=${JSON.stringify(badKeyId)}`)
    assert.equal(badRes.reason, 'signature-key-id-invalid', `reason for keyId=${JSON.stringify(badKeyId)}`)
    assert.equal(badRes.signerKeyId, null)
  }
})

test('F-03: Trust Report signatureKeyId comes strictly from verified signer and never from unverified envelope JSON', (t) => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'nebis-f03-trust-')))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const home = path.join(root, 'home')
  const team = path.join(root, 'team')
  fs.mkdirSync(home, { recursive: true })
  fs.mkdirSync(path.join(team, 'assets'), { recursive: true })
  fs.mkdirSync(path.join(team, 'skills', 'alpha'), { recursive: true })
  fs.writeFileSync(path.join(team, 'assets', 'index.json'), JSON.stringify({ pages: {} }))
  const body = '---\nname: alpha\ndescription: alpha skill\n---\n\nRun checks.\n'
  fs.writeFileSync(path.join(team, 'skills', 'alpha', 'SKILL.md'), body)

  const keyA = crypto.generateKeyPairSync('ed25519')
  const keyB = crypto.generateKeyPairSync('ed25519')
  const pubA = keyA.publicKey.export({ type: 'spki', format: 'pem' })
  const pubB = keyB.publicKey.export({ type: 'spki', format: 'pem' })
  const idA = publicKeyId(pubA)
  const fpA = publicKeyFingerprint(pubA)
  const idB = publicKeyId(pubB)

  const manifest = {
    schema: 1,
    id: 'team-f03',
    name: 'F-03 Team',
    version: '1.0.0',
    policy: {
      skills: {
        requireSignature: true,
        trustedPublicKeys: [pubA, pubB],
      },
    },
    skills: {
      alpha: { status: 'published', sha256: crypto.createHash('sha256').update(body).digest('hex') },
    },
  }
  manifest.digest = canonicalReleaseDigest(manifest)
  fs.writeFileSync(path.join(team, 'nebis-team.json'), JSON.stringify(manifest, null, 2))

  // Case 1: Key A signs with matching keyId -> Trust Report displays verified A
  fs.writeFileSync(
    path.join(team, 'nebis-team.sig'),
    JSON.stringify({ ...signEnvelope(manifest, keyA.privateKey), keyId: idA }, null, 2),
  )
  const nodeRes = verifyTeamNodeSignatureResult(team, manifest, manifest.policy)
  assert.equal(nodeRes.ok, true)
  assert.equal(nodeRes.signerKeyId, idA)
  assert.equal(nodeRes.signerFingerprint, fpA)

  const goodReport = diagnoseTeamSkills({ root: team, home, env: { NEBIS_TEAM_DIR: team } })
  assert.equal(goodReport.ok, true, JSON.stringify(goodReport.source.problems))
  assert.equal(goodReport.source.signatureKeyId, idA)
  assert.equal(goodReport.source.signatureFingerprint, fpA)

  const goodValidated = validateTeamRepo({ dir: team })
  assert.equal(goodValidated.ok, true, JSON.stringify(goodValidated.payload.errors))
  assert.equal(goodValidated.payload.skillTrust.source.signatureKeyId, idA)

  // Case 2: Key A signs, envelope keyId tampered to Key B -> rejected, report NEVER shows B
  fs.writeFileSync(
    path.join(team, 'nebis-team.sig'),
    JSON.stringify({ ...signEnvelope(manifest, keyA.privateKey), keyId: idB }, null, 2),
  )
  const badReport = diagnoseTeamSkills({ root: team, home, env: { NEBIS_TEAM_DIR: team } })
  assert.equal(badReport.ok, false)
  assert.equal(badReport.source.usable, false)
  assert.equal(badReport.source.signatureKeyId, null)
  assert.notEqual(badReport.source.signatureKeyId, idB)
  assert.ok(badReport.source.problems.some((p) => p.code === 'signature-key-mismatch'), JSON.stringify(badReport.source.problems))

  const badValidated = validateTeamRepo({ dir: team })
  assert.equal(badValidated.ok, false)
  assert.equal(badValidated.payload.skillTrust.source.signatureKeyId, null)
  assert.ok(badValidated.payload.errors.some((e) => e.code === 'signature-key-mismatch'))

  // Case 3: Key A signs, envelope keyId omitted -> legacy compat reports verified A (never null/spoofed)
  fs.writeFileSync(
    path.join(team, 'nebis-team.sig'),
    JSON.stringify(signEnvelope(manifest, keyA.privateKey), null, 2),
  )
  const legacyReport = diagnoseTeamSkills({ root: team, home, env: { NEBIS_TEAM_DIR: team } })
  assert.equal(legacyReport.ok, true)
  assert.equal(legacyReport.source.signatureKeyId, idA)
  assert.equal(legacyReport.source.signatureFingerprint, fpA)
  assert.equal(legacyReport.source.signatureKeyIdStatus, 'missing-legacy')
})
