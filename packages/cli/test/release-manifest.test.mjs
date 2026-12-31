/**
 * SPEC-27 RELEASE-002/008/012: release manifest tests.
 *
 * Uses temp fixture repositories and an in-memory release/registry stub; no
 * real publish or network call is performed.
 */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import {
  buildReleaseManifest,
  integrityToSha512Hex,
  release,
  validateReleaseManifest,
  verifyProvenanceAttestations,
  WORKSPACE_PACKAGES,
} from '../../../.github/scripts/release.mjs'
import { createSignedAttestation, getTestTrustMaterial } from './support/slsa-attestation.mjs'

const registry = 'https://registry.npmjs.org'
const names = WORKSPACE_PACKAGES
const sha = 'a'.repeat(40)
const defaultRepo = 'https://github.com/CurtisTong/nebis'
const defaultWorkflow = '.github/workflows/release.yml'

function makeAttestation(pkg, opts = {}) {
  return createSignedAttestation(pkg, {
    commit: sha,
    repository: defaultRepo,
    workflow: defaultWorkflow,
    ref: 'refs/tags/v1.2.3',
    sha512Hex: integrityToSha512Hex(pkg.integrity),
    ...opts,
  })
}

function makePackages(overrides = {}) {
  return names.map((dir) => {
    const name = `@nebis/${dir}`
    const version = overrides[dir] ?? '1.2.3'
    return {
      dir,
      name,
      version,
      integrity: `sha512-${createHash('sha512').update(`${name}@${version}`).digest('base64')}`,
      files: ['package.json', 'README.md'],
    }
  })
}

function makeLock(packages, cliVersion) {
  const lockPackages = { '': { version: cliVersion } }
  for (const pkg of packages) {
    lockPackages[`packages/${pkg.dir}`] = {
      version: pkg.version,
      ...(pkg.dir === 'nebis' ? { dependencies: { '@nebis/cli': cliVersion } } : {}),
    }
    lockPackages[`node_modules/${pkg.name}`] = { resolved: `packages/${pkg.dir}` }
  }
  return { name: 'nebis', version: cliVersion, lockfileVersion: 3, packages: lockPackages }
}

