import assert from 'node:assert/strict'
import { execFile, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { observeTask } from '../src/boundaries.mjs'
import { assignExperiment, buildExperiment } from '../src/experiment.mjs'
import { pendingFeedback } from '../src/feedback.mjs'
import { reviewHistory } from '../src/review-sampling.mjs'
import { appendQueue } from '../src/store.mjs'
import { buildTasks } from '../src/tasks.mjs'
import { sha256 } from '../src/util.mjs'

const cli = fileURLToPath(new URL('../bin/nebis.mjs', import.meta.url))
const runAsync = promisify(execFile)

function sandbox(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'nebis-review-')))
  const home = path.join(root, 'home')
  const cwd = path.join(root, 'private-project')
  const stats = path.join(cwd, '.nebis', 'stats')
  const file = path.join(stats, 'experiment.json')
  fs.mkdirSync(home)
  fs.mkdirSync(stats, { recursive: true })
  for (const key of ['HOME', 'USERPROFILE', 'DSH_PROFILE_DIR', 'NEBIS_TEAM_DIR']) {
    const saved = process.env[key]
    t.after(() => { if (saved === undefined) delete process.env[key]; else process.env[key] = saved })
    if (['HOME', 'USERPROFILE'].includes(key)) process.env[key] = home
    else delete process.env[key]
  }
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  function run(args, code = 0) {
    const p = spawnSync(process.execPath, [cli, ...args, '--json'], { cwd, encoding: 'utf8' })
    assert.equal(p.status, code, p.stderr + p.stdout)
    assert.doesNotMatch(p.stdout + p.stderr, /private-|nebis-review-/)
    return JSON.parse(p.stdout)
  }
  const observe = (n, prompt = '修复 private-prompt') => observeTask('project', cwd, {
    tool: 'zcode', session: `private-session-${n}`, taskId: `private-task-${n}`, prompt,
  })
  const pending = () => pendingFeedback('project', cwd).tasks
  const state = () => JSON.parse(fs.readFileSync(file, 'utf8'))
  const tasks = () => buildTasks('project', cwd).tasks
  return { cwd, stats, file, run, observe, pending, state, tasks }
}

const review = (item, status) => ['feedback', '--task', item.taskId, `--${status}`, '--review-token', item.reviewToken]

test('跳过只隐藏当前活动，旧确认与并发写入只能成功一次，明确纠正后重新核对', async (t) => {
  const { cwd, stats, run, observe, pending, tasks } = sandbox(t)
  const first = observe(1)
  const [card] = pending()
  assert.equal(card.project, first.project)
  assert.equal(card.reviewKind, 'routine')
  assert.equal(card.featured, true)
  const skip = review(card, 'skip')
  assert.equal(run(skip).written, false)
  assert.deepEqual(pending(), [card])
  for (const args of [skip.slice(0, 4), [...skip, '--minutes', '1'], [...skip, '--accepted'], [...skip, '--test-result', 'x']]) {
    run([...args, '--write'], 2)
  }
  const race = await Promise.allSettled([0, 1].map(() => runAsync(process.execPath, [cli, ...skip, '--write', '--json'], { cwd })))
  const winners = race.filter((r) => r.status === 'fulfilled')
  assert.equal(winners.length, 1)
  assert.equal(race.find((r) => r.status === 'rejected').reason.code, 2)
  assert.deepEqual(JSON.parse(winners[0].value.stdout), { scope: 'project', taskId: first.id, status: 'skip', source: 'manual',
    evidence: 'user', minutes: null, knowledgeId: null, written: true, duplicate: false })
  assert.deepEqual(pending(), [])
  run([...review(card, 'accepted'), '--write'], 2)
  assert.equal(fs.existsSync(path.join(stats, 'feedback')), false)
  assert.deepEqual(tasks().map((r) => [r.accepted, r.firstPass, r.feedback]), [[null, null, []]])
  observe(1, '继续')
  const [renewed] = pending()
  assert.notEqual(renewed.reviewToken, card.reviewToken)
  observe(1, '继续处理')
  run([...review(renewed, 'accepted'), '--write'], 2)
  const accept = review(pending()[0], 'accepted')
  const results = await Promise.allSettled([0, 1].map(() => runAsync(process.execPath, [cli, ...accept, '--write', '--json'], { cwd })))
  assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1)
  observe(1, '不对，应该导出全部订单')
  observe(2)
  const [again, other] = pending()
  assert.equal(again.taskId, first.id)
  assert.equal(again.recheck, true)
  assert.equal(again.featured, true)
  assert.equal(other.featured, false)
  run([...review(again, 'accepted'), '--write'])
  const task = tasks().find((r) => r.id === first.id)
  assert.equal(task.firstPass, false)
  assert.deepEqual(task.feedback.map((r) => r.status), ['accepted', 'accepted'])
})

