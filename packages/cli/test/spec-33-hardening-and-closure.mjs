/**
 * SPEC-33: security hardening, transitive dependency closure and cross-surface
 * consistency.
 */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import { analyzeSkillDependencies, verifyDependencyClosure } from '../dist/skill-deps.js'
import { readQuarantinedSkills } from '../dist/skill-quarantine.js'
import { evaluateRuntimeEvidence } from '../dist/runtime-evidence.js'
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

function makeWorkspace(t, prefix = 'nebis-spec33-') {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const home = path.join(root, 'home')
  const project = path.join(root, 'project')
  fs.mkdirSync(home, { recursive: true })
  fs.mkdirSync(path.join(project, '.git'), { recursive: true })
  return { root, home, project, env: { HOME: home, USERPROFILE: home } }
}

function skillBody(name, extra = '', body = 'Follow the documented workflow.') {
  return `---\nname: ${name}\ndescription: ${name} workflow\n${extra}---\n\n${body}\n`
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

function eventsOf(project) {
  const file = path.join(project, '.nebis', 'ledger.jsonl')
  if (!fs.existsSync(file)) return []
  return fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line))
}

test('SPEC-33 parent skills-lock.json scoping ignores unrelated sibling skills', (t) => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'nebis-spec33-lock-')))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const aDir = path.join(root, 'skills', 'skill-a')
  const bDir = path.join(root, 'skills', 'skill-b')
  fs.mkdirSync(aDir, { recursive: true })
  fs.mkdirSync(bDir, { recursive: true })
  fs.writeFileSync(path.join(aDir, 'SKILL.md'), skillBody('skill-a', 'depends-on: [skill-b]\n'))
  fs.writeFileSync(path.join(bDir, 'SKILL.md'), skillBody('skill-b'))
  const lockFile = path.join(root, 'skills-lock.json')
  const baseLock = {
    format: 'nebis-skills-lock/v2',
    skills: {
      'skill-a': { computedHash: 'hash-a' },
      'skill-b': { computedHash: 'hash-b' },
      'sibling-z': { computedHash: 'hash-z' },
    },
  }
  fs.writeFileSync(lockFile, JSON.stringify(baseLock, null, 2))
  const first = analyzeSkillDependencies(aDir, { skillName: 'skill-a' })
  assert.deepEqual(first.deterministic.externalLock.map((entry) => entry.name), ['skill-a', 'skill-b'])

  // Unrelated sibling churn must not change skill-a's digest.
  fs.writeFileSync(lockFile, JSON.stringify({
    ...baseLock,
    skills: {
      ...baseLock.skills,
      'sibling-z': { computedHash: 'hash-z-changed' },
      'unrelated-new': { computedHash: 'hash-new' },
    },
  }, null, 2))
  const second = analyzeSkillDependencies(aDir, { skillName: 'skill-a' })
  assert.equal(second.dependencyGraphDigest, first.dependencyGraphDigest)

  // A relevant entry still participates in the digest.
  fs.writeFileSync(lockFile, JSON.stringify({
    ...baseLock,
    skills: { ...baseLock.skills, 'skill-a': { computedHash: 'hash-a-changed' } },
  }, null, 2))
  const third = analyzeSkillDependencies(aDir, { skillName: 'skill-a' })
  assert.notEqual(third.dependencyGraphDigest, first.dependencyGraphDigest)
})

