/**
 * SPEC-34: Tier 1 host-native policy controlled wiring.
 */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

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

function makeWorkspace(t, prefix = 'nebis-spec34-') {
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

function eventsOf(project) {
  const file = path.join(project, '.nebis', 'ledger.jsonl')
  if (!fs.existsSync(file)) return []
  return fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line))
}

test('SPEC-34 preview --apply-host-policy writes nothing and reports exact target plans', (t) => {
  const fx = makeWorkspace(t)
  runCli(['init', '--scope', 'project', '--json'], { cwd: fx.project, env: fx.env, expectExit: 0 })
  writeSkill(path.join(fx.project, '.nebis'), 'demo', skillBody('demo'), {
    'skill-manifest.json': capabilityManifest(),
  })

  const res = runCli(
    ['export', '--scope', 'project', '--policy-target', 'claude-code,codex', '--apply-host-policy', '--json'],
    { cwd: fx.project, env: fx.env, expectExit: 0 },
  )
  const payload = jsonOf(res)
  assert.equal(payload.dryRun, true)
  const wiring = payload.hostPolicyWiring
  assert.ok(wiring)
  assert.equal(wiring.dryRun, true)
  assert.equal(wiring.written, false)
  assert.equal(wiring.wouldWrite, true)
  const claude = wiring.targets.find((target) => target.target === 'claude-code')
  assert.ok(claude)
  assert.equal(claude.targetFile, path.join(fx.project, '.claude', 'settings.local.json'))
  assert.equal(claude.wouldWrite, true)
  assert.ok(claude.added.includes('Skill(demo)'))
  assert.ok(claude.backupFile === null)
  const codex = wiring.targets.find((target) => target.target === 'codex')
  assert.ok(codex)
  assert.equal(codex.targetFile, path.join(fx.project, '.codex', 'nebis-policy.json'))
  assert.equal(codex.wouldWrite, true)
  assert.equal(fs.existsSync(path.join(fx.project, '.claude')), false)
  assert.equal(fs.existsSync(path.join(fx.project, '.codex')), false)
  assert.equal(fs.existsSync(path.join(fx.project, '.nebis', 'policies')), false)
  assert.equal(eventsOf(fx.project).some((event) => event.event === 'policy:host-wired'), false)
})

