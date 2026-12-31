/**
 * Zero-dependency X.509 v3 + DSSE + Rekor SLSA attestation fixture generator
 * for tests (F-02 / REL-03).
 *
 * Generates real ECDSA P-256 Fulcio Root/Intermediate/Leaf certificates with
 * proper BasicConstraints, KeyUsage, ExtendedKeyUsage (`codeSigning`), and SAN
 * URI extensions, signs DSSEv1 PAE envelopes, and builds real RFC 6962 Merkle
 * inclusion proofs, C2SP signed checkpoints, and Rekor SET (`inclusionPromise`)
 * entries so tests exercise genuine `node:crypto` PKI + Rekor verification.
 */
import { createHash, generateKeyPairSync, randomBytes, sign as cryptoSign, X509Certificate } from 'node:crypto'

const OID_BASIC_CONSTRAINTS = '2.5.29.19'
const OID_KEY_USAGE = '2.5.29.15'
const OID_EXT_KEY_USAGE = '2.5.29.37'
const OID_SAN = '2.5.29.17'
const OID_EKU_CODE_SIGNING = '1.3.6.1.5.5.7.3.3'

function derLen(len) {
  if (len < 0x80) return Buffer.from([len])
  const bytes = []
  let n = len
  while (n > 0) {
    bytes.unshift(n & 0xff)
    n >>= 8
  }
  return Buffer.from([0x80 | bytes.length, ...bytes])
}

function derTag(tag, body) {
  return Buffer.concat([Buffer.from([tag]), derLen(body.length), body])
}

function derSeq(...items) {
  return derTag(0x30, Buffer.concat(items))
}

function derSet(...items) {
  return derTag(0x31, Buffer.concat(items))
}

function derInt(value) {
  let buf = Buffer.isBuffer(value) ? value : Buffer.from([value])
  let i = 0
  while (i < buf.length - 1 && buf[i] === 0 && (buf[i + 1] & 0x80) === 0) i += 1
  buf = buf.subarray(i)
  if (buf[0] & 0x80) buf = Buffer.concat([Buffer.from([0x00]), buf])
  return derTag(0x02, buf)
}

function derBitString(buf, unusedBits = 0) {
  return derTag(0x03, Buffer.concat([Buffer.from([unusedBits]), buf]))
}

function derOctetString(buf) {
  return derTag(0x04, buf)
}

function derOid(dotStr) {
  const parts = dotStr.split('.').map(Number)
  const out = [parts[0] * 40 + parts[1]]
  for (let i = 2; i < parts.length; i += 1) {
    let v = parts[i]
    const enc = [v & 0x7f]
    v >>= 7
    while (v > 0) {
      enc.unshift((v & 0x7f) | 0x80)
      v >>= 7
    }
    out.push(...enc)
  }
  return derTag(0x06, Buffer.from(out))
}

function derUtf8(str) {
  return derTag(0x0c, Buffer.from(str, 'utf8'))
}

function derGeneralizedTime(date) {
  const pad = (n, w = 2) => String(n).padStart(w, '0')
  const s =
    `${pad(date.getUTCFullYear(), 4)}${pad(date.getUTCMonth() + 1)}${pad(date.getUTCDate())}` +
    `${pad(date.getUTCHours())}${pad(date.getUTCMinutes())}${pad(date.getUTCSeconds())}Z`
  return derTag(0x18, Buffer.from(s, 'ascii'))
}

function derName(cn) {
  return derSeq(derSet(derSeq(derOid('2.5.4.3'), derUtf8(cn))))
}

function derKeyUsageExt(bits, critical = true) {
  // bits: array of 0-based X.509 KeyUsage bit positions (0=digitalSignature, 5=keyCertSign, 6=cRLSign)
  let byte = 0
  let maxBit = 0
  for (const bit of bits) {
    byte |= 0x80 >> bit
    if (bit > maxBit) maxBit = bit
  }
  const unused = 7 - maxBit
  const ku = derBitString(Buffer.from([byte]), unused)
  return derSeq(
    derOid(OID_KEY_USAGE),
    ...(critical ? [Buffer.from([0x01, 0x01, 0xff])] : []),
    derOctetString(ku),
  )
}

