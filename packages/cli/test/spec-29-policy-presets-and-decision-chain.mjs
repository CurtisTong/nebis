/**
 * SPEC-29: policy presets, monotonic team inheritance, policy explanation,
 * admission decision chain ledger records and offline provenance.
 */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import {
  DEFAULT_SECURITY_PRESET,
  PRESET_DEFINITIONS,
  SECURITY_PRESETS,
  explainEffectivePolicy,
  getPresetDefinition,
  isValidSecurityPreset,
  normalizeSecurityPreset,
  stricterPreset,
} from '../dist/policy-presets.js'
import {
  canonicalTeamPolicy,
  mergeStrictTeamPolicy,
  normalizePolicy,
  teamPolicyHash,
  applyTeamPolicy,
} from '../dist/team-policy.js'
import { buildAdmissionLedgerRecord, buildAdmissionProvenance } from '../dist/skill-admission.js'
import { validateTeamRepo } from '../dist/team-validate.js'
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

function writeSkill(root, name, body) {
  const dir = path.join(root, 'skills', name)
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, 'SKILL.md'), body)
  return body
}

function skillBody(name, tail = 'Follow the documented workflow.') {
  return `---\nname: ${name}\ndescription: ${name} workflow\n---\n\n${tail}\n`
}

function makeWorkspace(t, prefix = 'nebis-spec29-') {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const home = path.join(root, 'home')
  const project = path.join(root, 'project')
  const team = path.join(root, 'team')
  fs.mkdirSync(home, { recursive: true })
  fs.mkdirSync(path.join(project, '.git'), { recursive: true })
  fs.mkdirSync(team, { recursive: true })
  return { root, home, project, team }
}

function writeTeam(team, { policy = {}, skills = {} } = {}) {
  fs.mkdirSync(path.join(team, 'assets'), { recursive: true })
  fs.writeFileSync(path.join(team, 'assets', 'index.json'), JSON.stringify({ pages: {} }))
  const manifestSkills = {}
  for (const [name, body] of Object.entries(skills)) {
    writeSkill(team, name, body)
    manifestSkills[name] = { status: 'published', sha256: sha256(body) }
  }
  fs.writeFileSync(
    path.join(team, 'nebis-team.json'),
    JSON.stringify({ schema: 1, id: 'team-spec29', name: 'Spec 29 Team', version: '1.0.0', policy, skills: manifestSkills }, null, 2) + '\n',
  )
}

function eventsOf(project) {
  const file = path.join(project, '.nebis', 'ledger.jsonl')
  if (!fs.existsSync(file)) return []
  return fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line))
}

test('SPEC-29 preset definitions expose explainable baselines and monotonic ordering', () => {
  assert.deepEqual(SECURITY_PRESETS, ['strict', 'balanced', 'permissive'])
  assert.equal(DEFAULT_SECURITY_PRESET, 'balanced')
  assert.deepEqual(PRESET_DEFINITIONS.strict.requireSignature, true)
  assert.deepEqual(PRESET_DEFINITIONS.strict.requirePackageDigest, true)
  assert.deepEqual(PRESET_DEFINITIONS.strict.requireDigest, true)
  assert.equal(PRESET_DEFINITIONS.strict.staticFindings, 'block')
  assert.equal(PRESET_DEFINITIONS.strict.dependencyLock, 'require')
  assert.equal(PRESET_DEFINITIONS.strict.capabilityDefault, 'deny-undeclared')
  assert.equal(PRESET_DEFINITIONS.strict.runtimeViolationAction, 'quarantine')
  assert.equal(PRESET_DEFINITIONS.strict.skillVerification, 'replay')
  assert.equal(PRESET_DEFINITIONS.balanced.requireSignature, false)
  assert.equal(PRESET_DEFINITIONS.balanced.staticFindings, 'warn')
  assert.equal(PRESET_DEFINITIONS.balanced.dependencyLock, 'warn')
  assert.equal(PRESET_DEFINITIONS.balanced.capabilityDefault, 'restricted-baseline')
  assert.equal(PRESET_DEFINITIONS.balanced.runtimeViolationAction, 'alert')
  assert.equal(PRESET_DEFINITIONS.balanced.skillVerification, 'before-after')
  assert.equal(PRESET_DEFINITIONS.permissive.requirePackageDigest, false)
  assert.equal(PRESET_DEFINITIONS.permissive.requireDigest, false)
  assert.equal(PRESET_DEFINITIONS.permissive.dependencyLock, 'off')
  assert.equal(PRESET_DEFINITIONS.permissive.capabilityDefault, 'warn')
  assert.equal(PRESET_DEFINITIONS.permissive.runtimeViolationAction, 'log')

  assert.equal(normalizeSecurityPreset(' STRICT '), 'strict')
  assert.equal(normalizeSecurityPreset('unknown'), null)
  assert.equal(isValidSecurityPreset('balanced'), true)
  assert.equal(isValidSecurityPreset('off'), false)
  assert.equal(getPresetDefinition('strict').requireSignature, true)
  assert.equal(stricterPreset('strict', 'permissive'), 'strict')
  assert.equal(stricterPreset('permissive', 'balanced'), 'balanced')
  assert.equal(stricterPreset(undefined, 'permissive'), 'permissive')
  assert.equal(stricterPreset(undefined, undefined), undefined)

  const explained = explainEffectivePolicy({
    teamPolicy: { preset: 'balanced', skills: { staticFindings: 'block', requireSignature: true } },
    localConfig: { SECURITY_PRESET: 'permissive' },
  })
  // Team preset wins monotonically over a weaker local preset.
  assert.equal(explained.preset, 'balanced')
  assert.equal(explained.baseline.requireSignature, false)
  assert.equal(explained.effective.requireSignature, true)
  assert.equal(explained.effective.staticFindings, 'block')
  assert.ok(explained.overrides.some((entry) => entry.field === 'requireSignature' && entry.source === 'teamPolicy'))
})

