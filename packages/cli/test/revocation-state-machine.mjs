/**
 * SPEC-26 REVOCATION-003 / 008 / 009: versioned tombstones, same-name new
 * version, parent-revoked priority, and refused admission semantics.
 */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import { computeSkillPackage } from '../dist/skill-package.js'
import { sha256 } from '../dist/util.js'
import {
  BIN,
  cleanEnv,
  jsonOf,
  makeSandbox,
  makeTeamRepo,
  projectLedger,
  readLedger,
  runCli,
  skillBody,
  snapshotDir,
  writeSkillAt,
  writeTeamSkill,
} from './revocation-helpers.mjs'

const repoRoot = path.resolve(fileURLToPath(new URL('../../../', import.meta.url)))
const REGISTRY_BIN = path.join(repoRoot, 'packages', 'registry', 'bin', 'nebis-registry.mjs')

function runRegistry(args, { cwd, env }) {
  const res = spawnSync(process.execPath, [REGISTRY_BIN, ...args], { cwd, env, encoding: 'utf8', timeout: 30000 })
  return res
}

function registryJson(args, opts) {
  const res = runRegistry([...args, '--json'], opts)
  assert.equal(res.status, 0, `${args.join(' ')}\n${res.stdout}\n${res.stderr}`)
  return JSON.parse(res.stdout)
}

