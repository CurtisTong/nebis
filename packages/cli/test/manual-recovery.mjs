/**
 * SPEC-21 / LEDGER-003 & LEDGER-004: `doctor --recover-tx --write` must recover
 * VALID committed/prepared journals with the same handlers as `proposal
 * accept/reject/rollback`, instead of archiving them and losing the recovery.
 * CORRUPT/INVALID/UNKNOWN keep the explicit quarantine behaviour; `--abandon`
 * is the only way to discard a VALID journal without recovery.
 */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import {
  amendMemory,
  appendQueue,
  appendProposalMemory,
  beginStoreTx,
  commitStoreTx,
  initScope,
  layout,
  listProposals,
  memoryHash,
  readMemory,
  readPendingStoreTx,
  readSkill,
  retireMemory,
  txJournalPath,
  writeProposal,
  writeSkill,
} from '../dist/store.js'
import { verifyLedgerIntegrity } from '../dist/ledger.js'
import { readJsonl } from '../dist/util.js'

const BIN = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'nebis.mjs')

function cleanEnv(home) {
  const env = { ...process.env, HOME: home, USERPROFILE: home }
  for (const key of ['DSH_PROFILE_DIR', 'NEBIS_TEAM_DIR', 'NEBIS_REMOTE_DIR', 'NEBIS_REMOTE_PROVIDER']) delete env[key]
  return env
}

function makeSandbox(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'nebis-manual-recovery-')))
  const home = path.join(root, 'home')
  const project = path.join(root, 'project')
  fs.mkdirSync(home, { recursive: true })
  fs.mkdirSync(path.join(project, '.git'), { recursive: true })
  t.after(() => {
    try {
      const ledger = path.join(project, '.nebis', 'ledger.jsonl')
      if (fs.existsSync(ledger)) fs.chmodSync(ledger, 0o644)
    } catch { /* best-effort */ }
    fs.rmSync(root, { recursive: true, force: true })
  })
  initScope('project', { cwd: project, home })
  const env = cleanEnv(home)
  const run = (args, opts = {}) =>
    spawnSync(process.execPath, [BIN, ...args], {
      cwd: opts.cwd ?? project,
      env,
      encoding: 'utf8',
      input: opts.input,
      timeout: 30000,
    })
  const paths = layout('project', { cwd: project, home })
  return { root, home, project, env, run, paths, ledger: paths.ledger }
}

function seedObservation(project, session = 'sess-manual-recovery') {
  appendQueue('project', {
    id: `obs-20261229-${session.slice(0, 12)}`,
    ts: '2026-12-29T00:00:00.000Z',
    session,
    tool: 'claude-code',
    source: 'native-hook',
    project,
    outcome: 'corrected',
    signals: [{ type: 'S2', name: 'explicit', count: 1, categories: { explicit: 1 } }],
  }, { cwd: project })
}

function skillBody(name, text) {
  return `---\nname: ${name}\ndescription: ${name} manual recovery skill.\n---\n\n${text}\n`
}

function skillProposal(id, target, action, body, baseHash = null) {
  return {
    id,
    scope: 'skill',
    action,
    target,
    claim: `${action} ${target}`,
    confidence: 'high',
    verification: 'before-after',
    beforeAfter: { before: 'old', after: 'new' },
    patch: { before: baseHash ? 'old' : null, after: body },
    ...(baseHash ? { baseHash } : {}),
    evidence: [{ session: 'sess-manual-recovery', step: 1, signal: 'S2' }],
  }
}

function memoryProposal(id, action, extra = {}) {
  return {
    id,
    scope: 'memory',
    action,
    target: 'memory',
    claim: `Memory ${action} for ${id}`,
    confidence: 'high',
    evidence: [{ session: 'sess-manual-recovery', step: 1, signal: 'S2' }],
    ...extra,
  }
}

function accept(run, id) {
  return run(['--scope', 'project', 'proposal', 'accept', id, '--force', '--no-export', '--json'])
}

function events(ledger) {
  return readJsonl(ledger).map((row) => row.event)
}

function countEvents(ledger, event, predicate = () => true) {
  return readJsonl(ledger).filter((row) => row.event === event && predicate(row)).length
}

