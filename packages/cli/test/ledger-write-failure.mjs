/**
 * SPEC-21 / LEDGER-001 & LEDGER-002: store artifact written but ledger append
 * fails. A ledger failure must never be mistaken for an invalid body, must not
 * move a skill proposal to rejected, and must leave the store recoverable so a
 * retry after fixing the ledger records skill:write / memory:amend /
 * memory:retire / memory:rollback / proposal:merged exactly once.
 */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import {
  appendMemory,
  appendQueue,
  appendProposalMemory,
  beginStoreTx,
  initScope,
  layout,
  listProposals,
  memoryHash,
  readMemory,
  readPendingStoreTx,
  readSkill,
  writeProposal,
  writeSkill,
} from '../dist/store.js'
import { verifyLedgerIntegrity } from '../dist/ledger.js'
import { activeMemory } from '../dist/lifecycle.js'
import { readJsonl } from '../dist/util.js'

const BIN = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'nebis.mjs')

function cleanEnv(home) {
  const env = { ...process.env, HOME: home, USERPROFILE: home }
  for (const key of ['DSH_PROFILE_DIR', 'NEBIS_TEAM_DIR', 'NEBIS_REMOTE_DIR', 'NEBIS_REMOTE_PROVIDER']) delete env[key]
  return env
}

function makeSandbox(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'nebis-ledger-write-failure-')))
  const home = path.join(root, 'home')
  const project = path.join(root, 'project')
  fs.mkdirSync(home, { recursive: true })
  fs.mkdirSync(path.join(project, '.git'), { recursive: true })
  t.after(() => {
    try {
      const ledger = path.join(project, '.nebis', 'ledger.jsonl')
      if (fs.existsSync(ledger)) fs.chmodSync(ledger, 0o644)
      const lock = path.join(project, '.nebis', '.tx', 'ledger-append.lock')
      if (fs.existsSync(lock)) fs.rmSync(lock, { force: true })
    } catch { /* best-effort cleanup */ }
    fs.rmSync(root, { recursive: true, force: true })
  })
  initScope('project', { cwd: project, home })
  const env = cleanEnv(home)
  const run = (args, opts = {}) =>
    spawnSync(process.execPath, [BIN, ...args], {
      cwd: opts.cwd ?? project,
      env,
      encoding: 'utf8',
      input: opts.input,
      timeout: 30000,
    })
  const paths = layout('project', { cwd: project, home })
  return { root, home, project, env, run, paths, ledger: paths.ledger }
}

function seedObservation(project, session = 'sess-ledger-write-fail') {
  appendQueue('project', {
    id: `obs-20261229-${session.slice(0, 12)}`,
    ts: '2026-12-29T00:00:00.000Z',
    session,
    tool: 'claude-code',
    source: 'native-hook',
    project,
    outcome: 'corrected',
    signals: [{ type: 'S2', name: 'explicit', count: 1, categories: { explicit: 1 } }],
  }, { cwd: project })
}

function skillBody(name, text) {
  return `---\nname: ${name}\ndescription: ${name} test skill.\n---\n\n${text}\n`
}

function skillProposal(id, target, action, body, baseHash = null) {
  return {
    id,
    scope: 'skill',
    action,
    target,
    claim: `${action} ${target}`,
    confidence: 'high',
    verification: 'before-after',
    beforeAfter: { before: 'old behavior', after: 'new behavior' },
    patch: { before: baseHash ? 'old' : null, after: body },
    ...(baseHash ? { baseHash } : {}),
    evidence: [{ session: 'sess-ledger-write-fail', step: 1, signal: 'S2' }],
  }
}

function memoryProposal(id, action, extra = {}) {
  return {
    id,
    scope: 'memory',
    action,
    target: 'memory',
    claim: `Memory ${action} for ${id}`,
    confidence: 'high',
    evidence: [{ session: 'sess-ledger-write-fail', step: 1, signal: 'S2' }],
    ...extra,
  }
}

function accept(run, id, extra = []) {
  return run(['--scope', 'project', 'proposal', 'accept', id, '--force', '--no-export', '--json', ...extra])
}

function repairLedger(run) {
  const res = run(['--scope', 'project', 'doctor', '--repair-ledger', '--write', '--json'])
  assert.equal(res.status, 0, res.stderr)
  return res
}

