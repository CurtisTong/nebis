/**
 * Recall scan budget on a grown store: 5,000 memory rows (3,000 active,
 * 2,000 retired) and 20,000 ledger rows. Recall reads only memory/usage, so a
 * large audit ledger must not add cost; active rows are parsed/scored while
 * retired rows stay excluded.
 */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const BIN = fileURLToPath(new URL('../bin/nebis.mjs', import.meta.url))
const MEMORY_ROWS = 5000
const ACTIVE_ROWS = 3000
const LEDGER_ROWS = 20000
const BUDGET_MS = 2500

test('recall beats the scan budget on a 5k memory / 20k ledger store and excludes retired rows', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nebis-perf-recall-'))
  const home = path.join(root, 'home')
  const project = path.join(root, 'project')
  fs.mkdirSync(home, { recursive: true })
  fs.mkdirSync(path.join(project, '.git'), { recursive: true })
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const env = { ...process.env, HOME: home, USERPROFILE: home }
  for (const key of ['DSH_PROFILE_DIR', 'NEBIS_TEAM_DIR', 'NEBIS_REMOTE_DIR', 'NEBIS_REMOTE_PROVIDER']) delete env[key]
  const init = spawnSync(process.execPath, [BIN, 'init'], { cwd: project, env, encoding: 'utf8' })
  assert.equal(init.status, 0, init.stderr)
  const store = path.join(project, '.nebis')

  const rows = []
  for (let i = 0; i < MEMORY_ROWS; i += 1) {
    const claim = i === 17
      ? 'run migrations under a per-table lock after backup needle'
      : i === ACTIVE_ROWS + 11
        ? 'retired rule about migrations needle'
        : `Rule ${i} about caching responses and database migrations`
    rows.push(JSON.stringify({
      id: `m-${i}`,
      ts: new Date().toISOString(),
      scope: 'project',
      hashVersion: 2,
      kind: 'rule',
      claim,
      project: null,
      evidence: [],
      status: i < ACTIVE_ROWS ? 'merged' : 'retired',
    }))
  }
  fs.writeFileSync(path.join(store, 'memory.jsonl'), `${rows.join('\n')}\n`)
  const ledger = []
  for (let i = 0; i < LEDGER_ROWS; i += 1) {
    ledger.push(JSON.stringify({ ts: new Date().toISOString(), scope: 'project', event: 'noise', i }))
  }
  fs.writeFileSync(path.join(store, 'ledger.jsonl'), `${ledger.join('\n')}\n`)

  const started = process.hrtime.bigint()
  const res = spawnSync(process.execPath, [BIN, 'recall', 'migrations needle', '--limit', '10', '--json'], {
    cwd: project,
    env,
    encoding: 'utf8',
    timeout: 15000,
  })
  const elapsedMs = Number(process.hrtime.bigint() - started) / 1e6
  assert.equal(res.status, 0, res.stderr)
  const payload = JSON.parse(res.stdout)
  assert.ok(payload.hits.some((hit) => hit.id === 'm-17'), 'active matching memory must be returned')
  assert.equal(payload.hits.some((hit) => hit.id === `m-${ACTIVE_ROWS + 11}`), false, 'retired rows must not be returned')
  assert.ok(elapsedMs < BUDGET_MS, `recall took ${elapsedMs.toFixed(1)}ms (budget ${BUDGET_MS}ms)`)
})
