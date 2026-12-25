/**
 * Phase 1 Reliability Hardening: Transaction Protocol, Fault Injection,
 * Cleanup Errors (NEBIS-018), Quarantine Recovery Loop, Memory Idempotency
 * (NEBIS-008), and Concurrency / Stale Lock Tests.
 */
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import {
  StoreRecoveryError,
  TX_STATES,
  acquireStoreLock,
  amendMemory,
  appendMemory,
  beginStoreTx,
  commitStoreTx,
  finishStoreTx,
  initScope,
  inspectStoreTx,
  layout,
  listProposals,
  memoryHash,
  quarantineStoreTx,
  readMemory,
  readPendingStoreTx,
  recoverStoreTx,
  retireMemory,
  txJournalPath,
  writeProposal,
} from '../src/store.mjs'
import { readJsonl } from '../src/util.mjs'

const cliBin = path.resolve(fileURLToPath(new URL('../bin/nebis.mjs', import.meta.url)))

function makeSandbox(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'nebis-p1-tx-')))
  const home = path.join(root, 'home')
  const project = path.join(root, 'project')
  fs.mkdirSync(home, { recursive: true })
  fs.mkdirSync(path.join(project, '.git'), { recursive: true })
  const savedEnv = {
    HOME: process.env.HOME,
    USERPROFILE: process.env.USERPROFILE,
    NEBIS_TEAM_DIR: process.env.NEBIS_TEAM_DIR,
    NEBIS_REMOTE_DIR: process.env.NEBIS_REMOTE_DIR,
    DSH_PROFILE_DIR: process.env.DSH_PROFILE_DIR,
  }
  process.env.HOME = home
  process.env.USERPROFILE = home
  delete process.env.NEBIS_TEAM_DIR
  delete process.env.NEBIS_REMOTE_DIR
  delete process.env.DSH_PROFILE_DIR
  t.after(() => {
    // Restore permissions if any test locked down a dir
    try {
      const txDir = path.join(project, '.nebis', '.tx')
      if (fs.existsSync(txDir)) fs.chmodSync(txDir, 0o755)
    } catch { /* best-effort */ }
    for (const [key, value] of Object.entries(savedEnv)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    fs.rmSync(root, { recursive: true, force: true })
  })
  initScope('project', { cwd: project, home })
  const env = {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    NEBIS_TEAM_DIR: '',
    NEBIS_REMOTE_DIR: '',
    DSH_PROFILE_DIR: '',
  }
  const runCli = (args) =>
    spawnSync(process.execPath, [cliBin, ...args], {
      cwd: project,
      env,
      encoding: 'utf8',
    })
  return { root, home, project, env, runCli }
}

test('NEBIS-004/016: inspectStoreTx distinguishes ABSENT, VALID, CORRUPT, INVALID and UNKNOWN', (t) => {
  const { project } = makeSandbox(t)
  const file = txJournalPath('project', { cwd: project })

  assert.equal(inspectStoreTx('project', { cwd: project }).state, TX_STATES.ABSENT)

  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, '{"txId": "truncated', 'utf8')
  assert.equal(inspectStoreTx('project', { cwd: project }).state, TX_STATES.CORRUPT)

  fs.writeFileSync(file, JSON.stringify({ op: 'proposal.accept', phase: 'prepared' }), 'utf8')
  assert.equal(inspectStoreTx('project', { cwd: project }).state, TX_STATES.INVALID)

  fs.writeFileSync(file, JSON.stringify({ txId: 'tx-1', op: 'proposal.accept', phase: 'mystery' }), 'utf8')
  assert.equal(inspectStoreTx('project', { cwd: project }).state, TX_STATES.UNKNOWN)

  fs.writeFileSync(file, JSON.stringify({ txId: 'tx-1', op: 'unknown.op', phase: 'prepared' }), 'utf8')
  assert.equal(inspectStoreTx('project', { cwd: project }).state, TX_STATES.UNKNOWN)

  fs.writeFileSync(file, JSON.stringify({ txId: 'tx-1', op: 'proposal.accept', phase: 'prepared' }), 'utf8')
  assert.equal(inspectStoreTx('project', { cwd: project }).state, TX_STATES.VALID)
})

test('NEBIS-004: beginStoreTx refuses to overwrite an unresolved or corrupted journal', (t) => {
  const { project } = makeSandbox(t)
  const file = txJournalPath('project', { cwd: project })

  beginStoreTx('project', { op: 'proposal.accept', proposalId: 'p-20261225-001' }, { cwd: project })
  assert.throws(
    () => beginStoreTx('project', { op: 'proposal.accept', proposalId: 'p-20261225-002' }, { cwd: project }),
    StoreRecoveryError,
  )
  // Original journal stays intact
  assert.equal(readPendingStoreTx('project', { cwd: project })?.proposalId, 'p-20261225-001')

  // Corrupted journal also blocks beginStoreTx
  fs.writeFileSync(file, '{corrupt', 'utf8')
  assert.throws(
    () => beginStoreTx('project', { op: 'proposal.accept', proposalId: 'p-20261225-003' }, { cwd: project }),
    StoreRecoveryError,
  )
  assert.equal(fs.readFileSync(file, 'utf8'), '{corrupt')
})