function doctorJson(run) {
  const res = run(['--scope', 'project', 'doctor', '--json'])
  assert.equal(res.status, 0, res.stderr)
  return JSON.parse(res.stdout)
}

function events(ledger) {
  return readJsonl(ledger).map((row) => row.event)
}

function countEvents(ledger, event, predicate = () => true) {
  return readJsonl(ledger).filter((row) => row.event === event && predicate(row)).length
}

function assertReconciled(run, project, home) {
  const doc = doctorJson(run)
  assert.equal(doc.ledgerReconciliation.project.ok, true, JSON.stringify(doc.ledgerReconciliation.project.mismatches))
  assert.deepEqual(doc.ledgerReconciliation.project.mismatches, [])
  assert.equal(verifyLedgerIntegrity(layout('project', { cwd: project, home }).ledger).ok, true)
}

test('LEDGER-001: skill add + torn tail fails closed, keeps proposal pending, and retry records skill:write once', (t) => {
  const { project, home, run, ledger, paths } = makeSandbox(t)
  seedObservation(project)
  const body = skillBody('torn-skill', 'Body v1.')
  const proposal = skillProposal('p-20261229-101', 'torn-skill', 'add', body)
  writeProposal('project', proposal, { cwd: project })
  const torn = '{"ts":"2026-12-29T00:00:00.000Z","event":"torn'
  fs.appendFileSync(ledger, torn)

  const first = accept(run, proposal.id)
  assert.equal(first.status, 3, first.stderr)
  const payload = JSON.parse(first.stdout)
  assert.equal(payload.errorCode, 'ERR_LEDGER_TORN')
  assert.doesNotMatch(payload.error, /could not write skill body/i)
  assert.equal(readSkill('project', 'torn-skill', { cwd: project }), null, 'skill must not be live')
  assert.deepEqual(listProposals('project', 'pending', { cwd: project }).map((p) => p.id), [proposal.id])
  assert.deepEqual(listProposals('project', 'rejected', { cwd: project }).map((p) => p.id), [], 'ledger failure must not reject the skill')
  assert.equal(readPendingStoreTx('project', { cwd: project }), null)
  assert.deepEqual(events(ledger), ['proposal'])

  repairLedger(run)
  const second = accept(run, proposal.id)
  assert.equal(second.status, 0, second.stderr)
  assert.equal(readSkill('project', 'torn-skill', { cwd: project })?.text, body)
  assert.equal(countEvents(ledger, 'skill:write', (row) => row.skill === 'torn-skill'), 1)
  assert.equal(countEvents(ledger, 'proposal:merged', (row) => row.id === proposal.id), 1)
  assert.equal(readPendingStoreTx('project', { cwd: project }), null)
  assertReconciled(run, project, home)
})

test('LEDGER-001: skill add + complete invalid JSON line fails before the store write and retry succeeds', (t) => {
  const { project, home, run, ledger } = makeSandbox(t)
  seedObservation(project)
  const body = skillBody('corrupt-line-skill', 'Body v1.')
  const proposal = skillProposal('p-20261229-102', 'corrupt-line-skill', 'add', body)
  writeProposal('project', proposal, { cwd: project })
  const good = fs.readFileSync(ledger, 'utf8')
  fs.appendFileSync(ledger, 'not-json\n')

  const first = accept(run, proposal.id)
  assert.equal(first.status, 3, first.stderr)
  assert.equal(JSON.parse(first.stdout).errorCode, 'ERR_LEDGER_CORRUPT')
  assert.equal(readSkill('project', 'corrupt-line-skill', { cwd: project }), null)
  assert.deepEqual(listProposals('project', 'rejected', { cwd: project }).map((p) => p.id), [])
  assert.equal(readPendingStoreTx('project', { cwd: project }), null)

  fs.writeFileSync(ledger, good)
  const second = accept(run, proposal.id)
  assert.equal(second.status, 0, second.stderr)
  assert.equal(countEvents(ledger, 'skill:write', (row) => row.skill === 'corrupt-line-skill'), 1)
  assert.equal(countEvents(ledger, 'proposal:merged', (row) => row.id === proposal.id), 1)
  assertReconciled(run, project, home)
})