function assertReconciled(run, project, home) {
  const res = run(['--scope', 'project', 'doctor', '--json'])
  assert.equal(res.status, 0, res.stderr)
  const doc = JSON.parse(res.stdout)
  assert.equal(doc.ledgerReconciliation.project.ok, true, JSON.stringify(doc.ledgerReconciliation.project.mismatches))
  assert.equal(verifyLedgerIntegrity(layout('project', { cwd: project, home }).ledger).ok, true)
  return doc
}

function recoverTx(run, extra = []) {
  return run(['--scope', 'project', 'doctor', '--recover-tx', '--write', '--json', ...extra])
}

test('LEDGER-003: VALID committed journal with merged file but missing proposal:merged rolls forward', (t) => {
  const { project, home, run, ledger, paths } = makeSandbox(t)
  seedObservation(project)
  const proposal = memoryProposal('p-20261229-201', 'add')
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
  // Crash after the merged copy landed and pending was unlinked, before the ledger event.
  const pendingFile = path.join(paths.pending, `${proposal.id}.json`)
  const mergedFile = path.join(paths.merged, `${proposal.id}.json`)
  fs.writeFileSync(mergedFile, JSON.stringify({ ...JSON.parse(fs.readFileSync(pendingFile, 'utf8')), ...settleMeta, status: 'merged' }, null, 2))
  fs.unlinkSync(pendingFile)

  const res = recoverTx(run)
  assert.equal(res.status, 0, res.stderr)
  const payload = JSON.parse(res.stdout)
  assert.equal(payload.results[0].recovered, true)
  assert.equal(payload.results[0].action, 'rolled_forward')
  assert.equal(payload.results[0].reconciliation.ok, true)
  assert.equal(readPendingStoreTx('project', { cwd: project }), null)
  assert.equal(countEvents(ledger, 'proposal:merged', (row) => row.id === proposal.id), 1)
  assert.equal(countEvents(ledger, 'proposal:merged', (row) => row.eventId === `${committed.txId}:proposal.merged`), 1)
  assert.equal(readMemory('project', { cwd: project }).find((row) => row.id === entry.id)?.status, 'merged')
  assertReconciled(run, project, home)
  // A second run is a no-op and never duplicates the event.
  const again = recoverTx(run)
  assert.equal(again.status, 0, again.stderr)
  assert.deepEqual(JSON.parse(again.stdout).results, [])
  assert.equal(countEvents(ledger, 'proposal:merged', (row) => row.id === proposal.id), 1)
})

test('LEDGER-003: VALID committed skill accept backfills a missing skill:write and settles once', (t) => {
  const { project, home, run, ledger, paths } = makeSandbox(t)
  seedObservation(project)
  const body = skillBody('committed-skill', 'Body v1.')
  const proposal = skillProposal('p-20261229-202', 'committed-skill', 'add', body)
  writeProposal('project', proposal, { cwd: project })
  const tx = beginStoreTx('project', {
    op: 'proposal.accept',
    proposalId: proposal.id,
    proposalScope: 'skill',
    target: 'committed-skill',
    previousSkillText: null,
  }, { cwd: project })
  // The skill landed (with an unrelated seed reason), then the journal committed
  // and the merged file moved, but skill:write for this proposal and
  // proposal:merged are both missing from the ledger.
  const written = writeSkill('project', 'committed-skill', body, { reason: 'seed-before-accept' }, { cwd: project })
  const settleMeta = { reason: 'accepted', risk: 'low', beforeHash: written.before, afterHash: written.after, memoryId: null }
  commitStoreTx('project', {
    op: 'proposal.accept',
    proposalId: proposal.id,
    proposalScope: 'skill',
    target: 'committed-skill',
    settleMeta,
  }, { cwd: project })
  const pendingFile = path.join(paths.pending, `${proposal.id}.json`)
  const mergedFile = path.join(paths.merged, `${proposal.id}.json`)
  fs.writeFileSync(mergedFile, JSON.stringify({ ...JSON.parse(fs.readFileSync(pendingFile, 'utf8')), ...settleMeta, status: 'merged' }, null, 2))
  fs.unlinkSync(pendingFile)

  const res = recoverTx(run)
  assert.equal(res.status, 0, res.stderr)
  assert.equal(JSON.parse(res.stdout).results[0].action, 'rolled_forward')
  assert.equal(countEvents(ledger, 'skill:write', (row) => row.skill === 'committed-skill' && row.reason === `proposal:${proposal.id}`), 1)
  assert.equal(countEvents(ledger, 'proposal:merged', (row) => row.id === proposal.id), 1)
  assert.equal(readSkill('project', 'committed-skill', { cwd: project })?.text, body)
  assert.equal(readPendingStoreTx('project', { cwd: project }), null)
  assertReconciled(run, project, home)
})

