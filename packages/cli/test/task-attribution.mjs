import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { observeTask, taskDirectory, taskFile, turnDigest } from '../dist/boundaries.js'
import { appendExposure, buildEffects, exposureKey } from '../dist/exposure.js'
import { normalize } from '../dist/record.js'
import { appendQueue, appendUsage } from '../dist/store.js'
import { buildTasks } from '../dist/tasks.js'
import { reworkOf, summarize as summarizeTasks, wallDurationMs } from '../dist/task-summary.js'
import { appendJsonl } from '../dist/util.js'

const now = Date.now() - 1000
const iso = (delta) => new Date(now + delta).toISOString()
const knowledgeId = 'skill:export@123456789abc'
const other = 'skill:export@abcdef123456'
const correction = { type: 'S2', categories: { explicit: 1 } }

function sandbox(t, tool = 'zcode') {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'nebis-task-attribution-')))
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
  const session = 'private-session'
  const key = exposureKey(tool, session, cwd)
  const prompt = (delta, prompt, taskId) => observeTask('project', cwd, { tool, session, prompt, now: now + delta, taskId })
  const expose = (delta, taskId, id = knowledgeId, scope = 'project') => appendExposure('project', cwd,
    { ...key, ...(taskId !== undefined && { taskId }) }, [{ knowledgeId: id, bytes: 4, estimatedTokens: 1, scope }], now + delta)
  const read = (delta, id = knowledgeId, extra = {}) => appendUsage('project', { scope: 'project', tool, session, ts: iso(delta),
    kind: 'skill', name: 'export', version: id.split('@')[1], projectHash: key.project, ...extra }, { cwd })
  const event = (delta, fields = {}) => appendQueue('project', { project: 'project', session, tool, ts: iso(delta),
    source: 'native-hook', signals: [], ...fields }, { cwd })
  const review = (delta, id, status = 'accepted', knowledgeId = null) => appendJsonl(taskFile(taskDirectory('project', cwd, 'feedback'), id), {
    ts: iso(delta), status, source: 'manual', evidence: 'user', minutes: null, knowledgeId,
  })
  const effects = () => buildEffects('project', cwd, { now }).items
  const tasks = () => buildTasks('project', cwd, { now }).tasks
  return { cwd, prompt, expose, read, event, review, effects, tasks, session }
}

test('截断后只按完整时间区间或明确关联归属，缺少有效前缀时不回退到会话', (t) => {
  const { cwd, prompt, event, read, expose } = sandbox(t)
  const a = prompt(-100, '检查导出')
  event(-90, { accepted: false, humanMinutes: 20 })
  const b = prompt(-80, '检查登录')
  event(-70, { taskId: b.id, accepted: true, humanMinutes: 10 })
  const dir = taskDirectory('project', cwd, 'boundaries')
  const log = path.join(dir, fs.readdirSync(dir)[0])
  fs.appendFileSync(log, '{')
  event(-60, { accepted: false, humanMinutes: 100 })
  read(-50)
  expose(-40)
  const report = () => buildTasks('project', cwd, { now })
  const result = report()
  assert.equal(result.excluded, 1)
  assert.deepEqual([a, b].map(({ id }) => {
    const task = result.tasks.find((r) => r.id === id)
    return [task.accepted, task.humanMinutes, task.used, task.exposed]
  }), [[false, 20, null, null], [true, 10, null, null]])
  for (const text of ['{', 'invalid\n{']) {
    fs.writeFileSync(log, text)
    const empty = report()
    assert.deepEqual(empty.tasks, [])
    assert.equal(empty.excluded, 3)
    assert.match(empty.warnings.join(' '), /boundaries/)
  }
})

test('截断后只有一条完整边界时，显式验收仍归原任务，会话累计用量不能归给它', (t) => {
  const { cwd, prompt, event } = sandbox(t, 'claude-code')
  const first = prompt(-100, '检查导出')
  const dir = taskDirectory('project', cwd, 'boundaries')
  fs.appendFileSync(path.join(dir, fs.readdirSync(dir)[0]), '{')
  event(-50, { event: 'SessionEnd', taskId: first.id, accepted: true, tokens: { in: 100, out: 0 } })
  const { tasks, sessionUsage } = buildTasks('project', cwd, { now })
  assert.equal(tasks[0].accepted, true)
  assert.equal(tasks[0].tokens, null)
  assert.equal(sessionUsage[0].tokens, 100)
})

