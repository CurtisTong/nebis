/**
 * SPEC-46: unified setup for committed hosts, preflight diagnostics, five-step
 * daily workflow and configuration tiers.
 */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import { CONFIG_TIERS, BASIC_CONFIG_KEYS, DEFAULTS } from '../dist/risk-config.js'
import { buildLifecycleOverview } from '../dist/lifecycle-flow.js'
import { hostCapabilityMatrixOf, hostDegradationOf } from '../dist/adapters.js'

const repoRoot = path.resolve(fileURLToPath(new URL('../../..', import.meta.url)))
const cli = path.join(repoRoot, 'packages', 'cli', 'bin', 'nebis.mjs')
const readText = (rel) => fs.readFileSync(path.join(repoRoot, rel), 'utf8')

function cleanEnv(extra = {}) {
  const env = { ...process.env, ...extra }
  for (const key of Object.keys(env)) {
    if (/^NEBIS_|^DSH_/.test(key) && !(key in extra)) delete env[key]
  }
  for (const key of ['NEBIS_TEAM_DIR', 'NEBIS_REMOTE_DIR', 'NEBIS_REMOTE_PROVIDER', 'REMOTE_PROVIDER', 'npm_execpath', 'NODE_OPTIONS']) {
    if (!(key in extra)) delete env[key]
  }
  return env
}

