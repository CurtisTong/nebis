/**
 * SPEC-21 / LEDGER-007: repair is atomic and durable. Archive bytes are fsynced
 * before the ledger is cut, the whole sequence runs under the ledger append
 * lock, and a crash between truncation and the `ledger:tail-repaired` audit row
 * is completed by the next `doctor --repair-ledger --write` via the durable
 * `.ledger-quarantine/repair-pending.json` marker.
 */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import {
  appendLedgerRecord,
  inspectJsonlTail,
  ledgerRepairPendingPath,
  readLedgerRepairPending,
  repairLedgerTail,
  verifyLedgerIntegrity,
} from '../dist/ledger.js'
import { initScope, layout } from '../dist/store.js'
import { readJsonl, sha256Bytes, withFileLock } from '../dist/util.js'

const BIN = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'nebis.mjs')

function makeSandbox(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'nebis-repair-atomic-')))
  const home = path.join(root, 'home')
  const project = path.join(root, 'project')
  fs.mkdirSync(home, { recursive: true })
  fs.mkdirSync(path.join(project, '.git'), { recursive: true })
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  initScope('project', { cwd: project, home })
  const env = { ...process.env, HOME: home, USERPROFILE: home }
  for (const key of ['DSH_PROFILE_DIR', 'NEBIS_TEAM_DIR', 'NEBIS_REMOTE_DIR', 'NEBIS_REMOTE_PROVIDER']) delete env[key]
  const run = (args, opts = {}) =>
    spawnSync(process.execPath, [BIN, ...args], { cwd: opts.cwd ?? project, env, encoding: 'utf8', timeout: 30000 })
  const paths = layout('project', { cwd: project, home })
  return { root, home, project, env, run, paths, ledger: paths.ledger, quarantine: path.join(paths.root, '.ledger-quarantine') }
}

function seedRows(ledger, count = 2) {
  for (let index = 1; index <= count; index += 1) {
    appendLedgerRecord(ledger, { ts: `2026-12-29T00:00:0${index}.000Z`, scope: 'project', event: 'audit:window', n: index })
  }
}

function events(ledger) {
  return readJsonl(ledger).map((row) => row.event)
}

test('LEDGER-007: repair archives fsynced bytes under the ledger lock, audits once, and keeps seq continuity', (t) => {
  const { project, home, ledger, quarantine } = makeSandbox(t)
  seedRows(ledger, 2)
  const torn = '{"ts":"2026-12-29T00:00:09.000Z","event":"torn'
  fs.appendFileSync(ledger, torn)
  const lockPath = path.join(path.dirname(ledger), '.tx', 'ledger-append.lock')

  const originalFsync = fs.fsyncSync
  const originalTruncate = fs.ftruncateSync
  let fsyncCalls = 0
  let fsyncsBeforeTruncate = null
  let lockHeldAtTruncate = null
  let archiveAtTruncate = null
  fs.fsyncSync = (...args) => {
    fsyncCalls += 1
    return originalFsync.apply(fs, args)
  }
  fs.ftruncateSync = (...args) => {
    fsyncsBeforeTruncate = fsyncCalls
    lockHeldAtTruncate = fs.existsSync(lockPath)
    archiveAtTruncate = fs.existsSync(quarantine) && fs.readdirSync(quarantine).some((name) => name.startsWith('ledger-tail-'))
    return originalTruncate.apply(fs, args)
  }
  let result
  try {
    result = repairLedgerTail(ledger, { scope: 'project', reason: 'test:atomic' })
  } finally {
    fs.fsyncSync = originalFsync
    fs.ftruncateSync = originalTruncate
  }
  assert.equal(result.repaired, true)
  assert.equal(result.action, 'truncated')
  assert.equal(archiveAtTruncate, true, 'archive must exist before the ledger is truncated')
  assert.ok(fsyncsBeforeTruncate >= 2, `archive file and directory must be fsynced before truncate (got ${fsyncsBeforeTruncate})`)
  assert.equal(lockHeldAtTruncate, true, 'truncate must run under .tx/ledger-append.lock')
  assert.ok(fsyncCalls >= 4, `expected fsyncs for archive/truncate/audit/dir (got ${fsyncCalls})`)

  const archive = path.join(path.dirname(ledger), result.archivedFile)
  assert.equal(fs.readFileSync(archive, 'utf8'), torn, 'quarantine bytes must be preserved')
  const rows = readJsonl(ledger)
  assert.equal(rows.length, 3)
  assert.equal(rows.at(-1).event, 'ledger:tail-repaired')
  assert.equal(rows.at(-1).prevHash, rows[1].hash, 'repair event must chain from the last intact row')
  assert.equal(rows.at(-1).seq, 3)
  assert.equal(verifyLedgerIntegrity(ledger).ok, true)
  assert.equal(fs.existsSync(ledgerRepairPendingPath(ledger)), false, 'pending marker must be cleared')
  assert.equal(fs.existsSync(lockPath), false, 'ledger lock must be released')
  assert.equal(readLedgerRepairPending(ledger), null)

  // The next append continues the chain and the audit row is not duplicated.
  const next = appendLedgerRecord(ledger, { ts: '2026-12-29T00:00:10.000Z', scope: 'project', event: 'audit:after-repair' })
  assert.equal(next.seq, 4)
  assert.equal(events(ledger).filter((event) => event === 'ledger:tail-repaired').length, 1)
  assert.equal(fs.readFileSync(archive, 'utf8'), torn)
})