test('LEDGER-001: skill add + read-only ledger compensates the skill and retry succeeds', (t) => {
  const { project, home, run, ledger } = makeSandbox(t)
  seedObservation(project)
  const body = skillBody('readonly-skill', 'Body v1.')
  const proposal = skillProposal('p-20261229-103', 'readonly-skill', 'add', body)
  writeProposal('project', proposal, { cwd: project })
  fs.chmodSync(ledger, 0o444)

  const first = accept(run, proposal.id)
  assert.equal(first.status, 3, first.stderr)
  const payload = JSON.parse(first.stdout)
  assert.equal(payload.errorCode, 'ERR_LEDGER_IO')
  assert.match(payload.error, /ledger write failed/i)
  assert.doesNotMatch(payload.error, /could not write skill body/i)
  assert.equal(readSkill('project', 'readonly-skill', { cwd: project }), null, 'written skill must be compensated')
  assert.deepEqual(listProposals('project', 'pending', { cwd: project }).map((p) => p.id), [proposal.id])
  assert.equal(readPendingStoreTx('project', { cwd: project }), null)

  fs.chmodSync(ledger, 0o644)
  const second = accept(run, proposal.id)
  assert.equal(second.status, 0, second.stderr)
  assert.equal(readSkill('project', 'readonly-skill', { cwd: project })?.text, body)
  assert.equal(countEvents(ledger, 'skill:write', (row) => row.skill === 'readonly-skill'), 1)
  assert.equal(countEvents(ledger, 'proposal:merged', (row) => row.id === proposal.id), 1)
  assertReconciled(run, project, home)
})

test('LEDGER-001: skill amend + torn tail restores the old body and retry records one skill:write', (t) => {
  const { project, home, run, ledger } = makeSandbox(t)
  seedObservation(project)
  const v1 = skillBody('amend-skill', 'Version 1.')
  const v2 = skillBody('amend-skill', 'Version 2.')
  const seed = writeSkill('project', 'amend-skill', v1, { reason: 'seed' }, { cwd: project })
  const proposal = skillProposal('p-20261229-104', 'amend-skill', 'amend', v2, seed.after)
  writeProposal('project', proposal, { cwd: project })
  fs.appendFileSync(ledger, '{"ts":"2026-12-29T00:00:00.000Z","event":"torn')

  const first = accept(run, proposal.id)
  assert.equal(first.status, 3, first.stderr)
  assert.equal(readSkill('project', 'amend-skill', { cwd: project })?.text, v1, 'old body must be restored')
  assert.deepEqual(listProposals('project', 'pending', { cwd: project }).map((p) => p.id), [proposal.id])

  repairLedger(run)
  const second = accept(run, proposal.id)
  assert.equal(second.status, 0, second.stderr)
  assert.equal(readSkill('project', 'amend-skill', { cwd: project })?.text, v2)
  assert.equal(countEvents(ledger, 'skill:write', (row) => row.skill === 'amend-skill' && row.reason === `proposal:${proposal.id}`), 1)
  assert.equal(countEvents(ledger, 'proposal:merged', (row) => row.id === proposal.id), 1)
  assertReconciled(run, project, home)
})

test('LEDGER-001: ledger lock timeout is reported as ERR_LEDGER_LOCK and does not leave a live skill', (t) => {
  const { project, home, run, ledger, paths } = makeSandbox(t)
  seedObservation(project)
  const body = skillBody('locked-skill', 'Body v1.')
  const proposal = skillProposal('p-20261229-105', 'locked-skill', 'add', body)
  writeProposal('project', proposal, { cwd: project })
  const lock = path.join(paths.root, '.tx', 'ledger-append.lock')
  fs.mkdirSync(path.dirname(lock), { recursive: true })
  // A live, fresh owner makes the append wait for the 2s lock budget and time out.
  fs.writeFileSync(lock, `${process.pid} ${Date.now()} test-lock\n`)

  const first = accept(run, proposal.id)
  fs.rmSync(lock, { force: true })
  assert.equal(first.status, 3, first.stderr)
  assert.equal(JSON.parse(first.stdout).errorCode, 'ERR_LEDGER_LOCK')
  assert.equal(readSkill('project', 'locked-skill', { cwd: project }), null)
  assert.deepEqual(listProposals('project', 'rejected', { cwd: project }).map((p) => p.id), [])
  assert.equal(readPendingStoreTx('project', { cwd: project }), null)

  const second = accept(run, proposal.id)
  assert.equal(second.status, 0, second.stderr)
  assert.equal(countEvents(ledger, 'skill:write', (row) => row.skill === 'locked-skill'), 1)
  assert.equal(countEvents(ledger, 'proposal:merged', (row) => row.id === proposal.id), 1)
  assertReconciled(run, project, home)
})