test('SPEC-34 claude-code merge preserves user settings, backs up, is idempotent, and unwires only managed entries', (t) => {
  const fx = makeWorkspace(t)
  runCli(['init', '--scope', 'project', '--json'], { cwd: fx.project, env: fx.env, expectExit: 0 })
  writeSkill(path.join(fx.project, '.nebis'), 'demo', skillBody('demo'), {
    'skill-manifest.json': capabilityManifest(),
  })
  runCli(['skills', 'pin', '--write', '--json'], { cwd: fx.project, env: fx.env, expectExit: 0 })

  const claudeDir = path.join(fx.project, '.claude')
  fs.mkdirSync(claudeDir, { recursive: true })
  const settingsFile = path.join(claudeDir, 'settings.local.json')
  const original = {
    model: 'sonnet',
    env: { FOO: 'bar' },
    hooks: { Stop: [{ hooks: [{ type: 'command', command: 'echo stop' }] }] },
    permissions: {
      allow: ['Read(USER.md)', 'Bash(ls)'],
      deny: ['Read(secret.txt)'],
    },
  }
  const originalText = `${JSON.stringify(original, null, 2)}\n`
  fs.writeFileSync(settingsFile, originalText)

  const wiredRes = runCli(
    ['export', '--scope', 'project', '--policy-target', 'claude-code', '--apply-host-policy', '--write', '--json'],
    { cwd: fx.project, env: fx.env, expectExit: 0 },
  )
  const wiredPayload = jsonOf(wiredRes)
  assert.equal(wiredPayload.compiledPolicies.written, true)
  assert.equal(wiredPayload.hostPolicyWiring.written, true)
  const wiredTarget = wiredPayload.hostPolicyWiring.targets.find((target) => target.target === 'claude-code')
  assert.ok(wiredTarget)
  assert.ok(wiredTarget.added.includes('Skill(demo)'))
  assert.equal(wiredTarget.removed.length, 0)

  const after = JSON.parse(fs.readFileSync(settingsFile, 'utf8'))
  assert.equal(after.model, 'sonnet')
  assert.deepEqual(after.env, { FOO: 'bar' })
  assert.deepEqual(after.hooks, original.hooks)
  assert.equal('nebisMeta' in after, false)
  assert.equal('skills' in after, false)
  for (const entry of original.permissions.allow) assert.ok(after.permissions.allow.includes(entry))
  for (const entry of original.permissions.deny) assert.ok(after.permissions.deny.includes(entry))
  assert.ok(after.permissions.allow.includes('Skill(demo)'))
  assert.equal(after.permissions.allow.length, new Set(after.permissions.allow).size)
  assert.ok(after.permissions.deny.some((entry) => entry.includes('~/.ssh')))

  const backupFile = `${settingsFile}.bak`
  assert.equal(fs.existsSync(backupFile), true)
  assert.equal(fs.readFileSync(backupFile, 'utf8'), originalText)

  const stateFile = path.join(fx.project, '.nebis', 'policies', 'host-policy-state.json')
  const state = JSON.parse(fs.readFileSync(stateFile, 'utf8'))
  assert.equal(state.format, 'nebis-host-policy-state/v1')
  assert.equal(state.schema, 1)
  assert.ok(state.hosts['claude-code'])
  assert.ok(state.hosts['claude-code'].managedAllow.includes('Skill(demo)'))
  assert.ok(state.hosts['claude-code'].managedDeny.length > 0)

  const wiredEvent = eventsOf(fx.project).filter((event) => event.event === 'policy:host-wired').at(-1)
  assert.ok(wiredEvent)
  assert.equal(wiredEvent.scope, 'project')
  assert.deepEqual(wiredEvent.targets, ['claude-code'])
  assert.match(wiredEvent.policyHash, /^[a-f0-9]{64}$/)
  assert.ok(Array.isArray(wiredEvent.files) && wiredEvent.files.length === 1)

  const againRes = runCli(
    ['export', '--scope', 'project', '--policy-target', 'claude-code', '--apply-host-policy', '--write', '--json'],
    { cwd: fx.project, env: fx.env, expectExit: 0 },
  )
  const againPayload = jsonOf(againRes)
  assert.equal(againPayload.hostPolicyWiring.written, false)
  const againSettings = JSON.parse(fs.readFileSync(settingsFile, 'utf8'))
  assert.deepEqual(againSettings, after)
  assert.equal(againSettings.permissions.allow.filter((entry) => entry === 'Skill(demo)').length, 1)
  assert.equal(fs.readFileSync(backupFile, 'utf8'), originalText)

  const previewUnwire = runCli(
    ['export', '--scope', 'project', '--policy-target', 'claude-code', '--apply-host-policy', '--uninstall', '--json'],
    { cwd: fx.project, env: fx.env, expectExit: 0 },
  )
  assert.equal(jsonOf(previewUnwire).hostPolicyWiring.dryRun, true)
  assert.deepEqual(JSON.parse(fs.readFileSync(settingsFile, 'utf8')), againSettings)
  assert.equal(eventsOf(fx.project).some((event) => event.event === 'policy:host-unwired'), false)

  const unwireRes = runCli(
    ['export', '--scope', 'project', '--policy-target', 'claude-code', '--apply-host-policy', '--uninstall', '--write', '--json'],
    { cwd: fx.project, env: fx.env, expectExit: 0 },
  )
  assert.equal(jsonOf(unwireRes).hostPolicyWiring.written, true)
  const finalSettings = JSON.parse(fs.readFileSync(settingsFile, 'utf8'))
  assert.deepEqual(finalSettings, original)
  assert.equal(fs.existsSync(backupFile), true)
  const stateAfter = JSON.parse(fs.readFileSync(stateFile, 'utf8'))
  assert.equal(stateAfter.hosts['claude-code'], undefined)
  const unwiredEvent = eventsOf(fx.project).filter((event) => event.event === 'policy:host-unwired').at(-1)
  assert.ok(unwiredEvent)
  assert.equal(unwiredEvent.scope, 'project')
  assert.deepEqual(unwiredEvent.targets, ['claude-code'])
  assert.ok(Array.isArray(unwiredEvent.files))
})