test('LEDGER-004: VALID prepared skill journal rolls back before rejecting', (t) => {
  const { project, home, run, ledger } = makeSandbox(t)
  seedObservation(project)
  const body = skillBody('prepared-skill', 'Uncommitted body.')
  const proposal = skillProposal('p-20261229-203', 'prepared-skill', 'add', body)
  writeProposal('project', proposal, { cwd: project })
  const tx = beginStoreTx('project', {
    op: 'proposal.accept',
    proposalId: proposal.id,
    proposalScope: 'skill',
    target: 'prepared-skill',
    previousSkillText: null,
  }, { cwd: project })
  writeSkill('project', 'prepared-skill', body, { reason: `proposal:${proposal.id}` }, { cwd: project })
  assert.ok(readSkill('project', 'prepared-skill', { cwd: project }))

  const res = recoverTx(run)
  assert.equal(res.status, 0, res.stderr)
  const payload = JSON.parse(res.stdout)
  assert.equal(payload.results[0].recovered, true)
  assert.equal(payload.results[0].action, 'rolled_back')
  assert.equal(readSkill('project', 'prepared-skill', { cwd: project }), null, 'uncommitted skill must be removed')
  assert.equal(readPendingStoreTx('project', { cwd: project }), null)
  assert.equal(countEvents(ledger, 'skill:removed', (row) => row.skill === 'prepared-skill' && row.txId === tx.txId), 1)
  assert.deepEqual(listProposals('project', 'pending', { cwd: project }).map((p) => p.id), [proposal.id])
  assertReconciled(run, project, home)

  const rejected = run(['--scope', 'project', 'proposal', 'reject', proposal.id, '--reason', 'aborted', '--json'])
  assert.equal(rejected.status, 0, rejected.stderr)
  assert.equal(readSkill('project', 'prepared-skill', { cwd: project }), null)
  assert.deepEqual(listProposals('project', 'rejected', { cwd: project }).map((p) => p.id), [proposal.id])
  assertReconciled(run, project, home)
})

test('LEDGER-004: VALID prepared memory add rolls back the uncommitted row and retry accept works', (t) => {
  const { project, home, run, ledger } = makeSandbox(t)
  seedObservation(project)
  const proposal = memoryProposal('p-20261229-204', 'add')
  writeProposal('project', proposal, { cwd: project })
  const tx = beginStoreTx('project', {
    op: 'proposal.accept',
    proposalId: proposal.id,
    proposalScope: 'memory',
    target: 'memory',
    action: 'add',
  }, { cwd: project })
  appendProposalMemory('project', proposal, project, { cwd: project, txId: tx.txId, opSeq: 1 })
  assert.equal(readMemory('project', { cwd: project }).find((row) => row.proposal === proposal.id)?.status, 'pending')

  const res = recoverTx(run)
  assert.equal(res.status, 0, res.stderr)
  assert.equal(JSON.parse(res.stdout).results[0].action, 'rolled_back')
  assert.equal(readMemory('project', { cwd: project }).find((row) => row.proposal === proposal.id), undefined, 'uncommitted memory row is removed')
  assert.equal(countEvents(ledger, 'tx:rollback', (row) => row.txId === tx.txId), 1)
  assert.equal(readPendingStoreTx('project', { cwd: project }), null)
  assert.deepEqual(listProposals('project', 'pending', { cwd: project }).map((p) => p.id), [proposal.id])
  assertReconciled(run, project, home)

  const retry = accept(run, proposal.id)
  assert.equal(retry.status, 0, retry.stderr)
  const live = readMemory('project', { cwd: project }).filter((row) => row.proposal === proposal.id && row.status === 'merged')
  assert.equal(live.length, 1)
  assert.equal(countEvents(ledger, 'proposal:merged', (row) => row.id === proposal.id), 1)
  assertReconciled(run, project, home)
})

