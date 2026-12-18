import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { observeTask, readTaskLog, taskDirectory, taskFile } from '../src/boundaries.mjs'
import { pendingFeedback } from '../src/feedback.mjs'
import { buildTasks } from '../src/tasks.mjs'
import { readTestResult } from '../src/test-results.mjs'
import { sha256 } from '../src/util.mjs'

const cli = fileURLToPath(new URL('../bin/nebis.mjs', import.meta.url))
const base = Date.now() - 60000

function sandbox(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'nebis-workflow-')))
  const home = path.join(root, 'home')
  const cwd = path.join(root, 'private-project')
  const other = path.join(root, 'other', path.basename(cwd))
  for (const dir of [home, cwd, other]) fs.mkdirSync(path.join(dir, '.nebis'), { recursive: true })
  for (const name of ['HOME', 'USERPROFILE', 'DSH_PROFILE_DIR', 'NEBIS_TEAM_DIR']) {
    const saved = process.env[name]
    t.after(() => { if (saved === undefined) delete process.env[name]; else process.env[name] = saved })
    if (name === 'HOME' || name === 'USERPROFILE') process.env[name] = home
    else delete process.env[name]
  }
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  function task(index, scope = 'project', project = cwd, delta = index) {
    return observeTask(scope, project, { tool: 'zcode', session: 'private-session', prompt: '修复 private-content',
      taskId: `private-${index}`, now: base + delta }).id
  }
  function run(args, code = 0, json = true) {
    const p = spawnSync(process.execPath, [cli, 'feedback', ...args, ...(json ? ['--json'] : [])], { cwd, encoding: 'utf8' })
    assert.equal(p.status, code, p.stdout + p.stderr)
    assert.doesNotMatch(p.stdout + p.stderr, /private-|nebis-workflow-/)
    return json ? JSON.parse(p.stdout) : p.stdout
  }
  const history = (taskId) => readTaskLog(taskFile(taskDirectory('project', cwd, 'feedback'), taskId))
  return { cwd, other, run, task, history }
}

test('快捷预览锁定完整 ID，活动并列时拒绝猜测，重复提交不会选中下一项', (t) => {
  const { cwd, task, run, history } = sandbox(t)
  const a = task(1)
  const b = task(2)
  const preview = run(['--latest', '--accepted', '--minutes', '2', '--purpose', 'delivery'])
  assert.equal(preview.taskId, b)
  assert.equal(preview.written, false)
  assert.equal(fs.existsSync(taskDirectory('project', cwd, 'feedback')), false)
  const c = task(3)
  run(['--latest', '--accepted', '--write'], 2)
  const command = preview.writeCommand.split(' ').slice(2)
  assert.equal(run(command).written, true)
  assert.ok(preview.writeCommand.includes('--review-token'))
  run(command, 2)
  assert.deepEqual(history(b).map((row) => [row.status, row.minutes, row.purpose]), [['accepted', 2, 'delivery']])
  assert.deepEqual([history(a), history(c)], [[], []])
  task(4, 'project', cwd, 3)
  run(['--latest', '--corrected'], 2)
})

