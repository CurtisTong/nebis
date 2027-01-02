/**
 * SPEC-51: unified runtime observability, health state and report experience.
 */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import {
  OBSERVABILITY_DIMENSIONS,
  OBSERVABILITY_SCHEMA,
  buildObservabilitySnapshot,
} from '../dist/observability.js'
import { recordDroppedTurn } from '../dist/store.js'

const cliRoot = fileURLToPath(new URL('../', import.meta.url))
const cli = path.join(cliRoot, 'bin', 'nebis.mjs')
const DIMENSIONS = [
  'agentConnection',
  'hookTrigger',
  'eventCapture',
  'knowledgeInjection',
  'policyEnforcement',
  'ledgerIntegrity',
]
const HEALTH_LEVELS = new Set(['healthy', 'degraded', 'unobserved', 'blocked'])

function cleanEnv(extra = {}) {
  const env = { ...process.env, ...extra }
  for (const key of ['DSH_PROFILE_DIR', 'NEBIS_TEAM_DIR', 'NEBIS_REMOTE_DIR', 'NEBIS_REMOTE_PROVIDER', 'NEBIS_TRUSTED_POLICY_HASH']) {
    if (!(key in extra)) delete env[key]
  }
  return env
}

function runCli(args, { cwd, env = {}, input } = {}) {
  return spawnSync(process.execPath, [cli, ...args], {
    cwd,
    env: cleanEnv(env),
    encoding: 'utf8',
    input,
    timeout: 30000,
  })
}

function jsonOf(res, args = []) {
  assert.equal(res.status, 0, `${args.join(' ')}\nstdout:\n${res.stdout}\nstderr:\n${res.stderr}`)
  return JSON.parse(res.stdout)
}

function makeWorkspace(t, prefix = 'nebis-spec51-') {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const home = path.join(root, 'home')
  const project = path.join(root, 'project')
  fs.mkdirSync(home, { recursive: true })
  fs.mkdirSync(path.join(project, '.git'), { recursive: true })
  const env = { HOME: home, USERPROFILE: home }
  const init = runCli(['init', '--scope', 'project', '--preset', 'balanced', '--json'], { cwd: project, env })
  assert.equal(init.status, 0, init.stderr)
  return { root, home, project, env, store: path.join(project, '.nebis') }
}

function assertSnapshotShape(snapshot) {
  assert.equal(snapshot.schema, OBSERVABILITY_SCHEMA)
  assert.equal(snapshot.schema, 'nebis-health/v1')
  assert.equal(typeof snapshot.scope, 'string')
  assert.ok(snapshot.scope.length > 0)
  assert.equal(typeof snapshot.generatedAt, 'string')
  assert.ok(Number.isFinite(Date.parse(snapshot.generatedAt)))
  assert.ok(HEALTH_LEVELS.has(snapshot.overallHealth))
  assert.deepEqual(Object.keys(snapshot.dimensions).sort(), [...DIMENSIONS].sort())
  for (const key of DIMENSIONS) {
    const entry = snapshot.dimensions[key]
    assert.ok(HEALTH_LEVELS.has(entry.status), `${key}.status=${entry.status}`)
    assert.equal(typeof entry.code, 'string')
    assert.ok(entry.code.length > 0)
    assert.equal(typeof entry.summary, 'string')
    assert.ok(entry.summary.length > 0)
    assert.equal(typeof entry.metrics, 'object')
    assert.notEqual(entry.metrics, null)
    assert.ok(!Array.isArray(entry.metrics))
    assert.ok(entry.nextCommand === null || typeof entry.nextCommand === 'string')
  }
  assert.ok(Array.isArray(snapshot.nextActions))
  for (const action of snapshot.nextActions) {
    assert.equal(typeof action.dimension, 'string')
    assert.equal(typeof action.code, 'string')
    assert.equal(typeof action.command, 'string')
  }
  assert.ok(Array.isArray(OBSERVABILITY_DIMENSIONS))
}

