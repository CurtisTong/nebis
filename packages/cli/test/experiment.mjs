import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { assignExperiment, buildExperiment } from '../src/experiment.mjs'
import { projectDigest } from '../src/exposure.mjs'
import { sha256 } from '../src/util.mjs'

const now = Date.parse('2026-11-10T10:05:00.000Z')
const day = 86400000
const iso = (at) => new Date(at).toISOString()
const script = `
  import { cmdExperiment } from '${new URL('../src/experiment.mjs', import.meta.url)}'
  import { setJsonRequested } from '${new URL('../src/cli-core.mjs', import.meta.url)}'
  const {flags, args, time, tasks, expected} = JSON.parse(process.argv[1])
  Date.now = () => time
  setJsonRequested(flags.json, flags.locale)
  let calls = 0
  cmdExperiment(flags, args, process.cwd(), ({scope, now, days}) => {
    if (++calls > 1 || scope !== 'project' || now !== expected?.now || days !== expected?.days) throw Error('unexpected callback')
    return tasks
  })
  if (calls !== Number(Boolean(expected))) process.exitCode = 3`

function sandbox(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'nebis-experiment-')))
  const cwd = path.join(root, 'private-project')
  const home = path.join(root, 'private-home')
  const store = path.join(cwd, '.nebis')
  const stats = path.join(store, 'stats')
  const file = path.join(stats, 'experiment.json')
  for (const dir of [store, path.join(home, '.nebis'), path.join(cwd, '.git')]) fs.mkdirSync(dir, { recursive: true })
  for (const name of ['HOME', 'USERPROFILE', 'DSH_PROFILE_DIR', 'NEBIS_TEAM_DIR']) {
    const saved = process.env[name]
    t.after(() => { if (saved === undefined) delete process.env[name]; else process.env[name] = saved })
    if (name === 'HOME' || name === 'USERPROFILE') process.env[name] = home
    else delete process.env[name]
  }
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  function run(action, flags = {}, { time = now, status = 0, tasks = [], expected, dir = cwd } = {}) {
    const input = JSON.stringify({ flags: { json: true, ...flags }, args: [action], time, tasks, expected })
    const result = spawnSync(process.execPath, ['--input-type=module', '-e', script, input], { cwd: dir, encoding: 'utf8' })
    assert.equal(result.status, status, result.stderr + result.stdout)
    assert.doesNotMatch(result.stdout + result.stderr, /private-|nebis-experiment-/)
    return flags.json === false ? result.stdout : JSON.parse(result.stdout)
  }
  const task = (id, extra = {}) => ({
    id: sha256(id).slice(0, 24), type: 'bugfix', session: sha256(`session-${id}`).slice(0, 24),
    tool: 'zcode', project: projectDigest(cwd), startedAt: iso(now), ...extra,
  })
  const assign = (entry, time = now) => assignExperiment('project', cwd, entry, time)
  return { cwd, root, home, store, stats, file, run, task, assign }
}

test('默认仅预览，命令限定项目、动作和整数天数，报告不启动实验', (t) => {
  const { cwd, home, store, run, assign, task } = sandbox(t)
  assert.equal(run('plan').plan.days, 14)
  assert.equal(run('start', { days: '30' }).plan.days, 30)
  assert.match(run('start', { locale: 'zh', json: false }), /仅预览/)
  assert.equal(run('report').status, 'idle')
  assert.equal(assign(task('x')), null)
  assert.equal(assignExperiment('user', cwd, task('x'), now), null)
  assert.throws(() => buildExperiment('user', cwd))
  for (const flags of [{ days: '13' }, { days: '31' }, { days: '14.5' }, { days: '2e1' }, { scope: 'user' }, { prices: 'x' }, { apply: true }]) {
    assert.equal(run('start', { write: true, ...flags }, { status: 2 }).code, 2)
  }
  for (const action of ['plan', 'report', 'unknown']) run(action, { write: true }, { status: 2 })
  run('start', { write: true }, { dir: home, status: 2 })
  assert.deepEqual(fs.readdirSync(store), [])
  assert.deepEqual(fs.readdirSync(path.join(home, '.nebis')), [])
})

