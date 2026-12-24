/**
 * N-012: Offline Ed25519 Supply-Chain Signing & Verification for Team Releases.
 *
 * Uses Node.js 20+ built-in `node:crypto` (zero external dependencies, zero
 * network calls). Signs the canonical release digest produced by `verifyRelease`
 * so tampered manifests, skills, or governance metadata fail closed.
 */
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

import { verifyRelease } from './governance.mjs'
import { RegistryError } from './store.mjs'

export const SIGNATURE_FILE = 'nebis-team.sig'

export function keyIdOf(publicKeyPem) {
  return crypto.createHash('sha256').update(String(publicKeyPem).trim(), 'utf8').digest('hex').slice(0, 16)
}

export function generateSigningKeyPair() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519', {
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  })
  return {
    publicKeyPem: publicKey,
    privateKeyPem: privateKey,
    keyId: keyIdOf(publicKey),
  }
}

export function signRelease(
  outDir,
  { privateKeyPem, publicKeyPem = null, keyId = null, publisher = null, approver = null, enforceFourEyes = true, write = false } = {},
) {
  if (typeof privateKeyPem !== 'string' || !privateKeyPem.includes('BEGIN PRIVATE KEY')) {
    throw new RegistryError('signRelease requires a PEM-encoded Ed25519 private key')
  }
  if (
    enforceFourEyes &&
    typeof publisher === 'string' &&
    typeof approver === 'string' &&
    publisher.trim() !== '' &&
    publisher.trim().toLowerCase() === approver.trim().toLowerCase()
  ) {
    throw new RegistryError('four-eyes violation: publisher and approver must be distinct identities')
  }
  const verified = verifyRelease(outDir)
  const privateKey = crypto.createPrivateKey(privateKeyPem)
  const derivedPubPem =
    publicKeyPem ?? crypto.createPublicKey(privateKey).export({ type: 'spki', format: 'pem' })
  const resolvedKeyId = keyId ?? keyIdOf(derivedPubPem)
  const payload = Buffer.from(`nebis-team/v1:${verified.id}:${verified.version}:${verified.digest}`, 'utf8')
  const signature = crypto.sign(null, payload, privateKey).toString('base64')
  const envelope = {
    schema: 1,
    algorithm: 'ed25519',
    keyId: resolvedKeyId,
    id: verified.id,
    version: verified.version,
    digest: verified.digest,
    signature,
    signedAt: new Date().toISOString(),
    provenance: {
      ...(publisher ? { publisher } : {}),
      ...(approver ? { approver } : {}),
    },
  }
  const sigFile = path.join(outDir, SIGNATURE_FILE)
  if (write) {
    fs.writeFileSync(sigFile, `${JSON.stringify(envelope, null, 2)}\n`, 'utf8')
  }
  return { file: sigFile, written: write, envelope }
}

export function verifyReleaseSignature(outDir, { publicKeys = [] } = {}) {
  const verified = verifyRelease(outDir)
  const sigFile = path.join(outDir, SIGNATURE_FILE)
  const stat = fs.lstatSync(sigFile, { throwIfNoEntry: false })
  if (!stat || !stat.isFile()) {
    throw new RegistryError(`missing signature file: ${SIGNATURE_FILE}`)
  }
  let envelope
  try {
    envelope = JSON.parse(fs.readFileSync(sigFile, 'utf8'))
  } catch {
    throw new RegistryError(`invalid signature JSON: ${SIGNATURE_FILE}`)
  }
  if (
    !envelope ||
    envelope.schema !== 1 ||
    envelope.algorithm !== 'ed25519' ||
    typeof envelope.signature !== 'string' ||
    envelope.digest !== verified.digest ||
    envelope.id !== verified.id ||
    envelope.version !== verified.version
  ) {
    throw new RegistryError('signature envelope does not match verified release manifest')
  }
  const candidates = Array.isArray(publicKeys)
    ? publicKeys
    : publicKeys && typeof publicKeys === 'object'
      ? Object.values(publicKeys)
      : []
  if (candidates.length === 0) {
    throw new RegistryError('no trusted public keys supplied for signature verification')
  }
  const payload = Buffer.from(`nebis-team/v1:${verified.id}:${verified.version}:${verified.digest}`, 'utf8')
  const sigBytes = Buffer.from(envelope.signature, 'base64')
  for (const pem of candidates) {
    if (typeof pem !== 'string' || !pem.includes('BEGIN PUBLIC KEY')) continue
    try {
      const pubKey = crypto.createPublicKey(pem)
      if (crypto.verify(null, payload, pubKey, sigBytes)) {
        return {
          ok: true,
          keyId: keyIdOf(pem),
          digest: verified.digest,
          version: verified.version,
          provenance: envelope.provenance ?? {},
        }
      }
    } catch {
      /* try next key */
    }
  }
  throw new RegistryError('release signature verification failed against all trusted public keys')
}
