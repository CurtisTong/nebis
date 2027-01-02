/**
 * SPEC-39: quarantine policy/host refresh and offline revocation freshness gate.
 */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import { checkConfigValues, DEFAULTS } from '../dist/risk-config.js'
import { applyTeamPolicy, detectPolicyConflicts, mergeStrictTeamPolicy } from '../dist/team-policy.js'
import { sha256 } from '../dist/util.js'

const cliRoot = fileURLToPath(new URL('../', import.meta.url))
const cli = path.join(cliRoot, 'bin', 'nebis.mjs')

function cleanEnv(extra = {}) {
  const env = { ...process.env, ...extra }
  for (const key of ['DSH_PROFILE_DIR', 'NEBIS_TEAM_DIR', 'NEBIS_REMOTE_DIR', 'NEBIS_REMOTE_PROVIDER', 'NEBIS_TRUSTED_POLICY_HASH']) {
    if (!(key in extra)) delete env[key]
  }
  return env
}

function runCli(args, { cwd, env = {}, expectExit = null } = {}) {
  const res = spawnSync(process.execPath, [cli, ...args], {
    cwd,
    env: cleanEnv(env),
    encoding: 'utf8',
    timeout: 30000,
  })
  if (expectExit !== null) {
    assert.equal(res.status, expectExit, `${args.join(' ')}\nstdout:\n${res.stdout}\nstderr:\n${res.stderr}`)
  }
  return res
}

function jsonOf(res) {
  return JSON.parse(res.stdout)
}

function makeWorkspace(t, prefix = 'nebis-spec39-') {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const home = path.join(root, 'home')
  const project = path.join(root, 'project')
  const team = path.join(root, 'team')
  fs.mkdirSync(home, { recursive: true })
  fs.mkdirSync(path.join(project, '.git'), { recursive: true })
  fs.mkdirSync(team, { recursive: true })
  return { root, home, project, team, env: { HOME: home, USERPROFILE: home } }
}

function skillBody(name) {
  return `---\nname: ${name}\ndescription: ${name} workflow\n---\n\nFollow the documented workflow.\n`
}

function capabilityManifest() {
  return JSON.stringify({
    capabilities: {
      fs: { read: ['README.md'], write: ['out'] },
      net: { egress: ['api.github.com'] },
      exec: { mode: 'workspace', commands: ['npm test'] },
      secrets: { env: ['GITHUB_TOKEN'] },
      mcp: { servers: ['filesystem'], tools: ['read_file'] },
    },
  }, null, 2)
}

function writeSkill(dir, name, body = skillBody(name), files = {}) {
  const skillDir = path.join(dir, 'skills', name)
  fs.mkdirSync(skillDir, { recursive: true })
  fs.writeFileSync(path.join(skillDir, 'SKILL.md'), body)
  for (const [rel, content] of Object.entries(files)) {
    const file = path.join(skillDir, rel)
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, content)
  }
  return skillDir
}

function writeTeam(team, { policy = {}, publishedAt = new Date().toISOString(), skills = {} } = {}) {
  fs.mkdirSync(path.join(team, 'assets'), { recursive: true })
  fs.writeFileSync(path.join(team, 'assets', 'index.json'), JSON.stringify({ pages: {} }))
  const manifestSkills = {}
  for (const [name, body] of Object.entries(skills)) {
    writeSkill(team, name, body)
    manifestSkills[name] = { status: 'published', sha256: sha256(body) }
  }
  fs.writeFileSync(
    path.join(team, 'nebis-team.json'),
    JSON.stringify({
      schema: 1,
      id: 'team-spec39',
      name: 'Spec 39 Team',
      version: '1.0.0',
      publishedAt,
      policy,
      skills: manifestSkills,
    }, null, 2) + '\n',
  )
}

function eventsOf(project) {
  const file = path.join(project, '.nebis', 'ledger.jsonl')
  if (!fs.existsSync(file)) return []
  return fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line))
}

function setupPolicyWiredWorkspace(t, { preset = 'balanced', prefix = 'nebis-spec39-policy-' } = {}) {
  const fx = makeWorkspace(t, prefix)
  runCli(['init', '--scope', 'project', '--preset', preset, '--json'], { cwd: fx.project, env: fx.env, expectExit: 0 })
  writeSkill(path.join(fx.project, '.nebis'), 'demo', skillBody('demo'), {
    'skill-manifest.json': capabilityManifest(),
  })
  runCli(['skills', 'pin', '--write', '--json'], { cwd: fx.project, env: fx.env, expectExit: 0 })
  runCli(
    ['export', '--scope', 'project', '--tool', 'claude-code', '--apply-host-policy', '--write', '--json'],
    { cwd: fx.project, env: fx.env, expectExit: 0 },
  )
  return fx
}