test('首次任务锁定分层，同会话多个任务同组，重复钩子不会改写，跨轮拒绝旧会话和任务', (t) => {
  const { cwd, run, file, task, assign } = sandbox(t)
  const { experiment, status } = run('start', { write: true })
  assert.equal(status, 'active')
  assert.equal(experiment.endsAt, iso(now + 14 * day))
  const one = task('one', { prompt: 'private-input' })
  const result = assign(one)
  assert.ok(['baseline', 'candidate'].includes(result.arm))
  assert.equal(result.experimentId, experiment.id)
  const initial = fs.readFileSync(file, 'utf8')
  assert.doesNotMatch(initial, /private-|nebis-experiment-/)
  assert.deepEqual(assign({ ...one, type: 'review' }, now + 1), result)
  const subdir = path.join(cwd, 'subdir')
  fs.mkdirSync(subdir)
  assert.deepEqual(assignExperiment('project', subdir, one, now + 1), result)
  for (const mutation of [{ session: 'different' }, { tool: 'other' }, { startedAt: iso(now - 1) }, { startedAt: iso(now + 2) },
    { project: 'other' }, { startedAt: 'invalid' }, { type: '../bad' }, { id: null }]) assert.equal(assign({ ...one, ...mutation }), null)
  run('start', { write: true, days: '30' }, { status: 2 })
  run('report', { days: '15' }, { status: 2 })
  assert.equal(run('stop').write, false)
  assert.equal(fs.readFileSync(file, 'utf8'), initial)
  const two = task('two', { type: 'test', session: one.session })
  assert.equal(assign(two, now + 10).arm, result.arm)
  const end = now + day
  const stopped = run('stop', { write: true }, { time: end })
  assert.equal(stopped.status, 'stopped')
  assert.equal(stopped.experiment.stoppedAt, iso(end))
  assert.equal(assign(one, end + 1), null)
  const old = run('report', { prices: 'test.json' }, { time: end + day, expected: { days: 14, now: end }, tasks: [one, two] })
  assert.equal(old.linkage.sessions, 1)
  assert.equal(old.linkage.matched, 2)
  assert.equal(old.progress.completedDays, 1)
  const next = run('start', { write: true, days: '30' }, { time: end + 2 })
  assert.notEqual(next.experiment.id, experiment.id)
  const retry = (id, extra) => assign(task(id, { startedAt: iso(end + 3), ...extra }), end + 3)
  assert.equal(retry('three', { session: one.session }), null)
  assert.equal(retry('one', { session: 'new-session' }), null)
  assert.ok(retry('four'))
  const fresh = buildExperiment('project', cwd, { now: end + 3, tasks: [one, two] })
  assert.equal(fresh.linkage.assigned, 1)
  assert.equal(fresh.linkage.matched, 0)
  assert.equal(fresh.linkage.unassigned, 2)
})

test('启动快照排除仅在旧版队列、曝光或使用日志中出现的会话，且不保存原始记录', (t) => {
  const { cwd, store, stats, file, run, assign, task } = sandbox(t)
  const entry = (name, tool = 'zcode') => task(name, { tool, session: sha256(`private-${name}`).slice(0, 24) })
  const save = (dir, name, row) => {
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(path.join(dir, name), `${JSON.stringify({ ...row, ts: iso(now - 1), text: 'private-claim' })}\n`)
  }
  save(path.join(store, 'queue'), 'old.jsonl', { session: 'private-queue', tool: 'zcode' })
  save(path.join(stats, 'recalls'), 'old.jsonl', { session: entry('seen').session, tool: 'zcode', project: projectDigest(cwd) })
  save(store, 'usage.jsonl', { session: 'private-use' })
  const project = projectDigest(cwd)
  const synced = { project, tool: 'zcode', session: entry('sync').session, requestId: sha256('req'), turn: null,
    ts: iso(now - 1), model: null, variant: null, child: false, retry: false, billing: null, tokens: 24, toolCalls: null, toolErrors: null }
  fs.writeFileSync(path.join(stats, 'sync-zcode.json'), JSON.stringify({ version: 1, project, rows: [synced] }))
  run('start', { write: true })
  for (const name of ['queue', 'seen', 'use', 'sync']) assert.equal(assign(entry(name)), null)
  assert.ok(assign(entry('queue', 'claude-code')))
  assert.doesNotMatch(fs.readFileSync(file, 'utf8'), /private-/)
})

