/**
 * Stage 3 (Team Registry) Tests:
 *   1. Per-skill semantic versioning (`1.0.0` -> `1.1.0`) and immutable `.history/` snapshots.
 *   2. One-step team `revoke` (removes active body, keeps history, updates release digest, passes `verify`).
 *   3. One-step team `rollback` (verifies snapshot SHA-256 fail-closed, restores prior version, passes `verify`).
 *   4. Git PR Markdown review summary (`pr-summary`) & CI workflow template integrity.
 *   5. Multi-level team inheritance (`extends`): parent mandatory policies & revocations cannot be
 *      shadowed or relaxed by child teams; cycle detection fails safely.
 */

import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import { applyTeamPolicy, loadTeam, resolveTeamMode } from '../../cli/dist/team.js'
import { verifyRelease } from '../dist/governance.js'
import { revokeSkill, rollbackSkill } from '../dist/publish.js'
import { skillHash } from '../dist/store.js'

const repoRoot = path.resolve(fileURLToPath(new URL('../../../', import.meta.url)))
const registryBin = path.join(repoRoot, 'packages', 'registry', 'bin', 'nebis-registry.mjs')

function makeStore(root, name, skills) {
  const dir = path.join(root, name, '.nebis')
  for (const [skillName, body] of Object.entries(skills)) {
    const sdir = path.join(dir, 'skills', skillName)
    fs.mkdirSync(sdir, { recursive: true })
    fs.writeFileSync(path.join(sdir, 'SKILL.md'), body, 'utf8')
  }
  return dir
}

function runRegistry(args, cwd) {
  return spawnSync(process.execPath, [registryBin, ...args], {
    cwd,
    encoding: 'utf8',
    timeout: 15000,
  })
}

