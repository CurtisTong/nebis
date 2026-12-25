/**
 * Proposal transaction crash recovery & fail-closed journal tests.
 */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import {
  StoreRecoveryError,
  appendMemory,
  appendProposalMemory,
  assertNoPendingStoreTx,
  beginStoreTx,
  commitStoreTx,
  initScope,
  layout,
  listProposals,
  memoryHash,
  readMemory,
  readPendingStoreTx,
  readSkill,
  recoverStoreTx,
  settleProposalIdempotent,
  txJournalPath,
  validateStoreTx,
  writeProposal,
  writeSkill,
} from '../src/store.mjs'
import { governMemory } from '../src/govern-memory.mjs'
import { governPolicy } from '../src/govern-policy.mjs'
import { reviewCorrection } from '../src/corrections.mjs'
import { readJsonl } from '../src/util.mjs'

const cliBin = path.resolve(fileURLToPath(new URL('../bin/nebis.mjs', import.meta.url)))

function makeSandbox(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'nebis-tx-recovery-')))
  const home = path.join(root, 'home')
  const project = path.join(root, 'project')
  fs.mkdirSync(home, { recursive: true })
  fs.mkdirSync(path.join(project, '.git'), { recursive: true })
  const savedEnv = {
    HOME: process.env.HOME,
    USERPROFILE: process.env.USERPROFILE,
    NEBIS_TEAM_DIR: process.env.NEBIS_TEAM_DIR,
    NEBIS_REMOTE_DIR: process.env.NEBIS_REMOTE_DIR,
    DSH_PROFILE_DIR: process.env.DSH_PROFILE_DIR,
  }
  process.env.HOME = home
  process.env.USERPROFILE = home
  delete process.env.NEBIS_TEAM_DIR
  delete process.env.NEBIS_REMOTE_DIR
  delete process.env.DSH_PROFILE_DIR
  t.after(() => {
    for (const [key, value] of Object.entries(savedEnv)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    fs.rmSync(root, { recursive: true, force: true })
  })
  initScope('project', { cwd: project, home })
  const env = {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    NEBIS_TEAM_DIR: '',
    NEBIS_REMOTE_DIR: '',
    DSH_PROFILE_DIR: '',
  }
  const runCli = (args) =>
    spawnSync(process.execPath, [cliBin, ...args], {
      cwd: project,
      env,
      encoding: 'utf8',
    })
  return { root, home, project, env, runCli }
}

test('readPendingStoreTx fails closed on corrupted JSON or invalid schema', (t) => {
  const { project } = makeSandbox(t)
  const journal = txJournalPath('project', { cwd: project })
  fs.mkdirSync(path.dirname(journal), { recursive: true })

  // Corrupted JSON
  fs.writeFileSync(journal, '{broken json', 'utf8')
  assert.throws(() => readPendingStoreTx('project', { cwd: project }), StoreRecoveryError)

  // Invalid phase
  fs.writeFileSync(journal, JSON.stringify({ txId: 'tx-1', op: 'proposal.accept', phase: 'unknown' }), 'utf8')
  assert.throws(() => readPendingStoreTx('project', { cwd: project }), StoreRecoveryError)

  // Missing txId
  fs.writeFileSync(journal, JSON.stringify({ op: 'proposal.accept', phase: 'prepared' }), 'utf8')
  assert.throws(() => readPendingStoreTx('project', { cwd: project }), StoreRecoveryError)

  // Unsupported op
  assert.throws(() => validateStoreTx({ txId: 'tx-1', op: 'other', phase: 'prepared' }), StoreRecoveryError)
})

test('CLI proposal accept fails closed when transaction journal is corrupted', (t) => {
  const { project, runCli } = makeSandbox(t)
  const proposal = {
    id: 'p-20261225-001',
    scope: 'memory',
    action: 'add',
    target: 'memory.jsonl',
    claim: 'Always run tests before commit',
    confidence: 'high',
    evidence: [{ session: 's1', step: 1, signal: 'S2' }],
  }
  writeProposal('project', proposal, { cwd: project })
  const journal = txJournalPath('project', { cwd: project })
  fs.mkdirSync(path.dirname(journal), { recursive: true })
  fs.writeFileSync(journal, '{corrupted', 'utf8')

  const res = runCli(['--scope', 'project', 'proposal', 'accept', proposal.id, '--force'])
  assert.equal(res.status, 3)
  assert.match(res.stderr, /transaction journal is corrupted/)
  // Proposal stays pending and memory is untouched
  assert.equal(listProposals('project', 'pending', { cwd: project }).length, 1)
  assert.equal(readMemory('project', { cwd: project }).length, 0)
})