test('真实 CLI 排除实验前已有会话的新任务，基线跳过自动召回，候选照常执行且报告只读', (t) => {
  const { cwd, store, file } = sandbox(t)
  const bin = fileURLToPath(new URL('../bin/nebis.mjs', import.meta.url))
  function cli(args, input) {
    const result = spawnSync(process.execPath, [bin, ...args], { cwd, encoding: 'utf8', input: JSON.stringify(input) })
    assert.equal(result.status, 0, result.stderr)
    return result.stdout.trim() ? JSON.parse(result.stdout) : null
  }
  const hook = (session, prompt) => cli(['hook', '--tool', 'zcode'], {
    hook_event_name: 'UserPromptSubmit', prompt, session_id: session, cwd,
  })
  const report = () => cli(['experiment', 'report', '--json'])
  cli(['init', '--json'])
  fs.writeFileSync(path.join(store, 'memory.jsonl'), JSON.stringify({ id: 'm-0', claim: '订单导出要分页。', status: 'merged' }) + '\n')
  hook('old-session', '解释目录结构')
  const { experiment } = cli(['experiment', 'start', '--write', '--json'])
  hook('old-session', '订单导出')
  assert.equal(report().linkage.assigned, 0)
  const sessions = new Map()
  for (let i = 0; i < 128 && sessions.size < 2; i++) {
    const name = `fresh-${i}`
    const output = hook(name, '订单导出')
    const arm = JSON.parse(fs.readFileSync(file, 'utf8')).assignments.at(-1).arm
    sessions.set(arm, name)
    if (arm === 'baseline') assert.equal(output, null)
    else assert.match(output.hookSpecificOutput.additionalContext, /分页/)
  }
  assert.equal(sessions.size, 2)
  const snapshot = fs.readFileSync(file, 'utf8')
  const result = report()
  assert.equal(result.experiment.id, experiment.id)
  assert.equal(result.linkage.assigned, result.linkage.matched)
  assert.equal(result.linkage.baselineContaminated, 0)
  assert.equal(result.arms.candidate.exposed.positive, result.arms.candidate.assigned)
  assert.equal(fs.readFileSync(file, 'utf8'), snapshot)
})

