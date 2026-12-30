/**
 * Stage 4: Ledger Reconciliation, Signed Checkpoints & Corruption Boundary Tests.
 */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import {
  LEDGER_CHECKPOINT_FORMAT,
  LEDGER_CHECKPOINT_SCHEMA,
  appendLedgerRecord,
  createLedgerCheckpoint,
  reconcileLedgerWithStore,
  signLedgerCheckpoint,
  verifyLedgerCheckpoint,
  verifyLedgerIntegrity,
} from '../dist/ledger.js'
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
} from '../dist/store.js'
import { readJsonl } from '../dist/util.js'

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

test('LEDGER-009: reconciliation covers rejected/pending proposals, retire/rollback memory rows, and orphan skill writes', (t) => {
  const { project, paths } = makeSandbox(t)
  // Pending and rejected proposal files with no proposal/proposal:rejected event.
  fs.writeFileSync(path.join(paths.pending, 'p-20261229-901.json'), JSON.stringify({ id: 'p-20261229-901', scope: 'memory', action: 'add', status: 'proposed' }))
  fs.writeFileSync(path.join(paths.rejected, 'p-20261229-902.json'), JSON.stringify({ id: 'p-20261229-902', scope: 'memory', action: 'add', status: 'rejected' }))
  // Ledger events with no corresponding settled proposal file.
  appendLedgerRecord(paths.ledger, { ts: '2026-12-29T00:00:01.000Z', scope: 'project', event: 'proposal:rejected', id: 'p-20261229-903' })
  appendLedgerRecord(paths.ledger, { ts: '2026-12-29T00:00:02.000Z', scope: 'project', event: 'proposal:rolled_back', id: 'p-20261229-904' })
  // Retired and rolled-back memory rows with no explaining ledger event.
  fs.writeFileSync(
    paths.memory,
    [
      { id: 'm-retired-1', status: 'retired', claim: 'retired without audit', kind: 'fact', ts: '2026-12-29T00:00:00.000Z' },
      { id: 'm-rolledback-1', status: 'rolled_back', proposal: 'p-20261229-905', claim: 'rolled back without audit', kind: 'fact', ts: '2026-12-29T00:00:00.000Z' },
    ].map((row) => JSON.stringify(row)).join('\n') + '\n',
  )
  // Live skill with no skill:write; live skill whose latest event is skill:removed; orphan skill:write.
  const rogueDir = path.join(paths.skills, 'rogue-skill')
  fs.mkdirSync(rogueDir, { recursive: true })
  fs.writeFileSync(path.join(rogueDir, 'SKILL.md'), '---\nname: rogue-skill\ndescription: rogue.\n---\n\nHi.\n')
  writeSkill('project', 'removed-live', '---\nname: removed-live\ndescription: live.\n---\n\nHi.\n', { reason: 'seed' }, { cwd: project })
  appendLedgerRecord(paths.ledger, { ts: '2026-12-29T00:00:03.000Z', scope: 'project', event: 'skill:removed', skill: 'removed-live' })
  appendLedgerRecord(paths.ledger, { ts: '2026-12-29T00:00:04.000Z', scope: 'project', event: 'skill:write', skill: 'ghost-skill', reason: 'proposal:p-20261229-906' })

  const result = reconcileLedgerWithStore({
    ledgerFile: paths.ledger,
    mergedProposals: listProposals('project', 'merged', { cwd: project }),
    rolledBackProposals: listProposals('project', 'rolled_back', { cwd: project }),
    rejectedProposals: listProposals('project', 'rejected', { cwd: project }),
    pendingProposals: listProposals('project', 'pending', { cwd: project }),
    memoryEntries: readMemory('project', { cwd: project }),
    skills: listSkills('project', { cwd: project }),
  })
  assert.equal(result.ok, false)
  const codes = result.mismatches.map((mismatch) => mismatch.code)
  for (const code of [
    'missing-rejected-event',
    'missing-proposal-event',
    'orphan-ledger-reject',
    'orphan-ledger-rollback',
    'missing-memory-retire-event',
    'missing-memory-rollback-event',
    'unrecorded-skill',
    'skill-removed-but-live',
    'orphan-skill-write',
  ]) {
    assert.ok(codes.includes(code), `expected mismatch ${code}; got ${codes.join(', ')}`)
  }
  assert.ok(result.checked.rejectedProposals >= 1)
  assert.ok(result.checked.pendingProposals >= 1)
})