test('LEDGER-004: VALID prepared memory amend/retire restore the pre-transaction row', (t) => {
  const { project, home, run, ledger } = makeSandbox(t)
  seedObservation(project)
  const add = memoryProposal('p-20261229-205', 'add')
  writeProposal('project', add, { cwd: project })
  assert.equal(accept(run, add.id).status, 0)
  const seed = readMemory('project', { cwd: project }).find((row) => row.proposal === add.id)

  // Prepared amend: old row superseded, replacement pending, no ledger event.
  const amend = memoryProposal('p-20261229-206', 'amend', {
    memoryId: seed.id,
    baseHash: memoryHash(seed),
    claim: 'Prepared amend claim.',
  })
  writeProposal('project', amend, { cwd: project })
  const amendTx = beginStoreTx('project', {
    op: 'proposal.accept',
    proposalId: amend.id,
    proposalScope: 'memory',
    target: 'memory',
    action: 'amend',
  }, { cwd: project })
  const amended = amendMemory('project', amend, { cwd: project, txId: amendTx.txId, opSeq: 1 })
  assert.equal(amended.error, undefined)
  const pendingReplacement = readMemory('project', { cwd: project }).find((row) => row.txId === amendTx.txId)
  assert.equal(pendingReplacement?.status, 'pending')

  const amendRes = recoverTx(run)
  assert.equal(amendRes.status, 0, amendRes.stderr)
  const afterAmend = readMemory('project', { cwd: project })
  assert.equal(afterAmend.find((row) => row.id === seed.id)?.status, 'merged')
  assert.equal(afterAmend.find((row) => row.id === pendingReplacement.id), undefined, 'uncommitted amend replacement is removed')
  assert.equal(readPendingStoreTx('project', { cwd: project }), null)
  assertReconciled(run, project, home)

  // Prepared retire: row stays active (merged) with a pending-retire marker,
  // no memory:retire event, so recall/export do not lose the old claim.
  const retire = memoryProposal('p-20261229-207', 'retire', { memoryId: seed.id, baseHash: memoryHash(seed) })
  writeProposal('project', retire, { cwd: project })
  const retireTx = beginStoreTx('project', {
    op: 'proposal.accept',
    proposalId: retire.id,
    proposalScope: 'memory',
    target: 'memory',
    action: 'retire',
  }, { cwd: project })
  const retired = retireMemory('project', retire, { cwd: project, txId: retireTx.txId, opSeq: 1 })
  assert.equal(retired.error, undefined)
  const pendingRetire = readMemory('project', { cwd: project }).find((row) => row.id === seed.id)
  assert.equal(pendingRetire?.status, 'merged')
  assert.equal(pendingRetire?.pendingRetireBy, retire.id)

  const retireRes = recoverTx(run)
  assert.equal(retireRes.status, 0, retireRes.stderr)
  const restored = readMemory('project', { cwd: project }).find((row) => row.id === seed.id)
  assert.equal(restored?.status, 'merged')
  assert.equal(restored?.retiredBy, undefined)
  assert.equal(restored?.pendingRetireBy, undefined)
  assert.equal(readPendingStoreTx('project', { cwd: project }), null)
  assert.equal(countEvents(ledger, 'tx:rollback', (row) => row.txId === retireTx.txId), 1)
  assertReconciled(run, project, home)
})

test('LEDGER-004: prepared memory crash then proposal reject rolls back the uncommitted row and succeeds', (t) => {
  const { project, home, run, ledger } = makeSandbox(t)
  seedObservation(project)
  const proposal = memoryProposal('p-20261229-208', 'add')
  writeProposal('project', proposal, { cwd: project })
  // Legacy-style row (no txId) written before the journal committed.
  appendProposalMemory('project', proposal, project, { cwd: project })
  beginStoreTx('project', {
    op: 'proposal.accept',
    proposalId: proposal.id,
    proposalScope: 'memory',
    target: 'memory',
    action: 'add',
  }, { cwd: project })
  assert.equal(readMemory('project', { cwd: project }).find((row) => row.proposal === proposal.id)?.status, 'merged')

  const rejected = run(['--scope', 'project', 'proposal', 'reject', proposal.id, '--reason', 'aborted', '--json'])
  assert.equal(rejected.status, 0, rejected.stderr)
  assert.equal(readMemory('project', { cwd: project }).find((row) => row.proposal === proposal.id), undefined)
  assert.deepEqual(listProposals('project', 'rejected', { cwd: project }).map((p) => p.id), [proposal.id])
  assert.equal(readPendingStoreTx('project', { cwd: project }), null)
  assert.equal(countEvents(ledger, 'proposal:rejected', (row) => row.id === proposal.id), 1)
  assertReconciled(run, project, home)
})