test('完整决策区分未命中、基线和缺证，读取覆盖率以全部分组任务为分母', (t) => {
  const { cwd, store, stats, file } = sandbox(t)
  const bin = fileURLToPath(new URL('../bin/nebis.mjs', import.meta.url))
  const cli = (args, payload) => {
    const p = spawnSync(process.execPath, [bin, ...args], { cwd, input: JSON.stringify(payload), encoding: 'utf8' })
    assert.equal(p.status, 0, p.stderr)
    return p.stdout.trim() ? JSON.parse(p.stdout) : null
  }
  cli(['init', '--json'])
  fs.writeFileSync(path.join(store, 'memory.jsonl'), JSON.stringify({ id: 'm-1', claim: '订单导出需分页。', status: 'merged' }) + '\n')
  cli(['experiment', 'start', '--write', '--json'])
  let hits = 0
  for (let i = 0; hits < 10 && i < 128; i++) {
    const output = cli(['hook', '--tool', 'zcode'], { hook_event_name: 'UserPromptSubmit', cwd,
      session_id: `private-${i}`, prompt: hits ? '天气预报 private-text' : '订单导出' })
    if (JSON.parse(fs.readFileSync(file)).assignments.at(-1).arm === 'candidate') {
      assert.equal(Boolean(output), !hits)
      hits++
    }
  }
  const report = () => cli(['experiment', 'report', '--json']).arms
  const { baseline, candidate } = report()
  assert.equal(candidate.exposed.known, 10)
  assert.equal(candidate.exposed.rate, 0.1)
  assert.equal(candidate.exposed.recordedCoverage, 0.1)
  assert.equal(candidate.used.known, 0)
  assert.equal(candidate.used.recordedCoverage, 0)
  assert.equal(candidate.recallReasons['no-match'], 9)
  assert.equal(baseline.recallReasons.baseline ?? 0, baseline.assigned)
  const dir = path.join(stats, 'decisions')
  for (const name of fs.readdirSync(dir)) {
    const p = path.join(dir, name)
    const text = fs.readFileSync(p, 'utf8')
    assert.doesNotMatch(text, /private-|订单|天气|分页/)
    if (text.includes('no-match')) fs.writeFileSync(p, '{broken')
  }
  const partial = report().candidate
  assert.equal(partial.exposed.known, 1)
  assert.equal(partial.exposed.missing, 9)
  assert.equal(partial.exposed.recordedCoverage, 0.1)
})

test('到期立即停止分配，窗口和每日进度封顶，读取和过期钩子保持内容不变', (t) => {
  const { run, assign, task, file, cwd } = sandbox(t)
  const end = now + 30 * day
  run('start', { days: '30', write: true })
  assert.ok(assign(task('last'), end - 1))
  const snapshot = fs.readFileSync(file, 'utf8')
  assert.equal(assign(task('late'), end), null)
  const report = run('report', {}, { time: end + 10 * day, expected: { days: 30, now: end }, tasks: [task('last')] })
  assert.equal(report.status, 'expired')
  assert.equal(report.daily.length, 30)
  assert.equal(report.daily[29].matched, 1)
  assert.equal(report.progress.elapsedDays, 30)
  assert.deepEqual(report, buildExperiment('project', cwd, { now: end, tasks: [task('last')] }))
  run('stop', { write: true }, { time: end, status: 2 })
  assert.equal(fs.readFileSync(file, 'utf8'), snapshot)
})

test('同一会话按任务去重展示，忽略跨实验和窗口外回执，跳过后复验不改首次应答', (t) => {
  const { cwd, run, assign, task, stats } = sandbox(t)
  const { experiment } = run('start', { write: true })
  const selected = []
  const tasks = []
  let arm
  for (let i = 0; i < 128 && selected.length < 3; i++) {
    const entry = task(String(i), { session: 'same-session' })
    tasks.push(entry)
    const row = assign(entry, now + 1)
    arm = row.arm
    if (row.reviewSampled) selected.push(entry)
  }
  assert.equal(selected.length, 3)
  const record = (entry, status, extra) => {
    const dir = path.join(stats, status === 'displayed' ? 'review-displays' : 'review-history')
    fs.mkdirSync(dir, { recursive: true })
    const row = { activity: sha256(entry.id), experimentId: experiment.id, kind: 'sample', status, ts: iso(now + 2), ...extra }
    fs.appendFileSync(path.join(dir, `${entry.id}.jsonl`), `${JSON.stringify(row)}\n`)
  }
  const [a, b, c] = selected
  record(a, 'displayed')
  record(a, 'displayed')
  record(a, 'skip')
  record(a, 'accepted', { ts: iso(now + 3) })
  a.feedback = [{ status: 'accepted', ts: iso(now + 3) }]
  record(b, 'displayed', { ts: iso(now) })
  record(b, 'displayed', { experimentId: 'b'.repeat(32) })
  record(b, 'displayed', { ts: iso(now + 4) })
  record(c, 'rejected')
  c.feedback = [{ status: 'rejected', ts: iso(now + 2) }]
  const report = buildExperiment('project', cwd, { now: now + 3, tasks })
  assert.equal(report.arms[arm].sessions, 1)
  const r = report.arms[arm].reviewSampling
  assert.deepEqual(report.strata[0].arms[arm].reviewSampling, r)
  assert.equal(r.sampled, 3)
  assert.equal(r.displayed, 1)
  assert.equal(r.displayUnknown, 2)
  assert.equal(r.displayRate, 1 / 3)
  assert.equal(r.responded, 1)
  assert.equal(r.rejected, 1)
  assert.equal(r.responseRate, 1 / 3)
  assert.equal(r.skipped, 1)
  assert.equal(r.unknown, 1)
  assert.equal(r.missing, 2)
})