test('SPEC-29 nebis init --preset writes SECURITY_PRESET, preserves config keys and rejects invalid values', (t) => {
  for (const preset of SECURITY_PRESETS) {
    const fx = makeWorkspace(t, `nebis-spec29-init-${preset}-`)
    const env = { HOME: fx.home, USERPROFILE: fx.home }
    const res = runCli(['init', '--scope', 'project', '--preset', preset, '--json'], {
      cwd: fx.project,
      env,
      expectExit: 0,
    })
    const payload = jsonOf(res)
    assert.equal(payload.preset, preset)
    const configFile = path.join(fx.project, '.nebis', 'config.json')
    assert.equal(JSON.parse(fs.readFileSync(configFile, 'utf8')).SECURITY_PRESET, preset)

    const text = runCli(['init', '--scope', 'project', '--preset', preset], { cwd: fx.project, env, expectExit: 0 }).stdout
    assert.match(text, new RegExp(`preset\\s+${preset}`))
  }

  const invalidFx = makeWorkspace(t, 'nebis-spec29-invalid-')
  const invalidEnv = { HOME: invalidFx.home, USERPROFILE: invalidFx.home }
  const invalid = runCli(['init', '--scope', 'project', '--preset', 'off', '--json'], {
    cwd: invalidFx.project,
    env: invalidEnv,
    expectExit: 2,
  })
  assert.match(invalid.stderr, /invalid --preset/)
  assert.equal(fs.existsSync(path.join(invalidFx.project, '.nebis', 'config.json')), false)

  // Updating an existing store keeps other valid config keys.
  const configFile = path.join(invalidFx.project, '.nebis', 'config.json')
  fs.mkdirSync(path.dirname(configFile), { recursive: true })
  fs.writeFileSync(configFile, JSON.stringify({ N_TASKS: 9, MIN_CONFIDENCE: 'high', SECURITY_PRESET: 'permissive' }))
  const updated = jsonOf(runCli(['init', '--scope', 'project', '--preset', 'strict', '--json'], {
    cwd: invalidFx.project,
    env: invalidEnv,
    expectExit: 0,
  }))
  assert.equal(updated.preset, 'strict')
  const stored = JSON.parse(fs.readFileSync(configFile, 'utf8'))
  assert.equal(stored.N_TASKS, 9)
  assert.equal(stored.MIN_CONFIDENCE, 'high')
  assert.equal(stored.SECURITY_PRESET, 'strict')

  const wrongOwner = runCli(['status', '--preset', 'strict', '--json'], {
    cwd: invalidFx.project,
    env: invalidEnv,
    expectExit: 2,
  })
  assert.match(wrongOwner.stderr, /--preset is only for init/)
})