test('同会话 A 的导出经验保留会话信号，B 的登录纠正和读取只归 B', (t) => {
  const { prompt, expose, read, event, effects, tasks } = sandbox(t)
  const a = prompt(-90, '实现订单导出')
  expose(-90, a.id)
  event(-80)
  const b = prompt(-70, '调整登录布局')
  read(-60)
  prompt(-50, '不对，登录布局要重新做')
  event(-49, { outcome: 'partial', signals: [correction] })
  const [item] = effects()
  assert.deepEqual([item.correctedSessions, item.readSessions, item.postReadFlaggedSessions], [1, 1, 1])
  assert.deepEqual([item.tasks, item.readTasks, item.observedTasks, item.correctedTasks, item.postReadFlaggedTasks], [1, 0, 1, 0, 0])
  assert.equal(item.taskEvidence[0].taskId, a.id)
  assert.equal(item.taskEvidence[0].read, null)
  assert.equal(tasks().find((row) => row.id === b.id).corrected, true)
  assert.doesNotMatch(JSON.stringify(item), /private-|登录|订单|nebis-task-attribution-/)
})

test('按来源、版本和先后顺序核对，切换版本后的信号不污染旧版，重复曝光只计一项任务', (t) => {
  const { prompt, expose, read, event, effects } = sandbox(t)
  const a = prompt(-100, '实现订单导出')
  event(-95, { signals: [{ type: 'S1' }] })
  read(-90)
  expose(-80)
  expose(-70, a.id)
  read(-65, other)
  expose(-60, a.id, other)
  expose(-60, a.id, other, 'team')
  read(-55, other)
  prompt(-50, '不对，导出字段错了')
  event(-40, { signals: [{ type: 'S1' }] })
  const items = effects()
  const old = items.find((item) => item.knowledgeId === knowledgeId)
  const current = items.find((item) => item.knowledgeId === other && !item.scope)
  assert.deepEqual([old.tasks, old.readTasks, old.correctedTasks, old.failedTasks, old.unattributedExposures], [1, 0, 0, 0, 0])
  assert.deepEqual([current.readTasks, current.correctedTasks, current.failedTasks, current.postReadTasks, current.postReadFlaggedTasks], [1, 1, 1, 1, 1])
  assert.equal(items.find((item) => item.scope === 'team').taskEvidence[0].read, null)
})

test('带版本的人工纠正只影响对应版本，保留同任务其他知识的独立结果', (t) => {
  const { prompt, expose, review, effects } = sandbox(t)
  const a = prompt(-90, '实现订单导出')
  expose(-80, a.id)
  expose(-70, a.id, 'memory:layout@abcdef123456')
  review(-60, a.id, 'corrected', knowledgeId)
  const items = effects()
  assert.equal(items.find((item) => item.knowledgeId === knowledgeId).correctedTasks, 1)
  assert.equal(items.find((item) => item.knowledgeId !== knowledgeId).correctedTasks, 0)
})

test('同来源同毫秒出现两版时不按日志先后猜测有效版本，后续单版可恢复归属', (t) => {
  const { prompt, expose, read, event, effects } = sandbox(t)
  const a = prompt(-100, '实现订单导出')
  expose(-90, a.id)
  expose(-90, a.id, other)
  event(-80, { signals: [{ type: 'S1' }] })
  expose(-70, a.id, other)
  read(-60, other)
  const items = effects()
  assert.ok(items.every((item) => item.unattributedExposures === 1 && item.failedTasks === 0))
  assert.equal(items.find((item) => item.knowledgeId === other).readTasks, 1)
})

test('无任务边界、同毫秒歧义、失效或未知任务摘要单列，缺失证据保留未知', (t) => {
  const { prompt, expose, event, effects, tasks } = sandbox(t)
  expose(-100)
  event(-99)
  const a = prompt(-90, '实现订单导出')
  prompt(-90, '调整登录布局')
  expose(-89)
  prompt(-80, '检查新模块')
  expose(-75, null)
  expose(-70, 'f'.repeat(24))
  expose(-60, a.id)
  const [item] = effects()
  assert.deepEqual([item.exposures, item.unattributedExposures, item.tasks], [5, 4, 1])
  const [detail] = item.taskEvidence
  assert.deepEqual([detail.taskId, detail.read, detail.observed, detail.failed, detail.corrected], [a.id, null, null, null, null])
  assert.equal(tasks().filter((task) => task.knowledgeIds.length).length, 1)
  assert.ok(tasks().every((task) => task.tokens === null && task.accepted === null && task.used === null))
})