test('按任务关联全部分配并计入缺失，按会话等权比较已知质量、轮次、成本和污染', (t) => {
  const { run, assign, task, cwd, file } = sandbox(t)
  run('start', { write: true })
  const groups = { baseline: [], candidate: [] }
  for (let i = 0; i < 128 && (groups.baseline.length < 2 || groups.candidate.length < 2); i++) {
    const entry = task(String(i))
    groups[assign(entry).arm].push(entry)
  }
  const [a, b] = groups.baseline
  const [c, d] = groups.candidate
  const extra = task('extra', { session: a.session, type: 'review' })
  const missing = task('missing', { session: c.session })
  const duplicate = task('duplicate', { session: c.session })
  assert.equal(assign(extra, now + day).arm, 'baseline')
  assert.equal(assign(missing, now + day).arm, 'candidate')
  assert.equal(assign(duplicate, now + day).arm, 'candidate')
  const tasks = [
    { ...a, accepted: true, corrected: false, failed: false, exposed: true, used: true, tokens: 100, turns: 1, currency: 'USD', amount: 1, model: 'm1' },
    { ...extra, accepted: true, corrected: true, tokens: 0, turns: 3, currency: 'USD', amount: 0, model: 'm2' },
    { ...b, accepted: false, tokens: 200, turns: 6, currency: 'EUR', amount: 4, humanMinutes: 0 },
    { ...c, accepted: true, corrected: true, failed: true, tokens: 20, turns: 2, currency: 'USD', amount: 0.25, firstPass: false },
    { ...d, accepted: true, failed: false, corrected: false, exposed: false, tokens: null, turns: null, firstPass: true },
    { ...duplicate, accepted: true }, { ...duplicate, accepted: false }, { id: 'orphan', exposed: true, tokens: 999 }, null,
  ].map((row) => (row && row.currency ? { ...row, basis: 'estimate' } : row))
  // 本用例只核对关联与差值；清除抽样字段模拟抽样功能加入前留下的旧分配记录。
  const { checksum, ...state } = JSON.parse(fs.readFileSync(file, 'utf8'))
  for (const row of state.assignments) { delete row.reviewSampled; delete row.reviewProbability }
  delete state.reviewSampling
  fs.writeFileSync(file, JSON.stringify({ ...state, checksum: sha256(JSON.stringify(state)) }))
  const snapshot = fs.readFileSync(file, 'utf8')
  const time = now + day + 1
  const report = buildExperiment('project', cwd, { now: time, tasks })
  const { linkage, arms: { baseline, candidate }, delta, daily, strata, uncertainty } = report
  assert.equal(linkage.sessions, groups.baseline.length + groups.candidate.length)
  assert.equal(linkage.assigned, linkage.sessions + 3)
  assert.equal(linkage.matched, 5)
  assert.equal(linkage.missing, linkage.assigned - 5)
  assert.equal(linkage.unassigned, 1)
  assert.equal(linkage.duplicates, 1)
  assert.equal(linkage.invalid, 1)
  assert.equal(linkage.baselineContaminated, 1)
  assert.equal(linkage.contaminatedSessions, 1)
  assert.equal(baseline.accepted.positive, 2)
  assert.equal(baseline.accepted.sessionMean, 0.5)
  assert.equal(baseline.accepted.known, 3)
  assert.equal(baseline.accepted.missing, baseline.assigned - 3)
  assert.equal(candidate.accepted.known, 2)
  assert.equal(candidate.firstPass.rate, 0.5)
  assert.equal(candidate.exposed.known, 1)
  assert.equal(baseline.humanMinutes.total, 0)
  assert.equal(candidate.humanMinutes.total, null)
  assert.equal(baseline.tokens.total, 300)
  assert.equal(delta.tokens, -105)
  assert.equal(delta.turns, -2)
  assert.equal(delta.accepted, 0.5)
  assert.equal(delta.corrected, 0)
  assert.equal(delta.failed, 0.5)
  assert.deepEqual(delta.cost, { USD: -0.25, EUR: null })
  assert.equal(baseline.cost.USD.basis, 'estimate')
  assert.equal(candidate.cost.USD.basis, 'estimate')
  assert.equal(candidate.cost.EUR.basis, 'unknown')
  assert.equal(delta.firstPass, null)
  assert.equal(uncertainty.intervals.firstPass, null)
  assert.deepEqual(uncertainty.intervals.accepted, [-0.858101515741, 1])
  assert.equal(strata.find((group) => group.model === 'm2').type, 'review')
  assert.equal(daily[1].matched, 1)
  assert.equal(daily[1].corrected, 1)
  assert.deepEqual(buildExperiment('project', cwd, { now: time, tasks: tasks.reverse() }), report)
  assert.equal(fs.readFileSync(file, 'utf8'), snapshot)
  const text = run('report', { json: false, locale: 'zh' }, { time, tasks, expected: { now: time, days: 14 } })
  // 没有任何抽中任务时不再提示“抽样零应答”；有抽样记录却零应答才判断通道。
  assert.doesNotMatch(report.warnings.join(' '), /zero sampled responses|no display channel/i)
  assert.doesNotMatch(text, /停止效果判定|无展示通道/)
  assert.match(text, /确认展示.*展示未知/)
  assert.match(text, /明确应答.*跳过.*应答未知/)
  assert.match(text, /手工反馈.*诊断反馈/)
  assert.match(text, /基线污染 1/)
  assert.match(text, /会话等权/)
  assert.doesNotMatch(JSON.stringify(report), new RegExp(`${a.id}|${a.session}|${a.project}`))
})