test('LEDGER-001: memory add + torn tail leaves no memory row and retry settles exactly once', (t) => {
  const { project, home, run, ledger } = makeSandbox(t)
  seedObservation(project)
  const proposal = memoryProposal('p-20261229-110', 'add')
  writeProposal('project', proposal, { cwd: project })
  fs.appendFileSync(ledger, '{"ts":"2026-12-29T00:00:00.000Z","event":"torn')

  const first = accept(run, proposal.id)
  assert.equal(first.status, 3, first.stderr)
  assert.equal(JSON.parse(first.stdout).errorCode, 'ERR_LEDGER_TORN')
  assert.equal(readMemory('project', { cwd: project }).length, 0)
  assert.deepEqual(listProposals('project', 'pending', { cwd: project }).map((p) => p.id), [proposal.id])
  assert.equal(readPendingStoreTx('project', { cwd: project }), null)

  repairLedger(run)
  const second = accept(run, proposal.id)
  assert.equal(second.status, 0, second.stderr)
  const rows = readMemory('project', { cwd: project }).filter((row) => row.proposal === proposal.id)
  assert.equal(rows.length, 1)
  assert.equal(rows[0].status, 'merged')
  assert.equal(countEvents(ledger, 'proposal:merged', (row) => row.id === proposal.id), 1)
  assertReconciled(run, project, home)
})

test('LEDGER-001: memory amend + torn tail keeps memory unchanged; retry records memory:amend once', (t) => {
  const { project, home, run, ledger } = makeSandbox(t)
  seedObservation(project)
  const add = memoryProposal('p-20261229-120', 'add')
  writeProposal('project', add, { cwd: project })
  assert.equal(accept(run, add.id).status, 0)
  const seed = readMemory('project', { cwd: project }).find((row) => row.proposal === add.id)
  assert.ok(seed)
  const amend = memoryProposal('p-20261229-121', 'amend', {
    memoryId: seed.id,
    baseHash: memoryHash(seed),
    claim: 'Amended claim after repair.',
  })
  writeProposal('project', amend, { cwd: project })
  fs.appendFileSync(ledger, '{"ts":"2026-12-29T00:00:00.000Z","event":"torn')

  const first = accept(run, amend.id)
  assert.equal(first.status, 3, first.stderr)
  assert.equal(readMemory('project', { cwd: project }).filter((row) => row.proposal === amend.id).length, 0)
  assert.equal(readMemory('project', { cwd: project }).find((row) => row.id === seed.id)?.status, 'merged')
  assert.deepEqual(listProposals('project', 'pending', { cwd: project }).map((p) => p.id), [amend.id])

  repairLedger(run)
  const second = accept(run, amend.id)
  assert.equal(second.status, 0, second.stderr)
  assert.equal(countEvents(ledger, 'memory:amend', (row) => row.proposal === amend.id), 1)
  assert.equal(countEvents(ledger, 'proposal:merged', (row) => row.id === amend.id), 1)
  assert.equal(readMemory('project', { cwd: project }).find((row) => row.id === seed.id)?.status, 'superseded')
  assert.equal(readMemory('project', { cwd: project }).filter((row) => row.proposal === amend.id && row.status === 'merged').length, 1)
  assertReconciled(run, project, home)
})