test('SPEC-39 quarantine preview reports policyRefresh plan without writing policy, host or quarantine state', (t) => {
  const fx = setupPolicyWiredWorkspace(t)
  const store = path.join(fx.project, '.nebis')
  const policyFile = path.join(store, 'policies', 'claude-code.json')
  const settingsFile = path.join(fx.project, '.claude', 'settings.local.json')
  const policyBefore = fs.readFileSync(policyFile, 'utf8')
  const settingsBefore = fs.readFileSync(settingsFile, 'utf8')

  const res = runCli(
    ['skills', 'quarantine', 'demo', '--reason', 'suspicious behavior', '--json'],
    { cwd: fx.project, env: fx.env, expectExit: 0 },
  )
  const payload = jsonOf(res)
  assert.equal(payload.dryRun, true)
  assert.equal(payload.written, false)
  const refresh = payload.policyRefresh
  assert.ok(refresh)
  assert.equal(refresh.active, true)
  assert.equal(refresh.dryRun, true)
  assert.equal(refresh.wouldWrite, true)
  assert.equal(refresh.written, false)
  assert.deepEqual(refresh.compiledTargets, ['claude-code'])
  assert.deepEqual(refresh.hostTargets, ['claude-code'])
  assert.ok(refresh.files.some((file) => file.target === 'claude-code'))
  assert.ok(refresh.hostPolicyWiring)
  assert.equal(refresh.hostPolicyWiring.dryRun, true)
  assert.equal(refresh.hostPolicyWiring.written, false)
  const claudeTarget = refresh.hostPolicyWiring.targets.find((target) => target.target === 'claude-code')
  assert.ok(claudeTarget)
  assert.ok(claudeTarget.added.includes('Skill(demo)'))
  assert.ok(claudeTarget.removed.includes('Skill(demo)'))

  assert.equal(fs.existsSync(path.join(store, 'quarantine', 'demo.json')), false)
  assert.equal(fs.readFileSync(policyFile, 'utf8'), policyBefore)
  assert.equal(fs.readFileSync(settingsFile, 'utf8'), settingsBefore)
  assert.equal(eventsOf(fx.project).some((event) => event.event === 'policy:refreshed-on-quarantine'), false)
})

test('SPEC-39 quarantine --write refreshes compiled policies, wired host settings and ledger', (t) => {
  const fx = setupPolicyWiredWorkspace(t)
  const store = path.join(fx.project, '.nebis')
  const linkPath = path.join(fx.project, '.claude', 'skills', 'demo')
  assert.ok(fs.lstatSync(linkPath).isSymbolicLink(), 'precondition: host skill link exists')
  const policyFile = path.join(store, 'policies', 'claude-code.json')
  const settingsFile = path.join(fx.project, '.claude', 'settings.local.json')

  const res = runCli(
    ['skills', 'quarantine', 'demo', '--reason', 'runtime abuse', '--write', '--json'],
    { cwd: fx.project, env: fx.env, expectExit: 0 },
  )
  const payload = jsonOf(res)
  assert.equal(payload.written, true)
  assert.equal(payload.policyRefresh.active, true)
  assert.equal(payload.policyRefresh.dryRun, false)
  assert.equal(payload.policyRefresh.written, true)
  assert.deepEqual(payload.policyRefresh.compiledTargets, ['claude-code'])
  assert.deepEqual(payload.policyRefresh.hostTargets, ['claude-code'])

  assert.throws(() => fs.lstatSync(linkPath), /ENOENT/)
  const quarantine = JSON.parse(fs.readFileSync(path.join(store, 'quarantine', 'demo.json'), 'utf8'))
  assert.equal(quarantine.skill, 'demo')
  const revoked = JSON.parse(fs.readFileSync(path.join(store, 'policies', 'revoked-tokens.json'), 'utf8'))
  assert.ok(revoked.tokens.some((token) => token.skill === 'demo'))

  const compiled = JSON.parse(fs.readFileSync(policyFile, 'utf8'))
  assert.ok(compiled.nebisMeta.deniedSkills.includes('demo'))
  assert.ok(compiled.skills.denied.includes('demo'))
  assert.equal(compiled.skills.admitted.includes('demo'), false)
  assert.ok(compiled.permissions.deny.includes('Skill(demo)'))
  assert.equal(compiled.permissions.allow.includes('Skill(demo)'), false)

  const settings = JSON.parse(fs.readFileSync(settingsFile, 'utf8'))
  assert.ok(settings.permissions.deny.includes('Skill(demo)'))
  assert.equal(settings.permissions.allow.includes('Skill(demo)'), false)

  const event = eventsOf(fx.project).filter((item) => item.event === 'policy:refreshed-on-quarantine').at(-1)
  assert.ok(event)
  assert.equal(event.scope, 'project')
  assert.equal(event.skill, 'demo')
  assert.equal(event.trigger, 'quarantine')
  assert.deepEqual(event.compiledTargets, ['claude-code'])
  assert.deepEqual(event.hostTargets, ['claude-code'])
  assert.match(event.policyHash, /^[a-f0-9]{64}$/)
  assert.ok(Array.isArray(event.files) && event.files.length === 1)
  assert.equal(event.files[0].target, 'claude-code')
})

