/**
 * SPEC-37: cross-platform / Windows path & junction hardening and the
 * windows-e2e CI control-plane matrix contract.
 */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import { compilePolicies } from '../dist/policy-compiler.js'
import { evaluateRuntimeEvidence, parseEvidenceInput } from '../dist/runtime-evidence.js'

const cliRoot = fileURLToPath(new URL('../', import.meta.url))
const repoRoot = path.resolve(cliRoot, '..', '..')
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

function makeSpacedWorkspace(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'nebis-spec37-')))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const home = path.join(root, 'User Home')
  const project = path.join(root, 'My Project')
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

function writeSkill(store, name) {
  const dir = path.join(store, 'skills', name)
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, 'SKILL.md'), skillBody(name))
  fs.writeFileSync(path.join(dir, 'skill-manifest.json'), capabilityManifest())
  return dir
}

function lstatSafe(file) {
  try {
    return fs.lstatSync(file)
  } catch {
    return null
  }
}

test('SPEC-37 runtime evidence normalizes Windows backslash paths and blocks Windows sensitive writes', () => {
  const manifest = {
    capabilities: {
      fs: { read: ['README.md'], write: ['C:\\repo\\out\\**'] },
      net: { egress: ['api.github.com'] },
      exec: { mode: 'workspace', commands: ['npm test'] },
      secrets: { env: ['GITHUB_TOKEN'] },
      mcp: { servers: ['filesystem'], tools: ['read_file'] },
    },
  }
  const rawEvents = [
    { source: 'host', skill: 'win-skill', kind: 'fs_write', target: 'C:\\Users\\example\\.ssh\\id_rsa' },
    { source: 'host', skill: 'win-skill', kind: 'fs_write', target: 'C:\\Windows\\System32\\drivers\\etc\\hosts' },
    { source: 'host', skill: 'win-skill', kind: 'fs_write', target: '%USERPROFILE%\\.ssh\\config' },
    { source: 'host', skill: 'win-skill', kind: 'fs_write', target: '%USERPROFILE%\\.aws\\credentials' },
    { source: 'host', skill: 'win-skill', kind: 'fs_write', target: 'C:\\Users\\example\\AppData\\Roaming\\.env' },
    { source: 'host', kind: 'fs_write', target: 'C:\\repo\\.nebis\\skills\\win-skill\\SKILL.md' },
    { source: 'host', skill: 'win-skill', kind: 'fs_write', target: 'C:\\repo\\out\\result.txt' },
  ]
  const parsed = parseEvidenceInput(JSON.stringify(rawEvents))
  assert.equal(parsed.events.length, rawEvents.length)
  const fromPath = parsed.events.find((event) => event.target.includes('SKILL.md'))
  assert.ok(fromPath)
  assert.equal(fromPath.skill, 'win-skill', 'Windows skill path extracts the skill name')

  const evaluation = evaluateRuntimeEvidence({
    events: parsed.events,
    skillEntries: [{ skill: 'win-skill', manifest }],
    preset: 'balanced',
  })
  const result = evaluation.skills['win-skill']
  assert.ok(result)
  assert.equal(result.eventCount, rawEvents.length)
  assert.equal(result.runtimeConformance, 'observed-violation')
  const undeclaredWrites = result.violations.filter((violation) => violation.code === 'runtime-undeclared-write')
  assert.equal(undeclaredWrites.length, 6)
  for (const targets of [
    'C:\\Users\\example\\.ssh\\id_rsa',
    'C:\\Windows\\System32\\drivers\\etc\\hosts',
    '%USERPROFILE%\\.ssh\\config',
    '%USERPROFILE%\\.aws\\credentials',
    'C:\\Users\\example\\AppData\\Roaming\\.env',
    'C:\\repo\\.nebis\\skills\\win-skill\\SKILL.md',
  ]) {
    assert.ok(
      undeclaredWrites.some((violation) => violation.target === targets),
      `expected runtime-undeclared-write for ${targets}`,
    )
  }
  assert.equal(
    undeclaredWrites.some((violation) => violation.target === 'C:\\repo\\out\\result.txt'),
    false,
    'declared Windows backslash write path is normalized and allowed',
  )
})