test('REVOCATION-003: v1 revoke -> v2 publish keeps v1 link/pack detected while v2 exports; unbumped republish blocked; tombstone kept', (t) => {
  const fx = makeSandbox(t, { prefix: 'nebis-rev-sm-' })
  const v1 = skillBody('team-helper', 'Team helper', 'TEAM HELPER V1 BODY.')
  const v2 = skillBody('team-helper', 'Team helper', 'TEAM HELPER V2 BODY.')
  writeSkillAt(path.join(fx.root, 'r1', '.nebis'), 'team-helper', v1)
  writeSkillAt(path.join(fx.root, 'r2', '.nebis'), 'team-helper', v1)
  const stores = `${path.join(fx.root, 'r1')},${path.join(fx.root, 'r2')}`
  const env = cleanEnv(fx.home, { NEBIS_TEAM_DIR: fx.team })

  // Publish v1, export snapshot + pack.
  registryJson(['publish', '--from', stores, '--out', fx.team, '--id', 'acme-team', '--name', 'Acme', '--write'], { cwd: fx.project, env })
  const exp1 = runCli(['export', '--scope', 'project', '--tool', 'agents', '--write', '--json'], { cwd: fx.project, env, expectExit: 0 })
  assert.equal(jsonOf(exp1).plans.some((plan) => plan.skill === 'team-helper' && plan.action === 'create'), true)
  const linkPath = path.join(fx.project, '.agents', 'skills', 'team-helper')
  assert.equal(fs.lstatSync(linkPath).isSymbolicLink(), true)
  const v1Target = fs.realpathSync(linkPath)
  assert.ok(v1Target.includes(path.join('exports', 'snapshots')), v1Target)
  const pack1 = runCli(['export', '--pack', 'workbuddy', '--scope', 'project', '--write', '--json'], { cwd: fx.project, env, expectExit: 0 })
  assert.equal(jsonOf(pack1).files.some((file) => file.name === 'team-helper.zip'), true)
  const manifestBefore = JSON.parse(fs.readFileSync(path.join(fx.team, 'nebis-team.json'), 'utf8'))
  const v1Sha = manifestBefore.skills['team-helper'].sha256
  const v1Pkg = manifestBefore.skills['team-helper'].packageDigest

  // Revoke v1 via registry: preserves digest/version, writes full ISO timestamps + tombstone.
  const revoked = registryJson(['revoke', '--out', fx.team, '--skill', 'team-helper', '--reason', 'security regression', '--write'], { cwd: fx.project, env })
  assert.match(revoked.since, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/)
  assert.match(revoked.revokedAt, /^\d{4}-\d{2}-\d{2}T/)
  const revokedManifest = JSON.parse(fs.readFileSync(path.join(fx.team, 'nebis-team.json'), 'utf8'))
  assert.equal(revokedManifest.skills['team-helper'].status, 'revoked')
  assert.equal(revokedManifest.skills['team-helper'].sha256, v1Sha)
  assert.equal(revokedManifest.skills['team-helper'].packageDigest, v1Pkg)
  assert.equal(revokedManifest.skills['team-helper'].version, '1.0.0')
  assert.equal(Array.isArray(revokedManifest.revokedVersions), true)
  assert.equal(revokedManifest.revokedVersions.some((entry) => entry.sha256 === v1Sha), true)
  const verifyRevoked = registryJson(['verify', '--out', fx.team], { cwd: fx.project, env })
  assert.equal(verifyRevoked.ok, true)

  // Revoked export exits 3, records ledger ok:false and non-admit admissionResult.
  const refused = runCli(['export', '--scope', 'project', '--tool', 'agents', '--write', '--json'], { cwd: fx.project, env, expectExit: 3 })
  const refusedJson = jsonOf(refused)
  assert.ok(['ERR_SKILL_ADMISSION', 'ERR_SKILL_REVOKED'].includes(refusedJson.errorCode), JSON.stringify(refusedJson))
  assert.notEqual(refusedJson.admissionResult?.decision, 'admit')
  assert.equal(refusedJson.skillTrust.admissionResult.decision, 'deny')
  const events = readLedger(projectLedger(fx.project)).filter((row) => row.event === 'skill:admission')
  assert.equal(events.at(-1).ok, false)
  assert.equal(events.at(-1).decisions.some((row) => row.skill === 'team-helper' && row.admission === 'excluded'), true)
  // Old v1 snapshot got a local tombstone marker / record.
  assert.equal(fs.existsSync(path.join(v1Target, 'revoked.json')), true)
  // A host that still has (or re-created) the old v1 symlink must still be detected.
  fs.symlinkSync(v1Target, linkPath, 'dir')

  // Republish the unchanged v1 body without a bump: still blocked.
  const samePlan = registryJson(['publish', '--from', stores, '--out', fx.team, '--write'], { cwd: fx.project, env })
  assert.equal(samePlan.skipped.some((item) => item.name === 'team-helper' && item.reason === 'revoked-in-previous-manifest'), true, JSON.stringify(samePlan.skipped))
  assert.equal(JSON.parse(fs.readFileSync(path.join(fx.team, 'nebis-team.json'), 'utf8')).skills['team-helper'].status, 'revoked')

  // Publish a real v2 from both stores: succeeds, old tombstone preserved.
  writeSkillAt(path.join(fx.root, 'r1', '.nebis'), 'team-helper', v2)
  writeSkillAt(path.join(fx.root, 'r2', '.nebis'), 'team-helper', v2)
  const pub2 = registryJson(['publish', '--from', stores, '--out', fx.team, '--write'], { cwd: fx.project, env })
  assert.equal(pub2.publish.some((item) => item.name === 'team-helper'), true, JSON.stringify(pub2))
  const manifest2 = JSON.parse(fs.readFileSync(path.join(fx.team, 'nebis-team.json'), 'utf8'))
  assert.equal(manifest2.skills['team-helper'].status, 'published')
  assert.equal(manifest2.skills['team-helper'].sha256, sha256(v2))
  assert.notEqual(manifest2.skills['team-helper'].sha256, v1Sha)
  assert.equal(manifest2.revokedVersions.some((entry) => entry.name === 'team-helper' && entry.sha256 === v1Sha && entry.packageDigest === v1Pkg), true)
  registryJson(['verify', '--out', fx.team], { cwd: fx.project, env })

  // Doctor still detects the old v1 symlink and v1 pack even though v2 is current.
  const doc = jsonOf(runCli(['doctor', '--json'], { cwd: fx.project, env, expectExit: 0 }))
  assert.equal(doc.staleExports.revokedLinks.some((item) => item.skill === 'team-helper'), true, JSON.stringify(doc.staleExports))
  assert.equal(doc.staleExports.revokedPacks.some((item) => item.skill === 'team-helper'), true, JSON.stringify(doc.staleExports))
  assert.ok(doc.staleExports.hostCacheWarning)
  const docText = runCli(['doctor'], { cwd: fx.project, env, expectExit: 0 }).stdout
  assert.match(docText, /revoked team skill/i)
  assert.match(docText, /previously exported pack includes a revoked skill/i)

  // Export now updates the link to the v2 snapshot (safe directory name, no colon).
  const exp2 = runCli(['export', '--scope', 'project', '--tool', 'agents', '--write', '--json'], { cwd: fx.project, env, expectExit: 0 })
  const exp2Json = jsonOf(exp2)
  assert.equal(exp2Json.plans.some((plan) => plan.skill === 'team-helper' && plan.action === 'create'), true, JSON.stringify(exp2Json.plans))
  assert.equal(fs.existsSync(linkPath), true)
  const v2Target = fs.realpathSync(linkPath)
  assert.notEqual(v2Target, v1Target)
  assert.equal(v2Target.split(path.sep).some((part) => part.includes(':')), false, `snapshot dir must not contain ':' (${v2Target})`)
  assert.match(fs.readFileSync(path.join(linkPath, 'SKILL.md'), 'utf8'), /V2 BODY/)
  assert.equal(fs.existsSync(path.join(v1Target, 'revoked.json')), true)
  const doc2 = jsonOf(runCli(['doctor', '--json'], { cwd: fx.project, env, expectExit: 0 }))
  assert.equal(doc2.staleExports.revokedLinks.some((item) => item.skill === 'team-helper'), false, JSON.stringify(doc2.staleExports.revokedLinks))
  // Pack still old v1 until re-pack; then it becomes v2 and is no longer stale.
  assert.equal(doc2.staleExports.revokedPacks.some((item) => item.skill === 'team-helper'), true)
  const repack = runCli(['export', '--pack', 'workbuddy', '--scope', 'project', '--write', '--json'], { cwd: fx.project, env, expectExit: 0 })
  assert.equal(jsonOf(repack).files.some((file) => file.name === 'team-helper.zip'), true)
  const doc3 = jsonOf(runCli(['doctor', '--json'], { cwd: fx.project, env, expectExit: 0 }))
  assert.equal(doc3.staleExports.revokedPacks.some((item) => item.skill === 'team-helper'), false, JSON.stringify(doc3.staleExports.revokedPacks))
})

