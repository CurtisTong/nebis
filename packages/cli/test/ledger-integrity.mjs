import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import { JSONL_TAIL_STATES, LedgerWriteError, inspectJsonlTail, repairLedgerTail } from '../dist/ledger.js'
import { appendLedger, initScope, layout, withStoreLock } from '../dist/store.js'
import { readJsonl } from '../dist/util.js'

const cliBin = path.resolve(fileURLToPath(new URL('../bin/nebis.mjs', import.meta.url)))

function makeStore(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'nebis-ledger-integrity-')))
  const home = path.join(root, 'home')
  const project = path.join(root, 'project')
  fs.mkdirSync(home, { recursive: true })
  fs.mkdirSync(path.join(project, '.git'), { recursive: true })
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const env = { ...process.env, HOME: home, USERPROFILE: home }
  for (const key of ['DSH_PROFILE_DIR', 'NEBIS_TEAM_DIR', 'NEBIS_REMOTE_DIR', 'NEBIS_REMOTE_PROVIDER']) delete env[key]
  const run = (args, opts = {}) =>
    spawnSync(process.execPath, [cliBin, ...args], {
      cwd: opts.cwd ?? project,
      env,
      encoding: 'utf8',
      ...opts,
    })
  const init = run(['init', '--json'])
  assert.equal(init.status, 0, init.stderr)
  initScope('project', { cwd: project, home })
  return { root, home, project, env, run, ledger: layout('project', { cwd: project, home }).ledger }
}

test('inspectJsonlTail distinguishes absent, complete, and torn tails without scanning the whole file', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nebis-jsonl-tail-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const file = path.join(dir, 'ledger.jsonl')
  assert.equal(inspectJsonlTail(file).state, JSONL_TAIL_STATES.ABSENT)

  fs.writeFileSync(file, '{"event":"a"}\n', 'utf8')
  assert.equal(inspectJsonlTail(file).state, JSONL_TAIL_STATES.COMPLETE)

  fs.writeFileSync(file, '{"event":"a"}\n{"event":"cut', 'utf8')
  const torn = inspectJsonlTail(file)
  assert.equal(torn.state, JSONL_TAIL_STATES.TORN)
  assert.equal(torn.tailBytes, Buffer.byteLength('{"event":"cut'))
  assert.equal(torn.parseable, false)

  fs.writeFileSync(file, '{"event":"a"}\n{"event":"complete"}', 'utf8')
  const parseable = inspectJsonlTail(file)
  assert.equal(parseable.state, JSONL_TAIL_STATES.TORN)
  assert.equal(parseable.parseable, true)
})

test('P0: ledger append refuses a torn tail, doctor detects it, and repair quarantines and audits the tail', (t) => {
  const { project, home, run, ledger } = makeStore(t)
  const original = fs.readFileSync(ledger, 'utf8')
  const tornBytes = '{"ts":"2026-12-26T00:00:00.000Z","event":"cut'
  fs.appendFileSync(ledger, tornBytes)

  assert.throws(
    () => appendLedger('project', { ts: new Date().toISOString(), event: 'would-corrupt' }, { cwd: project, home }),
    (err) => {
      assert.ok(err instanceof LedgerWriteError, 'torn ledger must throw LedgerWriteError, not a body ValidationError')
      assert.equal(err.code, 'ERR_LEDGER_TORN')
      assert.match(err.message, /incomplete ledger\.jsonl final line/)
      return true
    },
  )
  assert.equal(fs.readFileSync(ledger, 'utf8'), original + tornBytes, 'refused append must not modify the file')

  const doctor = run(['doctor', '--json'])
  assert.equal(doctor.status, 0, doctor.stderr)
  const doc = JSON.parse(doctor.stdout)
  assert.equal(doc.defects.incompleteLedgers.length, 1)
  assert.equal(doc.defects.incompleteLedgers[0].scope, 'project')
  assert.ok(doc.problems.groups.some((group) => group.key === 'incompleteLedgers' && group.count === 1))

  const dry = run(['doctor', '--repair-ledger', '--json'])
  assert.equal(dry.status, 0, dry.stderr)
  const dryDoc = JSON.parse(dry.stdout)
  assert.equal(dryDoc.dryRun, true)
  assert.equal(dryDoc.results[0].action, 'would-quarantine')
  assert.equal(fs.readFileSync(ledger, 'utf8'), original + tornBytes, 'dry run must not mutate the ledger')

  const applied = run(['doctor', '--repair-ledger', '--write', '--json'])
  assert.equal(applied.status, 0, applied.stderr)
  const repaired = JSON.parse(applied.stdout)
  assert.equal(repaired.dryRun, false)
  assert.equal(repaired.results[0].repaired, true)
  assert.equal(repaired.results[0].action, 'truncated')
  assert.equal(repaired.results[0].tailBytes, Buffer.byteLength(tornBytes))

  const archive = path.join(path.dirname(ledger), repaired.results[0].archivedFile)
  assert.equal(fs.readFileSync(archive, 'utf8'), tornBytes, 'damaged bytes must survive in quarantine')
  const rows = readJsonl(ledger)
  assert.ok(rows.some((row) => row.event === 'ledger:tail-repaired' && row.action === 'truncated'))
  assert.equal(rows.at(-1).sha256, repaired.results[0].sha256)

  appendLedger('project', { ts: new Date().toISOString(), event: 'after-repair' }, { cwd: project, home })
  assert.ok(readJsonl(ledger).some((row) => row.event === 'after-repair'))
})

test('P0: a parseable final line missing only its newline is preserved and terminated', (t) => {
  const { project, home, ledger } = makeStore(t)
  fs.appendFileSync(ledger, '{"ts":"2026-12-26T00:00:00.000Z","event":"last-complete"}')
  const result = repairLedgerTail(ledger, { scope: 'project', reason: 'test' })
  assert.equal(result.repaired, true)
  assert.equal(result.action, 'terminated')
  assert.equal(result.archivedFile, null)
  const rows = readJsonl(ledger)
  assert.ok(rows.some((row) => row.event === 'last-complete'))
  assert.ok(rows.some((row) => row.event === 'ledger:tail-repaired' && row.action === 'terminated'))
  assert.equal(fs.existsSync(path.join(path.dirname(ledger), '.ledger-quarantine')), false)
  appendLedger('project', { ts: new Date().toISOString(), event: 'next' }, { cwd: project, home })
})

test('P1: stale lock recovery records an auditable ledger event', (t) => {
  const { project, home, ledger } = makeStore(t)
  const lockFile = path.join(path.dirname(ledger), '.lock')
  fs.writeFileSync(lockFile, '99999999 1000 stale-token\n', 'utf8')
  let ran = false
  withStoreLock('project', () => { ran = true }, { cwd: project, home })
  assert.equal(ran, true)
  const rows = readJsonl(ledger)
  const row = rows.find((entry) => entry.event === 'lock:stale-recovered')
  assert.ok(row, 'stale lock recovery must be recorded in the ledger')
  assert.equal(row.scope, 'project')
  assert.equal(row.lock, '.lock')
  assert.equal(row.ownerPid, 99999999)
  assert.equal(row.reason, 'dead-owner')
})