test('LEDGER-001: memory amend + read-only ledger keeps the prepared journal and retry publishes the row and event once', (t) => {
  const { project, home, run, ledger } = makeSandbox(t)
  seedObservation(project)
  const add = memoryProposal('p-20261229-130', 'add')
  writeProposal('project', add, { cwd: project })
  assert.equal(accept(run, add.id).status, 0)
  const seed = readMemory('project', { cwd: project }).find((row) => row.proposal === add.id)
  const amend = memoryProposal('p-20261229-131', 'amend', {
    memoryId: seed.id,
    baseHash: memoryHash(seed),
    claim: 'Amended claim after ledger repair.',
  })
  writeProposal('project', amend, { cwd: project })
  fs.chmodSync(ledger, 0o444)

  const first = accept(run, amend.id)
  assert.equal(first.status, 3, first.stderr)
  assert.equal(JSON.parse(first.stdout).errorCode, 'ERR_LEDGER_IO')
  const pendingRow = readMemory('project', { cwd: project }).find((row) => row.proposal === amend.id)
  assert.equal(pendingRow?.status, 'pending', 'uncommitted memory row must not be consumed as merged')
  assert.equal(readMemory('project', { cwd: project }).find((row) => row.id === seed.id)?.status, 'merged', 'old claim stays active during the prepared window')
  assert.ok(activeMemory(readMemory('project', { cwd: project })).some((row) => row.id === seed.id), 'recall/export still see the old claim while the amend is uncommitted')
  assert.equal(readPendingStoreTx('project', { cwd: project })?.phase, 'prepared')
  assert.deepEqual(listProposals('project', 'pending', { cwd: project }).map((p) => p.id), [amend.id])

  fs.chmodSync(ledger, 0o644)
  const second = accept(run, amend.id)
  assert.equal(second.status, 0, second.stderr)
  assert.equal(countEvents(ledger, 'memory:amend', (row) => row.proposal === amend.id), 1)
  assert.equal(countEvents(ledger, 'proposal:merged', (row) => row.id === amend.id), 1)
  assert.equal(readMemory('project', { cwd: project }).filter((row) => row.proposal === amend.id && row.status === 'merged').length, 1)
  assert.equal(readPendingStoreTx('project', { cwd: project }), null)
  assertReconciled(run, project, home)
})

test('LEDGER-001: memory retire + read-only ledger retry records memory:retire exactly once', (t) => {
  const { project, home, run, ledger } = makeSandbox(t)
  seedObservation(project)
  const add = memoryProposal('p-20261229-140', 'add')
  writeProposal('project', add, { cwd: project })
  assert.equal(accept(run, add.id).status, 0)
  const seed = readMemory('project', { cwd: project }).find((row) => row.proposal === add.id)
  const retire = memoryProposal('p-20261229-141', 'retire', { memoryId: seed.id, baseHash: memoryHash(seed) })
  writeProposal('project', retire, { cwd: project })
  fs.chmodSync(ledger, 0o444)

  const first = accept(run, retire.id)
  assert.equal(first.status, 3, first.stderr)
  assert.equal(readPendingStoreTx('project', { cwd: project })?.phase, 'prepared')
  const pendingRetire = readMemory('project', { cwd: project }).find((row) => row.id === seed.id)
  assert.equal(pendingRetire?.status, 'merged', 'old claim stays active until the retire commits')
  assert.equal(pendingRetire?.pendingRetireBy, retire.id)
  assert.ok(activeMemory(readMemory('project', { cwd: project })).some((row) => row.id === seed.id), 'recall/export still see the old claim while the retire is uncommitted')

  fs.chmodSync(ledger, 0o644)
  const second = accept(run, retire.id)
  assert.equal(second.status, 0, second.stderr)
  assert.equal(countEvents(ledger, 'memory:retire', (row) => row.proposal === retire.id), 1)
  assert.equal(countEvents(ledger, 'proposal:merged', (row) => row.id === retire.id), 1)
  assert.equal(readMemory('project', { cwd: project }).find((row) => row.id === seed.id)?.status, 'retired')
  assertReconciled(run, project, home)
})

test('LEDGER-001: memory rollback + torn tail keeps journal and retry records memory:rollback once', (t) => {
  const { project, home, run, ledger } = makeSandbox(t)
  seedObservation(project)
  const add = memoryProposal('p-20261229-150', 'add')
  writeProposal('project', add, { cwd: project })
  assert.equal(accept(run, add.id).status, 0)
  fs.appendFileSync(ledger, '{"ts":"2026-12-29T00:00:00.000Z","event":"torn')

  const first = run(['--scope', 'project', 'proposal', 'rollback', add.id, '--json'])
  assert.equal(first.status, 3, first.stderr)
  assert.equal(readMemory('project', { cwd: project }).find((row) => row.proposal === add.id)?.status, 'merged')
  assert.deepEqual(listProposals('project', 'merged', { cwd: project }).map((p) => p.id), [add.id])

  repairLedger(run)
  const second = run(['--scope', 'project', 'proposal', 'rollback', add.id, '--json'])
  assert.equal(second.status, 0, second.stderr)
  assert.equal(readMemory('project', { cwd: project }).find((row) => row.proposal === add.id)?.status, 'rolled_back')
  assert.equal(countEvents(ledger, 'memory:rollback', (row) => row.proposal === add.id), 1)
  assert.equal(countEvents(ledger, 'proposal:rolled_back', (row) => row.id === add.id), 1)
  assert.equal(readPendingStoreTx('project', { cwd: project }), null)
  assertReconciled(run, project, home)
})