// ecdsa-with-SHA256 = 1.2.840.10045.4.3.2
const SIG_ALG_ECDSA_SHA256 = derSeq(derOid('1.2.840.10045.4.3.2'))

export function buildX509({
  subjectCn,
  issuerCn,
  publicKey,
  signerPrivateKey,
  notBefore,
  notAfter,
  isCa = false,
  pathLenConstraint = null,
  keyUsageBits = null,
  ekuOids = null,
  sanUri = null,
}) {
  const version = derTag(0xa0, derInt(2)) // v3
  const serial = derInt(Buffer.concat([Buffer.from([0x01]), randomBytes(8)]))
  const spki = publicKey.export({ type: 'spki', format: 'der' })
  const validity = derSeq(derGeneralizedTime(notBefore), derGeneralizedTime(notAfter))

  const extensions = []
  if (isCa) {
    const bcItems = [Buffer.from([0x01, 0x01, 0xff])]
    if (typeof pathLenConstraint === 'number') bcItems.push(derInt(pathLenConstraint))
    extensions.push(
      derSeq(derOid(OID_BASIC_CONSTRAINTS), Buffer.from([0x01, 0x01, 0xff]), derOctetString(derSeq(...bcItems))),
    )
    const caKu = keyUsageBits ?? [5, 6] // keyCertSign, cRLSign
    if (caKu.length > 0) extensions.push(derKeyUsageExt(caKu, true))
  } else {
    extensions.push(
      derSeq(derOid(OID_BASIC_CONSTRAINTS), Buffer.from([0x01, 0x01, 0xff]), derOctetString(derSeq())),
    )
    const leafKu = keyUsageBits ?? [0] // digitalSignature
    if (leafKu.length > 0) extensions.push(derKeyUsageExt(leafKu, true))
    const leafEkU = ekuOids === null ? [OID_EKU_CODE_SIGNING] : ekuOids
    if (leafEkU.length > 0) {
      extensions.push(derSeq(derOid(OID_EXT_KEY_USAGE), derOctetString(derSeq(...leafEkU.map((o) => derOid(o))))))
    }
  }
  if (sanUri) {
    const uriEntry = derTag(0x86, Buffer.from(sanUri, 'ascii'))
    const sanVal = derSeq(uriEntry)
    extensions.push(derSeq(derOid(OID_SAN), derOctetString(sanVal)))
  }

  const tbsParts = [
    version,
    serial,
    SIG_ALG_ECDSA_SHA256,
    derName(issuerCn),
    validity,
    derName(subjectCn),
    spki,
  ]
  if (extensions.length > 0) {
    tbsParts.push(derTag(0xa3, derSeq(...extensions)))
  }
  const tbs = derSeq(...tbsParts)
  const signature = cryptoSign('sha256', tbs, signerPrivateKey)
  const certDer = derSeq(tbs, SIG_ALG_ECDSA_SHA256, derBitString(signature))
  return { der: certDer, cert: new X509Certificate(certDer) }
}

function dssePae(payloadType, payloadBytes) {
  const typeBytes = Buffer.from(String(payloadType), 'utf8')
  const header = Buffer.from(`DSSEv1 ${typeBytes.length} `, 'utf8')
  const mid = Buffer.from(` ${payloadBytes.length} `, 'utf8')
  return Buffer.concat([header, typeBytes, mid, payloadBytes])
}

function hashLeaf(data) {
  return createHash('sha256').update(Buffer.from([0x00])).update(data).digest()
}

function hashChildren(left, right) {
  return createHash('sha256').update(Buffer.from([0x01])).update(left).update(right).digest()
}

let cachedCa = null
let cachedIntermediate = null
let cachedRekor = null

export function getTestFulcioCa() {
  if (cachedCa) return cachedCa
  const caKeys = generateKeyPairSync('ec', { namedCurve: 'P-256' })
  const now = Date.now()
  const { der, cert } = buildX509({
    subjectCn: 'Test Fulcio Root CA',
    issuerCn: 'Test Fulcio Root CA',
    publicKey: caKeys.publicKey,
    signerPrivateKey: caKeys.privateKey,
    notBefore: new Date(now - 365 * 86400_000),
    notAfter: new Date(now + 365 * 86400_000),
    isCa: true,
  })
  cachedCa = { keys: caKeys, der, cert }
  return cachedCa
}

