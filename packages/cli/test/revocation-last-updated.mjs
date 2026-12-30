/**
 * SPEC-26 REVOCATION-006: offline last-updated/revocation time reporting,
 * missing-time warnings, and publishedAt exposed + bound into the release
 * digest/signature consistently between CLI and registry.
 */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import { canonicalReleaseDigest, verifyManifest } from '../dist/team-signature.js'
import { sha256 } from '../dist/util.js'
import {
  cleanEnv,
  jsonOf,
  makeSandbox,
  makeTeamRepo,
  runCli,
  skillBody,
  writeSkillAt,
} from './revocation-helpers.mjs'

const repoRoot = path.resolve(fileURLToPath(new URL('../../../', import.meta.url)))
const REGISTRY_BIN = path.join(repoRoot, 'packages', 'registry', 'bin', 'nebis-registry.mjs')

function registry(args, { cwd, env }) {
  const res = spawnSync(process.execPath, [REGISTRY_BIN, ...args], { cwd, env, encoding: 'utf8', timeout: 30000 })
  return res
}

function ensureAssets(team) {
  fs.mkdirSync(path.join(team, 'assets'), { recursive: true })
  fs.writeFileSync(path.join(team, 'assets', 'index.json'), JSON.stringify({ pages: {} }))
}

test('REVOCATION-006: missing revokedAt/since emits revocation-time-unknown in doctor/validate/export', (t) => {
  const fx = makeSandbox(t, { prefix: 'nebis-rev-time-missing-' })
  const body = skillBody('retired-rule', 'Retired rule', 'RETIRED BODY.')
  makeTeamRepo(fx.team, {
    id: 'time-team',
    version: '1.0.0',
    publishedAt: '2026-12-20T10:00:00.000Z',
    skills: { 'retired-rule': { text: body, status: 'revoked', reason: 'withdrawn', includeDigest: false } },
  })
  ensureAssets(fx.team)
  const env = cleanEnv(fx.home, { NEBIS_TEAM_DIR: fx.team })

  const doc = jsonOf(runCli(['doctor', '--json'], { cwd: fx.project, env, expectExit: 0 }))
  assert.equal(doc.team.publishedAt, '2026-12-20T10:00:00.000Z')
  assert.equal(doc.team.revocationUpdatedAt, null)
  assert.equal(doc.staleExports.revocationUpdatedAt, null)
  assert.ok(doc.staleExports.warnings.some((warning) => warning.code === 'revocation-time-unknown'), JSON.stringify(doc.staleExports.warnings))
  assert.equal(doc.team.revoked[0].revokedAt, null)
  const text = runCli(['doctor'], { cwd: fx.project, env, expectExit: 0 }).stdout
  assert.match(text, /revocation-time-unknown/)
  assert.match(text, /retired-rule.*revocation-time-unknown/i)

  const exp = runCli(['export', '--scope', 'project', '--tool', 'agents', '--write', '--json'], { cwd: fx.project, env, expectExit: 3 })
  const expJson = jsonOf(exp)
  assert.equal(expJson.revocationUpdatedAt, null)
  assert.ok(expJson.revocation.warnings.some((warning) => warning.code === 'revocation-time-unknown'), JSON.stringify(expJson.revocation))
  assert.equal(expJson.revocation.entries.find((entry) => entry.name === 'retired-rule')?.revokedAt, null)

  const validate = runCli(['remote', 'team', 'validate', '--dir', fx.team, '--json'], { cwd: fx.project, env })
  const payload = jsonOf(validate)
  assert.equal(payload.revocationUpdatedAt, null)
  assert.ok(payload.warnings.some((warning) => warning.code === 'revocation-time-unknown'), JSON.stringify(payload.warnings))
})

test('REVOCATION-006: full ISO revocation time and publishedAt surface consistently in doctor/validate/export', (t) => {
  const fx = makeSandbox(t, { prefix: 'nebis-rev-time-full-' })
  const body = skillBody('retired-rule', 'Retired rule', 'RETIRED BODY.')
  const revokedAt = '2026-12-29T08:25:09.918Z'
  makeTeamRepo(fx.team, {
    id: 'time-team',
    version: '1.0.0',
    publishedAt: '2026-12-29T08:00:00.000Z',
    skills: { 'retired-rule': { text: body, status: 'revoked', reason: 'withdrawn', includeDigest: false, revokedAt, since: revokedAt } },
  })
  ensureAssets(fx.team)
  const env = cleanEnv(fx.home, { NEBIS_TEAM_DIR: fx.team })

  const doc = jsonOf(runCli(['doctor', '--json'], { cwd: fx.project, env, expectExit: 0 }))
  assert.equal(doc.team.publishedAt, '2026-12-29T08:00:00.000Z')
  assert.equal(doc.team.revocationUpdatedAt, revokedAt)
  assert.equal(doc.staleExports.revocationUpdatedAt, revokedAt)
  assert.equal(doc.team.revoked[0].revokedAt, revokedAt)
  assert.equal(doc.staleExports.warnings.some((warning) => warning.code === 'revocation-time-unknown'), false)
  const text = runCli(['doctor'], { cwd: fx.project, env, expectExit: 0 }).stdout
  assert.match(text, new RegExp(`since ${revokedAt.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`))

  const exp = jsonOf(runCli(['export', '--scope', 'project', '--tool', 'agents', '--write', '--json'], { cwd: fx.project, env, expectExit: 3 }))
  assert.equal(exp.revocationUpdatedAt, revokedAt)
  assert.equal(exp.revocation.entries.find((entry) => entry.name === 'retired-rule')?.revokedAt, revokedAt)

  const payload = jsonOf(runCli(['remote', 'team', 'validate', '--dir', fx.team, '--json'], { cwd: fx.project, env }))
  assert.equal(payload.revocationUpdatedAt, revokedAt)
  assert.equal(payload.publishedAt, '2026-12-29T08:00:00.000Z')
  assert.equal(payload.warnings.some((warning) => warning.code === 'revocation-time-unknown'), false)
})