test('LEDGER-009: doctor reports reconciliation drift in JSON, text and --strict exit code without auto-rewriting', (t) => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'nebis-reconcile-doctor-')))
  const home = path.join(root, 'home')
  const project = path.join(root, 'project')
  fs.mkdirSync(home, { recursive: true })
  fs.mkdirSync(path.join(project, '.git'), { recursive: true })
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  initScope('project', { cwd: project, home })
  const paths = layout('project', { cwd: project, home })
  const cli = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'nebis.mjs')
  const env = { ...process.env, HOME: home, USERPROFILE: home }
  for (const key of ['DSH_PROFILE_DIR', 'NEBIS_TEAM_DIR', 'NEBIS_REMOTE_DIR', 'NEBIS_REMOTE_PROVIDER']) delete env[key]
  const run = (args) => spawnSync(process.execPath, [cli, ...args], { cwd: project, env, encoding: 'utf8', timeout: 30000 })

  // A rejected proposal file with no proposal:rejected event, and a rolled-back
  // memory row with no memory:rollback event.
  fs.writeFileSync(path.join(paths.rejected, 'p-20261229-911.json'), JSON.stringify({ id: 'p-20261229-911', scope: 'memory', action: 'add', status: 'rejected' }))
  fs.writeFileSync(paths.memory, JSON.stringify({ id: 'm-rb-1', status: 'rolled_back', proposal: 'p-20261229-912', claim: 'rolled back', kind: 'fact', ts: '2026-12-29T00:00:00.000Z' }) + '\n')

  const jsonDefault = run(['doctor', '--json'])
  assert.equal(jsonDefault.status, 0, jsonDefault.stderr)
  const report = JSON.parse(jsonDefault.stdout)
  assert.equal(report.ledgerReconciliation.project.ok, false)
  const codes = report.ledgerReconciliation.project.mismatches.map((mismatch) => mismatch.code)
  assert.ok(codes.includes('missing-rejected-event'))
  assert.ok(codes.includes('missing-memory-rollback-event'))
  assert.ok(Array.isArray(report.defects.ledgerReconciliation))
  assert.ok(report.defects.ledgerReconciliation.some((item) => item.code === 'missing-rejected-event' && item.errorCode === 'ERR_LEDGER_RECONCILIATION'))
  assert.ok(report.defects.ledgerReconciliation[0].diagnosis)
  assert.ok(report.problems.groups.some((group) => group.key === 'ledgerReconciliation' && group.count >= 2))
  assert.ok(report.diagnostics.some((item) => item.source === 'defect' && item.code === 'ledger-reconciliation'))

  const strict = run(['doctor', '--json', '--strict'])
  assert.equal(strict.status, 3, strict.stderr)
  assert.deepEqual(JSON.parse(strict.stdout).defects.ledgerReconciliation, report.defects.ledgerReconciliation)

  const text = run(['doctor'])
  assert.equal(text.status, 0, text.stderr)
  assert.match(text.stdout, /ledger reconciliation mismatch/)
  assert.match(text.stdout, /\[ledger-reconciliation\]/)
  assert.match(text.stdout, /ledger-reconciliation|ledgerReconciliation/)

  // Doctor only reports; it does not silently append ledger rows or fix files.
  const ledgerBefore = fs.readFileSync(paths.ledger, 'utf8')
  const after = run(['doctor', '--json', '--strict'])
  assert.equal(after.status, 3)
  assert.equal(fs.readFileSync(paths.ledger, 'utf8'), ledgerBefore)
  assert.equal(fs.existsSync(path.join(paths.rejected, 'p-20261229-911.json')), true)
})

