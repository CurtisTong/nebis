/**
 * SPEC-31: host-agnostic multi-target policy compiler.
 */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import {
  POLICY_TARGETS,
  compilePolicies,
  parsePolicyTargets,
  writeCompiledPolicies,
} from '../dist/policy-compiler.js'
import { computeSkillPackage } from '../dist/skill-package.js'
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

function makeWorkspace(t, prefix = 'nebis-spec31-') {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const home = path.join(root, 'home')
  const project = path.join(root, 'project')
  fs.mkdirSync(home, { recursive: true })
  fs.mkdirSync(path.join(project, '.git'), { recursive: true })
  return { root, home, project, env: { HOME: home, USERPROFILE: home } }
}

function skillBody(name) {
  return `---\nname: ${name}\ndescription: ${name} workflow\n---\n\nFollow the documented workflow.\n`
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

const CAPABILITY_MANIFEST = JSON.stringify({
  capabilities: {
    fs: { read: ['README.md'], write: ['out'] },
    net: { egress: ['api.github.com'] },
    exec: { mode: 'workspace', commands: ['npm test'] },
    secrets: { env: ['GITHUB_TOKEN'] },
    mcp: { servers: ['github'], tools: ['list_issues'] },
  },
}, null, 2)

function eventsOf(project) {
  const file = path.join(project, '.nebis', 'ledger.jsonl')
  if (!fs.existsSync(file)) return []
  return fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line))
}

function policyDir(project) {
  return path.join(project, '.nebis', 'policies')
}

test('SPEC-31 parsePolicyTargets and compilePolicies expose the documented surface', (t) => {
  assert.deepEqual([...POLICY_TARGETS], ['claude-code', 'codex', 'openshell', 'mcp-gateway', 'ahp'])
  assert.deepEqual(parsePolicyTargets('all'), [...POLICY_TARGETS])
  assert.deepEqual(parsePolicyTargets(' codex , claude-code '), ['codex', 'claude-code'])
  assert.equal(parsePolicyTargets(''), null)
  assert.equal(parsePolicyTargets('bogus'), null)
  assert.equal(parsePolicyTargets('codex,bogus'), null)

  const artifacts = compilePolicies({
    skills: [{
      skill: 'demo',
      scope: 'project',
      admission: 'admitted',
      packageDigest: 'sha256:' + 'a'.repeat(64),
      dependencies: { digest: 'sha256:' + 'b'.repeat(64) },
      capabilities: {
        status: 'allowed',
        digest: 'sha256:' + 'c'.repeat(64),
        manifest: {
          declared: true,
          fs: { read: ['README.md'], write: [] },
          net: { egress: [] },
          exec: { mode: 'none', commands: [] },
          secrets: { env: [] },
          mcp: { servers: [], tools: [] },
        },
      },
    }],
    preset: 'balanced',
    policyHash: 'd'.repeat(64),
    teamId: 'team-x',
    generatedAt: '2027-01-01T00:00:00.000Z',
  })
  assert.equal(artifacts.length, 5)
  const codex = artifacts.find((artifact) => artifact.target === 'codex')
  const parsed = JSON.parse(codex.content)
  assert.equal(parsed.nebisMeta.schema, 'nebis-compiled-policy/v1')
  assert.equal(parsed.nebisMeta.policyHash, 'd'.repeat(64))
  assert.equal(parsed.nebisMeta.generatedAt, '2027-01-01T00:00:00.000Z')
  assert.equal(parsed.nebisMeta.skills[0].packageDigest, 'sha256:' + 'a'.repeat(64))
  assert.equal(parsed.nebisMeta.skills[0].dependencyGraphDigest, 'sha256:' + 'b'.repeat(64))
  assert.equal(parsed.sandboxMode, 'workspace-write')

  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'nebis-spec31-unit-')))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const preview = writeCompiledPolicies(root, artifacts, { write: false })
  assert.equal(preview.wouldWrite, true)
  assert.equal(preview.written, false)
  assert.equal(fs.existsSync(path.join(root, 'policies')), false)
  const applied = writeCompiledPolicies(root, artifacts, { write: true })
  assert.equal(applied.written, true)
  assert.equal(applied.files.length, 5)
  for (const file of applied.files) {
    assert.equal(fs.existsSync(file.path), true)
    assert.equal(sha256(fs.readFileSync(file.path, 'utf8')), file.sha256)
  }
})

