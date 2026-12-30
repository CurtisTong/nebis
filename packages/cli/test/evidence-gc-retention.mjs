/**
 * SPEC-24 EVIDENCE-001: evidence snapshots survive retention, GC is explainable,
 * and a deleted observation is shown as missing rather than "never observed".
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
  queueRows,
  readJson,
  record,
  sandbox,
  storeRoot,
  writeJson,
} from './spec24-helpers.mjs'

function ageQueueDay(sb, fromDate, toDate) {
  const dir = path.join(storeRoot(sb), 'queue')
  const from = path.join(dir, `${fromDate}.jsonl`)
  const to = path.join(dir, `${toDate}.jsonl`)
  fs.renameSync(from, to)
  const past = new Date('2020-01-01T00:00:00.000Z')
  fs.utimesSync(to, past, past)
}

test('EVIDENCE-001: GC pins the queue day a pending proposal still cites', (t) => {
  const sb = sandbox(t)
  initProject(sb, { QUEUE_RETENTION_DAYS: 1 })
  const row = record(sb, { session: 'gc-pending-s1' })
  const today = new Date().toISOString().slice(0, 10)
  ageQueueDay(sb, today, '2020-01-01')

  const proposed = propose(sb, memoryProposal(sb, {
    id: 'p-20261230-101',
    claim: 'Pin pending evidence through GC.',
    evidence: [evidenceFor(row)],
  }))
  assert.equal(proposed.risk, 'low')
  assert.equal(proposed.evidenceStatus, 'complete')
  assert.match(proposed.evidenceDigest, /^[a-f0-9]{64}$/)
  assert.equal(proposed.evidenceSnapshot.length, 1)
  assert.equal(proposed.evidenceSnapshot[0].queueDay, '2020-01-01')
  assert.equal(proposed.evidenceSnapshot[0].storeScope, 'project')
  assert.match(proposed.evidenceSnapshot[0].recordDigest, /^[a-f0-9]{64}$/)

  const dry = sb.json(['gc'])
  assert.equal(dry.pinned.queueDays.includes('2020-01-01'), true, JSON.stringify(dry.pinned))
  assert.equal(dry.plans.queue.some((file) => file.includes('2020-01-01')), false, JSON.stringify(dry.plans.queue))
  sb.json(['gc', '--write'])
  assert.equal(fs.existsSync(path.join(storeRoot(sb), 'queue', '2020-01-01.jsonl')), true)

  const shown = sb.json(['proposal', 'show', 'p-20261230-101'])
  assert.equal(shown.evidenceStatus, 'complete')
  assert.equal(shown.verificationStatus.status, 'unverified-evidence-only')
  assert.equal(shown.verificationStatus.level, 'structural')
  assert.equal(shown.verificationStatus.verified, false)
  // Accept still sees the pinned observation.
  const accepted = sb.json(['proposal', 'accept', 'p-20261230-101'])
  assert.equal(accepted.applied, true)
})

test('EVIDENCE-001: GC prunes a merged proposal queue day with a ledger event and evidenceStatus', (t) => {
  const sb = sandbox(t)
  initProject(sb, { QUEUE_RETENTION_DAYS: 1 })
  const row = record(sb, { session: 'gc-merged-s1' })
  const today = new Date().toISOString().slice(0, 10)
  ageQueueDay(sb, today, '2020-01-01')

  const proposed = propose(sb, memoryProposal(sb, {
    id: 'p-20261230-102',
    claim: 'Merged evidence can be pruned by retention.',
    evidence: [evidenceFor(row)],
  }))
  const accepted = sb.json(['proposal', 'accept', 'p-20261230-102'])
  assert.equal(accepted.applied, true)

  const gc = sb.json(['gc', '--write'])
  assert.equal(gc.plans.queue.some((file) => file.includes('2020-01-01')), true)
  assert.equal(fs.existsSync(path.join(storeRoot(sb), 'queue', '2020-01-01.jsonl')), false)

  const events = ledgerRows(sb).filter((event) => event.event === 'gc:queue-pruned')
  assert.equal(events.length, 1, JSON.stringify(events))
  assert.equal(events[0].date, '2020-01-01')
  assert.equal(events[0].count, 1)
  assert.equal(events[0].retentionDays, 1)
  assert.ok(Array.isArray(events[0].observationDigests) && events[0].observationDigests.length === 1)

  const statsFile = path.join(storeRoot(sb), 'stats', 'daily.jsonl')
  const stats = fs.readFileSync(statsFile, 'utf8').trim().split('\n').map(JSON.parse)
  const queueDay = stats.find((entry) => entry.kind === 'queue-day' && entry.date === '2020-01-01')
  assert.ok(queueDay, JSON.stringify(stats))
  assert.ok(Array.isArray(queueDay.observationDigests) && queueDay.observationDigests.length === 1)

  // Snapshot survives, and every view says the evidence was pruned by retention.
  const stored = readJson(proposalFile(sb, 'merged', 'p-20261230-102'))
  assert.equal(stored.evidenceSnapshot.length, 1)
  assert.equal(stored.evidenceSnapshot[0].queueDay, '2020-01-01')
  assert.match(stored.evidenceDigest, /^[a-f0-9]{64}$/)

  const shown = sb.json(['proposal', 'show', 'p-20261230-102'])
  assert.equal(shown.evidenceStatus, 'pruned-by-retention')
  assert.equal(shown.evidenceIncomplete, true)
  assert.notEqual(shown.verificationStatus.status, 'unverified-evidence-only')
  assert.notEqual(shown.verificationStatus.verificationLevel, 'L1')
  assert.equal(shown.verificationStatus.verified, false)
  assert.equal(shown.knowledgeState.verification.level, 'unverified')
  assert.equal(shown.knowledgeState.evidenceStatus, 'pruned-by-retention')
  assert.equal(shown.proposal.evidenceSnapshot.length, 1)

  const listed = sb.json(['proposal', 'list'])
  const merged = listed.merged.find((row) => row.id === 'p-20261230-102')
  assert.equal(merged.evidenceStatus, 'pruned-by-retention')
  assert.equal(merged.evidenceIncomplete, true)
  assert.equal(merged.knowledgeState.verification.level, 'unverified')
  assert.equal(merged.knowledgeState.evidenceStatus, 'pruned-by-retention')

  const knowledge = sb.json(['knowledge', '--days', '30'])
  const memoryId = stored.memoryId
  const version = knowledge.versions.find((entry) => entry.knowledgeId.startsWith(`memory:${memoryId}@`))
  assert.ok(version, `no knowledge version for ${memoryId}: ${knowledge.versions.map((v) => v.knowledgeId).join(', ')}`)
  assert.equal(version.knowledgeState.verification.level, 'unverified')
  assert.equal(version.knowledgeState.evidenceStatus, 'pruned-by-retention')

  const audit = sb.json(['audit'])
  assert.equal(audit.proposalIntegrity.mismatched.includes('p-20261230-102'), false)
  assert.equal(audit.proposalIntegrity.evidenceMismatched.includes('p-20261230-102'), false)
})

test('EVIDENCE-001: a user pending proposal pins the project queue day it cites', (t) => {
  const sb = sandbox(t)
  initProject(sb, { QUEUE_RETENTION_DAYS: 1 })
  const row = record(sb, { session: 'gc-cross-s1' })
  const today = new Date().toISOString().slice(0, 10)
  ageQueueDay(sb, today, '2020-01-01')
  sb.run(['init', '--scope', 'user', '--json'])
  const file = path.join(sb.project, 'cross-user-proposal.json')
  writeJson(file, memoryProposal(sb, {
    id: 'p-20261230-109',
    claim: 'A user-scope proposal cites a project observation.',
    evidence: [evidenceFor(row)],
  }))
  const proposed = sb.json(['propose', '--file', file, '--scope', 'user'])
  assert.equal(proposed.storeScope, 'user')
  assert.equal(proposed.risk, 'low', JSON.stringify(proposed.escalate))

  const dry = sb.json(['gc', '--scope', 'project'])
  assert.equal(dry.pinned.queueDays.includes('2020-01-01'), true, JSON.stringify(dry.pinned))
  sb.json(['gc', '--write', '--scope', 'project'])
  assert.equal(fs.existsSync(path.join(storeRoot(sb), 'queue', '2020-01-01.jsonl')), true)
})

test('EVIDENCE-001/006: deleting a cited observation is shown as missing and accept refuses', (t) => {
  const sb = sandbox(t)
  initProject(sb)
  const cited = record(sb, { session: 'gc-delete-s1' })
  record(sb, { session: 'gc-delete-s2' })
  const proposed = propose(sb, memoryProposal(sb, {
    id: 'p-20261230-103',
    claim: 'A cited observation disappears from the queue.',
    evidence: [evidenceFor(cited)],
  }))
  assert.equal(proposed.risk, 'low')

  // Remove only the cited row; the queue still holds another session's row, so
  // the right answer is "this observation is missing", not "never observed".
  const queueDir = path.join(storeRoot(sb), 'queue')
  for (const name of fs.readdirSync(queueDir).filter((file) => file.endsWith('.jsonl'))) {
    const file = path.join(queueDir, name)
    const rows = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map(JSON.parse)
    const kept = rows.filter((row) => row.id !== cited.id)
    fs.writeFileSync(file, kept.map((row) => JSON.stringify(row)).join('\n') + (kept.length ? '\n' : ''))
  }
  assert.equal(queueRows(sb).some((row) => row.id === cited.id), false)

  const shown = sb.json(['proposal', 'show', 'p-20261230-103'])
  assert.equal(shown.evidenceStatus, 'missing')
  assert.equal(shown.evidenceIncomplete, true)
  assert.equal(shown.riskNow, 'high')
  assert.equal(shown.riskAtPropose, 'low')
  assert.equal(shown.wouldMerge, false)
  assert.ok(shown.vetoes.some((veto) => veto.code === 'evidence-observation-missing'), JSON.stringify(shown.vetoes))
  assert.equal(shown.verificationStatus.level, 'unverified')
  assert.equal(shown.evidenceProvenance[0].observed, 0)
  assert.equal(shown.evidenceProvenance[0].reason, 'missing')
  const text = sb.run(['proposal', 'show', 'p-20261230-103']).stdout
  assert.match(text, /evidence status: missing/)
  assert.doesNotMatch(text, /never observed/)

  const listed = sb.json(['proposal', 'list'])
  const pending = listed.pending.find((row) => row.id === 'p-20261230-103')
  assert.equal(pending.evidenceStatus, 'missing')
  assert.equal(pending.evidenceIncomplete, true)
  assert.equal(pending.riskNow, 'high')
  assert.ok(pending.vetoes.some((veto) => veto.code === 'evidence-observation-missing'))

  const explain = sb.json(['explain', 'p-20261230-103'])
  assert.equal(explain.verdict, 'refused')
  assert.equal(explain.veto.code, 'evidence-observation-missing')
  sb.run(['proposal', 'accept', 'p-20261230-103'], { status: 3 })
  // --force records the override in both the proposal and the ledger.
  const forced = sb.json(['proposal', 'accept', 'p-20261230-103', '--force'])
  assert.equal(forced.applied, true)
  assert.equal(forced.risk, 'high')
  const merged = readJson(proposalFile(sb, 'merged', 'p-20261230-103'))
  assert.equal(merged.forced, true)
  assert.ok(merged.overrode.some((entry) => /evidence-observation-missing/.test(entry)), JSON.stringify(merged.overrode))
  const mergedEvent = ledgerRows(sb).filter((event) => event.event === 'proposal:merged' && event.id === 'p-20261230-103').at(-1)
  assert.equal(mergedEvent.forced, true)
  assert.ok(Array.isArray(mergedEvent.overrode) && mergedEvent.overrode.some((entry) => /evidence-observation-missing/.test(entry)))
  assert.equal(mergedEvent.evidenceStatusAtPropose, undefined)
  assert.equal(mergedEvent.evidenceDigest, merged.acceptedEvidenceDigest)
  assert.equal(mergedEvent.evidenceStatusAtAccept, 'missing')
  assert.equal(mergedEvent.forced, true)
})
