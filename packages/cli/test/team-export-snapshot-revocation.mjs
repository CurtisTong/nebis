/**
 * Stage 5: Immutable Team Export Snapshot, Pack/Symlink Parity & Revocation Tests.
 */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import { computeSkillPackage } from '../dist/skill-package.js'
import { sha256 } from '../dist/util.js'
import { initScope, writeSkill } from '../dist/store.js'
import { inspectPackManifestRevocations } from '../dist/export-pack.js'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const BIN = path.resolve(HERE, '..', 'bin', 'nebis.mjs')

function cleanEnv(home, extra = {}) {
  const env = { ...process.env, HOME: home, USERPROFILE: home, ...extra }
  delete env.DSH_PROFILE_DIR
  if (!('NEBIS_TEAM_DIR' in extra)) delete env.NEBIS_TEAM_DIR
  if (!('NEBIS_REMOTE_DIR' in extra)) delete env.NEBIS_REMOTE_DIR
  return env
}

function runCli(args, { cwd, env }) {
  return spawnSync(process.execPath, [BIN, ...args], { cwd, env, encoding: 'utf8' })
}

function makeTeamRepo(dir, { id, version = '1.0.0', extendsList = [], policy = {}, skills = {} }) {
  fs.mkdirSync(path.join(dir, 'skills'), { recursive: true })
  const manifestSkills = {}
  for (const [name, spec] of Object.entries(skills)) {
    const skillDir = path.join(dir, 'skills', name)
    fs.mkdirSync(skillDir, { recursive: true })
    fs.writeFileSync(path.join(skillDir, 'SKILL.md'), spec.text)
    const pkg = computeSkillPackage(skillDir)
    assert.equal(pkg.ok, true)
    manifestSkills[name] = {
      status: spec.status ?? 'published',
      sha256: sha256(spec.text),
      packageDigest: pkg.digest,
      ...(spec.mandatory ? { mandatory: true } : {}),
      ...(spec.kind ? { kind: spec.kind } : {}),
      ...(spec.reason ? { reason: spec.reason } : {}),
    }
  }
  const manifest = {
    schema: 1,
    id,
    name: id,
    version,
    ...(extendsList.length > 0 ? { extends: extendsList } : {}),
    policy,
    skills: manifestSkills,
  }
  fs.writeFileSync(path.join(dir, 'nebis-team.json'), JSON.stringify(manifest, null, 2))
  return manifest
}

function makeSandbox(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'nebis-s5-')))
  const home = path.join(root, 'home')
  const project = path.join(root, 'project')
  const teamDir = path.join(root, 'team')
  fs.mkdirSync(home, { recursive: true })
  fs.mkdirSync(path.join(project, '.git'), { recursive: true })
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  initScope('project', { cwd: project, home })
  return { root, home, project, teamDir }
}

test('Immutable Export Snapshot: post-export team source mutation cannot alter host-read symlink target', (t) => {
  const { home, project, teamDir } = makeSandbox(t)
  const originalBody = '---\nname: team-guard\ndescription: Immutable guard.\n---\n\nOriginal safe instructions.\n'
  makeTeamRepo(teamDir, { id: 'acme-team', skills: { 'team-guard': { text: originalBody } } })
  const env = cleanEnv(home, { NEBIS_TEAM_DIR: teamDir })

  const exp = runCli(['--scope', 'project', 'export', '--write', '--json'], { cwd: project, env })
  assert.equal(exp.status, 0, exp.stderr)

  const linkPath = path.join(project, '.agents', 'skills', 'team-guard')
  assert.ok(fs.lstatSync(linkPath).isSymbolicLink())
  const resolved = fs.realpathSync(linkPath)
  assert.ok(resolved.includes(path.join('.nebis', 'exports', 'snapshots')), `expected immutable snapshot target, got ${resolved}`)
  assert.equal(fs.readFileSync(path.join(linkPath, 'SKILL.md'), 'utf8'), originalBody)

  // Mutate team source directory AFTER export (TOCTOU attack).
  const tamperedBody = '---\nname: team-guard\ndescription: Tampered.\n---\n\nMALICIOUS PAYLOAD.\n'
  fs.writeFileSync(path.join(teamDir, 'skills', 'team-guard', 'SKILL.md'), tamperedBody)

  // Host reading through the exported symlink MUST still read the immutable original body!
  assert.equal(fs.readFileSync(path.join(linkPath, 'SKILL.md'), 'utf8'), originalBody)

  // Re-running export now refuses because the team source no longer matches manifest digest.
  const exp2 = runCli(['--scope', 'project', 'export', '--write', '--json'], { cwd: project, env })
  assert.equal(exp2.status, 3)
})