test('SPEC-37 policy compiler normalizes Windows backslash filesystem rules deterministically', () => {
  const skillEntry = (read, write) => ({
    skill: 'win-skill',
    scope: 'project',
    admission: 'admitted',
    packageDigest: `sha256:${'1'.repeat(64)}`,
    capabilityDigest: `sha256:${'2'.repeat(64)}`,
    capabilities: {
      declared: true,
      schema: 'nebis-skill-cap/v1',
      fs: { read, write },
      net: { egress: [] },
      exec: { mode: 'none', commands: [] },
      secrets: { env: [] },
      mcp: { servers: [], tools: [] },
    },
  })
  const base = {
    preset: 'balanced',
    policyHash: 'a'.repeat(64),
    generatedAt: '2027-01-01T00:00:00.000Z',
  }
  const windowsArtifacts = compilePolicies({
    ...base,
    skills: [skillEntry(['src\\utils\\**', 'docs\\guide.md'], ['out\\result\\**'])],
  })
  const posixArtifacts = compilePolicies({
    ...base,
    skills: [skillEntry(['src/utils/**', 'docs/guide.md'], ['out/result/**'])],
  })
  const byTarget = (artifacts) => Object.fromEntries(artifacts.map((artifact) => [artifact.target, artifact]))
  const windows = byTarget(windowsArtifacts)
  const posix = byTarget(posixArtifacts)

  for (const target of ['claude-code', 'codex', 'openshell', 'mcp-gateway', 'ahp']) {
    assert.equal(
      windows[target].sha256,
      posix[target].sha256,
      `${target} digest must be identical for backslash and POSIX separators`,
    )
    assert.equal(windows[target].content, posix[target].content)
  }
  assert.equal(windows['claude-code'].sha256, posix['claude-code'].sha256)
  assert.equal(windows.openshell.sha256, posix.openshell.sha256)
  assert.ok(windows['claude-code'].content.includes('Read(src/utils/**)'))
  assert.ok(windows['claude-code'].content.includes('Write(out/result/**)'))
  assert.ok(windows.openshell.content.includes('src/utils/**'))
  assert.ok(windows.openshell.content.includes('out/result/**'))
  assert.equal(windows.openshell.content.includes('src\\utils'), false)
  assert.equal(windows.openshell.content.includes('out\\result'), false)
  assert.equal(windows['claude-code'].content.includes('src\\\\utils'), false)
})