test('待办只含当前项目，抽样稳定，批量先核对全部 ID，重复或跨项目提交不写入', (t) => {
  const { cwd, other, task, run } = sandbox(t)
  const local = Array.from({ length: 24 }, (_, i) => task(i, 'user'))
  const foreign = task(24, 'user', other)
  const scope = ['--scope', 'user']
  const report = run([...scope, '--pending'])
  assert.deepEqual(report.tasks.map((item) => item.taskId), [...local].reverse())
  const args = [...scope, '--pending', '--sample', '50']
  const sample = run(args)
  assert.equal(sample.total, local.length)
  assert.deepEqual(sample, pendingFeedback('user', cwd, { sample: 50 }))
  assert.deepEqual(sample.tasks, report.tasks.filter((item) => parseInt(item.taskId.slice(0, 8), 16) % 100 < 50))
  const [a, b] = local
  const batch = [...scope, '--batch', `${a},${b}`, '--rejected', '--minutes', '1.5']
  assert.deepEqual(run(batch).results.map((row) => [row.taskId, row.written]), [[a, false], [b, false]])
  for (const bad of [foreign, a, '', 'bad', 'a'.repeat(24)]) run([...scope, '--batch', `${a},${bad}`, '--accepted', '--write'], 2)
  assert.equal(fs.existsSync(taskDirectory('user', cwd, 'feedback')), false)
  assert.equal(run([...batch, '--write']).written, true)
  assert.equal(run([...batch, '--write']).duplicate, true)
  for (const id of [a, b]) {
    const rows = readTaskLog(taskFile(taskDirectory('user', cwd, 'feedback'), id))
    assert.deepEqual(rows.map((r) => [r.status, r.minutes]), [['rejected', 1.5]])
  }
  assert.deepEqual(run(args).tasks, sample.tasks.filter((item) => ![a, b].includes(item.taskId)))
  assert.deepEqual(pendingFeedback('user', other).tasks.map((item) => item.taskId), [foreign])
})

test('批量写入中途失败时回滚已追加的行，重试只写一次', (t) => {
  const { cwd, task, run, history } = sandbox(t)
  const a = task(1)
  const b = task(2)
  run(['--task', a, '--corrected', '--write'])
  const before = history(a)
  const script = `
    import fs from 'node:fs'
    import { cmdFeedback } from '${new URL('../src/feedback.mjs', import.meta.url)}'
    const append = fs.appendFileSync
    fs.appendFileSync = (file, data, encoding) => {
      if (file.endsWith('${b}.jsonl')) {
        append(file, '{', encoding)
        throw new Error('partial write')
      }
      append(file, data, encoding)
    }
    cmdFeedback({ batch: '${a},${b}', accepted: true, write: true }, [], process.cwd())`
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', script], { cwd, encoding: 'utf8' })
  assert.equal(result.status, 1, result.stderr)
  assert.deepEqual(history(a), before)
  assert.equal(fs.existsSync(taskFile(taskDirectory('project', cwd, 'feedback'), b)), false)
  const batch = ['--batch', `${a},${b}`, '--accepted', '--write']
  assert.equal(run(batch).written, true)
  assert.equal(run(batch).duplicate, true)
  assert.deepEqual(history(a).map((row) => row.status), ['corrected', 'accepted'])
  assert.deepEqual(history(b).map((row) => row.status), ['accepted'])
})

test('已通过的任务纠正后重新待验收，再验收保留纠正证据且不算首次通过', (t) => {
  const { cwd, task, run, history } = sandbox(t)
  const id = task(1)
  const review = (status) => run(['--task', id, status, '--write'])
  review('--accepted')
  assert.equal(run(['--pending']).total, 0)
  review('--corrected')
  assert.equal(review('--corrected').duplicate, true)
  assert.equal(run(['--pending']).tasks[0].corrected, true)
  assert.match(run(['--pending', '--locale', 'zh-CN'], 0, false), /纠正后待验收/)
  review('--accepted')
  const [row] = buildTasks('project', cwd).tasks
  assert.deepEqual([row.accepted, row.firstPass, row.corrections], [true, false, 1])
  assert.deepEqual(history(id).map((r) => r.status), ['accepted', 'corrected', 'accepted'])
  assert.equal(run(['--pending']).total, 0)
})

