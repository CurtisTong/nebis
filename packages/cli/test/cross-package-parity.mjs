/**
 * Cross-package contract parity & acyclicity guards.
 *
 * Ensures standalone zero-dependency packages (`@nebis/cli`, `@nebis/registry`,
 * `@nebis/dsh`, `@nebis/opencode`) never silently drift on shared cryptographic,
 * package-digest, or S2 correction classification invariants, and enforces zero
 * runtime circular imports across every TypeScript workspace package.
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import {
  canonicalReleaseDigest,
  publicKeyFingerprint,
  publicKeyId,
  verifyManifestResult,
} from '../dist/team-signature.js'
import { computeSkillPackage, packageDigestFromFiles as cliPackageDigestFromFiles } from '../dist/skill-package.js'
import { correctionCategory as cliCorrectionCategory, looksLikeCorrection as cliLooksLikeCorrection } from '../dist/correction.js'

import {
  generateSigningKeyPair,
  keyIdOf,
  publicKeyFingerprintOf,
  signRelease,
  verifyReleaseSignature,
} from '../../registry/dist/sign.js'
import { releaseDigest, snapshot } from '../../registry/dist/plan-manifest.js'
import {
  computeDirPackageDigest,
  packageDigestFromFiles as registryPackageDigestFromFiles,
} from '../../registry/dist/store.js'
import {
  correctionCategory as dshCorrectionCategory,
  looksLikeCorrection as dshLooksLikeCorrection,
} from '../../dsh/dist/turn-usage.js'

const REPO_ROOT = path.resolve(fileURLToPath(new URL('../../../', import.meta.url)))

test('PARITY: @nebis/cli and @nebis/registry produce identical Ed25519 fingerprints, keyIds, release digests, and signatures', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nebis-parity-sign-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const { publicKeyPem, privateKeyPem } = generateSigningKeyPair()
  assert.equal(publicKeyFingerprint(publicKeyPem), publicKeyFingerprintOf(publicKeyPem))
  assert.equal(publicKeyId(publicKeyPem), keyIdOf(publicKeyPem))

  const skillDir = path.join(root, 'skills', 'alpha-skill')
  fs.mkdirSync(skillDir, { recursive: true })
  const skillBody = '---\nname: alpha-skill\ndescription: parity test skill\n---\nbody\n'
  fs.writeFileSync(path.join(skillDir, 'SKILL.md'), skillBody, 'utf8')
  const pkg = computeSkillPackage(skillDir)
  assert.equal(pkg.ok, true)

  const baseManifest = {
    schema: 1,
    id: 'parity-team',
    name: 'Parity Team',
    version: '1.2.3',
    publishedAt: '2026-12-31T00:00:00Z',
    policy: {
      skills: {
        requireDigest: true,
        requirePackageDigest: true,
        requireSignature: true,
        trustedPublicKeys: [publicKeyPem],
      },
    },
    skills: {
      'alpha-skill': {
        status: 'published',
        version: '1.0.0',
        sha256: pkg.files[0].sha256,
        packageDigest: pkg.digest,
      },
    },
  }

  const cliDigest = canonicalReleaseDigest(baseManifest)
  const regDigest = releaseDigest(snapshot(baseManifest))
  assert.equal(cliDigest, regDigest, 'canonical release digest must match byte-for-byte')

  const legacyCliDigest = canonicalReleaseDigest(baseManifest, { legacy: true })
  const legacyRegDigest = releaseDigest(snapshot(baseManifest, { legacy: true }))
  assert.equal(legacyCliDigest, legacyRegDigest, 'legacy release digest must match byte-for-byte')

  const signedManifest = { ...baseManifest, digest: regDigest }
  fs.writeFileSync(path.join(root, 'nebis-team.json'), `${JSON.stringify(signedManifest, null, 2)}\n`, 'utf8')
  const { envelope } = signRelease(root, { privateKeyPem, publicKeyPem, write: true })

  const cliVerified = verifyManifestResult(signedManifest, [publicKeyPem], { envelope })
  assert.equal(cliVerified.ok, true, JSON.stringify(cliVerified))
  assert.equal(cliVerified.signerKeyId, keyIdOf(publicKeyPem))
  assert.equal(cliVerified.signerFingerprint, publicKeyFingerprintOf(publicKeyPem))

  const regVerified = verifyReleaseSignature(root, { publicKeys: [publicKeyPem] })
  assert.equal(regVerified.ok, true, JSON.stringify(regVerified))
  assert.equal(regVerified.keyId, cliVerified.signerKeyId)
  assert.equal(regVerified.fingerprint, cliVerified.signerFingerprint)

  // Tampering any manifest field breaks both verifiers identically.
  const tampered = { ...signedManifest, version: '1.2.4' }
  assert.equal(verifyManifestResult(tampered, [publicKeyPem], { envelope }).ok, false)
  fs.writeFileSync(path.join(root, 'nebis-team.json'), `${JSON.stringify(tampered, null, 2)}\n`, 'utf8')
  assert.throws(() => verifyReleaseSignature(root, { publicKeys: [publicKeyPem] }))
})

test('PARITY: @nebis/cli and @nebis/registry compute identical nebis-skill-package/v1 digests and reject symlinks', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nebis-parity-pkg-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const skillDir = path.join(root, 'demo-skill')
  fs.mkdirSync(path.join(skillDir, 'references'), { recursive: true })
  fs.mkdirSync(path.join(skillDir, 'scripts'), { recursive: true })
  fs.writeFileSync(path.join(skillDir, 'SKILL.md'), '---\nname: demo-skill\ndescription: demo\n---\nbody\n')
  fs.writeFileSync(path.join(skillDir, 'references', 'guide.md'), '# Guide\nLine 2\n')
  fs.writeFileSync(path.join(skillDir, 'scripts', 'run.sh'), '#!/bin/sh\necho hi\n')

  const cliPkg = computeSkillPackage(skillDir)
  const regPkg = computeDirPackageDigest(skillDir)
  assert.equal(cliPkg.ok, true)
  assert.equal(regPkg.ok, true)
  assert.equal(cliPkg.digest, regPkg.digest, 'directory packageDigest must match byte-for-byte')

  const syntheticFiles = [
    { path: 'SKILL.md', data: 'body' },
    { path: 'a/b.txt', data: Buffer.from('hello') },
  ]
  assert.equal(cliPackageDigestFromFiles(syntheticFiles), registryPackageDigestFromFiles(syntheticFiles))

  // Symlink inside skill directory must be rejected by both implementations.
  fs.symlinkSync(path.join(skillDir, 'SKILL.md'), path.join(skillDir, 'link.md'))
  assert.equal(computeSkillPackage(skillDir).ok, false)
  assert.equal(computeDirPackageDigest(skillDir).ok, false)
})

test('PARITY: core S2 correction classification agrees across @nebis/cli and @nebis/dsh', () => {
  const cases = [
    '不对，这里不要用 mock，直接查真实接口',
    'Wrong, do not use var here, use const instead',
    '以后所有 PR 都要先跑 npm test',
    'Always run typecheck before merging',
    '我更喜欢用简洁的函数而不是大类',
    'I prefer explicit return types on public exports',
    '这不是我要的格式',
    'This looks great, thanks!',
    '请帮我看看这个函数的复杂度',
  ]
  for (const sample of cases) {
    assert.equal(cliLooksLikeCorrection(sample), dshLooksLikeCorrection(sample), `looksLikeCorrection mismatch for: ${sample}`)
    if (cliLooksLikeCorrection(sample)) {
      assert.equal(cliCorrectionCategory(sample), dshCorrectionCategory(sample), `correctionCategory mismatch for: ${sample}`)
    }
  }
  assert.equal(cliLooksLikeCorrection('不对，这里不要用 mock，直接查真实接口'), true)
  assert.equal(cliCorrectionCategory('不对，这里不要用 mock，直接查真实接口'), 'explicit')
  assert.equal(cliLooksLikeCorrection('This looks great, thanks!'), false)
})

test('ARCHITECTURE: every compiled TypeScript workspace package has zero runtime circular imports', () => {
  const packages = [
    ['cli', 'packages/cli/src'],
    ['dsh', 'packages/dsh/src'],
    ['registry', 'packages/registry/src'],
    ['provider-gbrain', 'packages/provider-gbrain/src'],
  ]
  const walkTs = (dir, out = []) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) walkTs(full, out)
      else if (entry.isFile() && entry.name.endsWith('.ts')) out.push(full)
    }
    return out
  }
  for (const [label, relRoot] of packages) {
    const absRoot = path.join(REPO_ROOT, relRoot)
    const files = walkTs(absRoot)
    const graph = new Map()
    for (const file of files) {
      const node = path.relative(absRoot, file).replace(/\.ts$/, '').split(path.sep).join('/')
      const src = fs.readFileSync(file, 'utf8')
      const deps = new Set()
      for (const match of src.matchAll(/^\s*(?:import|export)\s+(?!type\b).*?from\s+['"](\.\.?\/[^'"]+?)(\.js|\.ts)?['"]/gm)) {
        const resolved = path.posix.normalize(path.posix.join(path.posix.dirname(node), match[1]))
        if (resolved !== node) deps.add(resolved)
      }
      graph.set(node, [...deps].sort())
    }
    let idx = 0
    const indices = new Map()
    const lowlink = new Map()
    const stack = []
    const onStack = new Set()
    const cycles = []
    const strongconnect = (v) => {
      indices.set(v, idx)
      lowlink.set(v, idx)
      idx += 1
      stack.push(v)
      onStack.add(v)
      for (const w of graph.get(v) ?? []) {
        if (!graph.has(w)) continue
        if (!indices.has(w)) {
          strongconnect(w)
          lowlink.set(v, Math.min(lowlink.get(v), lowlink.get(w)))
        } else if (onStack.has(w)) {
          lowlink.set(v, Math.min(lowlink.get(v), indices.get(w)))
        }
      }
      if (lowlink.get(v) === indices.get(v)) {
        const scc = []
        while (true) {
          const w = stack.pop()
          onStack.delete(w)
          scc.push(w)
          if (w === v) break
        }
        if (scc.length > 1) cycles.push(scc.sort())
      }
    }
    for (const v of [...graph.keys()].sort()) {
      if (!indices.has(v)) strongconnect(v)
    }
    assert.deepEqual(cycles, [], `${label} package contains runtime circular imports: ${JSON.stringify(cycles)}`)
  }
})
