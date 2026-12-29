/**
 * Ed25519 release signature verification and canonical release digest for team
 * knowledge sources.
 */
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

import { sha256 } from './util.js'

function problem(kind: any, file: any, detail: any) {
  return { kind, file, detail }
}

function sortedObjectHash(value: any) {
  return sha256(JSON.stringify(value, (_: any, v: any) =>
    v && typeof v === 'object' && !Array.isArray(v)
      ? Object.fromEntries(Object.keys(v).sort().map((key: any) => [key, v[key]]))
      : v,
  ))
}

/**
 * The release digest is the same canonical hash @nebis/registry writes:
 * sha256 over {schema,id,version,metadataHash,skills}, so a manifest edited
 * after signing is rejected even if its `digest` field was left untouched.
 */
export function canonicalReleaseDigest(raw: any) {
  const { schema, id, version, digest, publishedAt, ...metadata } = raw
  const skills = Object.fromEntries(
    (Object.entries(metadata.skills ?? {}) as Array<[string, any]>)
      .filter(([, state]: [string, any]) => state && state.status !== 'revoked' && typeof state.sha256 === 'string')
      .map(([name, state]: [string, any]) => [name, state.sha256]),
  )
  const metadataHash = sortedObjectHash(metadata)
  return sortedObjectHash({ schema, id, version, metadataHash, skills })
}

function signatureFailure(kind: any, detail: any) {
  return { kind, detail }
}

export function publicKeyFingerprint(pem: any) {
  try {
    const key = crypto.createPublicKey(pem)
    const der = key.export({ type: 'spki', format: 'der' })
    return `sha256:${crypto.createHash('sha256').update(der).digest('hex')}`
  } catch {
    return null
  }
}

/**
 * Pure manifest signature verification: checks the manifest's release digest,
 * the signature envelope, and the Ed25519 signature against trusted keys. It
 * never touches the filesystem, environment, or network.
 *
 * `manifest` is the parsed manifest object, `trustedKeys` is the array of PEM
 * public keys from team policy, and `envelope` may be the parsed signature
 * object or raw signature JSON text. Returns null when valid, otherwise
 * `{ kind, detail }`; callers map this onto their file-scoped problem shape.
 */
export function verifyManifest(manifest: any, trustedKeys: any, { envelope, manifestFile = 'nebis-team.json', deniedKeys = [] }: any = {}) {
  let parsed = envelope
  if (typeof envelope === 'string') {
    try {
      parsed = JSON.parse(envelope)
    } catch {
      return signatureFailure('signature-invalid', 'nebis-team.sig is not valid JSON')
    }
  }
  const isManifestObject = manifest && typeof manifest === 'object' && !Array.isArray(manifest)
  const actualDigest = isManifestObject ? canonicalReleaseDigest(manifest) : null
  if (!isManifestObject || typeof manifest.digest !== 'string' || manifest.digest !== actualDigest) {
    return signatureFailure(
      'signature-invalid',
      `${manifestFile} digest does not match its recomputed release digest`,
    )
  }
  if (
    !parsed ||
    typeof parsed !== 'object' ||
    Array.isArray(parsed) ||
    parsed.schema !== 1 ||
    parsed.algorithm !== 'ed25519' ||
    typeof parsed.signature !== 'string' ||
    parsed.id !== manifest.id ||
    parsed.version !== manifest.version ||
    parsed.digest !== actualDigest
  ) {
    return signatureFailure('signature-invalid', `nebis-team.sig envelope does not match ${manifestFile}`)
  }
  // Trust anchors come only from the team policy; a local environment variable
  // must not be able to add a trusted signer in team mode.
  const keys = Array.isArray(trustedKeys) ? trustedKeys : []
  const deniedList = Array.isArray(deniedKeys) ? deniedKeys : []
  const deniedFingerprints = new Set(
    deniedList.map((pem: any) => publicKeyFingerprint(pem)).filter(Boolean),
  )
  const effectiveKeys = keys.filter((pem: any) => {
    const fingerprint = publicKeyFingerprint(pem)
    return fingerprint === null || !deniedFingerprints.has(fingerprint)
  })
  const payload = Buffer.from(`nebis-team/v1:${parsed.id}:${parsed.version}:${parsed.digest}`, 'utf8')
  const sigBytes = Buffer.from(parsed.signature, 'base64')
  for (const pem of effectiveKeys) {
    try {
      const pubKey = crypto.createPublicKey(pem)
      if (crypto.verify(null, payload, pubKey, sigBytes)) return null
    } catch {
      /* try next key */
    }
  }
  // A cryptographically valid signature from an explicitly denied key is a
  // different failure from a damaged envelope: the caller needs to see that the
  // signer itself is rejected, while still failing closed.
  for (const pem of deniedList) {
    try {
      const pubKey = crypto.createPublicKey(pem)
      if (crypto.verify(null, payload, pubKey, sigBytes)) {
        return signatureFailure(
          'signature-denied',
          'nebis-team.sig was signed by a public key denied by team policy',
        )
      }
    } catch {
      /* try next key */
    }
  }
  if (effectiveKeys.length === 0) {
    return signatureFailure(
      'signature-untrusted',
      'no trusted public keys configured to verify nebis-team.sig',
    )
  }
  return signatureFailure(
    'signature-invalid',
    'nebis-team.sig failed Ed25519 verification against trusted public keys',
  )
}

export function verifyTeamNodeSignature(root: any, manifest: any, effectivePolicy: any, manifestFile: any = 'nebis-team.json') {
  if (effectivePolicy?.skills?.requireSignature !== true) return null
  const sigFile = path.join(root, 'nebis-team.sig')
  if (!fs.existsSync(sigFile)) {
    return problem('signature-missing', sigFile, 'team policy requires a verified nebis-team.sig release signature')
  }
  let envelope: any
  try {
    envelope = JSON.parse(fs.readFileSync(sigFile, 'utf8'))
  } catch {
    return problem('signature-invalid', sigFile, 'nebis-team.sig is not valid JSON')
  }
  let raw: any
  try {
    raw = JSON.parse(fs.readFileSync(path.join(root, manifestFile), 'utf8'))
  } catch {
    return problem('signature-invalid', sigFile, `${manifestFile} could not be re-read for digest verification`)
  }
  const keys = Array.isArray(effectivePolicy?.skills?.trustedPublicKeys)
    ? effectivePolicy.skills.trustedPublicKeys
    : []
  const deniedKeys = Array.isArray(effectivePolicy?.skills?.deniedPublicKeys)
    ? effectivePolicy.skills.deniedPublicKeys
    : []
  const failure = verifyManifest(raw, keys, { envelope, manifestFile, deniedKeys })
  if (failure) return problem(failure.kind, sigFile, failure.detail)
  return null
}