test('用户库仅隔离已知外项目的任务歧义，本项目归属不明或队列损坏时仍拒绝写入', (t) => {
  const { cwd, run } = sandbox(t)
  const root = path.join(process.env.HOME, '.nebis')
  const other = path.join(path.dirname(cwd), 'other', path.basename(cwd))
  for (const dir of [root, other]) fs.mkdirSync(dir, { recursive: true })
  const tool = 'deepseek-harness'
  const session = 'private-session'
  const observe = (dir) => observeTask('user', dir, { tool, session, taskId: 'A', prompt: '检查导出', now: Date.now() - 1000 })
  const local = observe(cwd)
  observe(other)
  const ambiguous = (dir) => appendQueue('user', { tool, session, source: 'plugin', signals: [], cwd: dir,
    project: path.basename(dir), ts: new Date().toISOString(), taskHash: 'f'.repeat(24) }, { cwd: dir })
  ambiguous(other)
  assert.ok(buildTasks('user', cwd).warnings.includes('Skipped ambiguous task events.'))
  assert.equal(pendingFeedback('user', other).total, null)
  const args = ['feedback', '--scope', 'user']
  const [card] = run([...args, '--pending']).tasks
  assert.equal(card.taskId, local.id)
  assert.equal(run([...review(card, 'accepted'), '--scope', 'user', '--write']).written, true)
  const file = path.join(root, 'stats', 'feedback', `${local.id}.jsonl`)
  const before = fs.readFileSync(file, 'utf8')
  const reject = [...args, '--task', local.id, '--rejected', '--write']
  const damaged = path.join(root, 'queue', 'damaged.jsonl')
  fs.writeFileSync(damaged, '{\n')
  run(reject, 2)
  fs.unlinkSync(damaged)
  ambiguous(cwd)
  run([...args, '--pending'], 2)
  run(reject, 2)
  assert.equal(fs.readFileSync(file, 'utf8'), before)
})

test('展示只接受带实验标识的抽样事件，旧跳过记录仍可读取', (t) => {
  const { cwd, stats, observe } = sandbox(t)
  const { id } = observe(1)
  const read = () => reviewHistory('project', cwd, id, Date.now())
  const { file, displayFile } = read()
  assert.equal(file, path.join(stats, 'review-history', `${id}.jsonl`))
  assert.equal(displayFile, path.join(stats, 'review-displays', `${id}.jsonl`))
  for (const target of [file, displayFile]) fs.mkdirSync(path.dirname(target))
  const write = (target, row) => fs.writeFileSync(target, `${JSON.stringify(row)}\n`)
  const legacy = { ts: new Date().toISOString(), activity: sha256('activity'), status: 'skip', kind: 'routine', experimentId: null }
  const display = { ...legacy, kind: 'sample', status: 'displayed', experimentId: 'a'.repeat(32) }
  write(file, display)
  assert.throws(read, /Invalid review history/)
  write(file, legacy)
  assert.deepEqual(read().rows, [legacy])
  for (const change of [{ status: 'skip' }, { kind: 'routine' }, { kind: 'other' }, { kind: 'diagnostic' }, { experimentId: null }]) {
    write(displayFile, { ...display, ...change })
    assert.throws(read, /Invalid review history/)
  }
  write(displayFile, display)
  assert.deepEqual(read().rows, [legacy, display])
  fs.unlinkSync(displayFile)
  fs.symlinkSync(file, displayFile)
  assert.throws(read, /Invalid task log/)
})

