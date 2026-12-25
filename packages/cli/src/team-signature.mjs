/**
 * Ed25519 release signature verification and canonical release digest for team
 * knowledge sources.
 */
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

import { sha256 } from './util.mjs'

function problem(kind, file, detail) {
  return { kind, file, detail }
}

function sortedObjectHash(value) {
  return sha256(JSON.stringify(value, (_, v) =>
    v && typeof v === 'object' && !Array.isArray(v)
      ? Object.fromEntries(Object.keys(v).sort().map((key) => [key, v[key]]))
      : v,
  ))
}

/**
 * The release digest is the same canonical hash @nebis/registry writes:
 * sha256 over {schema,id,version,metadataHash,skills}, so a manifest edited
 * after signing is rejected even if its `digest` field was left untouched.
 */
export function canonicalReleaseDigest(raw) {
  const { schema, id, version, digest, publishedAt, ...metadata } = raw
  const skills = Object.fromEntries(
    Object.entries(metadata.skills ?? {})
      .filter(([, state]) => state && state.status !== 'revoked' && typeof state.sha256 === 'string')
      .map(([name, state]) => [name, state.sha256]),
  )
  const metadataHash = sortedObjectHash(metadata)
  return sortedObjectHash({ schema, id, version, metadataHash, skills })
}

export function verifyTeamNodeSignature(root, manifest, effectivePolicy, manifestFile = 'nebis-team.json') {
  if (effectivePolicy?.skills?.requireSignature !== true) return null
  const sigFile = path.join(root, 'nebis-team.sig')
  if (!fs.existsSync(sigFile)) {
    return problem('signature-missing', sigFile, 'team policy requires a verified nebis-team.sig release signature')
  }
  let envelope
  try {
    envelope = JSON.parse(fs.readFileSync(sigFile, 'utf8'))
  } catch {
    return problem('signature-invalid', sigFile, 'nebis-team.sig is not valid JSON')
  }
  let raw
  try {
    raw = JSON.parse(fs.readFileSync(path.join(root, manifestFile), 'utf8'))
  } catch {
    return problem('signature-invalid', sigFile, `${manifestFile} could not be re-read for digest verification`)
  }
  const actualDigest = canonicalReleaseDigest(raw)
  if (typeof raw.digest !== 'string' || raw.digest !== actualDigest) {
    return problem(
      'signature-invalid',
      sigFile,
      `${manifestFile} digest does not match its recomputed release digest`,
    )
  }
  if (
    !envelope ||
    envelope.schema !== 1 ||
    envelope.algorithm !== 'ed25519' ||
    typeof envelope.signature !== 'string' ||
    envelope.id !== raw.id ||
    envelope.version !== raw.version ||
    envelope.digest !== actualDigest
  ) {
    return problem('signature-invalid', sigFile, `nebis-team.sig envelope does not match ${manifestFile}`)
  }
  // Trust anchors come only from the team policy; a local environment variable
  // must not be able to add a trusted signer in team mode.
  const keys = Array.isArray(effectivePolicy?.skills?.trustedPublicKeys)
    ? effectivePolicy.skills.trustedPublicKeys
    : []
  if (keys.length === 0) {
    return problem('signature-untrusted', sigFile, 'no trusted public keys configured to verify nebis-team.sig')
  }
  const payload = Buffer.from(`nebis-team/v1:${envelope.id}:${envelope.version}:${envelope.digest}`, 'utf8')
  const sigBytes = Buffer.from(envelope.signature, 'base64')
  for (const pem of keys) {
    try {
      const pubKey = crypto.createPublicKey(pem)
      if (crypto.verify(null, payload, pubKey, sigBytes)) return null
    } catch {
      /* try next key */
    }
  }
  return problem('signature-invalid', sigFile, 'nebis-team.sig failed Ed25519 verification against trusted public keys')
}