export function getTestFulcioIntermediate() {
  if (cachedIntermediate) return cachedIntermediate
  const root = getTestFulcioCa()
  const intKeys = generateKeyPairSync('ec', { namedCurve: 'P-256' })
  const now = Date.now()
  const { der, cert } = buildX509({
    subjectCn: 'Test Fulcio Intermediate CA',
    issuerCn: 'Test Fulcio Root CA',
    publicKey: intKeys.publicKey,
    signerPrivateKey: root.keys.privateKey,
    notBefore: new Date(now - 180 * 86400_000),
    notAfter: new Date(now + 180 * 86400_000),
    isCa: true,
    pathLenConstraint: 0,
  })
  cachedIntermediate = { keys: intKeys, der, cert, root }
  return cachedIntermediate
}

export function getTestRekorLog() {
  if (cachedRekor) return cachedRekor
  const keys = generateKeyPairSync('ec', { namedCurve: 'P-256' })
  const spkiDer = keys.publicKey.export({ type: 'spki', format: 'der' })
  const logId = createHash('sha256').update(spkiDer).digest()
  cachedRekor = {
    keys,
    spkiDer,
    logId,
    logIdHex: logId.toString('hex'),
    logIdB64: logId.toString('base64'),
  }
  return cachedRekor
}

/** Test-only Sigstore TrustedRoot JSON (matches official protobuf-JSON schema). */
export function getTestTrustedRootJson({ ca = getTestFulcioCa(), intermediate = null, rekor = getTestRekorLog() } = {}) {
  const certs = intermediate
    ? [{ rawBytes: intermediate.der.toString('base64') }, { rawBytes: ca.der.toString('base64') }]
    : [{ rawBytes: ca.der.toString('base64') }]
  return {
    mediaType: 'application/vnd.dev.sigstore.trustedroot+json;version=0.1',
    certificateAuthorities: [
      {
        certChain: { certificates: certs },
        validFor: {
          start: new Date(Date.now() - 365 * 86400_000).toISOString(),
          end: new Date(Date.now() + 365 * 86400_000).toISOString(),
        },
      },
    ],
    tlogs: [
      {
        baseUrl: 'https://rekor.sigstore.test',
        hashAlgorithm: 'SHA2_256',
        logId: { keyId: rekor.logIdB64 },
        publicKey: {
          rawBytes: rekor.spkiDer.toString('base64'),
          keyDetails: 'PKIX_ECDSA_P256_SHA_256',
          validFor: {
            start: new Date(Date.now() - 365 * 86400_000).toISOString(),
          },
        },
      },
    ],
  }
}

export function getTestTrustMaterial({ ca = getTestFulcioCa(), rekor = getTestRekorLog() } = {}) {
  return {
    trustedRoots: [ca.cert],
    tlogKeys: [{ logId: rekor.logId, publicKey: rekor.keys.publicKey }],
  }
}