test('LEDGER-007: a crash after truncation but before the audit row is completed by the next doctor run', (t) => {
  const { run, ledger, quarantine } = makeSandbox(t)
  seedRows(ledger, 2)
  const torn = '{"ts":"2026-12-29T00:00:09.000Z","event":"torn'
  fs.appendFileSync(ledger, torn)
  const info = inspectJsonlTail(ledger)
  const tailBytes = fs.readFileSync(ledger).subarray(info.tailStart)
  fs.mkdirSync(quarantine, { recursive: true })
  const archivedName = 'ledger-tail-simulated.jsonl'
  const archivedPath = path.join(quarantine, archivedName)
  fs.writeFileSync(archivedPath, tailBytes)
  const marker = {
    action: 'truncated',
    tailStart: info.tailStart,
    tailBytes: info.tailBytes,
    parseable: info.parseable,
    sha256: info.sha256,
    archivedFile: path.relative(path.dirname(ledger), archivedPath),
    eventId: 'ledger-tail-repaired:simulated:1',
    scope: 'project',
    reason: 'doctor:repair-ledger',
    startedAt: '2026-12-29T00:00:00.000Z',
  }
  fs.writeFileSync(ledgerRepairPendingPath(ledger), JSON.stringify(marker, null, 2))
  // Simulate the crash: truncate happened, audit row did not.
  const fd = fs.openSync(ledger, 'r+')
  try {
    fs.ftruncateSync(fd, info.tailStart)
    fs.fsyncSync(fd)
  } finally {
    fs.closeSync(fd)
  }
  assert.equal(inspectJsonlTail(ledger).state, 'COMPLETE')
  assert.equal(readJsonl(ledger).filter((row) => row.event === 'ledger:tail-repaired').length, 0)

  const dry = run(['--scope', 'project', 'doctor', '--repair-ledger', '--json'])
  assert.equal(dry.status, 0, dry.stderr)
  const dryPayload = JSON.parse(dry.stdout)
  assert.equal(dryPayload.results[0].action, 'would-finalize-repair')
  assert.equal(readJsonl(ledger).filter((row) => row.event === 'ledger:tail-repaired').length, 0, 'dry run must not write')

  const applied = run(['--scope', 'project', 'doctor', '--repair-ledger', '--write', '--json'])
  assert.equal(applied.status, 0, applied.stderr)
  const payload = JSON.parse(applied.stdout)
  assert.equal(payload.results[0].repaired, true)
  assert.equal(payload.results[0].recoveredPending, true)
  assert.equal(payload.results[0].action, 'truncated')
  const rows = readJsonl(ledger)
  assert.equal(rows.filter((row) => row.event === 'ledger:tail-repaired').length, 1)
  assert.equal(rows.at(-1).eventId, marker.eventId)
  assert.equal(rows.at(-1).seq, 3)
  assert.equal(rows.at(-1).prevHash, rows[1].hash)
  assert.equal(verifyLedgerIntegrity(ledger).ok, true)
  assert.equal(fs.existsSync(ledgerRepairPendingPath(ledger)), false)
  assert.equal(fs.readFileSync(archivedPath, 'utf8'), torn, 'quarantine bytes must be unchanged')

  const again = run(['--scope', 'project', 'doctor', '--repair-ledger', '--write', '--json'])
  assert.equal(again.status, 0, again.stderr)
  assert.deepEqual(JSON.parse(again.stdout).results, [])
  assert.equal(readJsonl(ledger).filter((row) => row.event === 'ledger:tail-repaired').length, 1)
})