test('已有纠正和复验后再发生独立明确纠正，保留原验收并重新列入待验收', (t) => {
  const { cwd, prompt, event, review, tasks } = sandbox(t)
  const a = prompt(-100, '实现订单导出')
  prompt(-90, '不对，请重做')
  review(-80, a.id)
  event(-70, { signals: [correction], outcome: 'partial', event: 'UserPromptSubmit' })
  const [task] = tasks()
  assert.deepEqual([task.accepted, task.corrected, task.lastCorrectionAt, task.feedback.length], [null, true, iso(-70), 1])
  review(-60, a.id)
  event(-50, { event: 'Stop', signals: [correction] })
  assert.equal(tasks()[0].accepted, true)
  assert.equal(tasks()[0].feedback.length, 2)
})

test('DSH 关闭自动召回时优先按任务核对，只有轮次的交付独立验收，无标识留在会话中', (t) => {
  const tool = 'deepseek-harness'
  const { cwd, event, review, tasks, session } = sandbox(t, tool)
  const deliver = (delta, ids, signals = []) => {
    const row = normalize({ session, ts: iso(delta), signals, ...ids }, { cwd, tool, source: 'plugin' })
    assert.doesNotMatch(JSON.stringify(row), /private-(?:work|turn)/)
    event(delta, { ...row, project: 'project' })
  }
  deliver(-100, { task_id: 'private-work', turn_id: 'private-turn-1' })
  const [a] = tasks()
  review(-95, a.id)
  deliver(-90, { turn_id: 'private-turn-2' })
  deliver(-80, { turnId: 'private-turn-3' })
  deliver(-75, { turn_id: 'private-turn-2' })
  deliver(-70, {})
  const before = tasks()
  assert.equal(before.length, 4)
  assert.equal(before.find((row) => row.id === a.id).accepted, true)
  assert.ok(before.every((row) => row.tokens === null && row.turns === null && row.used === null))
  deliver(-60, { taskId: 'private-work', turnId: 'private-turn-4' }, [correction])
  const after = tasks()
  assert.equal(after.length, 4)
  assert.equal(after.find((row) => row.id === a.id).accepted, null)
  assert.deepEqual(after.filter((row) => row.corrected).map((row) => row.id), [a.id])
})

test('DSH 中途开启召回后保留首个边界前按任务和轮次验收的交付', (t) => {
  const tool = 'deepseek-harness'
  const { cwd, session, prompt, event, review, tasks } = sandbox(t, tool)
  const deliver = (delta, ids) => event(delta, { source: 'plugin', ...ids })
  deliver(-100, { taskHash: turnDigest('A'), turn: turnDigest(1) })
  deliver(-90, { turn: turnDigest(2) })
  const earlier = tasks().map((task) => task.id)
  assert.equal(earlier.length, 2)
  for (const id of earlier) review(-80, id)
  const b = prompt(-70, '检查新模块', 'B')
  deliver(-60, { taskHash: turnDigest('B'), turn: turnDigest(3) })
  const after = buildTasks('project', cwd, { now })
  assert.deepEqual(after.warnings, [])
  assert.deepEqual(after.tasks.filter((task) => task.accepted).map((task) => task.id), earlier)
  assert.equal(after.periodFeedback.summary.accepted, 2)
  assert.equal(after.tasks.find((task) => task.id === b.id).accepted, null)
  const a = observeTask('project', cwd, { tool, session, taskId: 'A', turnId: 4, prompt: '继续', now: now - 50 })
  assert.equal(tasks().find((task) => task.id === a.id).accepted, true)
  assert.equal(buildTasks('project', cwd, { now }).periodFeedback.summary.accepted, 2)
})

