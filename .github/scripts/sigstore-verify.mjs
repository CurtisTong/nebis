/**
 * Single-adapter Sigstore DSSE + Fulcio X.509 PKI + Rekor transparency log
 * verifier (F-02).
 *
 * Zero external runtime dependencies — uses Node.js built-in `node:crypto` so
 * offline tests and CI release verification execute the exact same verifier.
 *
 * Security invariants:
 *  - Never succeeds without non-empty, cryptographically valid trust material
 *    (Fulcio CA roots + Rekor log public keys).
 *  - Performs full X.509 PKI verification: chain linkage (`checkIssued` +
 *    signature), BasicConstraints (`cA` + `pathLenConstraint`), KeyUsage
 *    (`digitalSignature` on leaf, `keyCertSign` on CAs), ExtendedKeyUsage
 *    (`id-kp-codeSigning` on leaf), trust-anchor match, optional revocation
 *    denylist, and validity windows checked against verified time.
 *  - Verifies Rekor transparency log entries completely: RFC 6962 Merkle
 *    inclusion proof, C2SP signed checkpoint note signature + treeSize/rootHash
 *    consistency, canonicalizedBody binding to the DSSE envelope/signature, and
 *    Signed Entry Timestamp (SET) signature over `integratedTime`. Raw
 *    unverified `integratedTime` is never trusted.
 */
import { createHash, createPublicKey, timingSafeEqual, verify as cryptoVerify, X509Certificate } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'

const OID_BASIC_CONSTRAINTS = '2.5.29.19'
const OID_KEY_USAGE = '2.5.29.15'
const OID_EXT_KEY_USAGE = '2.5.29.37'
const OID_EKU_CODE_SIGNING = '1.3.6.1.5.5.7.3.3'

// ---------------------------------------------------------------------------
// Minimal ASN.1 DER parser for X.509 v3 certificate extensions
// ---------------------------------------------------------------------------

function readDerNode(buf, offset) {
  if (offset >= buf.length) throw new Error('truncated DER')
  const tag = buf[offset]
  let pos = offset + 1
  if (pos >= buf.length) throw new Error('truncated DER length')
  let len = buf[pos]
  pos += 1
  if (len & 0x80) {
    const count = len & 0x7f
    if (count === 0 || count > 4 || pos + count > buf.length) throw new Error('invalid DER length')
    len = 0
    for (let i = 0; i < count; i += 1) {
      len = (len << 8) | buf[pos + i]
    }
    pos += count
  }
  if (pos + len > buf.length) throw new Error('DER node exceeds buffer')
  return {
    tag,
    start: offset,
    headerLen: pos - offset,
    valueStart: pos,
    valueEnd: pos + len,
    end: pos + len,
    value: buf.subarray(pos, pos + len),
  }
}

function readDerChildren(buf, start, end) {
  const out = []
  let pos = start
  while (pos < end) {
    const node = readDerNode(buf, pos)
    out.push(node)
    pos = node.end
  }
  return out
}

function decodeDerOid(buf) {
  if (buf.length === 0) return ''
  const parts = [Math.floor(buf[0] / 40), buf[0] % 40]
  let acc = 0
  for (let i = 1; i < buf.length; i += 1) {
    acc = (acc << 7) | (buf[i] & 0x7f)
    if ((buf[i] & 0x80) === 0) {
      parts.push(acc)
      acc = 0
    }
  }
  return parts.join('.')
}

function decodeDerBitStringBits(buf) {
  if (buf.length < 1) return []
  const unused = buf[0]
  if (unused > 7) return []
  const bits = []
  for (let byteIndex = 1; byteIndex < buf.length; byteIndex += 1) {
    const byte = buf[byteIndex]
    const maxBit = byteIndex === buf.length - 1 ? 8 - unused : 8
    for (let bit = 0; bit < maxBit; bit += 1) {
      if ((byte & (0x80 >> bit)) !== 0) {
        bits.push((byteIndex - 1) * 8 + bit)
      }
    }
  }
  return bits
}

function decodeDerNonNegativeInt(buf) {
  if (buf.length === 0 || (buf[0] & 0x80) !== 0) return null
  let value = 0
  for (let i = 0; i < buf.length; i += 1) {
    value = value * 256 + buf[i]
  }
  return value
}

export function parseX509Extensions(cert) {
  const raw = cert.raw
  const outer = readDerNode(raw, 0)
  const certChildren = readDerChildren(raw, outer.valueStart, outer.valueEnd)
  const tbs = certChildren[0]
  const tbsChildren = readDerChildren(raw, tbs.valueStart, tbs.valueEnd)

  let basicConstraints = null
  let keyUsageBits = null
  let extKeyUsageOids = null

  const extWrapper = tbsChildren.find((node) => node.tag === 0xa3)
  if (!extWrapper) {
    return { basicConstraints, keyUsageBits, extKeyUsageOids }
  }
  const extSeq = readDerNode(raw, extWrapper.valueStart)
  const extEntries = readDerChildren(raw, extSeq.valueStart, extSeq.valueEnd)
  for (const entry of extEntries) {
    if (entry.tag !== 0x30) continue
    const fields = readDerChildren(raw, entry.valueStart, entry.valueEnd)
    if (fields.length < 2 || fields[0].tag !== 0x06) continue
    const oid = decodeDerOid(fields[0].value)
    const octets = fields[fields.length - 1]
    if (octets.tag !== 0x04) continue
    const extBuf = octets.value
    if (oid === OID_BASIC_CONSTRAINTS) {
      const bcSeq = readDerNode(extBuf, 0)
      if (bcSeq.tag !== 0x30) continue
      const bcFields = readDerChildren(extBuf, bcSeq.valueStart, bcSeq.valueEnd)
      let isCa = false
      let pathLenConstraint = null
      for (const f of bcFields) {
        if (f.tag === 0x01 && f.value.length === 1) {
          isCa = f.value[0] !== 0
        } else if (f.tag === 0x02) {
          pathLenConstraint = decodeDerNonNegativeInt(f.value)
        }
      }
      basicConstraints = { isCa, pathLenConstraint }
    } else if (oid === OID_KEY_USAGE) {
      const kuNode = readDerNode(extBuf, 0)
      if (kuNode.tag === 0x03) {
        keyUsageBits = new Set(decodeDerBitStringBits(kuNode.value))
      }
    } else if (oid === OID_EXT_KEY_USAGE) {
      const ekuSeq = readDerNode(extBuf, 0)
      if (ekuSeq.tag === 0x30) {
        const oids = readDerChildren(extBuf, ekuSeq.valueStart, ekuSeq.valueEnd)
          .filter((node) => node.tag === 0x06)
          .map((node) => decodeDerOid(node.value))
        extKeyUsageOids = new Set(oids)
      }
    }
  }
  return { basicConstraints, keyUsageBits, extKeyUsageOids }
}

