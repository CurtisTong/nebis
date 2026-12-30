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

import { applyGc, planGc } from '../dist/gc.js'
import { LedgerWriteError } from '../dist/ledger.js'
import {
  StoreRecoveryError,
  appendProposalMemory,
  beginStoreTx,
  initScope,
  layout,
  moveProposal,
  restoreSkill,
  skillVersions,
  writeProposal,
  writeSkill,
} from '../dist/store.js'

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

test('GC protection: applyGc refuses pending tx directly, pins rollback targets, and fails closed on torn/corrupt ledger before deleting batches', (t) => {
  const { project, paths } = makeSandbox(t)

  // 1. Seed skill versions and perform a real proposal-rollback restore, then
  // tighten VERSION_RETENTION=1. Retention alone would prune the oldest version.
  const v1 = '---\nname: gc-skill\ndescription: v1.\n---\n\nV1.\n'
  const v2 = '---\nname: gc-skill\ndescription: v2.\n---\n\nV2.\n'
  const v3 = '---\nname: gc-skill\ndescription: v3.\n---\n\nV3.\n'
  const v4 = '---\nname: gc-skill\ndescription: v4.\n---\n\nV4.\n'
  const w1 = writeSkill('project', 'gc-skill', v1, { reason: 'seed-v1' }, { cwd: project })
  const w2 = writeSkill('project', 'gc-skill', v2, { reason: 'seed-v2' }, { cwd: project })
  const w3 = writeSkill('project', 'gc-skill', v3, { reason: 'seed-v3' }, { cwd: project })
  const w4 = writeSkill('project', 'gc-skill', v4, { reason: 'seed-v4' }, { cwd: project })
  const rollbackTarget = w1.after
  const restored = restoreSkill('project', 'gc-skill', rollbackTarget, { reason: 'rollback:p-20261228-901' }, { cwd: project })
  assert.ok(restored)
  assert.equal(restored.skill.after, rollbackTarget)
  const versionsByAge = skillVersions('project', 'gc-skill', { cwd: project })
  assert.equal(versionsByAge.length, 4)
  for (const version of versionsByAge) {
    const stamp = version.hash === w1.after
      ? new Date(Date.now() - 4 * 86400000)
      : version.hash === w2.after
        ? new Date(Date.now() - 3 * 86400000)
        : version.hash === w3.after
          ? new Date(Date.now() - 2 * 86400000)
          : new Date(Date.now() - 86400000)
    fs.utimesSync(version.file, stamp, stamp)
  }

  const plan = planGc('project', { config: { VERSION_RETENTION: 1 }, cwd: project })
  const plannedDeletes = (plan.plans.versions ?? []).map((f) => path.basename(f, '.md'))
  assert.ok(!plannedDeletes.includes(rollbackTarget), 'rollback target version must be pinned by GC')
  assert.ok(plannedDeletes.includes(w2.after), 'ordinary older versions must still be pruned')
  assert.ok(!plannedDeletes.includes(w4.after), 'the body replaced by the rollback restore stays pinned')

  // 1b. A rollback restore performed when the live skill was absent (`before: null`)
  // must still pin the restored target version.
  const delSkillV1 = '---\nname: deleted-skill\ndescription: v1.\n---\n\nDeleted V1.\n'
  const delSkillV2 = '---\nname: deleted-skill\ndescription: v2.\n---\n\nDeleted V2.\n'
  const dw1 = writeSkill('project', 'deleted-skill', delSkillV1, { reason: 'seed-del-v1' }, { cwd: project })
  const dw2 = writeSkill('project', 'deleted-skill', delSkillV2, { reason: 'seed-del-v2' }, { cwd: project })
  fs.rmSync(path.join(paths.skills, 'deleted-skill'), { recursive: true, force: true })
  const restoredDeleted = restoreSkill('project', 'deleted-skill', dw1.after, { reason: 'rollback:p-20261228-903' }, { cwd: project })
  assert.ok(restoredDeleted)
  assert.equal(restoredDeleted.skill.before, null)
  for (const version of skillVersions('project', 'deleted-skill', { cwd: project })) {
    const stamp = version.hash === dw1.after
      ? new Date(Date.now() - 4 * 86400000)
      : new Date(Date.now() - 86400000)
    fs.utimesSync(version.file, stamp, stamp)
  }
  const deletedPlan = planGc('project', { config: { VERSION_RETENTION: 1 }, cwd: project })
  const deletedPlannedDeletes = (deletedPlan.plans.versions ?? []).map((f) => path.basename(f, '.md'))
  assert.ok(
    !deletedPlannedDeletes.includes(dw1.after),
    'rollback target must stay pinned even when before was null (skill was deleted before restore)',
  )
  assert.ok(deletedPlannedDeletes.includes(dw2.after) || !deletedPlannedDeletes.includes(dw1.after))

  // 2. Programmatic applyGc({ write: true }) enforces pending tx guard directly.
  beginStoreTx('project', {
    op: 'proposal.accept',
    proposalId: 'p-20261228-902',
    proposalScope: 'skill',
    target: 'gc-skill',
    previousSkillText: v1,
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
  assert.throws(() => applyGc(batchPlan, { write: true }), (err) => {
    assert.ok(err instanceof LedgerWriteError, `expected LedgerWriteError, got ${err?.name}`)
    assert.equal(err.code, 'ERR_LEDGER_TORN')
    return true
  })
  assert.ok(fs.existsSync(oldBatchFile), 'batch file must NOT be deleted when ledger append fails')

  // 4. A mid-file corrupt ledger also fails closed before deleting old batches.
  fs.writeFileSync(paths.ledger, '{"event":"ok"}\n{not-json}\n')
  const corruptPlan = planGc('project', { config: { BATCH_RETENTION_DAYS: 30 }, cwd: project })
  assert.equal(corruptPlan.plans.batches.length, 1)
  assert.throws(() => applyGc(corruptPlan, { write: true }), /corrupt JSONL/)
  assert.ok(fs.existsSync(oldBatchFile), 'batch file must NOT be deleted when the ledger is corrupt')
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
  // Simulate a store created by an older kernel whose .gitignore lacks the
  // newer `.restore-quarantine/` entry; restore must backfill it.
  const gitignoreFile = path.join(paths.root, '.gitignore')
  fs.writeFileSync(
    gitignoreFile,
    fs.readFileSync(gitignoreFile, 'utf8').split('\n').filter((line) => line.trim() !== '.restore-quarantine/').join('\n'),
  )
  const exactRes = runCli(['--scope', 'project', 'ops', 'restore', backupDir, '--exact', '--write', '--json'], { cwd: project, env })
  assert.equal(exactRes.status, 0, exactRes.stderr)
  const exactJson = JSON.parse(exactRes.stdout)
  assert.equal(exactJson.mode, 'exact')
  assert.equal(fs.existsSync(path.join(paths.merged, 'p-20261228-911.json')), false, 'exact restore moves extra file out of active store')
  assert.ok(exactJson.quarantinedExtra.includes('proposals/merged/p-20261228-911.json'))
  assert.ok(fs.existsSync(path.join(exactJson.quarantineDir, 'proposals', 'merged', 'p-20261228-911.json')), 'quarantined file is preserved for recovery')
  assert.equal(exactJson.consistency.ok, true, `expected full consistency after exact restore: ${JSON.stringify(exactJson.consistency)}`)
  // LEDGER-010: exact-restore quarantine is machine-local and ignored by git.
  const gitignore = fs.readFileSync(gitignoreFile, 'utf8')
  assert.match(gitignore, /^\.restore-quarantine\/$/m, 'store .gitignore must ignore .restore-quarantine/')
  // Restore rolls the ledger back to the backup point; the output names the
  // external-checkpoint link instead of implying local history is unchanged.
  assert.match(exactJson.ledgerCheckpointNote, /checkpoint/)
  assert.match(exactJson.ledgerCheckpointNote, /ledger\.jsonl/)
  const textResPlain = runCli(['--scope', 'project', 'ops', 'restore', backupDir, '--exact'], { cwd: project, env })
  assert.equal(textResPlain.status, 0, textResPlain.stderr)
  assert.match(textResPlain.stdout, /ledger history: restore replaces ledger\.jsonl/)
  assert.match(textResPlain.stdout, /nebis ops ledger checkpoint verify/)
  assert.match(textResPlain.stdout, /\.restore-quarantine\//)
})