test('DSH 边界截断后保留首个完整提示前的显式交付，不猜测会话归属', (t) => {
  const { cwd, prompt, event } = sandbox(t, 'deepseek-harness')
  event(-100, { source: 'plugin', taskHash: turnDigest('A'), accepted: true, humanMinutes: 15, tokens: { in: 100, out: 10 } })
  event(-90, { source: 'plugin', turn: turnDigest(2), accepted: false })
  const a = prompt(-70, '继续检查导出', 'A')
  const report = () => buildTasks('project', cwd, { now })
  const before = report().tasks
  assert.equal(before.length, 2)
  const task = before.find((row) => row.id === a.id)
  assert.deepEqual([task.accepted, task.humanMinutes, task.tokens], [true, 15, 110])
  event(-80, { source: 'plugin', accepted: false })
  const dir = taskDirectory('project', cwd, 'boundaries')
  const log = path.join(dir, fs.readdirSync(dir)[0])
  fs.appendFileSync(log, '{')
  const partial = report()
  assert.deepEqual(partial.tasks, before)
  assert.equal(partial.excluded, 1)
  fs.writeFileSync(log, '{')
  const empty = report()
  assert.deepEqual(empty.tasks, [])
  assert.equal(empty.excluded, 3)
})

test('ZCode 同轮纠正重送沿用原边界时间，独立新轮仍需复验', (t) => {
  const { cwd, session, prompt, event, review, tasks, expose, effects } = sandbox(t)
  const a = prompt(-100, '实现订单导出', 'A')
  function correct(delta, turnId) {
    observeTask('project', cwd, { tool: 'zcode', session, taskId: 'A', turnId, prompt: '不对，导出全部订单', now: now + delta })
    event(delta + 1, { taskId: a.id, turn: turnDigest(turnId), signals: [correction], outcome: 'partial' })
  }
  correct(-90, 2)
  review(-80, a.id)
  expose(-70, a.id)
  correct(-60, 2)
  const [retry] = tasks()
  assert.deepEqual([retry.turns, retry.corrections, retry.accepted, retry.lastCorrectionAt], [2, 1, true, iso(-90)])
  assert.equal(effects()[0].correctedTasks, 0)
  correct(-50, 3)
  const [next] = tasks()
  assert.deepEqual([next.turns, next.corrections, next.accepted, next.lastCorrectionAt], [3, 2, null, iso(-50)])
  assert.equal(effects()[0].correctedTasks, 1)
})

test('DSH 无提示边界时，同一任务重送纠正按轮次去重，新轮次仍撤销复验', (t) => {
  const { event, review, tasks } = sandbox(t, 'deepseek-harness')
  const correct = (delta, turn) => event(delta, { source: 'plugin', taskHash: turnDigest('A'), turn: turnDigest(turn), signals: [correction] })
  correct(-90, 1)
  const [task] = tasks()
  review(-80, task.id)
  correct(-70, 1)
  assert.equal(tasks()[0].accepted, true)
  correct(-60, 2)
  const [next] = tasks()
  assert.deepEqual([next.accepted, next.lastCorrectionAt, next.corrections], [null, iso(-60), 2])
})

test('插件的晚到纠正按摘要归原任务，缺少用量时也能重新核对', (t) => {
  const tool = 'deepseek-harness'
  const { cwd, prompt, event, review, tasks, session } = sandbox(t, tool)
  const a = prompt(-100, '实现订单导出', 'private-export')
  review(-90, a.id)
  const b = prompt(-80, '调整登录布局', 'private-login')
  const row = normalize({ session, ts: iso(-70), signals: [correction], task_id: 'private-export' }, { cwd, tool, source: 'plugin' })
  assert.doesNotMatch(JSON.stringify(row), /private-export/)
  event(-70, { ...row, project: 'project' })
  const report = tasks()
  assert.equal(report.find((r) => r.id === a.id).accepted, null)
  assert.equal(report.find((r) => r.id === b.id).corrected, false)
})

test('任务边界不设宿主白名单：形状合法的第三方工具 id（含点）也能建立任务并关联队列事件', (t) => {
  const tool = 'acme.host'
  const { cwd, session, prompt, event, tasks } = sandbox(t, tool)
  const a = prompt(-100, '实现订单导出', 'private-export')
  assert.ok(a && typeof a.id === 'string', 'a well-formed third-party tool id must create a boundary')
  assert.equal(a.tool, tool)
  const row = normalize({ session, ts: iso(-80), signals: [correction], task_id: 'private-export' }, { cwd, tool, source: 'native-hook' })
  event(-80, { ...row, project: 'project' })
  const report = tasks()
  const found = report.find((entry) => entry.id === a.id)
  assert.ok(found, 'the boundary row is readable again')
  assert.equal(found.corrected, true, 'queue events for dotted third-party tool ids attach to the task')
})

