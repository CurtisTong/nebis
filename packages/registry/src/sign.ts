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

import { verifyRelease } from './governance.js'
import { RegistryError } from './store.js'

export const SIGNATURE_FILE = 'nebis-team.sig'

const CANONICAL_KEY_ID = /^[a-f0-9]{16}$/

export function publicKeyFingerprintOf(publicKeyPem: string): string {
  const der = crypto.createPublicKey(publicKeyPem).export({ type: 'spki', format: 'der' })
  return `sha256:${crypto.createHash('sha256').update(der).digest('hex')}`
}

/**
 * Canonical cross-platform 16-hex key identifier derived from the SPKI DER
 * SHA-256 fingerprint. Invariant to PEM whitespace and line endings.
 */
export function keyIdOf(publicKeyPem: string): string {
  return publicKeyFingerprintOf(publicKeyPem).slice('sha256:'.length, 'sha256:'.length + 16)
}

export function generateSigningKeyPair() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519', {
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  })
  return {
    publicKeyPem: publicKey,
    privateKeyPem: privateKey,
    keyId: keyIdOf(String(publicKey)),
  }
}

export function signRelease(
  outDir: string,
  { privateKeyPem = '', publicKeyPem = null, keyId = null, publisher = null, approver = null, write = false }: {
    privateKeyPem?: string
    publicKeyPem?: string | null
    keyId?: string | null
    publisher?: string | null
    approver?: string | null
    write?: boolean
  } = {},
) {
  if (typeof privateKeyPem !== 'string' || !privateKeyPem.includes('BEGIN PRIVATE KEY')) {
    throw new RegistryError('signRelease requires a PEM-encoded Ed25519 private key')
  }
  const verified = verifyRelease(outDir)
  const privateKey = crypto.createPrivateKey(privateKeyPem)
  const derivedPubPem =
    publicKeyPem ?? crypto.createPublicKey(privateKey).export({ type: 'spki', format: 'pem' })
  const resolvedKeyId = keyId ?? keyIdOf(String(derivedPubPem))
  if (typeof resolvedKeyId !== 'string' || !CANONICAL_KEY_ID.test(resolvedKeyId)) {
    throw new RegistryError('signRelease keyId must be a 16-char lowercase hex SPKI key id')
  }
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

export function verifyReleaseSignature(
  outDir: string,
  { publicKeys = [] }: { publicKeys?: readonly string[] | Record<string, string> } = {},
) {
  const verified = verifyRelease(outDir)
  const sigFile = path.join(outDir, SIGNATURE_FILE)
  const stat = fs.lstatSync(sigFile, { throwIfNoEntry: false })
  if (!stat || !stat.isFile()) {
    throw new RegistryError(`missing signature file: ${SIGNATURE_FILE}`)
  }
  let rawEnvelope: unknown
  try {
    rawEnvelope = JSON.parse(fs.readFileSync(sigFile, 'utf8'))
  } catch {
    throw new RegistryError(`invalid signature JSON: ${SIGNATURE_FILE}`)
  }
  const envelope =
    rawEnvelope && typeof rawEnvelope === 'object' && !Array.isArray(rawEnvelope)
      ? (rawEnvelope as Record<string, unknown>)
      : null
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
  const declaredKeyId = envelope.keyId
  if (declaredKeyId !== undefined && declaredKeyId !== null) {
    if (typeof declaredKeyId !== 'string' || !CANONICAL_KEY_ID.test(declaredKeyId)) {
      throw new RegistryError('signature envelope keyId has invalid format (expected 16-char lowercase hex)')
    }
  }
  const payload = Buffer.from(`nebis-team/v1:${verified.id}:${verified.version}:${verified.digest}`, 'utf8')
  const sigBytes = Buffer.from(envelope.signature, 'base64')
  for (const pem of candidates) {
    if (typeof pem !== 'string' || !pem.includes('BEGIN PUBLIC KEY')) continue
    try {
      const pubKey = crypto.createPublicKey(pem)
      if (crypto.verify(null, payload, pubKey, sigBytes)) {
        const signerKeyId = keyIdOf(pem)
        const signerFingerprint = publicKeyFingerprintOf(pem)
        if (typeof declaredKeyId === 'string' && declaredKeyId !== signerKeyId) {
          throw new RegistryError(
            `signature envelope keyId (${declaredKeyId}) does not match verified signer (${signerKeyId})`,
          )
        }
        return {
          ok: true,
          keyId: signerKeyId,
          fingerprint: signerFingerprint,
          digest: verified.digest,
          version: verified.version,
          provenance: envelope.provenance ?? {},
        }
      }
    } catch (err) {
      if (err instanceof RegistryError) throw err
      /* try next key */
    }
  }
  throw new RegistryError('release signature verification failed against all trusted public keys')
}
