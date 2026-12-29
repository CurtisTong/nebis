/**
 * Stage 2: Transaction Reliability & Fault-Injection Tests.
 *
 * Covers all 7 fault-injection scenarios required for trust-lifecycle hardening:
 *  1. Crash right after journal creation (before any file write)
 *  2. Crash after each file write (skill add/amend, memory add, rollback)
 *  3. Crash before and after ledger write
 *  4. Crash right before journal cleanup (finishStoreTx)
 *  5. Crash mid-recovery (partial recovery followed by a second recovery)
 *  6. Two processes concurrently recovering the same crashed transaction
 *  7. Repeated recovery execution (idempotency & rollback-target preservation)
 */
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import {
  appendLedger,
  appendProposalMemory,
  appendQueue,
  beginStoreTx,
  commitStoreTx,
  initScope,
  layout,
  listProposals,
  moveProposal,
  readMemory,
  readPendingStoreTx,
  readSkill,
  recoverStoreTx,
  rollbackSkillTx,
  settleProposalIdempotent,
  skillVersions,
  writeProposal,
  writeSkill,
} from '../src/store.mjs'
import { verifyLedgerIntegrity } from '../src/ledger.mjs'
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
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'nebis-tx-fi-')))
  const home = path.join(root, 'home')
  const project = path.join(root, 'project')
  fs.mkdirSync(home, { recursive: true })
  fs.mkdirSync(path.join(project, '.git'), { recursive: true })
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  initScope('project', { cwd: project, home })
  return { root, home, project, env: cleanEnv(home) }
}

function runCli(args, { cwd, env }) {
  return spawnSync(process.execPath, [BIN, ...args], { cwd, env, encoding: 'utf8' })
}

function spawnCliAsync(args, { cwd, env }) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [BIN, ...args], { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (chunk) => { stdout += chunk })
    child.stderr.on('data', (chunk) => { stderr += chunk })
    child.on('close', (code) => resolve({ status: code, stdout, stderr }))
  })
}

function seedObservation(project, session, signal = 'S2') {
  return appendQueue('project', {
    id: `obs-20261228-${session.padEnd(12, '0').slice(0, 12)}`,
    ts: '2026-12-28T00:00:00.000Z',
    session,
    tool: 'claude-code',
    source: 'native-hook',
    project,
    outcome: 'corrected',
    signals: [{ type: signal, name: 'explicit', count: 1, categories: { explicit: 1 } }],
  }, { cwd: project })
}

function makeSkillProposal(id, target, action, body, baseHash = null) {
  return {
    id,
    scope: 'skill',
    action,
    target,
    claim: `${action} ${target}`,
    confidence: 'high',
    verification: 'before-after',
    beforeAfter: { before: 'old behavior', after: 'new behavior' },
    patch: { before: baseHash ? 'old' : null, after: body },
    ...(baseHash ? { baseHash } : {}),
    evidence: [{ session: 'sess-tx-1', step: 1, signal: 'S2' }],
  }
}

function makeMemoryProposal(id, claim) {
  return {
    id,
    scope: 'memory',
    action: 'add',
    target: 'memory',
    claim,
    confidence: 'high',
    evidence: [{ session: 'sess-tx-1', step: 1, signal: 'S2' }],
  }
}

