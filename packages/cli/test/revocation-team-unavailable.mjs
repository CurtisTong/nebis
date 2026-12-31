/**
 * SPEC-26 REVOCATION-016: when the team source is unavailable or its signature
 * fails, cached/local revocations are still used, doctor still scans stale
 * host links, and reports a team-unavailable warning.
 */
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'

import { canonicalReleaseDigest, publicKeyId } from '../dist/team-signature.js'
import { sha256 } from '../dist/util.js'
import {
  cleanEnv,
  jsonOf,
  makeSandbox,
  makeTeamRepo,
  projectLedger,
  readLedger,
  runCli,
  skillBody,
  writeTeamSkill,
} from './revocation-helpers.mjs'

function signManifest(teamDir, manifest, privateKey, keyId = publicKeyId(crypto.createPublicKey(privateKey))) {
  const digest = canonicalReleaseDigest(manifest)
  manifest.digest = digest
  const payload = Buffer.from(`nebis-team/v1:${manifest.id}:${manifest.version ?? ''}:${digest}`, 'utf8')
  const signature = crypto.sign(null, payload, privateKey).toString('base64')
  fs.writeFileSync(path.join(teamDir, 'nebis-team.json'), JSON.stringify(manifest, null, 2) + '\n')
  fs.writeFileSync(
    path.join(teamDir, 'nebis-team.sig'),
    JSON.stringify({ schema: 1, algorithm: 'ed25519', id: manifest.id, version: manifest.version ?? '', digest, signature, keyId }, null, 2) + '\n',
  )
}

test('REVOCATION-016: unreadable team manifest falls back to cached revocations; doctor still scans stale links', (t) => {
  const fx = makeSandbox(t, { prefix: 'nebis-rev-unavail-' })
  const body = skillBody('team-helper', 'Team helper', 'TEAM HELPER BODY.')
  makeTeamRepo(fx.team, { id: 'acme-team', version: '1.0.0', skills: { 'team-helper': { text: body } } })
  const env = cleanEnv(fx.home, { NEBIS_TEAM_DIR: fx.team })
  runCli(['export', '--scope', 'project', '--tool', 'agents', '--write', '--json'], { cwd: fx.project, env, expectExit: 0 })
  const linkPath = path.join(fx.project, '.agents', 'skills', 'team-helper')
  assert.equal(fs.lstatSync(linkPath).isSymbolicLink(), true)

  // Revoke while readable. A write command persists the revocation cache and
  // removes the stale link; recreate a stale link to test the cached doctor scan.
  const snapshotTarget = fs.realpathSync(linkPath)
  makeTeamRepo(fx.team, {
    id: 'acme-team',
    version: '1.0.1',
    skills: { 'team-helper': { text: body, status: 'revoked', reason: 'withdrawn' } },
  })
  runCli(['export', '--scope', 'project', '--tool', 'agents', '--write', '--json'], { cwd: fx.project, env })
  const cacheFile = path.join(fx.project, '.nebis', 'exports', 'team-state.json')
  assert.equal(fs.existsSync(cacheFile), true)
  const cache = JSON.parse(fs.readFileSync(cacheFile, 'utf8'))
  assert.ok(cache.revoked.some((entry) => entry.name === 'team-helper'))
  assert.equal(cache.root, fs.realpathSync(fx.team))
  // The write command may have already unlinked it; restore a stale link.
  if (!fs.existsSync(linkPath) && !(() => { try { fs.lstatSync(linkPath); return true } catch { return false } })()) {
    fs.symlinkSync(snapshotTarget, linkPath, 'dir')
  }
  const validDoc = jsonOf(runCli(['doctor', '--json'], { cwd: fx.project, env, expectExit: 0 }))
  assert.equal(validDoc.team.usable, true)
  assert.ok(validDoc.staleExports.revokedLinks.some((item) => item.skill === 'team-helper'))

  // Corrupt the team manifest -> source unavailable, own revocations unreadable.
  fs.writeFileSync(path.join(fx.team, 'nebis-team.json'), '{broken-json')
  const doc = jsonOf(runCli(['doctor', '--json'], { cwd: fx.project, env, expectExit: 0 }))
  assert.equal(doc.team.usable, false)
  assert.equal(doc.staleExports.teamUnavailable, true)
  assert.equal(doc.staleExports.revocationState, 'cached')
  assert.ok(doc.staleExports.revokedLinks.some((item) => item.skill === 'team-helper'), JSON.stringify(doc.staleExports.revokedLinks))
  assert.ok(doc.staleExports.warnings.some((warning) => warning.code === 'team-source-unavailable'), JSON.stringify(doc.staleExports.warnings))
  assert.ok(doc.staleExports.hostCacheWarning)
  const text = runCli(['doctor'], { cwd: fx.project, env, expectExit: 0 }).stdout
  assert.match(text, /team-source-unavailable/)
  assert.match(text, /cached 1 revocation/i)
  assert.match(text, /revoked team skill/i)

  // Export fails closed and still cleans the stale link using cached revocations.
  const exp = runCli(['export', '--scope', 'project', '--tool', 'agents', '--write', '--json'], { cwd: fx.project, env, expectExit: 3 })
  const expJson = jsonOf(exp)
  assert.equal(expJson.plans.some((plan) => plan.skill === 'team-helper' && plan.action === 'remove'), true, JSON.stringify(expJson.plans))
  assert.equal(fs.existsSync(linkPath), false)
  const event = readLedger(projectLedger(fx.project)).filter((row) => row.event === 'skill:admission').at(-1)
  assert.equal(event.ok, false)
})

