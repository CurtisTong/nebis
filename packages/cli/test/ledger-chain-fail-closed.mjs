/**
 * SPEC-21 / LEDGER-006: a damaged hash chain must fail closed. Appending to a
 * ledger whose mid-chain record no longer matches its hash would grow a valid
 * looking suffix onto a broken history. The append must throw ERR_LEDGER_CHAIN,
 * leave the file byte-for-byte unchanged, and allow recovery after the original
 * bytes are restored. Legacy (unchained) ledgers still get their anchor.
 */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import {
  LEDGER_GENESIS_HASH,
  LedgerWriteError,
  appendLedgerRecord,
  ledgerRecordHash,
  verifyLedgerIntegrity,
} from '../dist/ledger.js'
import {
  appendQueue,
  appendLedger,
  initScope,
  layout,
  readSkill,
  writeProposal,
} from '../dist/store.js'
import { readJsonl } from '../dist/util.js'

const BIN = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'nebis.mjs')

function cleanEnv(home) {
  const env = { ...process.env, HOME: home, USERPROFILE: home }
  for (const key of ['DSH_PROFILE_DIR', 'NEBIS_TEAM_DIR', 'NEBIS_REMOTE_DIR', 'NEBIS_REMOTE_PROVIDER']) delete env[key]
  return env
}

function makeSandbox(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'nebis-chain-fail-closed-')))
  const home = path.join(root, 'home')
  const project = path.join(root, 'project')
  fs.mkdirSync(home, { recursive: true })
  fs.mkdirSync(path.join(project, '.git'), { recursive: true })
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  initScope('project', { cwd: project, home })
  const env = cleanEnv(home)
  const run = (args, opts = {}) =>
    spawnSync(process.execPath, [BIN, ...args], {
      cwd: opts.cwd ?? project,
      env,
      encoding: 'utf8',
      timeout: 30000,
    })
  return { root, home, project, env, run, ledger: layout('project', { cwd: project, home }).ledger }
}

function buildLedger(file, count = 3) {
  for (let index = 1; index <= count; index += 1) {
    appendLedgerRecord(file, {
      ts: `2026-12-29T00:00:0${index}.000Z`,
      scope: 'project',
      event: 'audit:synthetic',
      n: index,
    })
  }
}

test('LEDGER-006: mid-chain hash tamper makes appendLedgerRecord throw ERR_LEDGER_CHAIN without touching the file', (t) => {
  const { ledger } = makeSandbox(t)
  buildLedger(ledger, 3)
  const good = fs.readFileSync(ledger)
  const rows = good.toString('utf8').trim().split('\n').map((line) => JSON.parse(line))
  rows[1] = { ...rows[1], n: 'tampered' }
  const tampered = rows.map((row) => JSON.stringify(row)).join('\n') + '\n'
  fs.writeFileSync(ledger, tampered)
  assert.equal(verifyLedgerIntegrity(ledger).ok, false)

  assert.throws(
    () => appendLedgerRecord(ledger, { ts: '2026-12-29T00:00:09.000Z', scope: 'project', event: 'audit:after-tamper' }),
    (err) => {
      assert.ok(err instanceof LedgerWriteError, `expected LedgerWriteError, got ${err?.name}`)
      assert.equal(err.code, 'ERR_LEDGER_CHAIN')
      assert.match(err.message, /ledger hash chain does not verify/)
      return true
    },
  )
  assert.equal(fs.readFileSync(ledger, 'utf8'), tampered, 'refused append must not modify the ledger')
  const after = verifyLedgerIntegrity(ledger)
  assert.equal(after.ok, false)
  assert.ok(after.issues.some((issue) => issue.code === 'ledger-hash-mismatch'))

  // Restoring the original bytes makes the chain valid again and the append continues.
  fs.writeFileSync(ledger, good)
  const appended = appendLedgerRecord(ledger, { ts: '2026-12-29T00:00:09.000Z', scope: 'project', event: 'audit:recovered' })
  assert.equal(appended.seq, 4)
  assert.equal(verifyLedgerIntegrity(ledger).ok, true)
  assert.equal(readJsonl(ledger).at(-1).event, 'audit:recovered')
})

