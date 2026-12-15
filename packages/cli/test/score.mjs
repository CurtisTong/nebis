import assert from 'node:assert/strict'
import { efficiencyScore } from '../src/score.mjs'

function tasks(start, count = 7) {
  return Array.from({ length: count }, (_, i) => ({
    id: `task-${start + i}`, type: 'fix', model: 'model-a', startedAt: new Date(Date.UTC(2026, 0, start + i)).toISOString(),
    firstPass: true, corrected: false, failed: false, accepted: true, tokens: 100, humanMinutes: 2,
    amount: 1, currency: 'USD', turns: 2, maintenanceMinutes: 0,
  }))
}
const sample = (proposalId, sessions, matchedSessions) => ({
  proposalId, status: matchedSessions ? 'observed' : 'not-observed', after: { sessions, matchedSessions },
  before: { sessions: 5, matchedSessions: 5 },
})
const options = { days: 7, recurrence: [sample('p2', 7, 0)], previousRecurrence: [sample('p1', 7, 0)] }
const compare = (current = tasks(8), previous = tasks(1), overrides = {}) =>
  efficiencyScore(current, previous, { ...options, ...overrides })
const metric = (report, id) => report.metrics.find((row) => row.id === id)
function incomplete(report, reason) {
  assert.equal(report.score, null)
  assert.equal(report.status, 'insufficient-data')
  assert.equal(report.coverage.ready, false)
  assert.ok(report.coverage.pending.includes(reason), JSON.stringify(report.coverage.pending))
  assert.ok(report.warnings.length)
}

const baseline = compare()
assert.equal(baseline.score, 50)
assert.equal(baseline.status, 'unchanged')
assert.equal(baseline.coverage.ready, true)
assert.deepEqual(baseline.metrics.map((m) => [m.id, m.weight]), [
  ['firstPass', 30], ['correction', 20], ['recurrence', 20], ['costPerSuccess', 15], ['turns', 10], ['maintenance', 5],
])
assert.deepEqual(baseline.metrics.map((m) => m.current.denominator), [7, 7, 7, 7, 7, 7])
assert.deepEqual(baseline.metrics.map((m) => m.current.value), [1, 0, 0, 1, 2, 0])
assert.equal(baseline.coverage.coveredDays, 14)
assert.equal(baseline.coverage.spanDays, 14)
assert.equal(baseline.coverage.independentTasks, 14)
assert.equal(baseline.coverage.models, 1)
assert.equal(baseline.coverage.projects, 1)
assert.deepEqual(baseline.coverage.pending, [])

// 拒绝的尝试也计入总成本。验收成功和工具失败信号相互独立。
const old = tasks(1)
Object.assign(old[0], { accepted: false, failed: true, firstPass: false, corrected: true, amount: 6, humanMinutes: 6 })
const win = compare(tasks(8), old, { projects: 2, previousRecurrence: [sample('p1', 7, 2)] })
assert.equal(win.status, 'improved')
assert.ok(win.score > 50)
assert.equal(win.coverage.projects, 2)
const cost = metric(win, 'costPerSuccess')
assert.equal(cost.previous.numerator, 12)
assert.equal(cost.previous.denominator, 6)
assert.equal(cost.previous.value, 2)
assert.equal(cost.previous.humanMinutesPerSuccess, 3)
assert.equal(cost.delta, -1)
assert.equal(metric(win, 'firstPass').previous.numerator, 6)
assert.equal(metric(win, 'correction').previous.numerator, 1)
const worse = tasks(8)
worse[0].maintenanceMinutes = 1
const capped = compare(worse, old, { previousRecurrence: [sample('p1', 7, 2)] })
assert.equal(capped.status, 'regressed')
assert.equal(capped.score, 49)