test('宿主明确纠正让已通过任务重新待验收，复验后重复累计快照不再重开', (t) => {
  const { cwd, task, run, history } = sandbox(t)
  const id = task(1)
  const accept = () => run(['--task', id, '--accepted', '--write'])
  accept()
  const corrected = observeTask('project', cwd, { tool: 'zcode', session: 'private-session', prompt: '不对，应该导出全部订单' })
  assert.equal(corrected.id, id)
  assert.deepEqual(run(['--pending']).tasks.map((r) => r.taskId), [id])
  assert.equal(accept().written, true)
  const signal = { project: path.basename(cwd), source: 'native-hook', session: 'private-session', tool: 'zcode',
    event: 'Stop', ts: new Date().toISOString(), signals: [{ type: 'S2', categories: { explicit: 1 } }] }
  const [again] = buildTasks('project', cwd, { rows: [signal] }).tasks
  assert.deepEqual([again.accepted, again.firstPass, again.corrections], [true, false, 1])
  assert.deepEqual(history(id).map((row) => row.status), ['accepted', 'accepted'])
})

test('技术报告只记录结论和摘要，独立于人工验收，历史查询遵守截止时间', (t) => {
  const { cwd, task, run, history } = sandbox(t)
  const id = task(1)
  const report = 'private-report.json'
  const file = path.join(cwd, report)
  const text = JSON.stringify({ success: true, numPassedTests: 3, numFailedTests: 0, command: 'touch private-flag', detail: 'private-text' })
  fs.writeFileSync(file, text)
  const args = ['--task', id, '--test-result', report]
  const dir = taskDirectory('project', cwd, 'test-results')
  const preview = run(args)
  assert.equal(preview.testResult.sha256, sha256(text))
  assert.equal(preview.written, false)
  assert.equal(fs.existsSync(dir), false)
  assert.equal(run([...args, '--write']).written, true)
  assert.equal(run([...args, '--write']).duplicate, true)
  assert.equal(fs.existsSync(path.join(cwd, 'private-flag')), false)
  assert.deepEqual(history(id), [])
  const result = readTestResult(dir, id)
  assert.equal(result.status, 'passed')
  assert.equal(readTestResult(dir, id, Date.parse(result.ts) - 1), null)
  assert.deepEqual(run(['--pending']).tasks[0].testResult, result)
  const [row] = buildTasks('project', cwd).tasks
  assert.deepEqual([row.accepted, row.firstPass, row.feedback.length], [null, null, 0])
  fs.writeFileSync(file, JSON.stringify({ taskId: id, status: 'failed' }))
  const combined = [...args, '--accepted', '--write']
  assert.equal(run(combined).written, true)
  assert.equal(run(combined).duplicate, true)
  assert.deepEqual(history(id).map((r) => [r.source, r.status]), [['manual', 'accepted']])
  assert.equal(readTestResult(dir, id).status, 'failed')
  assert.deepEqual(readTestResult(dir, id, Date.parse(result.ts)), result)
  assert.equal(readTaskLog(taskFile(dir, id)).length, 2)
  const log = taskFile(dir, id)
  assert.doesNotMatch(fs.readFileSync(log, 'utf8'), /private-|command|detail/)
  fs.appendFileSync(log, '{"private-')
  const damaged = fs.readFileSync(log, 'utf8')
  run([...args, '--rejected', '--write'], 2)
  assert.equal(fs.readFileSync(log, 'utf8'), damaged)
  assert.deepEqual(history(id).map((r) => r.status), ['accepted'])
})

test('无效报告和互斥参数不会落下部分验收记录', (t) => {
  const { cwd, task, run, history } = sandbox(t)
  const id = task(1)
  const file = path.join(cwd, 'bad.json')
  const review = ['--task', id, '--accepted', '--write']
  const report = [...review, '--test-result', 'bad.json']
  for (const input of ['{', '{}', '{"status":"accepted"}', '{"status":"passed","taskId":"bad"}',
    '{"success":true,"numPassedTests":1,"numFailedTests":1}', ' '.repeat(65536) + '{"status":"passed"}']) {
    fs.writeFileSync(file, input)
    run(report, 2)
  }
  fs.writeFileSync(file, '{"status":"passed"}')
  fs.symlinkSync(file, path.join(cwd, 'link'))
  for (const name of ['link', '../bad.json', file]) run([...review, '--test-result', name], 2)
  fs.linkSync(file, path.join(cwd, 'hardlink'))
  run(report, 2)
  for (const args of [['--pending', '--write'], ['--pending', '--accepted'], ['--pending', '--task', id],
    ['--sample', '10', '--accepted'], ['--latest', '--task', id, '--accepted'], ['--batch', id, '--test-result', 'bad.json'],
    ['--task', id, '--test-result', 'bad.json', '--minutes', '2'], ...['0', '101', '1.5', 'x'].map((x) => ['--pending', '--sample', x])]) run(args, 2)
  assert.deepEqual(history(id), [])
  assert.equal(fs.existsSync(taskDirectory('project', cwd, 'test-results')), false)
})

