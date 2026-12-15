import assert from 'node:assert/strict'
import { test } from 'node:test'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { observeTask, turnDigest } from '../src/boundaries.mjs'
import { exposureKey } from '../src/exposure.mjs'
import { buildCost } from '../src/cost.mjs'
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
  const save = (rows) => fs.writeFileSync(path.join(stats, 'sync-zcode.json'), JSON.stringify({ version: 1, project: key.project, rows }))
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
