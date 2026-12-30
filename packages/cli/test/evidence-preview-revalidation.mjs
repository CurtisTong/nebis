/**
 * SPEC-24 EVIDENCE-006: editing pending evidence is revalidated by show/list,
 * matching explain/accept; --force records forced/overrode.
 */
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import test from 'node:test'

import {
  evidenceFor,
  initProject,
  memoryProposal,
  propose,
  proposalFile,
  readJson,
  record,
  sandbox,
  writeJson,
} from './spec24-helpers.mjs'

function sha256(text) {
  return crypto.createHash('sha256').update(text).digest('hex')
}

test('EVIDENCE-006: show/list recompute riskNow/vetoes after pending evidence is edited', (t) => {
  const sb = sandbox(t)
  initProject(sb)
  const row = record(sb, { session: 'preview-s1' })
  const proposed = propose(sb, memoryProposal(sb, {
    id: 'p-20261230-301',
    claim: 'Pending evidence can change before review.',
    evidence: [evidenceFor(row)],
  }))
  assert.equal(proposed.risk, 'low')

  const file = proposalFile(sb, 'pending', 'p-20261230-301')
  const original = readJson(file)
  const staleToken = sha256(JSON.stringify(original))
  original.evidence = [{ session: 'ghost', step: 1, signal: 'S1', observationId: 'obs-20261230-000000000000' }]
  writeJson(file, original)

  const shown = sb.json(['proposal', 'show', 'p-20261230-301'])
  assert.equal(shown.riskAtPropose, 'low')
  assert.equal(shown.riskNow, 'high')
  assert.equal(shown.wouldMerge, false)
  assert.equal(shown.evidenceStatus, 'missing')
  assert.equal(shown.evidenceIncomplete, true)
  assert.ok(shown.vetoes.some((veto) => veto.code === 'evidence-observation-missing'), JSON.stringify(shown.vetoes))
  assert.equal(shown.verificationStatus.level, 'unverified')
  assert.equal(shown.knowledgeState.verification.verified, false)

  const listed = sb.json(['proposal', 'list'])
  const pending = listed.pending.find((row) => row.id === 'p-20261230-301')
  assert.equal(pending.riskAtPropose, 'low')
  assert.equal(pending.riskNow, 'high')
  assert.equal(pending.wouldMerge, false)
  assert.equal(pending.evidenceStatus, 'missing')
  assert.ok(pending.vetoes.some((veto) => veto.code === 'evidence-observation-missing'))
  assert.equal(pending.knowledgeState.verification.level, 'unverified')

  const explain = sb.json(['explain', 'p-20261230-301'])
  assert.equal(explain.verdict, 'refused')
  assert.equal(explain.veto.code, 'evidence-observation-missing')
  assert.deepEqual(shown.vetoes.map((veto) => veto.code), [explain.veto.code])

  // A stale review token refuses before the gate; the proposal stays pending.
  sb.run(['proposal', 'accept', 'p-20261230-301', '--review-token', staleToken], { status: 3 })
  // Without --force, accept refuses with the same code explain showed.
  const refused = sb.run(['proposal', 'accept', 'p-20261230-301'], { status: 3 })
  assert.match(refused.stderr, /evidence-observation-missing/)
  assert.equal(fs.existsSync(proposalFile(sb, 'pending', 'p-20261230-301')), true)

  const forced = sb.json(['proposal', 'accept', 'p-20261230-301', '--force'])
  assert.equal(forced.applied, true)
  assert.equal(forced.risk, 'high')
  const merged = readJson(proposalFile(sb, 'merged', 'p-20261230-301'))
  assert.equal(merged.forced, true)
  assert.ok(merged.overrode.some((entry) => /evidence-observation-missing/.test(entry)), JSON.stringify(merged.overrode))
  assert.equal(merged.acceptedEvidenceStatus, 'missing')
  assert.equal(Array.isArray(merged.acceptedEvidenceSnapshot), true)
  assert.equal(merged.acceptedEvidenceSnapshot[0].resolved, false)
  assert.notEqual(merged.acceptedEvidenceDigest, merged.evidenceDigest)

  // The merged view keeps showing the evidence is gone, not L1.
  const after = sb.json(['proposal', 'show', 'p-20261230-301'])
  assert.equal(after.evidenceStatus, 'missing')
  assert.equal(after.verificationStatus.level, 'unverified')
})

test('EVIDENCE-006: a session/signal mismatch in edited evidence is visible before accept', (t) => {
  const sb = sandbox(t)
  initProject(sb)
  const row = record(sb, { session: 'preview-s2' })
  record(sb, { session: 'preview-other' })
  propose(sb, memoryProposal(sb, {
    id: 'p-20261230-302',
    claim: 'Evidence edited to another session.',
    evidence: [evidenceFor(row)],
  }))
  const file = proposalFile(sb, 'pending', 'p-20261230-302')
  const proposal = readJson(file)
  proposal.evidence = [{ session: 'preview-other', step: 1, signal: 'S1', observationId: row.id }]
  writeJson(file, proposal)

  const shown = sb.json(['proposal', 'show', 'p-20261230-302'])
  assert.equal(shown.riskNow, 'high')
  assert.equal(shown.evidenceStatus, 'missing')
  assert.ok(shown.vetoes.some((veto) => veto.code === 'evidence-observation-session-mismatch'), JSON.stringify(shown.vetoes))
  assert.equal(shown.evidenceProvenance[0].reason, 'session-mismatch')
  const listed = sb.json(['proposal', 'list'])
  assert.ok(listed.pending.find((row) => row.id === 'p-20261230-302').vetoes.some((veto) => veto.code === 'evidence-observation-session-mismatch'))
  sb.run(['proposal', 'accept', 'p-20261230-302'], { status: 3 })
})