// ---------------------------------------------------------------------------
// Sigstore TrustedRoot / TrustMaterial parsing and normalization
// ---------------------------------------------------------------------------

function parseTimeMs(value) {
  if (value === null || value === undefined || value === '') return null
  if (value instanceof Date) {
    const ms = value.getTime()
    return Number.isFinite(ms) ? ms : null
  }
  if (typeof value === 'number') return Number.isFinite(value) ? value : null
  const ms = Date.parse(String(value))
  return Number.isFinite(ms) ? ms : null
}

function toBytes(value) {
  if (Buffer.isBuffer(value)) return value
  if (value instanceof Uint8Array) return Buffer.from(value)
  if (typeof value === 'string' && value.trim()) return Buffer.from(value.trim(), 'base64')
  return null
}

function toX509Certificate(input) {
  if (input instanceof X509Certificate) return input
  if (Buffer.isBuffer(input)) return new X509Certificate(input)
  if (input instanceof Uint8Array) return new X509Certificate(Buffer.from(input))
  if (typeof input === 'string') {
    const trimmed = input.trim()
    if (!trimmed) throw new Error('empty certificate')
    if (trimmed.includes('BEGIN CERTIFICATE')) return new X509Certificate(trimmed)
    return new X509Certificate(Buffer.from(trimmed, 'base64'))
  }
  if (input && typeof input === 'object' && input.rawBytes !== undefined) {
    const bytes = toBytes(input.rawBytes)
    if (bytes) return new X509Certificate(bytes)
  }
  throw new Error('unsupported certificate format')
}

function toPublicKeyObject(input) {
  if (!input) throw new Error('empty public key')
  if (typeof input === 'object' && typeof input.export === 'function') return input
  if (Buffer.isBuffer(input) || input instanceof Uint8Array) {
    const buf = Buffer.isBuffer(input) ? input : Buffer.from(input)
    try {
      return createPublicKey({ key: buf, format: 'der', type: 'spki' })
    } catch {
      return createPublicKey(buf)
    }
  }
  if (typeof input === 'string') {
    const trimmed = input.trim()
    if (!trimmed) throw new Error('empty public key')
    if (trimmed.includes('BEGIN PUBLIC KEY')) return createPublicKey(trimmed)
    return createPublicKey({ key: Buffer.from(trimmed, 'base64'), format: 'der', type: 'spki' })
  }
  throw new Error('unsupported public key format')
}

export function computeRekorLogId(publicKey) {
  const spki = publicKey.export({ type: 'spki', format: 'der' })
  return createHash('sha256').update(spki).digest()
}