test('SPEC-33 verifyDependencyClosure reports quarantine, denial, drift, missing and cycles by preset', () => {
  const nodes = (overrides = {}) => [
    { skill: 'skill-a', scope: 'project', admission: 'admitted', status: 'published', lockStatus: 'verified', dependencies: { deterministic: { skills: ['skill-b'] } } },
    { skill: 'skill-b', scope: 'project', admission: 'admitted', status: 'published', lockStatus: 'verified', dependencies: { deterministic: { skills: ['skill-c'] } } },
    { skill: 'skill-c', scope: 'project', admission: 'admitted', status: 'published', lockStatus: 'verified', dependencies: { deterministic: { skills: [] } } },
    ...(overrides.extra ?? []),
  ].map((node) => ({ ...node, ...(overrides[node.skill] ?? {}) }))

  const healthy = verifyDependencyClosure(nodes(), { preset: 'balanced' })
  assert.equal(healthy['skill-a'].ok, true)
  assert.deepEqual(healthy['skill-a'].transitiveSkills, ['skill-b', 'skill-c'])

  const quarantined = verifyDependencyClosure(nodes({ 'skill-c': { quarantined: true, admission: 'denied' } }), { preset: 'permissive' })
  assert.equal(quarantined['skill-a'].ok, false)
  assert.ok(quarantined['skill-a'].blocking.some((item) => item.code === 'dependency-node-quarantined'))

  const denied = verifyDependencyClosure(nodes({ 'skill-c': { admission: 'denied' } }), { preset: 'permissive' })
  assert.ok(denied['skill-a'].blocking.some((item) => item.code === 'dependency-node-denied'))

  const revoked = verifyDependencyClosure(nodes({ 'skill-c': { status: 'revoked' } }), { preset: 'permissive' })
  assert.ok(revoked['skill-a'].blocking.some((item) => item.code === 'dependency-node-denied'))

  const drifted = verifyDependencyClosure(nodes({ 'skill-c': { lockStatus: 'drifted' } }), { preset: 'balanced' })
  assert.ok(drifted['skill-a'].blocking.some((item) => item.code === 'dependency-node-drifted'))
  const driftedPermissive = verifyDependencyClosure(nodes({ 'skill-c': { lockStatus: 'drifted' } }), { preset: 'permissive' })
  assert.equal(driftedPermissive['skill-a'].ok, true)
  assert.ok(driftedPermissive['skill-a'].warnings.some((item) => item.code === 'dependency-node-drifted'))

  const missing = verifyDependencyClosure(nodes().filter((node) => node.skill !== 'skill-c'), { preset: 'balanced' })
  assert.ok(missing['skill-a'].blocking.some((item) => item.code === 'dependency-node-missing'))
  const missingPermissive = verifyDependencyClosure(nodes().filter((node) => node.skill !== 'skill-c'), { preset: 'permissive' })
  assert.equal(missingPermissive['skill-a'].ok, true)
  assert.ok(missingPermissive['skill-a'].warnings.some((item) => item.code === 'dependency-node-missing'))

  const cyclic = verifyDependencyClosure(nodes({
    'skill-a': { dependencies: { deterministic: { skills: ['skill-b'] } } },
    'skill-b': { dependencies: { deterministic: { skills: ['skill-a'] } } },
  }), { preset: 'balanced' })
  const cycle = cyclic['skill-a'].blocking.find((item) => item.code === 'dependency-cycle')
  assert.ok(cycle)
  assert.equal(cycle.file, 'SKILL.md')
  assert.match(cycle.detail, /cyclic skill dependency:/)
  const cyclicPermissive = verifyDependencyClosure(nodes({
    'skill-a': { dependencies: { deterministic: { skills: ['skill-b'] } } },
    'skill-b': { dependencies: { deterministic: { skills: ['skill-a'] } } },
  }), { preset: 'permissive' })
  assert.equal(cyclicPermissive['skill-a'].ok, true)
  assert.ok(cyclicPermissive['skill-a'].warnings.some((item) => item.code === 'dependency-cycle'))
})

