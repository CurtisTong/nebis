/**
 * Ed25519 release signature verification and canonical release digest for team
 * knowledge sources.
 */
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

import { sha256 } from './util.js'

export interface SignatureProblem {
  kind: string
  file: string
  detail: string
}

export interface SignatureFailure {
  kind: string
  detail: string
}

export interface TeamManifestSkillState {
  status?: string
  sha256?: string
  [key: string]: unknown
}

export interface TeamManifestRaw {
  schema?: number
  id?: string
  version?: string
  digest?: string
  publishedAt?: string
  skills?: Record<string, TeamManifestSkillState | undefined>
  [key: string]: unknown
}

export interface SignatureEnvelope {
  schema?: number
  algorithm?: string
  signature?: string
  id?: string
  version?: string
  digest?: string
  [key: string]: unknown
}

export interface TeamSignaturePolicy {
  skills?: {
    requireSignature?: boolean
    trustedPublicKeys?: readonly (string | crypto.KeyObject)[]
    deniedPublicKeys?: readonly (string | crypto.KeyObject)[]
    [key: string]: unknown
  }
  [key: string]: unknown
}

function problem(kind: string, file: string, detail: string): SignatureProblem {
  return { kind, file, detail }
}

function sortedObjectHash(value: unknown): string {
  return sha256(JSON.stringify(value, (_: string, v: unknown) => {
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      const record = v as Record<string, unknown>
      return Object.fromEntries(Object.keys(record).sort().map((key) => [key, record[key]]))
    }
    return v
  }))
}

/**
 * The release digest is the same canonical hash @nebis/registry writes:
 * sha256 over {schema,id,version,metadataHash,skills}, so a manifest edited
 * after signing is rejected even if its `digest` field was left untouched.
 */
export function canonicalReleaseDigest(raw: TeamManifestRaw, { legacy = false }: { legacy?: boolean } = {}): string {
  const { schema, id, version, digest: _digest, ...metadata } = raw
  if (legacy) delete metadata.publishedAt
  const skills = Object.fromEntries(
    Object.entries(metadata.skills ?? {})
      .filter((entry): entry is [string, TeamManifestSkillState & { sha256: string }] => {
        const state = entry[1]
        return Boolean(state && state.status !== 'revoked' && typeof state.sha256 === 'string')
      })
      .map(([name, state]) => [name, state.sha256]),
  )
  const metadataHash = sortedObjectHash(metadata)
  return sortedObjectHash({ schema, id, version, metadataHash, skills })
}

function signatureFailure(kind: string, detail: string): SignatureFailure {
  return { kind, detail }
}

export function publicKeyFingerprint(pem: string | Buffer | crypto.KeyObject): string | null {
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
export function verifyManifest(
  manifest: unknown,
  trustedKeys: readonly (string | Buffer | crypto.KeyObject)[] | unknown,
  {
    envelope,
    manifestFile = 'nebis-team.json',
    deniedKeys = [],
  }: {
    envelope?: SignatureEnvelope | string | unknown
    manifestFile?: string
    deniedKeys?: readonly (string | Buffer | crypto.KeyObject)[] | unknown
  } = {},
): SignatureFailure | null {
  let parsedRaw: unknown = envelope
  if (typeof envelope === 'string') {
    try {
      parsedRaw = JSON.parse(envelope)
    } catch {
      return signatureFailure('signature-invalid', 'nebis-team.sig is not valid JSON')
    }
  }
  const isManifestObject = Boolean(manifest && typeof manifest === 'object' && !Array.isArray(manifest))
  const manifestObj = isManifestObject ? (manifest as TeamManifestRaw) : null
  const actualDigest = manifestObj ? canonicalReleaseDigest(manifestObj) : null
  const legacyDigest = manifestObj ? canonicalReleaseDigest(manifestObj, { legacy: true }) : null
  const digestMatches =
    Boolean(manifestObj) &&
    typeof manifestObj!.digest === 'string' &&
    (manifestObj!.digest === actualDigest || manifestObj!.digest === legacyDigest)
  if (!manifestObj || !digestMatches) {
    return signatureFailure(
      'signature-invalid',
      `${manifestFile} digest does not match its recomputed release digest`,
    )
  }
  const parsed = parsedRaw && typeof parsedRaw === 'object' && !Array.isArray(parsedRaw)
    ? (parsedRaw as SignatureEnvelope)
    : null
  if (
    !parsed ||
    parsed.schema !== 1 ||
    parsed.algorithm !== 'ed25519' ||
    typeof parsed.signature !== 'string' ||
    parsed.id !== manifestObj.id ||
    parsed.version !== manifestObj.version ||
    parsed.digest !== manifestObj.digest
  ) {
    return signatureFailure('signature-invalid', `nebis-team.sig envelope does not match ${manifestFile}`)
  }
  // Trust anchors come only from the team policy; a local environment variable
  // must not be able to add a trusted signer in team mode.
  const keys = Array.isArray(trustedKeys) ? (trustedKeys as Array<string | Buffer | crypto.KeyObject>) : []
  const deniedList = Array.isArray(deniedKeys) ? (deniedKeys as Array<string | Buffer | crypto.KeyObject>) : []
  const deniedFingerprints = new Set(
    deniedList.map((pem) => publicKeyFingerprint(pem)).filter((fp): fp is string => Boolean(fp)),
  )
  const effectiveKeys = keys.filter((pem) => {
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

export function verifyTeamNodeSignature(
  root: string,
  _manifest: unknown,
  effectivePolicy: TeamSignaturePolicy | null | undefined,
  manifestFile = 'nebis-team.json',
): SignatureProblem | null {
  if (effectivePolicy?.skills?.requireSignature !== true) return null
  const sigFile = path.join(root, 'nebis-team.sig')
  if (!fs.existsSync(sigFile)) {
    return problem('signature-missing', sigFile, 'team policy requires a verified nebis-team.sig release signature')
  }
  let envelope: unknown
  try {
    envelope = JSON.parse(fs.readFileSync(sigFile, 'utf8'))
  } catch {
    return problem('signature-invalid', sigFile, 'nebis-team.sig is not valid JSON')
  }
  let raw: unknown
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