function originFromBaseUrl(baseUrl) {
  if (typeof baseUrl !== 'string' || !baseUrl.trim()) return null
  try {
    const url = new URL(baseUrl.trim())
    const pathname = url.pathname.replace(/\/+$/, '')
    return `${url.host}${pathname}`
  } catch {
    return baseUrl.trim().replace(/^https?:\/\//i, '').replace(/\/+$/, '') || null
  }
}

/**
 * Compute C2SP Signed Note / Rekor v2 checkpoint key ID (`logId.keyId`):
 *   Ed25519: SHA-256(origin + "\n" + 0x01 + raw32BytePublicKey)
 *   ECDSA:   SHA-256(origin + "\n" + 0x02 + spkiDer)
 */
export function computeRekorV2LogId(publicKey, baseUrl) {
  const origin = originFromBaseUrl(baseUrl)
  if (!origin) return null
  const spki = publicKey.export({ type: 'spki', format: 'der' })
  if (publicKey.asymmetricKeyType === 'ed25519') {
    if (spki.length !== 44) return null
    return createHash('sha256')
      .update(Buffer.from(`${origin}\n`, 'utf8'))
      .update(Buffer.from([0x01]))
      .update(spki.subarray(12))
      .digest()
  }
  if (publicKey.asymmetricKeyType === 'ec') {
    return createHash('sha256')
      .update(Buffer.from(`${origin}\n`, 'utf8'))
      .update(Buffer.from([0x02]))
      .update(spki)
      .digest()
  }
  return null
}

/**
 * Parse an official Sigstore `trusted_root.json` document
 * (`application/vnd.dev.sigstore.trustedroot+json;version=0.1`) into
 * normalized trust material.
 */
export function parseTrustedRootJson(raw) {
  const doc = typeof raw === 'string' ? JSON.parse(raw) : raw
  if (!doc || typeof doc !== 'object') {
    throw new Error('invalid Sigstore TrustedRoot JSON')
  }
  const cas = Array.isArray(doc.certificateAuthorities) ? doc.certificateAuthorities : []
  const certificateAuthorities = []
  const trustedRoots = []
  for (const ca of cas) {
    const rawCerts = Array.isArray(ca?.certChain?.certificates) ? ca.certChain.certificates : []
    if (rawCerts.length === 0) continue
    const chain = rawCerts.map((entry) => toX509Certificate(entry))
    const root = chain[chain.length - 1]
    const validFor = {
      startMs: parseTimeMs(ca?.validFor?.start),
      endMs: parseTimeMs(ca?.validFor?.end),
    }
    certificateAuthorities.push({ chain, root, validFor })
    trustedRoots.push(root)
  }
  const tlogEntries = Array.isArray(doc.tlogs) ? doc.tlogs : []
  const tlogKeys = []
  for (const tlog of tlogEntries) {
    const rawKey = tlog?.publicKey?.rawBytes
    if (!rawKey || (typeof rawKey === 'string' && !rawKey.trim())) continue
    const publicKey = toPublicKeyObject(rawKey)
    const computedV1LogId = computeRekorLogId(publicKey)
    const computedV2LogId = computeRekorV2LogId(publicKey, tlog?.baseUrl)
    const declaredLogId = tlog?.logId?.keyId !== undefined
      ? (toBytes(tlog.logId.keyId) ?? computedV1LogId)
      : computedV1LogId
    const matchesV1 = declaredLogId.equals(computedV1LogId)
    const matchesV2 = computedV2LogId !== null && declaredLogId.equals(computedV2LogId)
    if (!matchesV1 && !matchesV2) {
      throw new Error('TrustedRoot tlog keyId does not match publicKey SHA-256')
    }
    const effectiveLogId = matchesV2 ? computedV2LogId : computedV1LogId
    tlogKeys.push({
      logId: effectiveLogId,
      logIdHex: effectiveLogId.toString('hex'),
      publicKey,
      validFor: {
        startMs: parseTimeMs(tlog?.publicKey?.validFor?.start),
        endMs: parseTimeMs(tlog?.publicKey?.validFor?.end),
      },
    })
  }
  if (trustedRoots.length === 0) {
    throw new Error('TrustedRoot contains no certificateAuthorities')
  }
  return {
    __normalized: true,
    trustedRoots,
    certificateAuthorities,
    tlogKeys,
    revokedFingerprints: new Set(),
    revokedSerials: new Set(),
  }
}

/**
 * Normalize either a Sigstore TrustedRoot JSON object or structured
 * `{ trustedRoots, tlogKeys, revokedFingerprints, revokedSerials }`.
 * Returns `{ ok: true, material }` or `{ ok: false, reason: 'missing-trust-root' }`.
 */
export function normalizeTrustMaterial(input) {
  if (!input) {
    return { ok: false, reason: 'missing-trust-root' }
  }
  if (typeof input === 'object' && input.__normalized === true && Array.isArray(input.trustedRoots) && input.trustedRoots.length > 0) {
    return { ok: true, material: input }
  }
  try {
    // Official Sigstore TrustedRoot JSON shape.
    if (typeof input === 'string' || (typeof input === 'object' && Array.isArray(input.certificateAuthorities))) {
      const material = parseTrustedRootJson(input)
      if (!material.trustedRoots.length) {
        return { ok: false, reason: 'missing-trust-root' }
      }
      return { ok: true, material }
    }
    // Structured trust material `{ trustedRoots, tlogKeys?, ... }` or plain array of roots.
    const rawRoots = Array.isArray(input)
      ? input
      : Array.isArray(input.trustedRoots)
        ? input.trustedRoots
        : null
    if (!rawRoots || rawRoots.length === 0) {
      return { ok: false, reason: 'missing-trust-root' }
    }
    const trustedRoots = rawRoots.map((entry) => toX509Certificate(entry))
    const certificateAuthorities = trustedRoots.map((root) => ({
      chain: [root],
      root,
      validFor: { startMs: null, endMs: null },
    }))
    const rawTlogs = !Array.isArray(input) && Array.isArray(input.tlogKeys) ? input.tlogKeys : []
    const tlogKeys = rawTlogs.map((entry) => {
      const publicKey = toPublicKeyObject(entry?.publicKey ?? entry)
      const computedLogId = computeRekorLogId(publicKey)
      const declaredLogId = entry?.logId
        ? Buffer.isBuffer(entry.logId)
          ? entry.logId
          : typeof entry.logId === 'string'
            ? /^[0-9a-f]{64}$/i.test(entry.logId)
              ? Buffer.from(entry.logId, 'hex')
              : Buffer.from(entry.logId, 'base64')
            : computedLogId
        : computedLogId
      if (!declaredLogId.equals(computedLogId)) {
        throw new Error('tlog keyId mismatch')
      }
      return {
        logId: computedLogId,
        logIdHex: computedLogId.toString('hex'),
        publicKey,
        validFor: {
          startMs: parseTimeMs(entry?.validFor?.start ?? entry?.validFor?.startMs),
          endMs: parseTimeMs(entry?.validFor?.end ?? entry?.validFor?.endMs),
        },
      }
    })
    const revokedFingerprints = new Set(
      (!Array.isArray(input) && Array.isArray(input.revokedFingerprints) ? input.revokedFingerprints : [])
        .map((fp) => String(fp).toUpperCase()),
    )
    const revokedSerials = new Set(
      (!Array.isArray(input) && Array.isArray(input.revokedSerials) ? input.revokedSerials : [])
        .map((s) => String(s).toUpperCase()),
    )
    return {
      ok: true,
      material: {
        __normalized: true,
        trustedRoots,
        certificateAuthorities,
        tlogKeys,
        revokedFingerprints,
        revokedSerials,
      },
    }
  } catch {
    return { ok: false, reason: 'missing-trust-root' }
  }
}

/**
 * Production trust material loader.
 *
 * Resolution order:
 *  1. Explicit `SIGSTORE_TRUSTED_ROOT_PATH` file (Sigstore `trusted_root.json`).
 *  2. Official Sigstore TUF client bundled with Node/npm (`@sigstore/tuf`) when
 *     running in CI/production (`allowTufFetch: true`).
 *
 * Never falls back to an unverified mode or hardcoded root PEM.
 */
export async function loadProductionTrustMaterial({
  env = process.env,
  allowTufFetch = false,
  execPath = process.execPath,
} = {}) {
  const configuredPath = typeof env.SIGSTORE_TRUSTED_ROOT_PATH === 'string'
    ? env.SIGSTORE_TRUSTED_ROOT_PATH.trim()
    : ''
  if (configuredPath) {
    try {
      const raw = readFileSync(configuredPath, 'utf8')
      const normalized = normalizeTrustMaterial(raw)
      if (!normalized.ok) {
        throw new Error(`invalid SIGSTORE_TRUSTED_ROOT_PATH: ${configuredPath}`)
      }
      return normalized.material
    } catch (error) {
      throw new Error(`missing-trust-root: failed to load SIGSTORE_TRUSTED_ROOT_PATH (${error.message})`)
    }
  }
  if (allowTufFetch) {
    const nodePrefix = dirname(dirname(execPath))
    const candidates = [
      // Official Node.js / GitHub setup-node toolcache layout: bundled npm.
      join(nodePrefix, 'lib', 'node_modules', 'npm', 'node_modules', '@sigstore', 'tuf', 'dist', 'index.js'),
      // Global npm layout (`npm root -g`) on Unix-like systems.
      join(nodePrefix, 'lib', 'node_modules', '@sigstore', 'tuf', 'dist', 'index.js'),
      // Node prefix-local install.
      join(nodePrefix, 'node_modules', '@sigstore', 'tuf', 'dist', 'index.js'),
    ]
    for (const candidate of candidates) {
      if (!existsSync(candidate)) continue
      try {
        const tufMod = await import(pathToFileURL(candidate).href)
        if (typeof tufMod.getTrustedRoot === 'function') {
          const trustedRoot = await tufMod.getTrustedRoot()
          const normalized = normalizeTrustMaterial(trustedRoot)
          if (normalized.ok) return normalized.material
        }
      } catch (error) {
        throw new Error(`missing-trust-root: Sigstore TUF lookup failed (${error.message})`)
      }
    }
  }
  throw new Error(
    'missing-trust-root: no Sigstore TrustedRoot configured (set SIGSTORE_TRUSTED_ROOT_PATH or enable Sigstore TUF)',
  )
}

// ---------------------------------------------------------------------------
// RFC 6962 Merkle Inclusion Proof & Rekor Checkpoint / SET verification
// ---------------------------------------------------------------------------

function hashLeaf(data) {
  return createHash('sha256').update(Buffer.from([0x00])).update(data).digest()
}

function hashChildren(left, right) {
  return createHash('sha256').update(Buffer.from([0x01])).update(left).update(right).digest()
}

function bitLength(n) {
  let bits = 0
  let v = n
  while (v > 0n) {
    bits += 1
    v >>= 1n
  }
  return bits
}

function popCount(n) {
  let count = 0
  let v = n
  while (v > 0n) {
    count += Number(v & 1n)
    v >>= 1n
  }
  return count
}

export function verifyRfc6962InclusionProof(leafBytes, logIndex, treeSize, hashesB64, expectedRootHashB64) {
  let idx
  let size
  try {
    idx = BigInt(logIndex)
    size = BigInt(treeSize)
  } catch {
    return false
  }
  if (idx < 0n || size <= 0n || idx >= size) return false
  if (!Array.isArray(hashesB64) || typeof expectedRootHashB64 !== 'string') return false
  const expectedRoot = Buffer.from(expectedRootHashB64, 'base64')
  if (expectedRoot.length !== 32) return false
  const hashes = []
  for (const h of hashesB64) {
    if (typeof h !== 'string') return false
    const buf = Buffer.from(h, 'base64')
    if (buf.length !== 32) return false
    hashes.push(buf)
  }
  const inner = bitLength(idx ^ (size - 1n))
  const border = popCount(idx >> BigInt(inner))
  if (hashes.length !== inner + border) return false

  let seed = hashLeaf(leafBytes)
  for (let i = 0; i < inner; i += 1) {
    if (((idx >> BigInt(i)) & 1n) === 1n) {
      seed = hashChildren(hashes[i], seed)
    } else {
      seed = hashChildren(seed, hashes[i])
    }
  }
  for (let i = inner; i < hashes.length; i += 1) {
    seed = hashChildren(hashes[i], seed)
  }
  return timingSafeEqual(seed, expectedRoot)
}

function verifyKeySignature(data, publicKey, sigBytes) {
  try {
    if (cryptoVerify('sha256', data, publicKey, sigBytes)) return true
  } catch { /* fall through */ }
  try {
    if (cryptoVerify(null, data, publicKey, sigBytes)) return true
  } catch { /* invalid */ }
  return false
}

/**
 * Verify a C2SP Signed Note checkpoint envelope against a trusted Rekor key
 * and cross-check its treeSize and rootHash against the inclusion proof.
 */
function verifyRekorCheckpoint(checkpointEnvelope, expectedTreeSize, expectedRootHashB64, tlogKey) {
  if (typeof checkpointEnvelope !== 'string' || !checkpointEnvelope.includes('\n\n')) {
    return false
  }
  const sep = checkpointEnvelope.indexOf('\n\n')
  const noteBody = checkpointEnvelope.slice(0, sep)
  const sigSection = checkpointEnvelope.slice(sep + 2)
  const bodyLines = noteBody.split('\n')
  if (bodyLines.length < 3) return false
  const [origin, treeSizeStr, rootHashStr] = bodyLines
  if (!origin || !/^\d+$/.test(treeSizeStr)) return false
  if (BigInt(treeSizeStr) !== BigInt(expectedTreeSize)) return false
  const checkpointRoot = Buffer.from(rootHashStr, 'base64')
  const expectedRoot = Buffer.from(expectedRootHashB64, 'base64')
  if (checkpointRoot.length !== 32 || expectedRoot.length !== 32 || !timingSafeEqual(checkpointRoot, expectedRoot)) {
    return false
  }
  const signedPayload = Buffer.from(`${noteBody}\n`, 'utf8')
  const expectedKeyHint = tlogKey.logId.subarray(0, 4)
  const sigLines = sigSection.split('\n').filter((line) => line.trim() !== '')
  if (sigLines.length === 0) return false
  for (const line of sigLines) {
    // C2SP note signature prefix: "\u2014 <name> <base64>"
    if (!line.startsWith('\u2014 ')) continue
    const rest = line.slice(2)
    const space = rest.indexOf(' ')
    if (space <= 0) continue
    const sigB64 = rest.slice(space + 1).trim()
    const raw = Buffer.from(sigB64, 'base64')
    if (raw.length <= 4) continue
    const keyHint = raw.subarray(0, 4)
    const sigBytes = raw.subarray(4)
    if (!timingSafeEqual(keyHint, expectedKeyHint)) continue
    if (verifyKeySignature(signedPayload, tlogKey.publicKey, sigBytes)) {
      return true
    }
  }
  return false
}

/**
 * Verify that the Rekor entry's `canonicalizedBody` actually binds this
 * DSSE envelope's payload digest and signature (preventing proof replay from
 * an unrelated transparency log entry).
 */
function canonicalBodyBindsAttestation(bodyBytes, verifiedDsseSigs, payloadBytes) {
  let entry
  try {
    entry = JSON.parse(bodyBytes.toString('utf8'))
  } catch {
    return false
  }
  const kind = entry?.kind
  const spec = entry?.spec
  if (!spec || typeof spec !== 'object') return false
  if (!(verifiedDsseSigs instanceof Set) || verifiedDsseSigs.size === 0) return false
  const payloadSha256 = createHash('sha256').update(payloadBytes).digest('hex')
  if (kind === 'dsse') {
    const hashVal = typeof spec?.payloadHash?.value === 'string' ? spec.payloadHash.value.toLowerCase() : null
    if (hashVal !== payloadSha256) return false
    const sigs = Array.isArray(spec?.signatures) ? spec.signatures : []
    return sigs.some((s) => typeof s?.signature === 'string' && verifiedDsseSigs.has(s.signature.trim()))
  }
  if (kind === 'intoto') {
    const hashVal = typeof spec?.content?.payloadHash?.value === 'string'
      ? spec.content.payloadHash.value.toLowerCase()
      : null
    if (hashVal !== payloadSha256) return false
    const envSigs = Array.isArray(spec?.content?.envelope?.signatures)
      ? spec.content.envelope.signatures
      : []
    if (envSigs.length === 0) return false
    return envSigs.some((s) => {
      if (typeof s?.sig !== 'string') return false
      const raw = s.sig.trim()
      if (verifiedDsseSigs.has(raw)) return true
      // Rekor intoto v0.0.2 double-base64 encodes DSSE signatures in some records.
      try {
        const decoded = Buffer.from(raw, 'base64').toString('utf8').trim()
        return verifiedDsseSigs.has(decoded)
      } catch {
        return false
      }
    })
  }
  return false
}

/**
 * Verify a Rekor Signed Entry Timestamp (SET) over the canonical JSON of
 * `{ body, integratedTime, logID, logIndex }`.
 */
function verifyRekorSet(entry, tlogKey) {
  const setB64 = entry?.inclusionPromise?.signedEntryTimestamp
  if (typeof setB64 !== 'string' || !setB64.trim()) return false
  const integratedTime = Number(entry.integratedTime)
  const logIndex = Number(entry.logIndex)
  if (!Number.isSafeInteger(integratedTime) || integratedTime <= 0) return false
  if (!Number.isSafeInteger(logIndex) || logIndex < 0) return false
  const canonicalPayload = Buffer.from(
    JSON.stringify({
      body: entry.canonicalizedBody,
      integratedTime,
      logID: tlogKey.logIdHex,
      logIndex,
    }),
    'utf8',
  )
  const sigBytes = Buffer.from(setB64, 'base64')
  return verifyKeySignature(canonicalPayload, tlogKey.publicKey, sigBytes)
}

function verifyTlogEntry(entry, verifiedDsseSigs, payloadBytes, material) {
  if (!entry || typeof entry !== 'object') {
    return { ok: false, reason: 'invalid-inclusion-proof' }
  }
  const integratedTimeSec = Number(entry.integratedTime)
  if (!Number.isSafeInteger(integratedTimeSec) || integratedTimeSec <= 0) {
    return { ok: false, reason: 'invalid-inclusion-proof' }
  }
  if (!Array.isArray(material.tlogKeys) || material.tlogKeys.length === 0) {
    return { ok: false, reason: 'invalid-inclusion-proof' }
  }
  const rawLogId = entry?.logId?.keyId
  if (typeof rawLogId !== 'string' || !rawLogId.trim()) {
    return { ok: false, reason: 'invalid-inclusion-proof' }
  }
  const logIdBuf = /^[0-9a-f]{64}$/i.test(rawLogId.trim())
    ? Buffer.from(rawLogId.trim(), 'hex')
    : Buffer.from(rawLogId.trim(), 'base64')
  const matchedLog = material.tlogKeys.find(
    (key) => key.logId.length === logIdBuf.length && timingSafeEqual(key.logId, logIdBuf),
  )
  if (!matchedLog) {
    return { ok: false, reason: 'invalid-inclusion-proof' }
  }
  const verifiedTimeMs = integratedTimeSec * 1000
  if (matchedLog.validFor?.startMs !== null && verifiedTimeMs < matchedLog.validFor.startMs) {
    return { ok: false, reason: 'invalid-inclusion-proof' }
  }
  if (matchedLog.validFor?.endMs !== null && verifiedTimeMs > matchedLog.validFor.endMs) {
    return { ok: false, reason: 'invalid-inclusion-proof' }
  }
  if (typeof entry.canonicalizedBody !== 'string' || !entry.canonicalizedBody.trim()) {
    return { ok: false, reason: 'invalid-inclusion-proof' }
  }
  const bodyBytes = Buffer.from(entry.canonicalizedBody, 'base64')
  if (bodyBytes.length === 0 || !canonicalBodyBindsAttestation(bodyBytes, verifiedDsseSigs, payloadBytes)) {
    return { ok: false, reason: 'invalid-inclusion-proof' }
  }

  // Inclusion proof + signed checkpoint are mandatory for every Rekor entry.
  const proof = entry.inclusionProof
  if (!proof || typeof proof !== 'object') {
    return { ok: false, reason: 'invalid-inclusion-proof' }
  }
  // In sharded Rekor deployments, `entry.logIndex` is the virtual/global log
  // index (authenticated by the SET) while `proof.logIndex` is the shard-local
  // Merkle tree index (authenticated by the RFC 6962 inclusion proof + signed
  // checkpoint), so `entry.logIndex >= proof.logIndex`.
  const proofLogIndex = proof.logIndex ?? entry.logIndex
  if (entry.logIndex !== undefined) {
    let virtualIdx
    let shardIdx
    try {
      virtualIdx = BigInt(entry.logIndex)
      shardIdx = BigInt(proofLogIndex)
    } catch {
      return { ok: false, reason: 'invalid-inclusion-proof' }
    }
    if (shardIdx < 0n || virtualIdx < shardIdx) {
      return { ok: false, reason: 'invalid-inclusion-proof' }
    }
  }
  if (!verifyRfc6962InclusionProof(bodyBytes, proofLogIndex, proof.treeSize, proof.hashes, proof.rootHash)) {
    return { ok: false, reason: 'invalid-inclusion-proof' }
  }
  const checkpointEnv = proof?.checkpoint?.envelope
  if (!verifyRekorCheckpoint(checkpointEnv, proof.treeSize, proof.rootHash, matchedLog)) {
    return { ok: false, reason: 'invalid-inclusion-proof' }
  }

  // Signed Entry Timestamp (SET) authenticates `integratedTime` cryptographically;
  // without a valid SET, `integratedTime` is unauthenticated and cannot be used
  // to validate certificate lifetimes.
  if (!verifyRekorSet(entry, matchedLog)) {
    return { ok: false, reason: 'invalid-inclusion-proof' }
  }

  return { ok: true, verifiedTimeMs, logIndex: Number(proofLogIndex) }
}

// ---------------------------------------------------------------------------
// Full X.509 PKI chain verification + DSSE signature + SAN identity check
// ---------------------------------------------------------------------------

function dssePae(payloadType, payloadBytes) {
  const typeBytes = Buffer.from(String(payloadType), 'utf8')
  const header = Buffer.from(`DSSEv1 ${typeBytes.length} `, 'utf8')
  const mid = Buffer.from(` ${payloadBytes.length} `, 'utf8')
  return Buffer.concat([header, typeBytes, mid, payloadBytes])
}

function parseSanUris(subjectAltName) {
  if (typeof subjectAltName !== 'string' || !subjectAltName.trim()) return []
  return subjectAltName
    .split(',')
    .map((part) => part.trim())
    .filter((part) => part.startsWith('URI:'))
    .map((part) => part.slice('URI:'.length).trim())
    .filter(Boolean)
}

function normalizeSignerUri(uri) {
  if (typeof uri !== 'string' || !uri.trim()) return null
  const at = uri.lastIndexOf('@')
  if (at <= 0 || at === uri.length - 1) return null
  const base = uri.slice(0, at).trim().replace(/\/+$/, '').toLowerCase()
  const ref = uri.slice(at + 1).trim()
  if (!base || !ref) return null
  return { base, ref, raw: uri.trim() }
}

function checkCertificateIssuedBy(child, issuer) {
  try {
    if (!child.checkIssued(issuer)) return false
    return child.verify(issuer.publicKey)
  } catch {
    return false
  }
}

function validateLeafExtensions(leaf) {
  let ext
  try {
    ext = parseX509Extensions(leaf)
  } catch {
    return { ok: false, reason: 'invalid-signing-certificate' }
  }
  // Leaf signing certificate must NEVER be a CA.
  if (leaf.ca === true || ext.basicConstraints?.isCa === true) {
    return { ok: false, reason: 'invalid-certificate-constraints' }
  }
  // KeyUsage (when present, and standard on Fulcio leaf certs) must permit digitalSignature (bit 0).
  if (ext.keyUsageBits && !ext.keyUsageBits.has(0)) {
    return { ok: false, reason: 'invalid-certificate-key-usage' }
  }
  // Extended Key Usage must explicitly authorize codeSigning (1.3.6.1.5.5.7.3.3).
  const nodeEku = Array.isArray(leaf.keyUsage) ? new Set(leaf.keyUsage) : null
  const hasCodeSigning =
    (ext.extKeyUsageOids && ext.extKeyUsageOids.has(OID_EKU_CODE_SIGNING)) ||
    (nodeEku && nodeEku.has(OID_EKU_CODE_SIGNING))
  if (!hasCodeSigning) {
    return { ok: false, reason: 'invalid-certificate-eku' }
  }
  return { ok: true }
}

function validateCaExtensions(caCert, intermediateDepthBelow) {
  let ext
  try {
    ext = parseX509Extensions(caCert)
  } catch {
    return { ok: false, reason: 'invalid-signing-certificate' }
  }
  if (caCert.ca !== true || ext.basicConstraints?.isCa !== true) {
    return { ok: false, reason: 'invalid-certificate-constraints' }
  }
  // CA KeyUsage (when present) must include keyCertSign (bit 5).
  if (ext.keyUsageBits && !ext.keyUsageBits.has(5)) {
    return { ok: false, reason: 'invalid-certificate-key-usage' }
  }
  if (
    ext.basicConstraints?.pathLenConstraint !== null &&
    ext.basicConstraints?.pathLenConstraint !== undefined &&
    intermediateDepthBelow > ext.basicConstraints.pathLenConstraint
  ) {
    return { ok: false, reason: 'invalid-certificate-constraints' }
  }
  return { ok: true }
}

function resolveFullTrustedChain(certs, material) {
  // Verify linkage along the provided chain first.
  for (let i = 0; i < certs.length - 1; i += 1) {
    if (!checkCertificateIssuedBy(certs[i], certs[i + 1])) {
      return { ok: false, reason: 'invalid-certificate-chain' }
    }
  }
  const top = certs[certs.length - 1]
  // Match against any trusted CA chain in `certificateAuthorities` (handles
  // both root-included chains and v0.3 leaf-only bundles whose intermediate(s)
  // live in TrustedRoot.certificateAuthorities).
  for (const caEntry of material.certificateAuthorities) {
    const caChain = caEntry.chain
    const root = caEntry.root
    if (!root || root.ca !== true) continue
    // Case 1: top of bundle chain IS the trusted root itself.
    if (top.fingerprint256 === root.fingerprint256) {
      return { ok: true, fullChain: certs, caEntry }
    }
    // Case 2: top of bundle chain was directly issued by the trusted root.
    if (checkCertificateIssuedBy(top, root)) {
      return { ok: true, fullChain: [...certs, root], caEntry }
    }
    // Case 3: top of bundle chain was issued by an intermediate in TrustedRoot.
    for (let j = 0; j < caChain.length; j += 1) {
      const caCert = caChain[j]
      if (top.fingerprint256 === caCert.fingerprint256) {
        const suffix = caChain.slice(j + 1)
        const combined = [...certs, ...suffix]
        let suffixValid = true
        for (let k = certs.length - 1; k < combined.length - 1; k += 1) {
          if (!checkCertificateIssuedBy(combined[k], combined[k + 1])) {
            suffixValid = false
            break
          }
        }
        if (suffixValid) return { ok: true, fullChain: combined, caEntry }
      }
      if (checkCertificateIssuedBy(top, caCert)) {
        const suffix = caChain.slice(j)
        const combined = [...certs, ...suffix]
        let suffixValid = true
        for (let k = certs.length - 1; k < combined.length - 1; k += 1) {
          if (!checkCertificateIssuedBy(combined[k], combined[k + 1])) {
            suffixValid = false
            break
          }
        }
        if (suffixValid) return { ok: true, fullChain: combined, caEntry }
      }
    }
  }
  return { ok: false, reason: 'untrusted-certificate-chain' }
}

/**
 * Verify a Sigstore bundle's DSSE PAE signature, full Fulcio X.509 PKI chain,
 * Rekor transparency log inclusion proof + checkpoint + SET, and GitHub Actions
 * SAN workflow identity.
 *
 * Fails closed whenever trust material is missing, empty, or invalid.
 */
export function verifySigstoreDsseBundle(
  bundle,
  dsseEnvelope,
  payloadBytes,
  {
    expectedRepo,
    expectedWf,
    expectedRef,
    nowMs = Date.now(),
    trustMaterial = null,
    trustedRoots = null,
    tlogKeys = null,
    requireTlog = true,
  },
) {
  const normalizedTrust = normalizeTrustMaterial(
    trustMaterial ?? (trustedRoots ? { trustedRoots, ...(tlogKeys ? { tlogKeys } : {}) } : null),
  )
  if (!normalizedTrust.ok) {
    return { ok: false, reason: 'missing-trust-root' }
  }
  const material = normalizedTrust.material

  const vm = bundle?.verificationMaterial
  if (!vm || typeof vm !== 'object') {
    return { ok: false, reason: 'missing-verification-material' }
  }
  const chainRaw = Array.isArray(vm?.x509CertificateChain?.certificates)
    ? vm.x509CertificateChain.certificates
        .map((entry) => entry?.rawBytes)
        .filter((raw) => typeof raw === 'string' && raw.trim() !== '')
    : []
  const singleRaw = typeof vm?.certificate?.rawBytes === 'string' && vm.certificate.rawBytes.trim() !== ''
    ? vm.certificate.rawBytes.trim()
    : null
  const certB64List = chainRaw.length > 0 ? chainRaw : singleRaw ? [singleRaw] : []
  if (certB64List.length === 0) {
    return { ok: false, reason: 'missing-signing-certificate' }
  }
  const sigs = Array.isArray(dsseEnvelope?.signatures) ? dsseEnvelope.signatures : []
  if (sigs.length === 0) {
    return { ok: false, reason: 'missing-dsse-signature' }
  }

  const certs = []
  for (const certB64 of certB64List) {
    try {
      certs.push(new X509Certificate(Buffer.from(certB64, 'base64')))
    } catch {
      return { ok: false, reason: 'invalid-signing-certificate' }
    }
  }

  // 1. Validate leaf certificate constraints, KeyUsage, and EKU.
  const leaf = certs[0]
  const leafExtCheck = validateLeafExtensions(leaf)
  if (!leafExtCheck.ok) return leafExtCheck

  // 2. Verify full X.509 certificate chain up to a trusted root.
  const chainResolution = resolveFullTrustedChain(certs, material)
  if (!chainResolution.ok) return chainResolution
  const { fullChain, caEntry } = chainResolution

  // 3. Validate CA BasicConstraints (cA=true, pathLenConstraint) & KeyUsage
  //    (keyCertSign) on every issuer cert, plus revocation denylist.
  for (let i = 1; i < fullChain.length; i += 1) {
    const intermediateDepthBelow = i - 1
    const caCheck = validateCaExtensions(fullChain[i], intermediateDepthBelow)
    if (!caCheck.ok) return caCheck
  }
  for (const cert of fullChain) {
    const fp = cert.fingerprint256.toUpperCase()
    const serial = cert.serialNumber.toUpperCase()
    if (material.revokedFingerprints.has(fp) || material.revokedSerials.has(serial)) {
      return { ok: false, reason: 'revoked-certificate' }
    }
  }

  // 4. Verify DSSE PAE cryptographic signature using the leaf certificate key
  //    FIRST, so Rekor transparency-log binding can only match signatures that
  //    genuinely verified under `leaf.publicKey` (preventing multi-signature
  //    envelope splice attacks).
  const payloadType = typeof dsseEnvelope?.payloadType === 'string' && dsseEnvelope.payloadType
    ? dsseEnvelope.payloadType
    : 'application/vnd.in-toto+json'
  const pae = dssePae(payloadType, payloadBytes)
  const verifiedDsseSigs = new Set()
  for (const sigEntry of sigs) {
    if (typeof sigEntry?.sig !== 'string' || !sigEntry.sig.trim()) continue
    const trimmed = sigEntry.sig.trim()
    const sigBytes = Buffer.from(trimmed, 'base64')
    if (verifyKeySignature(pae, leaf.publicKey, sigBytes)) {
      verifiedDsseSigs.add(trimmed)
    }
  }
  if (verifiedDsseSigs.size === 0) {
    return { ok: false, reason: 'invalid-dsse-signature' }
  }

  // 5. Verify Rekor transparency log entry (inclusion proof + checkpoint + SET)
  //    against the verified DSSE signature(s) to obtain a cryptographically
  //    verified timestamp. Never trust raw unverified `integratedTime`.
  const tlogEntries = Array.isArray(vm.tlogEntries) ? vm.tlogEntries : []
  let checkTimeMs = nowMs
  let tlogVerified = false
  if (tlogEntries.length > 0) {
    let tlogOk = null
    for (const entry of tlogEntries) {
      const res = verifyTlogEntry(entry, verifiedDsseSigs, payloadBytes, material)
      if (res.ok) {
        tlogOk = res
        break
      }
    }
    if (!tlogOk) {
      return { ok: false, reason: 'invalid-inclusion-proof' }
    }
    checkTimeMs = tlogOk.verifiedTimeMs
    tlogVerified = true
  } else if (requireTlog) {
    return { ok: false, reason: 'invalid-inclusion-proof' }
  }

  // 6. Verify validity windows of every cert in the chain + CA `validFor`
  //    against the verified timestamp.
  if (caEntry.validFor?.startMs !== null && checkTimeMs < caEntry.validFor.startMs) {
    return { ok: false, reason: 'expired-or-not-yet-valid-certificate' }
  }
  if (caEntry.validFor?.endMs !== null && checkTimeMs > caEntry.validFor.endMs) {
    return { ok: false, reason: 'expired-or-not-yet-valid-certificate' }
  }
  for (const cert of fullChain) {
    const validFrom = Date.parse(cert.validFrom)
    const validTo = Date.parse(cert.validTo)
    if (!Number.isFinite(validFrom) || !Number.isFinite(validTo) || validFrom > validTo) {
      return { ok: false, reason: 'invalid-certificate-validity' }
    }
    if (checkTimeMs < validFrom || checkTimeMs > validTo) {
      return { ok: false, reason: 'expired-or-not-yet-valid-certificate' }
    }
  }

  // 7. Verify GitHub Actions workflow signer identity from certificate SAN URI.
  const sanUris = parseSanUris(leaf.subjectAltName).map(normalizeSignerUri).filter(Boolean)
  if (sanUris.length === 0) {
    return { ok: false, reason: 'missing-certificate-identity' }
  }
  const expectedIdentityBase =
    expectedRepo && expectedWf ? `${expectedRepo}/${expectedWf}`.toLowerCase() : null
  const matchedIdentity = sanUris.find((entry) => {
    if (expectedIdentityBase && entry.base !== expectedIdentityBase) return false
    if (expectedRef && entry.ref !== expectedRef) return false
    return true
  })
  if (!matchedIdentity) {
    return { ok: false, reason: 'certificate-identity-mismatch' }
  }
  return {
    ok: true,
    signatureVerified: true,
    tlogVerified,
    verifiedTimeMs: checkTimeMs,
    signerIdentity: matchedIdentity.raw,
  }
}