test('SPEC-29 team policy preset is backward compatible and inherits monotonically', () => {
  const base = canonicalTeamPolicy({})
  assert.equal('preset' in base, false)
  assert.equal(teamPolicyHash({}), teamPolicyHash({ skills: { staticFindings: 'warn' } }))
  assert.equal('preset' in mergeStrictTeamPolicy({}, {}), false)
  assert.equal(teamPolicyHash(mergeStrictTeamPolicy({}, {})), teamPolicyHash({}))

  assert.equal(canonicalTeamPolicy({ preset: 'strict' }).preset, 'strict')
  assert.equal(canonicalTeamPolicy({ preset: 'permissive' }).preset, 'permissive')
  assert.equal(normalizePolicy({ preset: 'balanced' }, 'nebis-team.json').policy.preset, 'balanced')
  const invalid = normalizePolicy({ preset: 'off' }, 'nebis-team.json')
  assert.equal(invalid.policy, null)
  assert.ok(invalid.problems.some((item) => item.kind === 'manifest-policy'))

  const strictParent = mergeStrictTeamPolicy({ preset: 'strict' }, { preset: 'permissive' })
  assert.equal(strictParent.preset, 'strict')
  const strictChild = mergeStrictTeamPolicy({ preset: 'permissive' }, { preset: 'strict' })
  assert.equal(strictChild.preset, 'strict')
  assert.equal(mergeStrictTeamPolicy({}, { preset: 'permissive' }).preset, 'permissive')
  assert.equal(mergeStrictTeamPolicy({ preset: 'strict' }, {}).preset, 'strict')
  assert.notEqual(teamPolicyHash({ preset: 'strict' }), teamPolicyHash({}))

  const applied = applyTeamPolicy(
    { SECURITY_PRESET: 'permissive' },
    { teamMode: true, valid: true, policy: { preset: 'strict' } },
  )
  assert.equal(applied.SECURITY_PRESET, 'strict')
  assert.equal(applied.TEAM_REQUIRE_SKILL_DIGEST, true)
})

test('SPEC-29 remote team validate --explain reports baseline, overrides and effective values', (t) => {
  const fx = makeWorkspace(t, 'nebis-spec29-explain-')
  writeTeam(fx.team, {
    policy: { preset: 'balanced', skills: { staticFindings: 'block' } },
    skills: { demo: skillBody('demo') },
  })
  const env = { HOME: fx.home, USERPROFILE: fx.home }
  runCli(['init', '--scope', 'project', '--json'], { cwd: fx.project, env, expectExit: 0 })
  const validated = jsonOf(runCli(
    ['remote', 'team', 'validate', '--dir', fx.team, '--explain', '--json'],
    { cwd: fx.project, env, expectExit: 0 },
  ))
  assert.equal(validated.ok, true)
  assert.ok(validated.policyExplanation)
  assert.equal(validated.policyExplanation.preset, 'balanced')
  assert.equal(validated.policyExplanation.baseline.requireSignature, false)
  assert.equal(validated.policyExplanation.effective.staticFindings, 'block')
  assert.ok(validated.policyExplanation.overrides.some((entry) => entry.field === 'staticFindings' && entry.value === 'block'))

  const plain = jsonOf(runCli(
    ['remote', 'team', 'validate', '--dir', fx.team, '--json'],
    { cwd: fx.project, env, expectExit: 0 },
  ))
  assert.equal('policyExplanation' in plain, false)

  const text = runCli(
    ['remote', 'team', 'validate', '--dir', fx.team, '--explain'],
    { cwd: fx.project, env, expectExit: 0 },
  ).stdout
  assert.match(text, /policy explanation:/)
  assert.match(text, /preset:\s*balanced/)
  assert.match(text, /field\s+baseline\s+override\s+effective/)
  assert.match(text, /requireSignature\s+false\s+—\s+false/)
  assert.match(text, /staticFindings\s+warn\s+block \(teamPolicy\)\s+block/)

  const direct = validateTeamRepo({ dir: fx.team, explain: true })
  assert.equal(direct.payload.policyExplanation.preset, 'balanced')
})