test('LEDGER-009: a merged memory proposal whose memory row is missing is reported when memoryEntries are supplied', (t) => {
  const { project, paths } = makeSandbox(t)
  const proposal = {
    id: 'p-20261229-930',
    scope: 'memory',
    action: 'add',
    target: 'memory',
    status: 'merged',
    memoryId: 'm-missing-1',
    claim: 'Merged claim whose row is gone',
  }
  fs.writeFileSync(path.join(paths.merged, `${proposal.id}.json`), JSON.stringify(proposal, null, 2))
  appendLedgerRecord(paths.ledger, { ts: '2026-12-29T00:00:01.000Z', scope: 'project', event: 'proposal:merged', id: proposal.id })

  const checked = reconcileLedgerWithStore({
    ledgerFile: paths.ledger,
    mergedProposals: listProposals('project', 'merged', { cwd: project }),
    memoryEntries: [],
    skills: [],
  })
  assert.equal(checked.ok, false)
  assert.ok(checked.mismatches.some((mismatch) => mismatch.code === 'merged-memory-missing' && mismatch.id === proposal.id))

  // Callers that do not supply memoryEntries keep the old behaviour (no row check).
  const legacyCaller = reconcileLedgerWithStore({
    ledgerFile: paths.ledger,
    mergedProposals: listProposals('project', 'merged', { cwd: project }),
  })
  assert.equal(legacyCaller.mismatches.some((mismatch) => mismatch.code === 'merged-memory-missing'), false)
})

test('LEDGER-005: checkpoint defaults, legacy refusal, scope and recordCount checks', (t) => {
  const { project, paths } = makeSandbox(t)
  const file = paths.ledger
  appendLedgerRecord(file, { ts: '2026-12-29T00:00:01.000Z', scope: 'project', event: 'memory:add', id: 'm1' })
  appendLedgerRecord(file, { ts: '2026-12-29T00:00:02.000Z', scope: 'project', event: 'memory:add', id: 'm2' })
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519')
  const pubPem = publicKey.export({ type: 'spki', format: 'pem' })
  const privPem = privateKey.export({ type: 'pkcs8', format: 'pem' })
  const cp = createLedgerCheckpoint(file, { scope: 'project', keyId: 'k1' })
  const signed = signLedgerCheckpoint(cp, privPem, { keyId: 'k1' })

  // Default security: no public keys → fail; explicit requireSignature:false still works.
  assert.equal(verifyLedgerCheckpoint(signed, { file }).reason, 'checkpoint-public-keys-required')
  assert.equal(verifyLedgerCheckpoint(signed, { file, requireSignature: false }).ok, true)
  // Scope mismatch.
  assert.equal(verifyLedgerCheckpoint(signed, { file, publicKeys: pubPem, expectedScope: 'user' }).reason, 'checkpoint-scope-mismatch')
  // recordCount above the ledger length is truncation.
  const shortFile = path.join(path.dirname(file), 'short-ledger.jsonl')
  appendLedgerRecord(shortFile, { ts: '2026-12-29T00:00:01.000Z', scope: 'project', event: 'memory:add', id: 'm1' })
  assert.equal(verifyLedgerCheckpoint(signed, { file: shortFile, publicKeys: pubPem, expectedScope: 'project' }).reason, 'checkpoint-ledger-truncated')

  // Legacy checkpoint (seq 0 / headHash null / mode legacy) never verifies ok.
  const legacyCp = { ...cp, mode: 'legacy', seq: 0, eventId: null, headHash: null, recordCount: 2, signature: null }
  assert.equal(verifyLedgerCheckpoint(legacyCp, { file, publicKeys: pubPem }).reason, 'checkpoint-legacy-unverifiable')
  assert.equal(verifyLedgerCheckpoint({ ...legacyCp, signature: signed.signature }, { file, publicKeys: pubPem }).reason, 'checkpoint-legacy-unverifiable')

  // A legacy ledger stays readable, but cannot be checkpointed.
  const legacyLedger = path.join(path.dirname(file), 'legacy-ledger.jsonl')
  fs.writeFileSync(legacyLedger, JSON.stringify({ ts: '2026-12-29T00:00:00.000Z', event: 'legacy:one' }) + '\n')
  assert.equal(verifyLedgerIntegrity(legacyLedger).ok, true)
  assert.equal(verifyLedgerIntegrity(legacyLedger).mode, 'legacy')
  assert.throws(() => createLedgerCheckpoint(legacyLedger, { scope: 'project' }), /legacy \(unchained\) ledger/)
  assert.equal(readJsonl(legacyLedger).length, 1)
})
