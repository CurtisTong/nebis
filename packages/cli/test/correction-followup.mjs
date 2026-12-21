import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { observeTask, taskDirectory, taskFile } from '../src/boundaries.mjs'
import { compareCorrectionRates, correctionFollowup } from '../src/correction-followup.mjs'
import { recordDecision } from '../src/decisions.mjs'
import { assignExperiment } from '../src/experiment.mjs'
import { appendExposure, exposureKey } from '../src/exposure.mjs'
import { fingerprintsFor, origin } from '../src/observations.mjs'
import { appendQueue, appendUsage } from '../src/store.mjs'
import { appendJsonl, sha256 } from '../src/util.mjs'

const tool = 'zcode'
const source = 'native-hook'
const knowledgeId = 'skill:private-rule@0123456789ab'
const other = 'skill:private-rule@abcdef012345'
const now = Date.UTC(2026, 11, 16, 12)
const iso = (delta) => new Date(now + delta).toISOString()
const correction = (ref) => ({ type: 'S2', categories: { explicit: 1 }, refs: [ref] })
const signal = correction('不对，请保留 private-config 生产配置')
const check = (task, applicable, repeated, adopted = null) => ({ taskId: task.id, applicable, repeated, adopted })

function sandbox(t, scope = 'project') {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'nebis-followup-')))
  const home = path.join(root, 'home')
  const cwd = path.join(root, 'private-project')
  for (const dir of [home, cwd]) fs.mkdirSync(path.join(dir, '.nebis'), { recursive: true })
  const env = process.env
  process.env = { HOME: home, USERPROFILE: home, PATH: env.PATH }
  t.mock.method(os, 'homedir', () => home)
  t.after(() => { process.env = env; fs.rmSync(root, { recursive: true, force: true }) })
  const prompt = (session, delta, extra = {}) => observeTask(scope, cwd, { tool, session, now: now + delta, prompt: '检查 private-config', ...extra })
  const row = (session, delta, signals, extra) => ({ project: path.basename(cwd), cwd, tool, source, session, ts: iso(delta), signals, ...extra })
  const event = (session, delta, signals = [], extra = {}) => appendQueue(scope, row(session, delta, signals, extra), { cwd })
  const initial = row('private-original', -3000, [signal])
  const [fingerprint] = fingerprintsFor(initial, origin(initial, scope === 'project' ? cwd : null))
  const key = exposureKey(tool, initial.session, cwd)
  const rule = { id: 'private-id', project: key.project, tool, source, at: iso(-1000), appliedAt: iso(-950), knowledgeId, checks: [],
    object: 'private-object', constraint: 'private-constraint', solution: 'private-solution', fingerprints: [fingerprint.hash],
    evidence: [{ session: key.session, fingerprint: fingerprint.hash, taskId: 'f'.repeat(24), at: initial.ts }] }
  const follow = (fields, options) => correctionFollowup(scope, cwd, { ...rule, ...fields }, { now, ...options })
  const expose = (task, id = knowledgeId, from = scope) => appendExposure(scope, cwd, { ...task, taskId: task.id },
    [{ knowledgeId: id, scope: from, bytes: 4, estimatedTokens: 1 }], Date.parse(task.startedAt))
  const decide = (task, reason) => recordDecision(scope, cwd, task, Date.parse(task.startedAt), { reason })
  const snapshot = () => fs.readdirSync(root, { recursive: true }).map((name) => [name, fs.statSync(path.join(root, name)).mtimeMs])
  return { root, cwd, prompt, event, follow, expose, decide, snapshot }
}

test('排除原证据会话、采纳前及同刻、窗口外、未来和其他来源，任务切换和重试按任务摘要去重', async (t) => {
  const { prompt, event, follow } = sandbox(t)
  prompt('private-original', -50)
  prompt('old', -2000)
  prompt('old', -500, { prompt: '继续' })
  prompt('same-time', -1000)
  prompt('future', 1)
  prompt('other', -90, { tool: 'codex' })
  event('plugin', -80, [], { source: 'plugin' })
  event('fixture', -70, [], { kind: 'fixture' })
  event('legacy', -2 * 86400000)
  event('legacy', -60)
  const a = prompt('private-session', -40, { turnId: 'one' })
  const b = prompt('private-session', -30)
  prompt('private-session', -10, { turnId: 'one' })
  const result = await follow()
  assert.deepEqual(result.tasks.map((task) => task.taskId), [b.id, a.id])
  assert.equal(result.summary.independent, 2)
  assert.equal(result.summary.rate, null)
  assert.equal(result.summary.coverage, null)
  assert.equal(result.summary.comparison, null)
  assert.equal((await follow({ at: iso(-3 * 86400000) }, { days: 1 })).tasks.some((task) => task.startedAt === iso(-60)), false)
  assert.deepEqual((await follow({ project: '0'.repeat(24) })).tasks, [])
})

