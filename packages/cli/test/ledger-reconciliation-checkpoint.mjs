/**
 * Stage 4: Ledger Reconciliation, Signed Checkpoints & Corruption Boundary Tests.
 */
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import {
  LEDGER_CHECKPOINT_FORMAT,
  LEDGER_CHECKPOINT_SCHEMA,
  appendLedgerRecord,
  createLedgerCheckpoint,
  reconcileLedgerWithStore,
  signLedgerCheckpoint,
  verifyLedgerCheckpoint,
  verifyLedgerIntegrity,
} from '../src/ledger.mjs'
import {
  appendProposalMemory,
  initScope,
  layout,
  listProposals,
  listSkills,
  moveProposal,
  readMemory,
  writeProposal,
  writeSkill,
} from '../src/store.mjs'

function makeSandbox(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'nebis-ledger-s4-')))
  const project = path.join(root, 'project')
  fs.mkdirSync(path.join(project, '.git'), { recursive: true })
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  initScope('project', { cwd: project })
  return { root, project, paths: layout('project', { cwd: project }) }
}

test('Ledger reconciliation: clean store reconciles ok, and detects missing merged events and unrecorded skills', (t) => {
  const { project, paths } = makeSandbox(t)
  const proposal = {
    id: 'p-20261228-301',
    scope: 'memory',
    action: 'add',
    target: 'memory',
    claim: 'Run tests before merging',
    confidence: 'high',
    evidence: [{ session: 's1', step: 1, signal: 'S2' }],
  }
  writeProposal('project', proposal, { cwd: project })
  const mem = appendProposalMemory('project', proposal, project, { cwd: project })
  moveProposal('project', proposal.id, 'pending', 'merged', { reason: 'accepted', memoryId: mem.id }, { cwd: project })
  writeSkill('project', 'demo-s4', '---\nname: demo-s4\ndescription: demo.\n---\n\nBody.\n', { reason: 'seed' }, { cwd: project })

  const clean = reconcileLedgerWithStore({
    ledgerFile: paths.ledger,
    mergedProposals: listProposals('project', 'merged', { cwd: project }),
    rolledBackProposals: listProposals('project', 'rolled_back', { cwd: project }),
    memoryEntries: readMemory('project', { cwd: project }),
    skills: listSkills('project', { cwd: project }),
  })
  assert.equal(clean.ok, true)
  assert.deepEqual(clean.mismatches, [])

  // Inject an unrecorded live skill directly on disk (bypassing ledger).
  const rogueSkillDir = path.join(paths.skills, 'rogue-skill')
  fs.mkdirSync(rogueSkillDir, { recursive: true })
  fs.writeFileSync(path.join(rogueSkillDir, 'SKILL.md'), '---\nname: rogue-skill\ndescription: rogue.\n---\n\nHi.\n')

  // Inject a merged proposal file with no ledger event.
  fs.writeFileSync(
    path.join(paths.merged, 'p-20261228-399.json'),
    JSON.stringify({ id: 'p-20261228-399', scope: 'memory', action: 'add', status: 'merged' }),
  )

  const drifted = reconcileLedgerWithStore({
    ledgerFile: paths.ledger,
    mergedProposals: listProposals('project', 'merged', { cwd: project }),
    rolledBackProposals: listProposals('project', 'rolled_back', { cwd: project }),
    memoryEntries: readMemory('project', { cwd: project }),
    skills: listSkills('project', { cwd: project }),
  })
  assert.equal(drifted.ok, false)
  const codes = drifted.mismatches.map((m) => m.code)
  assert.ok(codes.includes('unrecorded-skill'))
  assert.ok(codes.includes('missing-merged-event'))
})

test('Ledger reconciliation: an active promoted memory entry is backed by memory:promote', (t) => {
  const { paths } = makeSandbox(t)
  const entry = {
    id: 'm-20261228-777',
    status: 'merged',
    claim: 'Promoted across two projects.',
    kind: 'rule',
    project: null,
    promotedFrom: ['/repo/a', '/repo/b'],
  }
  appendLedgerRecord(paths.ledger, {
    ts: '2026-12-28T00:00:04.000Z',
    scope: 'project',
    event: 'memory:promote',
    id: entry.id,
    claim: entry.claim,
    projects: entry.promotedFrom,
  })
  const result = reconcileLedgerWithStore({
    ledgerFile: paths.ledger,
    memoryEntries: [entry],
  })
  assert.equal(result.ok, true, JSON.stringify(result.mismatches))
  assert.deepEqual(result.mismatches, [])
})

