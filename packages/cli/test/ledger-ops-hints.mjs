/**
 * P0/P1 operational closeout: torn ledger hints on init/doctor, quarantine
 * retention policy, and additive structured errorCode on --json failures.
 */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import { errorCodeFor } from '../dist/cli-core.js'
import { beginStoreTx, initScope, layout } from '../dist/store.js'

const cli = fileURLToPath(new URL('../bin/nebis.mjs', import.meta.url))

function makeProject(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'nebis-ledger-hints-')))
  const home = path.join(root, 'home')
  const project = path.join(root, 'project')
  fs.mkdirSync(home, { recursive: true })
  fs.mkdirSync(path.join(project, '.git'), { recursive: true })
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const env = { ...process.env, HOME: home, USERPROFILE: home }
  for (const key of ['DSH_PROFILE_DIR', 'NEBIS_TEAM_DIR', 'NEBIS_REMOTE_DIR', 'NEBIS_REMOTE_PROVIDER']) delete env[key]
  const run = (args, opts = {}) =>
    spawnSync(process.execPath, [cli, ...args], {
      cwd: opts.cwd ?? project,
      env,
      encoding: 'utf8',
      input: opts.input,
      timeout: 20000,
    })
  const init = run(['init', '--scope', 'project', '--json'])
  assert.equal(init.status, 0, init.stderr)
  assert.deepEqual(JSON.parse(init.stdout).warnings, [])
  const ledger = layout('project', { cwd: project, home }).ledger
  return { root, home, project, env, run, ledger }
}

