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

export type SignatureKeyIdStatus = 'matched' | 'missing-legacy'

export interface ManifestVerificationResult {
  ok: boolean
  signerKeyId: string | null
  signerFingerprint: string | null
  keyIdStatus?: SignatureKeyIdStatus
  reason: string | null
  detail: string | null
}

export interface TeamNodeSignatureResult {
  ok: boolean
  required: boolean
  signerKeyId: string | null
  signerFingerprint: string | null
  keyIdStatus?: SignatureKeyIdStatus
  problem: SignatureProblem | null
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
  keyId?: unknown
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

const CANONICAL_KEY_ID = /^[a-f0-9]{16}$/

/**
 * Canonical cross-platform public key fingerprint:
 * `sha256:<64 lowercase hex>` over DER-encoded SubjectPublicKeyInfo (SPKI).
 * Invariant to PEM whitespace and platform line endings.
 */
export function publicKeyFingerprint(pem: string | Buffer | crypto.KeyObject): string | null {
  try {
    const key = pem instanceof crypto.KeyObject && pem.type === 'public' ? pem : crypto.createPublicKey(pem)
    const der = key.export({ type: 'spki', format: 'der' })
    return `sha256:${crypto.createHash('sha256').update(der).digest('hex')}`
  } catch {
    return null
  }
}

/**
 * Canonical 16-hex key identifier derived from the SPKI DER SHA-256
 * fingerprint (`publicKeyFingerprint(key).slice(7, 23)`).
 */
export function publicKeyId(pem: string | Buffer | crypto.KeyObject): string | null {
  const fp = publicKeyFingerprint(pem)
  if (!fp) return null
  return fp.slice('sha256:'.length, 'sha256:'.length + 16)
}

function failedResult(reason: string, detail: string): ManifestVerificationResult {
  return {
    ok: false,
    signerKeyId: null,
    signerFingerprint: null,
    reason,
    detail,
  }
}

/**
 * Pure structured manifest signature verification (F-03): checks the manifest's
 * release digest, the signature envelope, Ed25519 verification against trusted
 * non-denied keys, and strictly binds `envelope.keyId` (when present) to the
 * actual public key that verified the signature.
 *
 * `signerKeyId` and `signerFingerprint` are ALWAYS derived from the verified
 * public key — never copied from unverified envelope JSON.
 */
export function verifyManifestResult(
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
): ManifestVerificationResult {
  let parsedRaw: unknown = envelope
  if (typeof envelope === 'string') {
    try {
      parsedRaw = JSON.parse(envelope)
    } catch {
      return failedResult('signature-invalid', 'nebis-team.sig is not valid JSON')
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
    return failedResult(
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
    return failedResult('signature-invalid', `nebis-team.sig envelope does not match ${manifestFile}`)
  }
  const hasDeclaredKeyId = parsed.keyId !== undefined && parsed.keyId !== null
  let declaredKeyId: string | null = null
  if (hasDeclaredKeyId) {
    if (typeof parsed.keyId !== 'string' || !CANONICAL_KEY_ID.test(parsed.keyId)) {
      return failedResult(
        'signature-key-id-invalid',
        'nebis-team.sig keyId must be a 16-char lowercase hex SPKI key id',
      )
    }
    declaredKeyId = parsed.keyId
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
      if (!crypto.verify(null, payload, pubKey, sigBytes)) continue
      const signerFingerprint = publicKeyFingerprint(pubKey)
      const signerKeyId = publicKeyId(pubKey)
      if (!signerFingerprint || !signerKeyId) {
        return failedResult('signature-invalid', 'could not derive verified signer fingerprint')
      }
      if (declaredKeyId === null) {
        return {
          ok: true,
          signerKeyId,
          signerFingerprint,
          keyIdStatus: 'missing-legacy',
          reason: null,
          detail: null,
        }
      }
      if (declaredKeyId === signerKeyId) {
        return {
          ok: true,
          signerKeyId,
          signerFingerprint,
          keyIdStatus: 'matched',
          reason: null,
          detail: null,
        }
      }
      return failedResult(
        'signature-key-mismatch',
        `nebis-team.sig keyId (${declaredKeyId}) does not match the verified signing public key (${signerKeyId})`,
      )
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
        return failedResult(
          'signature-denied',
          'nebis-team.sig was signed by a public key denied by team policy',
        )
      }
    } catch {
      /* try next key */
    }
  }
  if (effectiveKeys.length === 0) {
    return failedResult(
      'signature-untrusted',
      'no trusted public keys configured to verify nebis-team.sig',
    )
  }
  return failedResult(
    'signature-invalid',
    'nebis-team.sig failed Ed25519 verification against trusted public keys',
  )
}

/**
 * Compatibility wrapper around `verifyManifestResult`: returns `null` when
 * valid, otherwise `{ kind, detail }`.
 */
export function verifyManifest(
  manifest: unknown,
  trustedKeys: readonly (string | Buffer | crypto.KeyObject)[] | unknown,
  opts: {
    envelope?: SignatureEnvelope | string | unknown
    manifestFile?: string
    deniedKeys?: readonly (string | Buffer | crypto.KeyObject)[] | unknown
  } = {},
): SignatureFailure | null {
  const res = verifyManifestResult(manifest, trustedKeys, opts)
  if (res.ok) return null
  return signatureFailure(res.reason ?? 'signature-invalid', res.detail ?? 'signature verification failed')
}

export function verifyTeamNodeSignatureResult(
  root: string,
  _manifest: unknown,
  effectivePolicy: TeamSignaturePolicy | null | undefined,
  manifestFile = 'nebis-team.json',
): TeamNodeSignatureResult {
  if (effectivePolicy?.skills?.requireSignature !== true) {
    return {
      ok: true,
      required: false,
      signerKeyId: null,
      signerFingerprint: null,
      problem: null,
    }
  }
  const sigFile = path.join(root, 'nebis-team.sig')
  if (!fs.existsSync(sigFile)) {
    return {
      ok: false,
      required: true,
      signerKeyId: null,
      signerFingerprint: null,
      problem: problem('signature-missing', sigFile, 'team policy requires a verified nebis-team.sig release signature'),
    }
  }
  let envelope: unknown
  try {
    envelope = JSON.parse(fs.readFileSync(sigFile, 'utf8'))
  } catch {
    return {
      ok: false,
      required: true,
      signerKeyId: null,
      signerFingerprint: null,
      problem: problem('signature-invalid', sigFile, 'nebis-team.sig is not valid JSON'),
    }
  }
  let raw: unknown
  try {
    raw = JSON.parse(fs.readFileSync(path.join(root, manifestFile), 'utf8'))
  } catch {
    return {
      ok: false,
      required: true,
      signerKeyId: null,
      signerFingerprint: null,
      problem: problem('signature-invalid', sigFile, `${manifestFile} could not be re-read for digest verification`),
    }
  }
  const keys = Array.isArray(effectivePolicy?.skills?.trustedPublicKeys)
    ? effectivePolicy.skills.trustedPublicKeys
    : []
  const deniedKeys = Array.isArray(effectivePolicy?.skills?.deniedPublicKeys)
    ? effectivePolicy.skills.deniedPublicKeys
    : []
  const result = verifyManifestResult(raw, keys, { envelope, manifestFile, deniedKeys })
  if (!result.ok) {
    return {
      ok: false,
      required: true,
      signerKeyId: null,
      signerFingerprint: null,
      problem: problem(result.reason ?? 'signature-invalid', sigFile, result.detail ?? 'signature verification failed'),
    }
  }
  return {
    ok: true,
    required: true,
    signerKeyId: result.signerKeyId,
    signerFingerprint: result.signerFingerprint,
    keyIdStatus: result.keyIdStatus,
    problem: null,
  }
}

export function verifyTeamNodeSignature(
  root: string,
  manifest: unknown,
  effectivePolicy: TeamSignaturePolicy | null | undefined,
  manifestFile = 'nebis-team.json',
): SignatureProblem | null {
  return verifyTeamNodeSignatureResult(root, manifest, effectivePolicy, manifestFile).problem
}
