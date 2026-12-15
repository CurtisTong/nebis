import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { appendJsonl, sha256 } from '../src/util.mjs'
import { observeTask } from '../src/boundaries.mjs'
import { buildReview } from '../src/roi.mjs'
import { accounting, adoption } from '../src/daily-evidence.mjs'

const bin = fileURLToPath(new URL('../bin/nebis.mjs', import.meta.url))
function project(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'nebis-daily-')))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const cwd = path.join(root, 'sample')
  const home = path.join(root, 'home')
  for (const dir of [home, cwd]) fs.mkdirSync(dir)
  const run = (args, input, code = 0) => {
    const res = spawnSync(process.execPath, [bin, ...args], { cwd, env: { HOME: home, USERPROFILE: home, PATH: process.env.PATH },
      input: JSON.stringify(input), encoding: 'utf8' })
    assert.equal(res.status, code, res.stderr)
    return res.stdout.trim()
  }
  const json = (args, input, code) => JSON.parse(run([...args, '--json'], input, code))
  json(['init'])
  return { cwd, run, json }
}

test('维护和实验开销进入分子，不能增加交付成功分母，缺失明细不估总价', () => {
  const rows = ['delivery', 'delivery', 'maintenance', 'experiment'].map((purpose, i) => ({
    purpose, accepted: i !== 1, amount: i + 1, currency: 'USD', humanMinutes: 1, maintenanceMinutes: 0, tokens: 100,
  }))
  const cost = { basis: 'estimate', subtotals: [{ currency: 'USD', amount: 10 }], coverage: { unpriced: 0 } }
  const report = accounting(rows, cost)
  assert.equal(report.acceptedDeliveries, 1)
  assert.equal(report.perAcceptedDelivery, 10)
  assert.deepEqual(report.purposes.map((p) => p.costs[0].amount), [3, 3, 4])
  rows[1].accepted = null
  assert.equal(accounting(rows, cost).perAcceptedDelivery, null)
  rows[1].amount = null
  assert.equal(accounting(rows, cost).total, null)
})

test('后续复发只比较产物关联后、同一版本的新会话，读过和未验收均不能证明采用成功', () => {
  const id = 'skill:demo@123456789abc'
  const iso = (d) => new Date(Date.UTC(2026, 1, d)).toISOString()
  const groups = new Map()
  const tasks = ['first', 'first', 'later', 'other'].map((session, i) => {
    groups.set(i, { session, project: 'p', tool: 'zcode', source: 'native-hook', rows: [{ ts: iso(i + 1), signals: [{ type: 'S1', refs: ['ENOENT'] }] }] })
    return { id: i, startedAt: iso(i + 1), knowledgeIds: [id], readIds: [id], adoptedIds: i ? [] : [id], accepted: !i,
      feedback: i ? [] : [{ proofHash: 'x', knowledgeId: id, ts: iso(1) }] }
  })
  groups.get(3).project = 'other'
  const [result] = adoption(tasks, groups)
  assert.deepEqual([result.adopted, result.accepted, result.followUpSessions, result.recurringSessions], [1, 1, 1, 1])
  tasks[0].accepted = false
  assert.equal(adoption(tasks, groups)[0].recurrenceRate, null)
})