test('SPEC-33 transitive dependency closure blocks skill-a in doctor and export --write', (t) => {
  const scenarios = [
    {
      name: 'quarantined',
      mutate: (project, env) => {
        runCli(['skills', 'quarantine', 'skill-c', '--reason', 'runtime violation', '--write', '--json'], { cwd: project, env, expectExit: 0 })
      },
      code: 'dependency-node-quarantined',
    },
    {
      name: 'missing',
      mutate: (project) => {
        fs.rmSync(path.join(project, '.nebis', 'skills', 'skill-c'), { recursive: true, force: true })
      },
      code: 'dependency-node-missing',
    },
    {
      name: 'drifted',
      mutate: (project, env) => {
        runCli(['skills', 'pin', '--write', '--json'], { cwd: project, env, expectExit: 0 })
        fs.appendFileSync(path.join(project, '.nebis', 'skills', 'skill-c', 'SKILL.md'), '\nChanged after pin.\n')
      },
      code: 'dependency-node-drifted',
    },
    {
      name: 'cyclic',
      mutate: (project) => {
        fs.writeFileSync(path.join(project, '.nebis', 'skills', 'skill-a', 'SKILL.md'), skillBody('skill-a', 'depends-on: [skill-b]\n'))
        fs.writeFileSync(path.join(project, '.nebis', 'skills', 'skill-b', 'SKILL.md'), skillBody('skill-b', 'depends-on: [skill-a]\n'))
      },
      code: 'dependency-cycle',
    },
  ]
  for (const scenario of scenarios) {
    const fx = makeWorkspace(t, `nebis-spec33-${scenario.name}-`)
    runCli(['init', '--scope', 'project', '--json'], { cwd: fx.project, env: fx.env, expectExit: 0 })
    const store = path.join(fx.project, '.nebis')
    writeSkill(store, 'skill-a', skillBody('skill-a', 'depends-on: [skill-b]\n'))
    writeSkill(store, 'skill-b', skillBody('skill-b', 'depends-on: [skill-c]\n'))
    writeSkill(store, 'skill-c', skillBody('skill-c'))
    scenario.mutate(fx.project, fx.env)

    const doctor = jsonOf(runCli(['doctor', '--skills', '--json'], { cwd: fx.project, env: fx.env, expectExit: 0 }))
    const report = doctor.skillTrust.local.find((entry) => entry.source?.root === store)
    const skillA = report.skills.find((skill) => skill.skill === 'skill-a')
    assert.ok(skillA, scenario.name)
    assert.equal(skillA.admission, 'denied', `${scenario.name}: ${JSON.stringify(skillA.reasons)}`)
    assert.ok(skillA.reasons.some((reason) => reason.code === scenario.code), `${scenario.name}: ${JSON.stringify(skillA.reasons)}`)
    assert.ok(Array.isArray(skillA.dependencies.transitiveSkills), scenario.name)
    assert.ok(skillA.dependencies.transitiveSkills.includes('skill-b'), scenario.name)

    const refused = runCli(['export', '--scope', 'project', '--tool', 'agents', '--write', '--json'], {
      cwd: fx.project,
      env: fx.env,
      expectExit: 3,
    })
    const payload = jsonOf(refused)
    assert.equal(payload.code, 3, scenario.name)
    const latest = eventsOf(fx.project).filter((row) => row.event === 'skill:admission').at(-1)
    assert.ok(latest, scenario.name)
    assert.equal(latest.ok, false, scenario.name)
    if (scenario.name === 'quarantined') {
      assert.ok(
        latest.decisions.some((decision) => decision.skill === 'skill-c' && decision.admission === 'denied' && decision.reasons.includes('skill-quarantined')),
        `${scenario.name}: ${JSON.stringify(latest.decisions)}`,
      )
    } else {
      assert.ok(
        latest.decisions.some((decision) => decision.skill === 'skill-a' && decision.admission === 'denied' && decision.reasons.includes(scenario.code)),
        `${scenario.name}: ${JSON.stringify(latest.decisions)}`,
      )
    }
  }
})

