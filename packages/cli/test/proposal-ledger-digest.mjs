/**
 * SPEC-24 EVIDENCE-008: proposal decisions are bound into the hash-chained
 * ledger; editing a settled proposal after the decision is detectable, and
 * legacy data without digests is not falsely accused.
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'

import {
  evidenceFor,
  initProject,
  ledgerRows,
  memoryProposal,
  propose,
  proposalFile,
  readJson,
  record,
  runReplay,
  sandbox,
  setupArtifactReplay,
  skillProposal,
  storeRoot,
  writeJson,
} from './spec24-helpers.mjs'

test('EVIDENCE-008: normal accept writes proposal/evidence digests into the ledger and verifies', (t) => {
  const sb = sandbox(t)
  initProject(sb)
  const row = record(sb, { session: 'digest-s1' })
  const proposed = propose(sb, memoryProposal(sb, {
    id: 'p-20261230-401',
    claim: 'Digest bound memory add.',
    evidence: [evidenceFor(row)],
  }))
  assert.equal(proposed.risk, 'low')
  const accepted = sb.json(['proposal', 'accept', 'p-20261230-401'])
  assert.equal(accepted.applied, true)

  const events = ledgerRows(sb)
  const created = events.find((event) => event.event === 'proposal' && event.id === 'p-20261230-401')
  const merged = events.find((event) => event.event === 'proposal:merged' && event.id === 'p-20261230-401')
  assert.match(created.proposalDigest, /^[a-f0-9]{64}$/)
  assert.match(created.evidenceDigest, /^[a-f0-9]{64}$/)
  assert.match(merged.proposalDigest, /^[a-f0-9]{64}$/)
  assert.match(merged.evidenceDigest, /^[a-f0-9]{64}$/)
  assert.equal(merged.forced, false)
  assert.deepEqual(merged.overrode, [])
  assert.equal(merged.memoryId, readJson(proposalFile(sb, 'merged', 'p-20261230-401')).memoryId)
  assert.equal(merged.evidenceStatusAtAccept, 'complete')

  const verified = sb.json(['proposal', 'verify', 'p-20261230-401'])
  assert.equal(verified.status, 'ok')
  assert.equal(verified.evidenceDigestStatus, 'ok')
  const audit = sb.json(['audit'])
  assert.equal(audit.proposalIntegrity.checked, 1)
  assert.equal(audit.proposalIntegrity.ok, 1)
  assert.deepEqual(audit.proposalIntegrity.mismatched, [])
  assert.equal(audit.rows.find((row) => row.id === 'p-20261230-401').proposalDigest, 'ok')
})

test('EVIDENCE-008: tampering a merged proposal evidence or afterHash is reported by audit and verify', (t) => {
  const sb = sandbox(t)
  initProject(sb)
  const row = record(sb, { session: 'digest-skill-s1' })
  const fixture = setupArtifactReplay(sb, { target: 'digest-skill', taskId: 'rt-digest' })
  const run = runReplay(sb, fixture.taskId)
  propose(sb, skillProposal(sb, {
    id: 'p-20261230-402',
    target: fixture.target,
    body: fixture.body,
    runId: run.id,
    evidence: [evidenceFor(row)],
  }))
  const accepted = sb.json(['proposal', 'accept', 'p-20261230-402'])
  assert.equal(accepted.applied, true)
  assert.equal(sb.json(['proposal', 'verify', 'p-20261230-402']).status, 'ok')

  const file = proposalFile(sb, 'merged', 'p-20261230-402')
  const merged = readJson(file)
  const originalAfterHash = merged.afterHash
  assert.match(originalAfterHash, /^[a-f0-9]{12}$/)
  merged.afterHash = '000000000000'
  writeJson(file, merged)

  const audit = sb.json(['audit'], { status: 5 })
  assert.deepEqual(audit.proposalIntegrity.mismatched, ['p-20261230-402'])
  const auditRow = audit.rows.find((entry) => entry.id === 'p-20261230-402')
  assert.equal(auditRow.proposalDigest, 'mismatch')
  assert.equal(auditRow.proposalDigestMismatch, true)
  assert.notEqual(auditRow.ledgerProposalDigest, auditRow.computedProposalDigest)
  const auditText = sb.run(['audit'], { status: 5 }).stdout
  assert.match(auditText, /proposal file\(s\) no longer match the digest recorded in the ledger/)

  const verify = sb.run(['proposal', 'verify', 'p-20261230-402', '--json'], { status: 3 })
  const verified = JSON.parse(verify.stdout)
  assert.equal(verified.status, 'mismatch')
  assert.notEqual(verified.ledgerDigest, verified.proposalDigest)

  // Tampering the evidence snapshot (without touching evidenceDigest) is also a
  // finding: the snapshot digest no longer matches its own frozen digest.
  const second = readJson(file)
  second.afterHash = originalAfterHash
  second.evidenceSnapshot = [{ ...second.evidenceSnapshot[0], session: 'forged-session' }]
  writeJson(file, second)
  const audit2 = sb.json(['audit'], { status: 5 })
  assert.equal(audit2.proposalIntegrity.mismatched.includes('p-20261230-402'), true)
  assert.equal(audit2.proposalIntegrity.evidenceMismatched.includes('p-20261230-402'), true)
})

test('EVIDENCE-008: a forced merge records forced/overrode in the ledger; legacy rows are skipped', (t) => {
  const sb = sandbox(t)
  initProject(sb)
  const row = record(sb, { session: 'digest-force-s1' })
  propose(sb, memoryProposal(sb, {
    id: 'p-20261230-403',
    claim: 'Forced merge must be distinguishable in the ledger.',
    evidence: [evidenceFor(row)],
  }))
  const file = proposalFile(sb, 'pending', 'p-20261230-403')
  const pending = readJson(file)
  pending.evidence = [{ session: 'ghost', step: 1, signal: 'S1', observationId: 'obs-20261230-000000000000' }]
  writeJson(file, pending)
  sb.json(['proposal', 'accept', 'p-20261230-403', '--force'])
  const mergedEvent = ledgerRows(sb).filter((event) => event.event === 'proposal:merged' && event.id === 'p-20261230-403').at(-1)
  assert.equal(mergedEvent.forced, true)
  assert.ok(Array.isArray(mergedEvent.overrode) && mergedEvent.overrode.some((entry) => /evidence-observation-missing/.test(entry)), JSON.stringify(mergedEvent.overrode))
  assert.equal(mergedEvent.evidenceStatusAtAccept, 'missing')

  // A rejected proposal also records its decision digest; verify works on it.
  propose(sb, memoryProposal(sb, {
    id: 'p-20261230-404',
    claim: 'Rejected decision digest.',
    evidence: [evidenceFor(row)],
  }))
  sb.json(['proposal', 'reject', 'p-20261230-404', '--reason', 'not now'])
  const rejectedEvent = ledgerRows(sb).filter((event) => event.event === 'proposal:rejected' && event.id === 'p-20261230-404').at(-1)
  assert.match(rejectedEvent.proposalDigest, /^[a-f0-9]{64}$/)
  assert.match(rejectedEvent.evidenceDigest, /^[a-f0-9]{64}$/)
  assert.equal(sb.json(['proposal', 'verify', 'p-20261230-404']).status, 'ok')

  // A legacy merged proposal with no digest in the ledger is reported as
  // legacy, not as tampering.
  const legacyFile = proposalFile(sb, 'merged', 'p-20261230-405')
  writeJson(legacyFile, {
    id: 'p-20261230-405',
    scope: 'memory',
    action: 'add',
    target: 'memory.jsonl',
    claim: 'Legacy merged proposal.',
    evidence: [{ session: row.session, step: 1, signal: 'S1' }],
    status: 'merged',
    appliedAt: new Date().toISOString(),
  })
  const ledgerFile = path.join(storeRoot(sb), 'ledger.jsonl')
  fs.appendFileSync(ledgerFile, JSON.stringify({
    ts: new Date().toISOString(),
    scope: 'project',
    event: 'proposal:merged',
    id: 'p-20261230-405',
    reason: 'accepted',
  }) + '\n')
  const audit = sb.json(['audit'])
  assert.equal(audit.proposalIntegrity.legacy.includes('p-20261230-405'), true)
  assert.equal(audit.proposalIntegrity.mismatched.includes('p-20261230-405'), false)
  assert.equal(sb.json(['proposal', 'verify', 'p-20261230-405']).status, 'legacy')
})