test('crash after memory append does not duplicate memory on retry accept', (t) => {
  const { project, runCli } = makeSandbox(t)
  const proposal = {
    id: 'p-20261225-002',
    scope: 'memory',
    action: 'add',
    target: 'memory.jsonl',
    claim: 'Use strict assertions in unit tests',
    confidence: 'high',
    evidence: [{ session: 's1', step: 1, signal: 'S2' }],
  }
  const saved = writeProposal('project', proposal, { cwd: project })

  // Simulate crash right after beginStoreTx + appendProposalMemory (before commit/settle)
  beginStoreTx(
    'project',
    { op: 'proposal.accept', proposalId: saved.id, proposalScope: 'memory', target: 'memory.jsonl', action: 'add' },
    { cwd: project },
  )
  const written = appendProposalMemory('project', saved, project, { cwd: project })
  assert.equal(readMemory('project', { cwd: project }).length, 1)

  // Retry accept via CLI: recovers prepared journal, detects existing memory write, settles without duplicating
  const res = runCli(['--scope', 'project', 'proposal', 'accept', proposal.id, '--force'])
  assert.equal(res.status, 0, res.stderr)

  const mem = readMemory('project', { cwd: project })
  assert.equal(mem.length, 1)
  assert.equal(mem[0].id, written.id)
  assert.equal(listProposals('project', 'pending', { cwd: project }).length, 0)
  assert.equal(listProposals('project', 'merged', { cwd: project }).length, 1)
  assert.equal(readPendingStoreTx('project', { cwd: project }), null)
})

test('crash after writing merged copy but before unlinking pending cleans up duplicate and records ledger once', (t) => {
  const { project } = makeSandbox(t)
  const body = '---\nname: dup-skill\ndescription: duplicate test.\n---\n\nBody.\n'
  const proposal = {
    id: 'p-20261225-003',
    scope: 'skill',
    action: 'add',
    target: 'dup-skill',
    claim: 'Add dup-skill',
    confidence: 'high',
    verification: 'before-after',
    beforeAfter: { before: 'a', after: 'b' },
    patch: { before: null, after: body },
    evidence: [{ session: 's1', step: 1, signal: 'S2' }],
  }
  writeProposal('project', proposal, { cwd: project })
  writeSkill('project', 'dup-skill', body, { reason: `proposal:${proposal.id}` }, { cwd: project })

  const tx = beginStoreTx(
    'project',
    { op: 'proposal.accept', proposalId: proposal.id, proposalScope: 'skill', target: 'dup-skill', previousSkillText: null },
    { cwd: project },
  )
  commitStoreTx(
    'project',
    { settleMeta: { reason: 'accepted', risk: 'low' } },
    { cwd: project },
  )

  // Simulate crash mid-moveProposal: destination file landed, source still in pending, ledger not yet written
  const paths = layout('project', { cwd: project })
  fs.copyFileSync(path.join(paths.pending, `${proposal.id}.json`), path.join(paths.merged, `${proposal.id}.json`))

  const eventId = `${tx.txId}:proposal.merged`
  const meta = { reason: 'accepted', risk: 'low', txId: tx.txId, eventId }

  // First recovery cleans pending copy and appends ledger event once
  const rec = recoverStoreTx('project', {
    cwd: project,
    handlers: {
      rollForward(committed) {
        settleProposalIdempotent('project', committed.proposalId, 'pending', 'merged', meta, { cwd: project })
      },
    },
  })
  assert.equal(rec.recovered, true)
  assert.equal(rec.action, 'rolled_forward')
  assert.equal(listProposals('project', 'pending', { cwd: project }).length, 0)
  assert.equal(listProposals('project', 'merged', { cwd: project }).length, 1)

  // Calling settleProposalIdempotent a second time must not duplicate ledger event
  settleProposalIdempotent('project', proposal.id, 'pending', 'merged', meta, { cwd: project })
  const ledgerEvents = readJsonl(paths.ledger).filter((row) => row.eventId === eventId)
  assert.equal(ledgerEvents.length, 1)
})