test('REVOCATION-006: publishedAt is bound into release digest/signature; legacy manifests without publishedAt still verify', (t) => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'nebis-rev-pub-')))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const storeA = path.join(root, 'a', '.nebis')
  const storeB = path.join(root, 'b', '.nebis')
  const body = skillBody('signed-rule', 'Signed rule', 'SIGNED BODY.')
  writeSkillAt(storeA, 'signed-rule', body)
  writeSkillAt(storeB, 'signed-rule', body)
  const env = cleanEnv(root)
  const outDir = path.join(root, 'team')
  const publish = registry(['publish', '--from', `${path.join(root, 'a')},${path.join(root, 'b')}`, '--out', outDir, '--id', 'sig-team', '--name', 'Sig Team', '--write', '--json'], { cwd: root, env })
  assert.equal(publish.status, 0, publish.stderr)
  const manifest = JSON.parse(fs.readFileSync(path.join(outDir, 'nebis-team.json'), 'utf8'))
  assert.match(manifest.publishedAt, /^\d{4}-\d{2}-\d{2}T/)
  // CLI and registry agree on the digest including publishedAt.
  assert.equal(canonicalReleaseDigest(manifest), manifest.digest)

  const keygen = registry(['keygen', '--json'], { cwd: root, env })
  assert.equal(keygen.status, 0, keygen.stderr)
  const kp = JSON.parse(keygen.stdout)
  const privFile = path.join(root, 'priv.pem')
  fs.writeFileSync(privFile, kp.privateKeyPem)
  const signed = registry(['sign', '--out', outDir, '--key', privFile, '--write', '--json'], { cwd: root, env })
  assert.equal(signed.status, 0, signed.stderr)

  const sig = JSON.parse(fs.readFileSync(path.join(outDir, 'nebis-team.sig'), 'utf8'))
  const trusted = [kp.publicKeyPem]
  assert.equal(verifyManifest(manifest, trusted, { envelope: sig }), null)
  // Changing publishedAt breaks the new digest/signature.
  const tampered = { ...manifest, publishedAt: '2026-12-30T00:00:00.000Z' }
  assert.equal(canonicalReleaseDigest(tampered) === manifest.digest, false)
  const tamperVerify = verifyManifest(tampered, trusted, { envelope: sig })
  assert.ok(tamperVerify)
  assert.equal(tamperVerify.kind, 'signature-invalid')

  // Legacy manifest without publishedAt: digest/signature still verify through CLI + kernel.
  const legacyDir = path.join(root, 'legacy-team')
  fs.mkdirSync(path.join(legacyDir, 'skills', 'signed-rule'), { recursive: true })
  fs.writeFileSync(path.join(legacyDir, 'skills', 'signed-rule', 'SKILL.md'), body)
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519')
  const pubPem = publicKey.export({ type: 'spki', format: 'pem' })
  const legacyManifest = {
    schema: 1,
    id: 'legacy-team',
    name: 'Legacy Team',
    version: '1.0.0',
    skills: { 'signed-rule': { status: 'published', sha256: sha256(body) } },
    policy: { skills: { requireSignature: true, trustedPublicKeys: [pubPem] } },
  }
  legacyManifest.digest = canonicalReleaseDigest(legacyManifest)
  assert.equal('publishedAt' in legacyManifest, false)
  const payload = Buffer.from(`nebis-team/v1:${legacyManifest.id}:${legacyManifest.version}:${legacyManifest.digest}`, 'utf8')
  const signature = crypto.sign(null, payload, privateKey).toString('base64')
  fs.writeFileSync(path.join(legacyDir, 'nebis-team.json'), JSON.stringify(legacyManifest, null, 2) + '\n')
  fs.writeFileSync(path.join(legacyDir, 'nebis-team.sig'), JSON.stringify({
    schema: 1,
    algorithm: 'ed25519',
    id: legacyManifest.id,
    version: legacyManifest.version,
    digest: legacyManifest.digest,
    signature,
    keyId: 'legacy-key',
  }, null, 2))
  const project = path.join(root, 'project')
  fs.mkdirSync(path.join(project, '.git'), { recursive: true })
  runCli(['init', '--scope', 'project', '--json'], { cwd: project, env, expectExit: 0 })
  const legacyEnv = cleanEnv(root, { NEBIS_TEAM_DIR: legacyDir })
  const legacyDoc = jsonOf(runCli(['doctor', '--json'], { cwd: project, env: legacyEnv, expectExit: 0 }))
  assert.equal(legacyDoc.team.usable, true, JSON.stringify(legacyDoc.team.problems))
  assert.equal(legacyDoc.team.publishedAt, null)
})