function snapshotSummary(snapshot) {
  return {
    overallHealth: snapshot.overallHealth,
    statuses: Object.fromEntries(DIMENSIONS.map((key) => [key, snapshot.dimensions[key].status])),
  }
}

test('SPEC-51 observability module: pure read-only snapshot with schema and six dimensions', (t) => {
  const fx = makeWorkspace(t)
  const before = fs.readdirSync(fx.store, { recursive: true }).map(String).sort()
  const now = Date.parse('2027-01-02T00:00:00.000Z')
  const snapshot = buildObservabilitySnapshot({ scope: 'project', cwd: fx.project, home: fx.home, now })
  assertSnapshotShape(snapshot)
  assert.equal(snapshot.generatedAt, '2027-01-02T00:00:00.000Z')
  assert.equal(snapshot.scope, 'project')
  assert.equal(snapshot.overallHealth, 'unobserved')
  assert.equal(snapshot.dimensions.policyEnforcement.status, 'healthy')
  assert.equal(snapshot.dimensions.ledgerIntegrity.status, 'healthy')
  const after = fs.readdirSync(fx.store, { recursive: true }).map(String).sort()
  assert.deepEqual(after, before, 'observability projection must not write to the store')

  // Also accepts the (scope, options) call shape and defaults generatedAt.
  const second = buildObservabilitySnapshot('project', { cwd: fx.project, home: fx.home })
  assertSnapshotShape(second)
  assert.equal(second.scope, 'project')
})

test('SPEC-51 consistency: doctor, status and report share the exact same health snapshot', (t) => {
  const fx = makeWorkspace(t)
  const added = runCli(['add', 'Always state tax on quotes.', '--scope', 'project', '--no-export', '--json'], {
    cwd: fx.project,
    env: fx.env,
  })
  assert.equal(added.status, 0, added.stderr)
  const memoryRows = fs
    .readFileSync(path.join(fx.store, 'memory.jsonl'), 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line))
  const memoryId = memoryRows.find((row) => row.status === 'merged' && typeof row.id === 'string')?.id
  assert.ok(memoryId, 'expected a merged memory row')
  const record = runCli(['record', '--scope', 'project', '--source', 'plugin', '--tool', 'claude-code', '--json'], {
    cwd: fx.project,
    env: fx.env,
    input: JSON.stringify({
      ts: new Date().toISOString(),
      tool: 'claude-code',
      session: 'sess-spec51',
      outcome: 'success',
      signals: [],
    }),
  })
  assert.equal(record.status, 0, record.stderr)
  const usage = runCli(['usage', 'memory', memoryId, '--scope', 'project', '--session', 'sess-spec51', '--json'], {
    cwd: fx.project,
    env: fx.env,
  })
  assert.equal(usage.status, 0, usage.stderr)

  const doctor = jsonOf(runCli(['doctor', '--json'], { cwd: fx.project, env: fx.env }), ['doctor'])
  const status = jsonOf(runCli(['status', '--json'], { cwd: fx.project, env: fx.env }), ['status'])
  const report = jsonOf(runCli(['report', '--json'], { cwd: fx.project, env: fx.env }), ['report'])
  for (const [name, payload] of [['doctor', doctor], ['status', status], ['report', report]]) {
    assertSnapshotShape(payload.observability)
    assert.equal(payload.observability.scope, 'project', `${name} scope`)
  }
  assert.deepEqual(snapshotSummary(doctor.observability), snapshotSummary(status.observability))
  assert.deepEqual(snapshotSummary(doctor.observability), snapshotSummary(report.observability))
  assert.equal(doctor.observability.dimensions.hookTrigger.status, 'healthy')
  assert.equal(doctor.observability.dimensions.eventCapture.status, 'healthy')
  assert.equal(doctor.observability.dimensions.knowledgeInjection.status, 'healthy')
  assert.equal(doctor.observability.overallHealth, 'healthy')

  const doctorText = runCli(['doctor'], { cwd: fx.project, env: fx.env })
  assert.equal(doctorText.status, 0, doctorText.stderr)
  assert.match(doctorText.stdout, /health: healthy \(nebis-health\/v1\)/)
  for (const key of DIMENSIONS) assert.match(doctorText.stdout, new RegExp(key))

  const doctorZh = runCli(['doctor', '--locale', 'zh'], { cwd: fx.project, env: fx.env })
  assert.equal(doctorZh.status, 0, doctorZh.stderr)
  assert.match(doctorZh.stdout, /健康状态: healthy \(nebis-health\/v1\)/)
  for (const key of DIMENSIONS) assert.match(doctorZh.stdout, new RegExp(key))

  const statusText = runCli(['status'], { cwd: fx.project, env: fx.env })
  assert.equal(statusText.status, 0, statusText.stderr)
  assert.match(statusText.stdout, /health: healthy \(nebis-health\/v1\)/)
  const statusZh = runCli(['status', '--locale', 'zh'], { cwd: fx.project, env: fx.env })
  assert.equal(statusZh.status, 0, statusZh.stderr)
  assert.match(statusZh.stdout, /健康状态: healthy \(nebis-health\/v1\)/)

  const reportText = runCli(['report'], { cwd: fx.project, env: fx.env })
  assert.equal(reportText.status, 0, reportText.stderr)
  assert.match(reportText.stdout, /health: healthy \(nebis-health\/v1\)/)
  for (const key of DIMENSIONS) assert.match(reportText.stdout, new RegExp(key))
  const reportZhText = runCli(['report', '--locale', 'zh'], { cwd: fx.project, env: fx.env })
  assert.equal(reportZhText.status, 0, reportZhText.stderr)
  assert.match(reportZhText.stdout, /健康状态: healthy \(nebis-health\/v1\)/)

  const written = jsonOf(runCli(['report', '--write', '--json'], { cwd: fx.project, env: fx.env }), ['report --write'])
  assert.equal(written.written.path.endsWith('.html'), true)
  const html = fs.readFileSync(written.written.path, 'utf8')
  assert.match(html, /runtime health/i)
  assert.match(html, /nebis-health\/v1/)
  for (const key of DIMENSIONS) assert.match(html, new RegExp(key))
  assert.match(html, /overall healthy/i)
})

