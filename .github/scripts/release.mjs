import { execFile } from 'node:child_process'
import { createHash, verify as cryptoVerify, X509Certificate } from 'node:crypto'
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'
import { promisify } from 'node:util'

const registry = 'https://registry.npmjs.org'
const interval = 15_000
const budget = 12 * 60_000
const readJson = (path) => JSON.parse(readFileSync(path, 'utf8'))

// RFC-0002 V1: 7 workspace packages. Core pair (cli + nebis) stays lockstep;
// peripheral packages version independently via SemVer.
export const WORKSPACE_PACKAGES = ['cli', 'nebis', 'skill', 'dsh', 'opencode', 'registry', 'provider-gbrain']
export const CORE_LOCKSTEP = ['cli', 'nebis']

const PACKAGE_TAG = /^@nebis\/([a-z0-9-]+)@([0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?)$/
const CORE_TAG = /^v([0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?)$/
const PACKAGES_INPUT = /^[a-z-]+(,[a-z-]+)*$/

/**
 * RELEASE-009: release.mjs must validate package-lock.json itself before
 * packing. `npm ci` does not reliably reject workspace version/dependency
 * drift, so the release gate reads the lockfile directly.
 */
export function validatePackageLock({ rootDir = process.cwd(), readJson: read = readJson } = {}) {
  const root = read(join(rootDir, 'package.json'))
  const lock = read(join(rootDir, 'package-lock.json'))
  const lockPackages = lock?.packages ?? {}
  const manifests = {}
  const problems = []
  for (const dir of WORKSPACE_PACKAGES) {
    const manifest = read(join(rootDir, 'packages', dir, 'package.json'))
    manifests[dir] = manifest
    const lockEntry = lockPackages[`packages/${dir}`]
    if (!lockEntry) problems.push(`package-lock.json 缺少 packages/${dir}`)
    else if (lockEntry.version !== manifest.version) {
      problems.push(`package-lock.json packages/${dir}.version=${lockEntry.version} 与 package.json ${manifest.version} 不一致`)
    }
    const link = lockPackages[`node_modules/@nebis/${dir}`]
    if (!link || link.resolved !== `packages/${dir}`) {
      problems.push(`package-lock.json 未将 node_modules/@nebis/${dir} 链接到 packages/${dir}`)
    }
  }
  const cliVersion = manifests.cli?.version
  const nebisVersion = manifests.nebis?.version
  if (root.version !== cliVersion) {
    problems.push(`根 package.json version=${root.version} 与 @nebis/cli ${cliVersion} 不一致`)
  }
  if (nebisVersion !== cliVersion) {
    problems.push(`核心绑定组版本不一致: @nebis/cli@${cliVersion} 与 @nebis/nebis@${nebisVersion}`)
  }
  const dep = manifests.nebis?.dependencies?.['@nebis/cli']
  if (dep !== cliVersion) {
    problems.push(`@nebis/nebis 必须精确依赖 @nebis/cli@${cliVersion}，实际 ${dep ?? '缺失'}`)
  }
  if (lockPackages['']?.version !== root.version) {
    problems.push(`package-lock.json root version=${lockPackages['']?.version} 与 package.json ${root.version} 不一致`)
  }
  if (lockPackages['packages/nebis']?.dependencies?.['@nebis/cli'] !== cliVersion) {
    problems.push(`package-lock.json packages/nebis 未精确锁定 @nebis/cli@${cliVersion}`)
  }
  if (problems.length) throw new Error(`package-lock.json 校验失败：${problems.join('；')}`)
  return { root, lock, manifests }
}

export function computePackageDigest({ name, version, integrity, files = [] }) {
  return createHash('sha256')
    .update(JSON.stringify({ name, version, integrity, files: [...files].sort() }))
    .digest('hex')
}

export function integrityToSha512Hex(integrity) {
  if (typeof integrity !== 'string' || !integrity.startsWith('sha512-')) return null
  const b64 = integrity.slice('sha512-'.length)
  if (!b64) return null
  const buf = Buffer.from(b64, 'base64')
  return buf.length === 64 ? buf.toString('hex') : null
}

function normalizeRepoUrl(url) {
  if (typeof url !== 'string' || !url.trim()) return null
  return url
    .trim()
    .replace(/^git\+/, '')
    .replace(/@.*$/, '')
    .replace(/\.git$/i, '')
    .replace(/\/+$/, '')
    .toLowerCase()
}

function normalizeWorkflowPath(value) {
  if (typeof value !== 'string' || !value.trim()) return null
  return value.trim().replace(/^\.\//, '')
}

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

/**
 * REL-03: Mandatory cryptographic verification of SLSA DSSE provenance.
 *
 * Requires:
 *  1. `bundle.verificationMaterial` with an X.509 signing certificate (or chain)
 *  2. Valid certificate chain (when multiple certs or trustedRoots are supplied)
 *  3. Certificate validity window covering the verification timestamp
 *  4. Non-empty `dsseEnvelope.signatures` with a valid signature over DSSE PAE
 *  5. Certificate SAN URI matching the expected GitHub Actions workflow identity
 */
function verifyDsseSignatureAndCertificate(
  bundle,
  dsseEnvelope,
  payloadBytes,
  { expectedRepo, expectedWf, expectedRef, nowMs = Date.now(), trustedRoots = null },
) {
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
  // Verify X.509 chain links when a certificate chain is present.
  for (let i = 0; i < certs.length - 1; i += 1) {
    try {
      if (!certs[i].verify(certs[i + 1].publicKey)) {
        return { ok: false, reason: 'invalid-certificate-chain' }
      }
    } catch {
      return { ok: false, reason: 'invalid-certificate-chain' }
    }
  }
  if (Array.isArray(trustedRoots) && trustedRoots.length > 0) {
    const top = certs[certs.length - 1]
    const roots = trustedRoots.map((root) => (root instanceof X509Certificate ? root : new X509Certificate(root)))
    const trusted = roots.some((root) => {
      if (top.fingerprint256 === root.fingerprint256) return true
      try {
        return top.verify(root.publicKey)
      } catch {
        return false
      }
    })
    if (!trusted) {
      return { ok: false, reason: 'untrusted-certificate-chain' }
    }
  }

  const leaf = certs[0]
  // Check certificate validity window against transparency log integratedTime (when present) or current time.
  const tlogIntegratedSec = Number(vm?.tlogEntries?.[0]?.integratedTime)
  const checkTimeMs =
    Number.isFinite(tlogIntegratedSec) && tlogIntegratedSec > 0 ? tlogIntegratedSec * 1000 : nowMs
  for (const cert of certs) {
    const validFrom = Date.parse(cert.validFrom)
    const validTo = Date.parse(cert.validTo)
    if (!Number.isFinite(validFrom) || !Number.isFinite(validTo) || validFrom > validTo) {
      return { ok: false, reason: 'invalid-certificate-validity' }
    }
    if (checkTimeMs < validFrom || checkTimeMs > validTo) {
      return { ok: false, reason: 'expired-or-not-yet-valid-certificate' }
    }
  }

  // Verify DSSE PAE cryptographic signature using leaf certificate public key.
  const payloadType = typeof dsseEnvelope?.payloadType === 'string' && dsseEnvelope.payloadType
    ? dsseEnvelope.payloadType
    : 'application/vnd.in-toto+json'
  const pae = dssePae(payloadType, payloadBytes)
  let sigValid = false
  for (const sigEntry of sigs) {
    if (typeof sigEntry?.sig !== 'string' || !sigEntry.sig.trim()) continue
    const sigBytes = Buffer.from(sigEntry.sig, 'base64')
    try {
      if (cryptoVerify('sha256', pae, leaf.publicKey, sigBytes) || cryptoVerify(null, pae, leaf.publicKey, sigBytes)) {
        sigValid = true
        break
      }
    } catch {
      /* try next signature */
    }
  }
  if (!sigValid) {
    return { ok: false, reason: 'invalid-dsse-signature' }
  }

  // Verify GitHub Actions workflow signer identity from certificate SAN URI.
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
  return { ok: true, signatureVerified: true, signerIdentity: matchedIdentity.raw }
}

/**
 * REL-02 / REL-03: Verify SLSA provenance attestations against the expected
 * package tarball sha512, source repository, commit SHA, workflow path, and
 * mandatory DSSE signature + X.509 certificate identity.
 */
export function verifyProvenanceAttestations(
  pkg,
  attestations,
  {
    expectedRepository = null,
    expectedWorkflow = '.github/workflows/release.yml',
    expectedRef = null,
    nowMs = Date.now(),
    trustedRoots = null,
  } = {},
) {
  const list = Array.isArray(attestations) ? attestations : []
  if (list.length === 0) {
    return { verified: false, reason: 'no-attestations' }
  }
  const expectedSha512 = integrityToSha512Hex(pkg?.integrity)
  if (!expectedSha512) {
    return { verified: false, reason: 'invalid-package-integrity' }
  }
  const expectedRepo = normalizeRepoUrl(expectedRepository)
  const expectedWf = normalizeWorkflowPath(expectedWorkflow)
  const expectedCommit = typeof pkg?.sha === 'string' && /^[0-9a-f]{40}$/i.test(pkg.sha)
    ? pkg.sha.toLowerCase()
    : null

  const slsaItems = list.filter(
    (item) => typeof item?.predicateType === 'string' && item.predicateType.startsWith('https://slsa.dev/provenance/'),
  )
  if (slsaItems.length === 0) {
    return { verified: false, reason: 'missing-slsa-provenance' }
  }

  let lastReason = 'invalid-provenance-bundle'
  for (const item of slsaItems) {
    const dsseEnvelope = item?.bundle?.dsseEnvelope
    const payloadB64 = dsseEnvelope?.payload
    if (typeof payloadB64 !== 'string' || !payloadB64.trim()) {
      lastReason = 'missing-dsse-payload'
      continue
    }
    const payloadBytes = Buffer.from(payloadB64, 'base64')
    let statement
    try {
      statement = JSON.parse(payloadBytes.toString('utf8'))
    } catch {
      lastReason = 'invalid-dsse-payload-json'
      continue
    }
    const subjects = Array.isArray(statement?.subject) ? statement.subject : []
    const matchedSubject = subjects.find((subj) => {
      const subjHex = typeof subj?.digest?.sha512 === 'string' ? subj.digest.sha512.toLowerCase() : null
      if (subjHex !== expectedSha512) return false
      if (typeof subj?.name !== 'string' || !subj.name) return false
      let decodedName = subj.name
      try { decodedName = decodeURIComponent(subj.name) } catch { /* keep raw */ }
      return decodedName === `pkg:npm/${pkg.name}@${pkg.version}` || decodedName.endsWith(`/${pkg.name}@${pkg.version}`)
    })
    if (!matchedSubject) {
      lastReason = 'subject-digest-or-name-mismatch'
      continue
    }

    const predicate = statement?.predicate ?? {}
    let repository = null
    let workflow = null
    let commit = null
    let ref = null

    if (predicate.buildDefinition && typeof predicate.buildDefinition === 'object') {
      const extWf = predicate.buildDefinition.externalParameters?.workflow ?? {}
      repository = typeof extWf.repository === 'string' ? extWf.repository : null
      workflow = typeof extWf.path === 'string' ? extWf.path : null
      ref = typeof extWf.ref === 'string' ? extWf.ref : null
      const deps = Array.isArray(predicate.buildDefinition.resolvedDependencies)
        ? predicate.buildDefinition.resolvedDependencies
        : []
      const repoNorm = normalizeRepoUrl(repository)
      for (const dep of deps) {
        const depCommit = dep?.digest?.gitCommit ?? dep?.digest?.sha1 ?? null
        if (typeof depCommit !== 'string' || !/^[0-9a-f]{40}$/i.test(depCommit)) continue
        const depRepo = normalizeRepoUrl(dep?.uri)
        if (!repoNorm || !depRepo || depRepo === repoNorm) {
          commit = depCommit.toLowerCase()
          if (!repository && typeof dep?.uri === 'string') repository = dep.uri.replace(/^git\+/, '').replace(/@[^/]+$/, '')
          break
        }
      }
      if (!commit) {
        const ghSha = predicate.buildDefinition.internalParameters?.github?.sha
        if (typeof ghSha === 'string' && /^[0-9a-f]{40}$/i.test(ghSha)) commit = ghSha.toLowerCase()
      }
    } else if (predicate.invocation?.configSource) {
      const cfg = predicate.invocation.configSource
      repository = typeof cfg.uri === 'string' ? cfg.uri.replace(/^git\+/, '').replace(/@[^/]+$/, '') : null
      workflow = typeof cfg.entryPoint === 'string' ? cfg.entryPoint : null
      const rawCommit = cfg.digest?.sha1 ?? cfg.digest?.gitCommit ?? null
      if (typeof rawCommit === 'string' && /^[0-9a-f]{40}$/i.test(rawCommit)) commit = rawCommit.toLowerCase()
    }

    const repoNorm = normalizeRepoUrl(repository)
    const wfNorm = normalizeWorkflowPath(workflow)
    if (!repoNorm || (expectedRepo && repoNorm !== expectedRepo)) {
      lastReason = `repository-mismatch(${repository ?? 'missing'})`
      continue
    }
    if (!commit || (expectedCommit && commit !== expectedCommit)) {
      lastReason = `commit-mismatch(${commit ?? 'missing'})`
      continue
    }
    if (!wfNorm || (expectedWf && wfNorm !== expectedWf)) {
      lastReason = `workflow-mismatch(${workflow ?? 'missing'})`
      continue
    }
    if (expectedRef && (!ref || ref !== expectedRef)) {
      lastReason = `ref-mismatch(${ref ?? 'missing'})`
      continue
    }
    const sigCheck = verifyDsseSignatureAndCertificate(item?.bundle, dsseEnvelope, payloadBytes, {
      expectedRepo: expectedRepo ?? repoNorm,
      expectedWf: expectedWf ?? wfNorm,
      expectedRef: expectedRef ?? ref,
      nowMs,
      trustedRoots,
    })
    if (!sigCheck.ok) {
      lastReason = sigCheck.reason
      continue
    }
    return {
      verified: true,
      signatureVerified: true,
      signerIdentity: sigCheck.signerIdentity,
      subjectDigest: expectedSha512,
      repository: repoNorm,
      workflow: wfNorm,
      commit,
      ...(ref ? { ref } : {}),
    }
  }
  return { verified: false, reason: lastReason }
}

function workflowRunFromEnv(env = process.env) {
  if (!env.GITHUB_RUN_ID) return null
  const server = env.GITHUB_SERVER_URL || 'https://github.com'
  const repository = env.GITHUB_REPOSITORY || ''
  return {
    id: env.GITHUB_RUN_ID,
    url: repository ? `${server}/${repository}/actions/runs/${env.GITHUB_RUN_ID}` : null,
  }
}

/**
 * N-014 / RELEASE-002: deterministic release compatibility manifest across all
 * workspace packages. When `packages` is supplied, only the actual release
 * targets are listed (RELEASE-008), each with version, integrity, gitHead,
 * provenance, files and packageDigest.
 */
export function buildReleaseManifest({
  rootDir = process.cwd(),
  gitSha = null,
  tag = null,
  ref = null,
  generatedAt = null,
  workflowRun = null,
  packages = null,
  read = readJson,
  readManifest = null,
  validateLock = true,
} = {}) {
  const readFile = readManifest ?? read
  let manifests = null
  if (validateLock) manifests = validatePackageLock({ rootDir, readJson: read }).manifests
  else {
    manifests = {}
    for (const dir of WORKSPACE_PACKAGES) {
      manifests[dir] = readFile(join(rootDir, 'packages', dir, 'package.json'))
    }
  }
  let kernel = null
  let entryDep = null
  const names = new Map()
  for (const dir of WORKSPACE_PACKAGES) {
    const manifest = manifests[dir]
    names.set(dir, manifest.name)
    if (dir === 'cli') kernel = manifest.version
    if (dir === 'nebis') entryDep = manifest.dependencies?.['@nebis/cli'] ?? null
  }
  const nebisVersion = manifests.nebis?.version
  if (!kernel || nebisVersion !== kernel || entryDep !== kernel) {
    throw new Error(`核心绑定组版本不一致: @nebis/cli=${kernel}, @nebis/nebis=${nebisVersion}, dep=${entryDep}`)
  }
  const provided = packages
    ? (Array.isArray(packages)
      ? Object.fromEntries(packages.map((pkg) => [pkg.name ?? `@nebis/${pkg.dir}`, pkg]))
      : { ...packages })
    : Object.fromEntries(WORKSPACE_PACKAGES.map((dir) => [`@nebis/${dir}`, null]))
  for (const name of Object.keys(provided)) {
    if (![...names.values()].includes(name)) throw new Error(`发布清单包含未知包: ${name}`)
  }
  const packageEntries = {}
  for (const dir of WORKSPACE_PACKAGES) {
    const manifest = manifests[dir]
    if (!(manifest.name in provided)) continue
    const data = provided[manifest.name] ?? {}
    const version = data.version ?? manifest.version
    if (version !== manifest.version) {
      throw new Error(`${manifest.name} 发布数据版本 ${version} 与 package.json ${manifest.version} 不一致`)
    }
    const integrity = data.integrity ?? null
    const gitHead = data.gitHead ?? data.sha ?? (gitSha ?? null)
    const files = Array.isArray(data.files)
      ? [...data.files]
      : Array.isArray(manifest.files) ? [...manifest.files] : []
    const provenance = data.provenance ?? null
    const computedDigest = integrity ? computePackageDigest({ name: manifest.name, version, integrity, files }) : null
    if (data.packageDigest && computedDigest && data.packageDigest !== computedDigest) {
      throw new Error(`${manifest.name} packageDigest 与计算摘要不一致（期望 ${computedDigest}，实际 ${data.packageDigest}）`)
    }
    const packageDigest = data.packageDigest ?? computedDigest
    const entry = { version, integrity, gitHead, provenance, files, packageDigest }
    if (data.status) entry.status = data.status
    if (
      gitSha &&
      gitHead &&
      data.status !== 'skipped-historical' &&
      String(gitHead).toLowerCase() !== String(gitSha).toLowerCase()
    ) {
      throw new Error(`${manifest.name} gitHead (${gitHead}) 与发布 gitSha (${gitSha}) 不一致`)
    }
    packageEntries[manifest.name] = entry
  }
  const head = gitSha
    ?? (Array.isArray(packages) ? packages.find((pkg) => pkg?.sha)?.sha : null)
    ?? packages?.['@nebis/cli']?.sha
    ?? null
  return {
    schema: 1,
    tag: tag ?? null,
    ref: ref ?? null,
    gitSha: head,
    generatedAt: generatedAt ?? null,
    workflowRun: workflowRun ?? null,
    release: kernel,
    kernel,
    node: '>=20',
    contracts: {
      team: 'nebis-team/v1',
      mcp: 'nebis-mcp/v1',
      data: 'nebis-data/v1',
    },
    coreLockstep: {
      cli: kernel,
      nebis: nebisVersion,
      dep: entryDep,
    },
    packages: packageEntries,
  }
}

/**
 * RELEASE-002: reject incomplete manifests before they become release records.
 */
export function validateReleaseManifest(
  manifest,
  { requireProvenance = true, expectedRepository = null, expectedWorkflow = null } = {},
) {
  const problems = []
  if (!manifest || typeof manifest !== 'object') throw new Error('发布清单校验失败：清单不是对象')
  if (manifest.schema !== 1) problems.push(`schema 应为 1，实际 ${manifest.schema}`)
  for (const field of ['tag', 'ref', 'gitSha', 'generatedAt']) {
    if (typeof manifest[field] !== 'string' || !manifest[field].trim()) {
      problems.push(`缺少 ${field}`)
    }
  }
  if (typeof manifest.gitSha === 'string' && manifest.gitSha.trim() && !/^[0-9a-f]{40}$/i.test(manifest.gitSha)) {
    problems.push(`gitSha 格式无效: ${manifest.gitSha}`)
  }
  const entries = manifest.packages && typeof manifest.packages === 'object' ? manifest.packages : {}
  const names = Object.keys(entries)
  if (!names.length) problems.push('packages 为空')
  for (const [name, entry] of Object.entries(entries)) {
    if (!entry || typeof entry !== 'object') {
      problems.push(`${name} 字段不是对象`)
      continue
    }
    if (typeof entry.version !== 'string' || !entry.version) problems.push(`${name} 缺少 version`)
    if (typeof entry.integrity !== 'string' || !entry.integrity.startsWith('sha512-')) {
      problems.push(`${name} 缺少 integrity`)
    }
    if (typeof entry.gitHead !== 'string' || !/^[0-9a-f]{40}$/i.test(entry.gitHead)) {
      problems.push(`${name} 缺少 gitHead`)
    } else if (
      entry.status !== 'skipped-historical' &&
      typeof manifest.gitSha === 'string' &&
      /^[0-9a-f]{40}$/i.test(manifest.gitSha) &&
      entry.gitHead.toLowerCase() !== manifest.gitSha.toLowerCase()
    ) {
      problems.push(`${name} gitHead (${entry.gitHead}) 与 manifest.gitSha (${manifest.gitSha}) 不一致`)
    }
    if (!Array.isArray(entry.files)) problems.push(`${name} 缺少 files[]`)
    if (typeof entry.packageDigest !== 'string' || !/^[0-9a-f]{64}$/i.test(entry.packageDigest)) {
      problems.push(`${name} 缺少 packageDigest`)
    } else if (
      typeof entry.version === 'string' &&
      entry.version &&
      typeof entry.integrity === 'string' &&
      entry.integrity.startsWith('sha512-') &&
      Array.isArray(entry.files)
    ) {
      const expectedDigest = computePackageDigest({
        name,
        version: entry.version,
        integrity: entry.integrity,
        files: entry.files,
      })
      if (entry.packageDigest !== expectedDigest) {
        problems.push(`${name} packageDigest 不一致（期望 ${expectedDigest}，实际 ${entry.packageDigest}）`)
      }
    }
    if (requireProvenance && entry.status !== 'skipped-historical') {
      if (!entry.provenance || typeof entry.provenance !== 'object') {
        problems.push(`${name} 缺少 provenance`)
      } else if (entry.provenance.present !== true) {
        problems.push(`${name} provenance 未确认（present !== true）`)
      } else if (entry.provenance.verified !== true) {
        problems.push(`${name} provenance 身份与来源未通过核验（${entry.provenance.reason ?? 'verified !== true'}）`)
      } else if (entry.provenance.signatureVerified !== true) {
        problems.push(`${name} provenance 缺少有效的 DSSE 签名核验（signatureVerified !== true）`)
      } else {
        const expectedSha512 = integrityToSha512Hex(entry.integrity)
        if (!expectedSha512 || typeof entry.provenance.subjectDigest !== 'string' || entry.provenance.subjectDigest !== expectedSha512) {
          problems.push(`${name} provenance subjectDigest 缺失或与 integrity 不一致`)
        }
        if (
          typeof entry.provenance.commit !== 'string' ||
          !/^[0-9a-f]{40}$/i.test(entry.provenance.commit) ||
          (typeof entry.gitHead === 'string' && entry.provenance.commit.toLowerCase() !== entry.gitHead.toLowerCase())
        ) {
          problems.push(`${name} provenance commit (${entry.provenance.commit ?? '缺失'}) 与 gitHead (${entry.gitHead}) 不一致`)
        }
        if (typeof entry.provenance.repository !== 'string' || !entry.provenance.repository.trim()) {
          problems.push(`${name} provenance 缺少 repository`)
        } else if (expectedRepository && normalizeRepoUrl(entry.provenance.repository) !== normalizeRepoUrl(expectedRepository)) {
          problems.push(`${name} provenance repository (${entry.provenance.repository}) 与期望不符`)
        }
        if (typeof entry.provenance.workflow !== 'string' || !entry.provenance.workflow.trim()) {
          problems.push(`${name} provenance 缺少 workflow`)
        } else if (expectedWorkflow && normalizeWorkflowPath(entry.provenance.workflow) !== normalizeWorkflowPath(expectedWorkflow)) {
          problems.push(`${name} provenance workflow (${entry.provenance.workflow}) 与期望不符`)
        }
      }
    }
  }
  const lockstep = manifest.coreLockstep
  if (!lockstep || typeof lockstep !== 'object') problems.push('缺少 coreLockstep')
  else {
    if (lockstep.cli !== lockstep.nebis) problems.push('coreLockstep cli/nebis 版本不一致')
    if (lockstep.dep !== lockstep.cli) problems.push('coreLockstep dep 必须精确等于 cli 版本')
    if (entries['@nebis/cli'] && entries['@nebis/cli'].version !== lockstep.cli) {
      problems.push('@nebis/cli 清单版本与 coreLockstep 不一致')
    }
    if (entries['@nebis/nebis'] && entries['@nebis/nebis'].version !== lockstep.nebis) {
      problems.push('@nebis/nebis 清单版本与 coreLockstep 不一致')
    }
  }
  if (problems.length) throw new Error(`发布清单校验失败：${problems.join('；')}`)
  return manifest
}

/**
 * RELEASE-003: resolve a tag or workflow_dispatch target without interpolating
 * inputs into shell. Invalid package names, injection payloads and untagged
 * branch publishes fail closed.
 */
export function resolveReleaseTarget({
  ref = '',
  refName = '',
  requestedPackages = '',
  eventName = '',
  dryRun = true,
  allowUntaggedPublish = false,
  readManifest = (rel) => readJson(join(process.cwd(), rel)),
  packages = WORKSPACE_PACKAGES,
} = {}) {
  const toBool = (value, fallback) => {
    if (typeof value === 'boolean') return value
    if (value === undefined || value === null || value === '') return fallback
    return String(value).toLowerCase() === 'true'
  }
  const dispatchDryRun = eventName === 'workflow_dispatch' ? toBool(dryRun, true) : false
  const readVersion = (dir) => readManifest(join('packages', dir, 'package.json'))?.version
  if (ref.startsWith('refs/tags/@nebis/')) {
    const match = PACKAGE_TAG.exec(refName)
    if (!match) throw new Error(`不支持的包标签: ${refName}`)
    const [, dir, ver] = match
    if (!packages.includes(dir)) throw new Error(`未知发布包: ${dir}`)
    const actual = readVersion(dir)
    if (actual !== ver) throw new Error(`packages/${dir} is ${actual} but the tag is ${ver}`)
    return {
      kind: 'package-tag', tag: refName, ref, packages: dir, dirs: [dir],
      dryRun: dispatchDryRun, tagVersion: ver,
    }
  }
  if (ref.startsWith('refs/tags/v')) {
    const match = CORE_TAG.exec(refName)
    if (!match) throw new Error(`不支持的发布标签: ${refName}`)
    const tagVersion = match[1]
    for (const core of CORE_LOCKSTEP) {
      const actual = readVersion(core)
      if (actual !== tagVersion) throw new Error(`packages/${core} is ${actual} but the tag is ${tagVersion}`)
    }
    return {
      kind: 'core-tag', tag: refName, ref, packages: '', dirs: null,
      dryRun: dispatchDryRun, tagVersion,
    }
  }
  if (ref.startsWith('refs/tags/')) throw new Error(`不支持的发布标签: ${refName}`)
  if (eventName !== 'workflow_dispatch') throw new Error(`非标签引用只允许 workflow_dispatch 试运行: ${ref}`)
  const raw = String(requestedPackages ?? '').trim()
  if (!raw) throw new Error('workflow_dispatch 在分支上必须显式指定 packages（逗号分隔的已知目录），空值不再代表全部包')
  if (!PACKAGES_INPUT.test(raw)) throw new Error(`非法 packages 输入（仅允许小写目录名和逗号）: ${raw}`)
  const dirs = raw.split(',')
  for (const dir of dirs) {
    if (!packages.includes(dir)) throw new Error(`未知发布包: ${dir}`)
  }
  const dry = toBool(dryRun, true)
  const allow = toBool(allowUntaggedPublish, false)
  if (!dry && !allow) {
    throw new Error('分支 workflow_dispatch 默认只允许 dry_run=true；发布需显式 allow_untagged_publish=true')
  }
  return {
    kind: dry ? 'branch-dry-run' : 'branch-untagged-publish',
    tag: null,
    ref,
    packages: dirs.join(','),
    dirs: [...new Set(dirs)],
    dryRun: dry,
    tagVersion: null,
  }
}

/**
 * RELEASE-004: a tag must point at the checked-out commit and lie on main;
 * a moved tag or a commit outside origin/main is refused before publishing.
 */
export function assertRefConsistency({ ref, refName, tagsPointingAtHead = [], isAncestorOfMain = false }) {
  if (typeof ref === 'string' && ref.startsWith('refs/tags/')) {
    if (!tagsPointingAtHead.includes(refName)) {
      throw new Error(`标签 ${refName} 未指向当前 HEAD；不允许移动过的标签`)
    }
    if (!isAncestorOfMain) {
      throw new Error(`标签 ${refName} 指向的提交不是 origin/main 的祖先`)
    }
    return { kind: 'tag', refName }
  }
  if (!isAncestorOfMain) throw new Error('当前提交不是 origin/main 的祖先')
  return { kind: 'branch', refName }
}

export async function checkReleaseRef({
  ref = process.env.GITHUB_REF,
  refName = process.env.GITHUB_REF_NAME,
  run,
  dryRun = false,
  allowUntaggedPublish = false,
} = {}) {
  const isTag = typeof ref === 'string' && ref.startsWith('refs/tags/')
  if (!isTag && dryRun) return { kind: 'branch-dry-run', ref, refName }
  if (!isTag && !allowUntaggedPublish) {
    throw new Error('分支发布需要显式 allow_untagged_publish=true')
  }
  const headSha = (await run('git', ['rev-parse', 'HEAD'])).trim()
  const tagsRaw = isTag ? await run('git', ['tag', '--points-at', 'HEAD']) : ''
  const tagsPointingAtHead = String(tagsRaw).split(/\r?\n/).map((line) => line.trim()).filter(Boolean)
  let isAncestorOfMain = false
  try {
    await run('git', ['merge-base', '--is-ancestor', 'HEAD', 'origin/main'])
    isAncestorOfMain = true
  } catch {
    isAncestorOfMain = false
  }
  assertRefConsistency({ ref, refName, tagsPointingAtHead, isAncestorOfMain })
  return {
    kind: isTag ? 'tag' : 'branch',
    headSha,
    tagsPointingAtHead,
    isAncestorOfMain,
  }
}

export function parseFilter(filter) {
  if (!filter) return null
  const raw = Array.isArray(filter)
    ? filter
    : String(filter).split(',').map((item) => item.trim()).filter(Boolean)
  if (!raw.length) return null
  const dirs = new Set()
  for (const item of raw) {
    const dir = item.startsWith('@nebis/') ? item.slice(7) : item
    if (!WORKSPACE_PACKAGES.includes(dir)) throw new Error(`未知发布包: ${item}`)
    dirs.add(dir)
  }
  // 核心绑定组：cli 与 nebis 必须联动发布。
  if (dirs.has('cli') || dirs.has('nebis')) {
    dirs.add('cli')
    dirs.add('nebis')
  }
  return dirs
}

async function localPackages({
  run,
  readManifest = readJson,
  readJson: read = readJson,
  filter = null,
  rootDir = process.cwd(),
}) {
  // RELEASE-009: validate the lockfile before any npm pack.
  validatePackageLock({ rootDir, readJson: read })
  const sha = (await run('git', ['rev-parse', 'HEAD'])).trim()
  // RFC-0004 §4.2: verify dist/ artifacts exist and are non-empty BEFORE npm pack.
  const manifests = new Map()
  for (const dir of WORKSPACE_PACKAGES) {
    const name = `@nebis/${dir}`
    const manifest = readManifest(join(rootDir, 'packages', dir, 'package.json'))
    manifests.set(dir, manifest)
    const files = Array.isArray(manifest.files) ? manifest.files : []
    if (files.some((entry) => entry === 'dist' || entry === 'dist/')) {
      const distDir = join(rootDir, 'packages', dir, 'dist')
      if (!existsSync(distDir) || !readdirSync(distDir).some((entry) => entry.endsWith('.js'))) {
        throw new Error(`${name} 的 files 包含 dist/，但 packages/${dir}/dist 缺失或为空；请先运行 npm run build`)
      }
    }
  }
  const packed = JSON.parse(await run('npm', ['pack', '--workspaces', '--offline', '--dry-run', '--ignore-scripts', '--json'], { cwd: rootDir }))
  // npm pack 的顺序不保证依赖在前，cli 必须先于入口包发布。
  const all = WORKSPACE_PACKAGES.map((dir) => {
    const name = `@nebis/${dir}`
    const pkg = packed.find((item) => item.name === name)
    if (!pkg?.integrity?.startsWith('sha512-') || !pkg.version) throw new Error(`无法打包 ${name}`)
    const files = Array.isArray(pkg.files)
      ? pkg.files.map((file) => (typeof file === 'string' ? file : file?.path)).filter(Boolean)
      : []
    return {
      dir, name, version: pkg.version, integrity: pkg.integrity, sha,
      files,
      cwd: `packages/${dir}`, id: `${name}@${pkg.version}`,
      url: `${registry}/${encodeURIComponent(name)}/${pkg.version}`,
    }
  })
  if (packed.length !== all.length) {
    throw new Error('发布包集合不一致')
  }
  // 核心绑定组校验：@nebis/nebis 必须与 @nebis/cli 同版本且精确锁定依赖。
  const cli = all.find((p) => p.dir === 'cli')
  const entry = all.find((p) => p.dir === 'nebis')
  if (entry.version !== cli.version) {
    throw new Error(`核心绑定组版本不一致: ${cli.id} 与 ${entry.id}`)
  }
  const entryManifest = readManifest(join(rootDir, entry.cwd, 'package.json'))
  if (entryManifest.dependencies?.[cli.name] !== cli.version) {
    throw new Error(`${entry.name} 必须精确依赖 ${cli.id}`)
  }
  const cliVersion = cli.version
  const selected = parseFilter(filter)
  const list = selected ? all.filter((pkg) => selected.has(pkg.dir)) : all
  return list.map((pkg) => ({ ...pkg, cliVersion, explicit: Boolean(selected) }))
}

function checkDocument(pkg, doc) {
  if (doc.name !== pkg.name || doc.version !== pkg.version) throw new Error(`${pkg.id} 版本文档不匹配`)
  if (doc.gitHead !== pkg.sha) throw new Error(`${pkg.id} gitHead 不匹配，期望 ${pkg.sha}，实际 ${doc.gitHead}`)
  if (doc.dist?.integrity !== pkg.integrity) throw new Error(`${pkg.id} dist.integrity 与本地打包摘要不一致`)
  if (!doc.dist.tarball?.startsWith(`${registry}/`)) throw new Error(`${pkg.id} dist.tarball 地址无效`)
  return doc.dist.tarball
}

/**
 * RELEASE-001 / RELEASE-010: only a same-version/non-explicit peripheral
 * package whose published tarball integrity matches the local tarball may be
 * treated as a historical independent version. Same version with different
 * content must fail and require a version bump. A historical peripheral with
 * no gitHead is tolerated only when its content integrity matches.
 */
export function classifyExisting(pkg, doc) {
  if (doc.name !== pkg.name || doc.version !== pkg.version) {
    throw new Error(`${pkg.id} 版本文档不匹配`)
  }
  const historicalCandidate = !pkg.explicit
    && !CORE_LOCKSTEP.includes(pkg.dir)
    && pkg.version !== pkg.cliVersion
  if (!historicalCandidate) {
    checkDocument(pkg, doc)
    return { action: 'published' }
  }
  if (!doc.dist?.tarball?.startsWith(`${registry}/`)) {
    throw new Error(`${pkg.id} dist.tarball 地址无效`)
  }
  const sameContent = typeof doc.dist?.integrity === 'string' && doc.dist.integrity === pkg.integrity
  if (!sameContent) {
    throw new Error(
      `${pkg.id} version-reused-with-changed-content：内容与当前提交不同（本地 ${pkg.integrity}，已发布 ${doc.dist?.integrity ?? '缺失'}）；请升版后发布`,
    )
  }
  const validGitHead = typeof doc.gitHead === 'string' && /^[0-9a-f]{40}$/i.test(doc.gitHead)
  if (validGitHead && doc.gitHead === pkg.sha) return { action: 'published' }
  return { action: 'skip', legacyNoGitHead: !validGitHead, gitHead: doc.gitHead }
}

function npmError(error) {
  return error.stderr?.split('\n').filter((line) => /^npm (error|ERR!)/.test(line)).slice(0, 3).join(' ') || error.message
}

async function publish(packages, io) {
  const { run, get, wait, log } = io
  const conflicts = new Map()
  const outcomes = new Map()
  let conflictChecks
  // 直接查公网版本文档，避开 npm view 的工作区解析。只在确认 404 后尝试发布。
  async function missing(list) {
    const results = await Promise.all(list.map(async (pkg) => {
      const response = await get(pkg.url, { signal: AbortSignal.timeout(20_000), redirect: 'error' })
      if (response.status === 404) return pkg
      if (!response.ok) throw new Error(`${pkg.id} 发布前查询失败 HTTP ${response.status}`)
      const doc = await response.json()
      const state = classifyExisting(pkg, doc)
      if (state.action === 'skip') {
        outcomes.set(pkg.id, 'skipped-historical')
        log(state.legacyNoGitHead
          ? `${pkg.id} 为缺少 gitHead 的历史已发布独立版本（内容摘要一致），跳过不覆盖`
          : `${pkg.id} 为历史已发布独立版本（gitHead ${state.gitHead}），内容摘要一致，跳过不覆盖`)
        return
      }
      outcomes.set(pkg.id, 'already-published')
      log(`${pkg.id} 已发布，保留现有版本`)
    }))
    return results.filter(Boolean)
  }
  let pending = await missing(packages)
  if (pending.length && pending.length < packages.length) {
    await wait(interval)
    pending = await missing(pending)
  }
  async function publishOne(pkg) {
    // A prerelease must not take the `latest` dist-tag away from the stable line.
    const distTag = /^\d+\.\d+\.\d+-/.test(String(pkg.version ?? '')) ? 'next' : 'latest'
    const args = ['publish', '--access', 'public', '--tag', distTag, '--provenance', '--ignore-scripts']
    try {
      // 必须从目录发布，npm 才会把当前提交写入版本文档的 gitHead。
      await run('npm', args, { cwd: pkg.cwd })
      return 'oidc'
    } catch (error) {
      const detail = npmError(error)
      // RELEASE-007: OIDC is the default. A one-shot token is used only when
      // allow_bootstrap_token=true explicitly enabled it in the workflow.
      const token = process.env.ALLOW_BOOTSTRAP_TOKEN === 'true' ? process.env.NPM_PUBLISH_TOKEN : ''
      // 新包在 npm 上尚不存在，无法提前配置 Trusted Publisher，OIDC 必然
      // ENEEDAUTH；仅在确认包本身从未发布过时用工作流传入的一次性 token 兜底，
      // 不改默认 OIDC 路径，也不掩盖已有包的权限问题。
      if (!token || !/\bENEEDAUTH\b|need auth|404 Not Found - PUT/i.test(detail)) throw error
      const lookup = await get(`${registry}/${encodeURIComponent(pkg.name)}`, {
        signal: AbortSignal.timeout(20_000), redirect: 'error',
      })
      if (lookup.status !== 404) throw error
      const authDir = mkdtempSync(join(tmpdir(), 'nebis-npm-auth-'))
      const authFile = join(authDir, '.npmrc')
      try {
        writeFileSync(authFile, `//registry.npmjs.org/:_authToken=${token}\n`, { mode: 0o600 })
        await run('npm', args, { cwd: pkg.cwd, env: { ...process.env, npm_config_userconfig: authFile } })
        return 'token'
      } finally {
        rmSync(authDir, { recursive: true, force: true })
      }
    }
  }
  for (const pkg of pending) {
    try {
      const via = await publishOne(pkg)
      outcomes.set(pkg.id, 'published')
      log(`${pkg.id} npm publish 成功${via === 'token' ? '（首次发布 token）' : ''}`)
    } catch (error) {
      const detail = npmError(error)
      if (!/\bEPUBLISHCONFLICT\b|cannot publish over the previously published versions?\b/i.test(detail)) {
        throw new Error(`${pkg.id} npm publish 失败，未进入传播等待。${detail}`)
      }
      // 首次冲突启动共享时限。确认同源同内容之前，不能继续发布依赖它的包。
      conflictChecks ??= registryChecks(io, conflicts, '发布冲突回读')
      conflicts.set(pkg, '等待版本文档')
      log(`${pkg.id} npm 报告版本冲突，回读版本文档`)
      while (true) {
        const doc = await conflictChecks.read(pkg, pkg.url, '版本文档')
        if (doc) {
          checkDocument(pkg, doc)
          conflictChecks.remaining()
          conflicts.delete(pkg)
          outcomes.set(pkg.id, 'published')
          log(`${pkg.id} 冲突版本来源与摘要一致`)
          break
        }
        log(`${pkg.id} 冲突版本等待传播，${conflicts.get(pkg)}`)
        await conflictChecks.waitForRetry()
      }
    }
  }
  return outcomes
}

async function install(cli, entry, run, remaining) {
  const temp = mkdtempSync(join(tmpdir(), 'nebis-release-'))
  const root = join(temp, 'project')
  const home = join(temp, 'home')
  const env = { PATH: process.env.PATH, HOME: home, USERPROFILE: home }
  const command = (file, args) => run(file, args, { cwd: root, env, timeout: remaining(), killSignal: 'SIGKILL' })
  try {
    mkdirSync(root)
    mkdirSync(home)
    writeFileSync(join(root, 'package.json'), '{"private":true}')
    try {
      await command('npm', ['install', entry.id, '--registry', registry, '--cache', join(root, 'cache'),
        '--ignore-scripts', '--no-audit', '--no-fund', '--fetch-retries=0'])
    } catch (error) {
      const detail = npmError(error)
      // 版本文档可见时，npm install 读取的包索引仍可能滞后。
      const retry = /\bFETCH_ERROR\b/.test(detail)
        ? /\b(timeout|timed out|ETIMEDOUT|ESOCKETTIMEDOUT|UND_ERR_(CONNECT|HEADERS|BODY)_TIMEOUT)\b/i.test(detail)
        : /\b(E404|E408|ETARGET|E429|E5\d\d|ECONNRESET|ETIMEDOUT|EAI_AGAIN)\b/.test(detail)
      if (retry) return detail
      throw new Error(`${entry.id} 安装失败。${detail}`)
    }
    const lock = readJson(join(root, 'package-lock.json'))
    for (const pkg of [entry, cli]) {
      const key = `node_modules/${pkg.name}`
      const manifest = readJson(join(root, key, 'package.json'))
      if (manifest.name !== pkg.name || manifest.version !== pkg.version || lock.packages[key]?.integrity !== pkg.integrity) {
        throw new Error(`${pkg.id} 安装版本或内容不匹配`)
      }
    }
    const bin = join(root, 'node_modules/.bin/nebis')
    const version = (await command(bin, ['--version'])).trim()
    if (version !== cli.version) throw new Error(`nebis --version 应为 ${cli.version}，实际 ${version}`)
    // 两个包都声明了同名 bin，显式执行入口包以覆盖它的代理逻辑。
    const init = JSON.parse(await command(process.execPath, [join(root, 'node_modules/@nebis/nebis/bin/nebis.mjs'), 'init', '--json']))
    if (!init.created || !existsSync(join(root, '.nebis'))) throw new Error(`${entry.id} 初始化失败`)
    return null
  } finally {
    rmSync(temp, { recursive: true, force: true })
  }
}

function registryChecks({ get, now, wait }, pending, phase, fallback) {
  const deadline = now() + budget
  function remaining() {
    const ms = deadline - now()
    if (ms > 0) return ms
    const details = [...pending].map(([pkg, reason]) => `${pkg.id} ${reason}`)
    throw new Error(`${phase}超过 12 分钟。${details.join(', ') || fallback?.()}`)
  }
  async function waitForRetry() {
    await wait(Math.min(interval, remaining()))
    remaining()
  }
  async function read(pkg, url, stage) {
    const signal = AbortSignal.timeout(Math.min(30_000, remaining()))
    let response
    try {
      response = await get(url, { signal, redirect: 'error' })
      if (response.ok) return await (stage === 'tarball' ? response.arrayBuffer() : response.json())
    } catch (error) {
      pending.set(pkg, `${stage} ${error.message}`)
      return
    }
    const reason = `${stage} HTTP ${response.status}`
    if (response.status < 500 && ![404, 408, 429].includes(response.status)) throw new Error(`${pkg.id} ${reason}`)
    pending.set(pkg, reason)
  }
  return { remaining, waitForRetry, read }
}

async function readProvenance(pkg, io) {
  const url = `${registry}/-/npm/v1/attestations/${encodeURIComponent(pkg.name)}@${pkg.version}`
  if (io.getProvenance) return io.getProvenance(pkg, url)
  const response = await io.get(url, { signal: AbortSignal.timeout(20_000), redirect: 'error' })
  if (response.status === 404) return { url, present: false, verified: false, reason: 'not-found', count: 0, predicateTypes: [] }
  if (!response.ok) throw new Error(`${pkg.id} provenance 查询失败 HTTP ${response.status}`)
  const body = await response.json()
  const attestations = Array.isArray(body?.attestations) ? body.attestations : []
  const predicateTypes = [...new Set(attestations.map((item) => item?.predicateType).filter(Boolean))]
  const expectedRepository = io.expectedRepository
    ?? (process.env.GITHUB_REPOSITORY
      ? `${process.env.GITHUB_SERVER_URL || 'https://github.com'}/${process.env.GITHUB_REPOSITORY}`
      : 'https://github.com/CurtisTong/nebis')
  const expectedWorkflow = io.expectedWorkflow ?? '.github/workflows/release.yml'
  const expectedRef = io.ref ?? process.env.GITHUB_REF ?? process.env.RELEASE_REF ?? null
  const check = verifyProvenanceAttestations(pkg, attestations, {
    expectedRepository,
    expectedWorkflow,
    expectedRef: typeof expectedRef === 'string' && expectedRef.startsWith('refs/tags/') ? expectedRef : null,
    ...(typeof io.certNowMs === 'number' ? { nowMs: io.certNowMs } : {}),
    ...(Array.isArray(io.trustedRoots) ? { trustedRoots: io.trustedRoots } : {}),
  })
  return {
    url,
    present: attestations.length > 0,
    verified: check.verified,
    signatureVerified: check.signatureVerified === true,
    count: attestations.length,
    predicateTypes,
    ...(check.verified
      ? {
          signerIdentity: check.signerIdentity,
          subjectDigest: check.subjectDigest,
          repository: check.repository,
          workflow: check.workflow,
          commit: check.commit,
          ...(check.ref ? { ref: check.ref } : {}),
        }
      : { reason: check.reason }),
  }
}

async function verify(packages, io) {
  const { run, log } = io
  const pending = new Map(packages.map((pkg) => [pkg, '等待版本文档']))
  const outcomes = new Map()
  const provenance = new Map()
  let installError = ''
  const { remaining, waitForRetry, read } = registryChecks(io, pending, '核验', () => `入口安装 ${installError}`)
  const urls = new Map()
  while (pending.size) {
    await Promise.all([...pending.keys()].map(async (pkg) => {
      if (!urls.has(pkg)) {
        const doc = await read(pkg, pkg.url, '版本文档')
        if (!doc) return
        const state = classifyExisting(pkg, doc)
        if (state.action === 'skip') {
          outcomes.set(pkg.id, 'skipped-historical')
          log(state.legacyNoGitHead
            ? `${pkg.id} 为缺少 gitHead 的历史已发布独立版本（内容摘要一致），跳过核验`
            : `${pkg.id} 为历史已发布独立版本（gitHead ${state.gitHead}），内容摘要一致，跳过核验`)
          pending.delete(pkg)
          return
        }
        outcomes.set(pkg.id, 'verified')
        urls.set(pkg, checkDocument(pkg, doc))
        log(`${pkg.id} 版本文档可见，gitHead ${pkg.sha}`)
      }
      const bytes = await read(pkg, urls.get(pkg), 'tarball')
      if (!bytes) return
      const integrity = `sha512-${createHash('sha512').update(new Uint8Array(bytes)).digest('base64')}`
      if (integrity !== pkg.integrity) throw new Error(`${pkg.id} tarball 内容与本地打包不一致`)
      log(`${pkg.id} tarball 下载及 SHA-512 核验成功`)
      pending.delete(pkg)
    }))
    for (const [pkg, reason] of pending) log(`${pkg.id} 等待传播，${reason}`)
    if (pending.size) await waitForRetry()
  }
  const cli = packages.find((pkg) => pkg.dir === 'cli')
  const entry = packages.find((pkg) => pkg.dir === 'nebis')
  if (cli && entry) {
    while (true) {
      installError = await install(cli, entry, run, remaining)
      if (!installError) break
      log(`入口安装等待传播，${installError}`)
      await waitForRetry()
    }
    remaining()
    log(`${entry.id} 空缓存单装、${cli.id} 版本及初始化核验成功`)
  }
  for (const pkg of packages) {
    provenance.set(pkg.name, await readProvenance(pkg, io))
  }
  return { outcomes, provenance }
}

function releaseManifestOptions(io, packages, { outcomes = null, provenance = null } = {}) {
  const enriched = packages.map((pkg) => ({
    ...pkg,
    provenance: provenance?.get(pkg.name) ?? null,
    status: outcomes?.get(pkg.id) ?? pkg.status,
  }))
  return {
    rootDir: io.rootDir ?? process.cwd(),
    read: io.readJson ?? readJson,
    packages: enriched,
    tag: io.tag ?? process.env.GITHUB_REF_NAME ?? process.env.RELEASE_TAG ?? null,
    ref: io.ref ?? process.env.GITHUB_REF ?? process.env.RELEASE_REF ?? null,
    gitSha: packages.find((pkg) => pkg.sha)?.sha ?? null,
    generatedAt: io.generatedAt ?? new Date().toISOString(),
    workflowRun: io.workflowRun ?? workflowRunFromEnv(),
  }
}

export async function release(mode, io) {
  const packages = await localPackages(io)
  for (const pkg of packages) io.log(`${pkg.id} ${pkg.integrity}`)
  if (mode === 'dry-run') return
  if (mode === 'publish') {
    const outcomes = await publish(packages, io)
    const manifest = buildReleaseManifest(releaseManifestOptions(io, packages, { outcomes }))
    validateReleaseManifest(manifest, { requireProvenance: false })
    io.writeManifest?.(manifest, { provisional: true })
    return manifest
  }
  if (mode === 'verify') {
    const { outcomes, provenance } = await verify(packages, io)
    const manifest = buildReleaseManifest(releaseManifestOptions(io, packages, { outcomes, provenance }))
    validateReleaseManifest(manifest)
    io.writeManifest?.(manifest, { provisional: false })
    return manifest
  }
  throw new Error('未知发布阶段')
}

async function main() {
  const mode = process.argv[2]
  const exec = promisify(execFile)
  const run = async (file, args, opts) => (await exec(file, args, { maxBuffer: 8 * 1024 * 1024, ...opts })).stdout
  const log = (message) => console.log(new Date().toISOString(), message)
  if (mode === 'target') {
    const result = resolveReleaseTarget({
      ref: process.env.RELEASE_REF ?? '',
      refName: process.env.RELEASE_REF_NAME ?? '',
      requestedPackages: process.env.REQUESTED_PACKAGES ?? '',
      eventName: process.env.EVENT_NAME ?? '',
      dryRun: process.env.INPUT_DRY_RUN ?? '',
      allowUntaggedPublish: process.env.INPUT_ALLOW_UNTAGGED_PUBLISH ?? '',
    })
    if (process.env.GITHUB_OUTPUT) {
      appendFileSync(process.env.GITHUB_OUTPUT, `packages=${result.packages}\ndry_run=${result.dryRun}\n`)
    }
    console.log(JSON.stringify(result))
    return
  }
  if (mode === 'check-ref') {
    const result = await checkReleaseRef({
      ref: process.env.GITHUB_REF ?? '',
      refName: process.env.GITHUB_REF_NAME ?? '',
      dryRun: process.env.DRY_RUN === 'true',
      allowUntaggedPublish: process.env.ALLOW_UNTAGGED_PUBLISH === 'true',
      run,
    })
    log(`release ref ok: ${result.kind}`)
    return
  }
  if (mode !== 'dry-run' && process.env.GITHUB_ACTIONS !== 'true') throw new Error('本地只支持 dry-run')
  const filter = process.env.RELEASE_PACKAGES || null
  const manifestPath = process.env.RELEASE_MANIFEST_PATH || 'release-manifest.json'
  const writeManifest = (manifest) => {
    writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`)
    log(`发布清单已写入 ${manifestPath}`)
  }
  await release(mode, { get: fetch, run, now: Date.now, wait: sleep, log, filter, writeManifest })
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.error(`::error::${error.message.replaceAll('%', '%25').replaceAll('\n', '%0A').replaceAll('\r', '%0D')}`)
    process.exitCode = 1
  })
}
