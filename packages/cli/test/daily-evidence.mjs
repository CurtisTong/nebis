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

test('今日入口只读，展示未命中、实验进度和待验收，确认后待办消失', (t) => {
  const { cwd, run, json } = project(t)
  const snapshot = () => fs.readdirSync(path.join(cwd, '.nebis'), { recursive: true }).sort()
  assert.equal(json(['today']).tasks.tasks, 0)
  run(['hook', '--tool', 'zcode'], { hook_event_name: 'UserPromptSubmit', session_id: 'private-session', prompt: 'private-customer' })
  json(['experiment', 'start', '--write'])
  const before = snapshot()
  const report = json(['today'])
  assert.equal(report.experiment.status, 'active')
  assert.equal(report.recall.reasons['no-match'], 1)
  assert.equal(report.recall.exposed.known, 1)
  assert.equal(report.recall.exposed.positive, 0)
  assert.equal(report.pending.total, 1)
  assert.equal(report.pending.review, null)
  assert.ok(!report.actions.some((item) => item.action === 'review-deliveries'))
  assert.doesNotMatch(JSON.stringify(report), /private-|nebis-daily-/)
  const text = run(['today', '--locale', 'zh'])
  assert.match(text, /累计待验收 1/)
  assert.match(text, /召回实验 进行中/)
  assert.doesNotMatch(text, /No prices configured|estimate|undefined/)
  json(['today', '--write'], undefined, 2)
  assert.deepEqual(snapshot(), before)
  json(['feedback', '--task', report.pending.recent[0].taskId, '--accepted', '--write'])
  assert.equal(json(['today']).pending.total, 0)
})

test('ZCode 单项验收固定快照，查询不确认展示，导入用量必须另行选择', (t) => {
  const { cwd, run, json } = project(t)
  const submit = (turn) => run(['hook', '--tool', 'zcode'], { hook_event_name: 'UserPromptSubmit',
    session_id: 'private-session', task_id: 'orders', turn_id: turn, prompt: '修复导出' })
  submit('one')
  const { review } = json(['feedback', '--pending'])
  assert.deepEqual(json(['today']).pending.review, review)
  assert.match(review.syncPreview, /sync --tool zcode --db/)
  assert.equal(review.tokens, null)
  assert.equal(review.humanMinutes, null)
  assert.deepEqual(review.adoptedIds, [])
  for (const args of [['today'], ['feedback', '--pending']]) {
    const text = run([...args, '--locale', 'zh'])
    for (const part of [review.taskId, review.reviewToken, '--minutes', '--skip', review.syncPreview]) assert.ok(text.includes(part), text)
    assert.doesNotMatch(text, /private-|nebis-daily-/)
  }
  const stats = path.join(cwd, '.nebis', 'stats')
  assert.ok(!fs.existsSync(path.join(stats, 'review-displays')))
  const preview = () => json([...json(['today']).pending.review.previewCommands.accepted.split(' ').slice(1), '--minutes', '2.5'])
  const before = preview()
  assert.equal(before.written, false)
  assert.ok(before.writeCommand.includes(`--task ${review.taskId} --review-token ${review.reviewToken}`))
  submit('two')
  const confirm = (result, code) => json(result.writeCommand.split(' ').slice(1), undefined, code)
  confirm(before, 2)
  assert.ok(!fs.existsSync(path.join(stats, 'feedback')))
  assert.equal(confirm(preview()).written, true)
  assert.equal(json(['tasks']).tasks[0].humanMinutes, 2.5)
  assert.equal(json(['today']).pending.review, null)
})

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

