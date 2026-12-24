/**
 * Hook hot-path budget: 90 retained day files x 2000 rows.
 *
 * The queue keeps `QUEUE_RETENTION_DAYS` (90) days of records. `record`/`hook`
 * ask `readQueueSince` for the current reflection window; the date prefilter
 * must keep that query bounded instead of parsing every retained day.
 */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import { layout, readQueueSince } from '../src/store.mjs'
import { observedSessions } from '../src/views.mjs'

const DAYS = 90
const ROWS_PER_DAY = 2000
const BUDGET_MS = 1500
const FULL_SCAN_BUDGET_MS = 6000
const BIN = fileURLToPath(new URL('../bin/nebis.mjs', import.meta.url))

test('hook queue window stays under budget for 90 days x 2000 rows', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nebis-perf-hook-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const cwd = path.join(root, 'project')
  const home = path.join(root, 'home')
  fs.mkdirSync(home, { recursive: true })
  t.mock.method(os, 'homedir', () => home)
  const queue = layout('project', { cwd }).queue
  fs.mkdirSync(queue, { recursive: true })

  const now = Date.parse('2026-12-22T12:00:00.000Z')
  for (let day = 0; day < DAYS; day += 1) {
    const stamp = new Date(now - day * 86400000)
    const file = `${stamp.toISOString().slice(0, 10)}.jsonl`
    const lines = new Array(ROWS_PER_DAY)
    for (let row = 0; row < ROWS_PER_DAY; row += 1) {
      lines[row] = `{"ts":"${stamp.toISOString()}","source":"plugin","tool":"claude-code","session":"s-${day}-${row}","outcome":"success","signals":[],"artifacts":{"skills_used":[],"files_written":0},"tokens":{"in":1,"out":1}}`
    }
    fs.writeFileSync(path.join(queue, file), `${lines.join('\n')}\n`)
  }

  const since = now - 2 * 86400000
  const started = process.hrtime.bigint()
  const errors = []
  const rows = readQueueSince('project', since, { cwd, onError: (err) => errors.push(err) })
  const elapsedMs = Number(process.hrtime.bigint() - started) / 1e6
  assert.deepEqual(errors, [])
  // Two-day window plus one day of midnight slack: at most three day files.
  assert.equal(rows.length, 3 * ROWS_PER_DAY)
  assert.ok(elapsedMs < BUDGET_MS, `readQueueSince took ${elapsedMs.toFixed(1)}ms (budget ${BUDGET_MS}ms)`)

  // Full observed-session membership scan over the same retained queue.
  const scanStarted = process.hrtime.bigint()
  const usage = observedSessions('project', cwd)
  const scanMs = Number(process.hrtime.bigint() - scanStarted) / 1e6
  assert.equal(usage.observedSessions.length, DAYS * ROWS_PER_DAY)
  assert.ok(scanMs < FULL_SCAN_BUDGET_MS, `observedSessions took ${scanMs.toFixed(1)}ms (budget ${FULL_SCAN_BUDGET_MS}ms)`)

  // Full `record` path (process start + queue window + normalize + append).
  const env = { ...process.env, HOME: home, USERPROFILE: home }
  delete env.DSH_PROFILE_DIR
  delete env.NEBIS_REMOTE_DIR
  delete env.NEBIS_TEAM_DIR
  const hookStarted = process.hrtime.bigint()
  const recorded = spawnSync(process.execPath, [BIN, 'record', '--source', 'plugin', '--json'], {
    cwd,
    env,
    input: JSON.stringify({ tool: 'claude-code', session: 'perf-hook', outcome: 'success', signals: [] }),
    encoding: 'utf8',
  })
  const hookMs = Number(process.hrtime.bigint() - hookStarted) / 1e6
  assert.equal(recorded.status, 0, recorded.stderr)
  assert.ok(hookMs < FULL_SCAN_BUDGET_MS, `record path took ${hookMs.toFixed(1)}ms (budget ${FULL_SCAN_BUDGET_MS}ms)`)
})
