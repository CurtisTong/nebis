import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { explicitTaskKey, observeTask, readBoundaries, turnDigest } from '../src/boundaries.mjs'
import { appendExposure, exposureKey } from '../src/exposure.mjs'
import { appendQueue, appendUsage, layout } from '../src/store.mjs'
import { buildTasks } from '../src/tasks.mjs'
import { sha256 } from '../src/util.mjs'

const tool = 'zcode'
const session = 'private-session'
const knowledgeId = 'skill:review@123456789abc'
const day = 86400000
const now = Date.now() - 10000
const iso = (delta) => new Date(now + delta).toISOString()

function sandbox(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'nebis-feedback-')))
  const home = path.join(root, 'home')
  const cwd = path.join(root, 'private-project')
  for (const dir of [home, cwd]) fs.mkdirSync(path.join(dir, '.nebis'), { recursive: true })
  for (const name of ['HOME', 'USERPROFILE', 'DSH_PROFILE_DIR', 'NEBIS_TEAM_DIR']) {
    const saved = process.env[name]
    t.after(() => { if (saved === undefined) delete process.env[name]; else process.env[name] = saved })
    if (name === 'HOME' || name === 'USERPROFILE') process.env[name] = home
    else delete process.env[name]
  }
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const submit = (prompt, delta, extra = {}) => observeTask('project', cwd, { tool, session, prompt, now: now + delta, ...extra })
  return { cwd, root, submit, paths: layout('project', { cwd }) }
}

test('会话内的任务切换、纠正、延续、跨任务返回和重试只保存脱敏边界', (t) => {
  const { cwd, submit, paths } = sandbox(t)
  const taskId = 'private-work'
  const turnId = 'private-turn'
  const first = submit('修复 private-api 超时', 0, { taskId, turnId })
  assert.deepEqual(first, { ...exposureKey(tool, session, cwd), id: first.id, type: 'bugfix', startedAt: iso(0) })
  assert.match(first.id, /^[a-f0-9]{24}$/)
  assert.deepEqual(submit('修复 private-api 超时', 1, { taskId, turnId }), first)
  assert.deepEqual(submit('不对，重新实现 private-api', 2), first)
  assert.deepEqual(submit('继续补充测试', 3), first)
  const second = submit('解释 private-api 是什么？', 4)
  assert.equal(second.type, 'simple-qa')
  assert.notEqual(first.id, second.id)
  assert.deepEqual(submit('返回前一项', 5, { taskId }), first)
  for (const [index, [prompt, type]] of [['review this PR', 'review'], ['运行单元测试', 'test'], ['重构模块', 'complex-dev'], ['更新说明', 'default']].entries()) {
    assert.equal(submit(prompt, 6 + index).type, type)
  }
  const { rows, warnings } = readBoundaries('project', cwd, now + 10)
  assert.deepEqual(warnings, [])
  assert.equal(rows.length, 9)
  assert.equal(rows[0].turn, sha256(turnId).slice(0, 24))
  assert.equal(rows[1].correction, true)
  assert.equal(rows[2].turn, null)
  assert.deepEqual(fs.readdirSync(paths.root), ['stats'])
  for (const file of fs.readdirSync(paths.stats, { recursive: true }).filter((name) => name.endsWith('.jsonl'))) {
    assert.doesNotMatch(fs.readFileSync(path.join(paths.stats, file), 'utf8'), /private-|nebis-feedback-|修复|更新说明|review this/)
  }
  assert.deepEqual(readBoundaries('project', cwd, now + 91 * day).rows, [])
})

test('无有效会话、未初始化、锁竞争或存储为链接时静默跳过', (t) => {
  const { cwd, root, submit, paths } = sandbox(t)
  for (const value of [null, 0, '', '   ', 'unknown', 'anon-123']) assert.equal(submit('测试', 0, { session: value }), null)
  for (const value of [null, {}, '', ' ', '<goal_round>继续']) assert.equal(submit(value, 0), null)
  const other = path.join(root, 'other')
  fs.mkdirSync(other)
  assert.equal(observeTask('project', other, { tool, session, prompt: '测试' }), null)
  assert.deepEqual(fs.readdirSync(other), [])
  fs.writeFileSync(path.join(paths.root, '.lock'), 'busy')
  assert.equal(submit('继续', 0), null)
  fs.unlinkSync(path.join(paths.root, '.lock'))
  fs.symlinkSync(other, paths.stats)
  assert.equal(submit('继续', 0), null)
  assert.deepEqual(fs.readdirSync(other), [])
  assert.deepEqual(readBoundaries('project', cwd).rows, [])
})