function buildRekorTlogEntry({
  payloadBytes,
  sigB64,
  leafDer,
  rekor = getTestRekorLog(),
  integratedTimeSec = Math.floor(Date.now() / 1000),
  tamperProofHash = false,
  tamperRootHash = false,
  tamperTreeSize = false,
  tamperCheckpointSig = false,
  tamperSet = false,
  omitInclusionProof = false,
  omitSet = false,
  unboundBody = false,
}) {
  const payloadSha256 = unboundBody
    ? '0'.repeat(64)
    : createHash('sha256').update(payloadBytes).digest('hex')
  const bodyObj = {
    apiVersion: '0.0.1',
    kind: 'dsse',
    spec: {
      payloadHash: { algorithm: 'sha256', value: payloadSha256 },
      signatures: [
        {
          signature: sigB64,
          verifier: leafDer.toString('base64'),
        },
      ],
    },
  }
  const bodyBytes = Buffer.from(JSON.stringify(bodyObj), 'utf8')
  const canonicalizedBody = bodyBytes.toString('base64')

  // Build a genuine 3-leaf Merkle tree where our entry sits at logIndex = 1:
  //   H01 = hashChildren(L0, L1)
  //   Root = hashChildren(H01, L2)
  // Inclusion proof for logIndex = 1, treeSize = 3: hashes = [L0, L2].
  const l0 = hashLeaf(Buffer.from('rekor-sibling-leaf-0', 'utf8'))
  const l1 = hashLeaf(bodyBytes)
  const l2 = hashLeaf(Buffer.from('rekor-sibling-leaf-2', 'utf8'))
  const h01 = hashChildren(l0, l1)
  const realRoot = hashChildren(h01, l2)
  const logIndex = 1
  const realTreeSize = 3

  const proofHashes = [
    tamperProofHash ? Buffer.from(l0.map((b, i) => (i === 0 ? b ^ 0xff : b))) : l0,
    l2,
  ]
  const reportedRoot = tamperRootHash
    ? Buffer.from(realRoot.map((b, i) => (i === 0 ? b ^ 0xff : b)))
    : realRoot
  const reportedTreeSize = tamperTreeSize ? realTreeSize + 1 : realTreeSize

  // C2SP Signed Note checkpoint is always signed by Rekor over the genuine
  // (realTreeSize, realRoot). Attackers do not possess Rekor's private key.
  const noteBody = `rekor.sigstore.test - 1\n${realTreeSize}\n${realRoot.toString('base64')}`
  const rawCheckpointSig = cryptoSign('sha256', Buffer.from(`${noteBody}\n`, 'utf8'), rekor.keys.privateKey)
  const checkpointSig = tamperCheckpointSig
    ? Buffer.from(rawCheckpointSig.map((b, i) => (i === 0 ? b ^ 0xff : b)))
    : rawCheckpointSig
  const noteSigPayload = Buffer.concat([rekor.logId.subarray(0, 4), checkpointSig]).toString('base64')
  const checkpointEnvelope = `${noteBody}\n\n\u2014 rekor.sigstore.test ${noteSigPayload}\n`

  // Rekor SET (`inclusionPromise.signedEntryTimestamp`)
  const setInput = Buffer.from(
    JSON.stringify({
      body: canonicalizedBody,
      integratedTime: integratedTimeSec,
      logID: rekor.logIdHex,
      logIndex,
    }),
    'utf8',
  )
  const rawSet = cryptoSign('sha256', setInput, rekor.keys.privateKey)
  const finalSet = tamperSet
    ? Buffer.from(rawSet.map((b, i) => (i === 0 ? b ^ 0xff : b)))
    : rawSet

  return {
    logIndex: String(logIndex),
    logId: { keyId: rekor.logIdB64 },
    kindVersion: { kind: 'dsse', version: '0.0.1' },
    integratedTime: String(integratedTimeSec),
    canonicalizedBody,
    ...(omitSet ? {} : { inclusionPromise: { signedEntryTimestamp: finalSet.toString('base64') } }),
    ...(omitInclusionProof
      ? {}
      : {
          inclusionProof: {
            logIndex: String(logIndex),
            rootHash: reportedRoot.toString('base64'),
            treeSize: String(reportedTreeSize),
            hashes: proofHashes.map((h) => h.toString('base64')),
            checkpoint: { envelope: checkpointEnvelope },
          },
        }),
  }
}

