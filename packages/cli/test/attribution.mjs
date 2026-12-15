import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { observeTask, taskDirectory, taskFile } from '../src/boundaries.mjs'
import { translateHook } from '../src/hook.mjs'
import { normalize } from '../src/record.mjs'
import { appendQueue } from '../src/store.mjs'
import { buildTasks } from '../src/tasks.mjs'
import { buildMeasuredTasks } from '../src/usage-tasks.mjs'
import { appendJsonl } from '../src/util.mjs'

const day = 86400000
const now = Date.now() - 10000
const iso = (delta) => new Date(now + delta).toISOString()
const tool = 'claude-code'
const session = 'claude'
const assistant = (delta, input, id = input) => ({
  type: 'assistant', requestId: `private-request-${id}`, timestamp: delta == null ? undefined : iso(delta),
  message: { model: 'claude-test', content: 'private-response', usage: {
    input_tokens: input, cache_read_input_tokens: 3, cache_creation_input_tokens: 1, output_tokens: 2,
  } },
})
const correction = (delta) => ({ type: 'user', timestamp: iso(delta), message: { content: '不对，重做 private-message' } })

function sandbox(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'nebis-attribution-')))
  const cwd = path.join(root, 'project')
  const home = path.join(root, 'home')
  for (const dir of [cwd, home]) fs.mkdirSync(path.join(dir, '.nebis'), { recursive: true })
  for (const name of ['HOME', 'USERPROFILE', 'DSH_PROFILE_DIR', 'NEBIS_TEAM_DIR']) {
    const saved = process.env[name]
    t.after(() => { if (saved === undefined) delete process.env[name]; else process.env[name] = saved })
    if (['HOME', 'USERPROFILE'].includes(name)) process.env[name] = home
    else delete process.env[name]
  }
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const prompt = (text, delta, extra = {}) => observeTask('project', cwd, { tool, session, prompt: text, now: now + delta, ...extra })
  const feedback = (id, status, delta) => appendJsonl(taskFile(taskDirectory('project', cwd, 'feedback'), id), {
    ts: iso(delta), source: 'manual', status, minutes: 5, evidence: 'user', knowledgeId: null,
  })
  function end(...entries) {
    const file = path.join(root, 'log')
    fs.writeFileSync(file, entries.map((entry) => JSON.stringify(entry)).join('\n'))
    const payload = { hook_event_name: 'SessionEnd', session_id: session, transcript_path: file }
    const row = normalize(translateHook(payload, { tool, cwd }), { tool, cwd, source: 'native-hook' })
    return { ...row, ts: iso(-5), project: 'project', event: 'SessionEnd' }
  }
  const report = (rows, options) => buildTasks('project', cwd, { now, rows, ...options })
  return { cwd, prompt, feedback, end, report }
}

test('Codex 多任务的会话失败、累计 Token 和未定位纠正不能算给最后一个任务', (t) => {
  const { cwd, prompt } = sandbox(t)
  const tool = 'codex'
  prompt('修复导出', -100, { tool, turnId: 'a' })
  const file = path.join(cwd, 'codex.jsonl')
  const count = (input_tokens) => ({ type: 'event_msg', payload: { type: 'token_count', info: { total_token_usage: { input_tokens, output_tokens: 0 } } } })
  const entries = [{ type: 'response_item', payload: { type: 'custom_tool_call_output', exit_code: 1 } }, count(100),
    { type: 'response_item', payload: { role: 'user', content: '不对，重做' } }, count(120)]
  fs.writeFileSync(file, entries.map((e) => JSON.stringify(e)).join('\n'))
  const raw = { session_id: session, hook_event_name: 'SessionEnd', transcript_path: file }
  const row = { ...normalize(translateHook(raw, { tool, cwd }), { tool, cwd, source: 'native-hook' }),
    event: 'SessionEnd', ts: iso(-5), project: 'project' }
  const measure = (rows) => buildMeasuredTasks('project', cwd, { rows, now })
  const [single] = measure([row]).tasks
  assert.deepEqual([single.tokens, single.failed, single.corrections], [120, true, 1])
  prompt('审查样式', -50, { tool, turnId: 'b' })
  for (const end of [row, { ...row, turnId: 'b' }, { ...row, event: undefined }]) {
    const result = measure([end, { ...end }])
    assert.equal(result.tasks.length, 2)
    assert.ok(result.tasks.every((r) => r.tokens === null && r.failed === null && r.corrected === null && r.outcome === 'unknown'))
    assert.equal(result.sessionUsage.length, 1)
    const [usage] = result.sessionUsage
    assert.deepEqual([usage.tokens, usage.failed, usage.corrections], [120, true, 1])
  }
  const failureOnly = measure([{ ...row, tokens: { in: 0, out: 0 }, signals: [{ type: 'S1' }] }])
  assert.equal(failureOnly.sessionUsage[0].failed, true)
  assert.ok(failureOnly.tasks.every((r) => r.failed === null))
})