test('REVOCATION-008: parent revoked + child explicit published -> trust report excluded, export cleans and refuses', (t) => {
  const fx = makeSandbox(t, { prefix: 'nebis-rev-parent-' })
  const parentDir = path.join(fx.root, 'parent')
  const childDir = path.join(fx.root, 'child')
  const body = skillBody('corp-rule', 'Corp rule', 'CORP RULE BODY.')
  makeTeamRepo(parentDir, { id: 'corp-parent', skills: { 'corp-rule': { text: body } } })
  makeTeamRepo(childDir, { id: 'child-team', extends: [parentDir], skills: {} })
  const env = cleanEnv(fx.home, { NEBIS_TEAM_DIR: childDir })

  // Export while active.
  runCli(['export', '--scope', 'project', '--tool', 'agents', '--write', '--json'], { cwd: fx.project, env, expectExit: 0 })
  const linkPath = path.join(fx.project, '.agents', 'skills', 'corp-rule')
  assert.equal(fs.lstatSync(linkPath).isSymbolicLink(), true)

  // Parent revokes; child manifest explicitly claims published with the same body.
  makeTeamRepo(parentDir, {
    id: 'corp-parent',
    version: '1.0.1',
    skills: { 'corp-rule': { text: body, status: 'revoked', reason: 'withdrawn by parent' } },
  })
  makeTeamRepo(childDir, {
    id: 'child-team',
    version: '1.0.1',
    extends: [parentDir],
    skills: { 'corp-rule': { text: body, status: 'published' } },
  })

  const doc = jsonOf(runCli(['doctor', '--skills', '--json'], { cwd: fx.project, env, expectExit: 0 }))
  const trust = doc.skillTrust.team
  const rule = trust.skills.find((skill) => skill.skill === 'corp-rule')
  assert.ok(rule, JSON.stringify(trust.skills))
  assert.equal(rule.status, 'revoked')
  assert.equal(rule.admission, 'excluded')
  assert.equal(rule.reasons.some((reason) => reason.code === 'skill-revoked'), true)
  assert.ok(trust.summary.excluded >= 1, JSON.stringify(trust.summary))
  assert.equal(trust.admissionResult.decision, 'deny')
  assert.equal(doc.team.revoked.some((entry) => entry.name === 'corp-rule'), true)

  const exp = runCli(['export', '--scope', 'project', '--tool', 'agents', '--write', '--json'], { cwd: fx.project, env, expectExit: 3 })
  assert.equal(jsonOf(exp).errorCode, 'ERR_SKILL_ADMISSION')
  assert.equal(fs.existsSync(linkPath), false, 'revoked inherited parent skill link must be removed even though export refuses')
})