test('两组在分配时独立入样，跳过与诊断不充当随机应答，缺失保留分母', (t) => {
  const { cwd, run, file, observe, pending, state } = sandbox(t)
  run(['experiment', 'start', '--write'])
  const samples = { baseline: [], candidate: [] }
  const controls = []
  for (let n = 0; n < 512 && (controls.length < 2 || Object.values(samples).some((a) => a.length < 2)); n++) {
    const task = observe(n)
    const row = assignExperiment('project', cwd, task)
    if (row.reviewSampled) samples[row.arm].push(task)
    else controls.push({ task, n, arm: row.arm })
  }
  const [control, other] = controls
  assert.ok(Object.values(samples).every((a) => a.length >= 2))
  const initial = fs.readFileSync(file, 'utf8')
  const assignments = state().assignments
  const cards = pending()
  assert.equal(cards.filter((r) => r.featured).length, 1)
  assert.equal(cards[0].reviewKind, 'sample')
  assert.equal(cards[0].featured, true)
  for (const row of assignments) {
    assert.equal(row.reviewProbability, 0.2)
    const card = cards.find((r) => r.taskId === row.taskId)
    assert.equal(card.reviewKind, row.reviewSampled ? 'sample' : 'other')
    assert.equal(card.sampleProbability, 0.2)
  }
  const [a, b] = samples.baseline
  const [c, d] = samples.candidate
  const submit = (task, status) => run([...review(pending().find((r) => r.taskId === task.id), status), '--write'])
  const before = run(['experiment', 'report']).arms.baseline.reviewSampling
  assert.equal(before.displayed, 0)
  assert.equal(before.displayUnknown, before.sampled)
  const card = cards.find((r) => r.taskId === a.id)
  const display = [...review(card, 'displayed'), '--write']
  run(review(card, 'displayed'), 2)
  run(['feedback', '--task', a.id, '--displayed', '--write'], 2)
  run([...review(cards.find((r) => r.taskId === control.task.id), 'displayed'), '--write'], 2)
  assert.equal(fs.existsSync(reviewHistory('project', cwd, a.id, Date.now()).displayFile), false)
  assert.equal(run(display).written, true)
  assert.equal(run(display).duplicate, true)
  const history = reviewHistory('project', cwd, a.id, Date.now())
  assert.equal(fs.existsSync(history.file), false)
  assert.deepEqual(history.rows.map((row) => [row.status, row.kind]), [['displayed', 'sample']])
  assert.equal(pending().find((r) => r.taskId === a.id).reviewToken, card.reviewToken)
  const shown = run(['experiment', 'report']).arms.baseline.reviewSampling
  assert.equal(shown.displayed, 1)
  assert.equal(shown.responded, 0)
  assert.equal(shown.unknown, shown.sampled)
  run([...review(card, 'accepted'), '--write'])
  submit(b, 'skip')
  assert.match(run(['experiment', 'report']).warnings.join(' '), /no display channel/i)
  submit(c, 'corrected')
  run(['feedback', '--task', d.id, '--accepted', '--write'])
  observe(control.n, '不对，应该导出全部订单')
  assert.equal(pending().find((r) => r.taskId === control.task.id).reviewKind, 'diagnostic')
  submit(control.task, 'rejected')
  submit(other.task, 'corrected')
  const report = run(['experiment', 'report'])
  for (const arm of ['baseline', 'candidate']) {
    const { assigned, reviewSampling: review } = report.arms[arm]
    assert.equal(review.eligible, assigned)
    assert.equal(review.sampled, samples[arm].length)
    assert.equal(review.displayed, Number(arm === 'baseline'))
    assert.equal(review.displayUnknown, review.sampled - review.displayed)
    assert.equal(review.displayRate, review.displayed / review.sampled)
    assert.equal(review.displayChannel, 'none')
    assert.equal(review.responded, 1)
    assert.equal(review.missing, review.sampled - 1)
    assert.equal(review.skipped, Number(arm === 'baseline'))
    assert.equal(review.unknown, review.missing - review.skipped)
    assert.equal(review.other.accepted, Number(arm === 'candidate'))
    assert.ok(Math.abs(review.responseRate - 1 / review.sampled) < 1e-10)
    assert.ok(Math.abs(review.coverage - review.sampled / review.eligible) < 1e-10)
    assert.equal(review.diagnostic.rejected, Number(arm === control.arm))
    assert.equal(review.other.corrected, Number(arm === other.arm))
    assert.equal(report.arms[arm].corrected.positive, Number(arm === 'candidate') + Number(arm === control.arm))
    assert.equal(report.arms[arm].accepted.known, Number(arm === 'baseline'))
  }
  assert.equal(report.delta.accepted, null)
  assert.doesNotMatch(report.warnings.join(' '), /zero sampled responses/i)
  const all = run(['tasks']).tasks
  assert.equal(all.find((task) => task.id === control.task.id).accepted, false)
  assert.equal(all.find((task) => task.id === other.task.id).corrected, true)
  const absent = buildExperiment('project', cwd, { tasks: [] })
  assert.equal(absent.arms.baseline.reviewSampling.missing, samples.baseline.length)
  assert.equal(absent.arms.baseline.reviewSampling.displayed, 1)
  assert.equal(absent.arms.baseline.reviewSampling.skipped, 1)
  assert.equal(fs.readFileSync(file, 'utf8'), initial)
  assert.doesNotMatch(initial, /private-/)
})

