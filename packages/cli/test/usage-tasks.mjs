import assert from 'node:assert/strict'
import { test } from 'node:test'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { observeTask, turnDigest } from '../src/boundaries.mjs'
import { exposureKey } from '../src/exposure.mjs'
import { buildCost } from '../src/cost.mjs'
import { accounting, scoreWindow } from '../src/daily-evidence.mjs'
import { buildReview } from '../src/roi.mjs'
import { appendQueue } from '../src/store.mjs'
import { buildMeasuredTasks } from '../src/usage-tasks.mjs'
import { sha256 } from '../src/util.mjs'

function lab(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'nebis-account-')))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const cwd = path.join(root, 'project')
  const stats = path.join(cwd, '.nebis/stats')
  fs.mkdirSync(stats, { recursive: true })
  fs.mkdirSync(path.join(root, 'home'))
  for (const key of ['HOME','USERPROFILE','NEBIS_TEAM_DIR','DSH_PROFILE_DIR']) {
    const prev = process.env[key]
    t.after(() => { if (prev === undefined) delete process.env[key]; else process.env[key] = prev })
    if (key.endsWith('DIR')) delete process.env[key]
    else process.env[key] = path.join(root, 'home')
  }
  const session = 'sensitive-session'
  const key = exposureKey('zcode', session, cwd)
  const now = Date.now()
  const ts = (n) => new Date(now - 10000 + n * 100).toISOString()
  const prompt = (n) => observeTask('project', cwd, { tool: 'zcode', session, turnId: `turn-${n}`, prompt: `实现项目模块 ${n}`, now: Date.parse(ts(n)) })
  const price = { provider: 'demo', model: 'demo/example', effectiveFrom: '2000-01-01', input: 1, cacheRead: 0.1, cacheWrite: 1.25, output: 5, currency: 'USD' }
  fs.writeFileSync(path.join(cwd, '.nebis/prices.json'), JSON.stringify({ prices: [price] }))
  const billing = { provider: 'demo', model: price.model, input: 10, cacheRead: 100, cacheWrite: 0, output: 2 }
  const request = (n, extra) => ({ ...key, ts: ts(n), requestId: sha256(String(n)), turn: turnDigest(`turn-${n}`),
    child: false, retry: false, model: price.model, variant: 'default', tokens: 112, billing, toolCalls: 2, toolErrors: 0, ...extra })
  const save = (rows) => {
    const end = Math.max(...rows.filter((r) => !r.child).map((r) => Date.parse(r.ts)))
    const coverage = { [key.session]: [[Date.parse(ts(0)), end]] }
    fs.writeFileSync(path.join(stats, 'sync-zcode.json'), JSON.stringify({ version: 1, project: key.project, rows, coverage }))
  }
  const stop = { ts: ts(3), tool: 'zcode', project: 'project', session, billing, signals: [], source: 'native-hook', outcome: 'success' }
  return { cwd, prompt, request, save, stop, now }
}

test('同一会话中的子代理与重试只计费一次，按任务拆分，覆盖重叠的宿主快照', (t) => {
  const { cwd, prompt, request, save, stop, now } = lab(t)
  const a = prompt(1)
  const b = prompt(5)
  save([request(2), request(3, { child: true, retry: true }), request(6), request(7, { turn: turnDigest('turn-1') })])
  const cost = buildCost('project', cwd, { now })
  assert.equal(cost.coverage.priced, 4)
  assert.deepEqual(cost.usage.costs, [{ currency: 'USD', main: 0.00009, child: 0.00003, retry: 0.00003, host: 0 }])
  const report = buildMeasuredTasks('project', cwd, { now, rows: [stop] })
  assert.equal(report.tasks.length, 2)
  const first = report.tasks.find((r) => r.id === a.id)
  assert.equal(first.tokens, 336)
  assert.equal(first.amount, 0.00009)
  assert.equal(first.childRequests, 1)
  assert.equal(first.retryRequests, 1)
  assert.equal(first.accepted, null)
  assert.equal(report.tasks.find((r) => r.id === b.id).tokens, 112)
  assert.equal(report.summary.reportedTokens, 448)
  assert.doesNotMatch(JSON.stringify(report), /sensitive-session|实现项目模块|turn-1/)
})

test('同步后同一任务继续工作，保留已计价请求小计，撤回任务费用、单位成本及评分', (t) => {
  const { cwd, prompt, request, save, stop, now } = lab(t)
  prompt(1)
  const later = { ...stop, accepted: true, ts: request(8).ts, billing: { ...stop.billing, input: 20 } }
  save([request(2), request(4)])
  let cost
  const measure = () => buildMeasuredTasks('project', cwd, { now, rows: [stop, later], onCost: (report) => { cost = report } })
  const report = measure()
  const [task] = report.tasks
  assert.equal(task.amount, null)
  assert.equal(task.currency, null)
  assert.equal(task.tokens, null)
  assert.equal(task.requests, null)
  assert.equal(task.accepted, true)
  assert.equal(report.summary.pricedTasks, 0)
  assert.equal(cost.status, 'partial')
  assert.equal(cost.unpriced.incompleteSync, 1)
  assert.equal(cost.usage.replacedSnapshots, 1)
  assert.equal(cost.subtotals[0].amount, 0.00006)
  assert.ok(report.warnings.some((w) => w.includes('sync --tool zcode')))
  assert.equal(accounting(report.tasks, cost).perAcceptedDelivery, null)
  const score = scoreWindow('project', cwd, report, { now, days: 7, basis: cost.basis })
  assert.equal(score.metrics.find((m) => m.id === 'costPerSuccess').current.value, null)
  assert.ok(score.coverage.pending.includes('pricing'))
  for (const row of [stop, later]) appendQueue('project', row, { cwd })
  const daily = () => buildReview('project', cwd, { period: 'daily', days: 1, now })
  const incomplete = daily()
  assert.equal(incomplete.accounting.total, null)
  assert.ok(incomplete.warnings.some((w) => w.includes('sync --tool zcode')))
  save([request(2), request(4), request(8)])
  const resumed = measure()
  assert.equal(resumed.tasks[0].amount, 0.00009)
  assert.equal(resumed.tasks[0].tokens, 336)
  assert.equal(cost.coverage.unpriced, 0)
  assert.equal(cost.usage.replacedSnapshots, 2)
  assert.equal(accounting(resumed.tasks, cost).perAcceptedDelivery, 0.00009)
  assert.deepEqual(resumed.warnings, [])
  const complete = daily()
  assert.equal(complete.cost.status, 'complete')
  assert.equal(complete.accounting.perAcceptedDelivery, 0.00009)
  assert.ok(!complete.warnings.some((w) => w.includes('sync --tool zcode')))
})

