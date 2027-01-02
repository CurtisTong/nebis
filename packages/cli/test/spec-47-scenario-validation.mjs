/**
 * SPEC-47: end-to-end product scenario validation suite and standard.
 *
 * Guards the aggregate driver, report schema, isolation/cleanup contract,
 * honest skipped real-host behavior and synchronized product/testing docs.
 */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(fileURLToPath(new URL('../../..', import.meta.url)))
const SCRIPT = path.join(ROOT, 'scripts', 'verify-scenarios.mjs')
const readText = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8')
const readJson = (rel) => JSON.parse(readText(rel))

function isolatedTemp(t) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'nebis-spec47-harness-')))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const tempDir = path.join(dir, 'tmp')
  fs.mkdirSync(tempDir, { recursive: true })
  const env = { ...process.env }
  for (const key of [
    'NEBIS_TEAM_DIR', 'NEBIS_REMOTE_DIR', 'NEBIS_REMOTE_PROVIDER', 'DSH_PROFILE_DIR',
  ]) delete env[key]
  Object.assign(env, {
    TMPDIR: tempDir,
    TMP: tempDir,
    TEMP: tempDir,
    NO_COLOR: '1',
    NEBIS_LANG: 'en',
  })
  return { dir, tempDir, env }
}

function runScenarioScript(args, env) {
  const result = spawnSync(process.execPath, [SCRIPT, ...args], {
    cwd: ROOT,
    env,
    encoding: 'utf8',
    timeout: 180_000,
  })
  return result
}