test('SPEC-39 unquarantine --write restores policies, wired host settings and appends refresh ledger event', (t) => {
  const fx = setupPolicyWiredWorkspace(t)
  const store = path.join(fx.project, '.nebis')
  const policyFile = path.join(store, 'policies', 'claude-code.json')
  const settingsFile = path.join(fx.project, '.claude', 'settings.local.json')
  runCli(['skills', 'quarantine', 'demo', '--reason', 'runtime abuse', '--write', '--json'], {
    cwd: fx.project,
    env: fx.env,
    expectExit: 0,
  })

  const res = runCli(
    ['skills', 'unquarantine', 'demo', '--reason', 'false positive', '--write', '--json'],
    { cwd: fx.project, env: fx.env, expectExit: 0 },
  )
  const payload = jsonOf(res)
  assert.equal(payload.written, true)
  assert.equal(payload.policyRefresh.active, true)
  assert.equal(payload.policyRefresh.written, true)
  assert.deepEqual(payload.policyRefresh.compiledTargets, ['claude-code'])
  assert.deepEqual(payload.policyRefresh.hostTargets, ['claude-code'])

  const compiled = JSON.parse(fs.readFileSync(policyFile, 'utf8'))
  assert.equal(compiled.nebisMeta.deniedSkills.includes('demo'), false)
  assert.ok(compiled.skills.admitted.includes('demo'))
  assert.equal(compiled.permissions.deny.includes('Skill(demo)'), false)
  assert.ok(compiled.permissions.allow.includes('Skill(demo)'))

  const settings = JSON.parse(fs.readFileSync(settingsFile, 'utf8'))
  assert.equal(settings.permissions.deny.includes('Skill(demo)'), false)
  assert.ok(settings.permissions.allow.includes('Skill(demo)'))

  const event = eventsOf(fx.project).filter((item) => item.event === 'policy:refreshed-on-unquarantine').at(-1)
  assert.ok(event)
  assert.equal(event.scope, 'project')
  assert.equal(event.skill, 'demo')
  assert.equal(event.trigger, 'unquarantine')
  assert.deepEqual(event.compiledTargets, ['claude-code'])
  assert.deepEqual(event.hostTargets, ['claude-code'])
  assert.match(event.policyHash, /^[a-f0-9]{64}$/)
  assert.ok(Array.isArray(event.files) && event.files.length === 1)
})