test('逐轮明确纠正使旧验收失效，未定位的累计计数不撤销复验', (t) => {
  const { report } = sandbox(t)
  for (const tool of ['zcode', 'opencode', 'deepseek-harness']) {
    const source = tool === 'zcode' ? 'native-hook' : 'plugin'
    const review = { tool, session, source, ts: iso(-90), accepted: true, project: 'project', signals: [] }
    const message = { ...review, accepted: undefined, ts: iso(-80), outcome: 'partial',
      signals: [{ type: 'S2', categories: { explicit: 1 } }], ...(source === 'plugin' && { usageKind: 'turn' }) }
    assert.equal(report([review, message]).tasks[0].accepted, null)
    const replay = { ...message, event: 'SessionEnd', ts: iso(-5), usageKind: undefined }
    assert.equal(report([review, message, { ...review, ts: iso(-40) }, replay]).tasks[0].accepted, true)
  }
})

test('Claude 纠正按原消息时间重开验收，重复转录不能撤销后来的复验', (t) => {
  const { prompt, feedback, end, report } = sandbox(t)
  const first = prompt('修复导出', -100)
  feedback(first.id, 'accepted', -90)
  const row = end(assistant(-95, 10), correction(-80))
  const check = (accepted) => {
    const task = report([row, { ...row, ts: iso(-1) }]).tasks.find((r) => r.id === first.id)
    assert.deepEqual([task.accepted, task.firstPass, task.corrections], [accepted, false, 1])
  }
  check(null)
  prompt('审查样式', -60)
  check(null)
  feedback(first.id, 'accepted', -20)
  check(true)
})

test('按消息时间分配 Claude 的请求和纠正，重发、提示与转录只计一次', (t) => {
  const { prompt, feedback, end, report } = sandbox(t)
  const a = prompt('修复导出', -100)
  prompt('不对，重做 private-message', -80)
  const b = prompt('检查样式', -50)
  const first = assistant(-90, 10)
  const row = end(first, first, correction(-80), assistant(-40, 20))
  assert.doesNotMatch(JSON.stringify(row), /private-/)
  feedback(a.id, 'accepted', -3)
  feedback(b.id, 'accepted', -2)
  const result = report([row, row])
  assert.deepEqual([a, b].map(({ id }) => {
    const task = result.tasks.find((r) => r.id === id)
    return [task.tokens, task.corrections, task.accepted, task.firstPass]
  }), [[16, 1, true, false], [26, 0, true, true]])
  assert.equal(result.summary.reportedTokens, 42)
  assert.equal(result.summary.correctedTasks, 1)
  assert.deepEqual(result.sessionUsage, [])
})

test('转录独有的纠正归回原任务，显式轮次优先于晚到的消息时间', (t) => {
  const { prompt, end, report } = sandbox(t)
  const a = prompt('修复导出', -100, { turnId: 'private-turn' })
  const b = prompt('检查样式', -50)
  const row = end({ ...assistant(-35, 10), turn_id: 'private-turn' }, correction(-80), assistant(-20, 20))
  assert.doesNotMatch(JSON.stringify(row), /private-/)
  const { tasks } = report([row])
  assert.deepEqual([a, b].map(({ id }) => {
    const task = tasks.find((r) => r.id === id)
    return [task.tokens, task.corrections, task.firstPass]
  }), [[16, 1, false], [26, 0, null]])
})

test('多模型请求分别核对原始用量与缓存，未通过核对时不分摊', (t) => {
  const { prompt, end, report } = sandbox(t)
  const a = prompt('修复导出', -100)
  const b = prompt('检查样式', -50)
  const second = assistant(-20, 20)
  second.message.model = 'claude-other'
  const row = { ...end(assistant(-90, 10), second), accepted: true, taskId: a.id }
  const result = report([row])
  assert.equal(result.summary.reportedTokens, 42)
  assert.equal(result.tasks.find((r) => r.id === a.id).firstPass, true)
  assert.equal(result.tasks.find((r) => r.id === b.id).firstPass, null)
  assert.equal(report([row], { model: 'claude-other' }).tasks[0].tokens, 26)
  const mismatch = end(assistant(-90, 10), assistant(-20, 20))
  mismatch.claude.usage[0].billing.input++
  mismatch.claude.usage[0].billing.output--
  const fallback = report([mismatch])
  assert.equal(fallback.summary.reportedTokens, null)
  assert.equal(fallback.sessionUsage[0].tokens, 42)
})

test('只有累计用量和未定位纠正时保持任务未知，保留一次会话总量', (t) => {
  const { prompt, end, report, feedback } = sandbox(t)
  const a = prompt('修复导出', -100)
  prompt('检查样式', -50)
  feedback(a.id, 'accepted', -2)
  const row = end(assistant(null, 10), { ...correction(-80), timestamp: undefined }, assistant(null, 20))
  const result = report([row, row])
  assert.ok(result.tasks.every((r) => r.tokens === null && r.corrected === null && r.firstPass === null))
  assert.equal(result.sessionUsage.length, 1)
  assert.equal(result.sessionUsage[0].tokens, 42)
  assert.equal(result.sessionUsage[0].corrections, 1)
  assert.ok(result.sessionUsage[0].reason)
  assert.ok(result.tasks.every((r) => r.attribution.tokens === 'session'))
  assert.doesNotMatch(JSON.stringify(result), /private-/)
})