function fixture({ versions = {}, filter = null } = {}) {
  const packages = makePackages(versions)
  const cliVersion = packages.find((pkg) => pkg.dir === 'cli').version
  let time = 0
  const logs = []
  const writes = []
  const attestations = []
  const manifestsWritten = []
  const io = {
    filter,
    trustMaterial: getTestTrustMaterial(),
    tag: 'v1.2.3',
    ref: 'refs/tags/v1.2.3',
    generatedAt: '2026-01-01T00:00:00.000Z',
    workflowRun: { id: '123', url: 'https://github.com/example/nebis/actions/runs/123' },
    now: () => time,
    wait: async (ms) => { time += ms },
    log: (line) => logs.push(line),
    writeManifest: (manifest, options) => manifestsWritten.push({ manifest, options }),
    readJson(file) {
      const normalized = String(file).replaceAll('\\', '/')
      if (normalized.endsWith('package-lock.json')) return makeLock(packages, cliVersion)
      const nested = /packages\/([a-z-]+)\/package\.json$/.exec(normalized)
      if (nested) {
        return {
          name: `@nebis/${nested[1]}`,
          version: packages.find((pkg) => pkg.dir === nested[1]).version,
          files: ['package.json', 'README.md'],
          ...(nested[1] === 'nebis' ? { dependencies: { '@nebis/cli': cliVersion } } : {}),
        }
      }
      if (normalized.endsWith('package.json')) return { name: 'nebis', version: cliVersion, files: [] }
      throw new Error(`unexpected readJson ${file}`)
    },
    readManifest: (file) => io.readJson(file),
    async get(url, opts) {
      if (url.startsWith(`${registry}/-/npm/v1/attestations/`)) {
        const raw = decodeURIComponent(url.slice(`${registry}/-/npm/v1/attestations/`.length))
        const at = raw.lastIndexOf('@')
        const name = raw.slice(0, at)
        const version = raw.slice(at + 1)
        const pkg = packages.find((item) => item.name === name && item.version === version)
        if (!pkg) throw new Error(`意料外的 provenance 查询 ${url}`)
        attestations.push({ name, version, signal: opts.signal })
        return io.provenance?.(pkg, url) ?? Response.json({
          attestations: [makeAttestation(pkg)],
        })
      }
      const pkg = packages.find(({ name, version: v }) =>
        url === `${registry}/${encodeURIComponent(name)}` ||
        url === `${registry}/${encodeURIComponent(name)}/${v}` ||
        url === `${registry}/${name}.tgz`)
      if (!pkg) throw new Error(`意料外的查询 ${url}`)
      const tar = url.endsWith('.tgz')
      const stage = tar ? 'tarball' : url === `${registry}/${encodeURIComponent(pkg.name)}` ? 'package' : 'doc'
      const doc = {
        name: pkg.name,
        version: pkg.version,
        gitHead: sha,
        dist: { integrity: pkg.integrity, tarball: `${registry}/${pkg.name}.tgz` },
      }
      return io.reply?.(pkg.name, stage, doc) ?? (tar
        ? new Response(`${pkg.name}@${pkg.version}`)
        : stage === 'package' ? new Response(null, { status: 404 }) : Response.json(doc))
    },
    async run(file, args, opts = {}) {
      if (file === 'git') return sha
      if (file === 'npm' && args[0] === 'pack') {
        return JSON.stringify(packages.map((pkg) => ({
          name: pkg.name,
          version: pkg.version,
          integrity: pkg.integrity,
          files: pkg.files.map((filePath) => ({ path: filePath })),
        })).reverse())
      }
      if (file === 'npm' && args[0] === 'publish') {
        writes.push(opts.cwd)
        return ''
      }
      const { env, cwd, timeout } = opts
      assert.notEqual(env.HOME, cwd)
      assert.equal(env.USERPROFILE, env.HOME)
      assert.ok(existsSync(env.HOME))
      assert.ok(timeout > 0 && timeout <= 720_000 - time)
      if (file === 'npm' && args[0] === 'install') {
        const lock = { packages: {} }
        for (const pkg of packages.slice(0, 2)) {
          const key = `node_modules/${pkg.name}`
          mkdirSync(path.join(cwd, key), { recursive: true })
          lock.packages[key] = { integrity: pkg.integrity }
          writeFileSync(path.join(cwd, key, 'package.json'), JSON.stringify({ name: pkg.name, version: pkg.version }))
        }
        writeFileSync(path.join(cwd, 'package-lock.json'), JSON.stringify(lock))
        return ''
      }
      if (file === path.join(cwd, 'node_modules/.bin/nebis')) return cliVersion
      mkdirSync(path.join(cwd, '.nebis'), { recursive: true })
      return '{"created":true}'
    },
  }
  return { io, packages, logs, writes, attestations, manifestsWritten, sha, cliVersion }
}

