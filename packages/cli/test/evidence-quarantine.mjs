/**
 * Stage 3: Evidence Independence, Declared vs Derived Confidence & Auto-Merge Quarantine Tests.
 */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import { classify } from '../src/risk.mjs'
import { confidenceOf, confidenceWordOf, evaluateConfidence, independentEvidenceOf } from '../src/lifecycle.mjs'
import { evaluateEvidenceIndependence } from '../src/evidence-trust.mjs'
import { autoMergeMemoryAdds } from '../src/commands-reflect.mjs'
import {
  appendMemory,
  appendQueue,
  initScope,
  layout,
  listProposals,
  readMemory,
  writeBatch,
  writeProposal,
} from '../src/store.mjs'
import { readJsonl } from '../src/util.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const BIN = path.resolve(HERE, '..', 'bin', 'nebis.mjs')

function cleanEnv(home) {
  const env = { ...process.env, HOME: home, USERPROFILE: home }
  delete env.DSH_PROFILE_DIR
  delete env.NEBIS_TEAM_DIR
  delete env.NEBIS_REMOTE_DIR
  return env
}

function makeSandbox(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'nebis-evq-')))
  const home = path.join(root, 'home')
  const project = path.join(root, 'project')
  fs.mkdirSync(home, { recursive: true })
  fs.mkdirSync(path.join(project, '.git'), { recursive: true })
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  initScope('project', { cwd: project, home })
  return { root, home, project, env: cleanEnv(home) }
}

function runCli(args, { cwd, env, input }) {
  return spawnSync(process.execPath, [BIN, ...args], { cwd, env, input, encoding: 'utf8' })
}

test('Evidence independence: duplicate sessions and duplicate taskIds do not inflate confidenceOf()', () => {
  const sameSession = {
    confidence: 'high',
    evidence: [
      { session: 's1', step: 1, signal: 'S2' },
      { session: 's1', step: 2, signal: 'S2' },
      { session: 's1', step: 3, signal: 'S2' },
      { session: 's1', step: 4, signal: 'S2' },
    ],
  }
  const ind = independentEvidenceOf(sameSession)
  assert.equal(ind.independent.length, 1)
  assert.equal(ind.duplicateSessions, 3)

  const conf = confidenceOf(sameSession)
  assert.equal(conf.basis.observations, 1)
  assert.equal(conf.basis.rawObservations, 4)
  assert.equal(confidenceWordOf(sameSession), 'low')

  const evalConf = evaluateConfidence(sameSession)
  assert.equal(evalConf.declared, 'high')
  assert.equal(evalConf.derived, 'low')
  assert.equal(evalConf.overclaimed, true)
  const undeclared = evaluateConfidence({ evidence: [{ session: 's1', step: 1, signal: 'S2' }] })
  assert.equal(undeclared.declared, null)
  assert.equal(undeclared.overclaimed, false)

  const sameTask = {
    confidence: 'medium',
    evidence: [
      { session: 's1', step: 1, signal: 'S2', taskId: 'task-42' },
      { session: 's2', step: 1, signal: 'S2', taskId: 'task-42' },
    ],
  }
  assert.equal(independentEvidenceOf(sameTask).independent.length, 1)
  assert.equal(evaluateEvidenceIndependence(sameTask.evidence).independent, false)
  assert.deepEqual(evaluateEvidenceIndependence(sameTask.evidence).duplicateTasks, ['task-42'])
})

test('classify() escalates duplicate-session evidence and reports declared vs derived confidence', () => {
  const proposal = {
    id: 'p-20261228-101',
    scope: 'memory',
    action: 'add',
    target: 'memory',
    claim: 'Always run pnpm test before pushing',
    confidence: 'high',
    evidence: [
      { session: 's1', step: 1, signal: 'S2' },
      { session: 's1', step: 2, signal: 'S1' },
    ],
  }
  const usage = {
    observedSessions: ['s1'],
    observedSignals: { s1: ['S1', 'S2'] },
    observedSources: { s1: { S1: ['native-hook'], S2: ['native-hook'] } },
  }
  const result = classify(proposal, {}, usage)
  assert.equal(result.risk, 'high')
  assert.ok(result.escalate.some((r) => r.startsWith('evidence-not-independent(')), `expected independence escalation, got ${result.escalate}`)
  assert.equal(result.confidenceAssessment.declared, 'high')
  assert.equal(result.confidenceAssessment.derived, 'low')
  assert.equal(result.confidenceAssessment.overclaimed, true)
})

