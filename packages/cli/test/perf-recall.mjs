/**
 * Recall scan budget on grown stores.
 *
 * `memory.jsonl` has no derived index: recall parses memory rows linearly and
 * filters retired ones. These fixtures pin two offline scales (5k and 20k rows)
 * with a large unrelated ledger, and assert both absolute budgets and a growth
 * ceiling. See README "Scale and memory-index deferral" for the measured
 * thresholds and when to revisit an index.
 */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const BIN = fileURLToPath(new URL('../bin/nebis.mjs', import.meta.url))

const SMALL = {
  label: '5k memory / 20k ledger',
  memoryRows: 5000,
  activeRows: 3000,
  ledgerRows: 20000,
  budgetMs: 2500,
}

const LARGE = {
  label: '20k memory / 80k ledger',
  memoryRows: 20000,
  activeRows: 12000,
  ledgerRows: 80000,
  budgetMs: 6000,
}

// A 4x larger memory dataset should stay close to linear. Allow generous CI
// jitter while still catching an accidental N^2 scan or repeated full pass.
const GROWTH_FACTOR = 8
const GROWTH_FLOOR_MS = 3000

function makeStore(t, { memoryRows, activeRows, ledgerRows }) {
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
  for (let i = 0; i < memoryRows; i += 1) {
    const claim = i === 17
      ? 'run migrations under a per-table lock after backup needle'
      : i === activeRows + 11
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
      status: i < activeRows ? 'merged' : 'retired',
    }))
  }
  fs.writeFileSync(path.join(store, 'memory.jsonl'), `${rows.join('\n')}\n`)
  // Deliberately large: recall must not read or parse the append-only ledger.
  const ledger = []
  for (let i = 0; i < ledgerRows; i += 1) {
    ledger.push(JSON.stringify({ ts: new Date().toISOString(), scope: 'project', event: 'noise', i }))
  }
  fs.writeFileSync(path.join(store, 'ledger.jsonl'), `${ledger.join('\n')}\n`)
  return { root, home, project, env, store }
}

function timedRecall(t, scenario) {
  const { project, env } = makeStore(t, scenario)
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
  assert.equal(
    payload.hits.some((hit) => hit.id === `m-${scenario.activeRows + 11}`),
    false,
    'retired rows must not be returned',
  )
  assert.ok(elapsedMs < scenario.budgetMs, `${scenario.label}: recall took ${elapsedMs.toFixed(1)}ms (budget ${scenario.budgetMs}ms)`)
  t.diagnostic(`${scenario.label}: recall ${elapsedMs.toFixed(1)}ms (budget ${scenario.budgetMs}ms)`)
  return elapsedMs
}

let smallElapsedMs = null

test('recall beats the scan budget on a 5k memory / 20k ledger store and excludes retired rows', (t) => {
  smallElapsedMs = timedRecall(t, SMALL)
})

test('recall stays within budget and near-linear on a 20k memory / 80k ledger store', (t) => {
  const elapsedMs = timedRecall(t, LARGE)
  if (smallElapsedMs !== null) {
    const ceiling = Math.max(smallElapsedMs * GROWTH_FACTOR, GROWTH_FLOOR_MS)
    assert.ok(
      elapsedMs <= ceiling,
      `recall growth too steep: 20k took ${elapsedMs.toFixed(1)}ms vs 5k ${smallElapsedMs.toFixed(1)}ms (ceiling ${ceiling.toFixed(1)}ms)`,
    )
    t.diagnostic(`recall growth ratio: ${(elapsedMs / Math.max(smallElapsedMs, 0.1)).toFixed(2)}x (ceiling ${GROWTH_FACTOR}x or ${GROWTH_FLOOR_MS}ms)`)
  }
})