test('LEDGER-006: reordered rows and a broken prevHash are also ERR_LEDGER_CHAIN', (t) => {
  const { ledger } = makeSandbox(t)
  buildLedger(ledger, 3)
  const good = fs.readFileSync(ledger, 'utf8')
  const rows = good.trim().split('\n').map((line) => JSON.parse(line))

  const reordered = [rows[0], rows[2], rows[1]].map((row) => JSON.stringify(row)).join('\n') + '\n'
  fs.writeFileSync(ledger, reordered)
  assert.throws(() => appendLedgerRecord(ledger, { event: 'audit:after-reorder' }), (err) => {
    assert.equal(err.code, 'ERR_LEDGER_CHAIN')
    return true
  })
  assert.equal(fs.readFileSync(ledger, 'utf8'), reordered)

  const brokenPrev = rows.map((row, index) => (index === 2 ? { ...row, prevHash: 'f'.repeat(64) } : row))
  const broken = brokenPrev.map((row) => JSON.stringify(row)).join('\n') + '\n'
  fs.writeFileSync(ledger, broken)
  assert.throws(() => appendLedgerRecord(ledger, { event: 'audit:after-prevhash' }), (err) => {
    assert.equal(err.code, 'ERR_LEDGER_CHAIN')
    return true
  })
  assert.equal(fs.readFileSync(ledger, 'utf8'), broken)
})

test('LEDGER-006: appendLedger and a CLI proposal accept fail closed before mutating the store', (t) => {
  const { project, home, run, ledger } = makeSandbox(t)
  appendQueue('project', {
    id: 'obs-20261229-chain001',
    ts: '2026-12-29T00:00:00.000Z',
    session: 'sess-chain',
    tool: 'claude-code',
    source: 'native-hook',
    project,
    outcome: 'corrected',
    signals: [{ type: 'S2', name: 'explicit', count: 1, categories: { explicit: 1 } }],
  }, { cwd: project })
  const body = '---\nname: chain-skill\ndescription: chain fail closed.\n---\n\nBody.\n'
  const proposal = {
    id: 'p-20261229-301',
    scope: 'skill',
    action: 'add',
    target: 'chain-skill',
    claim: 'add chain-skill',
    confidence: 'high',
    verification: 'before-after',
    beforeAfter: { before: 'old', after: 'new' },
    patch: { before: null, after: body },
    evidence: [{ session: 'sess-chain', step: 1, signal: 'S2' }],
  }
  writeProposal('project', proposal, { cwd: project })
  buildLedger(ledger, 3)
  const rows = fs.readFileSync(ledger, 'utf8').trim().split('\n').map((line) => JSON.parse(line))
  rows[1] = { ...rows[1], event: 'audit:tampered' }
  const tampered = rows.map((row) => JSON.stringify(row)).join('\n') + '\n'
  fs.writeFileSync(ledger, tampered)

  assert.throws(
    () => appendLedger('project', { ts: new Date().toISOString(), event: 'audit:cli-append' }, { cwd: project, home }),
    (err) => err instanceof LedgerWriteError && err.code === 'ERR_LEDGER_CHAIN',
  )
  assert.equal(fs.readFileSync(ledger, 'utf8'), tampered)

  const res = run(['--scope', 'project', 'proposal', 'accept', proposal.id, '--force', '--no-export', '--json'])
  assert.equal(res.status, 3, res.stderr)
  const payload = JSON.parse(res.stdout)
  assert.equal(payload.errorCode, 'ERR_LEDGER_CHAIN')
  assert.equal(readSkill('project', 'chain-skill', { cwd: project }), null, 'store must not be mutated')
  assert.equal(fs.existsSync(path.join(layout('project', { cwd: project, home }).root, '.tx', 'active.json')), false)
  assert.equal(fs.readFileSync(ledger, 'utf8'), tampered, 'ledger must stay untouched')
})

