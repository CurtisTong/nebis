/**
 * SPEC-26 REVOCATION-002 / 010 / 015: host copies (non-symlink directories),
 * managed copy cleanup by digest, unmanaged report-only copies, and persistent
 * cleanup-failure ledger events.
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'

import {
  cleanEnv,
  jsonOf,
  makeSandbox,
  makeTeamRepo,
  projectLedger,
  readLedger,
  runCli,
  skillBody,
} from './revocation-helpers.mjs'

function setup(t, prefix) {
  const fx = makeSandbox(t, { prefix })
  const body = skillBody('team-helper', 'Team helper', 'TEAM HELPER ORIGINAL BODY.')
  makeTeamRepo(fx.team, { id: 'acme-team', skills: { 'team-helper': { text: body } } })
  const env = cleanEnv(fx.home, { NEBIS_TEAM_DIR: fx.team })
  runCli(['export', '--scope', 'project', '--tool', 'agents', '--write', '--json'], { cwd: fx.project, env, expectExit: 0 })
  const linkPath = path.join(fx.project, '.agents', 'skills', 'team-helper')
  assert.equal(fs.lstatSync(linkPath).isSymbolicLink(), true)
  const snapshotTarget = fs.realpathSync(linkPath)
  // Host-manifest records the managed export.
  const hostManifestFile = path.join(fx.project, '.nebis', 'exports', 'host-manifest.json')
  assert.equal(fs.existsSync(hostManifestFile), true)
  const hostManifest = JSON.parse(fs.readFileSync(hostManifestFile, 'utf8'))
  assert.ok(hostManifest.entries[linkPath], JSON.stringify(hostManifest.entries))
  assert.equal(typeof hostManifest.entries[linkPath].digest, 'string')
  assert.equal(typeof hostManifest.entries[linkPath].packageDigest, 'string')
  assert.match(hostManifest.entries[linkPath].packageDigest, /^sha256:[a-f0-9]{64}$/)
  assert.equal(hostManifest.entries[linkPath].exportedAt.length > 0, true)
  return { ...fx, env, body, linkPath, snapshotTarget, hostManifestFile }
}

function revoke(fx) {
  makeTeamRepo(fx.team, {
    id: 'acme-team',
    version: '1.0.1',
    skills: { 'team-helper': { text: fx.body, status: 'revoked', reason: 'withdrawn' } },
  })
}

test('REVOCATION-002: managed host copy (digest matches manifest) is detected, warned, and removed by export', (t) => {
  const fx = setup(t, 'nebis-rev-copy-managed-')
  fs.unlinkSync(fx.linkPath)
  fs.cpSync(fx.snapshotTarget, fx.linkPath, { recursive: true })
  assert.equal(fs.lstatSync(fx.linkPath).isSymbolicLink(), false)
  revoke(fx)

  const doc = jsonOf(runCli(['doctor', '--json'], { cwd: fx.project, env: fx.env, expectExit: 0 }))
  const copy = doc.staleExports.revokedCopies.find((item) => item.skill === 'team-helper')
  assert.ok(copy, JSON.stringify(doc.staleExports))
  assert.equal(copy.managed, true)
  assert.equal(copy.dest, fx.linkPath)
  assert.equal(copy.code, 'host-copy-managed')
  assert.ok(doc.staleExports.hostCacheWarning)
  assert.ok(doc.problems.groups.some((group) => group.key === 'staleExports'), JSON.stringify(doc.problems))
  const text = runCli(['doctor'], { cwd: fx.project, env: fx.env, expectExit: 0 }).stdout
  assert.match(text, /host directory contains copies of a revoked team skill/i)
  assert.match(text, /team-helper/)
  assert.match(text, /managed/)
  assert.match(text, /host caches may retain/)

  const exp = runCli(['export', '--scope', 'project', '--tool', 'agents', '--write', '--json'], {
    cwd: fx.project,
    env: fx.env,
  })
  assert.notEqual(exp.status, 0)
  const plan = jsonOf(exp).plans.find((item) => item.skill === 'team-helper')
  assert.equal(plan?.action, 'remove')
  assert.equal(plan?.copy, true)
  assert.equal(fs.existsSync(fx.linkPath), false, 'managed copy must be removed')
  const manifestAfter = JSON.parse(fs.readFileSync(fx.hostManifestFile, 'utf8'))
  assert.equal(Object.hasOwn(manifestAfter.entries, fx.linkPath), false)
})

test('REVOCATION-002: unmanaged different-digest copy is reported as host-copy-unmanaged and never deleted', (t) => {
  const fx = setup(t, 'nebis-rev-copy-unmanaged-')
  fs.unlinkSync(fx.linkPath)
  fs.mkdirSync(fx.linkPath, { recursive: true })
  fs.writeFileSync(
    path.join(fx.linkPath, 'SKILL.md'),
    skillBody('team-helper', 'Team helper', 'DIFFERENT UNMANAGED COPY BODY.'),
  )
  revoke(fx)

  const doc = jsonOf(runCli(['doctor', '--json'], { cwd: fx.project, env: fx.env, expectExit: 0 }))
  const copy = doc.staleExports.revokedCopies.find((item) => item.skill === 'team-helper')
  assert.ok(copy, JSON.stringify(doc.staleExports))
  assert.equal(copy.managed, false)
  assert.equal(copy.code, 'host-copy-unmanaged')
  assert.match(copy.warning, /host-copy-unmanaged/)
  assert.ok(doc.staleExports.hostCacheWarning)
  const text = runCli(['doctor'], { cwd: fx.project, env: fx.env, expectExit: 0 }).stdout
  assert.match(text, /host-copy-unmanaged/)

  const exp = runCli(['export', '--scope', 'project', '--tool', 'agents', '--write', '--json'], {
    cwd: fx.project,
    env: fx.env,
  })
  assert.notEqual(exp.status, 0)
  const plan = jsonOf(exp).plans.find((item) => item.skill === 'team-helper')
  assert.equal(plan?.action, 'skip')
  assert.match(String(plan?.reason ?? ''), /host-copy-unmanaged/)
  assert.equal(fs.existsSync(fx.linkPath), true, 'unmanaged copy must never be deleted')
  assert.equal(
    readLedger(projectLedger(fx.project)).some((row) => row.event === 'host:cleanup-failed' || row.event === 'skill:cleanup-failed'),
    false,
  )
})

test('REVOCATION-010: unlink cleanup failure writes a persistent ledger event, stays nonzero, and doctor shows it', (t) => {
  const fx = setup(t, 'nebis-rev-copy-fail-')
  revoke(fx)
  const skillsDir = path.join(fx.project, '.agents', 'skills')
  fs.chmodSync(skillsDir, 0o555)
  try {
    const exp = runCli(['export', '--scope', 'project', '--tool', 'agents', '--write', '--json'], {
      cwd: fx.project,
      env: fx.env,
    })
    assert.notEqual(exp.status, 0, `${exp.stdout}\n${exp.stderr}`)
    assert.equal(fs.lstatSync(fx.linkPath).isSymbolicLink(), true, 'symlink must remain after failed unlink')
    const events = readLedger(projectLedger(fx.project))
    const failed = events.find((row) => row.event === 'host:cleanup-failed' || row.event === 'skill:cleanup-failed')
    assert.ok(failed, JSON.stringify(events))
    assert.equal(failed.skill, 'team-helper')
    assert.equal(failed.target, 'agents')
    assert.equal(failed.dest, fx.linkPath)
    assert.equal(typeof failed.reason, 'string')
    assert.ok(failed.reason.length > 0)
    assert.equal(typeof failed.code, 'string')

    const doc = jsonOf(runCli(['doctor', '--json'], { cwd: fx.project, env: fx.env, expectExit: 0 }))
    assert.ok(doc.staleExports.revokedLinks.some((item) => item.skill === 'team-helper'))
    assert.ok(doc.staleExports.pendingCleanups.some((item) => item.skill === 'team-helper' && item.event === 'host:cleanup-failed'), JSON.stringify(doc.staleExports.pendingCleanups))
    assert.ok(doc.problems.groups.some((group) => group.key === 'staleExports'))
    const text = runCli(['doctor'], { cwd: fx.project, env: fx.env, expectExit: 0 }).stdout
    assert.match(text, /cleanup failed|cleanup-failed/i)
    assert.match(text, /team-helper/)
  } finally {
    fs.chmodSync(skillsDir, 0o755)
  }
  // Once permissions allow the cleanup, the stale link is gone and the old
  // failure is resolved instead of permanently poisoning doctor --strict.
  runCli(['export', '--scope', 'project', '--tool', 'agents', '--write', '--json'], { cwd: fx.project, env: fx.env })
  assert.equal(fs.existsSync(fx.linkPath), false)
  const after = jsonOf(runCli(['doctor', '--json'], { cwd: fx.project, env: fx.env, expectExit: 0 }))
  assert.equal(after.staleExports.pendingCleanups.length, 0, JSON.stringify(after.staleExports.pendingCleanups))
  assert.equal(after.staleExports.revokedLinks.length, 0)
  assert.equal(after.staleExports.hostCacheWarning?.includes('stale export artifact'), false, String(after.staleExports.hostCacheWarning))
})
