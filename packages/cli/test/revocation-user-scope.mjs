/**
 * SPEC-26 REVOCATION-001 / 009 / 013: user scope is gated when a team source
 * is configured; local same-name skills cannot silently bypass revocation;
 * doctor scans user host roots as well as project roots.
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
  readLedger,
  runCli,
  skillBody,
  userLedger,
  writeSkillAt,
} from './revocation-helpers.mjs'

function setupUserFixture(t, { prefix = 'nebis-rev-user-' } = {}) {
  const fx = makeSandbox(t, { prefix, withUser: true })
  const userStore = path.join(fx.home, '.nebis')
  const shared = skillBody('shared', 'shared workflow', 'SHARED PERSONAL BODY.')
  const revokedOne = skillBody('revoked-one', 'revoked workflow', 'OLD PERSONAL COPY BODY.')
  const personal = skillBody('personal', 'personal workflow', 'PERSONAL BODY.')
  writeSkillAt(userStore, 'shared', shared)
  writeSkillAt(userStore, 'revoked-one', revokedOne)
  writeSkillAt(userStore, 'personal', personal)
  makeTeamRepo(fx.team, {
    id: 'user-scope-team',
    name: 'User Scope Team',
    skills: {
      shared: { text: skillBody('shared', 'shared team', 'TEAM SHARED.') },
      'revoked-one': { text: skillBody('revoked-one', 'revoked team', 'TEAM REVOKED.'), status: 'revoked', reason: 'withdrawn' },
    },
    policy: { skills: { deniedSkills: ['shared'] } },
  })
  return { ...fx, userStore }
}

test('REVOCATION-001/013: user export and default user pack refuse team revoked/denied and local same-name collisions', (t) => {
  const fx = setupUserFixture(t)
  const env = fx.env

  // Project export remains refused (exit 3).
  const project = runCli(['export', '--scope', 'project', '--tool', 'agents', '--write', '--json'], {
    cwd: fx.project,
    env,
    expectExit: 3,
  })
  assert.ok(['ERR_SKILL_ADMISSION', 'ERR_SKILL_REVOKED'].includes(jsonOf(project).errorCode))

  // User export now runs team admission when configured and refuses.
  const user = runCli(['export', '--scope', 'user', '--tool', 'agents', '--write', '--json'], {
    cwd: fx.home,
    env,
    expectExit: 3,
  })
  const userJson = jsonOf(user)
  assert.ok(['ERR_SKILL_ADMISSION', 'ERR_SKILL_REVOKED'].includes(userJson.errorCode), JSON.stringify(userJson))
  assert.notEqual(userJson.admissionResult?.decision, 'admit')
  assert.equal(userJson.skillTrust.admissionResult.decision, 'deny')
  for (const name of ['shared', 'revoked-one', 'personal']) {
    assert.equal(fs.existsSync(path.join(fx.home, '.agents', 'skills', name)), false, `user host must not link ${name}`)
  }
  const userEvents = readLedger(userLedger(fx.home)).filter((row) => row.event === 'skill:admission')
  assert.ok(userEvents.length >= 1)
  const lastUser = userEvents.at(-1)
  assert.equal(lastUser.ok, false)
  assert.equal(lastUser.source, 'export')
  assert.equal(lastUser.decisions.some((row) => row.skill === 'shared' && row.admission === 'denied'), true, JSON.stringify(lastUser.decisions))
  assert.equal(lastUser.decisions.some((row) => row.skill === 'revoked-one' && row.admission === 'excluded'), true, JSON.stringify(lastUser.decisions))

  // Default --pack is user scope and is gated the same way.
  const pack = runCli(['export', '--pack', 'workbuddy', '--write', '--json'], {
    cwd: fx.home,
    env,
    expectExit: 3,
  })
  const packJson = jsonOf(pack)
  assert.ok(['ERR_SKILL_ADMISSION', 'ERR_SKILL_REVOKED'].includes(packJson.errorCode), JSON.stringify(packJson))
  assert.notEqual(packJson.admissionResult?.decision, 'admit')
  const packDir = path.join(fx.home, '.nebis', 'exports', 'workbuddy')
  assert.equal(fs.existsSync(path.join(packDir, 'team-helper.zip')), false)
  assert.equal(fs.existsSync(path.join(packDir, 'revoked-one.zip')), false)
  const packEvent = readLedger(userLedger(fx.home)).filter((row) => row.event === 'skill:admission').at(-1)
  assert.equal(packEvent.ok, false)
  assert.equal(packEvent.source, 'export-pack')

  // Recall does not silently surface the local same-name revoked/denied skill.
  const recall = jsonOf(runCli(['recall', '--json', '--', 'revoked-one shared personal'], { cwd: fx.project, env, expectExit: 0 }))
  assert.equal(recall.hits.some((hit) => hit.id === 'revoked-one' || hit.id === 'shared'), false, JSON.stringify(recall.hits))
})

test('REVOCATION-001: a clean user export still works when the team has no revoked/denied collision, and records admission', (t) => {
  const fx = makeSandbox(t, { prefix: 'nebis-rev-user-clean-', withUser: true })
  const userStore = path.join(fx.home, '.nebis')
  writeSkillAt(userStore, 'personal', skillBody('personal', 'personal workflow', 'PERSONAL BODY.'))
  makeTeamRepo(fx.team, {
    id: 'clean-team',
    skills: { good: { text: skillBody('good', 'good workflow', 'GOOD BODY.') } },
  })
  const exported = runCli(['export', '--scope', 'user', '--tool', 'agents', '--write', '--json'], {
    cwd: fx.home,
    env: fx.env,
    expectExit: 0,
  })
  assert.equal(jsonOf(exported).plans.some((plan) => plan.skill === 'personal' && plan.action === 'create'), true)
  const events = readLedger(userLedger(fx.home)).filter((row) => row.event === 'skill:admission')
  assert.equal(events.at(-1)?.ok, true)
  // User scope does not pull team skills.
  assert.equal(fs.existsSync(path.join(fx.home, '.agents', 'skills', 'good')), false)
})

test('REVOCATION-001: doctor detects stale user host links to revoked snapshots and reports user scope', (t) => {
  const fx = makeSandbox(t, { prefix: 'nebis-rev-user-host-', withUser: true })
  const body = skillBody('team-helper', 'Team helper', 'TEAM HELPER BODY.')
  makeTeamRepo(fx.team, { id: 'acme-team', skills: { 'team-helper': { text: body } } })
  const env = cleanEnv(fx.home, { NEBIS_TEAM_DIR: fx.team })
  // Export in project scope to materialize a snapshot, then link it from the user host root.
  runCli(['export', '--scope', 'project', '--tool', 'agents', '--write', '--json'], { cwd: fx.project, env, expectExit: 0 })
  const projectLink = path.join(fx.project, '.agents', 'skills', 'team-helper')
  const snapshotTarget = fs.realpathSync(projectLink)
  fs.mkdirSync(path.join(fx.home, '.agents', 'skills'), { recursive: true })
  const userLink = path.join(fx.home, '.agents', 'skills', 'team-helper')
  fs.symlinkSync(snapshotTarget, userLink, 'dir')
  // Revoke after the user-scope link existed.
  makeTeamRepo(fx.team, {
    id: 'acme-team',
    version: '1.0.1',
    skills: { 'team-helper': { text: body, status: 'revoked', reason: 'withdrawn' } },
  })
  const doc = jsonOf(runCli(['doctor', '--json'], { cwd: fx.project, env, expectExit: 0 }))
  const hit = doc.staleExports.revokedLinks.find((item) => item.skill === 'team-helper' && item.scope === 'user')
  assert.ok(hit, JSON.stringify(doc.staleExports))
  assert.equal(hit.dest, userLink)
  assert.equal(hit.target, snapshotTarget)
  assert.ok(doc.staleExports.hostCacheWarning)
  assert.ok(doc.problems.groups.some((group) => group.key === 'staleExports' && group.count >= 1), JSON.stringify(doc.problems))
  const text = runCli(['doctor'], { cwd: fx.project, env, expectExit: 0 }).stdout
  assert.match(text, /revoked team skill/i)
  assert.match(text, /\[user\]/)
  // Export cleans the user link when targeted at user scope; it still refuses due to revocation.
  const expUser = runCli(['export', '--scope', 'user', '--tool', 'agents', '--write', '--json'], {
    cwd: fx.home,
    env,
    expectExit: 3,
  })
  assert.equal(jsonOf(expUser).plans.some((plan) => plan.skill === 'team-helper' && plan.action === 'remove'), true)
  assert.equal(fs.existsSync(userLink), false)
})

test('REVOCATION-009: user-scope auto-export/refresh refuses and records a failing admission event', async (t) => {
  const fx = makeSandbox(t, { prefix: 'nebis-rev-user-add-', withUser: true })
  makeTeamRepo(fx.team, {
    id: 'acme-team',
    skills: { 'revoked-one': { text: skillBody('revoked-one', 'revoked team', 'TEAM.'), status: 'revoked', reason: 'withdrawn' } },
  })
  const env = fx.env
  // Seed an existing generated memory skill so the auto-refresh path runs.
  fs.mkdirSync(path.join(fx.home, '.nebis', 'skills', 'nebis-memory'), { recursive: true })
  fs.writeFileSync(
    path.join(fx.home, '.nebis', 'skills', 'nebis-memory', 'SKILL.md'),
    '---\nname: nebis-memory\ndescription: Existing memory skill.\n---\n\n<!-- generated by nebis export; do not edit -->\n',
  )
  const previousHome = process.env.HOME
  const previousProfile = process.env.USERPROFILE
  const previousTeam = process.env.NEBIS_TEAM_DIR
  process.env.HOME = fx.home
  process.env.USERPROFILE = fx.home
  process.env.NEBIS_TEAM_DIR = fx.team
  try {
    const { refreshMemorySkill } = await import('../dist/proposal-apply.js')
    const refreshed = refreshMemorySkill('user', fx.home)
    assert.equal(refreshed?.refused, true, JSON.stringify(refreshed))
    assert.equal(refreshed?.reason, 'team-admission-refused')
  } finally {
    if (previousHome === undefined) delete process.env.HOME
    else process.env.HOME = previousHome
    if (previousProfile === undefined) delete process.env.USERPROFILE
    else process.env.USERPROFILE = previousProfile
    if (previousTeam === undefined) delete process.env.NEBIS_TEAM_DIR
    else process.env.NEBIS_TEAM_DIR = previousTeam
  }
  const event = readLedger(userLedger(fx.home)).filter((row) => row.event === 'skill:admission').at(-1)
  assert.ok(event)
  assert.equal(event.ok, false)
  assert.equal(event.scope, 'user')
  assert.equal(event.source, 'auto-export')
  void env
})