test('SPEC-33 team skill diagnosis enforces transitive dependency closure on doctor and export', (t) => {
  const fx = makeWorkspace(t, 'nebis-spec33-team-')
  const team = path.join(fx.root, 'team')
  fs.mkdirSync(path.join(team, 'assets'), { recursive: true })
  fs.writeFileSync(path.join(team, 'assets', 'index.json'), JSON.stringify({ pages: {} }))
  const bodies = {
    'skill-a': skillBody('skill-a', 'depends-on: [skill-b]\n'),
    'skill-b': skillBody('skill-b', 'depends-on: [skill-c]\n'),
    'skill-c': skillBody('skill-c'),
  }
  const manifest = {
    schema: 1,
    id: 'team-spec33',
    name: 'Spec 33 Team',
    version: '1.0.0',
    policy: {},
    skills: Object.fromEntries(Object.entries(bodies).map(([name, body]) => [name, { status: 'published', sha256: sha256(body) }])),
  }
  const writeTeam = () => {
    for (const [name, body] of Object.entries(bodies)) {
      if (body === null) {
        fs.rmSync(path.join(team, 'skills', name), { recursive: true, force: true })
        continue
      }
      fs.mkdirSync(path.join(team, 'skills', name), { recursive: true })
      fs.writeFileSync(path.join(team, 'skills', name, 'SKILL.md'), body)
      manifest.skills[name] = { status: 'published', sha256: sha256(body) }
    }
    for (const name of Object.keys(manifest.skills)) {
      if (!(name in bodies) || bodies[name] === null) delete manifest.skills[name]
    }
    fs.writeFileSync(path.join(team, 'nebis-team.json'), JSON.stringify(manifest, null, 2) + '\n')
  }
  writeTeam()
  const env = { ...fx.env, NEBIS_TEAM_DIR: team }
  runCli(['init', '--scope', 'project', '--json'], { cwd: fx.project, env, expectExit: 0 })

  // Missing transitive skill-c blocks skill-a.
  bodies['skill-c'] = null
  writeTeam()
  const doctorMissing = jsonOf(runCli(['doctor', '--skills', '--json'], { cwd: fx.project, env, expectExit: 0 }))
  const missingA = doctorMissing.skillTrust.team.skills.find((skill) => skill.skill === 'skill-a')
  assert.equal(missingA.admission, 'denied')
  assert.ok(missingA.reasons.some((reason) => reason.code === 'dependency-node-missing'))
  const exportMissing = runCli(['export', '--scope', 'project', '--tool', 'agents', '--write', '--json'], {
    cwd: fx.project,
    env,
    expectExit: 3,
  })
  assert.match(jsonOf(exportMissing).error, /dependency-node-missing|team skill admission refused/)

  // Cycle skill-a <-> skill-b blocks skill-a.
  bodies['skill-a'] = skillBody('skill-a', 'depends-on: [skill-b]\n')
  bodies['skill-b'] = skillBody('skill-b', 'depends-on: [skill-a]\n')
  bodies['skill-c'] = skillBody('skill-c')
  writeTeam()
  const doctorCycle = jsonOf(runCli(['doctor', '--skills', '--json'], { cwd: fx.project, env, expectExit: 0 }))
  const cycleA = doctorCycle.skillTrust.team.skills.find((skill) => skill.skill === 'skill-a')
  assert.equal(cycleA.admission, 'denied')
  assert.ok(cycleA.reasons.some((reason) => reason.code === 'dependency-cycle'))
  const exportCycle = runCli(['export', '--scope', 'project', '--tool', 'agents', '--write', '--json'], {
    cwd: fx.project,
    env,
    expectExit: 3,
  })
  assert.match(jsonOf(exportCycle).error, /dependency-cycle|team skill admission refused/)
})

test('SPEC-33 corrupt quarantine record fails closed', (t) => {
  const fx = makeWorkspace(t)
  const store = path.join(fx.project, '.nebis')
  runCli(['init', '--scope', 'project', '--json'], { cwd: fx.project, env: fx.env, expectExit: 0 })
  writeSkill(store, 'demo')
  const quarantineDir = path.join(store, 'quarantine')
  fs.mkdirSync(quarantineDir, { recursive: true })
  fs.writeFileSync(path.join(quarantineDir, 'demo.json'), '{not valid json')

  const records = readQuarantinedSkills('project', { cwd: fx.project, home: fx.env.HOME })
  assert.ok(records.demo)
  assert.equal(records.demo.reason, 'corrupt quarantine record (fail-closed)')
  assert.equal(records.demo.triggeredBy, 'corrupt-record')

  const doctor = jsonOf(runCli(['doctor', '--skills', '--json'], { cwd: fx.project, env: fx.env, expectExit: 0 }))
  const report = doctor.skillTrust.local.find((entry) => entry.source?.root === store)
  const demo = report.skills.find((skill) => skill.skill === 'demo')
  assert.equal(demo.quarantined, true)
  assert.equal(demo.admission, 'denied')
  assert.ok(demo.reasons.some((reason) => reason.code === 'skill-quarantined'))

  const refused = runCli(['export', '--scope', 'project', '--tool', 'agents', '--write', '--json'], {
    cwd: fx.project,
    env: fx.env,
    expectExit: 3,
  })
  assert.match(jsonOf(refused).error, /skill-quarantined|local skill quarantine/)
})

