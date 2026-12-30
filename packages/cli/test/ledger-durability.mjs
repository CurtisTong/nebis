/**
 * SPEC-21 / LEDGER-008: durability of store artifacts and rollForward repair.
 *
 * fsync calls are observed by wrapping `fs.fsyncSync` (the store modules import
 * the same `node:fs` object). Power loss itself cannot be simulated in a unit
 * test, so this asserts the write paths actually request durability, and that a
 * committed memory transaction whose row was lost is re-applied by rollForward.
 */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import {
  appendMemory,
  amendMemory,
  appendProposalMemory,
  beginStoreTx,
  commitStoreTx,
  initScope,
  layout,
  listProposals,
  memoryHash,
  moveProposal,
  readMemory,
  readPendingStoreTx,
  writeProposal,
  writeSkill,
} from '../dist/store.js'
import { verifyLedgerIntegrity } from '../dist/ledger.js'
import { readJsonl } from '../dist/util.js'

const BIN = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'nebis.mjs')
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..')

function cleanEnv(home) {
  const env = { ...process.env, HOME: home, USERPROFILE: home }
  for (const key of ['DSH_PROFILE_DIR', 'NEBIS_TEAM_DIR', 'NEBIS_REMOTE_DIR', 'NEBIS_REMOTE_PROVIDER']) delete env[key]
  return env
}

function makeSandbox(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'nebis-ledger-durability-')))
  const home = path.join(root, 'home')
  const project = path.join(root, 'project')
  fs.mkdirSync(home, { recursive: true })
  fs.mkdirSync(path.join(project, '.git'), { recursive: true })
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  initScope('project', { cwd: project, home })
  const env = cleanEnv(home)
  const run = (args, opts = {}) =>
    spawnSync(process.execPath, [BIN, ...args], { cwd: opts.cwd ?? project, env, encoding: 'utf8', timeout: 30000 })
  const paths = layout('project', { cwd: project, home })
  return { root, home, project, env, run, paths, ledger: paths.ledger }
}

function countFsyncs(fn) {
  const original = fs.fsyncSync
  let count = 0
  fs.fsyncSync = (...args) => {
    count += 1
    return original.apply(fs, args)
  }
  try {
    const result = fn()
    return { result, count }
  } finally {
    fs.fsyncSync = original
  }
}

function body(name, text) {
  return `---\nname: ${name}\ndescription: ${name} durability.\n---\n\n${text}\n`
}

test('LEDGER-008: writeSkill fsyncs the version snapshot and SKILL.md', (t) => {
  const { project } = makeSandbox(t)
  const v1 = body('durable-skill', 'Version 1.')
  const v2 = body('durable-skill', 'Version 2.')
  const first = countFsyncs(() => writeSkill('project', 'durable-skill', v1, { reason: 'seed-v1' }, { cwd: project }))
  assert.ok(first.count >= 3, `first writeSkill should fsync SKILL.md, its directory and the ledger (got ${first.count})`)
  const second = countFsyncs(() => writeSkill('project', 'durable-skill', v2, { reason: 'seed-v2' }, { cwd: project }))
  assert.ok(second.count >= 5, `second writeSkill should fsync the version snapshot, SKILL.md, directories and ledger (got ${second.count})`)
  const versions = fs.readdirSync(path.join(layout('project', { cwd: project }).versions, 'durable-skill'))
  assert.ok(versions.includes(`${first.result.after}.md`), 'previous body is snapshotted')
})

test('LEDGER-008: memory append/amend fsync memory.jsonl and its directory', (t) => {
  const { project } = makeSandbox(t)
  const added = countFsyncs(() => appendMemory('project', { claim: 'Durable memory row', status: 'merged', evidence: [] }, { cwd: project }))
  assert.ok(added.count >= 2, `appendMemory should fsync the file and its directory (got ${added.count})`)
  const seed = added.result
  const amended = countFsyncs(() => amendMemory('project', {
    id: 'p-20261229-801',
    action: 'amend',
    memoryId: seed.id,
    baseHash: memoryHash(seed),
    claim: 'Durable amended row',
    evidence: [],
  }, { cwd: project }))
  assert.equal(amended.result.error, undefined)
  assert.ok(amended.count >= 3, `amendMemory should fsync memory.jsonl, its directory and the ledger (got ${amended.count})`)
})

test('LEDGER-008: writeProposal/moveProposal fsync proposal files and directories', (t) => {
  const { project } = makeSandbox(t)
  const proposal = {
    id: 'p-20261229-802',
    scope: 'memory',
    action: 'add',
    target: 'memory',
    claim: 'Durable proposal',
    confidence: 'high',
    evidence: [{ session: 's1', step: 1, signal: 'S2' }],
  }
  const written = countFsyncs(() => writeProposal('project', proposal, { cwd: project }))
  assert.ok(written.count >= 3, `writeProposal should fsync the pending file, its directory and the ledger (got ${written.count})`)
  const moved = countFsyncs(() => moveProposal('project', proposal.id, 'pending', 'merged', { reason: 'accepted' }, { cwd: project }))
  assert.ok(moved.count >= 4, `moveProposal should fsync the merged file, directories and the ledger (got ${moved.count})`)
})