test('费用标明价格依据，情景价与估算价不产生可比差值', (t) => {
  const { run, assign, task, cwd } = sandbox(t)
  run('start', { write: true })
  const arms = { baseline: [], candidate: [] }
  for (let i = 0; i < 128 && (arms.baseline.length < 2 || arms.candidate.length < 2); i++) {
    const entry = task(String(i))
    arms[assign(entry).arm].push(entry)
  }
  const [b1, b2] = arms.baseline
  const [c1] = arms.candidate
  const priced = (entry, extra) => ({ ...entry, accepted: true, currency: 'USD', ...extra })
  const time = now + 1

  const scenario = buildExperiment('project', cwd, { now: time, tasks: [
    priced(b1, { amount: 5, basis: 'scenario' }), priced(c1, { amount: 4, basis: 'scenario' }),
  ] })
  assert.equal(scenario.costBasis, 'scenario')
  assert.equal(scenario.arms.baseline.cost.USD.basis, 'scenario')
  assert.equal(scenario.arms.candidate.cost.USD.basis, 'scenario')
  assert.equal(scenario.arms.baseline.cost.USD.sessionMean, 5)
  assert.equal(scenario.delta.cost.USD, -1)
  assert.ok(scenario.warnings.some((w) => /Scenario/.test(w)))

  const mixed = buildExperiment('project', cwd, { now: time, tasks: [
    priced(b1, { amount: 5, basis: 'scenario' }), priced(c1, { amount: 4, basis: 'estimate' }),
  ] })
  assert.equal(mixed.costBasis, 'mixed')
  assert.equal(mixed.arms.baseline.cost.USD.basis, 'scenario')
  assert.equal(mixed.arms.candidate.cost.USD.basis, 'estimate')
  assert.equal(mixed.delta.cost.USD, null)

  const unknown = buildExperiment('project', cwd, { now: time, tasks: [
    priced(b1, { amount: 5 }), priced(c1, { amount: 4 }),
  ] })
  assert.equal(unknown.costBasis, 'unknown')
  assert.equal(unknown.arms.baseline.cost.USD.basis, 'unknown')
  assert.equal(unknown.arms.baseline.cost.USD.sessionMean, 5)
  assert.equal(unknown.delta.cost.USD, null)

  const inner = buildExperiment('project', cwd, { now: time, tasks: [
    priced(b1, { amount: 5, basis: 'scenario' }), priced(b2, { amount: 6, basis: 'estimate' }),
    priced(c1, { amount: 4, basis: 'estimate' }),
  ] })
  assert.equal(inner.arms.baseline.cost.USD.basis, 'mixed')
  assert.equal(inner.arms.baseline.cost.USD.known, 2)
  assert.equal(inner.arms.baseline.cost.USD.sessionMean, null)
  assert.equal(inner.arms.baseline.cost.USD.total, null)
  assert.equal(inner.delta.cost.USD, null)

  const tasks = [priced(b1, { amount: 5, basis: 'scenario' }), priced(c1, { amount: 4, basis: 'scenario' })]
  const zh = run('report', { json: false, locale: 'zh' }, { time, tasks, expected: { now: time, days: 14 } })
  assert.match(zh, /情景价/)
  assert.match(zh, /情景价：金额为假设值/)
  const en = run('report', { json: false, locale: 'en' }, { time, tasks, expected: { now: time, days: 14 } })
  assert.match(en, /Scenario/)
  assert.match(en, /Cost basis/)
  assert.match(en, /Scenario prices\. Amounts are hypothetical/)
})