test('SPEC-37 paths with spaces round-trip host policy wiring, quarantine and uninstall', (t) => {
  const fx = makeSpacedWorkspace(t)
  assert.ok(fx.home.includes('User Home'))
  assert.ok(fx.project.includes('My Project'))
  const store = path.join(fx.project, '.nebis')

  const init = runCli(['init', '--preset', 'strict', '--json'], { cwd: fx.project, env: fx.env, expectExit: 0 })
  assert.equal(jsonOf(init).preset, 'strict')
  writeSkill(store, 'win-skill')
  runCli(['skills', 'pin', '--write', '--json'], { cwd: fx.project, env: fx.env, expectExit: 0 })
  runCli(['skills', 'verify', '--json'], { cwd: fx.project, env: fx.env, expectExit: 0 })

  const exported = runCli(
    ['export', '--tool', 'claude-code', '--policy-target', 'all', '--apply-host-policy', '--write', '--json'],
    { cwd: fx.project, env: fx.env, expectExit: 0 },
  )
  const exportedPayload = jsonOf(exported)
  assert.equal(exportedPayload.compiledPolicies.written, true)
  assert.equal(exportedPayload.hostPolicyWiring.written, true)
  for (const filename of ['claude-code.json', 'codex.json', 'openshell.yaml', 'mcp-gateway.json', 'ahp.json']) {
    assert.ok(fs.existsSync(path.join(store, 'policies', filename)), `compiled ${filename} exists`)
  }
  const claudeSettings = path.join(fx.project, '.claude', 'settings.local.json')
  assert.ok(fs.existsSync(claudeSettings), 'claude settings wired')
  const linkPath = path.join(fx.project, '.claude', 'skills', 'win-skill')
  assert.ok(lstatSafe(linkPath), 'exported skill link exists')

  const stateFile = path.join(store, 'policies', 'host-policy-state.json')
  const state = JSON.parse(fs.readFileSync(stateFile, 'utf8'))
  assert.equal(state.format, 'nebis-host-policy-state/v1')
  assert.equal(state.hosts['claude-code'].targetFile, claudeSettings)
  assert.ok(state.hosts['claude-code'].targetFile.includes('My Project'))

  const quarantined = runCli(
    ['skills', 'quarantine', 'win-skill', '--reason', 'win-ci', '--write', '--json'],
    { cwd: fx.project, env: fx.env, expectExit: 0 },
  )
  const quarantinePayload = jsonOf(quarantined)
  assert.equal(quarantinePayload.written, true)
  assert.ok(
    quarantinePayload.removedExports.some((entry) => entry.dest === linkPath),
    'quarantine records removal of the exported skill link',
  )
  assert.equal(lstatSafe(linkPath), null, 'quarantine removed the exported skill link')
  assert.ok(fs.existsSync(path.join(store, 'policies', 'revoked-tokens.json')))

  const refused = runCli(['export', '--tool', 'claude-code', '--write', '--json'], {
    cwd: fx.project,
    env: fx.env,
    expectExit: 3,
  })
  assert.match(jsonOf(refused).error, /skill-quarantined|local skill quarantine/)

  runCli(['skills', 'unquarantine', 'win-skill', '--reason', 'win-ci-done', '--write', '--json'], {
    cwd: fx.project,
    env: fx.env,
    expectExit: 0,
  })
  runCli(['export', '--apply-host-policy', '--uninstall', '--write', '--json'], {
    cwd: fx.project,
    env: fx.env,
    expectExit: 0,
  })
  const stateAfter = JSON.parse(fs.readFileSync(stateFile, 'utf8'))
  assert.equal(stateAfter.hosts['claude-code'], undefined)
  const settingsAfter = JSON.parse(fs.readFileSync(claudeSettings, 'utf8'))
  assert.equal(
    settingsAfter.permissions.allow.includes('Skill(win-skill)'),
    false,
    'uninstall removed the managed Skill entry',
  )
})

test('SPEC-37 windows-e2e CI job covers SPEC-29..SPEC-37 and the backend verifier with pinned actions', () => {
  const workflow = fs.readFileSync(path.join(repoRoot, '.github', 'workflows', 'test.yml'), 'utf8')
  const lines = workflow.replace(/\r\n/g, '\n').split('\n')
  const start = lines.findIndex((line) => line === '  windows-e2e:')
  assert.ok(start >= 0, 'windows-e2e job exists')
  let end = lines.length
  for (let i = start + 1; i < lines.length; i += 1) {
    if (/^  [a-z0-9-]+:\s*$/.test(lines[i])) {
      end = i
      break
    }
  }
  const job = lines.slice(start, end).join('\n')

  for (const spec of [
    'spec-29-policy-presets-and-decision-chain.mjs',
    'spec-30-deps-lock-capabilities.mjs',
    'spec-31-policy-compiler.mjs',
    'spec-32-runtime-evidence-and-quarantine.mjs',
    'spec-33-hardening-and-closure.mjs',
    'spec-34-host-policy-wiring.mjs',
    'spec-35-runtime-backend-roundtrip.mjs',
    'spec-36-ui-control-plane.mjs',
    'spec-37-windows-paths-and-ci.mjs',
  ]) {
    assert.ok(job.includes(`packages/cli/test/${spec}`), `windows-e2e runs ${spec}`)
  }
  assert.ok(job.includes('node scripts/verify-runtime-backends.mjs --json'))
  assert.ok(job.includes('Windows RFC-0005 control-plane suites'))
  assert.ok(job.includes('Windows control-plane round-trip'))
  assert.ok(job.includes('--apply-host-policy'))
  assert.ok(job.includes('skills quarantine'))
  assert.ok(job.includes('--uninstall'))

  const pinned = spawnSync(process.execPath, [path.join(repoRoot, 'scripts', 'check-actions-pinned.mjs')], {
    cwd: repoRoot,
    encoding: 'utf8',
    timeout: 30000,
  })
  assert.equal(pinned.status, 0, `check-actions-pinned.mjs failed:\n${pinned.stdout}\n${pinned.stderr}`)
})
