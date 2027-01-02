/**
 * SPEC-38: native protocol alignment and extended policy targets.
 */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import {
  ALL_POLICY_TARGETS,
  EXTENDED_POLICY_TARGETS,
  POLICY_FILENAMES,
  POLICY_TARGETS,
  TARGET_ENFORCEMENT_TIER,
  compilePolicies,
  detectEnforcementTier,
  parsePolicyTargets,
} from '../dist/policy-compiler.js'

const cliRoot = fileURLToPath(new URL('../', import.meta.url))
const repoRoot = path.resolve(cliRoot, '..', '..')
const cli = path.join(cliRoot, 'bin', 'nebis.mjs')
const verifyScript = path.join(repoRoot, 'scripts', 'verify-runtime-backends.mjs')

function cleanEnv(extra = {}) {
  const env = { ...process.env, ...extra }
  for (const key of Object.keys(env)) {
    if (/^(?:NEBIS_|DSH_)/.test(key) && !(key in extra)) delete env[key]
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

function makeWorkspace(t, prefix = 'nebis-spec38-') {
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

function compileInput(overrides = {}) {
  return {
    skills: [{
      skill: 'demo',
      scope: 'project',
      admission: 'admitted',
      packageDigest: `sha256:${'a'.repeat(64)}`,
      dependencies: { digest: `sha256:${'b'.repeat(64)}` },
      capabilities: {
        status: 'allowed',
        digest: `sha256:${'c'.repeat(64)}`,
        manifest: {
          declared: true,
          fs: { read: ['README.md'], write: ['out'] },
          net: { egress: ['api.github.com'] },
          exec: { mode: 'workspace', commands: ['npm test'] },
          secrets: { env: ['GITHUB_TOKEN'] },
          mcp: { servers: ['filesystem'], tools: ['read_file'] },
        },
      },
    }],
    preset: 'balanced',
    policyHash: 'd'.repeat(64),
    teamId: 'team-x',
    generatedAt: '2027-01-01T00:00:00.000Z',
    ...overrides,
  }
}

function targetMap(artifacts) {
  return Object.fromEntries(artifacts.map((artifact) => [artifact.target, artifact]))
}

test('SPEC-38 core and extended policy target surfaces stay backward compatible', () => {
  assert.deepEqual([...POLICY_TARGETS], ['claude-code', 'codex', 'openshell', 'mcp-gateway', 'ahp'])
  assert.deepEqual([...EXTENDED_POLICY_TARGETS], ['opencode', 'codex-rules', 'openshell-v1', 'mcp-cedar'])
  assert.deepEqual([...ALL_POLICY_TARGETS], [...POLICY_TARGETS, ...EXTENDED_POLICY_TARGETS])
  assert.equal(ALL_POLICY_TARGETS.length, 9)
  assert.deepEqual(parsePolicyTargets('all'), [...POLICY_TARGETS])
  assert.deepEqual(parsePolicyTargets('all-extended'), [...ALL_POLICY_TARGETS])
  assert.deepEqual(parsePolicyTargets(' codex-rules , opencode '), ['codex-rules', 'opencode'])
  assert.deepEqual(parsePolicyTargets('mcp-cedar,openshell-v1,codex-rules,opencode'), [
    'mcp-cedar',
    'openshell-v1',
    'codex-rules',
    'opencode',
  ])
  assert.equal(parsePolicyTargets('bogus'), null)
  assert.equal(parsePolicyTargets('codex,not-a-target'), null)
  assert.equal(parsePolicyTargets(''), null)

  assert.equal(POLICY_FILENAMES.opencode, 'opencode.json')
  assert.equal(POLICY_FILENAMES['codex-rules'], 'codex.rules')
  assert.equal(POLICY_FILENAMES['openshell-v1'], 'openshell-v1.yaml')
  assert.equal(POLICY_FILENAMES['mcp-cedar'], 'mcp-gateway.cedar')
  assert.equal(TARGET_ENFORCEMENT_TIER.opencode, 'tier1-host-native')
  assert.equal(TARGET_ENFORCEMENT_TIER['codex-rules'], 'tier1-host-native')
  assert.equal(TARGET_ENFORCEMENT_TIER['openshell-v1'], 'tier2-compiled-backends')
  assert.equal(TARGET_ENFORCEMENT_TIER['mcp-cedar'], 'tier2-compiled-backends')

  const core = compilePolicies(compileInput())
  assert.equal(core.length, 5)
  assert.deepEqual(core.map((artifact) => artifact.target), [...POLICY_TARGETS])
  const all = compilePolicies(compileInput(), ALL_POLICY_TARGETS)
  assert.equal(all.length, 9)
  assert.deepEqual(all.map((artifact) => artifact.target), [...ALL_POLICY_TARGETS])
  for (const artifact of all) {
    assert.equal(artifact.filename, POLICY_FILENAMES[artifact.target])
    assert.equal(artifact.enforcementTier, TARGET_ENFORCEMENT_TIER[artifact.target])
    assert.match(artifact.sha256, /^[a-f0-9]{64}$/)
  }

  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'nebis-spec38-tier-')))
  try {
    const policies = path.join(root, 'policies')
    fs.mkdirSync(policies, { recursive: true })
    for (const [target, expected] of [
      ['openshell-v1', 'tier2-compiled-backends'],
      ['mcp-cedar', 'tier2-compiled-backends'],
      ['opencode', 'tier1-host-native'],
      ['codex-rules', 'tier1-host-native'],
    ]) {
      const dir = path.join(root, target)
      fs.mkdirSync(path.join(dir, 'policies'), { recursive: true })
      fs.writeFileSync(path.join(dir, 'policies', POLICY_FILENAMES[target]), 'x\n')
      assert.equal(detectEnforcementTier(dir), expected)
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('SPEC-38 Claude Code sandbox block compiles per preset and host wiring manages or preserves it', (t) => {
  const strict = targetMap(compilePolicies(compileInput({ preset: 'strict' }), ['claude-code']))['claude-code']
  const balanced = targetMap(compilePolicies(compileInput({ preset: 'balanced' }), ['claude-code']))['claude-code']
  const permissive = targetMap(compilePolicies(compileInput({ preset: 'permissive' }), ['claude-code']))['claude-code']
  const strictJson = JSON.parse(strict.content)
  const balancedJson = JSON.parse(balanced.content)
  const permissiveJson = JSON.parse(permissive.content)
  assert.deepEqual(strictJson.sandbox, {
    enabled: true,
    allowUnsandboxedCommands: false,
    filesystem: { allowWrite: ['out'] },
    network: { strictAllowlist: true, allowedDomains: ['api.github.com'] },
  })
  assert.deepEqual(balancedJson.sandbox, strictJson.sandbox)
  assert.deepEqual(strictJson.permissions, {
    defaultMode: 'plan',
    allow: strictJson.permissions.allow,
    deny: strictJson.permissions.deny,
  })
  assert.ok(strictJson.skills.admitted.includes('demo'))
  assert.equal(strictJson.nebisMeta.schema, 'nebis-compiled-policy/v1')
  assert.equal(permissiveJson.sandbox.enabled, false)
  assert.equal(permissiveJson.sandbox.allowUnsandboxedCommands, true)
  assert.equal(permissiveJson.sandbox.network.strictAllowlist, false)

  // Managed sandbox: absent original sandbox is added and cleanly removed on uninstall.
  {
    const fx = makeWorkspace(t, 'nebis-spec38-claude-manage-')
    runCli(['init', '--scope', 'project', '--preset', 'strict', '--json'], { cwd: fx.project, env: fx.env, expectExit: 0 })
    writeSkill(path.join(fx.project, '.nebis'), 'demo', skillBody('demo'), { 'skill-manifest.json': capabilityManifest() })
    runCli(['skills', 'pin', '--write', '--json'], { cwd: fx.project, env: fx.env, expectExit: 0 })
    const claudeDir = path.join(fx.project, '.claude')
    fs.mkdirSync(claudeDir, { recursive: true })
    const settingsFile = path.join(claudeDir, 'settings.local.json')
    const original = {
      model: 'sonnet',
      env: { FOO: 'bar' },
      permissions: { allow: ['Read(USER.md)'], deny: ['Read(secret.txt)'] },
    }
    fs.writeFileSync(settingsFile, `${JSON.stringify(original, null, 2)}\n`)

    const wired = runCli(
      ['export', '--scope', 'project', '--policy-target', 'claude-code', '--apply-host-policy', '--write', '--json'],
      { cwd: fx.project, env: fx.env, expectExit: 0 },
    )
    assert.equal(jsonOf(wired).hostPolicyWiring.written, true)
    const compiled = JSON.parse(fs.readFileSync(path.join(fx.project, '.nebis', 'policies', 'claude-code.json'), 'utf8'))
    const after = JSON.parse(fs.readFileSync(settingsFile, 'utf8'))
    assert.deepEqual(after.sandbox, compiled.sandbox)
    assert.equal(after.model, 'sonnet')
    assert.deepEqual(after.env, { FOO: 'bar' })
    const stateFile = path.join(fx.project, '.nebis', 'policies', 'host-policy-state.json')
    const state = JSON.parse(fs.readFileSync(stateFile, 'utf8'))
    assert.equal(state.hosts['claude-code'].managedSandbox, true)

    runCli(
      ['export', '--scope', 'project', '--policy-target', 'claude-code', '--apply-host-policy', '--uninstall', '--write', '--json'],
      { cwd: fx.project, env: fx.env, expectExit: 0 },
    )
    assert.deepEqual(JSON.parse(fs.readFileSync(settingsFile, 'utf8')), original)
    assert.equal(JSON.parse(fs.readFileSync(stateFile, 'utf8')).hosts['claude-code'], undefined)
  }

  // User-defined sandbox: left untouched on wiring and uninstall.
  {
    const fx = makeWorkspace(t, 'nebis-spec38-claude-user-sandbox-')
    runCli(['init', '--scope', 'project', '--json'], { cwd: fx.project, env: fx.env, expectExit: 0 })
    writeSkill(path.join(fx.project, '.nebis'), 'demo', skillBody('demo'), { 'skill-manifest.json': capabilityManifest() })
    runCli(['skills', 'pin', '--write', '--json'], { cwd: fx.project, env: fx.env, expectExit: 0 })
    const claudeDir = path.join(fx.project, '.claude')
    fs.mkdirSync(claudeDir, { recursive: true })
    const settingsFile = path.join(claudeDir, 'settings.local.json')
    const customSandbox = { enabled: false, allowUnsandboxedCommands: true, custom: 'keep-me' }
    const original = {
      model: 'opus',
      sandbox: customSandbox,
      permissions: { allow: ['Read(USER.md)'], deny: [] },
    }
    fs.writeFileSync(settingsFile, `${JSON.stringify(original, null, 2)}\n`)

    const wired = runCli(
      ['export', '--scope', 'project', '--policy-target', 'claude-code', '--apply-host-policy', '--write', '--json'],
      { cwd: fx.project, env: fx.env, expectExit: 0 },
    )
    assert.equal(jsonOf(wired).hostPolicyWiring.written, true)
    const after = JSON.parse(fs.readFileSync(settingsFile, 'utf8'))
    assert.deepEqual(after.sandbox, customSandbox)
    const stateFile = path.join(fx.project, '.nebis', 'policies', 'host-policy-state.json')
    assert.equal(JSON.parse(fs.readFileSync(stateFile, 'utf8')).hosts['claude-code'].managedSandbox, false)

    runCli(
      ['export', '--scope', 'project', '--policy-target', 'claude-code', '--apply-host-policy', '--uninstall', '--write', '--json'],
      { cwd: fx.project, env: fx.env, expectExit: 0 },
    )
    assert.deepEqual(JSON.parse(fs.readFileSync(settingsFile, 'utf8')), original)
  }
})

test('SPEC-38 openshell-v1.yaml conforms to the official schema with metadata comments', (t) => {
  const artifacts = targetMap(compilePolicies({
    ...compileInput({ preset: 'strict' }),
    skills: [{
      skill: 'demo',
      scope: 'project',
      admission: 'admitted',
      capabilities: {
        manifest: {
          declared: true,
          fs: { read: ['README.md', '/etc/hosts', '../escape'], write: ['out'] },
          net: { egress: ['https://api.github.com/v1', '*.example.com', '*'] },
          exec: { mode: 'workspace', commands: ['npm test'] },
          secrets: { env: [] },
          mcp: { servers: [], tools: [] },
        },
      },
    }],
  }, ['openshell-v1']))
  const yaml = artifacts['openshell-v1'].content
  assert.match(
    yaml,
    /^# nebis-meta: schema=nebis-compiled-policy\/v1 target=openshell-v1 preset=strict policyHash=d{64} generatedAt=2027-01-01T00:00:00\.000Z$/m,
  )
  assert.match(yaml, /^# nebis-skills: demo$/m)
  const topKeys = []
  for (const line of yaml.split('\n')) {
    if (!line || line.startsWith('#') || /^\s/.test(line)) continue
    const match = /^([A-Za-z0-9_]+):/.exec(line)
    if (match) topKeys.push(match[1])
  }
  assert.deepEqual(topKeys, ['version', 'filesystem_policy', 'landlock', 'process', 'network_policies'])
  assert.match(yaml, /^version: 1$/m)
  assert.match(yaml, /^filesystem_policy:\n  include_workdir: false\n  read_only:\n    - \/etc\/hosts\n    - \/workspace\/README\.md\n  read_write:\n    - \/workspace\/out$/m)
  assert.equal(yaml.includes('../escape'), false)
  assert.match(yaml, /^landlock:\n  compatibility: hard_requirement$/m)
  assert.match(yaml, /^process:\n  user: sandbox\n  group: sandbox$/m)
  assert.match(yaml, /^network_policies:$/m)
  assert.match(yaml, /^  egress_api_github_com:$/m)
  assert.match(yaml, /^  egress_example_com:$/m)
  assert.equal(yaml.includes("host: '*'"), false, 'strict must skip wildcard * egress')
  assert.equal(/^  egress_host:/m.test(yaml), false)
  // Exact rule body fields.
  assert.match(yaml, /^      - host: api\.github\.com$/m)
  assert.match(yaml, /^        port: 443$/m)
  assert.match(yaml, /^        protocol: rest$/m)
  assert.match(yaml, /^        enforcement: enforce$/m)
  assert.match(yaml, /^        access: read-only$/m)
  assert.match(yaml, /^      - path: \/usr\/bin\/curl$/m)

  const balanced = targetMap(compilePolicies(compileInput({ preset: 'balanced' }), ['openshell-v1']))['openshell-v1'].content
  assert.match(balanced, /^landlock:\n  compatibility: best_effort$/m)
  assert.match(balanced, /^        enforcement: enforce$/m)
  assert.match(balanced, /^        access: read-write$/m)
  const permissive = targetMap(compilePolicies(compileInput({ preset: 'permissive' }), ['openshell-v1']))['openshell-v1'].content
  assert.match(permissive, /^        enforcement: audit$/m)
  assert.match(permissive, /^        access: read-write$/m)
  const empty = targetMap(compilePolicies({
    ...compileInput(),
    skills: [{
      skill: 'demo',
      admission: 'admitted',
      capabilities: { manifest: { declared: true, fs: { read: [], write: [] }, net: { egress: [] }, exec: { mode: 'none', commands: [] }, secrets: { env: [] }, mcp: { servers: [], tools: [] } } },
    }],
  }, ['openshell-v1']))['openshell-v1'].content
  assert.match(empty, /^network_policies: \{\}$/m)

  // CLI writes the artifact to the documented filename.
  const fx = makeWorkspace(t, 'nebis-spec38-openshell-v1-')
  runCli(['init', '--scope', 'project', '--json'], { cwd: fx.project, env: fx.env, expectExit: 0 })
  writeSkill(path.join(fx.project, '.nebis'), 'demo', skillBody('demo'), { 'skill-manifest.json': capabilityManifest() })
  runCli(['export', '--scope', 'project', '--policy-target', 'openshell-v1', '--write', '--json'], {
    cwd: fx.project,
    env: fx.env,
    expectExit: 0,
  })
  const written = path.join(fx.project, '.nebis', 'policies', 'openshell-v1.yaml')
  assert.equal(fs.existsSync(written), true)
  assert.match(fs.readFileSync(written, 'utf8'), /^# nebis-meta: /m)
})

test('SPEC-38 codex-rules generates Starlark execpolicy and wires safely to .codex/rules/nebis.rules', (t) => {
  const artifacts = targetMap(compilePolicies({
    ...compileInput({ preset: 'strict' }),
    skills: [
      {
        skill: 'demo',
        scope: 'project',
        admission: 'admitted',
        capabilities: {
          manifest: {
            declared: true,
            fs: { read: [], write: [] },
            net: { egress: [] },
            exec: { mode: 'workspace', commands: ['npm test', 'sudo', '*'] },
            secrets: { env: [] },
            mcp: { servers: [], tools: [] },
          },
        },
      },
      {
        skill: 'bad',
        scope: 'project',
        admission: 'denied',
        capabilities: { manifest: { declared: true, fs: { read: [], write: [] }, net: { egress: [] }, exec: { mode: 'none', commands: [] }, secrets: { env: [] }, mcp: { servers: [], tools: [] } } },
      },
    ],
  }, ['codex-rules']))
  const rules = artifacts['codex-rules'].content
  assert.ok(rules.startsWith(
    '# nebis-managed-policy: nebis-compiled-policy/v1\n# target: codex-rules\n# preset: strict\n# policyHash: ' + 'd'.repeat(64) + '\n',
  ))
  assert.match(rules, /^# denied-skill: bad$/m)
  assert.match(
    rules,
    /^prefix_rule\(pattern=\["sudo"\], decision="forbidden", justification="nebis preset=strict denied command"\)$/m,
  )
  assert.match(
    rules,
    /^prefix_rule\(pattern=\["rm", "-rf", "\/"\], decision="forbidden", justification="nebis preset=strict denied command"\)$/m,
  )
  assert.match(
    rules,
    /^prefix_rule\(pattern=\["npm", "test"\], decision="allow", justification="nebis declared skill capability"\)$/m,
  )
  assert.equal(rules.includes('pattern=["sudo"], decision="allow"'), false)
  for (const line of rules.split('\n')) {
    if (!line || line.startsWith('#')) continue
    assert.match(line, /^prefix_rule\(pattern=\[.*\], decision="(?:allow|prompt|forbidden)", justification=".*"\)$/)
  }

  const fx = makeWorkspace(t, 'nebis-spec38-codex-rules-')
  runCli(['init', '--scope', 'project', '--json'], { cwd: fx.project, env: fx.env, expectExit: 0 })
  writeSkill(path.join(fx.project, '.nebis'), 'demo', skillBody('demo'), { 'skill-manifest.json': capabilityManifest() })
  runCli(['skills', 'pin', '--write', '--json'], { cwd: fx.project, env: fx.env, expectExit: 0 })
  const targetFile = path.join(fx.project, '.codex', 'rules', 'nebis.rules')
  const wired = runCli(
    ['export', '--scope', 'project', '--policy-target', 'codex-rules', '--apply-host-policy', '--write', '--json'],
    { cwd: fx.project, env: fx.env, expectExit: 0 },
  )
  assert.equal(jsonOf(wired).hostPolicyWiring.written, true)
  assert.equal(fs.existsSync(targetFile), true)
  const wiredText = fs.readFileSync(targetFile, 'utf8')
  assert.ok(wiredText.startsWith('# nebis-managed-policy: nebis-compiled-policy/v1\n'))
  assert.match(wiredText, /^prefix_rule\(pattern=\["sudo"\], decision="forbidden"/m)
  const stateFile = path.join(fx.project, '.nebis', 'policies', 'host-policy-state.json')
  assert.equal(JSON.parse(fs.readFileSync(stateFile, 'utf8')).hosts['codex-rules'].targetFile, targetFile)

  const again = runCli(
    ['export', '--scope', 'project', '--policy-target', 'codex-rules', '--apply-host-policy', '--write', '--json'],
    { cwd: fx.project, env: fx.env, expectExit: 0 },
  )
  assert.equal(jsonOf(again).hostPolicyWiring.written, false)
  assert.equal(fs.readFileSync(targetFile, 'utf8'), wiredText)

  runCli(
    ['export', '--scope', 'project', '--policy-target', 'codex-rules', '--apply-host-policy', '--uninstall', '--write', '--json'],
    { cwd: fx.project, env: fx.env, expectExit: 0 },
  )
  assert.equal(fs.existsSync(targetFile), false)
  assert.equal(JSON.parse(fs.readFileSync(stateFile, 'utf8')).hosts['codex-rules'], undefined)

  // Unmanaged file is refused and never overwritten, then left alone on uninstall.
  const fx2 = makeWorkspace(t, 'nebis-spec38-codex-rules-unmanaged-')
  runCli(['init', '--scope', 'project', '--json'], { cwd: fx2.project, env: fx2.env, expectExit: 0 })
  writeSkill(path.join(fx2.project, '.nebis'), 'demo', skillBody('demo'), { 'skill-manifest.json': capabilityManifest() })
  const rulesDir = path.join(fx2.project, '.codex', 'rules')
  fs.mkdirSync(rulesDir, { recursive: true })
  const unmanagedFile = path.join(rulesDir, 'nebis.rules')
  const unmanagedText = 'prefix_rule(pattern=["echo"], decision="allow", justification="user")\n'
  fs.writeFileSync(unmanagedFile, unmanagedText)
  const refused = runCli(
    ['export', '--scope', 'project', '--policy-target', 'codex-rules', '--apply-host-policy', '--write', '--json'],
    { cwd: fx2.project, env: fx2.env, expectExit: 3 },
  )
  assert.match(jsonOf(refused).error, /unmanaged|nebis-compiled-policy/i)
  assert.equal(fs.readFileSync(unmanagedFile, 'utf8'), unmanagedText)
  assert.equal(fs.existsSync(`${unmanagedFile}.bak`), false)
  assert.equal(fs.existsSync(path.join(fx2.project, '.nebis', 'policies', 'codex.rules')), false)
  runCli(
    ['export', '--scope', 'project', '--policy-target', 'codex-rules', '--apply-host-policy', '--uninstall', '--write', '--json'],
    { cwd: fx2.project, env: fx2.env, expectExit: 0 },
  )
  assert.equal(fs.readFileSync(unmanagedFile, 'utf8'), unmanagedText)
})

test('SPEC-38 opencode emits ordered V2 permissions/policies and merges safely into opencode.json', (t) => {
  const strict = JSON.parse(targetMap(compilePolicies({
    ...compileInput({ preset: 'strict' }),
    skills: [
      {
        skill: 'demo',
        scope: 'project',
        admission: 'admitted',
        capabilities: {
          manifest: {
            declared: true,
            fs: { read: ['README.md', 'workspace'], write: ['out'] },
            net: { egress: ['api.github.com'] },
            exec: { mode: 'workspace', commands: ['npm test', 'sudo', '*'] },
            secrets: { env: [] },
            mcp: { servers: [], tools: [] },
          },
        },
      },
      {
        skill: 'blocked',
        scope: 'project',
        admission: 'denied',
        capabilities: { manifest: { declared: true, fs: { read: [], write: [] }, net: { egress: [] }, exec: { mode: 'none', commands: [] }, secrets: { env: [] }, mcp: { servers: [], tools: [] } } },
      },
    ],
  }, ['opencode']))['opencode'].content)
  assert.equal(strict.nebisMeta.target, 'opencode')
  assert.equal(strict.nebisMeta.enforcementTier, 'tier1-host-native')
  assert.deepEqual(strict.skills, { admitted: ['demo'], denied: ['blocked'] })
  assert.deepEqual(strict.permissions[0], { action: 'shell', resource: '*', effect: 'deny' })
  const allowIndex = strict.permissions.findIndex(
    (rule) => rule.action === 'shell' && rule.resource === 'npm test' && rule.effect === 'allow',
  )
  const denyIndex = strict.permissions.findIndex(
    (rule) => rule.action === 'shell' && rule.resource === 'sudo*' && rule.effect === 'deny',
  )
  assert.ok(allowIndex > 0)
  assert.ok(denyIndex > allowIndex, 'deny rules must follow allows for last-match-wins')
  assert.ok(strict.permissions.some((rule) => rule.action === 'read' && rule.resource === 'README.md' && rule.effect === 'allow'))
  assert.ok(strict.permissions.some((rule) => rule.action === 'read' && rule.resource === 'workspace/**' && rule.effect === 'allow'))
  assert.ok(strict.permissions.some((rule) => rule.action === 'write' && rule.resource === 'out' && rule.effect === 'allow'))
  assert.ok(strict.permissions.some((rule) => rule.action === 'edit' && rule.resource === 'out' && rule.effect === 'allow'))
  assert.ok(strict.permissions.some((rule) => rule.action === 'webfetch' && rule.resource === 'api.github.com' && rule.effect === 'allow'))
  assert.ok(strict.permissions.some((rule) => rule.action === 'skill' && rule.resource === 'blocked' && rule.effect === 'deny'))
  const tail = strict.permissions.slice(-9)
  for (const rule of tail) assert.equal(rule.effect, 'deny')
  for (const resource of ['~/.ssh/**', '~/.aws/**', '**/.env*']) {
    assert.ok(strict.permissions.some((rule) => rule.action === 'read' && rule.resource === resource && rule.effect === 'deny'))
    assert.ok(strict.permissions.some((rule) => rule.action === 'edit' && rule.resource === resource && rule.effect === 'deny'))
    assert.ok(strict.policies.some((rule) => rule.action === 'read' && rule.resource === resource && rule.effect === 'deny'))
  }
  assert.deepEqual(strict.policies[0], { action: 'skill.use', resource: 'blocked', effect: 'deny' })
  const balanced = JSON.parse(targetMap(compilePolicies(compileInput({ preset: 'balanced' }), ['opencode']))['opencode'].content)
  assert.equal(balanced.permissions[0].effect, 'ask')
  const permissive = JSON.parse(targetMap(compilePolicies(compileInput({ preset: 'permissive' }), ['opencode']))['opencode'].content)
  assert.equal(permissive.permissions[0].effect, 'allow')

  // Merge preserves user fields and restores exact original config on uninstall.
  const fx = makeWorkspace(t, 'nebis-spec38-opencode-')
  runCli(['init', '--scope', 'project', '--json'], { cwd: fx.project, env: fx.env, expectExit: 0 })
  writeSkill(path.join(fx.project, '.nebis'), 'demo', skillBody('demo'), { 'skill-manifest.json': capabilityManifest() })
  runCli(['skills', 'pin', '--write', '--json'], { cwd: fx.project, env: fx.env, expectExit: 0 })
  const opencodeFile = path.join(fx.project, 'opencode.json')
  const userPermission = { action: 'shell', resource: 'ls', effect: 'allow' }
  const userPolicy = { action: 'read', resource: 'docs/**', effect: 'allow' }
  const original = {
    $schema: 'https://opencode.ai/config.json',
    model: 'test-model',
    provider: { custom: { baseURL: 'http://localhost' } },
    permissions: [userPermission],
    policies: [userPolicy],
  }
  const originalText = `${JSON.stringify(original, null, 2)}\n`
  fs.writeFileSync(opencodeFile, originalText)

  const wired = runCli(
    ['export', '--scope', 'project', '--policy-target', 'opencode', '--apply-host-policy', '--write', '--json'],
    { cwd: fx.project, env: fx.env, expectExit: 0 },
  )
  assert.equal(jsonOf(wired).hostPolicyWiring.written, true)
  const after = JSON.parse(fs.readFileSync(opencodeFile, 'utf8'))
  assert.equal(after.$schema, original.$schema)
  assert.equal(after.model, 'test-model')
  assert.deepEqual(after.provider, original.provider)
  assert.deepEqual(after.permissions[0], userPermission)
  assert.deepEqual(after.policies[0], userPolicy)
  assert.ok(after.permissions.length > 1)
  assert.ok(after.permissions.some((rule) => rule.action === 'shell' && rule.resource === 'sudo*' && rule.effect === 'deny'))
  assert.ok(after.policies.some((rule) => rule.action === 'read' && rule.resource === '~/.ssh/**' && rule.effect === 'deny'))
  const stateFile = path.join(fx.project, '.nebis', 'policies', 'host-policy-state.json')
  const state = JSON.parse(fs.readFileSync(stateFile, 'utf8'))
  assert.equal(state.hosts.opencode.targetFile, opencodeFile)
  assert.ok(state.hosts.opencode.managedPermissions.length > 0)
  assert.ok(state.hosts.opencode.managedPolicies.length > 0)

  const again = runCli(
    ['export', '--scope', 'project', '--policy-target', 'opencode', '--apply-host-policy', '--write', '--json'],
    { cwd: fx.project, env: fx.env, expectExit: 0 },
  )
  assert.equal(jsonOf(again).hostPolicyWiring.written, false)
  assert.deepEqual(JSON.parse(fs.readFileSync(opencodeFile, 'utf8')), after)

  runCli(
    ['export', '--scope', 'project', '--policy-target', 'opencode', '--apply-host-policy', '--uninstall', '--write', '--json'],
    { cwd: fx.project, env: fx.env, expectExit: 0 },
  )
  assert.deepEqual(JSON.parse(fs.readFileSync(opencodeFile, 'utf8')), original)
  assert.equal(JSON.parse(fs.readFileSync(stateFile, 'utf8')).hosts.opencode, undefined)

  // Corrupt JSON is refused and never modified.
  const backupPath = `${opencodeFile}.bak`
  const backupBefore = fs.existsSync(backupPath) ? fs.readFileSync(backupPath, 'utf8') : null
  fs.writeFileSync(opencodeFile, '{"model": "broken"\n')
  const brokenText = fs.readFileSync(opencodeFile, 'utf8')
  const refused = runCli(
    ['export', '--scope', 'project', '--policy-target', 'opencode', '--apply-host-policy', '--write', '--json'],
    { cwd: fx.project, env: fx.env, expectExit: 3 },
  )
  assert.match(jsonOf(refused).error, /not valid JSON/)
  assert.equal(fs.readFileSync(opencodeFile, 'utf8'), brokenText)
  const backupAfter = fs.existsSync(backupPath) ? fs.readFileSync(backupPath, 'utf8') : null
  assert.equal(backupAfter, backupBefore)

  // --tool opencode --apply-host-policy compiles and wires the opencode target.
  const fx2 = makeWorkspace(t, 'nebis-spec38-opencode-tool-')
  runCli(['init', '--scope', 'project', '--json'], { cwd: fx2.project, env: fx2.env, expectExit: 0 })
  writeSkill(path.join(fx2.project, '.nebis'), 'demo', skillBody('demo'), { 'skill-manifest.json': capabilityManifest() })
  runCli(['skills', 'pin', '--write', '--json'], { cwd: fx2.project, env: fx2.env, expectExit: 0 })
  const toolRes = runCli(
    ['export', '--scope', 'project', '--tool', 'opencode', '--apply-host-policy', '--write', '--json'],
    { cwd: fx2.project, env: fx2.env, expectExit: 0 },
  )
  const toolPayload = jsonOf(toolRes)
  assert.deepEqual(toolPayload.compiledPolicies.targets, ['opencode'])
  assert.deepEqual(toolPayload.hostPolicyWiring.targets.map((target) => target.target), ['opencode'])
  assert.equal(fs.existsSync(path.join(fx2.project, 'opencode.json')), true)
  assert.equal(fs.existsSync(path.join(fx2.project, '.nebis', 'policies', 'opencode.json')), true)
})

test('SPEC-38 mcp-cedar emits forbid rules before permit rules with clean string escaping', () => {
  const artifacts = targetMap(compilePolicies({
    ...compileInput({ preset: 'strict' }),
    skills: [
      {
        skill: 'demo',
        scope: 'project',
        admission: 'admitted',
        capabilities: {
          manifest: {
            declared: true,
            fs: { read: [], write: [] },
            net: { egress: [] },
            exec: { mode: 'none', commands: [] },
            secrets: { env: [] },
            mcp: { servers: ['github', 'filesystem'], tools: ['list_issues', 'read_file'] },
          },
        },
      },
      {
        skill: 'evil"skill\\x',
        scope: 'project',
        admission: 'denied',
        capabilities: {
          manifest: {
            declared: true,
            fs: { read: [], write: [] },
            net: { egress: [] },
            exec: { mode: 'none', commands: [] },
            secrets: { env: [] },
            mcp: { servers: ['evil-server'], tools: ['delete_all'] },
          },
        },
      },
    ],
  }, ['mcp-cedar']))
  const cedar = artifacts['mcp-cedar'].content
  assert.ok(cedar.startsWith('// nebis-managed-policy: nebis-compiled-policy/v1\n// policyHash: ' + 'd'.repeat(64) + '\n// preset: strict\n'))
  assert.ok(cedar.includes('action == Action::"tools/call"'))
  assert.ok(cedar.includes('principal'))
  const forbidIndex = cedar.indexOf('forbid (')
  const permitIndex = cedar.indexOf('permit (')
  assert.ok(forbidIndex >= 0)
  assert.ok(permitIndex > forbidIndex, 'all forbid rules must precede permit rules')
  assert.equal(cedar.indexOf('forbid (', permitIndex), -1)
  assert.ok(cedar.includes('McpServer::"evil-server"'))
  assert.ok(cedar.includes('McpTool::"delete_all"'))
  assert.ok(cedar.includes('Skill::"evil\\"skill\\\\x"'), 'Cedar string escaping for denied skill name')
  assert.ok(cedar.includes('McpServer::"github"'))
  assert.ok(cedar.includes('McpServer::"filesystem"'))
  assert.ok(cedar.includes('McpTool::"list_issues"'))
  assert.ok(cedar.includes('McpTool::"read_file"'))
  for (const line of cedar.split('\n')) {
    if (!line.startsWith('@id(')) continue
    assert.match(line, /^@id\("[a-z0-9_]+"\)$/)
  }
})

test('SPEC-38 verify-runtime-backends --json passes with extended native protocol checks', () => {
  const res = spawnSync(process.execPath, [verifyScript, '--backend', 'all', '--json'], {
    encoding: 'utf8',
    timeout: 120000,
    env: cleanEnv(),
  })
  assert.equal(res.status, 0, `stdout:\n${res.stdout}\nstderr:\n${res.stderr}`)
  const results = JSON.parse(res.stdout)
  assert.equal(results.length, 2)
  const byBackend = Object.fromEntries(results.map((result) => [result.backend, result]))
  assert.equal(byBackend.openshell.status, 'passed')
  assert.equal(byBackend.openshell.checks.openshellV1Schema, true)
  assert.equal(byBackend.openshell.checks.openshellV1Version, 1)
  assert.equal(byBackend.openshell.checks.openshellV1Landlock, 'hard_requirement')
  assert.equal(byBackend.openshell.checks.openshellV1NetworkRule, 'egress_api_github_com')
  assert.equal(byBackend.conduit.status, 'passed')
  assert.equal(byBackend.conduit.checks.codexRulesValid, true)
  assert.equal(byBackend.conduit.checks.opencodeOrderedPermissions, true)
  assert.equal(byBackend.conduit.checks.cedarForbidPermit, true)
})

test('SPEC-38 verify-runtime-backends --real runs openshell policy lint when binary is present', (t) => {
  const binDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'nebis-spec38-fake-openshell-')))
  t.after(() => fs.rmSync(binDir, { recursive: true, force: true }))
  let fake
  if (process.platform === 'win32') {
    const helper = path.join(binDir, 'check-openshell.mjs')
    fs.writeFileSync(
      helper,
      [
        "import fs from 'node:fs'",
        'const [cmd, sub, file] = process.argv.slice(2)',
        "if (cmd !== 'policy' || sub !== 'lint' || !file || !fs.existsSync(file)) process.exit(7)",
        "const lines = fs.readFileSync(file, 'utf8').split(/\\r?\\n/)",
        "process.exit(lines.includes('version: 1') ? 0 : 8)",
        '',
      ].join('\n'),
    )
    fake = path.join(binDir, 'openshell.cmd')
    fs.writeFileSync(fake, `@echo off\r\n"${process.execPath}" "${helper}" %*\r\n`, 'utf8')
  } else {
    fake = path.join(binDir, 'openshell')
    fs.writeFileSync(
      fake,
      '#!/bin/sh\nif [ "$1" = "policy" ] && [ "$2" = "lint" ] && [ -f "$3" ]; then\n  while IFS= read -r line; do\n    [ "$line" = "version: 1" ] && exit 0\n  done < "$3"\n  exit 8\nfi\nexit 7\n',
      { mode: 0o755 },
    )
  }
  const pathEnv = `${binDir}${path.delimiter}${process.env.PATH ?? ''}`
  const res = spawnSync(process.execPath, [verifyScript, '--backend', 'openshell', '--real', '--json'], {
    encoding: 'utf8',
    timeout: 120000,
    env: cleanEnv({ PATH: pathEnv, NEBIS_OPENSHELL_BIN: fake }),
  })
  assert.equal(res.status, 0, `stdout:\n${res.stdout}\nstderr:\n${res.stderr}`)
  const result = JSON.parse(res.stdout)
  assert.equal(result.backend, 'openshell')
  assert.equal(result.mode, 'real')
  assert.equal(result.status, 'passed')
  assert.equal(result.ok, true)
  assert.equal(result.skipped, false)
  assert.equal(result.lintExitCode, 0)
})