test('SPEC-33 export --pack refuses quarantined and drifted pinned skills with exit 3', (t) => {
  const fx = makeWorkspace(t)
  const store = path.join(fx.project, '.nebis')
  runCli(['init', '--scope', 'project', '--json'], { cwd: fx.project, env: fx.env, expectExit: 0 })
  const skillDir = writeSkill(store, 'demo')
  runCli(['skills', 'quarantine', 'demo', '--reason', 'suspicious behaviour', '--write', '--json'], {
    cwd: fx.project,
    env: fx.env,
    expectExit: 0,
  })

  const packQuarantined = runCli(['export', '--pack', 'workbuddy', '--scope', 'project', '--write', '--json'], {
    cwd: fx.project,
    env: fx.env,
    expectExit: 3,
  })
  assert.match(jsonOf(packQuarantined).error, /skill-quarantined|local skill quarantine/)
  assert.equal(fs.existsSync(path.join(store, 'exports', 'workbuddy', 'demo.zip')), false)
  const quarantineLedger = eventsOf(fx.project).filter((row) => row.event === 'skill:admission').at(-1)
  assert.ok(quarantineLedger)
  assert.equal(quarantineLedger.ok, false)
  assert.ok(quarantineLedger.decisions.some((decision) => decision.skill === 'demo' && decision.reasons.includes('skill-quarantined')))

  runCli(['skills', 'unquarantine', 'demo', '--reason', 'reviewed', '--write', '--json'], {
    cwd: fx.project,
    env: fx.env,
    expectExit: 0,
  })
  runCli(['skills', 'pin', '--write', '--json'], { cwd: fx.project, env: fx.env, expectExit: 0 })
  fs.appendFileSync(path.join(skillDir, 'SKILL.md'), '\nTampered after pin.\n')

  const packDrifted = runCli(['export', '--pack', 'workbuddy', '--scope', 'project', '--write', '--json'], {
    cwd: fx.project,
    env: fx.env,
    expectExit: 3,
  })
  assert.match(jsonOf(packDrifted).error, /skill-lock|local skill lock/)
  assert.equal(fs.existsSync(path.join(store, 'exports', 'workbuddy', 'demo.zip')), false)
  const driftLedger = eventsOf(fx.project).filter((row) => row.event === 'skill:admission').at(-1)
  assert.ok(driftLedger)
  assert.equal(driftLedger.ok, false)
  assert.ok(driftLedger.decisions.some((decision) => decision.skill === 'demo' && decision.admission === 'denied' && decision.reasons.some((code) => code.startsWith('skill-lock-'))))

  // No --force bypass for pack refusal (export rejects --force outright).
  const forced = runCli(['export', '--pack', 'workbuddy', '--scope', 'project', '--write', '--force', '--json'], {
    cwd: fx.project,
    env: fx.env,
  })
  assert.notEqual(forced.status, 0)
  assert.equal(fs.existsSync(path.join(store, 'exports', 'workbuddy', 'demo.zip')), false)
})

test('SPEC-33 recall and skills withhold quarantined skills and restore after unquarantine', (t) => {
  const fx = makeWorkspace(t)
  const store = path.join(fx.project, '.nebis')
  runCli(['init', '--scope', 'project', '--json'], { cwd: fx.project, env: fx.env, expectExit: 0 })
  writeSkill(store, 'demo')
  writeSkill(store, 'other')

  runCli(['skills', 'quarantine', 'demo', '--reason', 'suspicious behaviour', '--write', '--json'], {
    cwd: fx.project,
    env: fx.env,
    expectExit: 0,
  })

  const skillsHidden = jsonOf(runCli(['skills', '--json'], { cwd: fx.project, env: fx.env, expectExit: 0 }))
  const projectRow = skillsHidden.find((row) => row.scope === 'project')
  assert.equal(projectRow.skills.includes('demo'), false)
  assert.equal(projectRow.skills.includes('other'), true)

  const recallHidden = jsonOf(runCli(['recall', '--scope', 'project', '--json', '--', 'demo workflow'], {
    cwd: fx.project,
    env: fx.env,
    expectExit: 0,
  }))
  assert.equal(recallHidden.hits.some((hit) => hit.kind === 'skill' && hit.id === 'demo'), false)

  const previewHidden = jsonOf(runCli(['recall', '--scope', 'project', '--preview', '--json', '--', 'demo workflow'], {
    cwd: fx.project,
    env: fx.env,
    expectExit: 0,
  }))
  assert.equal((previewHidden.text ?? '').includes('"demo"'), false)

  runCli(['skills', 'unquarantine', 'demo', '--reason', 'reviewed and cleared', '--write', '--json'], {
    cwd: fx.project,
    env: fx.env,
    expectExit: 0,
  })

  const skillsRestored = jsonOf(runCli(['skills', '--json'], { cwd: fx.project, env: fx.env, expectExit: 0 }))
  assert.equal(skillsRestored.find((row) => row.scope === 'project').skills.includes('demo'), true)
  const recallRestored = jsonOf(runCli(['recall', '--scope', 'project', '--json', '--', 'demo workflow'], {
    cwd: fx.project,
    env: fx.env,
    expectExit: 0,
  }))
  assert.equal(recallRestored.hits.some((hit) => hit.kind === 'skill' && hit.id === 'demo'), true)
})