test('SPEC-47: package scripts and scenario driver are wired without network imports', () => {
  const pkg = readJson('package.json')
  assert.equal(pkg.scripts['verify:scenarios'], 'node scripts/verify-scenarios.mjs')
  assert.equal(pkg.scripts['preverify:scenarios'], 'npm run build')
  assert.equal(fs.existsSync(SCRIPT), true, 'scripts/verify-scenarios.mjs exists')
  const source = readText('scripts/verify-scenarios.mjs')
  assert.match(source, /nebis-scenario-validation\/v1/)
  assert.doesNotMatch(source, /from ['"]node:(?:http|https|net|tls|dgram|dns)['"]/, 'driver must not import network modules')
  assert.doesNotMatch(source, /\bfetch\s*\(/, 'driver must not make network calls')
  assert.match(source, /NEBIS_TEAM_DIR/)
  assert.match(source, /NEBIS_REMOTE_DIR/)
  assert.match(source, /NEBIS_REMOTE_PROVIDER/)
  assert.match(source, /DSH_PROFILE_DIR/)
  assert.match(source, /mkdtempSync/)
  assert.match(source, /rmSync/)
  const tsconfig = readJson('tsconfig.scripts.json')
  assert.ok(tsconfig.include.includes('scripts/verify-scenarios.mjs'), 'driver is part of scripts typecheck')
})

test('SPEC-47: scenario validation standard and validation records stay synchronized', () => {
  const standard = readText('docs/product/scenario-validation.md')
  for (const needle of [
    'S1', 'S2', 'S3', 'S4', 'S5', 'S6',
    'isolated-cli-e2e', 'real-host-loopback', 'nebis-scenario-validation/v1',
    'scripts/verify-scenarios.mjs', 'npm run verify:scenarios',
    'Assertions', 'Failure', 'Evidence level', 'Unverified',
    'L3', 'Windows', 'OpenShell', 'Conduit',
  ]) {
    assert.ok(standard.includes(needle), `scenario-validation.md missing ${needle}`)
  }
  for (const scenario of ['S1 — Personal first-use loop', 'S2 — Personal knowledge maintenance and governance',
    'S3 — Multi-agent cross-host reuse', 'S4 — Team Git skill supply-chain gate',
    'S5 — Runtime policy compilation, PreToolUse and evidence isolation',
    'S6 — Audit ledger, backup/restore and offline forensics']) {
    assert.ok(standard.includes(scenario), `scenario-validation.md missing section ${scenario}`)
  }

  const validation = readText('docs/testing/product-validation.zh-CN.md')
  for (const needle of [
    '验证时间', '版本', '证据产物', '未验证项目',
    'scripts/verify-scenarios.mjs', 'packages/cli/test/spec-47-scenario-validation.mjs',
    'scenario-validation.md', 'nebis-scenario-validation/v1',
    '2026-12-27', '2.1.358', '0.179.0', '2.6.4', '夹具测试', '不得称其为',
  ]) {
    assert.ok(validation.includes(needle), `product-validation.zh-CN.md missing ${needle}`)
  }

  const cross = readText('docs/testing/cross-agent-reuse-validation.zh-CN.md')
  for (const needle of [
    '验证时间', '版本', '证据产物', '未验证项目',
    'no-nebis', 'knowledge-only', 'full-nebis', 'L3',
    '2026-12-28', '2.1.358', '0.179.0', '2.6.4',
    'SAW_RECALL', 'opencode 2.x', '回环模型桩', '不回退',
    'scenario-validation.md', 'scripts/verify-scenarios.mjs --scenario S3',
  ]) {
    assert.ok(cross.includes(needle), `cross-agent-reuse-validation.zh-CN.md missing ${needle}`)
  }
})

test('SPEC-47: aggregate CLI scenarios run isolated, pass all six and return an honest v1 report', (t) => {
  const { tempDir, env } = isolatedTemp(t)
  const poisoned = {
    ...env,
    NEBIS_TEAM_DIR: '/nonexistent/spec47-team',
    NEBIS_REMOTE_DIR: '/nonexistent/spec47-remote',
    NEBIS_REMOTE_PROVIDER: 'spec47-invalid-provider',
    DSH_PROFILE_DIR: '/nonexistent/spec47-dsh',
  }
  const result = runScenarioScript(['--json'], poisoned)
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`)
  const report = JSON.parse(result.stdout)
  assert.equal(report.schema, 'nebis-scenario-validation/v1')
  assert.equal(report.cliVersion, readJson('packages/cli/package.json').version)
  assert.equal(report.nodeVersion, process.version)
  assert.equal(report.platform, process.platform)
  assert.equal(report.evidenceClass, 'isolated-cli-e2e')
  assert.match(report.verifiedAt, /^\d{4}-\d{2}-\d{2}T/)
  assert.deepEqual(report.summary, { total: 6, passed: 6, failed: 0, skipped: 0 })
  assert.deepEqual(report.scenarios.map((item) => item.id), ['S1', 'S2', 'S3', 'S4', 'S5', 'S6'])
  for (const scenario of report.scenarios) {
    assert.equal(scenario.status, 'passed', `${scenario.id}: ${scenario.error ?? ''}`)
    assert.equal(scenario.evidenceClass, 'isolated-cli-e2e')
    assert.equal(typeof scenario.name, 'string')
    assert.ok(scenario.name.length > 0)
    assert.ok(Number.isFinite(scenario.durationMs) && scenario.durationMs >= 0)
    assert.ok(Array.isArray(scenario.assertions) && scenario.assertions.length > 0)
    for (const assertion of scenario.assertions) {
      assert.equal(typeof assertion.name, 'string')
      assert.equal(assertion.ok, true, `${scenario.id} assertion failed: ${assertion.name} ${assertion.detail ?? ''}`)
      assert.equal(assertion.passed, true)
    }
  }
  const unverifiedText = report.unverified.map((item) => `${item.area} ${item.reason} ${item.requiredAction}`).join('\n')
  assert.ok(Array.isArray(report.unverified) && report.unverified.length >= 3)
  assert.match(unverifiedText, /L3/i)
  assert.match(unverifiedText, /Windows/)
  assert.match(unverifiedText, /OpenShell/)
  assert.match(unverifiedText, /Conduit/)
  for (const entry of report.unverified) {
    assert.ok(entry.area && entry.reason && entry.requiredAction)
  }
  const leftovers = fs.readdirSync(tempDir).filter((name) => name.startsWith('nebis-scenario-validation-'))
  assert.deepEqual(leftovers, [], 'temporary scenario root must be cleaned up')
  assert.doesNotMatch(result.stdout, new RegExp(tempDir.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')))
})

test('SPEC-47: --real-hosts reports missing binaries as skipped and never as passed', (t) => {
  const { env } = isolatedTemp(t)
  const result = runScenarioScript(['--scenario', 'S1', '--real-hosts', '--json'], {
    ...env,
    NEBIS_CLAUDE_BIN: '/nonexistent/spec47-claude',
    NEBIS_CODEX_BIN: '/nonexistent/spec47-codex',
    NEBIS_OPENCODE_BIN: '/nonexistent/spec47-opencode',
  })
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`)
  const report = JSON.parse(result.stdout)
  assert.equal(report.evidenceClass, 'isolated-cli-e2e', 'no real host passed, so top-level evidence stays isolated')
  assert.equal(report.scenarios.find((item) => item.id === 'S1')?.status, 'passed')
  const realHosts = report.scenarios.filter((item) => item.evidenceClass === 'real-host-loopback')
  assert.equal(realHosts.length, 3)
  for (const item of realHosts) {
    assert.equal(item.status, 'skipped')
    assert.match(item.reason ?? '', /does not point to an executable|host binary not available/)
    assert.notEqual(item.status, 'passed')
  }
  assert.deepEqual(report.summary, { total: 4, passed: 1, failed: 0, skipped: 3 })
})

test('SPEC-47: driver rejects unknown scenarios and prints usage without starting work', () => {
  const bad = spawnSync(process.execPath, [SCRIPT, '--scenario', 'S9', '--json'], {
    cwd: ROOT,
    encoding: 'utf8',
    timeout: 10_000,
  })
  assert.equal(bad.status, 2)
  assert.match(bad.stderr, /unknown scenario: S9/)

  const help = spawnSync(process.execPath, [SCRIPT, '--help'], {
    cwd: ROOT,
    encoding: 'utf8',
    timeout: 10_000,
  })
  assert.equal(help.status, 0)
  assert.match(help.stdout, /verify-scenarios\.mjs/)
  assert.match(help.stdout, /--real-hosts/)
  assert.match(help.stdout, /nebis-scenario-validation\/v1/)
})