test('审批后跨包复用团队技能，技术测试、业务复验与实验分组各自留证', (t) => {
  const { cwd, run, json } = project(t)
  const registry = fileURLToPath(new URL('../../registry/bin/nebis-registry.mjs', import.meta.url))
  const release = ['--from', 'a,b', '--out', 'team', '--id', 'team', '--name', 'Team', '--version-string', 'fixed']
  const save = (name, data) => fs.writeFileSync(path.join(cwd, name), JSON.stringify(data))
  const publish = (args, status = 0) => {
    const home = path.join(cwd, '..', 'home')
    const res = spawnSync(process.execPath, [registry, ...args, '--json'], { cwd, encoding: 'utf8',
      env: { HOME: home, USERPROFILE: home, PATH: process.env.PATH } })
    assert.equal(res.status, status, res.stderr)
    return JSON.parse(res.stdout)
  }
  for (const name of ['a', 'b']) {
    const dir = path.join(cwd, name, 'skills', 'orders')
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(path.join(dir, 'SKILL.md'), '---\nname: orders\ndescription: 订单导出需要分页\n---\n核验数据完整性。\n')
  }
  const { digest } = publish(['plan', ...release]).manifest
  const review = { schema: 1, digest, decision: 'rejected', reviewer: 'reviewer' }
  save('review.json', review)
  const write = ['publish', ...release, '--review', 'review.json', '--write']
  publish(write, 3)
  assert.equal(fs.existsSync(path.join(cwd, 'team')), false)
  save('review.json', { ...review, decision: 'approved' })
  publish(write)
  assert.ok(publish(['verify', '--out', 'team', '--expect', digest]).ok)
  save('receipt.json', publish(['receipt', '--out', 'team', '--consumer', 'app']))
  assert.equal(publish(['feedback', '--out', 'team', '--from', 'receipt.json']).current, 1)
  save('.nebis/config.json', { RECALL_SOURCES: ['team'], TEAM_DIR: path.join(cwd, 'team'), RECALL_SEMANTIC_GROUPS: [['订单导出', 'export orders']] })
  const prompt = 'fix export orders'
  const preview = JSON.parse(run(['recall', '--preview', '--json', '--', prompt]))
  assert.equal(preview.selected[0].scope, 'team')
  const event = { hook_event_name: 'UserPromptSubmit', session_id: 'demo-session', prompt, cwd }
  assert.match(run(['hook', '--tool', 'codex'], event), /orders/)
  const [{ taskId }] = json(['feedback', '--pending']).tasks
  save('checks.json', { taskId, status: 'passed' })
  json(['feedback', '--task', taskId, '--test-result', 'checks.json', '--write'])
  assert.equal(json(['today']).pending.total, 1)
  for (const status of ['--accepted', '--corrected', '--accepted']) json(['feedback', '--task', taskId, status, '--write'])
  const [task] = json(['tasks']).tasks
  assert.deepEqual([task.accepted, task.firstPass, task.testResult.status], [true, false, 'passed'])
  assert.equal(json(['today']).pending.total, 0)
  assert.equal(json(['daily']).adoption[0].scope, 'team')
  assert.equal(json(['weekly']).periodFeedback.summary.events, 3)
  assert.deepEqual(json(['knowledge']).versions, [])
  json(['experiment', 'start', '--write'])
  assert.equal(json(['today']).experiment.status, 'active')
  json(['experiment', 'stop', '--write'])
  assert.equal(json(['experiment', 'report']).status, 'stopped')
  const html = run(['insights', '--html', '--days', '90', '--locale', 'zh'])
  assert.match(html, /月趋势与任务类型/)
  assert.match(html, /href="#T-/)
  assert.doesNotMatch(html, /demo-session|<script/)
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
  tasks[2].knowledgeSources = { [id]: 'team' }
  const separated = adoption(tasks, groups, 'project')
  assert.equal(separated.length, 2)
  assert.equal(separated.find((row) => row.scope === 'team').adopted, 0)
  assert.equal(separated.find((row) => row.scope === 'project').recurrenceRate, null)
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
  const card = json(['today']).pending.review
  assert.deepEqual(card.knowledgeIds, [version])
  assert.deepEqual(card.adoptedIds, [])
  assert.equal(card.syncPreview, null)
  assert.ok(run(['feedback', '--pending']).includes(`--knowledge ${version} --evidence test --proof proof.json`))
  const review = [...card.previewCommands.accepted.split(' ').slice(1), '--knowledge', version, '--evidence', 'test', '--proof', 'proof.json', '--minutes', '2', '--maintenance', '1']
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