test('LEDGER-001: memory rollback + read-only ledger keeps the prepared journal and retry completes once', (t) => {
  const { project, home, run, ledger } = makeSandbox(t)
  seedObservation(project)
  const add = memoryProposal('p-20261229-160', 'add')
  writeProposal('project', add, { cwd: project })
  assert.equal(accept(run, add.id).status, 0)
  fs.chmodSync(ledger, 0o444)

  const first = run(['--scope', 'project', 'proposal', 'rollback', add.id, '--json'])
  assert.equal(first.status, 3, first.stderr)
  assert.equal(readMemory('project', { cwd: project }).find((row) => row.proposal === add.id)?.status, 'rolled_back')
  const journal = readPendingStoreTx('project', { cwd: project })
  assert.equal(journal?.phase, 'prepared')
  assert.deepEqual(listProposals('project', 'merged', { cwd: project }).map((p) => p.id), [add.id])

  fs.chmodSync(ledger, 0o644)
  const second = run(['--scope', 'project', 'proposal', 'rollback', add.id, '--json'])
  assert.equal(second.status, 0, second.stderr)
  assert.equal(countEvents(ledger, 'memory:rollback', (row) => row.proposal === add.id), 1)
  const rollbackEvent = readJsonl(ledger).find((row) => row.event === 'memory:rollback' && row.proposal === add.id)
  assert.equal(rollbackEvent?.eventId, `${journal.txId}:memory.rollback`, 'memory:rollback must carry a stable tx-derived eventId')
  assert.equal(rollbackEvent?.txId, journal.txId)
  assert.equal(countEvents(ledger, 'proposal:rolled_back', (row) => row.id === add.id), 1)
  assert.equal(readPendingStoreTx('project', { cwd: project }), null)
  assertReconciled(run, project, home)
})

test('LEDGER-002: proposal reject + torn tail fails before moving; retry records proposal:rejected', (t) => {
  const { project, home, run, ledger } = makeSandbox(t)
  const proposal = memoryProposal('p-20261229-170', 'add')
  writeProposal('project', proposal, { cwd: project })
  fs.appendFileSync(ledger, '{"ts":"2026-12-29T00:00:00.000Z","event":"torn')

  const first = run(['--scope', 'project', 'proposal', 'reject', proposal.id, '--reason', 'manual', '--json'])
  assert.equal(first.status, 3, first.stderr)
  assert.equal(JSON.parse(first.stdout).errorCode, 'ERR_LEDGER_TORN')
  assert.deepEqual(listProposals('project', 'pending', { cwd: project }).map((p) => p.id), [proposal.id])
  assert.deepEqual(listProposals('project', 'rejected', { cwd: project }).map((p) => p.id), [])
  assert.equal(readPendingStoreTx('project', { cwd: project }), null)

  repairLedger(run)
  const second = run(['--scope', 'project', 'proposal', 'reject', proposal.id, '--reason', 'manual', '--json'])
  assert.equal(second.status, 0, second.stderr)
  assert.deepEqual(listProposals('project', 'rejected', { cwd: project }).map((p) => p.id), [proposal.id])
  assert.equal(countEvents(ledger, 'proposal:rejected', (row) => row.id === proposal.id), 1)
  assertReconciled(run, project, home)
})