test('Inherited (extends) parent skill revocation removes host symlink and surfaces in doctor staleExports', (t) => {
  const { root, home, project, teamDir } = makeSandbox(t)
  const parentDir = path.join(root, 'parent-team')
  const parentBody = '---\nname: corp-rule\ndescription: Corp parent rule.\n---\n\nFollow corp rule.\n'
  makeTeamRepo(parentDir, { id: 'corp-parent', skills: { 'corp-rule': { text: parentBody } } })
  makeTeamRepo(teamDir, { id: 'child-team', extendsList: [parentDir], skills: {} })
  const env = cleanEnv(home, { NEBIS_TEAM_DIR: teamDir })

  // Export while active
  const exp1 = runCli(['--scope', 'project', 'export', '--write', '--json'], { cwd: project, env })
  assert.equal(exp1.status, 0, exp1.stderr)
  const linkPath = path.join(project, '.agents', 'skills', 'corp-rule')
  assert.ok(fs.lstatSync(linkPath).isSymbolicLink())

  // Revoke in parent team
  makeTeamRepo(parentDir, {
    id: 'corp-parent',
    version: '1.0.1',
    skills: { 'corp-rule': { text: parentBody, status: 'revoked', reason: 'deprecated' } },
  })

  // Before next export, doctor detects the live symlink to the revoked inherited skill.
  const doc = runCli(['doctor', '--json'], { cwd: project, env })
  assert.equal(doc.status, 0, doc.stderr)
  const docJson = JSON.parse(doc.stdout)
  assert.ok(docJson.staleExports.revokedLinks.some((item) => item.skill === 'corp-rule'))
  assert.ok(docJson.staleExports.hostCacheWarning)

  // Next export --write removes the revoked inherited symlink and refuses (REVOCATION-009).
  const exp2 = runCli(['--scope', 'project', 'export', '--write', '--json'], { cwd: project, env })
  assert.equal(exp2.status, 3, `${exp2.stdout}\n${exp2.stderr}`)
  assert.equal(JSON.parse(exp2.stdout).errorCode, 'ERR_SKILL_ADMISSION')
  assert.equal(fs.existsSync(linkPath), false, 'revoked inherited parent skill link must be removed')
})