test('NEBIS-016: recoverStoreTx fails closed on unknown phase without calling handlers or deleting journal', (t) => {
  const { project } = makeSandbox(t)
  const file = txJournalPath('project', { cwd: project })
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const raw = JSON.stringify({ txId: 'tx-unknown', op: 'proposal.accept', phase: 'halfway' })
  fs.writeFileSync(file, raw, 'utf8')

  let rollbackCalled = false
  let rollForwardCalled = false
  assert.throws(
    () =>
      recoverStoreTx('project', {
        cwd: project,
        handlers: {
          rollback() { rollbackCalled = true },
          rollForward() { rollForwardCalled = true },
        },
      }),
    StoreRecoveryError,
  )
  assert.equal(rollbackCalled, false)
  assert.equal(rollForwardCalled, false)
  assert.equal(fs.readFileSync(file, 'utf8'), raw)
})

test('NEBIS-018: finishStoreTx treats ENOENT as clean and throws StoreRecoveryError on real unlink failure', (t) => {
  const { project } = makeSandbox(t)
  const file = txJournalPath('project', { cwd: project })

  // Absent journal -> clean
  const resAbsent = finishStoreTx('project', { cwd: project })
  assert.deepEqual(resAbsent, { cleaned: true, existed: false })

  // Directory at active.json path -> unlinkSync fails (EISDIR / EPERM), must throw
  fs.mkdirSync(file, { recursive: true })
  t.after(() => {
    try { fs.rmSync(file, { recursive: true, force: true }) } catch { /* cleanup */ }
  })
  assert.throws(() => finishStoreTx('project', { cwd: project }), StoreRecoveryError)
  assert.equal(fs.existsSync(file), true)
})

test('Fail-Closed human recovery loop: doctor --recover-tx previews, --write quarantines and unlocks writes', (t) => {
  const { project, runCli } = makeSandbox(t)
  const file = txJournalPath('project', { cwd: project })
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const corruptBytes = '{corrupted-tx-payload'
  fs.writeFileSync(file, corruptBytes, 'utf8')

  // Dry-run does not modify active.json
  const dry = runCli(['--scope', 'project', 'doctor', '--recover-tx', '--json'])
  assert.equal(dry.status, 0, dry.stderr)
  const dryPayload = JSON.parse(dry.stdout)
  assert.equal(dryPayload.dryRun, true)
  assert.equal(dryPayload.results.length, 1)
  assert.equal(dryPayload.results[0].state, TX_STATES.CORRUPT)
  assert.equal(fs.existsSync(file), true)

  // Write mode archives original bytes + diagnostic sidecar and removes active.json
  const applied = runCli(['--scope', 'project', 'doctor', '--recover-tx', '--write', '--json'])
  assert.equal(applied.status, 0, applied.stderr)
  const appliedPayload = JSON.parse(applied.stdout)
  assert.equal(appliedPayload.dryRun, false)
  assert.equal(appliedPayload.results.length, 1)
  const entry = appliedPayload.results[0]
  assert.equal(entry.quarantined, true)
  assert.equal(entry.state, TX_STATES.CORRUPT)
  assert.equal(fs.existsSync(file), false)
  assert.equal(fs.readFileSync(entry.archivedFile, 'utf8'), corruptBytes)
  const diag = JSON.parse(fs.readFileSync(entry.diagnosticFile, 'utf8'))
  assert.equal(diag.state, TX_STATES.CORRUPT)
  assert.equal(diag.reason, 'doctor:recover-tx')

  // Audit ledger records tx:quarantined
  const ledger = readJsonl(layout('project', { cwd: project }).ledger)
  assert.ok(ledger.some((row) => row.event === 'tx:quarantined' && row.state === TX_STATES.CORRUPT))

  // Store writes are now unblocked
  assert.equal(readPendingStoreTx('project', { cwd: project }), null)
})