test('SPEC-31 export --policy-target all previews all five artifacts without writing', (t) => {
  const fx = makeWorkspace(t)
  runCli(['init', '--scope', 'project', '--json'], { cwd: fx.project, env: fx.env, expectExit: 0 })
  writeSkill(path.join(fx.project, '.nebis'), 'demo', skillBody('demo'), {
    'skill-manifest.json': CAPABILITY_MANIFEST,
  })

  const res = runCli(['export', '--scope', 'project', '--policy-target', 'all', '--json'], {
    cwd: fx.project,
    env: fx.env,
    expectExit: 0,
  })
  const payload = jsonOf(res)
  assert.equal(payload.dryRun, true)
  assert.equal(payload.compiledPolicies.wouldWrite, true)
  assert.equal(payload.compiledPolicies.written, false)
  assert.equal(payload.compiledPolicies.files.length, 5)
  assert.deepEqual(
    payload.compiledPolicies.files.map((file) => file.target).sort(),
    [...POLICY_TARGETS].sort(),
  )
  for (const file of payload.compiledPolicies.files) {
    assert.match(file.sha256, /^[a-f0-9]{64}$/)
    assert.match(file.path, /\/\.nebis\/policies\//)
    assert.equal(fs.existsSync(file.path), false)
  }
  assert.equal(fs.existsSync(policyDir(fx.project)), false)

  const text = runCli(['export', '--scope', 'project', '--policy-target', 'all'], {
    cwd: fx.project,
    env: fx.env,
    expectExit: 0,
  }).stdout
  for (const target of POLICY_TARGETS) {
    assert.match(text, new RegExp(target.replace('-', '\\-')))
  }
  const digests = [...text.matchAll(/sha256=([a-f0-9]{64})/g)].map((match) => match[1])
  assert.equal(digests.length, 5)
  assert.equal(new Set(digests).size, 5)
})

test('SPEC-31 export --policy-target all --write emits all artifacts and a policy:compiled ledger record', (t) => {
  const fx = makeWorkspace(t)
  runCli(['init', '--scope', 'project', '--json'], { cwd: fx.project, env: fx.env, expectExit: 0 })
  const skillDir = writeSkill(path.join(fx.project, '.nebis'), 'demo', skillBody('demo'), {
    'skill-manifest.json': CAPABILITY_MANIFEST,
  })
  const expectedPackageDigest = computeSkillPackage(skillDir).digest

  const res = runCli(['export', '--scope', 'project', '--policy-target', 'all', '--write', '--json'], {
    cwd: fx.project,
    env: fx.env,
    expectExit: 0,
  })
  const payload = jsonOf(res)
  assert.equal(payload.compiledPolicies.written, true)
  assert.equal(payload.compiledPolicies.wouldWrite, false)
  assert.equal(payload.compiledPolicies.files.length, 5)
  assert.match(payload.compiledPolicies.policyHash, /^[a-f0-9]{64}$/)

  const dir = policyDir(fx.project)
  for (const name of ['claude-code.json', 'codex.json', 'openshell.yaml', 'mcp-gateway.json', 'ahp.json']) {
    assert.equal(fs.existsSync(path.join(dir, name)), true, `${name} written`)
  }
  const claude = JSON.parse(fs.readFileSync(path.join(dir, 'claude-code.json'), 'utf8'))
  assert.equal(claude.nebisMeta.schema, 'nebis-compiled-policy/v1')
  assert.equal(claude.nebisMeta.target, 'claude-code')
  assert.equal(claude.nebisMeta.enforcementTier, 'tier1-host-native')
  assert.equal(claude.nebisMeta.policyHash, payload.compiledPolicies.policyHash)
  assert.equal(claude.nebisMeta.preset, 'balanced')
  assert.match(claude.nebisMeta.generatedAt, /^\d{4}-\d{2}-\d{2}T/)
  assert.equal(claude.nebisMeta.skills[0].name, 'demo')
  assert.equal(claude.nebisMeta.skills[0].packageDigest, expectedPackageDigest)
  assert.match(claude.nebisMeta.skills[0].dependencyGraphDigest, /^sha256:[a-f0-9]{64}$/)
  assert.match(claude.nebisMeta.skills[0].capabilityDigest, /^sha256:[a-f0-9]{64}$/)
  assert.equal(claude.nebisMeta.skills[0].capabilityStatus, 'allowed')
  assert.deepEqual(claude.skills.admitted, ['demo'])
  assert.deepEqual(claude.skills.denied, [])
  assert.ok(claude.permissions.allow.includes('Skill(demo)'))
  assert.ok(claude.permissions.allow.includes('Read(README.md)'))
  assert.ok(claude.permissions.allow.includes('Write(out)'))
  assert.ok(claude.permissions.allow.includes('WebFetch(api.github.com)'))
  assert.ok(claude.permissions.allow.some((entry) => entry.startsWith('mcp__github')))
  assert.ok(claude.permissions.deny.some((entry) => entry.includes('~/.ssh')))
  assert.ok(claude.permissions.deny.some((entry) => entry.includes('~/.aws')))
  assert.ok(claude.permissions.deny.some((entry) => entry.includes('.env')))

  const codex = JSON.parse(fs.readFileSync(path.join(dir, 'codex.json'), 'utf8'))
  assert.equal(codex.nebisMeta.target, 'codex')
  assert.equal(codex.nebisMeta.enforcementTier, 'tier1-host-native')
  assert.equal(codex.sandboxMode, 'workspace-write')
  assert.equal(codex.approvalPolicy, 'on-request')
  assert.equal(codex.networkAccess, true)
  assert.ok(codex.allowedCommands.includes('npm test'))
  assert.ok(codex.deniedCommands.includes('sudo'))
  assert.deepEqual(codex.skills, { admitted: ['demo'], denied: [] })

  const yaml = fs.readFileSync(path.join(dir, 'openshell.yaml'), 'utf8')
  assert.match(yaml, /^schema: nebis-openshell-policy\/v1$/m)
  assert.match(yaml, /^filesystem:\n  default: deny$/m)
  assert.match(yaml, /README\.md/)
  assert.match(yaml, /out/)
  assert.match(yaml, /api\.github\.com/)
  assert.match(yaml, /^exec:\n  default: deny\n  mode: workspace$/m)
  assert.match(yaml, /npm test/)
  assert.match(yaml, /^credentials:\n  mode: placeholder$/m)
  assert.match(yaml, /\$\{GITHUB_TOKEN\}/)
  assert.ok(yaml.includes('policyHash'))
  assert.ok(yaml.includes('packageDigest'))

  const gateway = JSON.parse(fs.readFileSync(path.join(dir, 'mcp-gateway.json'), 'utf8'))
  assert.equal(gateway.schema, 'nebis-mcp-gateway-policy/v1')
  assert.equal(gateway.nebisMeta.target, 'mcp-gateway')
  assert.equal(gateway.nebisMeta.enforcementTier, 'tier2-compiled-backends')
  assert.deepEqual(gateway.evaluationOrder, ['deny', 'allow', 'default-deny'])
  assert.equal(gateway.defaultAction, 'deny')
  assert.deepEqual(gateway.audit, { fsyncBeforeSideEffect: true, logDecisions: true })
  assert.deepEqual(gateway.servers.allow, ['github'])
  assert.ok(gateway.tools.allow.includes('list_issues'))
  assert.equal(gateway.leases.taskScoped, true)
  assert.ok(gateway.leases.ttlSeconds > 0)
  assert.equal(gateway.taintFirewall.enabled, true)
  assert.deepEqual(
    gateway.taintFirewall.rules.map((rule) => `${rule.sourceTaint}->${rule.blockSink}`),
    [
      'SENSITIVE_DATA->EXTERNAL_EGRESS',
      'SENSITIVE_DATA->STATE_MUTATION',
      'UNTRUSTED_INPUT->EXTERNAL_EGRESS',
      'UNTRUSTED_INPUT->STATE_MUTATION',
    ],
  )

  const ahp = JSON.parse(fs.readFileSync(path.join(dir, 'ahp.json'), 'utf8'))
  assert.equal(ahp.schema, 'nebis-ahp-policy/v1')
  assert.equal(ahp.protocol, 'ahp/v1')
  assert.equal(ahp.nebisMeta.target, 'ahp')
  assert.equal(ahp.nebisMeta.enforcementTier, 'tier2-compiled-backends')
  assert.equal(ahp.onViolation, 'alert')
  assert.equal(ahp.feedback.nonRetroactiveTightening, true)
  assert.equal(ahp.supervision.l1Deterministic.enabled, true)
  assert.ok(ahp.supervision.l1Deterministic.denyPatterns.length > 0)

  const ledger = eventsOf(fx.project)
  const compiled = ledger.filter((row) => row.event === 'policy:compiled').at(-1)
  assert.ok(compiled)
  assert.equal(compiled.scope, 'project')
  assert.equal(compiled.preset, 'balanced')
  assert.equal(compiled.policyHash, payload.compiledPolicies.policyHash)
  assert.deepEqual(compiled.targets, [...POLICY_TARGETS])
  assert.equal(compiled.files.length, 5)
  for (const file of compiled.files) {
    assert.ok(POLICY_TARGETS.includes(file.target))
    assert.equal(fs.existsSync(file.path), true)
    assert.equal(sha256(fs.readFileSync(file.path, 'utf8')), file.sha256)
    assert.match(file.enforcementTier, /^tier[12]-/)
  }
})

test('SPEC-31 strict, balanced and permissive presets compile different policies', (t) => {
  const results = {}
  for (const preset of ['strict', 'balanced', 'permissive']) {
    const fx = makeWorkspace(t, `nebis-spec31-${preset}-`)
    runCli(['init', '--scope', 'project', '--preset', preset, '--json'], {
      cwd: fx.project,
      env: fx.env,
      expectExit: 0,
    })
    writeSkill(path.join(fx.project, '.nebis'), 'demo', skillBody('demo'), {
      'skill-manifest.json': CAPABILITY_MANIFEST,
    })
    runCli(['skills', 'pin', '--write', '--json'], { cwd: fx.project, env: fx.env, expectExit: 0 })
    runCli(['export', '--scope', 'project', '--policy-target', 'all', '--write', '--json'], {
      cwd: fx.project,
      env: fx.env,
      expectExit: 0,
    })
    const dir = policyDir(fx.project)
    results[preset] = {
      codex: JSON.parse(fs.readFileSync(path.join(dir, 'codex.json'), 'utf8')),
      gateway: JSON.parse(fs.readFileSync(path.join(dir, 'mcp-gateway.json'), 'utf8')),
      ahp: JSON.parse(fs.readFileSync(path.join(dir, 'ahp.json'), 'utf8')),
      claude: JSON.parse(fs.readFileSync(path.join(dir, 'claude-code.json'), 'utf8')),
    }
  }

  assert.equal(results.strict.ahp.onViolation, 'quarantine')
  assert.equal(results.balanced.ahp.onViolation, 'alert')
  assert.equal(results.permissive.ahp.onViolation, 'log')
  assert.equal(results.strict.ahp.nebisMeta.preset, 'strict')

  assert.equal(results.strict.codex.sandboxMode, 'read-only')
  assert.equal(results.strict.codex.approvalPolicy, 'untrusted')
  assert.equal(results.strict.codex.networkAccess, false)
  assert.equal(results.balanced.codex.sandboxMode, 'workspace-write')
  assert.equal(results.balanced.codex.approvalPolicy, 'on-request')
  assert.equal(results.balanced.codex.networkAccess, true)
  assert.equal(results.permissive.codex.approvalPolicy, 'never')

  assert.ok(results.strict.gateway.taintFirewall.rules.every((rule) => rule.action === 'block'))
  assert.ok(results.balanced.gateway.taintFirewall.rules.some((rule) => rule.action === 'alert'))
  assert.ok(results.permissive.gateway.taintFirewall.rules.every((rule) => rule.action === 'alert'))
  assert.notEqual(results.strict.gateway.leases.ttlSeconds, results.permissive.gateway.leases.ttlSeconds)

  assert.equal(results.strict.ahp.supervision.l2SemanticEscalation.enabled, true)
  assert.equal(results.balanced.ahp.supervision.l2SemanticEscalation.enabled, true)
  assert.equal(results.permissive.ahp.supervision.l2SemanticEscalation.enabled, false)
  assert.notEqual(results.strict.claude.permissions.defaultMode, results.permissive.claude.permissions.defaultMode)
})

test('SPEC-31 tampered pinned local skill fails closed on --write and writes no policies', (t) => {
  const fx = makeWorkspace(t)
  runCli(['init', '--scope', 'project', '--json'], { cwd: fx.project, env: fx.env, expectExit: 0 })
  const skillDir = writeSkill(path.join(fx.project, '.nebis'), 'demo', skillBody('demo'), {
    'skill-manifest.json': CAPABILITY_MANIFEST,
    'scripts/helper.sh': '#!/bin/sh\necho helper\n',
  })
  runCli(['skills', 'pin', '--write', '--json'], { cwd: fx.project, env: fx.env, expectExit: 0 })
  fs.appendFileSync(path.join(skillDir, 'scripts', 'helper.sh'), 'echo tampered\n')

  const res = runCli(['export', '--scope', 'project', '--policy-target', 'all', '--write', '--json'], {
    cwd: fx.project,
    env: fx.env,
    expectExit: 3,
  })
  const payload = jsonOf(res)
  assert.equal(payload.code, 3)
  assert.match(payload.error, /local skill lock/)
  assert.equal(fs.existsSync(policyDir(fx.project)), false)

  const admission = eventsOf(fx.project).filter((row) => row.event === 'skill:admission').at(-1)
  assert.ok(admission)
  assert.equal(admission.ok, false)
  assert.ok(admission.decisions.some((decision) => decision.skill === 'demo' && decision.admission === 'denied'))
  assert.equal(eventsOf(fx.project).some((row) => row.event === 'policy:compiled'), false)
})

test('SPEC-31 denied team skill fails closed on --write and writes no policies', (t) => {
  const fx = makeWorkspace(t)
  const team = path.join(fx.root, 'team')
  fs.mkdirSync(path.join(team, 'assets'), { recursive: true })
  fs.writeFileSync(path.join(team, 'assets', 'index.json'), JSON.stringify({ pages: {} }))
  const badBody = skillBody('bad')
  writeSkill(team, 'bad', badBody)
  fs.writeFileSync(
    path.join(team, 'nebis-team.json'),
    JSON.stringify({
      schema: 1,
      id: 'team-spec31',
      name: 'Spec 31 Team',
      version: '1.0.0',
      policy: { skills: { deniedSkills: ['bad'] } },
      skills: { bad: { status: 'published', sha256: sha256(badBody) } },
    }, null, 2) + '\n',
  )
  const env = { ...fx.env, NEBIS_TEAM_DIR: team }
  runCli(['init', '--scope', 'project', '--json'], { cwd: fx.project, env, expectExit: 0 })

  const res = runCli(['export', '--scope', 'project', '--policy-target', 'all', '--write', '--json'], {
    cwd: fx.project,
    env,
    expectExit: 3,
  })
  const payload = jsonOf(res)
  assert.equal(payload.code, 3)
  assert.match(payload.error, /team skill admission refused/)
  assert.equal(fs.existsSync(policyDir(fx.project)), false)

  const admission = eventsOf(fx.project).filter((row) => row.event === 'skill:admission').at(-1)
  assert.ok(admission)
  assert.equal(admission.ok, false)
  assert.ok(admission.decisions.some((decision) => decision.skill === 'bad' && decision.admission === 'denied'))
  assert.equal(eventsOf(fx.project).some((row) => row.event === 'policy:compiled'), false)
})

test('SPEC-31 invalid --policy-target exits 2 without writing', (t) => {
  const fx = makeWorkspace(t)
  runCli(['init', '--scope', 'project', '--json'], { cwd: fx.project, env: fx.env, expectExit: 0 })
  const res = runCli(['export', '--scope', 'project', '--policy-target', 'bogus', '--json'], {
    cwd: fx.project,
    env: fx.env,
    expectExit: 2,
  })
  const payload = jsonOf(res)
  assert.equal(payload.code, 2)
  assert.match(payload.error, /invalid --policy-target/)
  assert.equal(fs.existsSync(policyDir(fx.project)), false)
  assert.equal(
    runCli(['export', '--scope', 'project', '--policy-target', 'codex,unknown', '--json'], {
      cwd: fx.project,
      env: fx.env,
      expectExit: 2,
    }).status,
    2,
  )
})