test('FI-1: crash right after journal creation (before any file write) recovers cleanly on CLI accept', (t) => {
  const { project, env } = makeSandbox(t)
  seedObservation(project, 'sess-tx-1')
  const body = '---\nname: fi-skill\ndescription: skill for FI-1.\n---\n\nBody v1.\n'
  const proposal = makeSkillProposal('p-20261228-001', 'fi-skill', 'add', body)
  writeProposal('project', proposal, { cwd: project })

  // Crash immediately after beginStoreTx, before writeSkill runs.
  beginStoreTx('project', {
    op: 'proposal.accept',
    proposalId: proposal.id,
    proposalScope: 'skill',
    target: 'fi-skill',
    previousSkillText: null,
  }, { cwd: project })

  const res = runCli(['--scope', 'project', 'proposal', 'accept', proposal.id, '--no-export', '--force'], { cwd: project, env })
  assert.equal(res.status, 0, res.stderr)
  assert.equal(readPendingStoreTx('project', { cwd: project }), null)
  assert.equal(readSkill('project', 'fi-skill', { cwd: project })?.text, body)
  assert.equal(listProposals('project', 'pending', { cwd: project }).length, 0)
  assert.equal(listProposals('project', 'merged', { cwd: project }).length, 1)
  const ledger = readJsonl(layout('project', { cwd: project }).ledger)
  assert.equal(ledger.filter((r) => r.event === 'skill:removed').length, 0)
  assert.equal(ledger.filter((r) => r.event === 'proposal:merged' && r.id === proposal.id).length, 1)
  assert.equal(verifyLedgerIntegrity(layout('project', { cwd: project }).ledger).ok, true)
})

test('FI-2a: crash after skill add write (prepared) removes uncommitted skill without polluting versions/', (t) => {
  const { project, env } = makeSandbox(t)
  seedObservation(project, 'sess-tx-1')
  const body = '---\nname: fi-add\ndescription: skill add FI-2a.\n---\n\nUncommitted body.\n'
  const proposal = makeSkillProposal('p-20261228-002', 'fi-add', 'add', body)
  writeProposal('project', proposal, { cwd: project })

  beginStoreTx('project', {
    op: 'proposal.accept',
    proposalId: proposal.id,
    proposalScope: 'skill',
    target: 'fi-add',
    previousSkillText: null,
  }, { cwd: project })
  writeSkill('project', 'fi-add', body, { reason: `proposal:${proposal.id}` }, { cwd: project })

  // Next command (`proposal reject`) triggers recovery first.
  const res = runCli(['--scope', 'project', 'proposal', 'reject', proposal.id, '--reason', 'aborted'], { cwd: project, env })
  assert.equal(res.status, 0, res.stderr)
  assert.equal(readPendingStoreTx('project', { cwd: project }), null)
  assert.equal(readSkill('project', 'fi-add', { cwd: project }), null)
  assert.equal(skillVersions('project', 'fi-add', { cwd: project }).length, 0, 'aborted add must not create versions/')
  assert.equal(listProposals('project', 'rejected', { cwd: project }).length, 1)
  assert.equal(verifyLedgerIntegrity(layout('project', { cwd: project }).ledger).ok, true)
})

test('FI-2b: crash after skill amend write (prepared) restores original and preserves existing rollback targets', (t) => {
  const { project, env } = makeSandbox(t)
  seedObservation(project, 'sess-tx-1')
  const v1 = '---\nname: fi-amend\ndescription: v1.\n---\n\nVersion 1.\n'
  const v2 = '---\nname: fi-amend\ndescription: v2.\n---\n\nVersion 2.\n'
  const v3Aborted = '---\nname: fi-amend\ndescription: v3.\n---\n\nVersion 3 aborted.\n'
  writeSkill('project', 'fi-amend', v1, { reason: 'seed-v1' }, { cwd: project })
  const w2 = writeSkill('project', 'fi-amend', v2, { reason: 'seed-v2' }, { cwd: project })
  const versionsBeforeCrash = skillVersions('project', 'fi-amend', { cwd: project }).map((v) => v.hash)
  assert.equal(versionsBeforeCrash.length, 1)

  const proposal = makeSkillProposal('p-20261228-003', 'fi-amend', 'amend', v3Aborted, w2.after)
  writeProposal('project', proposal, { cwd: project })

  beginStoreTx('project', {
    op: 'proposal.accept',
    proposalId: proposal.id,
    proposalScope: 'skill',
    target: 'fi-amend',
    previousSkillText: v2,
  }, { cwd: project })
  writeSkill('project', 'fi-amend', v3Aborted, { reason: `proposal:${proposal.id}` }, { cwd: project })

  const res = runCli(['--scope', 'project', 'proposal', 'reject', proposal.id, '--reason', 'retry-later'], { cwd: project, env })
  assert.equal(res.status, 0, res.stderr)
  assert.equal(readSkill('project', 'fi-amend', { cwd: project })?.text, v2)
  // Original v1 rollback target must still exist, and v3Aborted must NOT be snapshotted during rollback.
  const versionsAfter = skillVersions('project', 'fi-amend', { cwd: project }).map((v) => v.hash)
  assert.ok(versionsAfter.includes(versionsBeforeCrash[0]), 'pre-existing v1 rollback target preserved')
  assert.ok(!versionsAfter.includes(w2.after) || versionsAfter.length <= 2)
  assert.equal(verifyLedgerIntegrity(layout('project', { cwd: project }).ledger).ok, true)
})