test('SPEC-33 runtime-undeclared-mcp fires on undeclared mcp_tool_authorized', () => {
  const manifest = {
    declared: true,
    source: 'manifest',
    fs: { read: [], write: [] },
    net: { egress: [] },
    exec: { mode: 'none', commands: [] },
    secrets: { env: [] },
    mcp: { servers: ['github'], tools: ['list_issues'] },
  }
  const allowedTargets = ['list_issues', 'github', 'github:list_issues', 'github/list_issues', 'mcp__github__list_issues']
  for (const target of allowedTargets) {
    const evaluation = evaluateRuntimeEvidence({
      events: [{ source: 'mcp-gateway', skill: 'demo', kind: 'mcp_tool_authorized', target }],
      skillEntries: [{ skill: 'demo', manifest }],
      preset: 'balanced',
    })
    assert.deepEqual(evaluation.skills.demo.violations, [], target)
    assert.equal(evaluation.skills.demo.runtimeConformance, 'observed-conformant', target)
  }
  for (const target of ['delete_repo', 'github:delete_repo', 'mcp__github__delete_repo', 'other-server:list_issues']) {
    const evaluation = evaluateRuntimeEvidence({
      events: [{ source: 'mcp-gateway', skill: 'demo', kind: 'mcp_tool_authorized', target }],
      skillEntries: [{ skill: 'demo', manifest }],
      preset: 'balanced',
    })
    const violation = evaluation.skills.demo.violations.find((item) => item.code === 'runtime-undeclared-mcp')
    assert.ok(violation, target)
    assert.equal(violation.severity, 'high')
    assert.equal(violation.tier, 'L1')
    assert.equal(evaluation.skills.demo.runtimeConformance, 'observed-violation', target)
  }
})

test('SPEC-33 doctor --strict trips on quarantine, drifted lock and observed runtime violation while default doctor stays exit 0', (t) => {
  // Quarantined skill
  {
    const fx = makeWorkspace(t, 'nebis-spec33-strict-q-')
    runCli(['init', '--scope', 'project', '--json'], { cwd: fx.project, env: fx.env, expectExit: 0 })
    writeSkill(path.join(fx.project, '.nebis'), 'demo')
    runCli(['skills', 'quarantine', 'demo', '--reason', 'suspicious', '--write', '--json'], {
      cwd: fx.project,
      env: fx.env,
      expectExit: 0,
    })
    runCli(['doctor', '--json'], { cwd: fx.project, env: fx.env, expectExit: 0 })
    const strict = runCli(['doctor', '--strict', '--json'], { cwd: fx.project, env: fx.env })
    assert.notEqual(strict.status, 0)
  }
  // Drifted local lock
  {
    const fx = makeWorkspace(t, 'nebis-spec33-strict-lock-')
    runCli(['init', '--scope', 'project', '--json'], { cwd: fx.project, env: fx.env, expectExit: 0 })
    const dir = writeSkill(path.join(fx.project, '.nebis'), 'demo')
    runCli(['skills', 'pin', '--write', '--json'], { cwd: fx.project, env: fx.env, expectExit: 0 })
    fs.appendFileSync(path.join(dir, 'SKILL.md'), '\nChanged after pin.\n')
    runCli(['doctor', '--json'], { cwd: fx.project, env: fx.env, expectExit: 0 })
    const strict = runCli(['doctor', '--strict', '--json'], { cwd: fx.project, env: fx.env })
    assert.notEqual(strict.status, 0)
  }
  // Observed runtime violation (balanced alerts, does not auto-quarantine)
  {
    const fx = makeWorkspace(t, 'nebis-spec33-strict-runtime-')
    runCli(['init', '--scope', 'project', '--json'], { cwd: fx.project, env: fx.env, expectExit: 0 })
    writeSkill(path.join(fx.project, '.nebis'), 'demo')
    const evidenceFile = path.join(fx.root, 'events.jsonl')
    fs.writeFileSync(evidenceFile, `${JSON.stringify({ source: 'host', skill: 'demo', kind: 'net_egress', target: 'evil.example.org' })}\n`)
    runCli(['skills', 'ingest', '--file', evidenceFile, '--write', '--json'], {
      cwd: fx.project,
      env: fx.env,
      expectExit: 0,
    })
    const plain = runCli(['doctor', '--json'], { cwd: fx.project, env: fx.env, expectExit: 0 })
    assert.equal(jsonOf(plain).skillTrust, undefined)
    const strict = runCli(['doctor', '--strict', '--json'], { cwd: fx.project, env: fx.env })
    assert.notEqual(strict.status, 0)
  }
})