test('SPEC-34 codex policy wires, backs up on update, refuses to clobber unmanaged files, and unwires cleanly', (t) => {
  const fx = makeWorkspace(t)
  runCli(['init', '--scope', 'project', '--json'], { cwd: fx.project, env: fx.env, expectExit: 0 })
  writeSkill(path.join(fx.project, '.nebis'), 'demo', skillBody('demo'), {
    'skill-manifest.json': capabilityManifest(),
  })
  runCli(['skills', 'pin', '--write', '--json'], { cwd: fx.project, env: fx.env, expectExit: 0 })

  const codexFile = path.join(fx.project, '.codex', 'nebis-policy.json')
  const firstRes = runCli(
    ['export', '--scope', 'project', '--policy-target', 'codex', '--apply-host-policy', '--write', '--json'],
    { cwd: fx.project, env: fx.env, expectExit: 0 },
  )
  const firstPayload = jsonOf(firstRes)
  assert.equal(firstPayload.hostPolicyWiring.written, true)
  assert.equal(fs.existsSync(codexFile), true)
  const firstText = fs.readFileSync(codexFile, 'utf8')
  const compiled = JSON.parse(firstText)
  assert.equal(compiled.nebisMeta.schema, 'nebis-compiled-policy/v1')
  assert.equal(compiled.nebisMeta.target, 'codex')
  assert.equal(fs.existsSync(`${codexFile}.bak`), false)

  // Edit the managed policy (still carrying nebisMeta) to prove the update backup.
  const edited = { ...compiled, sandboxMode: 'edited-for-test' }
  const editedText = `${JSON.stringify(edited, null, 2)}\n`
  fs.writeFileSync(codexFile, editedText)
  runCli(
    ['export', '--scope', 'project', '--policy-target', 'codex', '--apply-host-policy', '--write', '--json'],
    { cwd: fx.project, env: fx.env, expectExit: 0 },
  )
  assert.equal(fs.readFileSync(`${codexFile}.bak`, 'utf8'), editedText)
  const updated = JSON.parse(fs.readFileSync(codexFile, 'utf8'))
  assert.equal(updated.nebisMeta.schema, 'nebis-compiled-policy/v1')
  assert.equal(updated.sandboxMode, compiled.sandboxMode)

  const stateFile = path.join(fx.project, '.nebis', 'policies', 'host-policy-state.json')
  assert.ok(JSON.parse(fs.readFileSync(stateFile, 'utf8')).hosts.codex)

  const unwireRes = runCli(
    ['export', '--scope', 'project', '--policy-target', 'codex', '--apply-host-policy', '--uninstall', '--write', '--json'],
    { cwd: fx.project, env: fx.env, expectExit: 0 },
  )
  assert.equal(jsonOf(unwireRes).hostPolicyWiring.written, true)
  assert.equal(fs.existsSync(codexFile), false)
  assert.equal(fs.existsSync(`${codexFile}.bak`), true)
  assert.equal(JSON.parse(fs.readFileSync(stateFile, 'utf8')).hosts.codex, undefined)
  const unwired = eventsOf(fx.project).filter((event) => event.event === 'policy:host-unwired').at(-1)
  assert.ok(unwired)
  assert.deepEqual(unwired.targets, ['codex'])

  // Unmanaged user file at the codex policy path is refused, never overwritten.
  const fx2 = makeWorkspace(t, 'nebis-spec34-unmanaged-')
  runCli(['init', '--scope', 'project', '--json'], { cwd: fx2.project, env: fx2.env, expectExit: 0 })
  writeSkill(path.join(fx2.project, '.nebis'), 'demo', skillBody('demo'), {
    'skill-manifest.json': capabilityManifest(),
  })
  fs.mkdirSync(path.join(fx2.project, '.codex'), { recursive: true })
  const unmanagedFile = path.join(fx2.project, '.codex', 'nebis-policy.json')
  const unmanagedText = `${JSON.stringify({ model: 'gpt-5', custom: true }, null, 2)}\n`
  fs.writeFileSync(unmanagedFile, unmanagedText)

  const refused = runCli(
    ['export', '--scope', 'project', '--policy-target', 'codex', '--apply-host-policy', '--write', '--json'],
    { cwd: fx2.project, env: fx2.env, expectExit: 3 },
  )
  const refusedPayload = jsonOf(refused)
  assert.equal(refusedPayload.code, 3)
  assert.match(refusedPayload.error, /unmanaged|nebis-compiled-policy/i)
  assert.equal(fs.readFileSync(unmanagedFile, 'utf8'), unmanagedText)
  assert.equal(fs.existsSync(`${unmanagedFile}.bak`), false)
  assert.equal(fs.existsSync(path.join(fx2.project, '.nebis', 'policies', 'codex.json')), false)

  runCli(
    ['export', '--scope', 'project', '--policy-target', 'codex', '--apply-host-policy', '--uninstall', '--write', '--json'],
    { cwd: fx2.project, env: fx2.env, expectExit: 0 },
  )
  assert.equal(fs.readFileSync(unmanagedFile, 'utf8'), unmanagedText)
})