test('面板验收摘要绑定原作用域和活动，过期、跨任务和并发重放均拒绝', (t) => {
  const { task, run, history } = sandbox(t)
  const id = task(1)
  const other = task(2)
  const token = () => run(['--pending']).tasks.find((r) => r.taskId === id).reviewToken
  const args = (key, target = id) => ['--task', target, '--review-token', key, '--accepted']
  const first = token()
  assert.match(first, /^[a-f0-9]{64}$/)
  assert.equal(run(args(first)).written, false)
  run([...args(first, other), '--write'], 2)
  task(1, 'project', undefined, 500)
  run([...args(first), '--write'], 2)
  const renewed = token()
  assert.notEqual(first, renewed)
  run(['--task', id, '--corrected', '--write'])
  run([...args(renewed), '--write'], 2)
  const current = token()
  assert.equal(run([...args(current), '--write']).written, true)
  run([...args(current), '--write'], 2)
  assert.deepEqual(history(id).map((r) => r.status), ['corrected', 'accepted'])
  assert.deepEqual(history(other), [])
})

function interactiveToday(cwd, input, extra = []) {
  const script = `process.stdin.isTTY = process.stdout.isTTY = true; import(require('node:url').pathToFileURL(process.argv[1]).href)`
  return spawnSync(process.execPath, ['-e', script, cli, 'today', '--review', '--scope', 'project', '--locale', 'zh', ...extra], {
    cwd, input, encoding: 'utf8', timeout: 15000,
  })
}

test('today --review 交互验收：显示一张卡，选判定并确认后才写入', (t) => {
  const { cwd, task, history } = sandbox(t)
  const id = task(1)
  const result = interactiveToday(cwd, 'a\n3\ny\n')
  assert.equal(result.status, 0, result.stderr + result.stdout)
  assert.match(result.stdout, /待核对/)
  assert.match(result.stdout, /验收通过/)
  assert.match(result.stdout, /已保存/)
  assert.deepEqual(history(id).map((row) => [row.status, row.minutes]), [['accepted', 3]])
})

test('today --review 交互验收：按键取消不写入，跳过不询问分钟，非终端拒绝', (t) => {
  const { cwd, task, history, run } = sandbox(t)
  const id = task(1)
  const cancelled = interactiveToday(cwd, 'a\n\nn\n')
  assert.equal(cancelled.status, 0, cancelled.stderr + cancelled.stdout)
  assert.deepEqual(history(id), [])
  const skipped = interactiveToday(cwd, 's\ny\n')
  assert.equal(skipped.status, 0, skipped.stderr + skipped.stdout)
  assert.match(skipped.stdout, /已保存/)
  assert.equal(run(['--pending']).tasks.some((item) => item.taskId === id), false)
  assert.deepEqual(readTaskLog(taskFile(taskDirectory('project', cwd, 'review-history'), id)).map((row) => row.status), ['skip'])
  assert.deepEqual(history(id), [])
  const plain = spawnSync(process.execPath, [cli, 'today', '--review', '--scope', 'project'], { cwd, encoding: 'utf8' })
  assert.equal(plain.status, 2)
  assert.match(plain.stderr, /terminal|终端/i)
  const json = interactiveToday(cwd, '', ['--json'])
  assert.equal(json.status, 2)
})