test('按候选的脱敏工具名选择，排除冲突项目路径，同任务新活动使复核摘要变化', async (t) => {
  const { event, follow, root, cwd } = sandbox(t)
  const tool = 'private-host'
  const fields = { tool: `custom-${sha256(tool).slice(0, 24)}` }
  event('local', -90, [], { tool })
  event('foreign', -80, [], { tool, cwd: path.join(root, 'other', path.basename(cwd)) })
  const result = await follow(fields)
  assert.equal(result.tasks.length, 1)
  assert.equal(result.tasks[0].startedAt, iso(-90))
  assert.ok(result.warnings.length)
  event('local', -70, [], { tool })
  assert.notEqual((await follow(fields)).tasks[0].activity, result.tasks[0].activity)
  assert.doesNotMatch(JSON.stringify(result), /private-/)
})

test('同名项目按摘要隔离，旧会话可人工复核，精确指纹与成功执行不单独证明任何阶段', async (t) => {
  const { root, cwd, event, follow, snapshot } = sandbox(t, 'user')
  event('private-legacy', -500, [signal], { outcome: 'success' })
  event('private-legacy', -450, [signal], { outcome: 'success' })
  event('foreign', -400, [signal], { cwd: path.join(root, 'other', path.basename(cwd)) })
  const before = snapshot()
  const result = await follow()
  const [task] = result.tasks
  assert.equal(result.tasks.length, 1)
  assert.equal(task.fingerprintHit, true)
  for (const field of ['matched', 'provided', 'accepted', 'adopted', 'applicable', 'repeated']) assert.equal(task[field], null)
  assert.equal(result.summary.unverified, 1)
  assert.doesNotMatch(JSON.stringify(result), /private-|nebis-followup-|生产配置/)
  assert.deepEqual(snapshot(), before)
})

test('只有精确来源和版本可确认曝光，读取、采纳证明、验收和人工标注分别判断', async (t) => {
  const { cwd, prompt, event, follow, expose, decide } = sandbox(t)
  const a = prompt('one', -900)
  decide(a, 'selected')
  expose(a)
  appendUsage('project', { scope: 'project', tool, session: 'one', ts: iso(-890), kind: 'skill', name: 'private-rule', version: '0123456789ab' }, { cwd })
  event('one', -880, [], { accepted: true })
  const b = prompt('one', -800)
  decide(b, 'selected')
  expose(b, other)
  expose(b, knowledgeId, 'team')
  event('one', -790, [], { accepted: false })
  const stages = async (fields) => (await follow(fields)).tasks.map(({ matched, provided, adopted, accepted }) => [matched, provided, adopted, accepted])
  assert.deepEqual(await stages(), [[null, null, null, false], [true, true, null, true]])
  assert.deepEqual(await stages({ knowledgeId: null, checks: [check(b, true, null, false), check(a, true, null, true)] }),
    [[null, null, false, false], [null, null, true, true]])
  appendJsonl(taskFile(taskDirectory('project', cwd, 'feedback'), a.id), {
    ts: iso(-700), status: 'accepted', source: 'manual', evidence: 'ci', minutes: null, knowledgeId, proofHash: 'b'.repeat(64),
  })
  assert.equal((await stages())[1][2], true)
  const conflict = await follow({ checks: [check(a, true, null, false)] })
  assert.equal(conflict.tasks[1].adopted, null)
  assert.ok(conflict.warnings.length)
  prompt('one', -100, { prompt: '不对，再检查一下', taskId: 'new' })
  assert.equal((await follow()).summary.known, 0)
})

test('只有已知生效时间且任务在其后开始，才能判定漏召回', async (t) => {
  const { prompt, decide, follow } = sandbox(t)
  const task = prompt('during-review', -500)
  decide(task, 'no-match')
  const checks = [check(task, true, true, true)]
  for (const appliedAt of [undefined, null, 'invalid', '2026-12-16', iso(-1100), iso(-500), iso(-400)]) {
    const { tasks: [row], summary } = await follow({ appliedAt, checks })
    assert.deepEqual([row.matched, row.provided, row.suspectedMiss], [null, null, false])
    assert.deepEqual([row.applicable, row.repeated, row.adopted, summary.rate], [true, true, true, 1])
  }
  const [after] = (await follow({ appliedAt: iso(-501), checks: [check(task, true, false)] })).tasks
  assert.deepEqual([after.matched, after.provided, after.suspectedMiss], [false, false, true])
})