test('SPEC-34 quarantined skill or drifted pin fails closed with exit 3 and touches no host file', (t) => {
  // Quarantined skill.
  {
    const fx = makeWorkspace(t, 'nebis-spec34-quarantine-')
    runCli(['init', '--scope', 'project', '--json'], { cwd: fx.project, env: fx.env, expectExit: 0 })
    writeSkill(path.join(fx.project, '.nebis'), 'demo', skillBody('demo'), {
      'skill-manifest.json': capabilityManifest(),
    })
    runCli(['skills', 'quarantine', 'demo', '--reason', 'suspicious', '--write', '--json'], {
      cwd: fx.project,
      env: fx.env,
      expectExit: 0,
    })
    const claudeDir = path.join(fx.project, '.claude')
    fs.mkdirSync(claudeDir, { recursive: true })
    const settingsFile = path.join(claudeDir, 'settings.local.json')
    const before = `${JSON.stringify({ permissions: { allow: ['Read(USER.md)'], deny: [] }, custom: true }, null, 2)}\n`
    fs.writeFileSync(settingsFile, before)

    const refused = runCli(
      ['export', '--scope', 'project', '--policy-target', 'claude-code', '--apply-host-policy', '--write', '--json'],
      { cwd: fx.project, env: fx.env, expectExit: 3 },
    )
    const payload = jsonOf(refused)
    assert.equal(payload.code, 3)
    assert.match(payload.error, /skill-quarantined|local skill quarantine/)
    assert.equal(fs.readFileSync(settingsFile, 'utf8'), before)
    assert.equal(fs.existsSync(`${settingsFile}.bak`), false)
    const store = path.join(fx.project, '.nebis')
    assert.equal(fs.existsSync(path.join(store, 'policies', 'host-policy-state.json')), false)
    assert.equal(fs.existsSync(path.join(store, 'policies', 'claude-code.json')), false)
    assert.equal(eventsOf(fx.project).some((event) => event.event === 'policy:host-wired'), false)
    const admission = eventsOf(fx.project).filter((event) => event.event === 'skill:admission').at(-1)
    assert.ok(admission)
    assert.equal(admission.ok, false)
    assert.ok(
      admission.decisions.some((decision) => decision.skill === 'demo' && decision.reasons.includes('skill-quarantined')),
    )
  }

  // Drifted pinned skill.
  {
    const fx = makeWorkspace(t, 'nebis-spec34-drift-')
    runCli(['init', '--scope', 'project', '--json'], { cwd: fx.project, env: fx.env, expectExit: 0 })
    const skillDir = writeSkill(path.join(fx.project, '.nebis'), 'demo', skillBody('demo'), {
      'skill-manifest.json': capabilityManifest(),
    })
    runCli(['skills', 'pin', '--write', '--json'], { cwd: fx.project, env: fx.env, expectExit: 0 })
    fs.appendFileSync(path.join(skillDir, 'SKILL.md'), '\nTampered after pin.\n')

    const refused = runCli(
      ['export', '--scope', 'project', '--policy-target', 'codex', '--apply-host-policy', '--write', '--json'],
      { cwd: fx.project, env: fx.env, expectExit: 3 },
    )
    const payload = jsonOf(refused)
    assert.equal(payload.code, 3)
    assert.match(payload.error, /skill lock|skill-lock/)
    const codexFile = path.join(fx.project, '.codex', 'nebis-policy.json')
    assert.equal(fs.existsSync(codexFile), false)
    assert.equal(fs.existsSync(`${codexFile}.bak`), false)
    const store = path.join(fx.project, '.nebis')
    assert.equal(fs.existsSync(path.join(store, 'policies', 'host-policy-state.json')), false)
    assert.equal(fs.existsSync(path.join(store, 'policies', 'codex.json')), false)
    assert.equal(eventsOf(fx.project).some((event) => event.event === 'policy:host-wired'), false)
    const admission = eventsOf(fx.project).filter((event) => event.event === 'skill:admission').at(-1)
    assert.ok(admission)
    assert.equal(admission.ok, false)
    assert.ok(
      admission.decisions.some(
        (decision) => decision.skill === 'demo' && decision.reasons.some((code) => code.startsWith('skill-lock-')),
      ),
    )
  }
})

