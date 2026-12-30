/**
 * SPEC-19 / P1-01: unified knowledge state projection and conversion rules.
 */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import {
  INTERNAL_STATE_MAP,
  KNOWLEDGE_STATES,
  projectCapturedState,
  projectKnowledgeState,
  projectMemoryState,
  projectProposalState,
  projectSkillState,
  projectVerification,
  summarizeKnowledgeStates,
} from '../dist/knowledge-state.js'
import { memoryHash } from '../dist/store.js'
import { sha256 } from '../dist/util.js'

const BIN = fileURLToPath(new URL('../bin/nebis.mjs', import.meta.url))
const TODAY = '2026-12-27'

test('SPEC-19: internal states map to the seven external lifecycle states', () => {
  assert.deepEqual(KNOWLEDGE_STATES, ['Captured', 'Proposed', 'Active', 'Expiring', 'Paused', 'Archived', 'Revoked'])
  assert.equal(projectCapturedState().state, 'Captured')

  // Memory transitions / mappings.
  assert.equal(projectMemoryState({ status: 'proposed' }, { today: TODAY }).state, 'Proposed')
  assert.equal(projectMemoryState({ status: 'merged' }, { today: TODAY }).state, 'Active')
  assert.equal(
    projectMemoryState({ status: 'merged', validUntil: '2026-12-30' }, { today: TODAY, expiryWindowDays: 7 }).state,
    'Expiring',
  )
  assert.equal(
    projectMemoryState({ status: 'merged', validFrom: '2026-12-28' }, { today: TODAY }).state,
    'Paused',
  )
  assert.equal(
    projectMemoryState({ status: 'merged', validUntil: '2026-12-01' }, { today: TODAY }).state,
    'Archived',
  )
  assert.equal(projectMemoryState({ status: 'merged' }, { today: TODAY, policyAction: 'pause' }).state, 'Paused')
  assert.equal(projectMemoryState({ status: 'merged' }, { today: TODAY, policyAction: 'demote' }).state, 'Active')
  assert.equal(projectMemoryState({ status: 'retired' }, { today: TODAY }).state, 'Archived')
  assert.equal(projectMemoryState({ status: 'superseded' }, { today: TODAY }).state, 'Archived')
  assert.equal(projectMemoryState({ status: 'rolled_back' }, { today: TODAY }).state, 'Revoked')

  // Proposal buckets.
  assert.equal(projectProposalState({ status: 'proposed' }, { bucket: 'pending' }).state, 'Proposed')
  assert.equal(projectProposalState({}, { bucket: 'pending' }).state, 'Proposed')
  assert.equal(projectProposalState({}, { bucket: 'merged' }).state, 'Active')
  assert.equal(projectProposalState({}, { bucket: 'rejected' }).state, 'Archived')
  assert.equal(projectProposalState({}, { bucket: 'rolled_back' }).state, 'Revoked')

  // Skills and historical versions.
  assert.equal(projectSkillState({ status: 'active' }).state, 'Active')
  assert.equal(projectSkillState({ status: 'published' }).state, 'Active')
  assert.equal(projectSkillState({ status: 'deprecated' }).state, 'Archived')
  assert.equal(projectSkillState({ status: 'revoked' }).state, 'Revoked')
  assert.equal(projectSkillState({ status: 'proposed' }).state, 'Proposed')
  assert.equal(projectSkillState({ status: 'active' }, { current: false }).state, 'Archived')
  assert.equal(projectSkillState({ status: 'active' }, { policyAction: 'pause' }).state, 'Paused')

  // Map table and summary helper cover every external state.
  assert.equal(INTERNAL_STATE_MAP.memory.merged_expiring, 'Expiring')
  assert.equal(INTERNAL_STATE_MAP.proposal.rolled_back, 'Revoked')
  assert.equal(INTERNAL_STATE_MAP.skill.historical, 'Archived')
  const counts = summarizeKnowledgeStates([
    projectCapturedState(),
    projectProposalState({}, { bucket: 'pending' }),
    projectMemoryState({ status: 'merged' }, { today: TODAY }),
    projectMemoryState({ status: 'merged', validUntil: '2026-12-29' }, { today: TODAY }),
    projectMemoryState({ status: 'merged' }, { today: TODAY, policyAction: 'pause' }),
    projectMemoryState({ status: 'retired' }, { today: TODAY }),
    projectMemoryState({ status: 'rolled_back' }, { today: TODAY }),
  ])
  assert.deepEqual(counts, { Captured: 1, Proposed: 1, Active: 1, Expiring: 1, Paused: 1, Archived: 1, Revoked: 1 })
})