function tempRepo(t, versions = {}) {
  const root = mkdtempSync(path.join(os.tmpdir(), 'nebis-release-manifest-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const resolved = Object.fromEntries(names.map((dir) => [dir, versions[dir] ?? '1.2.3']))
  const packages = names.map((dir) => {
    const name = `@nebis/${dir}`
    return {
      dir,
      name,
      version: resolved[dir],
      integrity: `sha512-${createHash('sha512').update(`${name}@${resolved[dir]}`).digest('base64')}`,
    }
  })
  const write = () => {
    writeFileSync(path.join(root, 'package.json'), JSON.stringify({ name: 'nebis', version: resolved.cli }))
    for (const dir of names) {
      mkdirSync(path.join(root, 'packages', dir), { recursive: true })
      writeFileSync(path.join(root, 'packages', dir, 'package.json'), JSON.stringify({
        name: `@nebis/${dir}`,
        version: resolved[dir],
        files: ['package.json', 'README.md'],
        ...(dir === 'nebis' ? { dependencies: { '@nebis/cli': resolved.cli } } : {}),
      }))
    }
    writeFileSync(path.join(root, 'package-lock.json'), JSON.stringify(makeLock(packages, resolved.cli)))
  }
  write()
  return { root, resolved, packages, write }
}

function completePackages(packages) {
  return packages.map((pkg) => ({
    ...pkg,
    sha,
    gitHead: sha,
    provenance: {
      url: `${registry}/-/npm/v1/attestations/${encodeURIComponent(pkg.name)}@${pkg.version}`,
      present: true,
      verified: true,
      signatureVerified: true,
      signerIdentity: `${defaultRepo}/${defaultWorkflow}@refs/tags/v1.2.3`,
      count: 1,
      predicateTypes: ['https://slsa.dev/provenance/v1'],
      subjectDigest: integrityToSha512Hex(pkg.integrity),
      repository: defaultRepo.toLowerCase(),
      workflow: defaultWorkflow,
      commit: sha,
    },
    files: ['package.json'],
  }))
}

test('RELEASE-002: buildReleaseManifest records tag/ref/commit/version/integrity/gitHead/provenance/files/digest', (t) => {
  const { root, packages } = tempRepo(t)
  const manifest = buildReleaseManifest({
    rootDir: root,
    gitSha: sha,
    tag: 'v0.6.9',
    ref: 'refs/tags/v0.6.9',
    generatedAt: '2026-12-30T00:00:00.000Z',
    workflowRun: { id: '42', url: 'https://github.com/CurtisTong/nebis/actions/runs/42' },
    packages: completePackages(packages),
  })
  assert.equal(manifest.schema, 1)
  assert.equal(manifest.tag, 'v0.6.9')
  assert.equal(manifest.ref, 'refs/tags/v0.6.9')
  assert.equal(manifest.gitSha, sha)
  assert.equal(manifest.generatedAt, '2026-12-30T00:00:00.000Z')
  assert.deepEqual(manifest.workflowRun, { id: '42', url: 'https://github.com/CurtisTong/nebis/actions/runs/42' })
  assert.equal(manifest.node, '>=20')
  assert.equal(manifest.contracts.team, 'nebis-team/v1')
  assert.deepEqual(manifest.coreLockstep, { cli: '1.2.3', nebis: '1.2.3', dep: '1.2.3' })
  assert.deepEqual(Object.keys(manifest.packages).sort(), names.map((dir) => `@nebis/${dir}`).sort())
  for (const [name, entry] of Object.entries(manifest.packages)) {
    const source = packages.find((pkg) => pkg.name === name)
    assert.equal(entry.version, source.version)
    assert.equal(entry.integrity, source.integrity)
    assert.equal(entry.gitHead, sha)
    assert.deepEqual(entry.files, ['package.json'])
    assert.match(entry.packageDigest, /^[0-9a-f]{64}$/)
    assert.equal(entry.provenance.present, true)
    assert.match(entry.provenance.url, /\/-\/npm\/v1\/attestations\//)
    assert.ok(entry.integrity && entry.gitHead && entry.provenance && entry.packageDigest && entry.files)
  }
  assert.doesNotThrow(() => validateReleaseManifest(manifest))
})

test('RELEASE-002: invalid core version, dependency pin or lock never produces a manifest', (t) => {
  const { root, write } = tempRepo(t)
  const nebisPath = path.join(root, 'packages', 'nebis', 'package.json')
  const originalNebis = JSON.parse(readFileSync(nebisPath, 'utf8'))
  writeFileSync(nebisPath, JSON.stringify({ ...originalNebis, version: '1.2.4' }))
  assert.throws(() => buildReleaseManifest({ rootDir: root, gitSha: sha, tag: 'v1.2.4', ref: 'refs/tags/v1.2.4', generatedAt: '2026-12-30T00:00:00Z' }), /核心绑定组版本不一致/)

  writeFileSync(nebisPath, JSON.stringify({ ...originalNebis, dependencies: { '@nebis/cli': '^1.2.3' } }))
  assert.throws(() => buildReleaseManifest({ rootDir: root, gitSha: sha, tag: 'v1.2.3', ref: 'refs/tags/v1.2.3', generatedAt: '2026-12-30T00:00:00Z' }), /精确依赖/)

  write()
  const lockPath = path.join(root, 'package-lock.json')
  const lock = JSON.parse(readFileSync(lockPath, 'utf8'))
  lock.packages['packages/skill'].version = '9.9.9'
  writeFileSync(lockPath, JSON.stringify(lock))
  assert.throws(() => buildReleaseManifest({ rootDir: root, gitSha: sha, tag: 'v1.2.3', ref: 'refs/tags/v1.2.3', generatedAt: '2026-12-30T00:00:00Z' }), /package-lock\.json 校验失败/)
})

test('RELEASE-002: validateReleaseManifest rejects missing tag/ref/commit/digest/provenance/files fields', (t) => {
  const { root, packages } = tempRepo(t)
  const base = buildReleaseManifest({
    rootDir: root,
    gitSha: sha,
    tag: 'v1.2.3',
    ref: 'refs/tags/v1.2.3',
    generatedAt: '2026-12-30T00:00:00.000Z',
    packages: completePackages(packages),
  })
  const mutations = {
    tag: (m) => { m.tag = '' },
    ref: (m) => { delete m.ref },
    gitSha: (m) => { delete m.gitSha },
    generatedAt: (m) => { delete m.generatedAt },
    version: (m) => { delete m.packages['@nebis/cli'].version },
    integrity: (m) => { m.packages['@nebis/cli'].integrity = null },
    gitHead: (m) => { m.packages['@nebis/nebis'].gitHead = 'short' },
    provenance: (m) => { m.packages['@nebis/skill'].provenance = null },
    provenancePresent: (m) => { m.packages['@nebis/dsh'].provenance = { url: 'x', present: false } },
    files: (m) => { delete m.packages['@nebis/opencode'].files },
    packageDigest: (m) => { m.packages['@nebis/registry'].packageDigest = '' },
    coreLockstep: (m) => { m.coreLockstep.dep = '^1.2.3' },
  }
  for (const [name, mutate] of Object.entries(mutations)) {
    const copy = structuredClone(base)
    mutate(copy)
    assert.throws(() => validateReleaseManifest(copy), /发布清单校验失败/, name)
  }
})

test('RELEASE-002: verify writes a manifest matching registry versions, integrity, gitHead and provenance', async () => {
  const { io, packages, attestations, manifestsWritten, sha } = fixture()
  const manifest = await release('verify', io)
  assert.equal(manifestsWritten.length, 1)
  assert.equal(manifestsWritten[0].options.provisional, false)
  assert.equal(manifestsWritten[0].manifest, manifest)
  assert.equal(attestations.length, 7)
  assert.equal(manifest.tag, 'v1.2.3')
  assert.equal(manifest.ref, 'refs/tags/v1.2.3')
  assert.equal(manifest.gitSha, sha)
  assert.equal(manifest.generatedAt, '2026-01-01T00:00:00.000Z')
  assert.equal(Object.keys(manifest.packages).length, 7)
  assert.doesNotThrow(() => validateReleaseManifest(manifest))
  for (const pkg of packages) {
    const entry = manifest.packages[pkg.name]
    assert.ok(entry, `manifest includes ${pkg.name}`)
    assert.equal(entry.version, pkg.version)
    assert.equal(entry.integrity, pkg.integrity)
    assert.equal(entry.gitHead, sha)
    assert.equal(entry.status, 'verified')
    assert.equal(entry.provenance.present, true)
    assert.match(entry.provenance.url, /\/-\/npm\/v1\/attestations\//)
    assert.deepEqual(entry.files, ['package.json', 'README.md'])
    assert.match(entry.packageDigest, /^[0-9a-f]{64}$/)
  }
})

test('RELEASE-002: verify mismatch or missing provenance fails and does not write a manifest', async () => {
  const mismatch = fixture()
  mismatch.io.reply = (name, stage, doc) => {
    if (name === '@nebis/skill' && stage === 'doc') {
      return Response.json({ ...doc, gitHead: 'f'.repeat(40) })
    }
  }
  await assert.rejects(release('verify', mismatch.io), /gitHead 不匹配/)
  assert.equal(mismatch.manifestsWritten.length, 0)

  const integrity = fixture()
  integrity.io.reply = (name, stage, doc) => {
    if (name === '@nebis/skill' && stage === 'doc') {
      return Response.json({ ...doc, dist: { ...doc.dist, integrity: 'sha512-wrong' } })
    }
  }
  await assert.rejects(release('verify', integrity.io), /dist\.integrity 与本地打包摘要不一致/)
  assert.equal(integrity.manifestsWritten.length, 0)

  const noProvenance = fixture()
  noProvenance.io.provenance = () => Response.json({ attestations: [] })
  await assert.rejects(release('verify', noProvenance.io), /provenance 未确认/)
  assert.equal(noProvenance.manifestsWritten.length, 0)
})

test('RELEASE-001/002: bumped peripheral versions appear in manifest with new version/integrity/gitHead', async () => {
  const versions = {
    cli: '0.6.9', nebis: '0.6.9', skill: '0.6.8', dsh: '0.6.6',
    opencode: '0.6.4', registry: '0.6.6', 'provider-gbrain': '0.6.6',
  }
  const { io, packages, manifestsWritten, sha } = fixture({ versions })
  const manifest = await release('verify', io)
  assert.equal(manifestsWritten.length, 1)
  assert.equal(manifest.packages['@nebis/skill'].version, '0.6.8')
  assert.equal(manifest.packages['@nebis/opencode'].version, '0.6.4')
  assert.equal(manifest.packages['@nebis/skill'].integrity, packages.find((pkg) => pkg.dir === 'skill').integrity)
  assert.equal(manifest.packages['@nebis/opencode'].integrity, packages.find((pkg) => pkg.dir === 'opencode').integrity)
  assert.equal(manifest.packages['@nebis/skill'].gitHead, sha)
  assert.equal(manifest.packages['@nebis/opencode'].gitHead, sha)
  assert.equal(manifest.coreLockstep.cli, '0.6.9')
  assert.equal(manifest.coreLockstep.nebis, '0.6.9')
  assert.doesNotThrow(() => validateReleaseManifest(manifest))
})

test('RELEASE-002/008: publish writes provisional manifest listing actual targets and verify finalizes it', async () => {
  const filtered = fixture({ filter: 'dsh', versions: { dsh: '2.0.1' } })
  filtered.io.reply = () => new Response(null, { status: 404 })
  const provisional = await release('publish', filtered.io)
  assert.equal(filtered.manifestsWritten.length, 1)
  assert.equal(filtered.manifestsWritten[0].options.provisional, true)
  assert.deepEqual(Object.keys(provisional.packages), ['@nebis/dsh'])
  assert.equal(provisional.packages['@nebis/dsh'].version, '2.0.1')
  assert.equal(provisional.packages['@nebis/dsh'].status, 'published')
  assert.equal(provisional.packages['@nebis/dsh'].provenance, null)
  assert.doesNotThrow(() => validateReleaseManifest(provisional, { requireProvenance: false }))

  const full = fixture()
  full.io.reply = () => new Response(null, { status: 404 })
  const fullManifest = await release('publish', full.io)
  assert.equal(Object.keys(fullManifest.packages).length, 7)
  assert.ok(Object.values(fullManifest.packages).every((entry) => entry.status === 'published'))
  assert.doesNotThrow(() => validateReleaseManifest(fullManifest, { requireProvenance: false }))
  full.io.reply = undefined
  const finalVerified = await release('verify', full.io)
  assert.equal(full.manifestsWritten.length, 2)
  assert.equal(full.manifestsWritten[1].options.provisional, false)
  assert.ok(Object.values(finalVerified.packages).every((entry) => entry.provenance?.present === true))
  assert.doesNotThrow(() => validateReleaseManifest(finalVerified))
})

test('REL-03: SLSA provenance rejects missing signature, forged signature, wrong/broken/expired cert, and wrong workflow identity', () => {
  const pkg = { ...makePackages()[0], sha }
  const opts = {
    expectedRepository: defaultRepo,
    expectedWorkflow: defaultWorkflow,
    expectedRef: 'refs/tags/v1.2.3',
    trustMaterial: getTestTrustMaterial(),
  }

  // 1. Valid signature + certificate chain + workflow identity + payload -> verified
  const valid = verifyProvenanceAttestations(pkg, [makeAttestation(pkg)], opts)
  assert.equal(valid.verified, true)
  assert.equal(valid.signatureVerified, true)
  assert.equal(valid.signerIdentity, `${defaultRepo}/${defaultWorkflow}@refs/tags/v1.2.3`)

  // 2. Payload only (no verificationMaterial, no signatures) -> MUST NOT verify
  const payloadOnly = verifyProvenanceAttestations(
    pkg,
    [makeAttestation(pkg, { omitSignature: true, omitVerificationMaterial: true })],
    opts,
  )
  assert.equal(payloadOnly.verified, false)
  assert.equal(payloadOnly.reason, 'missing-verification-material')

  // 3. Certificate present but signatures missing -> rejected
  const missingSig = verifyProvenanceAttestations(pkg, [makeAttestation(pkg, { omitSignature: true })], opts)
  assert.equal(missingSig.verified, false)
  assert.equal(missingSig.reason, 'missing-dsse-signature')

  // 4. Verification material present but certificate missing -> rejected
  const missingCert = verifyProvenanceAttestations(pkg, [makeAttestation(pkg, { omitCertificate: true })], opts)
  assert.equal(missingCert.verified, false)
  assert.equal(missingCert.reason, 'missing-signing-certificate')

  // 5. Forged DSSE signature -> rejected
  const forged = verifyProvenanceAttestations(pkg, [makeAttestation(pkg, { forgedSignature: true })], opts)
  assert.equal(forged.verified, false)
  assert.equal(forged.reason, 'invalid-dsse-signature')

  // 6. Wrong certificate (public key does not match signer) -> rejected
  const wrongCert = verifyProvenanceAttestations(pkg, [makeAttestation(pkg, { wrongCertificate: true })], opts)
  assert.equal(wrongCert.verified, false)
  assert.equal(wrongCert.reason, 'invalid-dsse-signature')

  // 7. Broken certificate chain -> rejected
  const brokenChain = verifyProvenanceAttestations(pkg, [makeAttestation(pkg, { brokenChain: true })], opts)
  assert.equal(brokenChain.verified, false)
  assert.equal(brokenChain.reason, 'invalid-certificate-chain')

  // 8. Valid signature & cert, but certificate SAN workflow identity mismatches -> rejected
  const wrongIdentity = verifyProvenanceAttestations(
    pkg,
    [makeAttestation(pkg, { signerIdentity: `${defaultRepo}/.github/workflows/evil.yml@refs/tags/v1.2.3` })],
    opts,
  )
  assert.equal(wrongIdentity.verified, false)
  assert.equal(wrongIdentity.reason, 'certificate-identity-mismatch')

  // 9. Expired certificate -> rejected
  const expired = verifyProvenanceAttestations(pkg, [makeAttestation(pkg, { expired: true })], opts)
  assert.equal(expired.verified, false)
  assert.equal(expired.reason, 'expired-or-not-yet-valid-certificate')

  // 10. Not-yet-valid certificate -> rejected
  const notYetValid = verifyProvenanceAttestations(pkg, [makeAttestation(pkg, { notYetValid: true })], opts)
  assert.equal(notYetValid.verified, false)
  assert.equal(notYetValid.reason, 'expired-or-not-yet-valid-certificate')
})