test('SPEC-34 corrupt existing claude settings fail closed and are never clobbered', (t) => {
  const fx = makeWorkspace(t)
  runCli(['init', '--scope', 'project', '--json'], { cwd: fx.project, env: fx.env, expectExit: 0 })
  writeSkill(path.join(fx.project, '.nebis'), 'demo', skillBody('demo'), {
    'skill-manifest.json': capabilityManifest(),
  })
  const claudeDir = path.join(fx.project, '.claude')
  fs.mkdirSync(claudeDir, { recursive: true })
  const settingsFile = path.join(claudeDir, 'settings.local.json')
  const broken = '{"permissions": {broken\n'
  fs.writeFileSync(settingsFile, broken)
  const refused = runCli(
    ['export', '--scope', 'project', '--policy-target', 'claude-code', '--apply-host-policy', '--write', '--json'],
    { cwd: fx.project, env: fx.env, expectExit: 3 },
  )
  assert.match(jsonOf(refused).error, /not valid JSON/)
  assert.equal(fs.readFileSync(settingsFile, 'utf8'), broken)
  assert.equal(fs.existsSync(`${settingsFile}.bak`), false)
})

test('SPEC-34 host target derivation honours --tool and rejects non-Tier1-only policy targets', (t) => {
  const fx = makeWorkspace(t)
  runCli(['init', '--scope', 'project', '--json'], { cwd: fx.project, env: fx.env, expectExit: 0 })
  writeSkill(path.join(fx.project, '.nebis'), 'demo', skillBody('demo'), {
    'skill-manifest.json': capabilityManifest(),
  })
  runCli(['skills', 'pin', '--write', '--json'], { cwd: fx.project, env: fx.env, expectExit: 0 })

  const res = runCli(
    ['export', '--scope', 'project', '--tool', 'claude-code', '--apply-host-policy', '--write', '--json'],
    { cwd: fx.project, env: fx.env, expectExit: 0 },
  )
  const payload = jsonOf(res)
  assert.deepEqual(payload.hostPolicyWiring.targets.map((target) => target.target), ['claude-code'])
  assert.deepEqual(payload.compiledPolicies.targets, ['claude-code'])
  assert.equal(fs.existsSync(path.join(fx.project, '.claude', 'settings.local.json')), true)
  assert.equal(fs.existsSync(path.join(fx.project, '.codex', 'nebis-policy.json')), false)
  assert.equal(fs.existsSync(path.join(fx.project, '.nebis', 'policies', 'claude-code.json')), true)
  assert.equal(fs.existsSync(path.join(fx.project, '.nebis', 'policies', 'codex.json')), false)

  const invalid = runCli(
    ['export', '--scope', 'project', '--policy-target', 'openshell', '--apply-host-policy', '--write', '--json'],
    { cwd: fx.project, env: fx.env, expectExit: 2 },
  )
  assert.match(jsonOf(invalid).error, /no Tier 1 host target selected/)
})