test('SPEC-19: verification is orthogonal to lifecycle state', () => {
  assert.deepEqual(projectVerification({ status: 'unverified-before-after', level: 'structural', verified: false }), {
    level: 'L1', verified: false, status: 'unverified-before-after', label: 'unverified-before-after',
  })
  assert.equal(projectVerification({ status: 'verified-replay', level: 'behavioral', verified: true }).level, 'L2')
  assert.equal(projectVerification({ status: 'verified-effect', level: 'effect', verified: true }).level, 'L3')
  assert.equal(projectVerification({ status: 'not-applicable', level: 'not-applicable', verified: true }).level, 'not-applicable')
  assert.equal(projectVerification(null).level, 'unverified')

  const withEvidence = projectVerification({
    status: 'unverified-before-after',
    level: 'structural',
    verified: false,
    boundary: 'L1 structural material only; not behavioral or effect proof',
    evidence: { kind: 'before-after', distinct: true },
  })
  assert.equal(withEvidence.level, 'L1')
  assert.equal(withEvidence.evidence.kind, 'before-after')
  assert.match(withEvidence.boundary, /not behavioral or effect proof/)
  assert.equal(projectVerification({ status: 'verified-replay', verificationLevel: 'L2', verified: true }).level, 'L2')

  const active = projectKnowledgeState('memory', { status: 'merged' }, {
    today: TODAY,
    verification: {
      status: 'verified-replay',
      level: 'behavioral',
      verified: true,
      label: 'verified (scripted replay)',
      evidence: { kind: 'replay', runId: 'r-ok', taskId: 'rt-ok' },
    },
  })
  assert.equal(active.state, 'Active')
  assert.equal(active.verification.level, 'L2')
  assert.equal(active.verification.verified, true)
  assert.equal(active.verification.evidence.kind, 'replay')
  assert.equal(active.verification.evidence.runId, 'r-ok')
  assert.equal(active['internal'].status, 'merged')

  const archived = projectKnowledgeState('memory', { status: 'retired' }, {
    today: TODAY,
    verification: { status: 'verified-replay', level: 'behavioral', verified: true },
  })
  assert.equal(archived.state, 'Archived')
  assert.equal(archived.verification.level, 'L2')
  assert.equal(archived.verification.verified, true)

  const activeUnverified = projectKnowledgeState('memory', { status: 'merged' }, { today: TODAY })
  assert.equal(activeUnverified.state, 'Active')
  assert.equal(activeUnverified.verification.level, 'unverified')
})