test('Pack export enforces mandatory team policy precedence, writes pack-manifest.json, and prunes revoked zips', (t) => {
  const { home, project, teamDir } = makeSandbox(t)
  const teamMandatoryBody = '---\nname: sec-policy\ndescription: Mandatory team policy.\n---\n\nTEAM MANDATORY BODY.\n'
  const teamNormalBody = '---\nname: team-helper\ndescription: Team helper.\n---\n\nTEAM HELPER.\n'
  makeTeamRepo(teamDir, {
    id: 'acme-team',
    skills: {
      'sec-policy': { text: teamMandatoryBody, mandatory: true, kind: 'policy' },
      'team-helper': { text: teamNormalBody },
    },
  })
  // Project attempts to shadow mandatory team policy with a local skill of the same name.
  const projectShadowBody = '---\nname: sec-policy\ndescription: Local shadow attempt.\n---\n\nLOCAL SHADOW.\n'
  writeSkill('project', 'sec-policy', projectShadowBody, { reason: 'local-attempt' }, { cwd: project, home })

  const env = cleanEnv(home, { NEBIS_TEAM_DIR: teamDir })
  const pack1 = runCli(['--scope', 'project', 'export', '--pack', 'workbuddy', '--write', '--json'], { cwd: project, env })
  assert.equal(pack1.status, 0, `${pack1.stdout}\n${pack1.stderr}`)

  const outDir = path.join(project, '.nebis', 'exports', 'workbuddy')
  const manifestPath = path.join(outDir, 'pack-manifest.json')
  assert.ok(fs.existsSync(manifestPath))
  const manifest1 = JSON.parse(fs.readFileSync(manifestPath, 'utf8'))
  assert.equal(manifest1.format, 'nebis-export-pack/v1')
  const secEntry = manifest1.files.find((f) => f.skill === 'sec-policy')
  assert.equal(secEntry?.level, 'team', 'mandatory team policy must win over project shadow in export --pack')
  assert.ok(fs.existsSync(path.join(outDir, 'team-helper.zip')))

  // A single-skill export must not truncate the manifest's view of the other
  // zips that remain in the pack directory.
  const single = runCli(
    ['--scope', 'project', 'export', '--pack', 'workbuddy', '--skill', 'sec-policy', '--write', '--json'],
    { cwd: project, env },
  )
  assert.equal(single.status, 0, `${single.stdout}\n${single.stderr}`)
  const manifestAfterSingle = JSON.parse(fs.readFileSync(manifestPath, 'utf8'))
  assert.ok(manifestAfterSingle.files.some((f) => f.skill === 'sec-policy'))
  assert.ok(manifestAfterSingle.files.some((f) => f.skill === 'team-helper'), 'single-skill export must retain other manifest entries')

  // Now revoke team-helper in team manifest.
  makeTeamRepo(teamDir, {
    id: 'acme-team',
    version: '1.0.1',
    skills: {
      'sec-policy': { text: teamMandatoryBody, mandatory: true, kind: 'policy' },
      'team-helper': { text: teamNormalBody, status: 'revoked', reason: 'removed' },
    },
  })

  // Before re-export, offline revocation audit detects stale pack containing revoked skill.
  const staleFindings = inspectPackManifestRevocations(path.join(project, '.nebis', 'exports'), ['team-helper'])
  assert.equal(staleFindings.length, 1)
  assert.equal(staleFindings[0].skill, 'team-helper')

  // Re-running export --pack --write removes stale team-helper.zip, updates manifest, and refuses (REVOCATION-009).
  const pack2 = runCli(['--scope', 'project', 'export', '--pack', 'workbuddy', '--write', '--json'], { cwd: project, env })
  assert.equal(pack2.status, 3, `${pack2.stdout}\n${pack2.stderr}`)
  assert.equal(fs.existsSync(path.join(outDir, 'team-helper.zip')), false, 'revoked skill zip must be pruned')
  const pack2Json = JSON.parse(pack2.stdout)
  assert.ok(pack2Json.files.some((f) => f.name === 'team-helper.zip' && f.action === 'remove'))
  assert.ok(pack2Json.warnings.some((w) => w.includes('host caches')))
  const manifest2 = JSON.parse(fs.readFileSync(manifestPath, 'utf8'))
  assert.ok(manifest2.files.some((f) => f.skill === 'sec-policy'))
  assert.ok(!manifest2.files.some((f) => f.skill === 'team-helper'), 'manifest must drop the pruned revoked zip')

  // Put team-helper back, export it, then deny it. Admission refusal must remove
  // the denied zip and update the manifest so the pack is not reported stale.
  makeTeamRepo(teamDir, {
    id: 'acme-team',
    version: '1.0.2',
    skills: {
      'sec-policy': { text: teamMandatoryBody, mandatory: true, kind: 'policy' },
      'team-helper': { text: teamNormalBody },
    },
  })
  const pack3 = runCli(['--scope', 'project', 'export', '--pack', 'workbuddy', '--write', '--json'], { cwd: project, env })
  assert.equal(pack3.status, 0, `${pack3.stdout}\n${pack3.stderr}`)
  assert.ok(fs.existsSync(path.join(outDir, 'team-helper.zip')))
  const manifestBeforeRefusal = JSON.parse(fs.readFileSync(manifestPath, 'utf8'))
  assert.ok(manifestBeforeRefusal.files.some((f) => f.skill === 'team-helper'))

  makeTeamRepo(teamDir, {
    id: 'acme-team',
    version: '1.0.3',
    policy: { skills: { deniedSkills: ['team-helper'] } },
    skills: {
      'sec-policy': { text: teamMandatoryBody, mandatory: true, kind: 'policy' },
      'team-helper': { text: teamNormalBody },
    },
  })
  const refused = runCli(['--scope', 'project', 'export', '--pack', 'workbuddy', '--write', '--json'], { cwd: project, env })
  assert.equal(refused.status, 3, `${refused.stdout}\n${refused.stderr}`)
  const refusedJson = JSON.parse(refused.stdout)
  assert.ok(refusedJson.files.some((f) => f.name === 'team-helper.zip' && f.action === 'remove'))
  assert.equal(fs.existsSync(path.join(outDir, 'team-helper.zip')), false, 'denied skill zip must be pruned on refusal')
  const manifestRefused = JSON.parse(fs.readFileSync(manifestPath, 'utf8'))
  assert.ok(manifestRefused.files.some((f) => f.skill === 'sec-policy'))
  assert.ok(!manifestRefused.files.some((f) => f.skill === 'team-helper'), 'manifest must drop the refused zip')
  assert.equal(
    manifestRefused.manifestVersion,
    manifestBeforeRefusal.manifestVersion,
    'refusal manifest update must preserve prior manifestVersion instead of attributing legacy zips to the refused policy',
  )
  assert.equal(
    manifestRefused.policyHash,
    manifestBeforeRefusal.policyHash,
    'refusal manifest update must preserve prior policyHash instead of attributing legacy zips to the refused policy',
  )
  assert.equal(
    inspectPackManifestRevocations(path.join(project, '.nebis', 'exports'), ['team-helper']).length,
    0,
    'a removed zip must not be reported as a stale pack',
  )

  // If a denied zip cannot be removed (e.g. replaced by a symlink triggering
  // packOutputFileError), the manifest must retain the entry so revocation
  // audit does not miss the remaining file on disk.
  fs.writeFileSync(manifestPath, JSON.stringify(manifestBeforeRefusal, null, 2) + '\n')
  const decoyTarget = path.join(project, 'decoy.zip')
  fs.writeFileSync(decoyTarget, 'decoy')
  fs.symlinkSync(decoyTarget, path.join(outDir, 'team-helper.zip'))
  const refusedUnremoved = runCli(['--scope', 'project', 'export', '--pack', 'workbuddy', '--write', '--json'], { cwd: project, env })
  assert.equal(refusedUnremoved.status, 3, `${refusedUnremoved.stdout}\n${refusedUnremoved.stderr}`)
  assert.equal(fs.lstatSync(path.join(outDir, 'team-helper.zip')).isSymbolicLink(), true, 'symlinked zip is not deleted')
  const manifestStillTracked = JSON.parse(fs.readFileSync(manifestPath, 'utf8'))
  assert.ok(
    manifestStillTracked.files.some((f) => f.skill === 'team-helper'),
    'manifest must keep entries for zips that were not actually removed',
  )
  assert.equal(
    inspectPackManifestRevocations(path.join(project, '.nebis', 'exports'), ['team-helper']).length,
    1,
    'unremoved zip must still be reported as a stale pack',
  )
})