test('LEDGER-004: CORRUPT journal keeps quarantine behaviour and reports possible partial state', (t) => {
  const { project, run, ledger, paths } = makeSandbox(t)
  const journal = txJournalPath('project', { cwd: project })
  fs.mkdirSync(path.dirname(journal), { recursive: true })
  const corrupt = '{corrupted-manual-recovery'
  fs.writeFileSync(journal, corrupt, 'utf8')

  const res = recoverTx(run)
  assert.equal(res.status, 0, res.stderr)
  const payload = JSON.parse(res.stdout)
  const entry = payload.results[0]
  assert.equal(entry.quarantined, true)
  assert.equal(entry.state, 'CORRUPT')
  assert.equal(entry.abandoned, false)
  assert.equal(fs.readFileSync(entry.archivedFile, 'utf8'), corrupt)
  assert.equal(fs.existsSync(journal), false)
  assert.ok(entry.reconciliation, 'quarantine result must include reconciliation')
  assert.equal(countEvents(ledger, 'tx:quarantined', (row) => row.state === 'CORRUPT'), 1)
  assert.match(res.stdout, /recovery abandoned/)
})

test('LEDGER-003: --abandon is the only way to discard a VALID journal without recovery', (t) => {
  const { project, home, run, ledger, paths } = makeSandbox(t)
  seedObservation(project)
  const proposal = memoryProposal('p-20261229-209', 'add')
  writeProposal('project', proposal, { cwd: project })
  const tx = beginStoreTx('project', {
    op: 'proposal.accept',
    proposalId: proposal.id,
    proposalScope: 'memory',
    target: 'memory',
    action: 'add',
  }, { cwd: project })
  const entry = appendProposalMemory('project', proposal, project, { cwd: project, txId: tx.txId, opSeq: 1 })
  const settleMeta = { reason: 'accepted', risk: 'low', memoryId: entry.id }
  commitStoreTx('project', { op: 'proposal.accept', proposalId: proposal.id, proposalScope: 'memory', target: 'memory', settleMeta }, { cwd: project })
  // Crash before the merged file/ledger event.
  fs.writeFileSync(path.join(paths.merged, `${proposal.id}.json`), JSON.stringify({ ...proposal, ...settleMeta, status: 'merged' }, null, 2))
  fs.unlinkSync(path.join(paths.pending, `${proposal.id}.json`))

  // Without --abandon, doctor recovers instead of archiving.
  const dry = run(['--scope', 'project', 'doctor', '--recover-tx', '--json'])
  assert.equal(dry.status, 0, dry.stderr)
  assert.equal(JSON.parse(dry.stdout).results[0].action, 'would-roll-forward')
  assert.equal(fs.existsSync(txJournalPath('project', { cwd: project })), true)

  // Rebuild the committed journal to test the forced path.
  commitStoreTx('project', { op: 'proposal.accept', proposalId: proposal.id, proposalScope: 'memory', target: 'memory', settleMeta }, { cwd: project })
  const res = recoverTx(run, ['--abandon'])
  assert.equal(res.status, 0, res.stderr)
  const payload = JSON.parse(res.stdout)
  assert.equal(payload.results[0].quarantined, true)
  assert.equal(payload.results[0].abandoned, true)
  assert.equal(payload.results[0].state, 'VALID')
  assert.equal(fs.existsSync(txJournalPath('project', { cwd: project })), false)
  assert.equal(countEvents(ledger, 'tx:quarantined', (row) => row.state === 'VALID'), 1)
  assert.equal(payload.results[0].reconciliation.ok, false, 'abandoning recovery leaves the drift visible')
  assert.ok(payload.results[0].reconciliation.mismatches.some((item) => item.code === 'missing-merged-event'))
  assert.equal(countEvents(ledger, 'proposal:merged', (row) => row.id === proposal.id), 0)
  assert.match(res.stdout, /forced --abandon/)
})