test('LEDGER-002: proposal reject + read-only ledger keeps a committed journal and retry finishes recovery', (t) => {
  const { project, home, run, ledger } = makeSandbox(t)
  const proposal = memoryProposal('p-20261229-180', 'add')
  writeProposal('project', proposal, { cwd: project })
  fs.chmodSync(ledger, 0o444)

  const first = run(['--scope', 'project', 'proposal', 'reject', proposal.id, '--reason', 'manual', '--json'])
  assert.equal(first.status, 3, first.stderr)
  assert.equal(JSON.parse(first.stdout).errorCode, 'ERR_LEDGER_IO')
  assert.deepEqual(listProposals('project', 'rejected', { cwd: project }).map((p) => p.id), [proposal.id])
  assert.equal(readPendingStoreTx('project', { cwd: project })?.phase, 'committed')

  fs.chmodSync(ledger, 0o644)
  const second = run(['--scope', 'project', 'proposal', 'reject', proposal.id, '--reason', 'manual', '--json'])
  assert.equal(second.status, 0, second.stderr)
  assert.equal(JSON.parse(second.stdout).recovered, true)
  assert.equal(countEvents(ledger, 'proposal:rejected', (row) => row.id === proposal.id), 1)
  assert.equal(readPendingStoreTx('project', { cwd: project }), null)
  assertReconciled(run, project, home)
})

test('LEDGER-002: propose + torn ledger writes no pending file; retry records the proposal event', (t) => {
  const { project, home, run, ledger, paths } = makeSandbox(t)
  const propFile = path.join(project, 'proposal.json')
  const proposal = memoryProposal('p-20261229-190', 'add')
  fs.writeFileSync(propFile, JSON.stringify(proposal), 'utf8')
  fs.appendFileSync(ledger, '{"ts":"2026-12-29T00:00:00.000Z","event":"torn')

  const first = run(['--scope', 'project', 'propose', '--file', propFile, '--json'])
  assert.equal(first.status, 3, first.stderr)
  assert.equal(fs.existsSync(path.join(paths.pending, `${proposal.id}.json`)), false, 'no pending file without its proposal event')

  repairLedger(run)
  const second = run(['--scope', 'project', 'propose', '--file', propFile, '--json'])
  assert.equal(second.status, 0, second.stderr)
  assert.equal(fs.existsSync(path.join(paths.pending, `${proposal.id}.json`)), true)
  assert.equal(countEvents(ledger, 'proposal', (row) => row.id === proposal.id), 1)
})

test('LEDGER-001: journal retention when skill compensation also fails (ledger lock) is recoverable on retry', (t) => {
  const { project, home, run, ledger, paths } = makeSandbox(t)
  seedObservation(project)
  const v1 = skillBody('retained-skill', 'Version 1.')
  const v2 = skillBody('retained-skill', 'Version 2.')
  const seed = writeSkill('project', 'retained-skill', v1, { reason: 'seed' }, { cwd: project })
  const proposal = skillProposal('p-20261229-195', 'retained-skill', 'amend', v2, seed.after)
  writeProposal('project', proposal, { cwd: project })
  // A live lock blocks both the skill:write append and any compensation ledger row.
  const lock = path.join(paths.root, '.tx', 'ledger-append.lock')
  fs.mkdirSync(path.dirname(lock), { recursive: true })
  fs.writeFileSync(lock, `${process.pid} ${Date.now()} test-lock\n`)

  const first = accept(run, proposal.id)
  fs.rmSync(lock, { force: true })
  assert.equal(first.status, 3, first.stderr)
  assert.equal(JSON.parse(first.stdout).errorCode, 'ERR_LEDGER_LOCK')
  // The skill body is compensated by writeSkill; the journal is clean and the
  // proposal is still pending, so retry starts from the reviewed store state.
  assert.equal(readSkill('project', 'retained-skill', { cwd: project })?.text, v1)
  assert.deepEqual(listProposals('project', 'pending', { cwd: project }).map((p) => p.id), [proposal.id])
  const journal = readPendingStoreTx('project', { cwd: project })
  assert.ok(journal === null || journal.phase === 'prepared', 'journal must be absent or recoverable prepared')

  const second = accept(run, proposal.id)
  assert.equal(second.status, 0, second.stderr)
  assert.equal(readSkill('project', 'retained-skill', { cwd: project })?.text, v2)
  assert.equal(countEvents(ledger, 'skill:write', (row) => row.skill === 'retained-skill' && row.reason === `proposal:${proposal.id}`), 1)
  assert.equal(countEvents(ledger, 'proposal:merged', (row) => row.id === proposal.id), 1)
  assertReconciled(run, project, home)
})