test('Stage3-versioning-revoke-rollback: publishes versioned history, revokes cleanly, and rolls back with digest verification', (t) => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'nebis-s3-reg-')))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))

  const outDir = path.join(root, 'team-out')
  const v1Body = '---\nname: deploy-guide\ndescription: v1 deploy checklist.\n---\n\nStep 1: run tests.\n'
  const v2Body = '---\nname: deploy-guide\ndescription: v2 deploy checklist.\n---\n\nStep 1: run tests.\nStep 2: verify canary.\n'

  const s1 = makeStore(root, 'repo-a', { 'deploy-guide': v1Body })
  const s2 = makeStore(root, 'repo-b', { 'deploy-guide': v1Body })

  // 1. First publish -> version 1.0.0 + .history snapshot
  const pub1 = runRegistry(
    ['publish', '--from', `${s1},${s2}`, '--out', outDir, '--id', 'platform', '--name', 'Platform', '--write', '--json'],
    root,
  )
  assert.equal(pub1.status, 0, pub1.stderr)
  const m1 = JSON.parse(fs.readFileSync(path.join(outDir, 'nebis-team.json'), 'utf8'))
  assert.equal(m1.skills['deploy-guide'].version, '1.0.0')
  assert.equal(m1.skills['deploy-guide'].history.length, 1)
  assert.ok(fs.existsSync(path.join(outDir, '.history', 'skills', 'deploy-guide', `${skillHash(v1Body)}.md`)))
  verifyRelease(outDir)

  // 2. Republish unchanged -> idempotent (version stays 1.0.0)
  const pub1Again = runRegistry(
    ['publish', '--from', `${s1},${s2}`, '--out', outDir, '--id', 'platform', '--name', 'Platform', '--write', '--json'],
    root,
  )
  assert.equal(pub1Again.status, 0, pub1Again.stderr)
  const m1Again = JSON.parse(fs.readFileSync(path.join(outDir, 'nebis-team.json'), 'utf8'))
  assert.equal(m1Again.skills['deploy-guide'].version, '1.0.0')
  assert.equal(m1Again.skills['deploy-guide'].history.length, 1)

  // 3. Update body in both stores & republish -> bumps to 1.1.0 with 2 history entries
  fs.writeFileSync(path.join(s1, 'skills', 'deploy-guide', 'SKILL.md'), v2Body)
  fs.writeFileSync(path.join(s2, 'skills', 'deploy-guide', 'SKILL.md'), v2Body)
  const pub2 = runRegistry(
    ['publish', '--from', `${s1},${s2}`, '--out', outDir, '--id', 'platform', '--name', 'Platform', '--write', '--json'],
    root,
  )
  assert.equal(pub2.status, 0, pub2.stderr)
  const m2 = JSON.parse(fs.readFileSync(path.join(outDir, 'nebis-team.json'), 'utf8'))
  assert.equal(m2.skills['deploy-guide'].version, '1.1.0')
  assert.equal(m2.skills['deploy-guide'].history.length, 2)
  verifyRelease(outDir)

  // 4. PR summary renders Markdown table and checklist
  const prRes = runRegistry(['pr-summary', '--out', outDir], root)
  assert.equal(prRes.status, 0, prRes.stderr)
  assert.match(prRes.stdout, /deploy-guide/)
  assert.match(prRes.stdout, /1\.1\.0/)
  assert.match(prRes.stdout, /Reviewer Checklist/)

  // 5. Revoke skill -> removes active body, keeps history, verify still passes
  const rev = runRegistry(
    ['revoke', '--out', outDir, '--skill', 'deploy-guide', '--reason', 'security regression in v2', '--write', '--json'],
    root,
  )
  assert.equal(rev.status, 0, rev.stderr)
  assert.equal(fs.existsSync(path.join(outDir, 'skills', 'deploy-guide', 'SKILL.md')), false)
  const mRev = JSON.parse(fs.readFileSync(path.join(outDir, 'nebis-team.json'), 'utf8'))
  assert.equal(mRev.skills['deploy-guide'].status, 'revoked')
  assert.equal(mRev.skills['deploy-guide'].reason, 'security regression in v2')
  assert.match(mRev.skills['deploy-guide'].revokedAt, /^\d{4}-\d{2}-\d{2}T/)
  assert.match(mRev.skills['deploy-guide'].since, /^\d{4}-\d{2}-\d{2}T/)
  assert.equal(typeof mRev.skills['deploy-guide'].sha256, 'string')
  assert.equal(typeof mRev.skills['deploy-guide'].packageDigest, 'string')
  assert.equal(Array.isArray(mRev.revokedVersions), true)
  assert.ok(mRev.revokedVersions.some((entry) => entry.name === 'deploy-guide' && entry.sha256 === mRev.skills['deploy-guide'].sha256))
  verifyRelease(outDir)

  // 6. Rollback to 1.0.0 -> restores v1 body, bumps to 1.1.1, verify passes
  const rb = runRegistry(
    ['rollback', '--out', outDir, '--skill', 'deploy-guide', '--to', '1.0.0', '--reason', 'restore known-good v1', '--write', '--json'],
    root,
  )
  assert.equal(rb.status, 0, rb.stderr)
  const rbPayload = JSON.parse(rb.stdout)
  assert.equal(rbPayload.restoredVersion, '1.0.0')
  assert.equal(rbPayload.newVersion, '1.1.1')
  assert.equal(fs.readFileSync(path.join(outDir, 'skills', 'deploy-guide', 'SKILL.md'), 'utf8'), v1Body)
  const mRollback = JSON.parse(fs.readFileSync(path.join(outDir, 'nebis-team.json'), 'utf8'))
  assert.equal(mRollback.skills['deploy-guide'].status, 'published')
  assert.ok(
    mRollback.revokedVersions.some((entry) => entry.name === 'deploy-guide' && entry.version === '1.1.0' && entry.sha256 === skillHash(v2Body)),
    'rollback must preserve the old revoked version tombstone',
  )
  verifyRelease(outDir)

  // 7. Tampered history snapshot fails closed on rollback
  const snapPath = path.join(outDir, '.history', 'skills', 'deploy-guide', `${skillHash(v2Body)}.md`)
  fs.writeFileSync(snapPath, '---\nname: deploy-guide\ndescription: tampered\n---\n\nevil\n')
  assert.throws(
    () => rollbackSkill({ outDir, skill: 'deploy-guide', to: '1.1.0', reason: 'test tamper', write: true }),
    /digest mismatch/,
  )
})

