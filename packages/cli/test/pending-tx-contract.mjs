import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import {
  appendQueue,
  beginStoreTx,
  initScope,
  layout,
  writeBatch,
  writeSkill,
} from '../dist/store.js'

const cliRoot = fileURLToPath(new URL('..', import.meta.url))
const cliBin = path.join(cliRoot, 'bin', 'nebis.mjs')
const srcDir = path.join(cliRoot, 'src')

function makeSandbox(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'nebis-tx-contract-')))
  const home = path.join(root, 'home')
  const project = path.join(root, 'project')
  fs.mkdirSync(home, { recursive: true })
  fs.mkdirSync(path.join(project, '.git'), { recursive: true })
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const env = { ...process.env, HOME: home, USERPROFILE: home }
  for (const key of ['DSH_PROFILE_DIR', 'NEBIS_TEAM_DIR', 'NEBIS_REMOTE_DIR', 'NEBIS_REMOTE_PROVIDER']) delete env[key]
  initScope('project', { cwd: project, home })
  const run = (args, { input, cwd = project } = {}) =>
    spawnSync(process.execPath, [cliBin, ...args], {
      cwd,
      env,
      input: input === undefined ? undefined : JSON.stringify(input),
      encoding: 'utf8',
      timeout: 15000,
    })
  return { root, home, project, env, run }
}

function leavePendingTx(project) {
  return beginStoreTx(
    'project',
    {
      op: 'proposal.accept',
      proposalId: 'p-20261226-001',
      proposalScope: 'skill',
      target: 'guarded-skill',
      previousSkillText: null,
    },
    { cwd: project },
  )
}

test('P1 contract: every durable store write command refuses a pending transaction journal', (t) => {
  const { project, run } = makeSandbox(t)
  const v1 = '---\nname: guarded-skill\ndescription: v1.\n---\n\nV1.\n'
  const v2 = '---\nname: guarded-skill\ndescription: v2.\n---\n\nV2.\n'
  writeSkill('project', 'guarded-skill', v1, { reason: 'seed-v1' }, { cwd: project })
  const w2 = writeSkill('project', 'guarded-skill', v2, { reason: 'seed-v2' }, { cwd: project })
  writeBatch(
    'project',
    { id: 'b-contract-open', created: new Date().toISOString(), reason: 'contract', records: [], attempts: 0 },
    { cwd: project },
  )
  const propFile = path.join(project, 'proposal.json')
  fs.writeFileSync(
    propFile,
    JSON.stringify({
      id: 'p-20261226-002',
      scope: 'memory',
      action: 'add',
      target: 'memory.jsonl',
      claim: 'Never skip tx checks',
      confidence: 'high',
      evidence: [{ session: 's1', step: 1, signal: 'S2' }],
    }),
    'utf8',
  )
  const tx = leavePendingTx(project)
  const ledgerBefore = fs.readFileSync(layout('project', { cwd: project }).ledger, 'utf8')
  const batchBefore = fs.readFileSync(layout('project', { cwd: project }).batch, 'utf8')

  const cases = [
    ['gc', ['--scope', 'project', 'gc', '--write']],
    ['versions --restore', ['--scope', 'project', 'versions', 'guarded-skill', '--restore', w2.before]],
    ['audit --rollback', ['--scope', 'project', 'audit', '--rollback']],
    ['propose', ['--scope', 'project', 'propose', '--file', propFile]],
    ['import --write', ['--scope', 'project', 'import', '--draft', '--write', '--tool', 'manual'], { claim: 'Always run tests' }],
    ['export --write', ['--scope', 'project', 'export', '--write', '--tool', 'claude-code']],
    ['usage', ['--scope', 'project', 'usage', 'skill', 'guarded-skill']],
    ['usage --any-scope', ['--scope', 'project', 'usage', 'skill', 'guarded-skill', '--any-scope']],
    ['reflect read', ['--scope', 'project', 'reflect', '--json']],
    ['reflect --done', ['--scope', 'project', 'reflect', '--done']],
    ['reflect --cancel', ['--scope', 'project', 'reflect', '--cancel']],
    ['add', ['--scope', 'project', 'add', 'Always verify before shipping']],
  ]
  for (const [label, args, input] of cases) {
    const res = run(args, { input })
    assert.equal(res.status, 3, `${label}: expected exit 3, got ${res.status}\nstdout: ${res.stdout}\nstderr: ${res.stderr}`)
    assert.match(res.stderr, /unfinished store transaction/, `${label} must report the pending transaction`)
  }

  // Read-only views keep working while the journal is unresolved.
  for (const args of [
    ['--scope', 'project', 'recall', 'guard'],
    ['--scope', 'project', 'status', '--json'],
    ['--scope', 'project', 'doctor', '--json'],
    ['--scope', 'project', 'proposal', 'list', '--json'],
    ['--scope', 'project', 'skills', '--json'],
  ]) {
    const res = run(args)
    assert.equal(res.status, 0, `${args.join(' ')} should stay read-only and succeed: ${res.stderr}`)
  }
  const doctor = JSON.parse(run(['--scope', 'project', 'doctor', '--json']).stdout)
  assert.ok(doctor.defects.pendingTransactions.some((item) => item.txId === tx.txId))

  // Refused writes did not alter durable state.
  assert.equal(fs.readFileSync(layout('project', { cwd: project }).ledger, 'utf8'), ledgerBefore)
  assert.equal(fs.readFileSync(layout('project', { cwd: project }).batch, 'utf8'), batchBefore)
  assert.equal(fs.existsSync(path.join(layout('project', { cwd: project }).pending, 'p-20261226-002.json')), false)
})

