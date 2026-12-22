/**
 * Hook hot-path budget: 90 retained day files x 2000 rows.
 *
 * The queue keeps `QUEUE_RETENTION_DAYS` (90) days of records. `record`/`hook`
 * ask `readQueueSince` for the current reflection window; the date prefilter
 * must keep that query bounded instead of parsing every retained day.
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { layout, readQueueSince } from '../src/store.mjs'

const DAYS = 90
const ROWS_PER_DAY = 2000
const BUDGET_MS = 1500

test('hook queue window stays under budget for 90 days x 2000 rows', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nebis-perf-hook-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const cwd = path.join(root, 'project')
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
})