test('LEDGER-002/008: versions --restore compensates on ledger failure and retries', (t) => {
  const { project, home, run, ledger } = makeSandbox(t)
  const v1 = skillBody('restore-fail-skill', 'Version 1.')
  const v2 = skillBody('restore-fail-skill', 'Version 2.')
  const w1 = writeSkill('project', 'restore-fail-skill', v1, { reason: 'seed-v1' }, { cwd: project })
  writeSkill('project', 'restore-fail-skill', v2, { reason: 'seed-v2' }, { cwd: project })
  fs.chmodSync(ledger, 0o444)

  const first = run(['--scope', 'project', 'versions', 'restore-fail-skill', '--restore', w1.after, '--json'])
  assert.equal(first.status, 3, first.stderr)
  assert.equal(JSON.parse(first.stdout).errorCode, 'ERR_LEDGER_IO')
  assert.equal(readSkill('project', 'restore-fail-skill', { cwd: project })?.text, v2, 'failed restore must put the previous body back')

  fs.chmodSync(ledger, 0o644)
  const second = run(['--scope', 'project', 'versions', 'restore-fail-skill', '--restore', w1.after, '--json'])
  assert.equal(second.status, 0, second.stderr)
  assert.equal(readSkill('project', 'restore-fail-skill', { cwd: project })?.text, v1)
  assert.equal(
    countEvents(ledger, 'skill:write', (row) => row.skill === 'restore-fail-skill' && String(row.reason ?? '').startsWith('restore:') && row.after === w1.after),
    1,
  )
  assertReconciled(run, project, home)
})

test('LEDGER-002: audit --rollback compensates a memory retire on ledger failure and retries', (t) => {
  const { project, home, run, ledger } = makeSandbox(t)
  const staleTs = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString()
  const entry = appendMemory('project', {
    id: 'm-audit-stale-1',
    claim: 'Stale rule for audit rollback',
    status: 'merged',
    kind: 'fact',
    ts: staleTs,
    evidence: [],
  }, { cwd: project })
  fs.chmodSync(ledger, 0o444)

  const first = run(['--scope', 'project', 'audit', '--rollback', '--json'])
  assert.equal(first.status, 3, first.stderr)
  assert.equal(JSON.parse(first.stdout).errorCode, 'ERR_LEDGER_IO')
  assert.equal(readMemory('project', { cwd: project }).find((row) => row.id === entry.id)?.status, 'merged', 'failed audit rollback must not leave the entry retired')

  fs.chmodSync(ledger, 0o644)
  const second = run(['--scope', 'project', 'audit', '--rollback', '--json'])
  assert.equal(second.status, 0, second.stderr)
  assert.equal(readMemory('project', { cwd: project }).find((row) => row.id === entry.id)?.status, 'retired')
  assert.equal(countEvents(ledger, 'memory:retire', (row) => row.id === entry.id), 1)
})

test('LEDGER-002: a prepared reject that already landed settles idempotently on retry', (t) => {
  const { project, home, run, ledger, paths } = makeSandbox(t)
  const proposal = memoryProposal('p-20261229-196', 'add')
  writeProposal('project', proposal, { cwd: project })
  beginStoreTx('project', {
    op: 'proposal.reject',
    proposalId: proposal.id,
    settleMeta: { reason: 'manual' },
  }, { cwd: project })
  // Simulate a crash after the rejected file landed and pending was unlinked,
  // but before the journal committed and proposal:rejected was written.
  fs.writeFileSync(
    path.join(paths.rejected, `${proposal.id}.json`),
    JSON.stringify({ ...proposal, status: 'rejected', reason: 'manual', rejectedAt: new Date().toISOString() }, null, 2),
  )
  fs.unlinkSync(path.join(paths.pending, `${proposal.id}.json`))
  assert.equal(countEvents(ledger, 'proposal:rejected'), 0)

  const res = run(['--scope', 'project', 'proposal', 'reject', proposal.id, '--reason', 'manual', '--json'])
  assert.equal(res.status, 0, res.stderr)
  const payload = JSON.parse(res.stdout)
  assert.equal(payload.rejected, true)
  assert.equal(payload.recovered, true)
  assert.equal(countEvents(ledger, 'proposal:rejected', (row) => row.id === proposal.id), 1)
  assert.equal(readPendingStoreTx('project', { cwd: project }), null)
  assertReconciled(run, project, home)
})
