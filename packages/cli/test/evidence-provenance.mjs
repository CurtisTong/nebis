/**
 * SPEC-24 EVIDENCE-004: `proposal show` provenance uses the same resolver as the
 * gate and validates session/signal/source; a mismatched citation is not shown
 * as observed host-hook evidence.
 */
import assert from 'node:assert/strict'
import test from 'node:test'

import {
  evidenceFor,
  initProject,
  memoryProposal,
  propose,
  record,
  sandbox,
} from './spec24-helpers.mjs'

test('EVIDENCE-004: show provenance rejects a mismatched session or signal', (t) => {
  const sb = sandbox(t)
  initProject(sb)
  const s1 = record(sb, { session: 'prov-s1', signals: [{ type: 'S1', name: 'build', count: 1 }] })
  const s2 = record(sb, { session: 'prov-s2', signals: [{ type: 'S2', name: 'correction', count: 1, categories: { explicit: 1 } }] })
  record(sb, { session: 'prov-other', signals: [] })

  const good = propose(sb, memoryProposal(sb, {
    id: 'p-20261230-701',
    claim: 'Valid exact observation.',
    evidence: [evidenceFor(s1)],
  }))
  assert.equal(good.risk, 'low')
  const goodShown = sb.json(['proposal', 'show', 'p-20261230-701'])
  assert.equal(goodShown.evidenceProvenance[0].observed, 1)
  assert.deepEqual(goodShown.evidenceProvenance[0].layers, { plugin: 1 })
  assert.equal(goodShown.evidenceProvenance[0].tier, 'host-hook')
  assert.equal(goodShown.evidenceProvenance[0].resolved, true)
  assert.equal(goodShown.evidenceTrust.highest, 'host-hook')
  assert.equal(goodShown.evidenceStatus, 'complete')

  const wrongSession = propose(sb, memoryProposal(sb, {
    id: 'p-20261230-702',
    claim: 'Wrong session citation.',
    evidence: [{ session: s2.session, step: 1, signal: 'S1', observationId: s1.id }],
  }))
  assert.equal(wrongSession.risk, 'high')
  assert.ok(wrongSession.escalate.some((entry) => entry.startsWith('evidence-observation-session-mismatch(')))
  const wrongSessionShow = sb.json(['proposal', 'show', 'p-20261230-702'])
  assert.equal(wrongSessionShow.proposal.risk, 'high')
  assert.equal(wrongSessionShow.evidenceProvenance[0].observed, 0)
  assert.equal(wrongSessionShow.evidenceProvenance[0].tier, 'unseen')
  assert.equal(wrongSessionShow.evidenceProvenance[0].reason, 'session-mismatch')
  assert.equal(wrongSessionShow.evidenceTrust.highest, 'unseen')
  assert.equal(wrongSessionShow.evidenceStatus, 'missing')
  assert.equal(wrongSessionShow.verificationStatus.level, 'unverified')

  const wrongSignal = propose(sb, memoryProposal(sb, {
    id: 'p-20261230-703',
    claim: 'Wrong signal citation.',
    evidence: [{ session: s1.session, step: 1, signal: 'S2', observationId: s1.id }],
  }))
  assert.equal(wrongSignal.risk, 'high')
  assert.ok(wrongSignal.escalate.some((entry) => entry.startsWith('evidence-observation-signal-mismatch(')))
  const wrongSignalShow = sb.json(['proposal', 'show', 'p-20261230-703'])
  assert.equal(wrongSignalShow.evidenceProvenance[0].observed, 0)
  assert.equal(wrongSignalShow.evidenceProvenance[0].tier, 'unseen')
  assert.equal(wrongSignalShow.evidenceProvenance[0].reason, 'signal-mismatch')
  assert.equal(wrongSignalShow.evidenceTrust.highest, 'unseen')
})

test('EVIDENCE-004: a missing exact observation is reported as missing, not "never observed"', (t) => {
  const sb = sandbox(t)
  initProject(sb)
  const s1 = record(sb, { session: 'prov-missing-s1' })
  record(sb, { session: 'prov-missing-other', signals: [] })
  const proposed = propose(sb, memoryProposal(sb, {
    id: 'p-20261230-704',
    claim: 'Missing observation id.',
    evidence: [{ session: s1.session, step: 1, signal: 'S1', observationId: 'obs-20261230-000000000000' }],
  }))
  assert.equal(proposed.risk, 'high')
  const shown = sb.json(['proposal', 'show', 'p-20261230-704'])
  assert.equal(shown.evidenceProvenance[0].observed, 0)
  assert.equal(shown.evidenceProvenance[0].reason, 'missing')
  assert.equal(shown.evidenceStatus, 'missing')
  const text = sb.run(['proposal', 'show', 'p-20261230-704']).stdout
  assert.match(text, /observation obs-20261230-000000000000 not in the retained queue/)
  assert.doesNotMatch(text, /never observed/)
})

test('EVIDENCE-004: legacy session-level provenance keeps the layer split', (t) => {
  const sb = sandbox(t)
  initProject(sb)
  const row = record(sb, { session: 'prov-legacy-s1' })
  propose(sb, memoryProposal(sb, {
    id: 'p-20261230-705',
    claim: 'Legacy session citation.',
    evidence: [{ session: row.session, step: 1, signal: 'S1' }],
  }))
  const shown = sb.json(['proposal', 'show', 'p-20261230-705'])
  assert.equal(shown.evidenceProvenance[0].observed, 1)
  assert.deepEqual(shown.evidenceProvenance[0].layers, { plugin: 1 })
  assert.equal(shown.evidenceProvenance[0].tier, 'host-hook')
  assert.equal(shown.evidenceProvenance[0].resolved, true)
})
