/**
 * Stage 6: GC Transaction/Rollback Protection & Backup Safe/Exact Restore Consistency Tests.
 */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import { applyGc, planGc } from '../src/gc.mjs'
import {
  StoreRecoveryError,
  appendProposalMemory,
  beginStoreTx,
  initScope,
  layout,
  moveProposal,
  skillVersions,
  writeProposal,
  writeSkill,
} from '../src/store.mjs'
import { ValidationError } from '../src/validate.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const BIN = path.resolve(HERE, '..', 'bin', 'nebis.mjs')

function cleanEnv(home) {
  const env = { ...process.env, HOME: home, USERPROFILE: home }
  delete env.DSH_PROFILE_DIR
  delete env.NEBIS_TEAM_DIR
  delete env.NEBIS_REMOTE_DIR
  return env
}

function runCli(args, { cwd, env }) {
  return spawnSync(process.execPath, [BIN, ...args], { cwd, env, encoding: 'utf8' })
}

function makeSandbox(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'nebis-s6-')))
  const home = path.join(root, 'home')
  const project = path.join(root, 'project')
  fs.mkdirSync(home, { recursive: true })
  fs.mkdirSync(path.join(project, '.git'), { recursive: true })
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  initScope('project', { cwd: project, home })
  return { root, home, project, env: cleanEnv(home), paths: layout('project', { cwd: project, home }) }
}

test('GC protection: applyGc refuses pending tx directly, pins rollback versions, and fails closed on torn ledger before deleting batches', (t) => {
  const { project, paths } = makeSandbox(t)

  // 1. Seed skill versions including a rollback:<id> write, then tighten VERSION_RETENTION=1.
  const v1 = '---\nname: gc-skill\ndescription: v1.\n---\n\nV1.\n'
  const v2 = '---\nname: gc-skill\ndescription: v2.\n---\n\nV2.\n'
  const v3 = '---\nname: gc-skill\ndescription: v3.\n---\n\nV3.\n'
  const w1 = writeSkill('project', 'gc-skill', v1, { reason: 'seed-v1' }, { cwd: project })
  const w2 = writeSkill('project', 'gc-skill', v2, { reason: 'rollback:p-20261228-901' }, { cwd: project })
  writeSkill('project', 'gc-skill', v3, { reason: 'seed-v3' }, { cwd: project })
  const rollbackPinnedHash = w2.before // v1 hash referenced by rollback:p-20261228-901
  assert.equal(rollbackPinnedHash, w1.after)

  const plan = planGc('project', { config: { VERSION_RETENTION: 1 }, cwd: project })
  const plannedDeletes = (plan.plans.versions ?? []).map((f) => path.basename(f, '.md'))
  assert.ok(!plannedDeletes.includes(rollbackPinnedHash), 'rollback-referenced version must be pinned by GC')

  // 2. Programmatic applyGc({ write: true }) enforces pending tx guard directly.
  beginStoreTx('project', {
    op: 'proposal.accept',
    proposalId: 'p-20261228-902',
    proposalScope: 'skill',
    target: 'gc-skill',
    previousSkillText: v3,
  }, { cwd: project })
  assert.throws(() => applyGc(plan, { write: true }), StoreRecoveryError)
  fs.rmSync(path.join(paths.root, '.tx', 'active.json'), { force: true })

  // 3. Torn ledger fails closed BEFORE deleting old batch file.
  const oldBatchFile = path.join(paths.batches, 'b-old-1.json')
  fs.mkdirSync(paths.batches, { recursive: true })
  fs.writeFileSync(oldBatchFile, JSON.stringify({ id: 'b-old-1', produced: 0, records: [] }))
  const oldTime = new Date(Date.now() - 120 * 24 * 60 * 60 * 1000)
  fs.utimesSync(oldBatchFile, oldTime, oldTime)
  // Corrupt ledger tail
  fs.appendFileSync(paths.ledger, '{"event":"partial"')
  const batchPlan = planGc('project', { config: { BATCH_RETENTION_DAYS: 30 }, cwd: project })
  assert.equal(batchPlan.plans.batches.length, 1)
  assert.throws(() => applyGc(batchPlan, { write: true }), ValidationError)
  assert.ok(fs.existsSync(oldBatchFile), 'batch file must NOT be deleted when ledger append fails')
})