test('项目实验覆盖用户库入口，历史任务和无标识轮次可手选但不能主动推荐', (t) => {
  const { cwd, run } = sandbox(t)
  fs.mkdirSync(path.join(os.homedir(), '.nebis'))
  const row = { ts: new Date().toISOString(), session: 'private-session', tool: 'deepseek-harness',
    project: path.basename(cwd), cwd, source: 'plugin', signals: [] }
  const read = () => pendingFeedback('user', cwd)
  appendQueue('user', row, { cwd })
  assert.equal(read().review, null)
  appendQueue('user', { ...row, turn: sha256('turn').slice(0, 24) }, { cwd })
  const card = read().review
  assert.ok(card.deliveryKey)
  run(['experiment', 'start', '--write'])
  const manual = read()
  assert.equal(manual.total, 2)
  assert.equal(manual.review, null)
  assert.ok(manual.tasks.every((task) => !task.featured && !task.deliveryKey))
  run([...review(card, 'accepted'), '--scope', 'user', '--write'], 2)
  assert.ok(!fs.existsSync(path.join(os.homedir(), '.nebis', 'stats', 'feedback')))
})

test('实验结束使旧确认失效，跳过日志被替换为链接或损坏时拒绝写入', (t) => {
  const { cwd, stats, run, observe, pending, tasks } = sandbox(t)
  run(['experiment', 'start', '--write'])
  const task = observe(1)
  assignExperiment('project', cwd, task)
  const [card] = pending()
  run(['experiment', 'stop', '--write'])
  run([...review(card, 'accepted'), '--write'], 2)
  const [fresh] = pending()
  const target = path.join(cwd, 'target')
  const dir = path.join(stats, 'review-history')
  const file = path.join(dir, `${task.id}.jsonl`)
  fs.writeFileSync(target, '')
  fs.mkdirSync(dir)
  fs.symlinkSync(target, file)
  run([...review(fresh, 'skip'), '--write'], 1)
  assert.equal(fs.readFileSync(target, 'utf8'), '')
  fs.unlinkSync(file)
  fs.writeFileSync(file, '{')
  run([...review(fresh, 'accepted'), '--write'], 1)
  assert.equal(fs.readFileSync(file, 'utf8'), '{')
  assert.deepEqual(tasks()[0].feedback, [])
})