test('Ledger checkpoints: Ed25519 signing/verification and full-chain rewrite detection boundary', (t) => {
  const { paths } = makeSandbox(t)
  const file = paths.ledger
  appendLedgerRecord(file, { ts: '2026-12-28T00:00:01.000Z', scope: 'project', event: 'memory:add', id: 'm1' })
  appendLedgerRecord(file, { ts: '2026-12-28T00:00:02.000Z', scope: 'project', event: 'memory:add', id: 'm2' })

  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519')
  const pubPem = publicKey.export({ type: 'spki', format: 'pem' })
  const privPem = privateKey.export({ type: 'pkcs8', format: 'pem' })

  const cp = createLedgerCheckpoint(file, { scope: 'project', keyId: 'audit-key-1' })
  assert.equal(cp.format, LEDGER_CHECKPOINT_FORMAT)
  assert.equal(cp.schema, LEDGER_CHECKPOINT_SCHEMA)
  assert.equal(cp.seq, 2)
  assert.equal(cp.recordCount, 2)

  // Unsigned checkpoint fails when publicKeys are required.
  assert.equal(verifyLedgerCheckpoint(cp, { publicKeys: { 'audit-key-1': pubPem }, file }).reason, 'checkpoint-unsigned')

  const signed = signLedgerCheckpoint(cp, privPem, { keyId: 'audit-key-1' })
  assert.equal(verifyLedgerCheckpoint(signed, { publicKeys: { 'audit-key-1': pubPem }, file }).ok, true)

  // Untrusted keyId is rejected.
  assert.equal(verifyLedgerCheckpoint(signed, { publicKeys: { 'other-key': pubPem }, file }).reason, 'checkpoint-untrusted-key')

  // Tampered checkpoint payload fails signature check.
  const tamperedCp = { ...signed, recordCount: 99 }
  assert.equal(verifyLedgerCheckpoint(tamperedCp, { publicKeys: { 'audit-key-1': pubPem }, file }).reason, 'checkpoint-signature-invalid')

  // Appending a new record keeps prior checkpoint valid.
  appendLedgerRecord(file, { ts: '2026-12-28T00:00:03.000Z', scope: 'project', event: 'memory:add', id: 'm3' })
  assert.equal(verifyLedgerCheckpoint(signed, { publicKeys: { 'audit-key-1': pubPem }, file }).ok, true)

  // Full-chain rewrite boundary: rewriting the entire ledger from scratch with valid hashes
  // STILL passes local verifyLedgerIntegrity(), but FAILS against the externally held signed checkpoint!
  const rewrittenFile = path.join(path.dirname(file), 'rewritten-ledger.jsonl')
  appendLedgerRecord(rewrittenFile, { ts: '2026-12-28T00:00:01.000Z', scope: 'project', event: 'memory:add', id: 'm1-forged' })
  appendLedgerRecord(rewrittenFile, { ts: '2026-12-28T00:00:02.000Z', scope: 'project', event: 'memory:add', id: 'm2-forged' })
  assert.equal(verifyLedgerIntegrity(rewrittenFile).ok, true, 'local hash chain alone cannot detect full-chain rewrite')
  const vsRewritten = verifyLedgerCheckpoint(signed, { publicKeys: { 'audit-key-1': pubPem }, file: rewrittenFile })
  assert.equal(vsRewritten.ok, false)
  assert.equal(vsRewritten.reason, 'checkpoint-chain-diverged')

  // Truncation below checkpoint seq is also detected.
  const truncatedFile = path.join(path.dirname(file), 'truncated-ledger.jsonl')
  appendLedgerRecord(truncatedFile, { ts: '2026-12-28T00:00:01.000Z', scope: 'project', event: 'memory:add', id: 'm1' })
  const vsTruncated = verifyLedgerCheckpoint(signed, { publicKeys: { 'audit-key-1': pubPem }, file: truncatedFile })
  assert.equal(vsTruncated.ok, false)
  assert.equal(vsTruncated.reason, 'checkpoint-ledger-truncated')
})

test('Ledger corruption tests: tail torn, mid-chain edit, mid-chain reorder, and duplicate eventId', (t) => {
  const { paths } = makeSandbox(t)
  const file = paths.ledger
  appendLedgerRecord(file, { ts: '2026-12-28T00:00:01.000Z', scope: 'project', event: 'memory:add', id: 'm1', eventId: 'evt-fixed-1' })
  appendLedgerRecord(file, { ts: '2026-12-28T00:00:02.000Z', scope: 'project', event: 'memory:add', id: 'm2', eventId: 'evt-fixed-2' })
  appendLedgerRecord(file, { ts: '2026-12-28T00:00:03.000Z', scope: 'project', event: 'memory:add', id: 'm3', eventId: 'evt-fixed-3' })
  const goodBytes = fs.readFileSync(file)

  // 1. Tail torn corruption
  fs.writeFileSync(file, Buffer.concat([goodBytes, Buffer.from('{"event":"partial"')]))
  const tornRes = verifyLedgerIntegrity(file)
  assert.equal(tornRes.ok, false)
  assert.ok(tornRes.issues.some((i) => i.code === 'ledger-torn-tail'))

  // 2. Mid-chain field edit
  const rows = goodBytes.toString('utf8').trim().split('\n').map((l) => JSON.parse(l))
  const edited = rows.map((r, i) => (i === 1 ? { ...r, id: 'm2-tampered' } : r))
  fs.writeFileSync(file, edited.map((r) => JSON.stringify(r)).join('\n') + '\n')
  const midEdit = verifyLedgerIntegrity(file)
  assert.equal(midEdit.ok, false)
  assert.ok(midEdit.issues.some((i) => i.code === 'ledger-hash-mismatch'))

  // 3. Mid-chain reorder
  const reordered = [rows[0], rows[2], rows[1]]
  fs.writeFileSync(file, reordered.map((r) => JSON.stringify(r)).join('\n') + '\n')
  const midReorder = verifyLedgerIntegrity(file)
  assert.equal(midReorder.ok, false)
  assert.ok(midReorder.issues.some((i) => i.code === 'ledger-seq-mismatch'))

  // 4. Duplicate eventId injection
  const dup = rows.map((r, i) => (i === 2 ? { ...r, eventId: 'evt-fixed-1' } : r))
  fs.writeFileSync(file, dup.map((r) => JSON.stringify(r)).join('\n') + '\n')
  const dupRes = verifyLedgerIntegrity(file)
  assert.equal(dupRes.ok, false)
  assert.ok(dupRes.issues.some((i) => i.code === 'ledger-event-id-duplicate'))
})