function makeWorkspace(t, prefix = 'nebis-spec46-') {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const home = path.join(root, 'home')
  const project = path.join(root, 'project')
  const emptyBin = path.join(root, 'empty-bin')
  fs.mkdirSync(home, { recursive: true })
  fs.mkdirSync(emptyBin, { recursive: true })
  fs.mkdirSync(path.join(project, '.git'), { recursive: true })
  return { root, home, project, emptyBin, env: { HOME: home, USERPROFILE: home } }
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

test('SPEC-46: CONFIG_TIERS mirrors DEFAULTS and exposes five basic keys', () => {
  assert.deepEqual(Object.keys(CONFIG_TIERS), Object.keys(DEFAULTS))
  assert.deepEqual([...BASIC_CONFIG_KEYS].sort(), [
    'KNOWLEDGE_EXPIRY_WINDOW_DAYS',
    'N_TASKS',
    'RECALL_STACK_TAGS',
    'SECURITY_PRESET',
    'SKILL_VERIFICATION',
  ])
  for (const key of Object.keys(DEFAULTS)) {
    assert.equal(
      CONFIG_TIERS[key],
      BASIC_CONFIG_KEYS.includes(key) ? 'basic' : 'advanced',
      `${key} has the expected tier`,
    )
  }
  const source = readText('packages/cli/src/risk-config.ts')
  const defaults = readText('packages/cli/builtin/defaults.json')
  assert.ok(source.length > 0 && defaults.length > 0)
})

test('SPEC-46: lifecycle overview exposes the five-step coreWorkflow without changing stages/nextActions', () => {
  const overview = buildLifecycleOverview({
    scope: 'project',
    batch: null,
    learnableInWindow: 0,
    reflectWouldOpen: false,
    pendingProposals: 1,
    pendingVerification: { byLevel: { L1: 1 } },
    captured: 2,
    dropped: 0,
    activeMemory: 1,
    skills: 1,
  })
  assert.deepEqual(Object.keys(overview.stages), ['capture', 'reflect', 'propose', 'verify', 'review', 'recall'])
  assert.ok(Array.isArray(overview.nextActions))
  assert.equal(overview.nextActions.some((item) => item.reason === 'pending-proposals'), true)
  assert.ok(Array.isArray(overview.coreWorkflow))
  assert.deepEqual(overview.coreWorkflow.map((item) => item.stage), ['init', 'doctor', 'work', 'review', 'improve'])
  for (const stage of overview.coreWorkflow) {
    assert.equal(stage.step, stage.stage)
    assert.match(stage.command, /^nebis /)
    assert.ok(stage.description.trim().length > 0)
  }
  assert.match(overview.coreWorkflow.find((item) => item.stage === 'work').command, /recall/)
  assert.match(overview.coreWorkflow.find((item) => item.stage === 'review').command, /today/)
  assert.match(overview.coreWorkflow.find((item) => item.stage === 'improve').command, /reflect/)
})

test('SPEC-46: HELP_SHORT keeps 12 core commands, 3 groups and the daily workflow line while hiding aliases', () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'nebis-spec46-help-')))
  try {
    const shortHelp = runCli(['--help'], { cwd: root, env: { HOME: root, USERPROFILE: root }, expectExit: 0 }).stdout
    const allHelp = runCli(['--help', '--all'], { cwd: root, env: { HOME: root, USERPROFILE: root }, expectExit: 0 }).stdout
    assert.ok(shortHelp.includes('Daily workflow: init/setup -> doctor -> work (recall/add) -> review (today/proposal/export) -> improve (reflect/health)'))
    for (const command of ['add', 'today', 'recall', 'status', 'ui', 'import', 'reflect', 'proposal', 'export', 'setup', 'mcp', 'demo']) {
      assert.match(shortHelp, new RegExp(`^\\s+${command}\\b`, 'm'), `${command} stays in default help`)
    }
    assert.match(shortHelp, /^\s+asset <cmd>\s+skills, knowledge, proposal, replay, versions, gaps, health/m)
    assert.match(shortHelp, /^\s+remote <cmd>\s+provider, publish, pull, promote, team/m)
    assert.match(shortHelp, /^\s+ops <cmd>\s+init, adapters, doctor, gc, backup, restore, ledger, audit, schedule, trace, explain, report, hook/m)
    for (const alias of ['hook', 'record', 'usage', 'reflect-submit', 'propose']) {
      assert.doesNotMatch(shortHelp, new RegExp(`^\\s+${alias}\\b`, 'm'), `${alias} stays hidden from short help`)
      assert.match(allHelp, new RegExp(`^\\s+${alias}\\b`, 'm'), `${alias} appears in help --all`)
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('SPEC-46: setup --tool opencode previews and writes plugin, preset, policy and preflight checklist', (t) => {
  const fx = makeWorkspace(t)
  const env = { ...fx.env, PATH: fx.emptyBin }
  const preview = runCli(['setup', '--tool', 'opencode', '--json'], { cwd: fx.project, env, expectExit: 0 })
  const previewPayload = jsonOf(preview)
  assert.equal(previewPayload.tool, 'opencode')
  assert.equal(previewPayload.wiring.action, 'create')
  assert.equal(previewPayload.wiring.status, 'missing')
  assert.equal(fs.existsSync(path.join(fx.project, '.opencode')), false, 'preview must not write the plugin')
  assert.equal(fs.existsSync(path.join(fx.project, '.nebis')), false, 'preview must not initialize the store')
  assert.equal(fs.existsSync(path.join(fx.project, 'opencode.json')), false, 'preview must not write host policy')

  const written = runCli(['setup', '--tool', 'opencode', '--preset', 'balanced', '--write', '--json'], {
    cwd: fx.project,
    env,
    expectExit: 0,
  })
  const payload = jsonOf(written)
  const pluginFile = path.join(fx.project, '.opencode', 'plugin', 'nebis.js')
  assert.equal(payload.tool, 'opencode')
  assert.equal(payload.write, true)
  assert.equal(payload.wiring.file, pluginFile)
  assert.equal(payload.wiring.verified, true)
  assert.equal(payload.wiring.status, 'installed')
  assert.equal(payload.store.initialized, true)
  assert.ok(fs.readFileSync(pluginFile, 'utf8').includes('nebis-plugin'))
  assert.equal(JSON.parse(fs.readFileSync(path.join(fx.project, '.nebis', 'config.json'), 'utf8')).SECURITY_PRESET, 'balanced')
  assert.equal(payload.controlPlane.preset, 'balanced')
  assert.equal(payload.controlPlane.hostPolicyTarget, 'opencode')
  assert.equal(payload.controlPlane.hostPolicyApplied, true)
  assert.equal(fs.existsSync(path.join(fx.project, '.nebis', 'policies', 'opencode.json')), true)
  const hostPolicy = JSON.parse(fs.readFileSync(path.join(fx.project, 'opencode.json'), 'utf8'))
  assert.ok(Array.isArray(hostPolicy.permissions))
  assert.ok(Array.isArray(hostPolicy.policies))

  const preflight = payload.preflight
  assert.equal(typeof preflight.kernelOnPath, 'boolean')
  assert.equal(preflight.kernelOnPath, false)
  assert.equal(preflight.npxRisk, true)
  assert.equal(
    preflight.remediationCommand,
    'nebis adapters --apply --tool opencode --command "npx -y @nebis/cli hook --tool opencode" --write',
  )
  assert.deepEqual(preflight.capabilitySummary, hostCapabilityMatrixOf('opencode'))
  assert.ok(Array.isArray(preflight.degradationNotes) && preflight.degradationNotes.length === hostDegradationOf('opencode').length)
  assert.match(preflight.degradationNotes.join(' '), /2\.x/)
  assert.deepEqual(preflight.postSetupChecklist.map((item) => item.step), ['init', 'doctor', 'work', 'review', 'improve'])
  for (const item of preflight.postSetupChecklist) {
    assert.match(item.command, /^nebis /)
    assert.ok(item.expected.trim().length > 0)
  }

  const text = runCli(['setup', '--tool', 'opencode', '--preset', 'balanced', '--write'], {
    cwd: fx.project,
    env: { ...env, NEBIS_LANG: 'en' },
    expectExit: 0,
  }).stdout
  assert.match(text, /Preflight\s+nebis on PATH=no/)
  assert.match(text, /Preflight remediation\s+nebis adapters --apply --tool opencode/)
  assert.match(text, /Next acceptance steps\s+init -> doctor -> work -> review -> improve/)

  const uninstall = runCli(['setup', '--tool', 'opencode', '--uninstall', '--write', '--json'], {
    cwd: fx.project,
    env,
    expectExit: 0,
  })
  const removed = jsonOf(uninstall)
  assert.equal(removed.wiring.status, 'uninstalled')
  assert.equal(removed.wiring.verified, true)
  assert.equal(removed.wiring.removed > 0, true)
  assert.equal(fs.existsSync(pluginFile), false)
  assert.equal(JSON.parse(fs.readFileSync(path.join(fx.project, 'opencode.json'), 'utf8')).permissions?.length ?? 0, 0)
})

test('SPEC-46: setup preflight detects PATH and npx risk, and status exposes config tiers/workflow', (t) => {
  const fx = makeWorkspace(t)
  const binDir = path.join(fx.root, 'bin')
  fs.mkdirSync(binDir, { recursive: true })
  const wrapper = path.join(binDir, process.platform === 'win32' ? 'nebis.cmd' : 'nebis')
  fs.writeFileSync(
    wrapper,
    process.platform === 'win32'
      ? `@"${process.execPath}" "${cli}" %*\r\n`
      : `#!/bin/sh\nexec "${process.execPath}" "${cli}" "$@"\n`,
    { mode: 0o755 },
  )
  const pathWithNebis = [binDir, path.dirname(process.execPath), '/usr/bin', '/bin'].join(path.delimiter)
  const env = { ...fx.env, PATH: pathWithNebis }
  const preview = runCli(['setup', '--tool', 'claude-code', '--json'], { cwd: fx.project, env, expectExit: 0 })
  const payload = jsonOf(preview)
  assert.equal(payload.preflight.kernelOnPath, true)
  assert.equal(payload.preflight.npxRisk, false)
  assert.equal(payload.preflight.remediationCommand, null)
  assert.deepEqual(payload.preflight.capabilitySummary, hostCapabilityMatrixOf('claude-code'))
  assert.ok(payload.preflight.degradationNotes.length > 0)

  const npxPreview = runCli(['setup', '--tool', 'claude-code', '--json'], {
    cwd: fx.project,
    env: { ...env, npm_execpath: '/tmp/npm-cli.js' },
    expectExit: 0,
  })
  const npxPayload = jsonOf(npxPreview)
  assert.equal(npxPayload.preflight.kernelOnPath, true)
  assert.equal(npxPayload.preflight.npxRisk, true)
  assert.equal(
    npxPayload.preflight.remediationCommand,
    'nebis adapters --apply --tool claude-code --command "npx -y @nebis/cli hook --tool claude-code" --write',
  )

  runCli(['init', '--scope', 'project', '--json'], { cwd: fx.project, env, expectExit: 0 })
  const status = jsonOf(runCli(['status', '--json'], { cwd: fx.project, env, expectExit: 0 }))
  assert.deepEqual(status.configTiers, CONFIG_TIERS)
  assert.deepEqual(status.basicConfigKeys, [...BASIC_CONFIG_KEYS])
  assert.deepEqual(status.lifecycle.coreWorkflow.map((item) => item.stage), ['init', 'doctor', 'work', 'review', 'improve'])
})

test('SPEC-46: first-value guides unify committed-host setup and include the acceptance checklist', () => {
  const en = readText('docs/guides/first-value.md')
  const zh = readText('docs/guides/first-value.zh-CN.md')
  for (const [name, text] of [['first-value.md', en], ['first-value.zh-CN.md', zh]]) {
    assert.ok(
      text.includes('nebis setup --tool <claude-code|codex|opencode> [--preset balanced] --write'),
      `${name} carries the unified committed-host setup command`,
    )
    assert.match(text, /nebis setup --tool claude-code/, `${name} names claude-code setup`)
    assert.match(text, /nebis setup --tool codex/, `${name} names codex setup`)
    assert.match(text, /nebis setup --tool opencode/, `${name} names opencode setup`)
    assert.match(text, /\|\s*(?:Check|检查项)\s*\|\s*(?:Command|命令)\s*\|/, `${name} has an acceptance table`)
    assert.match(text, /exit code|退出码/i, `${name} states exit codes in the acceptance table`)
  }
  assert.match(en, /First-Value Acceptance Criteria/)
  assert.match(zh, /首次成功验收[^\n]*First-Value Acceptance Criteria/)
})