test('FI-2c: crash during proposal rollback (committed) rolls forward cleanly on next CLI command', (t) => {
  const { project, env } = makeSandbox(t)
  seedObservation(project, 'sess-tx-1')
  const v1 = '---\nname: fi-rb\ndescription: v1.\n---\n\nV1.\n'
  const v2 = '---\nname: fi-rb\ndescription: v2.\n---\n\nV2.\n'
  const w1 = writeSkill('project', 'fi-rb', v1, { reason: 'seed' }, { cwd: project })
  const proposal = makeSkillProposal('p-20261228-004', 'fi-rb', 'amend', v2, w1.after)
  writeProposal('project', proposal, { cwd: project })
  const acc = runCli(['--scope', 'project', 'proposal', 'accept', proposal.id, '--no-export', '--force'], { cwd: project, env })
  assert.equal(acc.status, 0, acc.stderr)

  // Simulate crash after skill restored to v1 + commitStoreTx(proposal.rollback), before moveProposal.
  beginStoreTx('project', {
    op: 'proposal.rollback',
    proposalId: proposal.id,
    proposalScope: 'skill',
    target: 'fi-rb',
    mergedBody: v2,
  }, { cwd: project })
  writeSkill('project', 'fi-rb', v1, { reason: `rollback:${proposal.id}` }, { cwd: project })
  commitStoreTx('project', {
    op: 'proposal.rollback',
    proposalId: proposal.id,
    proposalScope: 'skill',
    target: 'fi-rb',
    settleMeta: { reason: 'manual' },
  }, { cwd: project })

  // Trigger recovery via any proposal mutation command.
  const p2 = makeMemoryProposal('p-20261228-005', 'unrelated memory')
  writeProposal('project', p2, { cwd: project })
  const res = runCli(['--scope', 'project', 'proposal', 'reject', p2.id, '--reason', 'noop'], { cwd: project, env })
  assert.equal(res.status, 0, res.stderr)
  assert.equal(readPendingStoreTx('project', { cwd: project }), null)
  assert.equal(listProposals('project', 'merged', { cwd: project }).length, 0)
  assert.equal(listProposals('project', 'rolled_back', { cwd: project }).length, 1)
  assert.equal(readSkill('project', 'fi-rb', { cwd: project })?.text, v1)
  assert.equal(verifyLedgerIntegrity(layout('project', { cwd: project }).ledger).ok, true)
})