test('相同措辞出现在不同任务时按消息去重，重复请求历史不产生新纠正', (t) => {
  const { prompt, end, report } = sandbox(t)
  prompt('修复导出', -100, { taskId: 'private-work' })
  prompt('检查样式', -50)
  const first = { ...assistant(null, 10), taskId: 'private-work' }
  const repeated = { ...correction(-30), type: 'api-request-blob', message: { ...correction(-30).message, role: 'user' } }
  const row = end(first, correction(-80), correction(-80), repeated, assistant(-40, 20), correction(-20))
  assert.doesNotMatch(JSON.stringify(row), /private-/)
  const result = report([row])
  assert.equal(result.summary.reportedTokens, 42)
  assert.ok(result.tasks.every((r) => r.corrections === 1 && r.firstPass === false))
})

test('历史验收尊重工具、模型与反馈时间，损坏日志和无对应任务的反馈均不采信', (t) => {
  const { cwd, prompt, end, feedback, report } = sandbox(t)
  const a = prompt('修复导出', -3 * day)
  const row = { ...end(assistant(-2 * day, 10)), ts: iso(-2 * day) }
  appendQueue('project', row, { cwd })
  feedback(a.id, 'accepted', -day)
  feedback(a.id, 'rejected', 1)
  feedback('f'.repeat(24), 'rejected', -10)
  const query = (filter) => report([], { days: 1, ...filter }).periodFeedback.entries
  assert.equal(query({ model: 'claude-test' }).length, 1)
  for (const filter of [{ model: 'other' }, { tool: 'zcode' }]) assert.deepEqual(query(filter), [])
  const tests = taskFile(taskDirectory('project', cwd, 'test-results'), a.id)
  appendJsonl(tests, { taskId: a.id, ts: iso(-1), sha256: 'd'.repeat(64), status: 'passed' })
  appendJsonl(tests, { taskId: a.id, ts: iso(1), sha256: 'f'.repeat(64), status: 'failed' })
  assert.equal(report([row]).tasks[0].testResult.status, 'passed')
  fs.appendFileSync(tests, '{private-error')
  fs.appendFileSync(taskFile(taskDirectory('project', cwd, 'feedback'), a.id), '{private-error')
  const result = report([row])
  assert.equal(result.tasks[0].testResult, null)
  assert.equal(result.tasks[0].accepted, null)
  assert.equal(result.periodFeedback.summary.tasks, 0)
  assert.equal(result.warnings.length, 2)
  assert.doesNotMatch(JSON.stringify(result), /private-/)
})

test('历史提示任务与旧队列任务按反馈日期入窗，复验不重复计费', (t) => {
  const { cwd, prompt, feedback } = sandbox(t)
  const a = prompt('修复导出', -9 * day)
  const event = { ts: iso(-8 * day), project: 'project', source: 'native-hook', tool, signals: [], tokens: { in: 20, out: 5 } }
  for (const name of [session, 'legacy']) appendQueue('project', { ...event, session: name }, { cwd })
  const old = buildTasks('project', cwd, { now, days: 14 })
  const b = old.tasks.find((r) => r.id !== a.id)
  feedback(a.id, 'accepted', -3 * day)
  feedback(a.id, 'corrected', -100)
  feedback(b.id, 'rejected', -90)
  feedback(a.id, 'accepted', -80)
  const pending = buildTasks('project', cwd, { days: 14, now: now - 95 }).tasks.find((r) => r.id === a.id)
  assert.deepEqual([pending.accepted, pending.firstPass], [null, false])
  for (const days of [1, 7]) {
    const result = buildMeasuredTasks('project', cwd, { days, now })
    assert.deepEqual(result.tasks, [])
    assert.equal(result.summary.reportedTokens, null)
    assert.equal(result.summary.pricedTasks, 0)
    assert.deepEqual(result.periodFeedback.entries.map((r) => r.taskId), days === 1 ? [a.id, b.id, a.id] : [a.id, a.id, b.id, a.id])
    assert.deepEqual(result.periodFeedback.summary, { events: days === 1 ? 3 : 4, tasks: 2, historicalTasks: 2,
      accepted: days === 1 ? 1 : 2, corrected: 1, rejected: 1 })
  }
  const result = buildTasks('project', cwd, { days: 14, now })
  const task = result.tasks.find((r) => r.id === a.id)
  assert.deepEqual([task.accepted, task.firstPass], [true, false])
  assert.equal(result.summary.reportedTokens, 50)
  assert.equal(result.periodFeedback.summary.historicalTasks, 0)
})