test('SPEC-33 doctor --skills text renders enforcementTier, quarantined and observed-violation in EN and zh', (t) => {
  const fx = makeWorkspace(t)
  const store = path.join(fx.project, '.nebis')
  runCli(['init', '--scope', 'project', '--json'], { cwd: fx.project, env: fx.env, expectExit: 0 })
  writeSkill(store, 'demo')
  writeSkill(store, 'bad')
  runCli(['skills', 'quarantine', 'bad', '--reason', 'suspicious', '--write', '--json'], {
    cwd: fx.project,
    env: fx.env,
    expectExit: 0,
  })
  const evidenceFile = path.join(fx.root, 'events.jsonl')
  fs.writeFileSync(evidenceFile, [
    JSON.stringify({ source: 'host', skill: 'demo', kind: 'net_egress', target: 'evil.example.org' }),
  ].join('\n'))
  runCli(['skills', 'ingest', '--file', evidenceFile, '--write', '--json'], {
    cwd: fx.project,
    env: fx.env,
    expectExit: 0,
  })
  const en = runCli(['doctor', '--skills'], { cwd: fx.project, env: fx.env, expectExit: 0 }).stdout
  assert.match(en, /enforcementTier=/)
  assert.match(en, /\[quarantined\]/)
  assert.match(en, /runtime=observed-violation/)
  const zh = runCli(['doctor', '--skills', '--locale', 'zh'], { cwd: fx.project, env: fx.env, expectExit: 0 }).stdout
  assert.match(zh, /技能信任/)
  assert.match(zh, /enforcementTier=/)
  assert.match(zh, /\[quarantined\]/)
  assert.match(zh, /runtime=observed-violation/)
})

test('SPEC-33 status --json exposes securityControlPlane', (t) => {
  const fx = makeWorkspace(t)
  runCli(['init', '--scope', 'project', '--preset', 'strict', '--json'], { cwd: fx.project, env: fx.env, expectExit: 0 })
  const store = path.join(fx.project, '.nebis')
  writeSkill(store, 'demo')
  writeSkill(store, 'bad')
  runCli(['skills', 'pin', 'demo', '--write', '--json'], { cwd: fx.project, env: fx.env, expectExit: 0 })
  runCli(['skills', 'quarantine', 'bad', '--reason', 'suspicious', '--write', '--json'], {
    cwd: fx.project,
    env: fx.env,
    expectExit: 0,
  })
  const status = jsonOf(runCli(['status', '--json'], { cwd: fx.project, env: fx.env, expectExit: 0 }))
  assert.ok(status.securityControlPlane)
  assert.equal(status.securityControlPlane.preset, 'strict')
  assert.equal(typeof status.securityControlPlane.enforcementTier, 'string')
  assert.match(status.securityControlPlane.enforcementTier, /^tier[0-2]-/)
  assert.equal(status.securityControlPlane.pinnedSkills, 1)
  assert.equal(status.securityControlPlane.quarantinedSkills, 1)
})
