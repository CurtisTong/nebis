/** SPEC-11: CLI promote reports readiness/blockers aligned with @nebis/registry. */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

const BIN = fileURLToPath(new URL('../bin/nebis.mjs', import.meta.url))

test('promote reports readiness, sources and blocks claims with expired copies', (t) => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'nebis-spec11-')))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const home = path.join(root, 'home')
  const a = path.join(root, 'api')
  const b = path.join(root, 'web')
  fs.mkdirSync(home, { recursive: true })
  for (const project of [a, b]) {
    fs.mkdirSync(path.join(project, '.nebis'), { recursive: true })
    fs.mkdirSync(path.join(project, '.git'), { recursive: true })
  }
  const writeMemory = (rootDir, rows) => {
    fs.writeFileSync(path.join(rootDir, '.nebis', 'memory.jsonl'), rows.map((row) => JSON.stringify(row)).join('\n') + '\n')
  }
  writeMemory(a, [
    { id: 'a1', status: 'merged', kind: 'rule', claim: 'Shared ready rule.', ts: '2026-12-20T00:00:00.000Z',
      evidence: [{ session: 'a-session', step: 1, signal: 'S1' }] },
    { id: 'a2', status: 'merged', kind: 'rule', claim: 'Blocked expired rule.', ts: '2026-12-20T00:00:00.000Z',
      evidence: [{ session: 'a-session-2', step: 1, signal: 'S1' }] },
    { id: 'a3', status: 'merged', kind: 'rule', claim: 'Half active rule.', ts: '2026-12-20T00:00:00.000Z',
      evidence: [{ session: 'a-session-3', step: 1, signal: 'S1' }] },
  ])
  writeMemory(b, [
    { id: 'b1', status: 'merged', kind: 'rule', claim: 'Shared ready rule.', ts: '2026-12-20T00:00:00.000Z',
      evidence: [{ session: 'b-session', step: 1, signal: 'S1' }] },
    { id: 'b2', status: 'merged', kind: 'rule', claim: 'Blocked expired rule.', ts: '2026-12-20T00:00:00.000Z',
      evidence: [{ session: 'b-session-2', step: 1, signal: 'S1' }] },
    { id: 'b3', status: 'merged', kind: 'rule', claim: 'Blocked expired rule.', ts: '2020-01-01T00:00:00.000Z',
      validUntil: '2020-01-02', evidence: [] },
    { id: 'b4', status: 'merged', kind: 'rule', claim: 'Half active rule.', ts: '2020-01-01T00:00:00.000Z',
      validUntil: '2020-01-02', evidence: [] },
  ])
  const env = { ...process.env, HOME: home, USERPROFILE: home }
  for (const name of ['DSH_PROFILE_DIR', 'NEBIS_TEAM_DIR', 'NEBIS_REMOTE_DIR']) delete env[name]
  const run = (args) => spawnSync(process.execPath, [BIN, ...args], { cwd: a, env, encoding: 'utf8' })
  const planned = run(['promote', '--projects', `${a},${b}`, '--json'])
  assert.equal(planned.status, 0, planned.stderr)
  const plan = JSON.parse(planned.stdout)
  const ready = plan.promotions.find((item) => item.claim === 'Shared ready rule.')
  assert.ok(ready, JSON.stringify(plan.promotions))
  assert.equal(ready.readiness, 'ready')
  assert.equal(ready.verificationTier, 'T1')
  assert.equal(ready.evidenceCount, 2)
  assert.equal(ready.blockers.length, 0)
  assert.equal(ready.sources.length, 2)
  assert.deepEqual(ready.sources.map((source) => source.decayStatus).sort(), ['healthy', 'healthy'])

  const blocked = plan.promotions.find((item) => item.claim === 'Blocked expired rule.')
  assert.ok(blocked, JSON.stringify(plan.promotions))
  assert.equal(blocked.readiness, 'blocked')
  assert.deepEqual(blocked.blockers, ['expired-in-source'])
  assert.ok(blocked.sources.some((source) => source.decayStatus === 'expired'))
  assert.ok(plan.skipped.some((item) => item.claim === 'Blocked expired rule.' && item.reason === 'blocked-by-expired-source'))

  // Active in one project, expired in another: still a candidate, but blocked.
  const half = plan.promotions.find((item) => item.claim === 'Half active rule.')
  assert.ok(half, JSON.stringify(plan.promotions))
  assert.equal(half.readiness, 'blocked')
  assert.deepEqual(half.blockers, ['expired-in-source'])
  assert.ok(half.sources.some((source) => source.decayStatus === 'expired'))
  assert.ok(plan.skipped.some((item) => item.claim === 'Half active rule.' && item.reason === 'blocked-by-expired-source'))

  const written = run(['promote', '--projects', `${a},${b}`, '--write', '--json'])
  assert.equal(written.status, 0, written.stderr)
  const userRows = fs.readFileSync(path.join(home, '.nebis', 'memory.jsonl'), 'utf8')
    .split('\n').filter(Boolean).map((line) => JSON.parse(line))
  assert.ok(userRows.some((row) => row.claim === 'Shared ready rule.'))
  assert.ok(!userRows.some((row) => row.claim === 'Blocked expired rule.'))
  assert.ok(!userRows.some((row) => row.claim === 'Half active rule.'))
})