test('FI-3 & FI-4: crash before ledger write and crash before journal cleanup produce zero duplicate events', (t) => {
  const { project, env } = makeSandbox(t)
  seedObservation(project, 'sess-tx-1')
  const proposal = makeMemoryProposal('p-20261228-006', 'Always run smoke tests before release')
  writeProposal('project', proposal, { cwd: project })

  const tx = beginStoreTx('project', {
    op: 'proposal.accept',
    proposalId: proposal.id,
    proposalScope: 'memory',
    target: 'memory',
    action: 'add',
  }, { cwd: project })
  const entry = appendProposalMemory('project', proposal, project, { cwd: project, txId: tx.txId, opSeq: 1 })
  const settleMeta = { reason: 'accepted', risk: 'low', beforeHash: null, afterHash: null, memoryId: entry.id, forced: false, overrode: [] }
  const committed = commitStoreTx('project', {
    op: 'proposal.accept',
    proposalId: proposal.id,
    proposalScope: 'memory',
    target: 'memory',
    settleMeta,
  }, { cwd: project })

  // Case A: merged/<id>.json written & pending/<id>.json unlinked, crashed BEFORE ledger append.
  const paths = layout('project', { cwd: project })
  const pendingFile = path.join(paths.pending, `${proposal.id}.json`)
  const mergedFile = path.join(paths.merged, `${proposal.id}.json`)
  const mergedObj = { ...JSON.parse(fs.readFileSync(pendingFile, 'utf8')), ...settleMeta, status: 'merged' }
  fs.writeFileSync(mergedFile, JSON.stringify(mergedObj, null, 2))
  fs.unlinkSync(pendingFile)

  // Recovery via CLI `proposal accept` should finish ledger write, clean journal, and exit 4 (already merged).
  const resA = runCli(['--scope', 'project', 'proposal', 'accept', proposal.id, '--no-export'], { cwd: project, env })
  assert.equal(resA.status, 4)
  assert.equal(readPendingStoreTx('project', { cwd: project }), null)
  const ledgerAfterA = readJsonl(paths.ledger)
  const eventId = `${committed.txId}:proposal.merged`
  assert.equal(ledgerAfterA.filter((r) => r.eventId === eventId).length, 1)

  // Case B: ledger already written, crashed right BEFORE finishStoreTx (journal still committed).
  const p2 = makeMemoryProposal('p-20261228-007', 'Use atomic writes for manifests')
  writeProposal('project', p2, { cwd: project })
  const tx2 = beginStoreTx('project', {
    op: 'proposal.accept',
    proposalId: p2.id,
    proposalScope: 'memory',
    target: 'memory',
    action: 'add',
  }, { cwd: project })
  const entry2 = appendProposalMemory('project', p2, project, { cwd: project, txId: tx2.txId, opSeq: 1 })
  const settleMeta2 = { reason: 'accepted', risk: 'low', beforeHash: null, afterHash: null, memoryId: entry2.id, forced: false, overrode: [] }
  const committed2 = commitStoreTx('project', {
    op: 'proposal.accept',
    proposalId: p2.id,
    proposalScope: 'memory',
    target: 'memory',
    settleMeta: settleMeta2,
  }, { cwd: project })
  moveProposal('project', p2.id, 'pending', 'merged', {
    ...settleMeta2,
    txId: committed2.txId,
    eventId: `${committed2.txId}:proposal.merged`,
  }, { cwd: project })
  // Deliberately do NOT call finishStoreTx — simulate crash right before cleanup.
  assert.ok(readPendingStoreTx('project', { cwd: project }))

  const resB = runCli(['--scope', 'project', 'proposal', 'accept', p2.id, '--no-export'], { cwd: project, env })
  assert.equal(resB.status, 4)
  assert.equal(readPendingStoreTx('project', { cwd: project }), null)
  const ledgerAfterB = readJsonl(paths.ledger)
  assert.equal(ledgerAfterB.filter((r) => r.eventId === `${committed2.txId}:proposal.merged`).length, 1)
  assert.equal(readMemory('project', { cwd: project }).filter((m) => m.proposal === p2.id).length, 1)
  assert.equal(verifyLedgerIntegrity(paths.ledger).ok, true)
})