test('SPEC-51 degraded: current dropped turns make event capture degraded', (t) => {
  const fx = makeWorkspace(t)
  const record = runCli(['record', '--scope', 'project', '--source', 'plugin', '--tool', 'claude-code', '--json'], {
    cwd: fx.project,
    env: fx.env,
    input: JSON.stringify({
      ts: new Date(Date.now() - 60_000).toISOString(),
      tool: 'claude-code',
      session: 'sess-drop',
      outcome: 'success',
      signals: [],
    }),
  })
  assert.equal(record.status, 0, record.stderr)
  assert.equal(recordDroppedTurn('project', { tool: 'claude-code', reason: 'lock-timeout' }, { cwd: fx.project, home: fx.home }), true)

  const doctor = jsonOf(runCli(['doctor', '--json'], { cwd: fx.project, env: fx.env }), ['doctor'])
  const status = jsonOf(runCli(['status', '--json'], { cwd: fx.project, env: fx.env }), ['status'])
  const report = jsonOf(runCli(['report', '--json'], { cwd: fx.project, env: fx.env }), ['report'])
  for (const payload of [doctor, status, report]) {
    assert.equal(payload.observability.overallHealth, 'degraded')
    assert.equal(payload.observability.dimensions.eventCapture.status, 'degraded')
    assert.equal(payload.observability.dimensions.eventCapture.metrics.drops.current, true)
  }
  assert.deepEqual(snapshotSummary(doctor.observability), snapshotSummary(status.observability))
  assert.deepEqual(snapshotSummary(doctor.observability), snapshotSummary(report.observability))
  assert.equal(doctor.observability.dimensions.ledgerIntegrity.status, 'healthy')
})