test('真实入口贯通自动召回、显式验收、采用凭证、日报及缺证评分，读取不改存储', (t) => {
  const { cwd, run, json } = project(t)
  const file = (name) => path.join(cwd, name)
  const put = (name, data) => fs.writeFileSync(file(name), JSON.stringify(data) + '\n')
  put('.nebis/memory.jsonl', { id: 'm-1', status: 'merged', claim: '导出订单需要分页' })
  const event = { session_id: 'test-session', turn_id: 'private-turn', task_id: 'private-task' }
  const hook = (name, more) => run(['hook', '--tool', 'zcode'], { ...event, hook_event_name: name, ...more })
  assert.match(hook('UserPromptSubmit', { prompt: '修复导出订单' }), /分页/)
  hook('Stop', { billing: { provider: 'demo', model: 'm1', input: 200, cacheWrite: 0, cacheRead: 10, output: 30 } })
  put('.nebis/prices.json', json(['cost', '--examples']))
  const [task] = json(['tasks']).tasks
  const [version] = task.knowledgeIds
  assert.equal(task.turns, 1)
  assert.equal(task.accepted, null)
  assert(task.amount > 0)
  const body = 'delivery evidence'
  fs.writeFileSync(file('result.txt'), body)
  put('proof.json', { taskId: task.id, knowledgeId: version, file: 'result.txt', sha256: sha256(body) })
  const review = ['feedback', '--task', task.id, '--accepted', '--knowledge', version, '--evidence', 'test', '--proof', 'proof.json', '--minutes', '2', '--maintenance', '1']
  assert.equal(json(review).written, false)
  json([...review, '--purpose', 'oops', '--write'], undefined, 2)
  assert.equal(json([...review, '--purpose', 'delivery', '--write']).written, true)
  const daily = json(['daily'])
  assert.equal(daily.efficiency.score, null)
  assert(!daily.efficiency.coverage.pending.includes('history'))
  assert.equal(daily.tasks.firstPass.rate, 1)
  assert.equal(daily.accounting.maintenanceMinutes, 1)
  assert.equal(daily.accounting.perAcceptedDelivery, task.amount)
  assert.equal(daily.adoption[0].accepted, 1)
  assert.equal(daily.adoption[0].recurrenceRate, null)
  assert(daily.priority.length <= 3)
  assert.doesNotMatch(JSON.stringify(daily), /private-turn|private-task|result.txt|delivery evidence/)
  assert.match(run(['weekly', '--locale', 'zh']), /首次通过/)
  assert.equal(json(['sync', '--tool', 'zcode']).snapshotOnly, true)
  assert.equal(json(['tasks']).tasks[0].feedback.length, 1)
})


test('完整双周观测可达到持平分，当前任务不能污染上期，缺少验收时立即撤回总分', (t) => {
  const { cwd } = project(t)
  const store = path.join(cwd, '.nebis')
  const day = 86400000
  const now = Date.UTC(2026, 10, 30)
  const at = (n) => now - (14 - n) * day
  const iso = (n) => new Date(at(n)).toISOString()
  const write = (name, obj) => fs.writeFileSync(path.join(store, name), JSON.stringify(obj))
  const rate = { provider: 'local', model: 'sample', currency: 'USD', effectiveFrom: '2020-01-01', input: 1, cacheRead: 0, cacheWrite: 0, output: 5 }
  write('prices.json', { prices: [rate] })
  const id = 'p-20261116-001'
  write(`proposals/merged/${id}.json`, { id, scope: 'memory', action: 'add', status: 'merged', appliedAt: iso(0.1),
    evidence: [{ session: 'original', signal: 'S1', step: 1 }] })
  const event = { source: 'native-hook', project: 'sample', tool: 'zcode', outcome: 'success', signals: [] }
  const queue = path.join(store, 'queue', 'observations.jsonl')
  appendJsonl(queue, { ...event, session: 'original', ts: iso(-1), signals: [{ type: 'S1', refs: ['ENOENT'] }] })
  let last
  for (let i = 0; i < 14; i++) {
    const session = `s-${i}`
    const task = observeTask('project', cwd, { tool: 'zcode', session, prompt: '修复导出', now: at(i + 0.25) })
    appendJsonl(queue, { ...event, session, ts: iso(i + 0.4),
      billing: { provider: 'local', model: 'sample', input: 25, cacheRead: 0, cacheWrite: 0, output: 5 } })
    last = path.join(store, 'stats', 'feedback', `${task.id}.jsonl`)
    appendJsonl(last, { ts: iso(i + 0.5), source: 'manual', evidence: 'user', status: 'accepted', knowledgeId: null, minutes: 1, maintenanceMinutes: 0 })
  }
  const score = () => buildReview('project', cwd, { days: 7, period: 'weekly', now }).efficiency
  const report = score()
  assert.equal(report.score, 50, JSON.stringify(report.coverage.pending))
  assert.equal(report.coverage.independentTasks, 14)
  fs.unlinkSync(last)
  assert.equal(score().score, null)
})