test('nebis record blocks --source native-hook and --source human at CLI boundary', (t) => {
  const { project, env } = makeSandbox(t)
  const payload = JSON.stringify({
    session: 'spoof-1',
    outcome: 'corrected',
    signals: [{ type: 'S2', name: 'explicit', count: 1, categories: { explicit: 1 } }],
  })
  const rNative = runCli(['--scope', 'project', 'record', '--source', 'native-hook'], { cwd: project, env, input: payload })
  assert.notEqual(rNative.status, 0)
  const rHuman = runCli(['--scope', 'project', 'record', '--source', 'human'], { cwd: project, env, input: payload })
  assert.notEqual(rHuman.status, 0)
})

test('nebis import --draft binds Evidence v2 observationId and proposal show resolves exact record', (t) => {
  const { project, env } = makeSandbox(t)
  const res = runCli(
    ['--scope', 'project', 'import', '--draft', '--write', '--source', 'human', '--json'],
    { cwd: project, env, input: 'Use Node 20 for all builds.' },
  )
  assert.equal(res.status, 0, res.stderr)
  const pending = listProposals('project', 'pending', { cwd: project })
  assert.equal(pending.length, 1)
  assert.match(pending[0].evidence[0].observationId ?? '', /^obs-\d{8}-[0-9a-f]{12}$/)

  const shown = runCli(['--scope', 'project', 'proposal', 'show', pending[0].id, '--json'], { cwd: project, env })
  assert.equal(shown.status, 0, shown.stderr)
  const parsed = JSON.parse(shown.stdout)
  assert.equal(parsed.evidenceProvenance[0].observationId, pending[0].evidence[0].observationId)
  assert.equal(parsed.evidenceProvenance[0].tier, 'user-confirmed')
})

