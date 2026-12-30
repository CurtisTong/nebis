/**
 * POLICY-009: content-version TOCTOU.
 *
 * The preflight diagnoses the content snapshot loaded with the team, records
 * its digest, and refuses with `team-content-changed` when the files on disk
 * changed after that snapshot. The write path re-checks the same digest.
 */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import { loadConfig } from '../dist/cli-core.js'
import { applyExport } from '../dist/export.js'
import { preflightTeamHostExport, teamSkillContentDrift } from '../dist/skill-admission.js'
import { teamForConfig } from '../dist/team.js'
import { teamPolicyHash } from '../dist/team-policy.js'
import { sha256 } from '../dist/util.js'

const cli = path.resolve(fileURLToPath(new URL('../bin/nebis.mjs', import.meta.url)))

function cleanEnv(extra = {}) {
  const env = { ...process.env, ...extra }
  for (const key of ['DSH_PROFILE_DIR', 'NEBIS_TEAM_DIR', 'NEBIS_REMOTE_DIR', 'NEBIS_REMOTE_PROVIDER']) {
    if (!(key in extra)) delete env[key]
  }
  return env
}

function skillBody(tail) {
  return `---\nname: snap\ndescription: snapshot workflow\n---\n\n${tail}\n`
}

function makeSandbox(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'nebis-policy-toctou-')))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const home = path.join(root, 'home')
  const project = path.join(root, 'project')
  const team = path.join(root, 'team')
  fs.mkdirSync(home, { recursive: true })
  fs.mkdirSync(path.join(project, '.git'), { recursive: true })
  fs.mkdirSync(path.join(team, 'skills', 'snap'), { recursive: true })
  const v1 = skillBody('Follow version one.')
  const v2 = skillBody('Follow version two.')
  fs.writeFileSync(path.join(team, 'skills', 'snap', 'SKILL.md'), v1, 'utf8')
  const manifest = {
    schema: 1,
    id: 'toctou-team',
    name: 'Toctou Team',
    version: '1.0.0',
    skills: { snap: { status: 'published', sha256: sha256(v1) } },
    policy: {},
  }
  fs.writeFileSync(path.join(team, 'nebis-team.json'), JSON.stringify(manifest, null, 2))
  const env = { HOME: home, USERPROFILE: home, NEBIS_TEAM_DIR: team }
  const init = spawnSync(process.execPath, [cli, 'init', '--scope', 'project', '--json'], {
    cwd: project,
    env: cleanEnv(env),
    encoding: 'utf8',
  })
  assert.equal(init.status, 0, init.stderr)
  return { root, home, project, team, env, v1, v2, manifest }
}

test('POLICY-009: preflight uses the loaded content snapshot, records contentDigest and refuses after a change', (t) => {
  const fx = makeSandbox(t)
  const config = loadConfig(fx.project, fx.home, cleanEnv(fx.env))
  const team = teamForConfig(config, { cwd: fx.project, home: fx.home, env: cleanEnv(fx.env) })
  assert.equal(team.usable, true, JSON.stringify(team.problems))
  const policyHash = teamPolicyHash(team.policy)

  // The policy snapshot stays fixed even if the manifest changes after load.
  const changedPolicy = {
    ...fx.manifest,
    policy: { skills: { deniedSkills: ['snap'] } },
  }
  fs.writeFileSync(path.join(fx.team, 'nebis-team.json'), JSON.stringify(changedPolicy, null, 2))
  const first = preflightTeamHostExport({
    config,
    scope: 'project',
    cwd: fx.project,
    home: fx.home,
    env: cleanEnv(fx.env),
    team,
    source: 'export',
  })
  assert.equal(first.applicable, true)
  assert.equal(first.blocking.ok, true, JSON.stringify(first.blocking))
  assert.equal(first.skillTrust.ok, true)
  const snap = first.skillTrust.skills.find((item) => item.skill === 'snap')
  assert.equal(snap.admission, 'admitted')
  assert.equal(snap.skillSha256, sha256(fx.v1))
  assert.equal(first.skillTrust.source.policyHash, policyHash)
  assert.equal(first.ledgerRecord.policyHash, policyHash)
  assert.equal(first.ledgerRecord.contentDigests.snap, sha256(fx.v1))
  assert.deepEqual(teamSkillContentDrift(first.skillTrust, team), [])

  // Content changes after the snapshot: the admitted digest is now stale.
  fs.writeFileSync(path.join(fx.team, 'skills', 'snap', 'SKILL.md'), fx.v2, 'utf8')
  const drift = teamSkillContentDrift(first.skillTrust, team)
  assert.equal(drift.length, 1)
  assert.equal(drift[0].skill, 'snap')
  assert.equal(drift[0].kind, 'content')
  assert.equal(drift[0].expected, sha256(fx.v1))
  assert.equal(drift[0].actual, sha256(fx.v2))

  // A fresh preflight over the same loaded snapshot refuses instead of
  // admitting content it never read.
  const second = preflightTeamHostExport({
    config,
    scope: 'project',
    cwd: fx.project,
    home: fx.home,
    env: cleanEnv(fx.env),
    team,
    source: 'export',
  })
  assert.equal(second.blocking.ok, false)
  assert.ok(second.blocking.blockingReasons.includes('team-content-changed'), JSON.stringify(second.blocking))
  assert.ok(second.blocking.unknownSkills.includes('snap'), JSON.stringify(second.blocking))
  assert.equal(second.ledgerRecord.ok, false)
  assert.ok(second.ledgerRecord.sourceProblems.includes('team-content-changed'))
  assert.ok(second.ledgerRecord.decisions.find((row) => row.skill === 'snap').reasons.includes('team-content-changed'))
  // The ledger still records the digest that was admitted.
  assert.equal(second.ledgerRecord.contentDigests.snap, sha256(fx.v1))
  assert.equal(second.contentDrift.length, 1)

  // The link write re-checks the admitted digest and refuses a changed file.
  const dest = path.join(fx.project, '.agents', 'skills', 'snap')
  const written = applyExport(
    {
      target: 'agents',
      label: 'agents',
      skill: 'snap',
      source: path.join(fx.team, 'skills', 'snap'),
      dest,
      action: 'create',
      level: 'team',
      contentDigest: sha256(fx.v1),
    },
    { write: true },
  )
  assert.equal(written.action, 'error')
  assert.match(written.reason, /team-content-changed/)
  assert.equal(fs.existsSync(dest), false)

  // Restoring the admitted content makes the same write succeed.
  fs.writeFileSync(path.join(fx.team, 'skills', 'snap', 'SKILL.md'), fx.v1, 'utf8')
  assert.deepEqual(teamSkillContentDrift(first.skillTrust, team), [])
  const ok = applyExport(
    {
      target: 'agents',
      label: 'agents',
      skill: 'snap',
      source: path.join(fx.team, 'skills', 'snap'),
      dest,
      action: 'create',
      level: 'team',
      contentDigest: sha256(fx.v1),
    },
    { write: true },
  )
  assert.equal(ok.action, 'create')
  assert.equal(fs.existsSync(dest), true)
})
