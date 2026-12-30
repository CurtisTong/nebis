/**
 * SPEC-26 REVOCATION-004 / 005 / 007: self-contained pack manifest, cleanup
 * failure retention, custom --out monitoring, offline staleness, and matching
 * by teamId/level/digest without false positives.
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'

import { inspectPackManifestRevocations, inspectPackManifestSelf } from '../dist/export-pack.js'
import {
  cleanEnv,
  jsonOf,
  makeSandbox,
  makeTeamRepo,
  projectLedger,
  readLedger,
  runCli,
  skillBody,
  writeSkillAt,
} from './revocation-helpers.mjs'

function setup(t, prefix, { teamSkills } = {}) {
  const fx = makeSandbox(t, { prefix })
  const body = skillBody('team-helper', 'Team helper', 'TEAM HELPER PACK BODY.')
  const other = skillBody('other-rule', 'Other rule', 'OTHER RULE BODY.')
  makeTeamRepo(fx.team, {
    id: 'acme-team',
    version: '1.0.0',
    publishedAt: '2026-12-29T00:00:00.000Z',
    skills: teamSkills ?? { 'team-helper': { text: body }, 'other-rule': { text: other } },
  })
  const env = cleanEnv(fx.home, { NEBIS_TEAM_DIR: fx.team })
  return { ...fx, env, body, other }
}

function revokeAll(fx, names = ['team-helper']) {
  const skills = {}
  for (const [name, spec] of Object.entries(fx.lastSkills ?? {})) skills[name] = spec
  // Rebuild with revoked entries preserving original bodies.
  const manifest = JSON.parse(fs.readFileSync(path.join(fx.team, 'nebis-team.json'), 'utf8'))
  for (const name of names) {
    const prior = manifest.skills[name]
    if (!prior) continue
    const dir = path.join(fx.team, 'skills', name)
    if (!fs.existsSync(path.join(dir, 'SKILL.md'))) {
      fs.mkdirSync(dir, { recursive: true })
      fs.writeFileSync(path.join(dir, 'SKILL.md'), name === 'team-helper' ? fx.body : fx.other)
    }
    manifest.skills[name] = {
      ...prior,
      status: 'revoked',
      reason: 'withdrawn',
      revokedAt: '2026-12-29T12:00:00.000Z',
      since: '2026-12-29T12:00:00.000Z',
    }
  }
  manifest.version = '1.0.1'
  manifest.publishedAt = '2026-12-29T12:00:00.000Z'
  fs.writeFileSync(path.join(fx.team, 'nebis-team.json'), JSON.stringify(manifest, null, 2) + '\n')
}

test('REVOCATION-004: symlink/hardlink old zip cleanup failure keeps the manifest entry + error and doctor keeps reporting', (t) => {
  const fx = setup(t, 'nebis-rev-pack-fail-')
  const pack = runCli(['export', '--pack', 'workbuddy', '--scope', 'project', '--write', '--json'], { cwd: fx.project, env: fx.env, expectExit: 0 })
  assert.equal(jsonOf(pack).files.some((file) => file.name === 'team-helper.zip'), true)
  const outDir = path.join(fx.project, '.nebis', 'exports', 'workbuddy')
  const manifestPath = path.join(outDir, 'pack-manifest.json')
  const zipPath = path.join(outDir, 'team-helper.zip')
  revokeAll(fx)

  // Replace old zip with a symlink to a decoy -> packOutputFileError.
  const decoy = path.join(fx.project, 'decoy.zip')
  fs.writeFileSync(decoy, 'decoy')
  fs.rmSync(zipPath, { force: true })
  fs.symlinkSync(decoy, zipPath)

  const refused = runCli(['export', '--pack', 'workbuddy', '--scope', 'project', '--write', '--json'], { cwd: fx.project, env: fx.env })
  assert.notEqual(refused.status, 0, `${refused.stdout}\n${refused.stderr}`)
  const payload = jsonOf(refused)
  const failed = payload.files.find((item) => item.name === 'team-helper.zip')
  assert.ok(failed, JSON.stringify(payload.files))
  assert.equal(failed.action, 'error')
  assert.equal(failed.cleanupFailed, true)
  assert.ok(failed.error)
  assert.equal(fs.lstatSync(zipPath).isSymbolicLink(), true, 'symlinked zip must not be silently removed')
  const manifestAfter = JSON.parse(fs.readFileSync(manifestPath, 'utf8'))
  const entry = manifestAfter.files.find((file) => file.name === 'team-helper.zip')
  assert.ok(entry, JSON.stringify(manifestAfter.files))
  assert.equal(entry.cleanupFailed, true)
  assert.ok(entry.error)
  assert.equal(manifestAfter.manifestVersion, '1.0.0')
  assert.equal(manifestAfter.policyHash, payload.skillTrust.source.policyHash ?? manifestAfter.policyHash)
  const ledgerEvents = readLedger(projectLedger(fx.project)).filter((row) => row.event === 'skill:cleanup-failed')
  assert.ok(ledgerEvents.some((row) => row.skill === 'team-helper' && row.target === 'workbuddy'), JSON.stringify(ledgerEvents))

  const doc = jsonOf(runCli(['doctor', '--json'], { cwd: fx.project, env: fx.env, expectExit: 0 }))
  assert.ok(doc.staleExports.revokedPacks.some((item) => item.skill === 'team-helper' && item.cleanupFailed), JSON.stringify(doc.staleExports.revokedPacks))
  const text = runCli(['doctor'], { cwd: fx.project, env: fx.env, expectExit: 0 }).stdout
  assert.match(text, /cleanup-failed|cleanup failed/i)
  assert.match(text, /team-helper/)

  // Hardlink variant: regular file with nlink > 1 is also retained + reported.
  fs.rmSync(zipPath, { force: true })
  fs.mkdirSync(path.dirname(zipPath), { recursive: true })
  fs.linkSync(decoy, zipPath)
  assert.ok(fs.lstatSync(zipPath).nlink > 1)
  const refused2 = runCli(['export', '--pack', 'workbuddy', '--scope', 'project', '--write', '--json'], { cwd: fx.project, env: fx.env })
  assert.notEqual(refused2.status, 0)
  const failed2 = jsonOf(refused2).files.find((item) => item.name === 'team-helper.zip')
  assert.equal(failed2?.action, 'error')
  assert.match(String(failed2?.error ?? ''), /hard-linked/)
  const manifest2 = JSON.parse(fs.readFileSync(manifestPath, 'utf8'))
  assert.ok(manifest2.files.some((file) => file.name === 'team-helper.zip' && file.cleanupFailed))
  const doc2 = jsonOf(runCli(['doctor', '--json'], { cwd: fx.project, env: fx.env, expectExit: 0 }))
  assert.ok(doc2.staleExports.revokedPacks.some((item) => item.skill === 'team-helper'))
})

test('REVOCATION-005: custom --out manifest is self-contained, recorded, scanned by doctor, and offline read reports may-be-stale', (t) => {
  const fx = setup(t, 'nebis-rev-pack-custom-', {
    teamSkills: {
      'team-helper': { text: skillBody('team-helper', 'Team helper', 'TEAM HELPER CUSTOM BODY.') },
      'other-rule': { text: skillBody('other-rule', 'Other rule', 'OTHER RULE BODY.'), status: 'revoked', reason: 'old tombstone', version: '1.0.0', revokedAt: '2026-12-28T00:00:00.000Z' },
    },
  })
  // Pack export is refused because other-rule is revoked; custom out should still record a manifest location?
  // Use a clean team first, then a tombstoned v2 state from the registry-like manifest.
  const cleanTeam = fx.team
  makeTeamRepo(cleanTeam, {
    id: 'acme-team',
    version: '1.1.0',
    publishedAt: '2026-12-29T00:00:00.000Z',
    skills: { 'team-helper': { text: fx.body } },
  })
  const outDir = path.join(fx.root, 'dist-pack')
  const custom = runCli(
    ['export', '--pack', 'workbuddy', '--scope', 'project', '--out', outDir, '--write', '--json'],
    { cwd: fx.project, env: fx.env, expectExit: 0 },
  )
  assert.equal(jsonOf(custom).files.some((file) => file.name === 'team-helper.zip'), true)
  const manifestPath = path.join(outDir, 'pack-manifest.json')
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'))
  assert.equal(manifest.schema, 1)
  assert.equal(manifest.teamId, 'acme-team')
  assert.equal(manifest.manifestVersion, '1.1.0')
  assert.equal(typeof manifest.policyHash, 'string')
  assert.equal(typeof manifest.manifestDigest, 'string')
  assert.equal(typeof manifest.generatedAt, 'string')
  assert.equal(typeof manifest.lastUpdated, 'string')
  assert.ok(Array.isArray(manifest.revoked))
  const fileEntry = manifest.files.find((file) => file.name === 'team-helper.zip')
  assert.equal(fileEntry.level, 'team')
  assert.equal(fileEntry.kind, 'team-skill')
  assert.match(fileEntry.packageDigest, /^sha256:/)
  assert.match(fileEntry.zipSha256, /^[a-f0-9]{64}$/)
  assert.equal(fileEntry.skill, 'team-helper')

  const self = inspectPackManifestSelf(outDir)
  assert.equal(self.manifestDigestValid, true)
  assert.equal(self.mayBeStale, true)
  assert.equal(self.revocationState, 'self-contained-snapshot')
  assert.ok(self.generatedAt)
  // Tampering the manifest invalidates the self-contained digest.
  const tampered = { ...manifest, teamId: 'tampered-team' }
  fs.writeFileSync(manifestPath, JSON.stringify(tampered, null, 2))
  assert.equal(inspectPackManifestSelf(outDir).manifestDigestValid, false)
  fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n')

  // Recorded location is scanned by doctor; revoking the skill flags the out-of-store pack.
  revokeAll(fx)
  const doc = jsonOf(runCli(['doctor', '--json'], { cwd: fx.project, env: fx.env, expectExit: 0 }))
  const finding = doc.staleExports.revokedPacks.find((item) => item.skill === 'team-helper' && item.outOfStore === true)
  assert.ok(finding, JSON.stringify(doc.staleExports.revokedPacks))
  assert.equal(finding.pack, 'workbuddy')
  // Removing the custom out later reports it as unmonitored rather than silently forgetting it.
  fs.rmSync(outDir, { recursive: true, force: true })
  const docMissing = jsonOf(runCli(['doctor', '--json'], { cwd: fx.project, env: fx.env, expectExit: 0 }))
  assert.ok(docMissing.staleExports.unmonitoredPacks.some((item) => item.pack === 'workbuddy' && item.outDir === outDir), JSON.stringify(docMissing.staleExports.unmonitoredPacks))
  assert.ok(docMissing.problems.groups.some((group) => group.key === 'staleExports'))
})

test('REVOCATION-005: embedded revoked snapshot identifies an offline old-version pack and timestamps', (t) => {
  const fx = setup(t, 'nebis-rev-pack-embedded-')
  const outDir = path.join(fx.project, '.nebis', 'exports', 'workbuddy')
  runCli(['export', '--pack', 'workbuddy', '--scope', 'project', '--write', '--json'], { cwd: fx.project, env: fx.env, expectExit: 0 })
  const manifestPath = path.join(outDir, 'pack-manifest.json')
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'))
  // Simulate an offline copy whose manifest embeds a revoked snapshot for its own bundled v1 file.
  const oldEntry = {
    name: 'team-helper',
    version: '1.0.0',
    packageDigest: manifest.files.find((file) => file.skill === 'team-helper').packageDigest,
    revokedAt: '2026-12-29T12:00:00.000Z',
    status: 'revoked',
    reason: 'withdrawn',
  }
  const offlineDir = path.join(fx.root, 'offline-pack')
  fs.mkdirSync(offlineDir, { recursive: true })
  const offlineManifest = { ...manifest, revoked: [oldEntry] }
  fs.writeFileSync(path.join(offlineDir, 'pack-manifest.json'), JSON.stringify(offlineManifest, null, 2))
  fs.copyFileSync(path.join(outDir, 'team-helper.zip'), path.join(offlineDir, 'team-helper.zip'))
  const offlineFindings = inspectPackManifestRevocations(path.dirname(offlineDir), [], { teamId: 'acme-team' })
  const hit = offlineFindings.find((item) => item.skill === 'team-helper' && item.source === 'embedded')
  assert.ok(hit, JSON.stringify(offlineFindings))
  assert.match(hit.warning, /may be stale|offline/i)
  const self = inspectPackManifestSelf(offlineDir)
  assert.equal(self.revoked.length, 1)
  assert.equal(self.revoked[0].revokedAt, '2026-12-29T12:00:00.000Z')
  assert.equal(self.mayBeStale, true)
  assert.ok(self.warnings.some((warning) => /may-be-stale/.test(warning)), JSON.stringify(self.warnings))
})

test('REVOCATION-007: local same-name and other-team packs are not false positives; legacy manifest still matches', (t) => {
  const fx = setup(t, 'nebis-rev-pack-false-')
  const store = path.join(fx.project, '.nebis')
  writeSkillAt(store, 'team-helper', skillBody('team-helper', 'Local helper', 'LOCAL PROJECT SKILL BODY.'))
  const localPack = runCli(['export', '--pack', 'workbuddy', '--scope', 'project', '--write', '--json'], { cwd: fx.project, env: fx.env, expectExit: 0 })
  assert.equal(jsonOf(localPack).files.some((file) => file.name === 'team-helper.zip'), true)
  const exportsDir = path.join(fx.project, '.nebis', 'exports')
  const localManifestPath = path.join(exportsDir, 'workbuddy', 'pack-manifest.json')
  const localManifest = JSON.parse(fs.readFileSync(localManifestPath, 'utf8'))
  const localFile = localManifest.files.find((file) => file.skill === 'team-helper')
  assert.equal(localFile.level, 'project')

  // Add an other-team pack and a legacy pack (fields absent) under the same exports root.
  const otherDir = path.join(exportsDir, 'workbuddy-other')
  fs.mkdirSync(otherDir, { recursive: true })
  fs.writeFileSync(path.join(otherDir, 'team-helper.zip'), 'other zip')
  fs.writeFileSync(path.join(otherDir, 'pack-manifest.json'), JSON.stringify({
    format: 'nebis-export-pack/v1',
    schema: 1,
    pack: 'workbuddy',
    scope: 'project',
    teamId: 'other-team',
    files: [{ name: 'team-helper.zip', kind: 'team-skill', skill: 'team-helper', level: 'team' }],
  }))
  const legacyDir = path.join(exportsDir, 'legacy-pack')
  fs.mkdirSync(legacyDir, { recursive: true })
  fs.writeFileSync(path.join(legacyDir, 'team-helper.zip'), 'legacy zip')
  fs.writeFileSync(path.join(legacyDir, 'pack-manifest.json'), JSON.stringify({
    format: 'nebis-export-pack/v1',
    schema: 1,
    pack: 'legacy-pack',
    scope: 'project',
    files: [{ name: 'team-helper.zip', kind: 'team-skill', skill: 'team-helper' }],
  }))

  revokeAll(fx)
  const doc = jsonOf(runCli(['doctor', '--json'], { cwd: fx.project, env: fx.env, expectExit: 0 }))
  const findings = doc.staleExports.revokedPacks
  assert.equal(findings.some((item) => item.manifestPath === localManifestPath), false, 'local same-name project pack must not be reported')
  assert.equal(findings.some((item) => item.manifestPath === path.join(otherDir, 'pack-manifest.json')), false, 'other-team pack must not be reported')
  assert.equal(findings.some((item) => item.manifestPath === path.join(legacyDir, 'pack-manifest.json')), true, 'legacy manifest without fields keeps name matching')
})

test('REVOCATION-003/007: legacy name-level revocation does not mark a newly published same-name v2 pack stale', (t) => {
  const fx = setup(t, 'nebis-rev-pack-v2-')
  const outDir = path.join(fx.project, '.nebis', 'exports', 'workbuddy')
  const manifestPath = path.join(outDir, 'pack-manifest.json')
  // First export v1 so a tracked pack exists.
  runCli(['export', '--pack', 'workbuddy', '--scope', 'project', '--write', '--json'], { cwd: fx.project, env: fx.env, expectExit: 0 })

  // Legacy name-only revocation (no version/sha/packageDigest).
  const teamManifestPath = path.join(fx.team, 'nebis-team.json')
  const revokedManifest = JSON.parse(fs.readFileSync(teamManifestPath, 'utf8'))
  revokedManifest.version = '1.0.1'
  revokedManifest.skills['team-helper'] = { status: 'revoked', reason: 'legacy withdrawal' }
  fs.writeFileSync(teamManifestPath, JSON.stringify(revokedManifest, null, 2) + '\n')
  runCli(['export', '--pack', 'workbuddy', '--scope', 'project', '--write', '--json'], { cwd: fx.project, env: fx.env })
  const afterRevoke = JSON.parse(fs.readFileSync(manifestPath, 'utf8'))
  assert.ok(afterRevoke.revoked.some((entry) => entry.name === 'team-helper' && !entry.version && !entry.packageDigest))

  // Publish a new same-name v2 body (not tombstoned).
  const v2body = skillBody('team-helper', 'Team helper v2', 'TEAM HELPER V2 BODY.')
  makeTeamRepo(fx.team, {
    id: 'acme-team',
    version: '1.2.0',
    publishedAt: '2026-12-30T01:00:00.000Z',
    skills: {
      'team-helper': { text: v2body, version: '1.1.0' },
      'other-rule': { text: fx.other, version: '1.0.0' },
    },
  })
  const packV2 = runCli(['export', '--pack', 'workbuddy', '--scope', 'project', '--write', '--json'], { cwd: fx.project, env: fx.env, expectExit: 0 })
  assert.equal(jsonOf(packV2).files.some((file) => file.name === 'team-helper.zip' && file.action !== 'remove'), true)
  const afterV2 = JSON.parse(fs.readFileSync(manifestPath, 'utf8'))
  assert.equal(afterV2.revoked.some((entry) => entry.name === 'team-helper' && !entry.version && !entry.packageDigest), false)

  const doc = jsonOf(runCli(['doctor', '--json'], { cwd: fx.project, env: fx.env, expectExit: 0 }))
  assert.equal(
    doc.staleExports.revokedPacks.some((item) => item.manifestPath === manifestPath && item.skill === 'team-helper'),
    false,
    JSON.stringify(doc.staleExports.revokedPacks),
  )
})