export function createSignedAttestation(
  pkg,
  {
    commit,
    repository = 'https://github.com/CurtisTong/nebis',
    workflow = '.github/workflows/release.yml',
    ref = 'refs/tags/v1.2.3',
    sha512Hex,
    subjectName = `pkg:npm/${encodeURIComponent(pkg.name)}@${pkg.version}`,
    signerIdentity = `${repository}/${workflow}@${ref}`,
    omitSignature = false,
    omitVerificationMaterial = false,
    omitCertificate = false,
    forgedSignature = false,
    wrongCertificate = false,
    brokenChain = false,
    useIntermediate = false,
    selfSignedLeaf = false,
    leafIsCa = false,
    leafEkuOids = null,
    leafKeyUsageBits = null,
    expired = false,
    notYetValid = false,
    omitTlog = false,
    tlogIntegratedTimeSec = null,
    tlogOptions = {},
    ca = getTestFulcioCa(),
    rekor = getTestRekorLog(),
  } = {},
) {
  const statement = {
    _type: 'https://in-toto.io/Statement/v1',
    subject: [{ name: subjectName, digest: { sha512: sha512Hex } }],
    predicateType: 'https://slsa.dev/provenance/v1',
    predicate: {
      buildDefinition: {
        externalParameters: { workflow: { repository, ref, path: workflow } },
        resolvedDependencies: [{ uri: `git+${repository}@${ref}`, digest: { gitCommit: commit } }],
      },
    },
  }
  const payloadType = 'application/vnd.in-toto+json'
  const payloadBytes = Buffer.from(JSON.stringify(statement), 'utf8')
  const pae = dssePae(payloadType, payloadBytes)

  const leafKeys = generateKeyPairSync('ec', { namedCurve: 'P-256' })
  const now = Date.now()
  const notBefore = expired
    ? new Date(now - 7200_000)
    : notYetValid
      ? new Date(now + 3600_000)
      : new Date(now - 3600_000)
  const notAfter = expired
    ? new Date(now - 3600_000)
    : notYetValid
      ? new Date(now + 7200_000)
      : new Date(now + 3600_000)

  const intermediate = useIntermediate ? getTestFulcioIntermediate() : null
  const issuer = selfSignedLeaf ? null : (intermediate ?? ca)
  const certKey = wrongCertificate ? generateKeyPairSync('ec', { namedCurve: 'P-256' }).publicKey : leafKeys.publicKey
  const leaf = buildX509({
    subjectCn: 'GitHub Actions OIDC',
    issuerCn: selfSignedLeaf
      ? 'GitHub Actions OIDC'
      : intermediate
        ? 'Test Fulcio Intermediate CA'
        : 'Test Fulcio Root CA',
    publicKey: certKey,
    signerPrivateKey: selfSignedLeaf ? leafKeys.privateKey : issuer.keys.privateKey,
    notBefore,
    notAfter,
    isCa: leafIsCa,
    keyUsageBits: leafKeyUsageBits,
    ekuOids: leafEkuOids,
    sanUri: signerIdentity,
  })

  const rawSig = cryptoSign('sha256', pae, leafKeys.privateKey)
  const sigBuf = forgedSignature ? Buffer.from(rawSig.map((b, i) => (i === 0 ? b ^ 0xff : b))) : rawSig
  const sigB64 = sigBuf.toString('base64')

  const dsseEnvelope = {
    payloadType,
    payload: payloadBytes.toString('base64'),
    ...(omitSignature ? {} : { signatures: [{ sig: sigB64 }] }),
  }

  let verificationMaterial
  if (!omitVerificationMaterial) {
    if (omitCertificate) {
      verificationMaterial = {}
    } else {
      let certificates
      if (brokenChain) {
        const rogueCa = generateKeyPairSync('ec', { namedCurve: 'P-256' })
        const rogueCert = buildX509({
          subjectCn: 'Rogue CA',
          issuerCn: 'Rogue CA',
          publicKey: rogueCa.publicKey,
          signerPrivateKey: rogueCa.privateKey,
          notBefore: new Date(now - 3600_000),
          notAfter: new Date(now + 3600_000),
          isCa: true,
        })
        certificates = [
          { rawBytes: leaf.der.toString('base64') },
          { rawBytes: rogueCert.der.toString('base64') },
        ]
      } else if (selfSignedLeaf) {
        certificates = [{ rawBytes: leaf.der.toString('base64') }]
      } else if (intermediate) {
        certificates = [
          { rawBytes: leaf.der.toString('base64') },
          { rawBytes: intermediate.der.toString('base64') },
          { rawBytes: ca.der.toString('base64') },
        ]
      } else {
        certificates = [
          { rawBytes: leaf.der.toString('base64') },
          { rawBytes: ca.der.toString('base64') },
        ]
      }
      const tlogEntries = omitTlog
        ? []
        : [
            buildRekorTlogEntry({
              payloadBytes,
              sigB64,
              leafDer: leaf.der,
              rekor,
              integratedTimeSec: tlogIntegratedTimeSec ?? Math.floor(now / 1000),
              ...tlogOptions,
            }),
          ]
      verificationMaterial = {
        x509CertificateChain: { certificates },
        ...(tlogEntries.length > 0 ? { tlogEntries } : {}),
      }
    }
  }

  return {
    predicateType: 'https://slsa.dev/provenance/v1',
    bundle: {
      dsseEnvelope,
      ...(verificationMaterial ? { verificationMaterial } : {}),
    },
  }
}
