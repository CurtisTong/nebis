/**
 * N-005: Multi-file Store Transaction Journal & Crash Recovery Tests.
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import {
  beginStoreTx,
  commitStoreTx,
  initScope,
  listProposals,
  moveProposal,
  readPendingStoreTx,
  readSkill,
  recoverStoreTx,
  removeSkill,
  writeProposal,
  writeSkill,
} from '../src/store.mjs'

function makeSandbox(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'nebis-n005-')))
  const project = path.join(root, 'project')
  fs.mkdirSync(path.join(project, '.git'), { recursive: true })
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  initScope('project', { cwd: project })
  return { root, project }
}

test('N-005: crash in prepared phase rolls back partial skill write and clears journal', (t) => {
  const { project } = makeSandbox(t)
  const original = '---\nname: tx-skill\ndescription: original.\n---\n\nOriginal body.\n'
  const modified = '---\nname: tx-skill\ndescription: modified.\n---\n\nModified body.\n'
  writeSkill('project', 'tx-skill', original, { reason: 'seed' }, { cwd: project })

  // Simulate crash after writing modified skill but before commitStoreTx
  beginStoreTx(
    'project',
    {
      op: 'proposal.accept',
      proposalId: 'p-20261224-001',
      proposalScope: 'skill',
      target: 'tx-skill',
      previousSkillText: original,
    },
    { cwd: project },
  )
  writeSkill('project', 'tx-skill', modified, { reason: 'proposal:p-20261224-001' }, { cwd: project })
  assert.equal(readSkill('project', 'tx-skill', { cwd: project }).text, modified)
  assert.equal(readPendingStoreTx('project', { cwd: project })?.phase, 'prepared')

  const rec = recoverStoreTx('project', {
    cwd: project,
    handlers: {
      rollback(tx) {
        if (tx.previousSkillText === null) removeSkill('project', tx.target, { reason: 'tx:rollback' }, { cwd: project })
        else writeSkill('project', tx.target, tx.previousSkillText, { reason: 'tx:rollback' }, { cwd: project })
      },
    },
  })
  assert.equal(rec.recovered, true)
  assert.equal(rec.action, 'rolled_back')
  assert.equal(readSkill('project', 'tx-skill', { cwd: project }).text, original)
  assert.equal(readPendingStoreTx('project', { cwd: project }), null)
})

test('N-005: crash in committed phase rolls forward pending proposal into merged and clears journal', (t) => {
  const { project } = makeSandbox(t)
  const body = '---\nname: tx-added\ndescription: added.\n---\n\nAdded body.\n'
  const proposal = {
    id: 'p-20261224-002',
    scope: 'skill',
    action: 'add',
    target: 'tx-added',
    claim: 'Add tx-added skill',
    confidence: 'high',
    verification: 'before-after',
    beforeAfter: { before: 'a', after: 'b' },
    patch: { before: null, after: body },
    evidence: [{ session: 's1', step: 1, signal: 'S2' }],
  }
  writeProposal('project', proposal, { cwd: project })

  // Simulate crash after skill write + commitStoreTx, before moveProposal
  beginStoreTx(
    'project',
    { op: 'proposal.accept', proposalId: proposal.id, proposalScope: 'skill', target: 'tx-added', previousSkillText: null },
    { cwd: project },
  )
  const written = writeSkill('project', 'tx-added', body, { reason: `proposal:${proposal.id}` }, { cwd: project })
  commitStoreTx(
    'project',
    {
      settleMeta: { reason: 'accepted', risk: 'low', beforeHash: written.before, afterHash: written.after },
    },
    { cwd: project },
  )
  assert.equal(listProposals('project', 'pending', { cwd: project }).length, 1)
  assert.equal(listProposals('project', 'merged', { cwd: project }).length, 0)

  const rec = recoverStoreTx('project', {
    cwd: project,
    handlers: {
      rollForward(tx) {
        moveProposal('project', tx.proposalId, 'pending', 'merged', tx.settleMeta, { cwd: project })
      },
    },
  })
  assert.equal(rec.recovered, true)
  assert.equal(rec.action, 'rolled_forward')
  assert.equal(listProposals('project', 'pending', { cwd: project }).length, 0)
  assert.equal(listProposals('project', 'merged', { cwd: project }).length, 1)
  assert.equal(readPendingStoreTx('project', { cwd: project }), null)
})
