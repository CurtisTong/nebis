/**
 * SPEC-26 REVOCATION-011 / 014: snapshot safe directory names, legacy colon
 * directories still read, tombstone markers, manifest rollback cannot
 * reactivate a revoked snapshot, and GC only removes unreferenced snapshots.
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'

import { applyGc, planGc } from '../dist/gc.js'
import {
  cleanEnv,
  jsonOf,
  makeSandbox,
  makeTeamRepo,
  runCli,
  skillBody,
  snapshotDir,
  snapshotLeafPaths,
} from './revocation-helpers.mjs'

function setup(t, prefix, skills = null) {
  const fx = makeSandbox(t, { prefix })
  const bodies = {
    'team-helper': skillBody('team-helper', 'Team helper', 'TEAM HELPER V1 BODY.'),
    'other-rule': skillBody('other-rule', 'Other rule', 'OTHER RULE BODY.'),
  }
  const chosen = skills ?? { 'team-helper': { text: bodies['team-helper'] } }
  const manifest = makeTeamRepo(fx.team, { id: 'acme-team', version: '1.0.0', skills: chosen })
  const env = cleanEnv(fx.home, { NEBIS_TEAM_DIR: fx.team })
  return { ...fx, env, bodies, manifest }
}

test('REVOCATION-014: new snapshots use sha256-<hex> without colon; legacy sha256:<hex> directories are still read', (t) => {
  const fx = setup(t, 'nebis-rev-snap-safe-')
  runCli(['export', '--scope', 'project', '--tool', 'agents', '--write', '--json'], { cwd: fx.project, env: fx.env, expectExit: 0 })
  const root = snapshotDir(fx.project)
  const digestDirs = fs.readdirSync(root)
  assert.equal(digestDirs.length, 1)
  assert.match(digestDirs[0], /^sha256-[a-f0-9]{64}$/)
  assert.equal(digestDirs[0].includes(':'), false)
  const linkPath = path.join(fx.project, '.agents', 'skills', 'team-helper')
  const safeTarget = fs.realpathSync(linkPath)
  assert.ok(safeTarget.includes(digestDirs[0]))

  // Simulate an old installation whose snapshot directory is `sha256:<hex>`.
  const legacyDigestDir = digestDirs[0].replace(/^sha256-/, 'sha256:')
  const safeDigestPath = path.join(root, digestDirs[0])
  const legacyDigestPath = path.join(root, legacyDigestDir)
  fs.renameSync(safeDigestPath, legacyDigestPath)
  const legacyLeaf = path.join(legacyDigestPath, 'team-helper')
  fs.rmSync(linkPath, { force: true })
  fs.symlinkSync(legacyLeaf, linkPath, 'dir')
  assert.equal(fs.realpathSync(linkPath), legacyLeaf)

  // Re-export still understands the legacy snapshot (reuses it, no crash, link kept).
  const exp = runCli(['export', '--scope', 'project', '--tool', 'agents', '--write', '--json'], { cwd: fx.project, env: fx.env, expectExit: 0 })
  assert.equal(fs.existsSync(linkPath), true)
  assert.equal(fs.realpathSync(linkPath), legacyLeaf)
  assert.equal(jsonOf(exp).plans.some((plan) => plan.skill === 'team-helper' && plan.action === 'error'), false)

  // Doctor detects a revoked legacy snapshot link (legacy dir decoded as sha256:<hex>).
  makeTeamRepo(fx.team, {
    id: 'acme-team',
    version: '1.0.1',
    skills: { 'team-helper': { text: fx.bodies['team-helper'], status: 'revoked', reason: 'withdrawn' } },
  })
  const doc = jsonOf(runCli(['doctor', '--json'], { cwd: fx.project, env: fx.env, expectExit: 0 }))
  assert.ok(doc.staleExports.revokedLinks.some((item) => item.skill === 'team-helper'), JSON.stringify(doc.staleExports.revokedLinks))
  const cleanup = runCli(['export', '--scope', 'project', '--tool', 'agents', '--write', '--json'], { cwd: fx.project, env: fx.env, expectExit: 3 })
  assert.equal(jsonOf(cleanup).plans.some((plan) => plan.skill === 'team-helper' && plan.action === 'remove'), true)
  assert.equal(fs.existsSync(linkPath), false)
})

test('REVOCATION-011: manifest rollback cannot reactivate an old revoked snapshot; marker + local tombstone block reuse', (t) => {
  const fx = setup(t, 'nebis-rev-snap-rollback-')
  const originalManifest = fs.readFileSync(path.join(fx.team, 'nebis-team.json'), 'utf8')
  runCli(['export', '--scope', 'project', '--tool', 'agents', '--write', '--json'], { cwd: fx.project, env: fx.env, expectExit: 0 })
  const linkPath = path.join(fx.project, '.agents', 'skills', 'team-helper')
  const leaf = fs.realpathSync(linkPath)
  assert.equal(fs.existsSync(path.join(leaf, 'revoked.json')), false)

  // Revoke and clean: snapshot gets a revocation marker and local tombstone record.
  makeTeamRepo(fx.team, {
    id: 'acme-team',
    version: '1.0.1',
    skills: { 'team-helper': { text: fx.bodies['team-helper'], status: 'revoked', reason: 'withdrawn' } },
  })
  runCli(['export', '--scope', 'project', '--tool', 'agents', '--write', '--json'], { cwd: fx.project, env: fx.env, expectExit: 3 })
  assert.equal(fs.existsSync(linkPath), false)
  const marker = JSON.parse(fs.readFileSync(path.join(leaf, 'revoked.json'), 'utf8'))
  assert.equal(marker.status, 'revoked')
  assert.equal(marker.name, 'team-helper')
  const tombstones = JSON.parse(fs.readFileSync(path.join(fx.project, '.nebis', 'exports', 'tombstones.json'), 'utf8'))
  assert.ok(tombstones.some((entry) => entry.name === 'team-helper' && entry.packageDigest), JSON.stringify(tombstones))

  // Roll the team manifest back to published (e.g. old checkout/backup).
  fs.writeFileSync(path.join(fx.team, 'nebis-team.json'), originalManifest)
  const rolled = runCli(['export', '--scope', 'project', '--tool', 'agents', '--write', '--json'], { cwd: fx.project, env: fx.env })
  assert.notEqual(rolled.status, 0, 'export must refuse to reactivate a tombstoned snapshot')
  assert.equal(fs.existsSync(linkPath), false, 'old snapshot link must not be recreated')
  const rolledJson = jsonOf(rolled)
  assert.equal(rolledJson.plans.some((plan) => plan.skill === 'team-helper' && plan.action === 'error'), true, JSON.stringify(rolledJson.plans))
  assert.match(rolledJson.plans.find((plan) => plan.skill === 'team-helper')?.reason ?? '', /revoked|tombstone/i)

  // Even if the snapshot directory itself is gone, the local tombstone still blocks reuse.
  fs.rmSync(path.dirname(leaf), { recursive: true, force: true })
  const again = runCli(['export', '--scope', 'project', '--tool', 'agents', '--write', '--json'], { cwd: fx.project, env: fx.env })
  assert.notEqual(again.status, 0)
  assert.equal(fs.existsSync(linkPath), false)
})

test('REVOCATION-011: GC preserves snapshots with active links/references and removes unreferenced ones', (t) => {
  const fx = setup(t, 'nebis-rev-snap-gc-', {
    'team-helper': { text: skillBody('team-helper', 'Team helper', 'TEAM HELPER GC BODY.') },
    'other-rule': { text: skillBody('other-rule', 'Other rule', 'OTHER RULE GC BODY.') },
  })
  runCli(['export', '--scope', 'project', '--tool', 'agents', '--write', '--json'], { cwd: fx.project, env: fx.env, expectExit: 0 })
  const helperLeaves = snapshotLeafPaths(fx.project, 'team-helper')
  const otherLeaves = snapshotLeafPaths(fx.project, 'other-rule')
  assert.equal(helperLeaves.length, 1)
  assert.equal(otherLeaves.length, 1)
  // Remove one host link so its snapshot is unreferenced; keep the other linked.
  fs.rmSync(path.join(fx.project, '.agents', 'skills', 'other-rule'), { force: true })
  // A tombstoned marker on a still-linked snapshot does not make it unreferenced.
  fs.writeFileSync(path.join(helperLeaves[0], 'revoked.json'), JSON.stringify({ status: 'revoked', name: 'team-helper' }))

  const plan = planGc('project', { cwd: fx.project, home: fx.home })
  assert.ok(plan.plans.snapshots.includes(otherLeaves[0]), JSON.stringify(plan.plans.snapshots))
  assert.equal(plan.plans.snapshots.includes(helperLeaves[0]), false, 'linked snapshot must be preserved')
  const result = applyGc(plan, { write: true })
  assert.equal(fs.existsSync(otherLeaves[0]), false, 'unreferenced snapshot must be pruned')
  assert.equal(fs.existsSync(helperLeaves[0]), true, 'referenced snapshot must remain')
  assert.equal(fs.existsSync(path.join(fx.project, '.agents', 'skills', 'team-helper')), true)
  void result
})