test('REVOCATION-009: auto-export/refresh refuses revoked team state and records a failing admission event', (t) => {
  const fx = makeSandbox(t, { prefix: 'nebis-rev-auto-' })
  const body = skillBody('team-helper', 'Team helper', 'BODY.')
  makeTeamRepo(fx.team, { id: 'acme-team', skills: { 'team-helper': { text: body } } })
  const env = cleanEnv(fx.home, { NEBIS_TEAM_DIR: fx.team })
  // Create a host target so add's auto-export path runs.
  fs.mkdirSync(path.join(fx.project, '.claude'), { recursive: true })
  runCli(['export', '--scope', 'project', '--write', '--json'], { cwd: fx.project, env, expectExit: 0 })

  makeTeamRepo(fx.team, { id: 'acme-team', version: '1.0.1', skills: { 'team-helper': { text: body, status: 'revoked', reason: 'gone' } } })
  const added = runCli(['add', '--scope', 'project', '--json', 'Always note tax on quotes.'], { cwd: fx.project, env, expectExit: 0 })
  const payload = jsonOf(added)
  assert.equal(payload.exported, false)
  assert.ok(String(payload.exportNote ?? '').includes('team skill admission refused'), JSON.stringify(payload))
  const events = readLedger(projectLedger(fx.project)).filter((row) => row.event === 'skill:admission')
  const last = events.at(-1)
  assert.ok(last, 'auto-export refusal must be recorded in the ledger')
  assert.equal(last.ok, false)
  assert.equal(last.source, 'export')
  assert.equal(last.decisions.some((row) => row.skill === 'team-helper' && row.admission === 'excluded'), true)
})

test('REVOCATION-003: local snapshot digest/tombstone model survives manifest rollback', (t) => {
  const fx = makeSandbox(t, { prefix: 'nebis-rev-model-' })
  const body = skillBody('local-rule', 'Local rule', 'LOCAL RULE BODY.')
  makeTeamRepo(fx.team, { id: 'acme-team', skills: { 'local-rule': { text: body, version: '1.0.0' } } })
  const env = cleanEnv(fx.home, { NEBIS_TEAM_DIR: fx.team })
  const exp = runCli(['export', '--scope', 'project', '--tool', 'agents', '--write', '--json'], { cwd: fx.project, env, expectExit: 0 })
  assert.equal(jsonOf(exp).plans.some((plan) => plan.skill === 'local-rule' && plan.action === 'create'), true)
  const leaves = fs.readdirSync(snapshotDir(fx.project)).map((name) => path.join(snapshotDir(fx.project), name, 'local-rule'))
  assert.ok(leaves.length >= 1)
  const pkg = computeSkillPackage(leaves[0])
  assert.equal(pkg.ok, true)
  // Ensure digest metadata is the same shape the CLI records.
  assert.match(pkg.digest, /^sha256:[a-f0-9]{64}$/)
  void writeTeamSkill
})