test('LEDGER-003: VALID committed journal with a torn ledger keeps the journal and exits non-zero', (t) => {
  const { project, home, run, ledger, paths } = makeSandbox(t)
  seedObservation(project)
  const proposal = memoryProposal('p-20261229-210', 'add')
  writeProposal('project', proposal, { cwd: project })
  const tx = beginStoreTx('project', {
    op: 'proposal.accept',
    proposalId: proposal.id,
    proposalScope: 'memory',
    target: 'memory',
    action: 'add',
  }, { cwd: project })
  const entry = appendProposalMemory('project', proposal, project, { cwd: project, txId: tx.txId, opSeq: 1 })
  const settleMeta = { reason: 'accepted', risk: 'low', memoryId: entry.id }
  commitStoreTx('project', { op: 'proposal.accept', proposalId: proposal.id, proposalScope: 'memory', target: 'memory', settleMeta }, { cwd: project })
  fs.writeFileSync(path.join(paths.merged, `${proposal.id}.json`), JSON.stringify({ ...proposal, ...settleMeta, status: 'merged' }, null, 2))
  fs.unlinkSync(path.join(paths.pending, `${proposal.id}.json`))
  fs.appendFileSync(ledger, '{"ts":"2026-12-29T00:00:00.000Z","event":"torn')

  const res = recoverTx(run)
  assert.equal(res.status, 3, res.stderr)
  const payload = JSON.parse(res.stdout)
  assert.equal(payload.results[0].recovered, false)
  assert.equal(payload.results[0].quarantined, false)
  assert.match(payload.results[0].message, /journal was kept/)
  assert.equal(fs.existsSync(txJournalPath('project', { cwd: project })), true, 'journal must be retained when recovery fails')
  assert.equal(readPendingStoreTx('project', { cwd: project })?.phase, 'committed')

  // Repair the ledger, then recovery completes and settles the merge once.
  const repair = run(['--scope', 'project', 'doctor', '--repair-ledger', '--write', '--json'])
  assert.equal(repair.status, 0, repair.stderr)
  const retry = recoverTx(run)
  assert.equal(retry.status, 0, retry.stderr)
  assert.equal(readPendingStoreTx('project', { cwd: project }), null)
  assert.equal(countEvents(ledger, 'proposal:merged', (row) => row.id === proposal.id), 1)
  assertReconciled(run, project, home)
})

test('LEDGER-004: VALID prepared memory rollback with read-only ledger retains the journal and retries cleanly', (t) => {
  const { project, home, run, ledger } = makeSandbox(t)
  seedObservation(project)
  const proposal = memoryProposal('p-20261229-211', 'add')
  writeProposal('project', proposal, { cwd: project })
  const tx = beginStoreTx('project', {
    op: 'proposal.accept',
    proposalId: proposal.id,
    proposalScope: 'memory',
    target: 'memory',
    action: 'add',
  }, { cwd: project })
  appendProposalMemory('project', proposal, project, { cwd: project, txId: tx.txId, opSeq: 1 })
  fs.chmodSync(ledger, 0o444)

  const first = recoverTx(run)
  assert.equal(first.status, 3, first.stderr)
  assert.equal(JSON.parse(first.stdout).results[0].recovered, false)
  assert.equal(readPendingStoreTx('project', { cwd: project })?.phase, 'prepared')
  assert.equal(readMemory('project', { cwd: project }).find((row) => row.proposal === proposal.id)?.status, 'pending', 'memory is not mutated before the tx:rollback audit row lands')

  fs.chmodSync(ledger, 0o644)
  const second = recoverTx(run)
  assert.equal(second.status, 0, second.stderr)
  assert.equal(JSON.parse(second.stdout).results[0].action, 'rolled_back')
  assert.equal(readPendingStoreTx('project', { cwd: project }), null)
  assert.equal(readMemory('project', { cwd: project }).find((row) => row.proposal === proposal.id), undefined)
  assert.equal(countEvents(ledger, 'tx:rollback', (row) => row.txId === tx.txId), 1)
  assertReconciled(run, project, home)
})
