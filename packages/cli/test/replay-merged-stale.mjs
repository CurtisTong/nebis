/**
 * SPEC-24 EVIDENCE-002 / REPLAY-009: replacing a merged skill body invalidates
 * its stored L2 proof; the live view and knowledge agree, and restoring the
 * body makes the proof apply again.
 */
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'

import {
  evidenceFor,
  initProject,
  propose,
  readJson,
  record,
  runReplay,
  sandbox,
  setupArtifactReplay,
  skillProposal,
  storeRoot,
  writeJson,
} from './spec24-helpers.mjs'

function hash12(text) {
  return crypto.createHash('sha256').update(text).digest('hex').slice(0, 12)
}

test('EVIDENCE-002: replacing SKILL.md makes the merged proposal superseded and knowledge unverified', (t) => {
  const sb = sandbox(t)
  initProject(sb)
  const row = record(sb, { session: 'stale-s1' })
  const fixture = setupArtifactReplay(sb, { target: 'stale-skill', taskId: 'rt-stale' })
  const run = runReplay(sb, fixture.taskId)
  propose(sb, skillProposal(sb, {
    id: 'p-20261230-601',
    target: fixture.target,
    body: fixture.body,
    runId: run.id,
    evidence: [evidenceFor(row)],
  }))
  assert.equal(sb.json(['proposal', 'accept', 'p-20261230-601']).applied, true)

  const liveBefore = sb.json(['proposal', 'show', 'p-20261230-601'])
  assert.equal(liveBefore.verificationStatus.status, 'verified-replay')
  assert.equal(liveBefore.verificationStatus.verified, true)
  assert.equal(liveBefore.liveState, 'live')
  assert.equal(liveBefore.superseded, false)
  assert.equal(liveBefore.proposal.replay.stale, false)

  const skillFile = path.join(storeRoot(sb), 'skills', fixture.target, 'SKILL.md')
  const original = fs.readFileSync(skillFile, 'utf8')
  const replaced = original.replace('pass', 'changed after merge')
  assert.notEqual(hash12(replaced), hash12(original))
  fs.writeFileSync(skillFile, replaced)

  const shown = sb.json(['proposal', 'show', 'p-20261230-601'])
  assert.equal(shown.liveState, 'replaced')
  assert.equal(shown.superseded, true)
  assert.equal(shown.liveHash, hash12(replaced))
  assert.equal(shown.verificationStatus.status, 'superseded')
  assert.equal(shown.verificationStatus.verified, false)
  assert.equal(shown.verificationStatus.verificationLevel, 'unverified')
  assert.equal(shown.proposal.replay.stale, true)
  assert.equal(shown.knowledgeState.verification.level, 'unverified')

  const listed = sb.json(['proposal', 'list'])
  const merged = listed.merged.find((entry) => entry.id === 'p-20261230-601')
  assert.equal(merged.liveState, 'replaced')
  assert.equal(merged.superseded, true)
  assert.equal(merged.verificationStatus.status, 'superseded')
  assert.equal(merged.knowledgeState.verification.verified, false)

  const knowledge = sb.json(['knowledge', '--days', '30'])
  const current = knowledge.versions.find((entry) => entry.knowledgeId === `skill:${fixture.target}@${hash12(replaced)}`)
  assert.ok(current, `no knowledge version for replaced skill: ${knowledge.versions.map((v) => v.knowledgeId).join(', ')}`)
  assert.equal(current.knowledgeState.verification.level, 'unverified')
  assert.equal(current.knowledgeState.verification.verified, false)

  // Putting the original body back makes the run apply to the live body again.
  fs.writeFileSync(skillFile, original)
  const restored = sb.json(['proposal', 'show', 'p-20261230-601'])
  assert.equal(restored.liveState, 'live')
  assert.equal(restored.superseded, false)
  assert.equal(restored.verificationStatus.status, 'verified-replay')
  assert.equal(restored.verificationStatus.verified, true)
  assert.equal(restored.proposal.replay.stale, false)
})

test('EVIDENCE-002: editing the replay card or evaluator invalidates the merged proof', (t) => {
  const sb = sandbox(t)
  initProject(sb)
  const row = record(sb, { session: 'stale-card-s1' })
  const fixture = setupArtifactReplay(sb, { target: 'card-stale-skill', taskId: 'rt-card-stale' })
  const run = runReplay(sb, fixture.taskId)
  propose(sb, skillProposal(sb, {
    id: 'p-20261230-602',
    target: fixture.target,
    body: fixture.body,
    runId: run.id,
    evidence: [evidenceFor(row)],
  }))
  assert.equal(sb.json(['proposal', 'accept', 'p-20261230-602']).applied, true)
  assert.equal(sb.json(['proposal', 'show', 'p-20261230-602']).verificationStatus.status, 'verified-replay')

  const taskFile = path.join(storeRoot(sb), 'replay', 'tasks', `${fixture.taskId}.json`)
  const originalTask = readJson(taskFile)
  writeJson(taskFile, { ...originalTask, runs: 5 })
  const cardChanged = sb.json(['proposal', 'show', 'p-20261230-602'])
  assert.equal(cardChanged.proposal.replay.taskChanged, true)
  assert.notEqual(cardChanged.verificationStatus.status, 'verified-replay')
  assert.equal(cardChanged.verificationStatus.verified, false)
  assert.equal(cardChanged.liveState, 'live')
  writeJson(taskFile, originalTask)
  assert.equal(sb.json(['proposal', 'show', 'p-20261230-602']).verificationStatus.status, 'verified-replay')

  // Changing the evaluator script changes the evaluator hash bound in the run.
  const evaluator = path.join(sb.project, 'check.cjs')
  const originalEvaluator = fs.readFileSync(evaluator, 'utf8')
  fs.writeFileSync(evaluator, originalEvaluator + '\n// changed after the run\n')
  const evaluatorChanged = sb.json(['proposal', 'show', 'p-20261230-602'])
  assert.equal(evaluatorChanged.proposal.replay.contractChanged, true)
  assert.notEqual(evaluatorChanged.verificationStatus.status, 'verified-replay')
  assert.equal(evaluatorChanged.verificationStatus.verified, false)
  fs.writeFileSync(evaluator, originalEvaluator)
  assert.equal(sb.json(['proposal', 'show', 'p-20261230-602']).verificationStatus.status, 'verified-replay')
})