test('NEBIS-008: memory add/amend/retire stamp txId/opSeq and remain idempotent across crashes', (t) => {
  const { project, runCli } = makeSandbox(t)
  const seed = appendMemory(
    'project',
    {
      claim: 'Original database rule',
      status: 'merged',
      evidence: [{ session: 's1', step: 1, signal: 'S2' }],
    },
    { cwd: project },
  )

  // Amend proposal: simulate crash right after amendMemory (before commit/settle)
  const amendProp = writeProposal(
    'project',
    {
      id: 'p-20261225-010',
      scope: 'memory',
      action: 'amend',
      target: 'memory.jsonl',
      memoryId: seed.id,
      baseHash: memoryHash(seed),
      claim: 'Updated database rule with connection pooling',
      confidence: 'high',
      evidence: [{ session: 's1', step: 1, signal: 'S2' }],
    },
    { cwd: project },
  )
  const tx1 = beginStoreTx(
    'project',
    { op: 'proposal.accept', proposalId: amendProp.id, proposalScope: 'memory', target: 'memory.jsonl', action: 'amend' },
    { cwd: project },
  )
  const amended = amendMemory('project', amendProp, { cwd: project, txId: tx1.txId, opSeq: 1 })
  assert.equal(amended.amended, true)

  // Retry accept via CLI: must settle without creating a duplicate amended entry
  const resAmend = runCli(['--scope', 'project', 'proposal', 'accept', amendProp.id, '--force'])
  assert.equal(resAmend.status, 0, resAmend.stderr)
  const memAfterAmend = readMemory('project', { cwd: project })
  const amendedRows = memAfterAmend.filter((r) => r.proposal === amendProp.id)
  assert.equal(amendedRows.length, 1)
  assert.equal(amendedRows[0].txId, tx1.txId)
  assert.equal(amendedRows[0].opSeq, 1)
  assert.equal(listProposals('project', 'merged', { cwd: project }).length, 1)

  // Retire proposal: simulate crash right after retireMemory (before commit/settle)
  const liveRow = amendedRows[0]
  const retireProp = writeProposal(
    'project',
    {
      id: 'p-20261225-011',
      scope: 'memory',
      action: 'retire',
      target: 'memory.jsonl',
      memoryId: liveRow.id,
      baseHash: memoryHash(liveRow),
      claim: 'Retire outdated database rule',
      confidence: 'high',
      evidence: [{ session: 's2', step: 1, signal: 'S2' }],
    },
    { cwd: project },
  )
  const tx2 = beginStoreTx(
    'project',
    { op: 'proposal.accept', proposalId: retireProp.id, proposalScope: 'memory', target: 'memory.jsonl', action: 'retire' },
    { cwd: project },
  )
  const retired = retireMemory('project', retireProp, { cwd: project, txId: tx2.txId, opSeq: 1 })
  assert.equal(retired.retired, true)

  const resRetire = runCli(['--scope', 'project', 'proposal', 'accept', retireProp.id, '--force'])
  assert.equal(resRetire.status, 0, resRetire.stderr)
  const memAfterRetire = readMemory('project', { cwd: project })
  const retiredRow = memAfterRetire.find((r) => r.id === liveRow.id)
  assert.equal(retiredRow.status, 'retired')
  assert.equal(retiredRow.txId, tx2.txId)
  assert.equal(listProposals('project', 'merged', { cwd: project }).length, 2)
})

test('Concurrency & stale lock: two simultaneous accept processes converge cleanly and dead-PID lock is recovered', async (t) => {
  const { project, env } = makeSandbox(t)
  // First verify dead-PID stale lock is recovered immediately
  const lockFile = path.join(layout('project', { cwd: project }).root, '.lock')
  fs.writeFileSync(lockFile, '99999999 1000 stale-token\n', 'utf8')
  const release = acquireStoreLock('project', { cwd: project, timeoutMs: 1000 })
  release()

  // Now race two concurrent `proposal accept` processes on the same proposal
  const proposal = writeProposal(
    'project',
    {
      id: 'p-20261225-012',
      scope: 'memory',
      action: 'add',
      target: 'memory.jsonl',
      claim: 'Concurrent accept race test claim',
      confidence: 'high',
      evidence: [{ session: 's1', step: 1, signal: 'S2' }],
    },
    { cwd: project },
  )
  const runAsync = () =>
    new Promise((resolve) => {
      const child = spawn(process.execPath, [cliBin, '--scope', 'project', 'proposal', 'accept', proposal.id, '--force'], {
        cwd: project,
        env,
        stdio: ['ignore', 'pipe', 'pipe'],
      })
      let stderr = ''
      child.stderr.on('data', (d) => { stderr += d })
      child.on('close', (code) => resolve({ code, stderr }))
    })
  const [a, b] = await Promise.all([runAsync(), runAsync()])
  const codes = [a.code, b.code].sort((x, y) => x - y)
  assert.equal(codes[0], 0, `expected one winner (0), got ${JSON.stringify([a, b])}`)
  assert.ok(codes[1] === 4 || codes[1] === 2, `expected loser to see settled/missing proposal, got ${JSON.stringify([a, b])}`)
  // Exactly one memory entry and one merged proposal
  assert.equal(readMemory('project', { cwd: project }).length, 1)
  assert.equal(listProposals('project', 'merged', { cwd: project }).length, 1)
  assert.equal(listProposals('project', 'pending', { cwd: project }).length, 0)
})