test('SPEC-19: CLI status/recall/knowledge/ui share the same projection and do not rewrite storage', (t) => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'nebis-knowledge-state-')))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const home = path.join(root, 'home')
  const project = path.join(root, 'project')
  fs.mkdirSync(home, { recursive: true })
  fs.mkdirSync(path.join(project, '.git'), { recursive: true })
  const env = { ...process.env, HOME: home, USERPROFILE: home }
  for (const key of Object.keys(env)) if (/^NEBIS_/.test(key)) delete env[key]
  for (const key of ['DSH_PROFILE_DIR', 'NEBIS_TEAM_DIR', 'NEBIS_REMOTE_DIR', 'NEBIS_REMOTE_PROVIDER']) delete env[key]
  const run = (args, opts = {}) =>
    spawnSync(process.execPath, [BIN, ...args], {
      cwd: opts.cwd ?? project,
      env,
      encoding: 'utf8',
      timeout: 30000,
    })
  const json = (args) => {
    const result = run([...args, '--json'])
    assert.equal(result.status, 0, result.stderr || result.stdout)
    return JSON.parse(result.stdout)
  }
  assert.equal(run(['init', '--scope', 'project', '--json']).status, 0)
  const store = path.join(project, '.nebis')
  const soon = new Date(Date.now() + 2 * 86400000).toISOString().slice(0, 10)
  const ts = '2026-12-20T00:00:00.000Z'
  const rows = [
    { id: 'm-active', ts, status: 'merged', claim: 'stateproj active rule' },
    { id: 'm-expiring', ts, status: 'merged', claim: 'stateproj expiring rule', validUntil: soon },
    { id: 'm-expired', ts, status: 'merged', claim: 'stateproj expired rule', validUntil: '2020-01-01' },
    { id: 'm-retired', ts, status: 'retired', claim: 'stateproj retired rule' },
    { id: 'm-superseded', ts, status: 'superseded', claim: 'stateproj superseded rule' },
    { id: 'm-rolled', ts, status: 'rolled_back', claim: 'stateproj rolled rule' },
    { id: 'm-scheduled', ts, status: 'merged', claim: 'stateproj scheduled rule', validFrom: '2099-01-01' },
  ]
  const memoryFile = path.join(store, 'memory.jsonl')
  const memoryBefore = rows.map((row) => JSON.stringify(row)).join('\n') + '\n'
  fs.writeFileSync(memoryFile, memoryBefore)
  const skillDir = path.join(store, 'skills', 'stateproj-skill')
  fs.mkdirSync(skillDir, { recursive: true })
  fs.writeFileSync(path.join(skillDir, 'SKILL.md'), '---\nname: stateproj-skill\ndescription: stateproj skill for projection checks\n---\nBody.\n')
  fs.writeFileSync(
    path.join(store, 'proposals', 'pending', 'p-20261227-001.json'),
    JSON.stringify({ id: 'p-20261227-001', scope: 'memory', action: 'add', target: 'memory.jsonl', claim: 'stateproj pending rule', evidence: [{ session: 's', step: 1, signal: 'S1' }] }),
  )
  // SPEC-24: an observed evidence entry is L1 only while its observation is
  // still retained; give the pending proposal a real queue row to resolve.
  fs.mkdirSync(path.join(store, 'queue'), { recursive: true })
  fs.writeFileSync(
    path.join(store, 'queue', '2026-12-20.jsonl'),
    JSON.stringify({
      id: 'obs-20261220-aaaaaaaaaaaa',
      ts,
      session: 's',
      source: 'plugin',
      project: path.basename(project),
      cwd: project,
      signals: [{ type: 'S1', name: 'build', count: 1 }],
    }) + '\n',
  )

  const status = json(['status'])
  const projectRow = status.scopes.find((row) => row.scope === 'project')
  assert.deepEqual(projectRow.knowledgeStates, {
    Captured: 0,
    Proposed: 1,
    Active: 2,
    Expiring: 1,
    Paused: 1,
    Archived: 3,
    Revoked: 1,
  })
  // Existing fields stay intact.
  assert.equal(projectRow.memoryLifecycle.active, 2)

  const recall = json(['recall', 'stateproj', '--limit', '10'])
  const hitsByState = Object.fromEntries(recall.hits.map((hit) => [hit.details.lifecycle.projectedState, hit]))
  assert.ok(hitsByState.Active, JSON.stringify(recall.hits.map((hit) => [hit.id, hit.details.lifecycle])))
  assert.ok(hitsByState.Expiring, JSON.stringify(recall.hits.map((hit) => [hit.id, hit.details.lifecycle])))
  assert.equal(hitsByState.Active.details.lifecycle.state, 'active')
  assert.equal(hitsByState.Expiring.details.lifecycle.expiringSoon, true)

  const preview = json(['recall', '--preview', 'stateproj active'])
  const activeSelected = preview.selected.find((item) => item.id === 'm-active')
  assert.ok(activeSelected, JSON.stringify(preview.selected.map((item) => item.id)))
  assert.equal(activeSelected.details.lifecycle.projectedState, 'Active')

  const knowledge = json(['knowledge', '--days', '30'])
  const activeVersion = knowledge.versions.find((v) => v.knowledgeId.startsWith('memory:m-active@'))
  const expiringVersion = knowledge.versions.find((v) => v.knowledgeId.startsWith('memory:m-expiring@'))
  const expiredVersion = knowledge.versions.find((v) => v.knowledgeId.startsWith('memory:m-expired@'))
  assert.equal(activeVersion.knowledgeState.state, 'Active')
  assert.equal(expiringVersion.knowledgeState.state, 'Expiring')
  assert.equal(expiredVersion.knowledgeState.state, 'Archived')
  assert.equal(expiringVersion.knowledgeState.reason, 'expiring-soon')

  const ui = json(['ui'])
  const activeAsset = ui.assets.find((asset) => asset.id === 'm-active')
  const expiringAsset = ui.assets.find((asset) => asset.id === 'm-expiring')
  const skillAsset = ui.assets.find((asset) => asset.id === 'skill:stateproj-skill')
  const pending = ui.pending.find((item) => item.id === 'p-20261227-001')
  assert.equal(activeAsset.knowledgeState.state, 'Active')
  assert.equal(expiringAsset.knowledgeState.state, 'Expiring')
  assert.equal(skillAsset.knowledgeState.state, 'Active')
  assert.equal(pending.knowledgeState.state, 'Proposed')
  assert.equal(pending.knowledgeState.verification.level, 'L1')
  assert.equal(activeAsset.knowledgeState.state, hitsByState.Active.details.lifecycle.projectedState)
  assert.equal(expiringAsset.knowledgeState.state, hitsByState.Expiring.details.lifecycle.projectedState)

  // The projection is read-only: none of these commands rewrite memory.jsonl enums.
  assert.equal(fs.readFileSync(memoryFile, 'utf8'), memoryBefore)

  // Offline asset page renders the projected state and verification as text.
  const html = run(['ui', '--html'])
  assert.equal(html.status, 0, html.stderr)
  assert.match(html.stdout, /nebis-data/)
})