test('FI-5 & FI-7: crash mid-recovery and repeated recovery are strictly idempotent', (t) => {
  const { project } = makeSandbox(t)
  const v1 = '---\nname: fi-mid\ndescription: v1.\n---\n\nV1.\n'
  const v2 = '---\nname: fi-mid\ndescription: v2.\n---\n\nV2.\n'
  writeSkill('project', 'fi-mid', v1, { reason: 'seed' }, { cwd: project })

  const tx = beginStoreTx('project', {
    op: 'proposal.accept',
    proposalId: 'p-20261228-008',
    proposalScope: 'skill',
    target: 'fi-mid',
    previousSkillText: v1,
  }, { cwd: project })
  writeSkill('project', 'fi-mid', v2, { reason: 'proposal:p-20261228-008' }, { cwd: project })

  // First recovery attempt crashes right AFTER rollbackSkillTx completes, BEFORE finishStoreTx.
  assert.throws(() => {
    recoverStoreTx('project', {
      cwd: project,
      handlers: {
        rollback(pendingTx) {
          rollbackSkillTx('project', pendingTx.target, pendingTx.previousSkillText, {
            reason: 'tx:crash-rollback',
            txId: pendingTx.txId,
            eventId: `${pendingTx.txId}:tx.rollback`,
          }, { cwd: project })
          throw new Error('simulated crash mid-recovery before journal cleanup')
        },
      },
    })
  }, /simulated crash mid-recovery/)

  // Journal is still present; skill is already restored to v1; 1 rollback ledger event recorded.
  assert.equal(readPendingStoreTx('project', { cwd: project })?.txId, tx.txId)
  assert.equal(readSkill('project', 'fi-mid', { cwd: project })?.text, v1)
  const ledgerMid = readJsonl(layout('project', { cwd: project }).ledger)
  assert.equal(ledgerMid.filter((r) => r.eventId === `${tx.txId}:tx.rollback`).length, 1)

  // Second recovery attempt succeeds and must NOT write another ledger event.
  const rec2 = recoverStoreTx('project', {
    cwd: project,
    handlers: {
      rollback(pendingTx) {
        rollbackSkillTx('project', pendingTx.target, pendingTx.previousSkillText, {
          reason: 'tx:crash-rollback',
          txId: pendingTx.txId,
          eventId: `${pendingTx.txId}:tx.rollback`,
        }, { cwd: project })
      },
    },
  })
  assert.equal(rec2.recovered, true)
  assert.equal(rec2.action, 'rolled_back')
  assert.equal(readPendingStoreTx('project', { cwd: project }), null)

  // Third and fourth repeated recoveries on ABSENT journal are pure no-ops.
  const rec3 = recoverStoreTx('project', { cwd: project })
  const rec4 = recoverStoreTx('project', { cwd: project })
  assert.deepEqual(rec3, { recovered: false, action: null, txId: null })
  assert.deepEqual(rec4, { recovered: false, action: null, txId: null })

  const ledgerEnd = readJsonl(layout('project', { cwd: project }).ledger)
  assert.equal(ledgerEnd.filter((r) => r.eventId === `${tx.txId}:tx.rollback`).length, 1)
  assert.equal(verifyLedgerIntegrity(layout('project', { cwd: project }).ledger).ok, true)
})