test('SPEC-39 strict ingest auto-quarantine refreshes existing compiled and wired policies', (t) => {
  const fx = setupPolicyWiredWorkspace(t, { preset: 'strict', prefix: 'nebis-spec39-strict-' })
  const store = path.join(fx.project, '.nebis')
  const evidenceFile = path.join(fx.root, 'violation.jsonl')
  fs.writeFileSync(evidenceFile, `${JSON.stringify({
    source: 'openshell',
    skill: 'demo',
    kind: 'net_egress',
    target: 'evil.example.org',
  })}\n`)

  const res = runCli(['skills', 'ingest', '--file', evidenceFile, '--write', '--json'], {
    cwd: fx.project,
    env: fx.env,
    expectExit: 0,
  })
  const payload = jsonOf(res)
  assert.equal(payload.preset, 'strict')
  assert.deepEqual(payload.plannedAutoQuarantine, ['demo'])
  assert.equal(payload.autoQuarantined.length, 1)
  assert.ok(payload.policyRefresh)
  assert.equal(payload.policyRefresh.active, true)
  assert.equal(payload.policyRefresh.written, true)
  assert.deepEqual(payload.policyRefresh.compiledTargets, ['claude-code'])
  assert.deepEqual(payload.policyRefresh.hostTargets, ['claude-code'])

  const compiled = JSON.parse(fs.readFileSync(path.join(store, 'policies', 'claude-code.json'), 'utf8'))
  assert.ok(compiled.nebisMeta.deniedSkills.includes('demo'))
  assert.ok(compiled.permissions.deny.includes('Skill(demo)'))
  const settings = JSON.parse(fs.readFileSync(path.join(fx.project, '.claude', 'settings.local.json'), 'utf8'))
  assert.ok(settings.permissions.deny.includes('Skill(demo)'))
  assert.equal(settings.permissions.allow.includes('Skill(demo)'), false)

  const event = eventsOf(fx.project).filter((item) => item.event === 'policy:refreshed-on-quarantine').at(-1)
  assert.ok(event)
  assert.equal(event.trigger, 'ingest-auto-quarantine')
  assert.equal(event.skill, 'demo')
  assert.deepEqual(event.compiledTargets, ['claude-code'])
  assert.deepEqual(event.hostTargets, ['claude-code'])
  assert.ok(Array.isArray(event.files) && event.files.length === 1)
})

test('SPEC-39 REVOCATION_MAX_AGE_HOURS config validation and team monotonic merge', () => {
  assert.equal(DEFAULTS.REVOCATION_MAX_AGE_HOURS, 0)
  assert.deepEqual(checkConfigValues({ REVOCATION_MAX_AGE_HOURS: 0 }), [])
  assert.deepEqual(checkConfigValues({ REVOCATION_MAX_AGE_HOURS: 24 }), [])
  assert.deepEqual(checkConfigValues({ REVOCATION_MAX_AGE_HOURS: 87600 }), [])
  assert.ok(checkConfigValues({ REVOCATION_MAX_AGE_HOURS: -1 }).some((problem) => problem.key === 'REVOCATION_MAX_AGE_HOURS'))
  assert.ok(checkConfigValues({ REVOCATION_MAX_AGE_HOURS: 1.5 }).some((problem) => problem.key === 'REVOCATION_MAX_AGE_HOURS'))
  assert.ok(checkConfigValues({ REVOCATION_MAX_AGE_HOURS: 87601 }).some((problem) => problem.key === 'REVOCATION_MAX_AGE_HOURS'))
  assert.ok(checkConfigValues({ REVOCATION_MAX_AGE_HOURS: '24' }).some((problem) => problem.key === 'REVOCATION_MAX_AGE_HOURS'))

  const parent = { skills: { revocationMaxAgeHours: 24 } }
  const relaxAttempt = mergeStrictTeamPolicy(parent, { skills: { revocationMaxAgeHours: 48 } })
  assert.equal(relaxAttempt.skills.revocationMaxAgeHours, 24, 'child cannot increase parent limit')
  const disableAttempt = mergeStrictTeamPolicy(parent, { skills: { revocationMaxAgeHours: 0 } })
  assert.equal(disableAttempt.skills.revocationMaxAgeHours, 24, 'child cannot disable parent gate')
  const tighten = mergeStrictTeamPolicy(parent, { skills: { revocationMaxAgeHours: 6 } })
  assert.equal(tighten.skills.revocationMaxAgeHours, 6, 'child may tighten parent limit')
  assert.equal(mergeStrictTeamPolicy({ skills: { revocationMaxAgeHours: 0 } }, { skills: { revocationMaxAgeHours: 12 } }).skills.revocationMaxAgeHours, 12)
  assert.equal(mergeStrictTeamPolicy({ skills: { revocationMaxAgeHours: 0 } }, {}).skills.revocationMaxAgeHours, 0)

  const conflictReport = detectPolicyConflicts([
    { source: 'parent', policy: parent },
    { source: 'child', policy: { skills: { revocationMaxAgeHours: 48 } } },
  ])
  assert.equal(conflictReport.ok, true)
  assert.equal(conflictReport.merged.skills.revocationMaxAgeHours, 24)
  assert.ok(conflictReport.resolved.some((entry) => entry.field === 'skills.revocationMaxAgeHours' && entry.value === 24))

  const appliedTeam = applyTeamPolicy(
    { REVOCATION_MAX_AGE_HOURS: 48 },
    { teamMode: true, valid: true, policy: { skills: { revocationMaxAgeHours: 24 } } },
  )
  assert.equal(appliedTeam.REVOCATION_MAX_AGE_HOURS, 24)
  const appliedLocal = applyTeamPolicy(
    { REVOCATION_MAX_AGE_HOURS: 6 },
    { teamMode: true, valid: true, policy: { skills: { revocationMaxAgeHours: 24 } } },
  )
  assert.equal(appliedLocal.REVOCATION_MAX_AGE_HOURS, 6)
})