test('完整无命中与被过滤、基线跳过、缺轮次和损坏决策分开', async (t) => {
  const { cwd, prompt, follow, decide } = sandbox(t)
  const cases = [['no-match', false, false], ['filtered', null, false], ['baseline', null, false], ['selected', null, null]]
  const ids = cases.map(([reason], i) => {
    const task = prompt(reason, -800 + i)
    decide(task, reason)
    return task.id
  })
  const partial = prompt('partial', -500)
  decide(partial, 'no-match')
  prompt('partial', -450, { prompt: '继续' })
  const damaged = prompt('broken', -400)
  fs.writeFileSync(taskFile(taskDirectory('project', cwd, 'decisions'), damaged.id), 'private-invalid')
  const result = await follow()
  const stages = (id) => {
    const { matched, provided } = result.tasks.find((task) => task.taskId === id)
    return [matched, provided]
  }
  assert.deepEqual(ids.map(stages), cases.map(([, ...values]) => values))
  assert.deepEqual(await stages(partial.id), [null, null])
  assert.deepEqual(await stages(damaged.id), [null, null])
  assert.ok(result.warnings.length)
  assert.doesNotMatch(JSON.stringify(result), /private-/)
})

test('相同措辞不同约束与改述同类纠正分别抽查，分母只含明确复核的适用任务', async (t) => {
  const { prompt, event, follow } = sandbox(t)
  const a = prompt('a', -900)
  event('a', -890, [signal])
  const b = prompt('b', -800)
  event('b', -790, [correction('不对，别改线上配置文件')])
  const c = prompt('c', -700)
  event('c', -690, [{ type: 'S1', refs: ['ENOENT'] }], { accepted: false })
  const d = prompt('d', -600)
  event('d', -590, [], { accepted: true })
  prompt('e', -500)
  const checks = [check(a, false, null), check(b, true, true), check(c, true, false), check(d, true, null)]
  const { tasks, summary } = await follow({ checks: [...checks, check(b, true, true), check({ id: 'f'.repeat(24) }, true, true)] })
  assert.deepEqual(tasks.filter((row) => row.suspectedMerge).map((row) => row.taskId), [a.id])
  assert.deepEqual(tasks.filter((row) => row.suspectedMiss).map((row) => row.taskId), [b.id])
  assert.equal(tasks.find((row) => row.taskId === d.id).repeated, null)
  assert.deepEqual(summary, { independent: 5, applicable: 3, known: 2, repeated: 1, rate: 0.5, coverage: 2 / 3,
    unchecked: 1, unverified: 2, suspectedMisses: 1, suspectedMerges: 1, comparison: null })
})

test('进行中的实验沿用原分组，零基线仅报绝对差，缺失组不补零', async (t) => {
  const { cwd, prompt, follow, snapshot } = sandbox(t)
  const script = `import { cmdExperiment } from '${new URL('../src/experiment.mjs', import.meta.url)}'
    Date.now = () => ${now - 2000}
    cmdExperiment({ write: true, json: true }, ['start'], process.cwd())`
  execFileSync(process.execPath, ['--input-type=module', '-e', script], { cwd })
  const arms = {}
  for (let i = 0; i < 80 && !(arms.baseline && arms.candidate); i++) {
    const task = prompt(`experiment-${i}`, -900 + i)
    const { arm } = assignExperiment('project', cwd, task, Date.parse(task.startedAt))
    arms[arm] = task
  }
  const checks = [check(arms.baseline, true, false)]
  const before = snapshot()
  assert.equal((await follow({ checks })).summary.comparison.absoluteDifference, null)
  checks.push(check(arms.candidate, true, true))
  const { baseline, candidate, absoluteDifference, relativeReduction } = (await follow({ checks })).summary.comparison
  assert.equal(baseline.rate, 0)
  assert.equal(candidate.rate, 1)
  assert.equal(absoluteDifference, 1)
  assert.equal(relativeReduction, null)
  assert.equal(compareCorrectionRates(candidate, baseline).relativeReduction, 1)
  assert.deepEqual(snapshot(), before)
})