test('运行中旧实验不回填历史抽样，旧会话沿用原组，增加观测前后均可只读报告', (t) => {
  const { cwd, run, file, observe, state, pending } = sandbox(t)
  run(['experiment', 'start', '--write'])
  const first = observe(1)
  const original = assignExperiment('project', cwd, first)
  const saved = state()
  delete saved.checksum
  delete saved.reviewSampling
  delete saved.assignments[0].reviewSampled
  delete saved.assignments[0].reviewProbability
  const legacy = JSON.stringify({ ...saved, checksum: sha256(JSON.stringify(saved)) })
  fs.writeFileSync(file, legacy)
  assert.equal(pending()[0].sampleProbability, null)
  assert.equal(assignExperiment('project', cwd, first).arm, original.arm)
  const old = run(['experiment', 'report'])
  assert.equal(old.arms[original.arm].reviewSampling.displayRate, null)
  assert.equal(old.arms[original.arm].reviewSampling.displayUnknown, 0)
  assert.equal(old.arms[original.arm].reviewSampling.responseRate, null)
  assert.equal(old.arms[original.arm].reviewSampling.coverage, null)
  assert.equal(fs.readFileSync(file, 'utf8'), legacy)
  const next = observeTask('project', cwd, { tool: 'zcode', session: 'private-session-1', taskId: 'new', prompt: '其他任务' })
  assert.equal(assignExperiment('project', cwd, next).arm, original.arm)
  assert.deepEqual(state().assignments[0], saved.assignments[0])
  const report = run(['experiment', 'report'])
  assert.equal(report.experiment.reviewSampling.addedDuringExperiment, true)
  assert.equal(report.experiment.reviewSampling.startedAt, state().assignments[1].assignedAt)
  assert.equal(report.arms[original.arm].reviewSampling.eligible, 1)
  assert.equal(report.arms[original.arm].reviewSampling.unobserved, 1)
  assert.equal(report.experiment.id, saved.id)
})

test('面板宿主有展示通道时零应答仍提示停止效果判定，无通道宿主改用验收口径', (t) => {
  for (const [tool, pattern, channel] of [['deepseek-harness', /zero sampled responses/i, 'panel'], ['zcode', /no display channel/i, 'none']]) {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'nebis-channel-')))
    const home = path.join(root, 'home'), cwd = path.join(root, 'project')
    fs.mkdirSync(home); fs.mkdirSync(path.join(cwd, '.git'), { recursive: true })
    const saved = {}
    for (const key of ['HOME', 'USERPROFILE', 'DSH_PROFILE_DIR', 'NEBIS_TEAM_DIR']) { saved[key] = process.env[key]; if (['HOME', 'USERPROFILE'].includes(key)) process.env[key] = home; else delete process.env[key] }
    t.after(() => { for (const [key, value] of Object.entries(saved)) { if (value === undefined) delete process.env[key]; else process.env[key] = value } fs.rmSync(root, { recursive: true, force: true }) })
    const run = (args) => { const p = spawnSync(process.execPath, [cli, ...args, '--json'], { cwd, encoding: 'utf8' }); assert.equal(p.status, 0, p.stderr); return JSON.parse(p.stdout) }
    run(['experiment', 'start', '--write'])
    let found = null
    for (let n = 0; n < 512 && !found; n++) {
      const task = observeTask('project', cwd, { tool, session: `s-${n}`, taskId: `t-${n}`, prompt: '检查导出' })
      const row = assignExperiment('project', cwd, task)
      if (row.reviewSampled) found = { task, arm: row.arm }
    }
    assert.ok(found, tool)
    const report = run(['experiment', 'report'])
    assert.equal(report.arms[found.arm].reviewSampling.displayChannel, channel)
    assert.equal(report.arms[found.arm].reviewSampling.sampled, 1)
    assert.equal(report.arms[found.arm].reviewSampling.responded, 0)
    assert.match(report.warnings.join(' '), pattern)
    assert.doesNotMatch(report.warnings.join(' '), channel === 'panel' ? /no display channel/i : /zero sampled responses/i)
    found = null
  }
})