function feedback(cwd, flags, status = 0) {
  const script = `
    import { cmdFeedback } from '${new URL('../src/feedback.mjs', import.meta.url)}'
    import { setJsonRequested } from '${new URL('../src/cli-core.mjs', import.meta.url)}'
    setJsonRequested(true)
    cmdFeedback(JSON.parse(process.argv[1]), [], process.cwd())`
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', script, JSON.stringify({ json: true, ...flags })], { cwd, encoding: 'utf8' })
  assert.equal(result.status, status, result.stderr + result.stdout)
  assert.doesNotMatch(result.stdout + result.stderr, /private-|nebis-feedback-/)
  return JSON.parse(result.stdout)
}

test('按时间、显式任务、轮次分配队列和同步行，纠正和重试不重复计数', (t) => {
  const { cwd, submit } = sandbox(t)
  const first = submit('修复崩溃', 0, { taskId: 'a', turnId: '1' })
  submit('不对，重做', 1)
  const second = submit('如何安装？', 4, { turnId: '2' })
  const key = exposureKey(tool, session, cwd)
  const event = { project: path.basename(cwd), session, tool, source: 'native-hook', signals: [] }
  const rows = [{ ...event, ts: iso(2), signals: [{ type: 'S2', categories: { explicit: 1 } }] },
    { ...event, ts: iso(4), accepted: true }, { ...event, ts: iso(6), turn: turnDigest('1') },
    { ...event, ts: iso(7), taskId: explicitTaskKey(key, 'a'), turn: turnDigest('2'), accepted: false }]
  const synced = [{ ...key, ts: iso(8), turn: turnDigest('1') }, { ...key, ts: iso(9) }, { ...key, ts: iso(-1), child: true }]
  const groups = new Map()
  const report = buildTasks('project', cwd, { rows, synced, onTask: (task, group) => groups.set(task.id, group) })
  assert.deepEqual(groups.get(first.id).rows, [rows[0], rows[2], rows[3]])
  assert.deepEqual(groups.get(first.id).synced, [synced[0]])
  assert.deepEqual(groups.get(second.id).synced, [synced[1]])
  assert.equal(report.tasks.find((r) => r.id === first.id).corrections, 1)
  assert.equal(report.tasks.find((r) => r.id === second.id).firstPass, true)
  assert.equal(report.tasks.find((r) => r.turns === null).startedAt, iso(-1))
  assert.equal(report.summary.averageTurns, 1.5)
  assert.equal(report.summary.firstPass.rate, 0.5)
})

test('预览、重试、拒绝和验收分别留证，不向队列写入人工记录', (t) => {
  const { cwd, submit, paths } = sandbox(t)
  const first = submit('编写测试', 0)
  const review = { rejected: true, minutes: '2.5', maintenance: '0', evidence: 'ci', knowledge: knowledgeId }
  assert.equal(feedback(cwd, review).written, false)
  assert.deepEqual(fs.readdirSync(paths.stats), ['boundaries'])
  assert.equal(feedback(cwd, { ...review, write: true }).written, true)
  assert.equal(feedback(cwd, { ...review, write: true }).duplicate, true)
  submit('解释调用链', 2)
  feedback(cwd, { accepted: true, write: true }, 2)
  for (const change of [{ task: 'a'.repeat(24) }, { rejected: true }, { evidence: 'private-test' }, { maintenance: '-1' }, { minutes: 'NaN' }, { knowledge: 'private' }]) {
    feedback(cwd, { accepted: true, task: first.id, write: true, ...change }, 2)
  }
  feedback(cwd, { accepted: true, task: first.id, write: true })
  const task = buildTasks('project', cwd).tasks.find((task) => task.id === first.id)
  assert.deepEqual([task.firstPass, task.accepted, task.humanMinutes, task.maintenanceMinutes], [false, true, 2.5, 0])
  assert.deepEqual(task.feedback.map((row) => [row.source, row.evidence]), [['manual', 'ci'], ['manual', 'user']])
  assert.deepEqual(task.adoptedIds, [])
  assert.deepEqual(fs.readdirSync(paths.root), ['stats'])
  const log = path.join(paths.stats, 'feedback', `${first.id}.jsonl`)
  fs.appendFileSync(log, '{"private-')
  const before = fs.readFileSync(log, 'utf8')
  feedback(cwd, { task: first.id, corrected: true, write: true }, 2)
  assert.equal(fs.readFileSync(log, 'utf8'), before)
})