test('task-summary: 基于事件时间戳的自动壁钟耗时与一等返工率统计', (t) => {
  // 1. 纯函数边界测试：wallDurationMs / reworkOf / summarize
  assert.equal(wallDurationMs({ durationMs: 1250 }), 1250)
  assert.equal(
    wallDurationMs({ startedAt: '2026-12-20T10:00:00.000Z', endedAt: '2026-12-20T10:00:12.500Z' }),
    12500,
  )
  assert.equal(
    wallDurationMs({
      startedAt: '2026-12-20T10:00:00.000Z',
      events: [{ ts: '2026-12-20T10:00:05.000Z' }, { ts: '2026-12-20T10:00:20.000Z' }],
    }),
    20000,
  )
  // 单点事件或倒流时间戳无法证明壁钟耗时，返回 null
  assert.equal(wallDurationMs({ startedAt: '2026-12-20T10:00:00.000Z' }), null)
  assert.equal(
    wallDurationMs({ startedAt: '2026-12-20T10:00:10.000Z', endedAt: '2026-12-20T10:00:05.000Z' }),
    null,
  )

  assert.equal(reworkOf({ corrected: true, firstPass: false }), true)
  assert.equal(reworkOf({ corrected: false, firstPass: false }), true)
  assert.equal(reworkOf({ corrected: false, firstPass: null }), false)
  assert.equal(reworkOf({ corrected: null, firstPass: null }), null)

  const summary = summarizeTasks([
    {
      startedAt: '2026-12-20T10:00:00.000Z',
      endedAt: '2026-12-20T10:00:10.000Z',
      corrected: false,
      corrections: 0,
      firstPass: true,
      accepted: true,
      failed: false,
      outcome: 'success',
      tokens: 100,
      humanMinutes: null,
      turns: 1,
    },
    {
      startedAt: '2026-12-20T10:01:00.000Z',
      events: [{ ts: '2026-12-20T10:01:30.000Z' }],
      corrected: true,
      corrections: 2,
      firstPass: false,
      accepted: true,
      failed: false,
      outcome: 'success',
      tokens: 200,
      humanMinutes: null,
      turns: 3,
    },
    {
      startedAt: '2026-12-20T10:02:00.000Z',
      corrected: null,
      corrections: null,
      firstPass: null,
      accepted: null,
      failed: false,
      outcome: 'unknown',
      tokens: null,
      humanMinutes: null,
      turns: null,
    },
  ])
  assert.deepEqual(summary.wallTime, {
    known: 2,
    unknown: 1,
    coverage: 0.6667,
    totalMs: 40000,
    averageMs: 20000,
    medianMs: 20000,
  })
  assert.deepEqual(summary.rework, {
    known: 2,
    reworked: 1,
    clean: 1,
    unknown: 1,
    coverage: 0.6667,
    rate: 0.5,
    totalCorrections: 2,
    averageCorrections: 1,
  })

  // 2. 端到端通过 buildTasks 自动推算 endedAt、durationMs、wallTime 与 rework
  const { cwd, prompt, event } = sandbox(t)
  const taskA = prompt(-10000, '实现导出接口', 'A')
  event(-4000, { taskId: taskA.id, outcome: 'success', signals: [] })
  const taskB = prompt(-3000, '修复登录校验', 'B')
  event(-1000, { taskId: taskB.id, outcome: 'partial', signals: [correction] })
  // 单点任务（仅有 prompt 无后续事件），壁钟耗时应保持未知
  prompt(-500, '只提了一句尚未结束', 'C')

  const built = buildTasks('project', cwd, { now })
  const builtA = built.tasks.find((row) => row.id === taskA.id)
  const builtB = built.tasks.find((row) => row.id === taskB.id)
  const builtC = built.tasks.find((row) => row.id !== taskA.id && row.id !== taskB.id)
  assert.equal(builtA.durationMs, 6000)
  assert.equal(builtB.durationMs, 2000)
  assert.equal(builtC.endedAt, null)
  assert.equal(builtC.durationMs, null)
  assert.equal(built.summary.wallTime.known, 2)
  assert.equal(built.summary.wallTime.unknown, 1)
  assert.equal(built.summary.wallTime.totalMs, 8000)
  assert.equal(built.summary.wallTime.averageMs, 4000)
  assert.equal(built.summary.wallTime.medianMs, 4000)
  assert.equal(built.summary.rework.known, 3)
  assert.equal(built.summary.rework.reworked, 1)
  assert.equal(built.summary.rework.clean, 2)
  assert.equal(built.summary.rework.rate, 0.3333)
})