test('SPEC-39 stale team manifest fails closed with revocation-stale; fresh manifest is admitted', (t) => {
  const fx = makeWorkspace(t, 'nebis-spec39-fresh-')
  const staleTime = new Date(Date.now() - 72 * 3600 * 1000).toISOString()
  writeTeam(fx.team, {
    publishedAt: staleTime,
    policy: { skills: { revocationMaxAgeHours: 24 } },
    skills: { 'team-demo': skillBody('team-demo') },
  })
  runCli(['init', '--scope', 'project', '--json'], { cwd: fx.project, env: fx.env, expectExit: 0 })
  const staleEnv = { ...fx.env, NEBIS_TEAM_DIR: fx.team }

  const validateStale = runCli(['remote', 'team', 'validate', '--dir', fx.team, '--json'], {
    cwd: fx.project,
    env: fx.env,
    expectExit: 1,
  })
  const stalePayload = jsonOf(validateStale)
  assert.equal(stalePayload.ok, false)
  assert.ok(stalePayload.errors.some((item) => item.code === 'revocation-stale' && item.file === 'nebis-team.json'))

  const doctorText = runCli(['doctor', '--skills'], { cwd: fx.project, env: staleEnv }).stdout
  assert.match(doctorText, /revocation-stale/)
  const doctorJson = runCli(['doctor', '--skills', '--json'], { cwd: fx.project, env: staleEnv })
  const doctorPayload = jsonOf(doctorJson)
  assert.equal(doctorPayload.skillTrust.team.ok, false)
  assert.ok(doctorPayload.skillTrust.team.source.problems.some((item) => item.code === 'revocation-stale'))

  const exportStale = runCli(
    ['export', '--scope', 'project', '--policy-target', 'claude-code', '--write', '--json'],
    { cwd: fx.project, env: staleEnv, expectExit: 3 },
  )
  const exportPayload = jsonOf(exportStale)
  assert.equal(exportPayload.code, 3)
  assert.match(exportPayload.error, /revocation-stale/)
  assert.equal(fs.existsSync(path.join(fx.project, '.nebis', 'policies', 'claude-code.json')), false)

  // Fresh manifest within the configured limit is admitted.
  writeTeam(fx.team, {
    publishedAt: new Date().toISOString(),
    policy: { skills: { revocationMaxAgeHours: 24 } },
    skills: { 'team-demo': skillBody('team-demo') },
  })
  const validateFresh = runCli(['remote', 'team', 'validate', '--dir', fx.team, '--explain', '--json'], {
    cwd: fx.project,
    env: fx.env,
    expectExit: 0,
  })
  const freshPayload = jsonOf(validateFresh)
  assert.equal(freshPayload.ok, true)
  assert.equal(freshPayload.policyExplanation.revocationMaxAgeHours, 24)
  assert.equal(freshPayload.policyExplanation.effective.revocationMaxAgeHours, 24)
  const explainText = runCli(['remote', 'team', 'validate', '--dir', fx.team, '--explain'], {
    cwd: fx.project,
    env: fx.env,
    expectExit: 0,
  }).stdout
  assert.match(explainText, /revocationMaxAgeHours/)
  assert.match(explainText, /\b24\b/)

  const exportFresh = runCli(
    ['export', '--scope', 'project', '--policy-target', 'claude-code', '--write', '--json'],
    { cwd: fx.project, env: staleEnv, expectExit: 0 },
  )
  const freshExportPayload = jsonOf(exportFresh)
  assert.equal(freshExportPayload.compiledPolicies.written, true)
  assert.equal(fs.existsSync(path.join(fx.project, '.nebis', 'policies', 'claude-code.json')), true)
})