for (const [field, reason] of Object.entries({ firstPass: 'firstPass', corrected: 'correction', turns: 'turns',
  amount: 'costPerSuccess', currency: 'costPerSuccess', accepted: 'costPerSuccess', humanMinutes: 'costPerSuccess', maintenanceMinutes: 'maintenance' })) {
  const rows = tasks(8)
  rows[0][field] = null
  const report = compare(rows)
  incomplete(report, reason)
  assert.equal(metric(report, reason).current.missing, 1)
  assert.equal(metric(report, reason).score, null)
  incomplete(compare(undefined, tasks(1).map((row) => ({ ...row, [field]: null }))), reason)
}
const noData = efficiencyScore([], [], { days: 1 })
incomplete(noData, 'firstPass')
assert.ok(noData.metrics.every((m) => m.current.value === null && m.delta === null && m.score === null))
assert.equal(noData.coverage.coveredDays, 0)
assert.equal(noData.coverage.spanDays, null)
assert.equal(metric(noData, 'recurrence').current.numerator, null)
for (const basis of ['scenario', 'other', null]) incomplete(compare(undefined, undefined, { basis }), 'costPerSuccess')
const other = tasks(8).map((t) => ({ ...t, currency: 'EUR' }))
incomplete(compare(other), 'costPerSuccess')
other[0].currency = 'USD'
assert.equal(metric(compare(other), 'costPerSuccess').current.value, null)
incomplete(compare(tasks(8).map((t, i) => ({ ...t, accepted: i < 2 }))), 'costPerSuccess')

// 同一提案的累计快照只使用新增会话。多个提案可能复用同一批宿主会话。
const before = sample('p1', 6, 2)
const after = sample('p1', 13, 3)
const fresh = compare(undefined, undefined, { previousRecurrence: [before], recurrence: [after, after] })
assert.equal(metric(fresh, 'recurrence').current.denominator, 7)
assert.equal(metric(fresh, 'recurrence').current.numerator, 1)
assert.equal(fresh.status, 'improved')
for (const recurrence of [[], [before], [sample('p1', 5, 1)], [sample('p1', 9, 1)], [sample('p2', 0, 0)],
  [sample('p2', 1, 0), sample('p3', 1, 0), sample('p4', 1, 0)], [sample('p2', 7, 8)],
  [{ ...after, status: 'insufficient-data' }], [after, sample('p1', 13, 4)]]) {
  incomplete(compare(undefined, undefined, { previousRecurrence: [before], recurrence }), 'recurrence')
}

const current = tasks(8)
current[0].feedback = []
const repeated = [...current, ...structuredClone(current)]
assert.equal(compare(repeated).score, 50)
assert.equal(compare(repeated).coverage.independentTasks, 14)
incomplete(compare([...current, { ...current[0], amount: 8 }]), 'taskIds')
incomplete(compare(current.map((row) => ({ ...row, model: null }))), 'models')
incomplete(compare(current.map((row) => ({ ...row, startedAt: 'invalid' }))), 'windows')
for (const [field, value] of [['humanMinutes', 3], ['failed', true]]) {
  const guarded = compare(current.map((row) => ({ ...row, [field]: value })))
  assert.equal(guarded.status, 'regressed')
  assert.equal(guarded.score, 49)
}
const tooSmall = [sample('p2', 7, 1), sample('p3', 1, 0)]
incomplete(compare(current, old, { recurrence: tooSmall }), 'recurrence')
const explicitZero = compare(current.map((row) => ({ ...row, amount: 0, humanMinutes: 0 })))
assert.equal(metric(explicitZero, 'costPerSuccess').current.value, 0)
assert.equal(explicitZero.score, 57.5)
assert.equal(metric(compare(repeated), 'turns').current.denominator, 7)
incomplete(compare([...current, tasks(1)[0]]), 'taskIds')
incomplete(compare(tasks(8, 2)), 'turns')
const sparse = compare(current.map((row) => ({ ...row, startedAt: current.at(-1).startedAt })))
assert.equal(sparse.coverage.coveredDays, 8)
assert.equal(sparse.coverage.spanDays, 14)
incomplete(sparse, 'observation')
incomplete(compare(tasks(1), tasks(8)), 'windows')
incomplete(compare(tasks(17, 16), tasks(1, 16), { days: 16 }), 'observation')
assert.equal(compare(tasks(16, 15), tasks(1, 15), { days: 15 }).coverage.ready, true)
const input = structuredClone({ current, old, options })
compare(current, old, options)
assert.deepEqual({ current, old, options }, input)
console.log('score tests passed')