test('LEDGER-006: a legacy unchained ledger still anchors on its first chained append', (t) => {
  const { ledger } = makeSandbox(t)
  fs.writeFileSync(ledger, JSON.stringify({ ts: '2026-12-29T00:00:00.000Z', event: 'legacy:one', n: 1 }) + '\n')
  assert.equal(verifyLedgerIntegrity(ledger).mode, 'legacy')
  assert.equal(verifyLedgerIntegrity(ledger).ok, true)

  const appended = appendLedgerRecord(ledger, { ts: '2026-12-29T00:00:01.000Z', scope: 'project', event: 'chained:one' })
  assert.equal(appended.seq, 2)
  const report = verifyLedgerIntegrity(ledger)
  assert.equal(report.ok, true)
  assert.equal(report.mode, 'chained')
  assert.equal(report.anchoredLegacy, 1)
  const rows = readJsonl(ledger)
  assert.equal(rows[0].event, 'legacy:one')
  assert.equal(rows[1].event, 'ledger:anchor')
  assert.equal(rows[1].prevHash, LEDGER_GENESIS_HASH)
})

test('LEDGER-006: a torn tail is still ERR_LEDGER_TORN, not a chain error', (t) => {
  const { ledger } = makeSandbox(t)
  buildLedger(ledger, 2)
  fs.appendFileSync(ledger, '{"ts":"2026-12-29T00:00:09.000Z","event":"torn')
  assert.throws(() => appendLedgerRecord(ledger, { event: 'audit:after-torn' }), (err) => {
    assert.ok(err instanceof LedgerWriteError)
    assert.equal(err.code, 'ERR_LEDGER_TORN')
    return true
  })
})

test('LEDGER-006: a valid large chained ledger appends without a full re-read regression', (t) => {
  const { ledger } = makeSandbox(t)
  const rows = []
  let prev = LEDGER_GENESIS_HASH
  for (let index = 1; index <= 3000; index += 1) {
    const base = {
      ts: '2026-12-29T00:00:00.000Z',
      scope: 'project',
      event: 'audit:synthetic',
      n: index,
      seq: index,
      prevHash: prev,
      eventId: `evt-${index}`,
    }
    const hash = ledgerRecordHash(base)
    prev = hash
    rows.push(JSON.stringify({ ...base, hash }))
  }
  fs.writeFileSync(ledger, rows.join('\n') + '\n')
  assert.equal(verifyLedgerIntegrity(ledger).ok, true)

  const started = Date.now()
  const appended = appendLedgerRecord(ledger, { ts: '2026-12-29T00:00:01.000Z', scope: 'project', event: 'audit:large' })
  const elapsed = Date.now() - started
  assert.equal(appended.seq, 3001)
  assert.ok(elapsed < 5000, `append to 3000-row ledger took ${elapsed}ms`)
  assert.equal(verifyLedgerIntegrity(ledger).ok, true)
})

test('LEDGER-006: the chain cache does not hide a duplicate eventId inserted after the cached prefix', (t) => {
  const { ledger } = makeSandbox(t)
  appendLedgerRecord(ledger, { ts: '2026-12-29T00:00:01.000Z', scope: 'project', event: 'audit:one', eventId: 'evt-dup-1' })
  appendLedgerRecord(ledger, { ts: '2026-12-29T00:00:02.000Z', scope: 'project', event: 'audit:two', eventId: 'evt-dup-2' })
  // A cache written after the two valid appends exists now. Append a third row
  // with a valid hash/prevHash but an eventId already present in the prefix.
  const rows = fs.readFileSync(ledger, 'utf8').trim().split('\n').map((line) => JSON.parse(line))
  const forged = {
    ts: '2026-12-29T00:00:03.000Z',
    scope: 'project',
    event: 'audit:duplicate',
    seq: 3,
    eventId: 'evt-dup-1',
    prevHash: rows[1].hash,
  }
  const withHash = { ...forged, hash: ledgerRecordHash(forged) }
  fs.appendFileSync(ledger, JSON.stringify(withHash) + '\n')
  assert.equal(verifyLedgerIntegrity(ledger).ok, false, 'duplicate eventId must make the ledger invalid')
  assert.throws(
    () => appendLedgerRecord(ledger, { ts: '2026-12-29T00:00:04.000Z', scope: 'project', event: 'audit:after-dup' }),
    (err) => {
      assert.ok(err instanceof LedgerWriteError)
      assert.equal(err.code, 'ERR_LEDGER_CHAIN')
      return true
    },
  )
})