test('SPEC-51 blocked: ledger chain mismatch is blocked and keeps doctor exit-code semantics', (t) => {
  const fx = makeWorkspace(t)
  const added = runCli(['add', 'Always state tax on quotes.', '--scope', 'project', '--json'], {
    cwd: fx.project,
    env: fx.env,
  })
  assert.equal(added.status, 0, added.stderr)
  const ledger = path.join(fx.store, 'ledger.jsonl')
  const lines = fs.readFileSync(ledger, 'utf8').split('\n').filter(Boolean)
  assert.ok(lines.length > 0)
  const first = JSON.parse(lines[0])
  first.event = 'tampered'
  lines[0] = JSON.stringify(first)
  fs.writeFileSync(ledger, `${lines.join('\n')}\n`)

  const doctorRes = runCli(['doctor', '--json'], { cwd: fx.project, env: fx.env })
  assert.equal(doctorRes.status, 0, 'default doctor stays exit 0')
  const doctor = JSON.parse(doctorRes.stdout)
  const status = jsonOf(runCli(['status', '--json'], { cwd: fx.project, env: fx.env }), ['status'])
  const report = jsonOf(runCli(['report', '--json'], { cwd: fx.project, env: fx.env }), ['report'])
  for (const payload of [doctor, status, report]) {
    assert.equal(payload.observability.overallHealth, 'blocked')
    assert.equal(payload.observability.dimensions.ledgerIntegrity.status, 'blocked')
    assert.equal(payload.observability.dimensions.ledgerIntegrity.code, 'ledger-chain-mismatch')
    assert.equal(payload.observability.dimensions.ledgerIntegrity.nextCommand, null)
  }
  assert.deepEqual(snapshotSummary(doctor.observability), snapshotSummary(status.observability))
  assert.deepEqual(snapshotSummary(doctor.observability), snapshotSummary(report.observability))
})

test('SPEC-51 blocked: quarantine blocks policy enforcement while doctor --strict stays exit 3', (t) => {
  const fx = makeWorkspace(t)
  const quarantineDir = path.join(fx.store, 'quarantine')
  fs.mkdirSync(quarantineDir, { recursive: true })
  fs.writeFileSync(
    path.join(quarantineDir, 'demo.json'),
    JSON.stringify({
      format: 'nebis-skill-quarantine/v1',
      schema: 1,
      skill: 'demo',
      scope: 'project',
      reason: 'spec-51 test quarantine',
      quarantinedAt: new Date().toISOString(),
      evidenceDigest: null,
      severity: 'high',
      triggeredBy: 'test',
    }),
  )
  const doctorRes = runCli(['doctor', '--json'], { cwd: fx.project, env: fx.env })
  assert.equal(doctorRes.status, 0, 'default doctor stays exit 0')
  const doctor = JSON.parse(doctorRes.stdout)
  const status = jsonOf(runCli(['status', '--json'], { cwd: fx.project, env: fx.env }), ['status'])
  const report = jsonOf(runCli(['report', '--json'], { cwd: fx.project, env: fx.env }), ['report'])
  for (const payload of [doctor, status, report]) {
    assert.equal(payload.observability.overallHealth, 'blocked')
    assert.equal(payload.observability.dimensions.policyEnforcement.status, 'blocked')
    assert.equal(payload.observability.dimensions.policyEnforcement.code, 'skills-quarantined')
  }
  assert.deepEqual(snapshotSummary(doctor.observability), snapshotSummary(status.observability))
  const strict = runCli(['doctor', '--strict', '--json'], { cwd: fx.project, env: fx.env })
  assert.equal(strict.status, 3, '--strict keeps exit code 3')
})

test('SPEC-51 public API re-exports the observability projection', async () => {
  const api = await import('../dist/api.js')
  assert.equal(api.OBSERVABILITY_SCHEMA, 'nebis-health/v1')
  assert.equal(typeof api.buildObservabilitySnapshot, 'function')
})
