/**
 * SPEC-24 REPLAY-008 / EVIDENCE-005: show/list re-read the full replay run and
 * agree with accept; a missing run is never silently downgraded to before-after.
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'

import { replayRunDigest } from '../dist/replay-contract.js'

import {
  evidenceFor,
  initProject,
  ledgerRows,
  propose,
  proposalFile,
  readJson,
  record,
  runReplay,
  sandbox,
  setupArtifactReplay,
  skillProposal,
  storeRoot,
} from './spec24-helpers.mjs'

function runFile(sb, runId) {
  return path.join(storeRoot(sb), 'replay', 'runs', `${runId}.json`)
}

test('REPLAY-008: artifact-stdin pending show is L2 and agrees with accept', (t) => {
  const sb = sandbox(t)
  initProject(sb)
  const row = record(sb, { session: 'stdin-s1' })
  const fixture = setupArtifactReplay(sb, { target: 'stdin-skill', taskId: 'rt-stdin' })
  const run = runReplay(sb, fixture.taskId)
  const proposed = propose(sb, skillProposal(sb, {
    id: 'p-20261230-501',
    target: fixture.target,
    body: fixture.body,
    runId: run.id,
    evidence: [evidenceFor(row)],
  }))
  assert.equal(proposed.risk, 'low', JSON.stringify(proposed.escalate))

  const shown = sb.json(['proposal', 'show', 'p-20261230-501'])
  assert.equal(shown.verificationStatus.status, 'verified-replay')
  assert.equal(shown.verificationStatus.level, 'behavioral')
  assert.equal(shown.verificationStatus.verificationLevel, 'L2')
  assert.equal(shown.verificationStatus.verified, true)
  assert.equal(shown.measured.input, 'artifact-stdin')
  assert.equal(shown.proposal.replay.stale, false)
  assert.equal(shown.proposal.replay.candidateVerified, true)
  assert.equal(shown.wouldMerge, true)
  assert.deepEqual(shown.vetoes, [])

  const listed = sb.json(['proposal', 'list'])
  const pending = listed.pending.find((entry) => entry.id === 'p-20261230-501')
  assert.equal(pending.verificationStatus.status, 'verified-replay')
  assert.equal(pending.wouldMerge, true)

  const accepted = sb.json(['proposal', 'accept', 'p-20261230-501'])
  assert.equal(accepted.applied, true)
  assert.equal(accepted.risk, 'low')
  const merged = sb.json(['proposal', 'show', 'p-20261230-501'])
  assert.equal(merged.bucket, 'merged')
  assert.equal(merged.verificationStatus.status, 'verified-replay')
  assert.equal(merged.verificationStatus.verified, true)
  assert.equal(merged.liveState, 'live')
  assert.equal(merged.superseded, false)
})

test('EVIDENCE-005: deleting the cited replay run makes show unverified and accept refuse', (t) => {
  const sb = sandbox(t)
  initProject(sb)
  const row = record(sb, { session: 'missing-run-s1' })
  const fixture = setupArtifactReplay(sb, { target: 'missing-run-skill', taskId: 'rt-missing' })
  const run = runReplay(sb, fixture.taskId)
  propose(sb, skillProposal(sb, {
    id: 'p-20261230-502',
    target: fixture.target,
    body: fixture.body,
    runId: run.id,
    evidence: [evidenceFor(row)],
  }))
  assert.equal(sb.json(['proposal', 'show', 'p-20261230-502']).verificationStatus.status, 'verified-replay')

  fs.rmSync(runFile(sb, run.id))
  const shown = sb.json(['proposal', 'show', 'p-20261230-502'])
  assert.equal(shown.replayRunMissing, true)
  assert.equal(shown.verificationStatus.status, 'replay-run-missing')
  assert.equal(shown.verificationStatus.verified, false)
  assert.equal(shown.verificationStatus.verificationLevel, 'unverified')
  assert.equal(shown.riskNow, 'high')
  assert.equal(shown.wouldMerge, false)
  assert.ok(shown.vetoes.some((veto) => veto.code === 'replay-run-missing'), JSON.stringify(shown.vetoes))
  assert.equal(shown.knowledgeState.verification.level, 'unverified')

  const listed = sb.json(['proposal', 'list'])
  const pending = listed.pending.find((entry) => entry.id === 'p-20261230-502')
  assert.equal(pending.replayRunMissing, true)
  assert.equal(pending.verificationStatus.status, 'replay-run-missing')
  assert.equal(pending.riskNow, 'high')

  sb.run(['proposal', 'accept', 'p-20261230-502'], { status: 3 })
  const forced = sb.json(['proposal', 'accept', 'p-20261230-502', '--force'])
  assert.equal(forced.applied, true)
  assert.equal(forced.risk, 'high')
  const merged = readJson(proposalFile(sb, 'merged', 'p-20261230-502'))
  assert.equal(merged.forced, true)
  assert.ok(merged.overrode.some((entry) => /replay-run-missing/.test(entry)), JSON.stringify(merged.overrode))
  const event = ledgerRows(sb).filter((row) => row.event === 'proposal:merged' && row.id === 'p-20261230-502').at(-1)
  assert.equal(event.forced, true)
  assert.ok(event.overrode.some((entry) => /replay-run-missing/.test(entry)))
  assert.equal(event.replayRunId, run.id)
})

test('EVIDENCE-005: a hybrid before-after + replay proposal does not fall back when the run is gone', (t) => {
  const sb = sandbox(t)
  initProject(sb)
  const row = record(sb, { session: 'hybrid-s1' })
  const fixture = setupArtifactReplay(sb, { target: 'hybrid-skill', taskId: 'rt-hybrid' })
  const run = runReplay(sb, fixture.taskId)
  const proposal = skillProposal(sb, {
    id: 'p-20261230-503',
    target: fixture.target,
    body: fixture.body,
    runId: run.id,
    evidence: [evidenceFor(row)],
  })
  proposal.verification = 'before-after'
  proposal.beforeAfter = { before: 'old behavior', after: 'new behavior' }
  propose(sb, proposal)
  assert.equal(sb.json(['proposal', 'show', 'p-20261230-503']).verificationStatus.status, 'verified-replay')

  fs.rmSync(runFile(sb, run.id))
  const shown = sb.json(['proposal', 'show', 'p-20261230-503'])
  assert.equal(shown.verificationStatus.status, 'replay-run-missing')
  assert.equal(shown.wouldMerge, false)
  assert.equal(shown.riskNow, 'high')
  sb.run(['proposal', 'accept', 'p-20261230-503'], { status: 3 })
  const forced = sb.json(['proposal', 'accept', 'p-20261230-503', '--force'])
  assert.equal(forced.applied, true)
  const merged = readJson(proposalFile(sb, 'merged', 'p-20261230-503'))
  assert.ok(merged.overrode.some((entry) => /replay-run-missing/.test(entry)), JSON.stringify(merged.overrode))
})

test('EVIDENCE-005: tampering a run file makes show unverified and accept refuse', (t) => {
  const sb = sandbox(t)
  initProject(sb)
  const row = record(sb, { session: 'tampered-run-s1' })
  const fixture = setupArtifactReplay(sb, { target: 'tampered-run-skill', taskId: 'rt-tampered' })
  const run = runReplay(sb, fixture.taskId)
  propose(sb, skillProposal(sb, {
    id: 'p-20261230-504',
    target: fixture.target,
    body: fixture.body,
    runId: run.id,
    evidence: [evidenceFor(row)],
  }))
  const file = runFile(sb, run.id)
  const tampered = readJson(file)
  // Change a field covered by runDigest without changing the recorded verdict:
  // the run is no longer the one the ledger recorded.
  tampered.tamperedAfterRun = true
  fs.writeFileSync(file, JSON.stringify(tampered))

  const shown = sb.json(['proposal', 'show', 'p-20261230-504'])
  assert.notEqual(shown.verificationStatus.status, 'verified-replay')
  assert.equal(shown.verificationStatus.verified, false)
  assert.equal(shown.riskNow, 'high')
  assert.equal(shown.wouldMerge, false)
  assert.ok(shown.proposal.replay.integrity === 'bad')
  assert.ok(shown.vetoes.some((veto) => /replay-run-integrity-failed/.test(veto.code)), JSON.stringify(shown.vetoes))

  const listed = sb.json(['proposal', 'list'])
  const pending = listed.pending.find((entry) => entry.id === 'p-20261230-504')
  assert.notEqual(pending.verificationStatus.status, 'verified-replay')
  assert.equal(pending.wouldMerge, false)
  sb.run(['proposal', 'accept', 'p-20261230-504'], { status: 3 })
})

test('EVIDENCE-005: a torn run file is unreadable evidence, not a crash', (t) => {
  const sb = sandbox(t)
  initProject(sb)
  const row = record(sb, { session: 'corrupt-run-s1' })
  const fixture = setupArtifactReplay(sb, { target: 'corrupt-run-skill', taskId: 'rt-corrupt' })
  const run = runReplay(sb, fixture.taskId)
  propose(sb, skillProposal(sb, {
    id: 'p-20261230-505',
    target: fixture.target,
    body: fixture.body,
    runId: run.id,
    evidence: [evidenceFor(row)],
  }))
  fs.writeFileSync(runFile(sb, run.id), '{"id": "torn"')

  const shown = sb.json(['proposal', 'show', 'p-20261230-505'])
  assert.equal(shown.replayRunMissing, true)
  assert.equal(shown.verificationStatus.status, 'replay-run-missing')
  assert.equal(shown.verificationStatus.verified, false)
  assert.equal(shown.riskNow, 'high')
  assert.equal(shown.wouldMerge, false)
  const listed = sb.json(['proposal', 'list'])
  const pending = listed.pending.find((entry) => entry.id === 'p-20261230-505')
  assert.equal(pending.replayRunMissing, true)
  sb.run(['proposal', 'accept', 'p-20261230-505'], { status: 3 })
})

test('SPEC-28: replay show/list never report tampered or legacy runs as L2 and expose integrity fields', (t) => {
  const sb = sandbox(t)
  initProject(sb)
  const fixture = setupArtifactReplay(sb, { target: 'projected-run-skill', taskId: 'rt-projected' })
  const run = runReplay(sb, fixture.taskId)
  const original = sb.json(['replay', 'show', run.id])
  assert.equal(original.verification.level, 'L2')
  assert.equal(original.integrity, 'verified')
  assert.equal(original.legacy, false)
  assert.equal(original.runMissing, false)

  // Tamper the run and recompute its self-digest: only the ledger cross-check
  // can catch it, and show/list must agree with the gate (not L2).
  const file = runFile(sb, run.id)
  const tampered = readJson(file)
  tampered.candidateHash = '000000000000'
  tampered.runDigest = replayRunDigest(tampered)
  fs.writeFileSync(file, JSON.stringify(tampered))
  const shownBad = sb.json(['replay', 'show', run.id])
  assert.equal(shownBad.integrity, 'bad')
  assert.equal(shownBad.verification.level, 'unverified')
  assert.match(String(shownBad.integrityReason), /ledger-|mismatch/)
  assert.equal(shownBad.legacy, false)
  const listBad = sb.json(['replay', 'list'])
  const rowBad = listBad.runs.find((entry) => entry.id === run.id)
  assert.equal(rowBad.integrity, 'bad')
  assert.equal(rowBad.verification.level, 'unverified')
  assert.equal(rowBad.verdictInconsistent, false)
  const listText = sb.run(['replay', 'list']).stdout
  assert.match(listText, /integrity=|ledger-/)

  // A run without runDigest is legacy and must not display as L2.
  const legacy = readJson(file)
  delete legacy.runDigest
  fs.writeFileSync(file, JSON.stringify(legacy))
  const shownLegacy = sb.json(['replay', 'show', run.id])
  assert.equal(shownLegacy.integrity, 'legacy')
  assert.equal(shownLegacy.legacy, true)
  assert.equal(shownLegacy.verification.level, 'unverified')
  assert.match(sb.run(['replay', 'list']).stdout, /legacy/)
})