test('SPEC-29 skill:admission ledger records carry policyDecisionChain and report emits offline provenance', (t) => {
  const fx = makeWorkspace(t, 'nebis-spec29-chain-')
  writeTeam(fx.team, {
    policy: { preset: 'strict' },
    skills: { demo: skillBody('demo') },
  })
  const env = { HOME: fx.home, USERPROFILE: fx.home, NEBIS_TEAM_DIR: fx.team }
  runCli(['init', '--scope', 'project', '--preset', 'balanced', '--json'], { cwd: fx.project, env, expectExit: 0 })
  runCli(['export', '--scope', 'project', '--tool', 'agents', '--write', '--json'], {
    cwd: fx.project,
    env,
    expectExit: 0,
  })

  const admission = eventsOf(fx.project).filter((row) => row.event === 'skill:admission').at(-1)
  assert.ok(admission)
  assert.equal(admission.ok, true)
  const chain = admission.policyDecisionChain
  assert.equal(chain.schema, 1)
  assert.equal(chain.preset, 'strict')
  assert.match(chain.policyHash, /^[a-f0-9]{64}$/)
  assert.ok(Array.isArray(chain.matchedRules))
  assert.ok(chain.packageDigests && typeof chain.packageDigests === 'object')
  assert.match(chain.packageDigests.demo, /^sha256:[a-f0-9]{64}$/)
  assert.ok(chain.dependencyGraphDigests && typeof chain.dependencyGraphDigests === 'object')
  assert.ok(chain.capabilitySummary && typeof chain.capabilitySummary === 'object')
  assert.ok(Array.isArray(chain.advisoryDigests))

  const report = jsonOf(runCli(
    ['report', '--skill-admissions', '--provenance', '--json'],
    { cwd: fx.project, env, expectExit: 0 },
  ))
  assert.ok(report.provenance)
  assert.equal(report.provenance.format, 'nebis-admission-provenance/v1')
  assert.equal(report.provenance.predicateType, 'urn:nebis:attestation:skill-admission:v1')
  assert.ok(Array.isArray(report.provenance.subject))
  const subject = report.provenance.subject.find((entry) => entry.name === 'demo')
  assert.ok(subject)
  assert.match(subject.packageDigest, /^sha256:[a-f0-9]{64}$/)
  assert.match(subject.skillSha256, /^[a-f0-9]{64}$/)
  assert.equal(report.provenance.predicate.preset, 'strict')
  assert.equal(report.provenance.predicate.policyHash, chain.policyHash)
  assert.equal(report.provenance.predicate.teamId, 'team-spec29')
  assert.ok(report.provenance.predicate.decisions.some((decision) => decision.skill === 'demo' && decision.admission === 'admitted'))
  assert.ok(Number.isFinite(Date.parse(report.provenance.predicate.generatedAt)))

  const text = runCli(['report', '--skill-admissions', '--provenance'], {
    cwd: fx.project,
    env,
    expectExit: 0,
  }).stdout
  assert.match(text, /offline provenance statement:/)
  assert.match(text, /format=nebis-admission-provenance\/v1/)
  assert.match(text, /preset=strict/)

  const missingFlag = runCli(['report', '--provenance', '--json'], {
    cwd: fx.project,
    env,
    expectExit: 2,
  })
  assert.match(missingFlag.stderr, /--provenance requires report --skill-admissions/)
})

test('SPEC-29 direct admission builders produce decision-chain and provenance shapes', () => {
  const report = {
    ok: true,
    summary: { total: 1, admitted: 1, denied: 0, excluded: 0, unknown: 0, notApplicable: 0, withStaticFindings: 0 },
    source: { manifestId: 'team-x', policyHash: 'a'.repeat(64), problems: [] },
    skills: [
      {
        skill: 'demo',
        admission: 'admitted',
        skillSha256: 'b'.repeat(64),
        packageDigest: `sha256:${'c'.repeat(64)}`,
        reasons: [],
      },
    ],
  }
  const record = buildAdmissionLedgerRecord({ report, preset: 'strict', source: 'export' })
  assert.equal(record.policyDecisionChain.preset, 'strict')
  assert.equal(record.policyDecisionChain.policyHash, 'a'.repeat(64))
  assert.equal(record.policyDecisionChain.packageDigests.demo, `sha256:${'c'.repeat(64)}`)

  const provenance = buildAdmissionProvenance(report, {
    scope: 'project',
    preset: 'strict',
    generatedAt: '2027-01-01T00:00:00.000Z',
  })
  assert.equal(provenance.format, 'nebis-admission-provenance/v1')
  assert.equal(provenance.predicateType, 'urn:nebis:attestation:skill-admission:v1')
  assert.deepEqual(provenance.subject, [{
    name: 'demo',
    packageDigest: `sha256:${'c'.repeat(64)}`,
    skillSha256: 'b'.repeat(64),
  }])
  assert.equal(provenance.predicate.preset, 'strict')
  assert.equal(provenance.predicate.policyHash, 'a'.repeat(64))
  assert.equal(provenance.predicate.teamId, 'team-x')
  assert.equal(provenance.predicate.generatedAt, '2027-01-01T00:00:00.000Z')
  assert.deepEqual(provenance.predicate.decisions, [{ skill: 'demo', admission: 'admitted', reasons: [] }])
})