test('LEDGER-008: a committed memory accept whose row was lost is re-applied by rollForward', (t) => {
  const { project, home, run, paths } = makeSandbox(t)
  const proposal = {
    id: 'p-20261229-803',
    scope: 'memory',
    action: 'add',
    target: 'memory',
    claim: 'Memory row that power loss removed',
    confidence: 'high',
    evidence: [{ session: 's1', step: 1, signal: 'S2' }],
  }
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
  commitStoreTx('project', { op: 'proposal.accept', proposalId: proposal.id, proposalScope: 'memory', target: 'memory', settleMeta }, { cwd: project })
  // Crash after merged copy landed and pending was unlinked, and (power loss) the
  // memory row did not survive even though the journal committed.
  fs.writeFileSync(path.join(paths.merged, `${proposal.id}.json`), JSON.stringify({ ...proposal, ...settleMeta, status: 'merged' }, null, 2))
  fs.unlinkSync(path.join(paths.pending, `${proposal.id}.json`))
  fs.writeFileSync(paths.memory, '')
  assert.equal(readMemory('project', { cwd: project }).length, 0)

  const res = run(['--scope', 'project', 'doctor', '--recover-tx', '--write', '--json'])
  assert.equal(res.status, 0, res.stderr)
  const payload = JSON.parse(res.stdout)
  assert.equal(payload.results[0].recovered, true)
  assert.equal(payload.results[0].action, 'rolled_forward')
  assert.equal(readPendingStoreTx('project', { cwd: project }), null)
  const rows = readMemory('project', { cwd: project }).filter((row) => row.proposal === proposal.id)
  assert.equal(rows.length, 1, 'rollForward must re-apply the lost memory row')
  assert.equal(rows[0].status, 'merged')
  assert.equal(readJsonl(paths.ledger).filter((row) => row.event === 'proposal:merged' && row.id === proposal.id).length, 1)
  assert.equal(verifyLedgerIntegrity(paths.ledger).ok, true)
  assert.equal(payload.results[0].reconciliation.ok, true, JSON.stringify(payload.results[0].reconciliation.mismatches))

  const doc = run(['--scope', 'project', 'doctor', '--json'])
  assert.equal(doc.status, 0, doc.stderr)
  assert.equal(JSON.parse(doc.stdout).ledgerReconciliation.project.ok, true)
  assert.equal(listProposals('project', 'merged', { cwd: project }).length, 1)
})

test('LEDGER-008: docs state the restore/fsync boundary and the external-checkpoint link', () => {
  const recovery = fs.readFileSync(path.join(ROOT, 'docs', 'guides', 'recovery.zh-CN.md'), 'utf8')
  const known = fs.readFileSync(path.join(ROOT, 'docs', 'product', 'known-limitations.zh-CN.md'), 'utf8')
  assert.match(recovery, /restore|恢复/, 'recovery guide should cover restore')
  assert.match(recovery, /fsync|断电|持久/, 'recovery guide should state the durability boundary')
  assert.match(recovery, /checkpoint/, 'recovery guide should link restore history to external checkpoints')
  assert.match(known, /restore|恢复/, 'known limitations should mention restore')
  assert.match(known, /checkpoint/, 'known limitations should mention the external checkpoint boundary')
})

test('LEDGER-008: a failed restore is reported non-zero (no silent success) and a retry converges', (t) => {
  const { root, project, run, paths } = makeSandbox(t)
  writeSkill('project', 'restore-skill', body('restore-skill', 'Version 1.'), { reason: 'seed' }, { cwd: project })
  appendMemory('project', { claim: 'Restore claim', status: 'merged', evidence: [] }, { cwd: project })
  const backupDir = path.join(root, 'backup')
  const bak = run(['--scope', 'project', 'ops', 'backup', backupDir, '--write', '--json'])
  assert.equal(bak.status, 0, bak.stderr)
  // Change the store after the backup so restore has work to do.
  writeSkill('project', 'restore-skill', body('restore-skill', 'Version 2.'), { reason: 'change' }, { cwd: project })
  // Block one per-file target with a directory: restore is a sequence of file
  // overwrites, not a cross-file transaction, so it must fail loudly rather
  // than report a completed restore.
  fs.rmSync(paths.memory)
  fs.mkdirSync(paths.memory)
  const failed = run(['--scope', 'project', 'ops', 'restore', backupDir, '--write', '--json'])
  assert.notEqual(failed.status, 0, 'a blocked restore target must make restore fail')
  assert.equal(/"written":\s*true/.test(failed.stdout), false, 'failed restore must not claim it wrote the store')
  assert.equal(/"restored":\s*[1-9]/.test(failed.stdout), false, 'failed restore must not report a restored count')
  fs.rmdirSync(paths.memory)

  const retry = run(['--scope', 'project', 'ops', 'restore', backupDir, '--write', '--json'])
  assert.equal(retry.status, 0, retry.stderr)
  const payload = JSON.parse(retry.stdout)
  assert.equal(payload.written, true)
  assert.equal(readMemory('project', { cwd: project }).length, 1)
  assert.equal(fs.readFileSync(path.join(paths.skills, 'restore-skill', 'SKILL.md'), 'utf8'), body('restore-skill', 'Version 1.'))
})