test('仅任务匹配、已经曝光且项目文件摘要一致的证据可以声明采用', (t) => {
  const { cwd, submit, paths } = sandbox(t)
  const { id: taskId } = submit('审查模块', 0)
  const key = exposureKey(tool, session, cwd)
  appendExposure('project', cwd, key, [{ knowledgeId, bytes: 3, estimatedTokens: 1 }], now + 1)
  appendUsage('project', { tool, session, scope: 'project', kind: 'skill', name: 'review', version: '123456789abc', ts: iso(2) }, { cwd })
  const file = 'private-artifact'
  const proof = 'private-proof.json'
  fs.writeFileSync(path.join(cwd, file), 'private-text')
  const data = { taskId, knowledgeId, file, sha256: sha256('private-text') }
  const record = { accepted: true, evidence: 'test', knowledge: knowledgeId, task: taskId, write: true }
  feedback(cwd, record)
  assert.deepEqual(buildTasks('project', cwd).tasks[0].adoptedIds, [])
  fs.symlinkSync(cwd, path.join(cwd, 'link'))
  for (const change of [{ taskId: 'a'.repeat(24) }, { sha256: 'b'.repeat(64) }, { file: `../${path.basename(cwd)}/${file}` }, { file: `link/${file}` }]) {
    fs.writeFileSync(path.join(cwd, proof), JSON.stringify({ ...data, ...change }))
    feedback(cwd, { ...record, proof }, 2)
  }
  fs.writeFileSync(path.join(cwd, proof), JSON.stringify(data))
  feedback(cwd, { ...record, proof, evidence: 'user' }, 2)
  feedback(cwd, { ...record, proof: `link/${proof}` }, 2)
  const result = feedback(cwd, { ...record, proof, maintenance: '3' })
  assert.equal(result.proofHash, sha256(JSON.stringify(data)))
  const task = buildTasks('project', cwd).tasks[0]
  assert.equal(task.maintenanceMinutes, 3)
  for (const list of [task.knowledgeIds, task.readIds, task.adoptedIds]) assert.deepEqual(list, [knowledgeId])
  assert.doesNotMatch(fs.readFileSync(path.join(paths.stats, 'feedback', `${taskId}.jsonl`), 'utf8'), /private-|nebis-feedback-/)
})

test('真实 CLI 只观察非诊断提示，拒绝损坏的同步快照和跨项目反馈', (t) => {
  const { cwd, root, paths } = sandbox(t)
  const cli = new URL('../bin/nebis.mjs', import.meta.url).pathname
  const input = JSON.stringify({ hook_event_name: 'UserPromptSubmit', session_id: session, prompt: '解释 private-api' })
  function run(args) {
    const result = spawnSync(process.execPath, [cli, ...args], { cwd, input, encoding: 'utf8' })
    assert.equal(result.status, 0, result.stderr)
    assert.doesNotMatch(result.stdout + result.stderr, /private-|nebis-feedback-/)
    return result.stdout
  }
  run(['hook', '--tool', tool, '--json'])
  assert.deepEqual(readBoundaries('project', cwd).rows, [])
  run(['hook', '--tool', tool])
  const [task] = JSON.parse(run(['tasks', '--json'])).tasks
  assert.equal(task.turns, 1)
  assert.match(run(['tasks']), new RegExp(task.id))
  assert.equal(JSON.parse(run(['feedback', '--corrected', '--task', task.id, '--write', '--json'])).written, true)
  assert.equal(buildTasks('project', cwd).tasks[0].firstPass, false)
  fs.writeFileSync(path.join(paths.stats, 'sync-zcode.json'), 'private-invalid')
  feedback(cwd, { accepted: true, write: true }, 2)
  assert.equal(buildTasks('project', cwd).tasks[0].feedback.length, 1)
  const other = path.join(root, 'other', path.basename(cwd))
  fs.mkdirSync(path.join(other, '.git'), { recursive: true })
  const foreign = observeTask('user', other, { tool, session, prompt: '测试', now })
  feedback(cwd, { scope: 'user', accepted: true, task: foreign.id, write: true }, 2)
})

test('旧会话可单独反馈，保留旧摘要且不补造提示轮次', (t) => {
  const { cwd } = sandbox(t)
  const key = exposureKey(tool, session, cwd)
  const id = sha256(JSON.stringify([key.project, tool, key.session])).slice(0, 24)
  appendQueue('project', { project: path.basename(cwd), tool, session, ts: iso(0), source: 'native-hook', signals: [] }, { cwd })
  assert.equal(feedback(cwd, { accepted: true, write: true }).taskId, id)
  const [task] = buildTasks('project', cwd).tasks
  assert.equal(task.accepted, true)
  assert.equal(task.turns, null)
})