test('P0: init warns about a torn ledger without repairing it and doctor keeps the repair hint', (t) => {
  const fx = makeProject(t)
  const torn = '{"ts":"2026-12-26T00:00:00.000Z","event":"cut'
  const before = fs.readFileSync(fx.ledger, 'utf8') + torn
  fs.writeFileSync(fx.ledger, before)

  const initJson = fx.run(['init', '--scope', 'project', '--json'])
  assert.equal(initJson.status, 0, initJson.stderr)
  const payload = JSON.parse(initJson.stdout)
  assert.equal(payload.created, false)
  assert.equal(payload.warnings.length, 1)
  assert.equal(payload.warnings[0].code, 'ledger-tail-torn')
  assert.equal(payload.warnings[0].errorCode, 'ERR_LEDGER_TORN')
  assert.match(payload.warnings[0].advice, /nebis doctor --repair-ledger --write/)
  assert.match(payload.warnings[0].advice, /\.ledger-quarantine\//)
  assert.match(payload.warnings[0].advice, /never auto-pruned/)
  assert.equal(fs.readFileSync(fx.ledger, 'utf8'), before, 'init must not repair or mutate the torn ledger')
  assert.equal(fs.existsSync(path.join(path.dirname(fx.ledger), '.ledger-quarantine')), false)

  const initText = fx.run(['init', '--scope', 'project'])
  assert.equal(initText.status, 0, initText.stderr)
  assert.match(initText.stdout, /WARNING — ledger\.jsonl ends with/)
  assert.match(initText.stdout, /nebis doctor --repair-ledger --write/)
  assert.match(initText.stdout, /never auto-pruned/)

  const doctorJson = fx.run(['doctor', '--json'])
  assert.equal(doctorJson.status, 0, doctorJson.stderr)
  const doctor = JSON.parse(doctorJson.stdout)
  assert.equal(doctor.defects.incompleteLedgers.length, 1)
  assert.equal(doctor.defects.incompleteLedgers[0].errorCode, 'ERR_LEDGER_TORN')
  assert.match(doctor.defects.incompleteLedgers[0].advice, /nebis doctor --repair-ledger --write/)
  assert.match(doctor.defects.incompleteLedgers[0].advice, /never auto-pruned/)

  const doctorText = fx.run(['doctor'])
  assert.equal(doctorText.status, 0, doctorText.stderr)
  assert.match(doctorText.stdout, /\[ERR_LEDGER_TORN\]/)
  assert.match(doctorText.stdout, /nebis doctor --repair-ledger --write/)
  assert.match(doctorText.stdout, /\.ledger-quarantine\//)
})

test('P0: repair archives quarantined bytes and keeps them across gc', (t) => {
  const fx = makeProject(t)
  const torn = '{"ts":"2026-12-26T00:00:00.000Z","event":"broken'
  fs.appendFileSync(fx.ledger, torn)

  const dry = fx.run(['doctor', '--repair-ledger', '--json'])
  assert.equal(dry.status, 0, dry.stderr)
  const dryPayload = JSON.parse(dry.stdout)
  assert.equal(dryPayload.quarantinePolicy.retention, 'retained')
  assert.equal(dryPayload.quarantinePolicy.autoPruned, false)
  assert.equal(dryPayload.results[0].action, 'would-quarantine')

  const applied = fx.run(['doctor', '--repair-ledger', '--write', '--json'])
  assert.equal(applied.status, 0, applied.stderr)
  const repaired = JSON.parse(applied.stdout)
  const archive = path.join(path.dirname(fx.ledger), repaired.results[0].archivedFile)
  assert.equal(fs.readFileSync(archive, 'utf8'), torn)

  const gc = fx.run(['gc', '--write', '--json'])
  assert.equal(gc.status, 0, gc.stderr)
  assert.equal(fs.readFileSync(archive, 'utf8'), torn, 'quarantine archives must survive gc')
  assert.equal(fs.existsSync(archive), true)
})

test('P0: a torn ledger write failure carries ERR_LEDGER_TORN alongside error and code', (t) => {
  const fx = makeProject(t)
  fs.writeFileSync(
    path.join(fx.project, '.nebis', 'memory.jsonl'),
    JSON.stringify({
      id: 'm-ledger-hint',
      scope: 'project',
      status: 'merged',
      kind: 'fact',
      claim: 'Always record tax on quotes.',
      ts: new Date().toISOString(),
      evidence: [],
    }) + '\n',
  )
  fs.appendFileSync(fx.ledger, '{"ts":"2026-12-26T00:00:00.000Z","event":"cut')
  const res = fx.run(['export', '--scope', 'project', '--tool', 'agents', '--write', '--json'])
  assert.equal(res.status, 3, `${res.stdout}\n${res.stderr}`)
  const payload = JSON.parse(res.stdout)
  assert.equal(payload.code, 3)
  assert.equal(typeof payload.error, 'string')
  assert.match(payload.error, /incomplete ledger\.jsonl final line/)
  assert.equal(payload.errorCode, 'ERR_LEDGER_TORN')
  assert.equal(fs.existsSync(path.join(fx.project, '.agents', 'skills', 'nebis-memory')), false)
})

test('P1: pending store transactions emit ERR_TX_PENDING on JSON failures and doctor diagnostics', (t) => {
  const fx = makeProject(t)
  const tx = beginStoreTx(
    'project',
    {
      op: 'proposal.accept',
      proposalId: 'p-20261226-001',
      proposalScope: 'skill',
      target: 'guarded-skill',
      previousSkillText: null,
    },
    { cwd: fx.project, home: fx.home },
  )

  const gc = fx.run(['--scope', 'project', 'gc', '--write', '--json'])
  assert.equal(gc.status, 3, gc.stderr)
  const gcPayload = JSON.parse(gc.stdout)
  assert.equal(gcPayload.code, 3)
  assert.match(gcPayload.error, /unfinished store transaction/)
  assert.equal(gcPayload.errorCode, 'ERR_TX_PENDING')

  const exportRes = fx.run(['--scope', 'project', 'export', '--write', '--tool', 'agents', '--json'])
  assert.equal(exportRes.status, 3, exportRes.stderr)
  const exportPayload = JSON.parse(exportRes.stdout)
  assert.match(exportPayload.error, /unfinished store transaction/)
  assert.equal(exportPayload.errorCode, 'ERR_TX_PENDING')

  const doctor = JSON.parse(fx.run(['doctor', '--json']).stdout)
  const entry = doctor.defects.pendingTransactions.find((item) => item.txId === tx.txId)
  assert.ok(entry)
  assert.equal(entry.errorCode, 'ERR_TX_PENDING')
  assert.match(entry.advice, /doctor --recover-tx --write/)
})

test('P1: errorCode classification is stable for ledger, tx and evidence families', () => {
  assert.equal(errorCodeFor('incomplete ledger.jsonl final line (3 byte(s) at offset 0); writing would fuse records', 3), 'ERR_LEDGER_TORN')
  assert.equal(errorCodeFor('corrupt JSONL in /tmp/store/.nebis/ledger.jsonl at line 2: Unexpected token', 2), 'ERR_LEDGER_CORRUPT')
  assert.equal(errorCodeFor('ledger hash chain does not verify (ledger-hash-mismatch@2: ...)', 2), 'ERR_LEDGER_CHAIN')
  assert.equal(errorCodeFor('ledger append lock failed: lock timeout after 2000ms: /tmp/ledger-append.lock', 2), 'ERR_LEDGER_LOCK')
  assert.equal(errorCodeFor('ledger write failed (EACCES): EACCES: permission denied, open ledger.jsonl', 2), 'ERR_LEDGER_IO')
  assert.equal(errorCodeFor('ERR_LEDGER_IO: ledger write failed (EACCES): permission denied', 2), 'ERR_LEDGER_IO')
  assert.equal(errorCodeFor('incomplete memory.jsonl final line, inspect and repair it before writing', 3), 'ERR_MEMORY_TORN')
  assert.equal(errorCodeFor('unfinished store transaction tx-1 (prepared, proposal p-1) in project scope', 3), 'ERR_TX_PENDING')
  assert.equal(errorCodeFor('unfinished rollback_committed transaction tx-1 (proposal p-1)', 3), 'ERR_TX_PENDING')
  assert.equal(errorCodeFor('transaction journal is CORRUPT', 3), 'ERR_TX_CORRUPT')
  assert.equal(errorCodeFor('evidence-not-observed(session-1)', 3), 'ERR_EVIDENCE_NOT_OBSERVED')
  assert.equal(errorCodeFor('evidence-unverifiable(session-1)', 3), 'ERR_EVIDENCE_UNVERIFIABLE')
  assert.equal(errorCodeFor('team skill admission refused: demo (skill-digest-mismatch)', 3), 'ERR_SKILL_ADMISSION')
  assert.equal(errorCodeFor('no skill read was recorded', 1), 'ERR_FAILURE')
  assert.equal(errorCodeFor('unknown --tool: nope', 2), 'ERR_USAGE')
})