test('REVOCATION-016: signature failure keeps revocation scanning and reports team-unavailable', (t) => {
  const fx = makeSandbox(t, { prefix: 'nebis-rev-unavail-sig-' })
  const body = skillBody('team-helper', 'Team helper', 'TEAM HELPER SIGNED BODY.')
  writeTeamSkill(fx.team, 'team-helper', body)
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519')
  const pubPem = publicKey.export({ type: 'spki', format: 'pem' })
  const baseManifest = {
    schema: 1,
    id: 'signed-team',
    name: 'Signed Team',
    version: '1.0.0',
    policy: { skills: { requireSignature: true, trustedPublicKeys: [pubPem] } },
    skills: { 'team-helper': { status: 'published', sha256: sha256(body) } },
  }
  signManifest(fx.team, baseManifest, privateKey)
  const env = cleanEnv(fx.home, { NEBIS_TEAM_DIR: fx.team })
  runCli(['export', '--scope', 'project', '--tool', 'agents', '--write', '--json'], { cwd: fx.project, env, expectExit: 0 })
  const linkPath = path.join(fx.project, '.agents', 'skills', 'team-helper')
  assert.equal(fs.lstatSync(linkPath).isSymbolicLink(), true)

  // Revoke and re-sign properly so the link exists alongside a revoked manifest.
  const snapshotTarget = fs.realpathSync(linkPath)
  const revokedManifest = {
    ...baseManifest,
    version: '1.0.1',
    skills: {
      'team-helper': {
        status: 'revoked',
        sha256: sha256(body),
        reason: 'withdrawn',
        revokedAt: '2026-12-29T12:00:00.000Z',
        since: '2026-12-29T12:00:00.000Z',
      },
    },
  }
  signManifest(fx.team, revokedManifest, privateKey)
  runCli(['export', '--scope', 'project', '--tool', 'agents', '--write', '--json'], { cwd: fx.project, env })
  if (!fs.existsSync(linkPath)) fs.symlinkSync(snapshotTarget, linkPath, 'dir')
  const validDoc = jsonOf(runCli(['doctor', '--json'], { cwd: fx.project, env, expectExit: 0 }))
  assert.equal(validDoc.team.usable, true)
  assert.ok(validDoc.staleExports.revokedLinks.some((item) => item.skill === 'team-helper'))

  // Tamper the manifest without re-signing -> signature-invalid, source unusable.
  const tampered = JSON.parse(fs.readFileSync(path.join(fx.team, 'nebis-team.json'), 'utf8'))
  tampered.name = 'Tampered Team'
  fs.writeFileSync(path.join(fx.team, 'nebis-team.json'), JSON.stringify(tampered, null, 2) + '\n')
  const doc = jsonOf(runCli(['doctor', '--json'], { cwd: fx.project, env, expectExit: 0 }))
  assert.equal(doc.team.usable, false)
  assert.ok(doc.team.problems.some((problem) => problem.kind === 'signature-invalid'), JSON.stringify(doc.team.problems))
  assert.equal(doc.staleExports.teamUnavailable, true)
  assert.ok(doc.staleExports.revokedLinks.some((item) => item.skill === 'team-helper'), JSON.stringify(doc.staleExports.revokedLinks))
  assert.ok(doc.staleExports.warnings.some((warning) => warning.code === 'team-source-unavailable'))
  const text = runCli(['doctor'], { cwd: fx.project, env, expectExit: 0 }).stdout
  assert.match(text, /team-source-unavailable/)
  assert.match(text, /revoked team skill/i)

  const exp = runCli(['export', '--scope', 'project', '--tool', 'agents', '--write', '--json'], { cwd: fx.project, env, expectExit: 3 })
  assert.equal(jsonOf(exp).plans.some((plan) => plan.skill === 'team-helper' && plan.action === 'remove'), true)
  assert.equal(fs.existsSync(linkPath), false)
})

