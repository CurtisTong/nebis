/**
 * DSH panel polling budget: repeated polls at an unchanged revision must be
 * answered from cache without spawning the kernel or doing expensive work.
 */
import assert from 'node:assert/strict'
import test from 'node:test'

import { createPanel } from '../../dsh/dist/panel.js'

const POLLS = 500
const BUDGET_MS = 500

test('DSH panel cached polls stay under budget', async () => {
  let calls = 0
  let now = 1000
  const panel = createPanel({
    run: async () => {
      calls += 1
      return { ok: true, value: { format: 'nebis.report', formatVersion: 1 }, ms: 1 }
    },
    resolveRoot: async () => '/tmp/nebis-perf-panel-store',
    watch: () => ({ watching: true, watchers: 1, close() {} }),
    debounceMs: 0,
    now: () => now,
  })
  const dispose = panel.start()
  try {
    const first = await panel.report()
    assert.equal(first.ok, true)
    assert.equal(calls, 1)
    now += 1000
    const started = process.hrtime.bigint()
    for (let index = 0; index < POLLS; index += 1) {
      const cached = await panel.report()
      assert.equal(cached.cached, true)
    }
    const elapsedMs = Number(process.hrtime.bigint() - started) / 1e6
    assert.equal(calls, 1, 'cached polls must not spawn the kernel again')
    assert.ok(elapsedMs < BUDGET_MS, `${POLLS} cached polls took ${elapsedMs.toFixed(1)}ms (budget ${BUDGET_MS}ms)`)
  } finally {
    dispose()
  }
})