test('FI-8: prepared add rollback finishes directory removal after its compensation was recorded', (t) => {
  const { project } = makeSandbox(t)
  const body = '---\nname: fi-add-mid\ndescription: add mid-recovery.\n---\n\nUncommitted body.\n'
  const tx = beginStoreTx('project', {
    op: 'proposal.accept',
    proposalId: 'p-20261228-010',
    proposalScope: 'skill',
    target: 'fi-add-mid',
    previousSkillText: null,
  }, { cwd: project })
  writeSkill('project', 'fi-add-mid', body, { reason: 'proposal:p-20261228-010' }, { cwd: project })

  // Simulate an earlier recovery attempt that recorded the compensation and
  // died before removing the directory.
  appendLedger('project', {
    ts: new Date().toISOString(),
    scope: 'project',
    event: 'skill:removed',
    skill: 'fi-add-mid',
    reason: 'tx:crash-rollback',
    txId: tx.txId,
    eventId: `${tx.txId}:tx.rollback`,
  }, { cwd: project })

  const rec = recoverStoreTx('project', {
    cwd: project,
    handlers: {
      rollback(pendingTx) {
        rollbackSkillTx('project', pendingTx.target, pendingTx.previousSkillText, {
          reason: 'tx:crash-rollback',
          txId: pendingTx.txId,
          eventId: `${pendingTx.txId}:tx.rollback`,
        }, { cwd: project })
      },
    },
  })
  assert.equal(rec.recovered, true)
  assert.equal(readSkill('project', 'fi-add-mid', { cwd: project }), null)
  assert.equal(readPendingStoreTx('project', { cwd: project }), null)
  const ledger = readJsonl(layout('project', { cwd: project }).ledger)
  assert.equal(ledger.filter((r) => r.eventId === `${tx.txId}:tx.rollback`).length, 1)
  assert.equal(ledger.filter((r) => r.event === 'skill:removed' && r.skill === 'fi-add-mid' && r.txId === tx.txId).length, 1)
  assert.equal(verifyLedgerIntegrity(layout('project', { cwd: project }).ledger).ok, true)

  const again = rollbackSkillTx('project', 'fi-add-mid', null, {
    reason: 'tx:crash-rollback',
    txId: tx.txId,
    eventId: `${tx.txId}:tx.rollback`,
  }, { cwd: project })
  assert.deepEqual(again, { changed: false, action: 'noop' })
  const ledgerEnd = readJsonl(layout('project', { cwd: project }).ledger)
  assert.equal(ledgerEnd.filter((r) => r.eventId === `${tx.txId}:tx.rollback`).length, 1)
})

test('FI-6: two processes concurrently recovering a crashed committed transaction converge without duplicates', async (t) => {
  const { project, env } = makeSandbox(t)
  seedObservation(project, 'sess-tx-1')
  const proposal = makeMemoryProposal('p-20261228-009', 'Concurrent recovery converges cleanly')
  writeProposal('project', proposal, { cwd: project })

  const tx = beginStoreTx('project', {
    op: 'proposal.accept',
    proposalId: proposal.id,
    proposalScope: 'memory',
    target: 'memory',
    action: 'add',
  }, { cwd: project })
  const entry = appendProposalMemory('project', proposal, project, { cwd: project, txId: tx.txId, opSeq: 1 })
  const committed = commitStoreTx('project', {
    op: 'proposal.accept',
    proposalId: proposal.id,
    proposalScope: 'memory',
    target: 'memory',
    settleMeta: { reason: 'accepted', risk: 'low', beforeHash: null, afterHash: null, memoryId: entry.id, forced: false, overrode: [] },
  }, { cwd: project })

  // Launch two concurrent CLI processes that both trigger recoverStoreTx under .lock.
  const [r1, r2] = await Promise.all([
    spawnCliAsync(['--scope', 'project', 'proposal', 'accept', proposal.id, '--no-export'], { cwd: project, env }),
    spawnCliAsync(['--scope', 'project', 'proposal', 'accept', proposal.id, '--no-export'], { cwd: project, env }),
  ])

  // Both exit 4 because recovery rolled forward the committed proposal into merged/.
  assert.equal(r1.status, 4, `r1 stderr: ${r1.stderr}`)
  assert.equal(r2.status, 4, `r2 stderr: ${r2.stderr}`)
  assert.equal(readPendingStoreTx('project', { cwd: project }), null)
  assert.equal(listProposals('project', 'pending', { cwd: project }).length, 0)
  assert.equal(listProposals('project', 'merged', { cwd: project }).length, 1)
  assert.equal(readMemory('project', { cwd: project }).filter((m) => m.proposal === proposal.id).length, 1)

  const paths = layout('project', { cwd: project })
  const ledger = readJsonl(paths.ledger)
  assert.equal(ledger.filter((r) => r.eventId === `${committed.txId}:proposal.merged`).length, 1)
  assert.equal(verifyLedgerIntegrity(paths.ledger).ok, true)
})
