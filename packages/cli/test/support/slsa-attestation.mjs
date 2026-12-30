/**
 * Zero-dependency X.509 v3 + DSSE SLSA attestation fixture generator for tests.
 *
 * Generates real ECDSA P-256 CA and leaf certificates with SAN URI extensions
 * and configurable validity windows, and signs DSSEv1 PAE envelopes so tests
 * exercise genuine `node:crypto` X.509 + signature verification.
 */
import { generateKeyPairSync, randomBytes, sign as cryptoSign, X509Certificate } from 'node:crypto'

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
  // Strip leading zero bytes while preserving positive sign bit
  let i = 0
  while (i < buf.length - 1 && buf[i] === 0 && (buf[i + 1] & 0x80) === 0) i += 1
  buf = buf.subarray(i)
  if (buf[0] & 0x80) buf = Buffer.concat([Buffer.from([0x00]), buf])
  return derTag(0x02, buf)
}

function derBitString(buf) {
  return derTag(0x03, Buffer.concat([Buffer.from([0x00]), buf]))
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

// ecdsa-with-SHA256 = 1.2.840.10045.4.3.2
const SIG_ALG_ECDSA_SHA256 = derSeq(derOid('1.2.840.10045.4.3.2'))

function buildX509({
  subjectCn,
  issuerCn,
  publicKey,
  signerPrivateKey,
  notBefore,
  notAfter,
  isCa = false,
  sanUri = null,
}) {
  const version = derTag(0xa0, derInt(2)) // v3
  const serial = derInt(Buffer.concat([Buffer.from([0x01]), randomBytes(8)]))
  const spki = publicKey.export({ type: 'spki', format: 'der' })
  const validity = derSeq(derGeneralizedTime(notBefore), derGeneralizedTime(notAfter))

  const extensions = []
  if (isCa) {
    // basicConstraints (2.5.29.19), critical = true, cA = true
    const bcVal = derSeq(Buffer.from([0x01, 0x01, 0xff]))
    extensions.push(derSeq(derOid('2.5.29.19'), Buffer.from([0x01, 0x01, 0xff]), derOctetString(bcVal)))
  }
  if (sanUri) {
    // subjectAltName (2.5.29.17): GeneralNames -> [6] uniformResourceIdentifier (0x86)
    const uriEntry = derTag(0x86, Buffer.from(sanUri, 'ascii'))
    const sanVal = derSeq(uriEntry)
    extensions.push(derSeq(derOid('2.5.29.17'), derOctetString(sanVal)))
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

let cachedCa = null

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
    expired = false,
    notYetValid = false,
    ca = getTestFulcioCa(),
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

  const certKey = wrongCertificate ? generateKeyPairSync('ec', { namedCurve: 'P-256' }).publicKey : leafKeys.publicKey
  const leaf = buildX509({
    subjectCn: 'GitHub Actions OIDC',
    issuerCn: 'Test Fulcio Root CA',
    publicKey: certKey,
    signerPrivateKey: ca.keys.privateKey,
    notBefore,
    notAfter,
    sanUri: signerIdentity,
  })

  const rawSig = cryptoSign('sha256', pae, leafKeys.privateKey)
  const sigBuf = forgedSignature ? Buffer.from(rawSig.map((b, i) => (i === 0 ? b ^ 0xff : b))) : rawSig

  const dsseEnvelope = {
    payloadType,
    payload: payloadBytes.toString('base64'),
    ...(omitSignature ? {} : { signatures: [{ sig: sigBuf.toString('base64') }] }),
  }

  let verificationMaterial
  if (!omitVerificationMaterial) {
    if (omitCertificate) {
      verificationMaterial = {}
    } else if (brokenChain) {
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
      verificationMaterial = {
        x509CertificateChain: {
          certificates: [
            { rawBytes: leaf.der.toString('base64') },
            { rawBytes: rogueCert.der.toString('base64') },
          ],
        },
      }
    } else {
      verificationMaterial = {
        x509CertificateChain: {
          certificates: [
            { rawBytes: leaf.der.toString('base64') },
            { rawBytes: ca.der.toString('base64') },
          ],
        },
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