test('续作只影响对应任务，已同步 ID 的重复上报和纯纠正信号不产生新费用', (t) => {
  const { cwd, prompt, request, save, stop, now } = lab(t)
  const first = prompt(1)
  const second = prompt(5)
  save([request(2), request(6)])
  const duplicate = { ...stop, ts: request(7).ts, requestId: request(6).requestId }
  const signal = { ...stop, ts: request(8).ts, outcome: 'partial', billing: undefined, signals: [{ type: 'S1' }] }
  const later = { ...stop, ts: request(9).ts, billing: undefined, tokens: { in: 500, out: 100 } }
  const measure = (rows) => buildMeasuredTasks('project', cwd, { now, rows })
  assert.equal(measure([stop, duplicate, signal]).summary.pricedTasks, 2)
  assert.equal(measure([stop, { ...later, tokens: { in: 0, out: 0 } }]).summary.pricedTasks, 1)
  assert.equal(measure([stop, { ...duplicate, ts: request(5).ts, requestId: sha256('missing') }]).summary.pricedTasks, 1)
  const report = measure([stop, duplicate, signal, later])
  assert.equal(report.tasks.find((r) => r.id === first.id).amount, 0.00003)
  assert.equal(report.tasks.find((r) => r.id === second.id).amount, null)
  assert.equal(report.summary.pricedTasks, 1)
  assert.doesNotMatch(JSON.stringify(report), /sensitive-session|实现项目模块|turn-1/)
})

test('插件明确按轮上报时同毫秒也累加，有真实请求 ID 时仍去重', (t) => {
  const { cwd, stop, now } = lab(t)
  for (const tool of ['opencode', 'deepseek-harness']) {
    const turn = { ...stop, tool, source: 'plugin', usageKind: 'turn' }
    const identified = { ...turn, requestId: sha256('one') }
    const rows = [turn, { ...turn }, identified, { ...identified }]
    const cost = buildCost('project', cwd, { rows, now })
    assert.deepEqual(cost.coverage, { observed: 3, priced: 3, unpriced: 0, duplicates: 1 })
    assert.equal(cost.subtotals[0].amount, 0.00009)
    const [task] = buildMeasuredTasks('project', cwd, { rows, now }).tasks
    assert.deepEqual([task.tokens, task.amount], [336, 0.00009])
    const simple = { ...turn, billing: undefined, tokens: { in: 3, out: 1 } }
    const [unpriced] = buildMeasuredTasks('project', cwd, { rows: [simple, { ...simple }], now }).tasks
    assert.deepEqual([unpriced.tokens, unpriced.amount], [8, null])
  }
})

test('Claude 多任务只按能归属的增量请求计价，无法定位时保留会话总量', (t) => {
  const { cwd, request, stop, now } = lab(t)
  const tool = 'claude-code'
  for (const i of [1, 5]) observeTask('project', cwd, { tool, session: stop.session, prompt: `实现模块 ${i}`, now: Date.parse(request(i).ts) })
  const usage = [2, 6].map((n) => ({ ts: request(n).ts, requestId: request(n).requestId, billing: stop.billing }))
  const end = { ...stop, tool, ts: request(8).ts, event: 'SessionEnd', claude: { usage, corrections: [] },
    billing: { ...stop.billing, input: 20, cacheRead: 200, output: 4 } }
  const measure = () => buildMeasuredTasks('project', cwd, { now, rows: [end, end] })
  const result = measure()
  assert.deepEqual(result.tasks.map((r) => r.amount), [0.00003, 0.00003])
  assert.equal(result.summary.reportedTokens, 224)
  assert.deepEqual(result.sessionUsage, [])
  usage[0].ts = null
  const unknown = measure()
  assert.deepEqual(unknown.tasks.map((r) => r.amount), [null, null])
  assert.equal(unknown.sessionUsage[0].tokens, 224)
})

test('单独同步不推断交付成功，费用缺项时不给部分总价，模型过滤不截断多模型任务', (t) => {
  const { cwd, request, save, now } = lab(t)
  save([request(1), request(2, { billing: null, tokens: null, model: 'demo/other' })])
  const report = buildMeasuredTasks('project', cwd, { now })
  assert.equal(report.tasks.length, 1)
  const [task] = report.tasks
  assert.equal(task.firstPass, null)
  assert.equal(task.tokens, null)
  assert.equal(task.amount, null)
  assert.equal(task.model, 'mixed')
  assert.equal(buildMeasuredTasks('project', cwd, { now, model: 'demo/example' }).tasks.length, 0)
})