test('SPEC-19: governance pause is projected consistently across status/recall/knowledge/ui', (t) => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'nebis-knowledge-paused-')))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const home = path.join(root, 'home')
  const project = path.join(root, 'project')
  fs.mkdirSync(home, { recursive: true })
  fs.mkdirSync(path.join(project, '.git'), { recursive: true })
  const env = { ...process.env, HOME: home, USERPROFILE: home }
  for (const key of Object.keys(env)) if (/^NEBIS_/.test(key)) delete env[key]
  for (const key of ['DSH_PROFILE_DIR', 'NEBIS_TEAM_DIR', 'NEBIS_REMOTE_DIR', 'NEBIS_REMOTE_PROVIDER']) delete env[key]
  const run = (args) =>
    spawnSync(process.execPath, [BIN, ...args], { cwd: project, env, encoding: 'utf8', timeout: 30000 })
  const json = (args) => {
    const result = run([...args, '--json'])
    assert.equal(result.status, 0, result.stderr || result.stdout)
    return JSON.parse(result.stdout)
  }
  assert.equal(run(['init', '--scope', 'project', '--json']).status, 0)
  const store = path.join(project, '.nebis')
  const row = { id: 'm-paused', ts: '2026-12-20T00:00:00.000Z', status: 'merged', claim: 'pauseproj governed memory rule' }
  fs.writeFileSync(path.join(store, 'memory.jsonl'), `${JSON.stringify(row)}\n`)
  const skillDir = path.join(store, 'skills', 'pauseproj-skill')
  fs.mkdirSync(skillDir, { recursive: true })
  const skillText = '---\nname: pauseproj-skill\ndescription: pauseproj governed skill\n---\nBody.\n'
  fs.writeFileSync(path.join(skillDir, 'SKILL.md'), skillText)
  const memoryId = `memory:${row.id}@${memoryHash(row)}`
  const skillId = `skill:pauseproj-skill@${sha256(skillText).slice(0, 12)}`

  const governArgs = [
    'knowledge', 'govern', '--scope', 'project', '--action', 'pause',
    '--id', memoryId, '--id', skillId, '--reason', 'temporary pause', '--json',
  ]
  const preview = json(governArgs)
  assert.equal(preview.written, false)
  const applied = json([...governArgs, '--write', '--review-token', preview.reviewToken])
  assert.equal(applied.written, true)
  assert.equal(JSON.parse(fs.readFileSync(path.join(store, 'memory.jsonl'), 'utf8').trim()).status, 'merged')

  const status = json(['status'])
  const projectRow = status.scopes.find((item) => item.scope === 'project')
  assert.deepEqual(projectRow.knowledgeStates, {
    Captured: 0, Proposed: 0, Active: 0, Expiring: 0, Paused: 2, Archived: 0, Revoked: 0,
  })

  const recall = json(['recall', 'pauseproj', '--limit', '10'])
  const pausedIds = new Set([memoryId, skillId])
  const found = recall.hits.filter((hit) => pausedIds.has(hit.knowledgeId))
  assert.equal(found.length, 2, JSON.stringify(recall.hits.map((hit) => hit.knowledgeId)))
  for (const hit of found) assert.equal(hit.details.lifecycle.projectedState, 'Paused')

  const knowledge = json(['knowledge', '--days', '30'])
  for (const id of pausedIds) {
    const version = knowledge.versions.find((item) => item.knowledgeId === id)
    assert.ok(version, `missing knowledge version ${id}`)
    assert.equal(version.knowledgeState.state, 'Paused')
  }

  const ui = json(['ui'])
  for (const id of ['m-paused', 'skill:pauseproj-skill']) {
    const asset = ui.assets.find((item) => item.id === id)
    assert.ok(asset, `missing ui asset ${id}`)
    assert.equal(asset.knowledgeState.state, 'Paused')
  }
})