test('REVOCATION-016: cached revocations are scoped to the configured team root and read-only commands do not write another store', (t) => {
  const fx = makeSandbox(t, { prefix: 'nebis-rev-cache-scope-' })
  const body = skillBody('helper', 'Helper', 'HELPER BODY.')
  makeTeamRepo(fx.team, { id: 'team-a', version: '1.0.0', skills: { helper: { text: body } } })
  const envA = cleanEnv(fx.home, { NEBIS_TEAM_DIR: fx.team })
  runCli(['export', '--scope', 'project', '--tool', 'agents', '--write', '--json'], { cwd: fx.project, env: envA, expectExit: 0 })
  makeTeamRepo(fx.team, { id: 'team-a', version: '1.0.1', skills: { helper: { text: body, status: 'revoked', reason: 'gone' } } })
  runCli(['export', '--scope', 'project', '--tool', 'agents', '--write', '--json'], { cwd: fx.project, env: envA })
  assert.equal(fs.existsSync(path.join(fx.project, '.nebis', 'exports', 'team-state.json')), true)
  assert.equal(fs.existsSync(path.join(fx.home, '.nebis', 'exports', 'team-state.json')), false, 'project write must not write user store cache')

  // Project B points at a different, unreadable team source: it must not inherit A's cache.
  const projectB = path.join(fx.root, 'project-b')
  const teamB = path.join(fx.root, 'team-b')
  fs.mkdirSync(path.join(projectB, '.git'), { recursive: true })
  fs.mkdirSync(teamB, { recursive: true })
  runCli(['init', '--scope', 'project', '--json'], { cwd: projectB, env: cleanEnv(fx.home), expectExit: 0 })
  fs.writeFileSync(path.join(teamB, 'nebis-team.json'), '{broken')
  const envB = cleanEnv(fx.home, { NEBIS_TEAM_DIR: teamB })
  const doc = jsonOf(runCli(['doctor', '--json'], { cwd: projectB, env: envB, expectExit: 0 }))
  assert.equal(doc.staleExports.teamUnavailable, true)
  assert.equal(doc.staleExports.revocationState, 'unknown')
  assert.equal(doc.staleExports.revokedLinks.length, 0)
  assert.equal(doc.team.revoked.length, 0)
  // Read-only doctor does not create a cache for B either.
  assert.equal(fs.existsSync(path.join(projectB, '.nebis', 'exports', 'team-state.json')), false)
})