test('损坏、失效、锁竞争和链接均不改写实验或链接目标，钩子直接跳过', (t) => {
  const { run, file, stats, store, root, assign, task } = sandbox(t)
  run('start', { write: true })
  const initial = fs.readFileSync(file, 'utf8')
  const entry = task('one')
  const lock = `${file}.lock`
  fs.writeFileSync(lock, `${process.pid} busy`)
  assert.equal(assign(entry), null)
  fs.unlinkSync(lock)
  assert.equal(fs.readFileSync(file, 'utf8'), initial)
  for (const value of ['{private-json', '{}', JSON.stringify({ ...JSON.parse(initial), days: 31 })]) {
    fs.writeFileSync(file, value)
    assert.equal(assign(entry), null)
    run('start', { write: true }, { status: 2, time: now + 31 * day })
    assert.equal(fs.readFileSync(file, 'utf8'), value)
  }
  fs.writeFileSync(file, initial)
  run('start', { write: true }, { status: 2, time: now - 1 })
  const target = path.join(root, 'private-target')
  fs.writeFileSync(target, 'private-target')
  fs.symlinkSync(target, lock)
  assert.equal(assign(entry), null)
  fs.unlinkSync(lock)
  for (const item of [file, stats, store]) {
    const moved = `${item}-moved`
    fs.renameSync(item, moved)
    fs.symlinkSync(moved, item, item === file ? 'file' : 'dir')
    assert.equal(assign(entry), null)
    run('report', {}, { status: 2 })
    run('start', { write: true }, { status: 2, time: now + 31 * day })
    fs.unlinkSync(item)
    fs.renameSync(moved, item)
    assert.equal(fs.readFileSync(file, 'utf8'), initial)
  }
  assert.equal(fs.readFileSync(target, 'utf8'), 'private-target')
})