test('Backup/Restore: Safe Restore preserves extra files and reports drift; Exact Restore quarantines extra files and achieves full consistency', (t) => {
  const { root, project, env, paths } = makeSandbox(t)
  const proposal = {
    id: 'p-20261228-910',
    scope: 'memory',
    action: 'add',
    target: 'memory',
    claim: 'Always run tests before deploy',
    confidence: 'high',
    evidence: [{ session: 's1', step: 1, signal: 'S2' }],
  }
  writeProposal('project', proposal, { cwd: project })
  const mem = appendProposalMemory('project', proposal, project, { cwd: project })
  moveProposal('project', proposal.id, 'pending', 'merged', { reason: 'accepted', memoryId: mem.id }, { cwd: project })

  // Take a clean backup.
  const backupDir = path.join(root, 'backup-1')
  const bak = runCli(['--scope', 'project', 'ops', 'backup', backupDir, '--write', '--json'], { cwd: project, env })
  assert.equal(bak.status, 0, bak.stderr)

  // Mutate store AFTER backup: add a newer merged proposal & skill that are absent from backup.
  const newerProposal = {
    id: 'p-20261228-911',
    scope: 'memory',
    action: 'add',
    target: 'memory',
    claim: 'Newer rule added after backup',
    confidence: 'high',
    evidence: [{ session: 's2', step: 1, signal: 'S2' }],
  }
  writeProposal('project', newerProposal, { cwd: project })
  const mem2 = appendProposalMemory('project', newerProposal, project, { cwd: project })
  moveProposal('project', newerProposal.id, 'pending', 'merged', { reason: 'accepted', memoryId: mem2.id }, { cwd: project })

  // 1. Safe Restore (default): preserves extra newer merged proposal -> post-restore consistency detects drift!
  const safeRes = runCli(['--scope', 'project', 'ops', 'restore', backupDir, '--write', '--json'], { cwd: project, env })
  assert.equal(safeRes.status, 0, safeRes.stderr)
  const safeJson = JSON.parse(safeRes.stdout)
  assert.equal(safeJson.mode, 'safe')
  assert.ok(fs.existsSync(path.join(paths.merged, 'p-20261228-911.json')), 'safe restore preserves extra files')
  assert.equal(safeJson.consistency.ok, false, 'post-restore consistency check detects extra merged proposal missing from restored memory/ledger')
  assert.ok(safeJson.consistency.proposals.issues.some((i) => i.code === 'merged-memory-missing'))

  // 2. Exact Restore (--exact --write): quarantines extra files into .restore-quarantine/ -> post-restore consistency is fully OK!
  const exactRes = runCli(['--scope', 'project', 'ops', 'restore', backupDir, '--exact', '--write', '--json'], { cwd: project, env })
  assert.equal(exactRes.status, 0, exactRes.stderr)
  const exactJson = JSON.parse(exactRes.stdout)
  assert.equal(exactJson.mode, 'exact')
  assert.equal(fs.existsSync(path.join(paths.merged, 'p-20261228-911.json')), false, 'exact restore moves extra file out of active store')
  assert.ok(exactJson.quarantinedExtra.includes('proposals/merged/p-20261228-911.json'))
  assert.ok(fs.existsSync(path.join(exactJson.quarantineDir, 'proposals', 'merged', 'p-20261228-911.json')), 'quarantined file is preserved for recovery')
  assert.equal(exactJson.consistency.ok, true, `expected full consistency after exact restore: ${JSON.stringify(exactJson.consistency)}`)
})