test('LEDGER-007: a crash before truncation reuses the archive and completes the repair once', (t) => {
  const { run, ledger, quarantine } = makeSandbox(t)
  seedRows(ledger, 2)
  const torn = '{"ts":"2026-12-29T00:00:09.000Z","event":"torn'
  fs.appendFileSync(ledger, torn)
  const info = inspectJsonlTail(ledger)
  const tailBytes = fs.readFileSync(ledger).subarray(info.tailStart)
  fs.mkdirSync(quarantine, { recursive: true })
  const archivedPath = path.join(quarantine, 'ledger-tail-pending.jsonl')
  fs.writeFileSync(archivedPath, tailBytes)
  const marker = {
    action: 'truncated',
    tailStart: info.tailStart,
    tailBytes: info.tailBytes,
    parseable: info.parseable,
    sha256: info.sha256,
    archivedFile: path.relative(path.dirname(ledger), archivedPath),
    eventId: 'ledger-tail-repaired:simulated:2',
    scope: 'project',
    reason: 'doctor:repair-ledger',
    startedAt: '2026-12-29T00:00:00.000Z',
  }
  fs.writeFileSync(ledgerRepairPendingPath(ledger), JSON.stringify(marker, null, 2))

  const res = run(['--scope', 'project', 'doctor', '--repair-ledger', '--write', '--json'])
  assert.equal(res.status, 0, res.stderr)
  const payload = JSON.parse(res.stdout)
  assert.equal(payload.results[0].repaired, true)
  assert.equal(payload.results[0].action, 'truncated')
  assert.equal(payload.results[0].archivedFile, marker.archivedFile, 'existing archive must be reused')
  const archives = fs.readdirSync(quarantine).filter((name) => name.startsWith('ledger-tail-'))
  assert.deepEqual(archives, ['ledger-tail-pending.jsonl'], 'no duplicate archive is written')
  assert.equal(fs.readFileSync(archivedPath, 'utf8'), torn)
  const rows = readJsonl(ledger)
  assert.equal(rows.filter((row) => row.event === 'ledger:tail-repaired').length, 1)
  assert.equal(rows.at(-1).eventId, marker.eventId)
  assert.equal(verifyLedgerIntegrity(ledger).ok, true)
  assert.equal(fs.existsSync(ledgerRepairPendingPath(ledger)), false)
})

test('LEDGER-007: repair refuses to run while another process holds the ledger append lock', (t) => {
  const { ledger, paths } = makeSandbox(t)
  seedRows(ledger, 2)
  fs.appendFileSync(ledger, '{"ts":"2026-12-29T00:00:09.000Z","event":"torn')
  const before = fs.readFileSync(ledger)
  const lockPath = path.join(paths.root, '.tx', 'ledger-append.lock')
  withFileLock(lockPath, () => {
    assert.throws(() => repairLedgerTail(ledger, { scope: 'project', reason: 'test:lock' }), (err) => {
      assert.equal(err.name, 'LedgerWriteError')
      assert.equal(err.code, 'ERR_LEDGER_LOCK')
      return true
    })
  }, { timeoutMs: 2000 })
  assert.equal(fs.readFileSync(ledger).equals(before), true, 'refused repair must not modify the ledger')
  assert.equal(readLedgerRepairPending(ledger), null)
})

test('LEDGER-007: quarantine archives survive gc after a repair', (t) => {
  const { run, ledger, quarantine } = makeSandbox(t)
  seedRows(ledger, 2)
  const torn = '{"ts":"2026-12-29T00:00:09.000Z","event":"torn'
  fs.appendFileSync(ledger, torn)
  const applied = run(['--scope', 'project', 'doctor', '--repair-ledger', '--write', '--json'])
  assert.equal(applied.status, 0, applied.stderr)
  const payload = JSON.parse(applied.stdout)
  const archive = path.join(path.dirname(ledger), payload.results[0].archivedFile)
  assert.equal(fs.readFileSync(archive, 'utf8'), torn)
  const gc = run(['--scope', 'project', 'gc', '--write', '--json'])
  assert.equal(gc.status, 0, gc.stderr)
  assert.equal(fs.existsSync(archive), true)
  assert.equal(fs.readFileSync(archive, 'utf8'), torn)
  assert.ok(fs.existsSync(quarantine))
})