test('reject recovers a crashed prepared skill write before rejecting', (t) => {
  const { project, runCli } = makeSandbox(t)
  const original = '---\nname: rec-skill\ndescription: original.\n---\n\nOriginal.\n'
  const modified = '---\nname: rec-skill\ndescription: modified.\n---\n\nModified.\n'
  writeSkill('project', 'rec-skill', original, { reason: 'seed' }, { cwd: project })

  const proposal = {
    id: 'p-20261225-004',
    scope: 'skill',
    action: 'amend',
    target: 'rec-skill',
    claim: 'Update rec-skill',
    confidence: 'high',
    verification: 'before-after',
    beforeAfter: { before: 'a', after: 'b' },
    patch: { before: original, after: modified },
    evidence: [{ session: 's1', step: 1, signal: 'S2' }],
  }
  writeProposal('project', proposal, { cwd: project })

  // Simulate crash in prepared phase
  beginStoreTx(
    'project',
    { op: 'proposal.accept', proposalId: proposal.id, proposalScope: 'skill', target: 'rec-skill', previousSkillText: original },
    { cwd: project },
  )
  writeSkill('project', 'rec-skill', modified, { reason: `proposal:${proposal.id}` }, { cwd: project })

  // Rejecting the proposal triggers recovery first, restoring original skill body
  const res = runCli(['--scope', 'project', 'proposal', 'reject', proposal.id, '--reason', 'abort'])
  assert.equal(res.status, 0, res.stderr)
  assert.equal(readSkill('project', 'rec-skill', { cwd: project }).text, original)
  assert.equal(listProposals('project', 'rejected', { cwd: project }).length, 1)
  assert.equal(readPendingStoreTx('project', { cwd: project }), null)
})

test('assertNoPendingStoreTx blocks governMemory and governPolicy writes when an unfinished tx exists', (t) => {
  const { project } = makeSandbox(t)
  const mem = appendMemory(
    'project',
    { claim: 'Prefer explicit error handling in CLI commands', status: 'merged', project },
    { cwd: project },
  )
  const memId = `memory:${mem.id}@${memoryHash(mem)}`
  assert.equal(assertNoPendingStoreTx('project', { cwd: project }), null)

  // Preview succeeds before any crash
  const memPreview = governMemory('project', project, {
    action: 'archive',
    ids: [memId],
    reason: 'superseded by lint rule',
  })
  const polPreview = governPolicy('project', project, {
    action: 'pause',
    ids: [memId],
    reason: 'temporarily paused',
  })

  // Leave behind an unfinished prepared transaction
  beginStoreTx(
    'project',
    { op: 'proposal.accept', proposalId: 'p-20261225-099', proposalScope: 'skill', target: 'x', previousSkillText: null },
    { cwd: project },
  )
  assert.throws(() => assertNoPendingStoreTx('project', { cwd: project }), StoreRecoveryError)

  // Both governMemory and governPolicy refuse to write while the tx journal is active
  assert.throws(
    () =>
      governMemory(
        'project',
        project,
        { action: 'archive', ids: [memId], reason: 'superseded by lint rule', reviewToken: memPreview.reviewToken },
        { write: true },
      ),
    StoreRecoveryError,
  )
  assert.throws(
    () =>
      governPolicy(
        'project',
        project,
        { action: 'pause', ids: [memId], reason: 'temporarily paused', reviewToken: polPreview.reviewToken },
        { write: true },
      ),
    StoreRecoveryError,
  )
})

test('nebis doctor surfaces unfinished and corrupted store transaction journals', (t) => {
  const { project, runCli } = makeSandbox(t)

  // 1. Unfinished prepared transaction
  const tx = beginStoreTx(
    'project',
    { op: 'proposal.accept', proposalId: 'p-20261225-050', proposalScope: 'skill', target: 'demo', previousSkillText: null },
    { cwd: project },
  )
  const res1 = runCli(['doctor', '--json'])
  assert.equal(res1.status, 0, res1.stderr)
  const doc1 = JSON.parse(res1.stdout)
  assert.equal(doc1.defects.pendingTransactions.length, 1)
  assert.equal(doc1.defects.pendingTransactions[0].status, 'prepared')
  assert.equal(doc1.defects.pendingTransactions[0].txId, tx.txId)
  assert.ok(doc1.problems.groups.some((g) => g.key === 'pendingTransactions' && g.count === 1))

  // 2. Corrupted transaction journal
  const journal = txJournalPath('project', { cwd: project })
  fs.writeFileSync(journal, '{corrupted', 'utf8')
  const res2 = runCli(['doctor', '--json'])
  assert.equal(res2.status, 0, res2.stderr)
  const doc2 = JSON.parse(res2.stdout)
  assert.equal(doc2.defects.pendingTransactions.length, 1)
  assert.equal(doc2.defects.pendingTransactions[0].status, 'corrupted')
})