test('Auto-merge quarantines memory adds when conflicts or pending skill changes exist, and fails closed on invalid team policy', (t) => {
  const { project } = makeSandbox(t)
  const ts = new Date().toISOString()
  for (const s of ['s-auto-1', 's-auto-2']) {
    appendQueue('project', {
      id: `obs-20261228-${s.replace(/[^a-z0-9]/g, '').padEnd(12, 'a').slice(0, 12)}`,
      ts,
      session: s,
      tool: 'claude-code',
      source: 'native-hook',
      project,
      outcome: 'corrected',
      signals: [{ type: 'S2', name: 'explicit', count: 1, categories: { explicit: 1 } }],
    }, { cwd: project })
  }
  const batch = { id: 'b-20261228-test01', created: new Date(Date.now() - 5000).toISOString(), records: [] }
  writeBatch('project', batch, { cwd: project })

  // 1. Fail-closed on teamPolicyInvalid even if AUTO_MERGE_MEMORY_ADD === true
  const invalidRes = autoMergeMemoryAdds(
    'project',
    batch,
    { AUTO_MERGE_MEMORY_ADD: true, teamPolicyInvalid: true },
    project,
  )
  assert.equal(invalidRes.enabled, false)

  // 2. Seed an active memory rule: "本项目使用 pnpm"
  appendMemory('project', {
    id: 'm-20261228-001',
    ts,
    scope: 'project',
    status: 'merged',
    kind: 'rule',
    claim: '本项目使用 pnpm',
    project,
    evidence: [{ session: 's-auto-1', step: 1, signal: 'S2' }],
  }, { cwd: project })

  // Candidate memory proposal conflicts with "本项目使用 pnpm"
  const conflictProposal = {
    id: 'p-20261228-201',
    ts,
    scope: 'memory',
    action: 'add',
    target: 'memory',
    kind: 'rule',
    claim: '本项目使用 yarn',
    confidence: 'medium',
    evidence: [
      { session: 's-auto-1', step: 1, signal: 'S2' },
      { session: 's-auto-2', step: 1, signal: 'S2' },
    ],
  }
  writeProposal('project', conflictProposal, { cwd: project })

  const resConflict = autoMergeMemoryAdds('project', batch, { AUTO_MERGE_MEMORY_ADD: true }, project)
  assert.equal(resConflict.merged.length, 0)
  assert.equal(resConflict.skipped.length, 1)
  assert.match(resConflict.skipped[0].reason, /^memory-conflict\(package-manager\)/)

  // Proposal stays in pending/ with structured quarantine metadata and ledger audit row.
  const pendingAfterConflict = listProposals('project', 'pending', { cwd: project }).find((p) => p.id === conflictProposal.id)
  assert.ok(pendingAfterConflict?.quarantine)
  assert.match(pendingAfterConflict.quarantine.reason, /^memory-conflict/)
  const ledger = readJsonl(layout('project', { cwd: project }).ledger)
  assert.equal(ledger.filter((r) => r.event === 'proposal:quarantined' && r.id === conflictProposal.id).length, 1)

  // 3. Pending skill change quarantines otherwise-clean memory add.
  const cleanMemoryProposal = {
    id: 'p-20261228-202',
    ts,
    scope: 'memory',
    action: 'add',
    target: 'memory',
    kind: 'fact',
    claim: 'Always run database migrations in a transaction',
    confidence: 'medium',
    evidence: [
      { session: 's-auto-1', step: 1, signal: 'S2' },
      { session: 's-auto-2', step: 1, signal: 'S2' },
    ],
  }
  writeProposal('project', cleanMemoryProposal, { cwd: project })
  const pendingSkill = {
    id: 'p-20261228-203',
    ts,
    scope: 'skill',
    action: 'add',
    target: 'db-ops',
    claim: 'Add db-ops skill',
    confidence: 'high',
    verification: 'before-after',
    beforeAfter: { before: 'manual', after: 'checked' },
    patch: { before: null, after: '---\nname: db-ops\ndescription: db ops.\n---\n\nCheck migrations.\n' },
    evidence: [{ session: 's-auto-1', step: 1, signal: 'S2' }],
  }
  writeProposal('project', pendingSkill, { cwd: project })

  const resPendingSkill = autoMergeMemoryAdds('project', batch, { AUTO_MERGE_MEMORY_ADD: true }, project)
  assert.equal(resPendingSkill.merged.length, 0)
  const skippedClean = resPendingSkill.skipped.find((s) => s.id === cleanMemoryProposal.id)
  assert.ok(skippedClean)
  assert.match(skippedClean.reason, /^pending-skill-changes\(p-20261228-203\)/)
  const quarantinedClean = listProposals('project', 'pending', { cwd: project }).find((p) => p.id === cleanMemoryProposal.id)
  assert.ok(quarantinedClean?.quarantine)
  assert.equal(readMemory('project', { cwd: project }).filter((m) => m.proposal === cleanMemoryProposal.id).length, 0)

  // 4. With no retained session at all, evidence cannot be verified: the
  // proposal is quarantined rather than silently passing over.
  const empty = makeSandbox(t)
  const emptyBatch = { id: 'b-20261228-test02', created: new Date(Date.now() - 5000).toISOString(), records: [] }
  writeBatch('project', emptyBatch, { cwd: empty.project })
  const noObservedProposal = {
    id: 'p-20261228-204',
    ts: new Date().toISOString(),
    scope: 'memory',
    action: 'add',
    target: 'memory',
    kind: 'fact',
    claim: 'No retained session can vouch for this.',
    confidence: 'medium',
    evidence: [{ session: 'unknown', step: 1, signal: 'S2' }],
  }
  writeProposal('project', noObservedProposal, { cwd: empty.project })
  const resNoObserved = autoMergeMemoryAdds('project', emptyBatch, { AUTO_MERGE_MEMORY_ADD: true }, empty.project, {
    auto: true,
    candidates: [noObservedProposal],
    usage: { observedSessions: [], observedSignals: {}, observedSources: {}, observedRecords: {} },
  })
  assert.equal(resNoObserved.merged.length, 0)
  assert.equal(resNoObserved.skipped[0].reason, 'no-observed-session')
  const quarantinedNoObserved = listProposals('project', 'pending', { cwd: empty.project }).find((p) => p.id === noObservedProposal.id)
  assert.ok(quarantinedNoObserved?.quarantine)
  assert.equal(quarantinedNoObserved.quarantine.reason, 'no-observed-session')
  const emptyLedger = readJsonl(layout('project', { cwd: empty.project }).ledger)
  assert.equal(emptyLedger.filter((r) => r.event === 'proposal:quarantined' && r.id === noObservedProposal.id).length, 1)
})