test('P1 contract: opening a new reflection batch is blocked by a pending transaction', (t) => {
  const { project, run } = makeSandbox(t)
  appendQueue(
    'project',
    {
      ts: new Date().toISOString(),
      source: 'plugin',
      tool: 'claude-code',
      session: 's-tx',
      outcome: 'failed',
      signals: [{ type: 'S1', name: 'tool_error', count: 1, refs: [] }],
      artifacts: { skills_used: [], files_written: 0 },
      tokens: { in: 1, out: 1 },
    },
    { cwd: project },
  )
  leavePendingTx(project)
  const res = run(['--scope', 'project', 'reflect', '--json'])
  assert.equal(res.status, 3, res.stderr)
  assert.match(res.stderr, /unfinished store transaction/)
  assert.equal(fs.existsSync(path.join(project, '.nebis', 'batch.json')), false)
})

test('P1 contract: every module that mutates durable product state either guards pending tx or has a documented exemption', () => {
  const durableMutator = /\b(?:writeProposal|writeSkill|removeSkill|appendMemory|amendMemory|retireMemory|rollbackMemoryProposal|appendProposalMemory|moveProposal|writeBatch|resetCounter|appendUsage)\s*\(/
  // Modules that mutate storage only underneath a guarded caller, or that are
  // deliberately best-effort capture/diagnostic paths which must never block a
  // host turn. Each exemption names why it is safe.
  const exempt = {
    'store.ts': 'storage primitives; callers own their mutations',
    'store-core.ts': 'storage primitives; callers own their mutations',
    'store-records.ts': 'storage primitives; callers own their mutations',
    'store-memory.ts': 'storage primitives; callers own their mutations',
    'store-lock.ts': 'lock/tx primitives',
    'proposal-apply.ts': 'internal accept/reject settlement called under proposal.js lock after recovery',
    'proposal.ts': 'proposal commands recover or guard the tx journal before mutating',
    'views.ts': 'rollback helper called from guarded audit and recovered proposal commands',
    'tx-recovery.ts': 'shared recovery handlers invoked under the store lock after proposal commands recover the journal (or by doctor --recover-tx after inspecting the VALID journal)',
    'export.ts': 'skill generators called from guarded export/add/reflect paths',
    'commands-hook.ts': 'capture path is best-effort and must not stall the host on a store tx',
    'decisions.ts': 'diagnostic sidecar write is best-effort',
    'recall.ts': 'exposure diagnostics are not product state',
    'lifecycle.ts': 'no durable mutation (name appears in comments)',
    'export-links.ts': 'no durable mutation (name appears in comments)',
  }
  const guarded = /assertNoPendingStoreTx|guardPendingTx|recoverStoreTx/
  const missing = []
  const sourceFiles = fs.readdirSync(srcDir).filter((file) => file.endsWith('.js') || file.endsWith('.ts'))
  assert.ok(sourceFiles.length >= 100, 'pending-tx contract scan must cover packages/cli/src modules')
  for (const name of sourceFiles) {
    const source = fs.readFileSync(path.join(srcDir, name), 'utf8')
    const hasCall = source
      .split('\n')
      .filter((line) => !line.trimStart().startsWith('//') && !line.trimStart().startsWith('*') && !line.includes(' import '))
      .some((line) => durableMutator.test(line))
    if (!hasCall) continue
    if (name in exempt) continue
    if (guarded.test(source)) continue
    missing.push(name)
  }
  assert.deepEqual(missing, [], `store write modules without a pending-tx guard or documented exemption: ${missing.join(', ')}`)
})