test('governMemory fails closed on write when configured team manifest is invalid', (t) => {
  const { root, project } = makeSandbox(t)
  const badTeam = path.join(root, 'bad-team')
  fs.mkdirSync(badTeam, { recursive: true })
  fs.writeFileSync(path.join(badTeam, 'nebis-team.json'), '{broken', 'utf8')
  const mem = appendMemory(
    'project',
    { claim: 'Keep database migrations backward-compatible', status: 'merged', project },
    { cwd: project },
  )
  const memId = `memory:${mem.id}@${memoryHash(mem)}`
  const prevTeam = process.env.NEBIS_TEAM_DIR
  process.env.NEBIS_TEAM_DIR = badTeam
  t.after(() => {
    if (prevTeam === undefined) delete process.env.NEBIS_TEAM_DIR
    else process.env.NEBIS_TEAM_DIR = prevTeam
  })

  const preview = governMemory('project', project, { action: 'archive', ids: [memId], reason: 'retire old rule' })
  assert.throws(
    () =>
      governMemory(
        'project',
        project,
        { action: 'archive', ids: [memId], reason: 'retire old rule', reviewToken: preview.reviewToken },
        { write: true },
      ),
    /team-manifest-invalid/,
  )
})

test('gc --write, versions --restore, and audit --rollback refuse to mutate while a pending tx exists', async (t) => {
  const { project, runCli } = makeSandbox(t)
  const v1 = '---\nname: guarded-skill\ndescription: v1.\n---\n\nV1.\n'
  const v2 = '---\nname: guarded-skill\ndescription: v2.\n---\n\nV2.\n'
  writeSkill('project', 'guarded-skill', v1, { reason: 'seed-v1' }, { cwd: project })
  const w2 = writeSkill('project', 'guarded-skill', v2, { reason: 'seed-v2' }, { cwd: project })

  beginStoreTx(
    'project',
    { op: 'proposal.accept', proposalId: 'p-20261225-077', proposalScope: 'skill', target: 'guarded-skill', previousSkillText: v2 },
    { cwd: project },
  )

  // Read-only gc plan still works
  const gcDry = runCli(['--scope', 'project', 'gc', '--json'])
  assert.equal(gcDry.status, 0, gcDry.stderr)

  // Write paths all fail closed with exit 3
  const gcWrite = runCli(['--scope', 'project', 'gc', '--write'])
  assert.equal(gcWrite.status, 3)
  assert.match(gcWrite.stderr, /unfinished store transaction/)

  const restore = runCli(['--scope', 'project', 'versions', 'guarded-skill', '--restore', w2.before])
  assert.equal(restore.status, 3)
  assert.match(restore.stderr, /unfinished store transaction/)

  const auditRollback = runCli(['--scope', 'project', 'audit', '--rollback'])
  assert.equal(auditRollback.status, 3)
  assert.match(auditRollback.stderr, /unfinished store transaction/)

  // Propose and import --write also fail closed with exit 3
  const propFile = path.join(project, 'new-prop.json')
  fs.writeFileSync(
    propFile,
    JSON.stringify({
      id: 'p-20261225-088',
      scope: 'memory',
      action: 'add',
      target: 'memory.jsonl',
      claim: 'Never skip tx checks',
      confidence: 'high',
      evidence: [{ session: 's1', step: 1, signal: 'S2' }],
    }),
    'utf8',
  )
  const proposeRes = runCli(['--scope', 'project', 'propose', '--file', propFile])
  assert.equal(proposeRes.status, 3)
  assert.match(proposeRes.stderr, /unfinished store transaction/)

  const importRes = spawnSync(process.execPath, [cliBin, '--scope', 'project', 'import', '--draft', '--write', '--tool', 'manual'], {
    cwd: project,
    env: { ...process.env, NEBIS_TEAM_DIR: '', NEBIS_REMOTE_DIR: '', DSH_PROFILE_DIR: '' },
    input: JSON.stringify({ claim: 'Always run unit tests' }),
    encoding: 'utf8',
  })
  assert.equal(importRes.status, 3)
  assert.match(importRes.stderr, /unfinished store transaction/)

  // export --write also fails closed with exit 3
  const exportRes = runCli(['--scope', 'project', 'export', '--write', '--tool', 'claude-code'])
  assert.equal(exportRes.status, 3)
  assert.match(exportRes.stderr, /unfinished store transaction/)

  // corrections review --write fails closed at the guard
  await assert.rejects(
    reviewCorrection(
      'project',
      project,
      { action: 'ignore', id: 'a'.repeat(24), reviewToken: 'b'.repeat(64) },
      { write: true },
    ),
    StoreRecoveryError,
  )
})