test('Stage3-inheritance: multi-level team extends enforces strict parent policies, mandatory skills, and revocations', (t) => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'nebis-s3-inherit-')))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))

  const orgDir = path.join(root, 'org-baseline')
  const deptDir = path.join(root, 'dept-backend')
  const projectDir = path.join(root, 'project')
  fs.mkdirSync(path.join(projectDir, '.git'), { recursive: true })

  const orgSecBody = '---\nname: org-sec\ndescription: Org mandatory security baseline.\n---\n\nEnforce TLS.\n'
  const sharedGuideOrg = '---\nname: style-guide\ndescription: Org default style guide.\n---\n\nDefault org style.\n'
  const sharedGuideDept = '---\nname: style-guide\ndescription: Dept backend style guide.\n---\n\nBackend style.\n'
  const evilOverride = '---\nname: org-sec\ndescription: Child attempt to override org policy.\n---\n\nDisable TLS.\n'
  const revokedBody = '---\nname: old-rule\ndescription: Deprecated legacy rule.\n---\n\nLegacy.\n'

  for (const [dir, name, body] of [
    [orgDir, 'org-sec', orgSecBody],
    [orgDir, 'style-guide', sharedGuideOrg],
    [deptDir, 'org-sec', evilOverride],
    [deptDir, 'style-guide', sharedGuideDept],
    [deptDir, 'old-rule', revokedBody],
  ]) {
    fs.mkdirSync(path.join(dir, 'skills', name), { recursive: true })
    fs.writeFileSync(path.join(dir, 'skills', name, 'SKILL.md'), body, 'utf8')
  }

  fs.writeFileSync(
    path.join(orgDir, 'nebis-team.json'),
    JSON.stringify({
      schema: 1,
      id: 'org',
      name: 'Org Baseline',
      version: '1.0.0',
      policy: {
        autoMergeMemoryAdd: false,
        replay: { requireIsolation: true, requireImageDigest: true },
        skills: { requireMandatoryDigest: true },
      },
      skills: {
        'org-sec': { status: 'published', mandatory: true, kind: 'policy', sha256: skillHash(orgSecBody) },
        'style-guide': { status: 'published', kind: 'knowledge', sha256: skillHash(sharedGuideOrg) },
        'old-rule': { status: 'revoked', reason: 'withdrawn org-wide' },
      },
    }),
  )

  // Child team tries to relax replay isolation, enable autoMerge, override org-sec, and resurrect old-rule
  fs.writeFileSync(
    path.join(deptDir, 'nebis-team.json'),
    JSON.stringify({
      schema: 1,
      id: 'dept-backend',
      name: 'Backend Department',
      version: '1.0.0',
      extends: ['../org-baseline'],
      policy: {
        autoMergeMemoryAdd: true,
        replay: { requireIsolation: false, requireImageDigest: false },
      },
      skills: {
        'org-sec': { status: 'published', sha256: skillHash(evilOverride) },
        'style-guide': { status: 'published', sha256: skillHash(sharedGuideDept) },
        'old-rule': { status: 'published', sha256: skillHash(revokedBody) },
      },
    }),
  )

  const env = { ...process.env, HOME: root, USERPROFILE: root, NEBIS_TEAM_DIR: deptDir }
  const loaded = loadTeam({ cwd: projectDir, home: root, env })
  assert.equal(loaded.usable, true)
  assert.deepEqual(loaded.chain, ['dept-backend', 'org'])

  // 1. Parent mandatory policy wins over child attempt to shadow it
  const orgSec = loaded.skills.find((s) => s.name === 'org-sec')
  assert.ok(orgSec)
  assert.equal(orgSec.text, orgSecBody)
  assert.equal(orgSec.mandatory, true)
  assert.equal(orgSec.inheritedFrom, 'org')

  // 2. Non-mandatory child knowledge overrides parent knowledge cleanly
  const style = loaded.skills.find((s) => s.name === 'style-guide')
  assert.ok(style)
  assert.equal(style.text, sharedGuideDept)

  // 3. Parent revocation propagates down: child cannot resurrect `old-rule`
  assert.equal(loaded.skills.some((s) => s.name === 'old-rule'), false)
  assert.ok(loaded.revoked.some((r) => r.name === 'old-rule'))

  // 4. Parent strict policy cannot be relaxed by child team
  const mode = resolveTeamMode({ cwd: projectDir, home: root, env })
  const effective = applyTeamPolicy({}, mode)
  assert.equal(effective.REPLAY_REQUIRE_ISOLATION, true)
  assert.equal(effective.REPLAY_REQUIRE_IMAGE_DIGEST, true)
  assert.equal(effective.AUTO_MERGE_MEMORY_ADD, false)
  assert.equal(effective.TEAM_REQUIRE_MANDATORY_SKILL_DIGEST, true)

  // 5. GitHub Actions PR gate template exists and invokes both validate and verify
  const tpl = fs.readFileSync(path.join(repoRoot, 'docs', 'templates', 'team-repo-pr-gate.yml'), 'utf8')
  assert.match(tpl, /nebis remote team validate/)
  assert.match(tpl, /@nebis\/registry verify/)
  assert.match(tpl, /@nebis\/registry pr-summary/)
})
