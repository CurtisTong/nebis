/**
 * SPEC-35: Tier 2 runtime backend round-trip verification harness.
 */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const repoRoot = path.resolve(fileURLToPath(new URL('../../../', import.meta.url)))
const script = path.join(repoRoot, 'scripts', 'verify-runtime-backends.mjs')

function cleanEnv(extra = {}) {
  const env = { ...process.env, ...extra }
  for (const key of ['NEBIS_OPENSHELL_BIN', 'NEBIS_CONDUIT_BIN']) {
    if (!(key in extra)) delete env[key]
  }
  return env
}

function runScript(args, { env = {} } = {}) {
  return spawnSync(process.execPath, [script, ...args], {
    encoding: 'utf8',
    timeout: 120000,
    env: cleanEnv(env),
  })
}

test('SPEC-35 offline round-trip passes OpenShell and Conduit/MCP Gateway', () => {
  const res = runScript(['--backend', 'all', '--json'])
  assert.equal(res.status, 0, `stdout:\n${res.stdout}\nstderr:\n${res.stderr}`)
  const results = JSON.parse(res.stdout)
  assert.ok(Array.isArray(results))
  assert.equal(results.length, 2)
  const byBackend = Object.fromEntries(results.map((result) => [result.backend, result]))
  for (const backend of ['openshell', 'conduit']) {
    const result = byBackend[backend]
    assert.ok(result, `missing ${backend} result`)
    assert.equal(result.status, 'passed', `${backend}: ${JSON.stringify(result)}`)
    assert.equal(result.ok, true)
    assert.equal(result.mode, 'offline')
    assert.ok(result.checks)
  }
  assert.equal(byBackend.openshell.checks.enforcementTier, 'tier2-compiled-backends')
  assert.equal(byBackend.openshell.checks.conformantRuntimeConformance, 'observed-conformant')
  assert.equal(byBackend.openshell.checks.violatingRuntimeConformance, 'observed-violation')
  assert.equal(byBackend.openshell.checks.autoQuarantined, true)
  assert.equal(byBackend.openshell.checks.revokedTokenWritten, true)
  assert.equal(byBackend.openshell.checks.postQuarantineExportExitCode, 3)
  assert.equal(byBackend.conduit.checks.gatewaySchema, 'nebis-mcp-gateway-policy/v1')
  assert.deepEqual(byBackend.conduit.checks.evaluationOrder, ['deny', 'allow', 'default-deny'])
  assert.equal(byBackend.conduit.checks.defaultAction, 'deny')
  assert.equal(byBackend.conduit.checks.fsyncBeforeSideEffect, true)
  assert.equal(byBackend.conduit.checks.taskScopedLease, true)
  assert.equal(byBackend.conduit.checks.taintFirewallBlocked, true)
  assert.equal(byBackend.conduit.checks.autoQuarantined, true)
  assert.equal(byBackend.conduit.checks.revokedTokenWritten, true)
  assert.equal(byBackend.conduit.checks.postRevocationFrozen, true)
})

test('SPEC-35 --real reports missing binaries as skipped, never fakes pass', (t) => {
  const emptyBin = fs.mkdtempSync(path.join(os.tmpdir(), 'nebis-no-runtime-bin-'))
  t.after(() => fs.rmSync(emptyBin, { recursive: true, force: true }))
  const res = runScript(['--backend', 'all', '--real', '--json'], {
    env: { PATH: emptyBin },
  })
  assert.equal(res.status, 0, `stdout:\n${res.stdout}\nstderr:\n${res.stderr}`)
  const results = JSON.parse(res.stdout)
  assert.ok(Array.isArray(results))
  assert.equal(results.length, 2)
  for (const result of results) {
    assert.equal(result.status, 'skipped', `expected skipped, got ${JSON.stringify(result)}`)
    assert.equal(result.mode, 'real')
    assert.equal(result.skipped, true)
    assert.notEqual(result.ok, true)
  }
  assert.equal(results.some((result) => result.status === 'passed'), false)
})

test('SPEC-35 --help documents backend selection and --real', () => {
  const res = runScript(['--help'])
  assert.equal(res.status, 0, res.stderr)
  assert.match(res.stdout, /--backend/)
  assert.match(res.stdout, /--real/)
  assert.match(res.stdout, /openshell/)
  assert.match(res.stdout, /conduit/)
})
