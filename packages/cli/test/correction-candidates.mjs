import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { observeTask } from '../src/boundaries.mjs'
import { correctionCandidates, correctionSessions } from '../src/correction-candidates.mjs'
import { buildGaps } from '../src/gaps.mjs'
import { translateHook } from '../src/hook.mjs'
import { normalize } from '../src/record.mjs'
import { appendQueue } from '../src/store.mjs'
import { sha256 } from '../src/util.mjs'

const now = Date.now() - 1000
const day = 86400000
const iso = (delta) => new Date(now + delta).toISOString()
const digest = (value) => sha256(value).slice(0, 24)
const ref = '不对，请保留生产配置文件'
const correction = (...refs) => ({ type: 'S2', categories: { explicit: refs.length }, refs })
const failure = { type: 'S1', refs: ['ExampleError(ENOENT)'] }

function sandbox(t, scope = 'project') {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'nebis-candidates-')))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const cwd = path.join(root, 'repo')
  const home = path.join(root, 'home')
  for (const dir of [cwd, home]) fs.mkdirSync(path.join(dir, '.nebis', 'queue'), { recursive: true })
  for (const name of ['HOME', 'USERPROFILE', 'DSH_PROFILE_DIR', 'NEBIS_TEAM_DIR']) {
    const old = process.env[name]
    t.after(() => { if (old === undefined) delete process.env[name]; else process.env[name] = old })
    if (['HOME', 'USERPROFILE'].includes(name)) process.env[name] = home
    else delete process.env[name]
  }
  const record = (session, delta, signals = [correction(ref)], extra = {}) => appendQueue(scope, {
    ts: iso(delta), project: 'repo', cwd, tool: 'zcode', source: 'native-hook', session, signals, ...extra,
  }, { cwd })
  const discover = async (days) => correctionCandidates(scope, cwd, { now, days })
  const sessions = async (candidate) => correctionSessions(scope, cwd, candidate, { now })
  return { cwd, record, discover, sessions }
}

test('同指纹沿用 gaps，按独立会话去重并要求核对范围，审核只解析当前完整证据', async (t) => {
  const { cwd, record, discover, sessions } = sandbox(t)
  const a = 'private-session-a'
  const b = 'private-session-b'
  const task = observeTask('project', cwd, { tool: 'zcode', session: a, prompt: '检查生产配置', now: now - 100 })
  record(a, -50, [correction(ref, ref), failure])
  record(a, -30)
  assert.deepEqual((await discover()).candidates, [])
  record(b, -20, [correction(ref), failure])
  const report = await discover()
  const hash = buildGaps('project', cwd, { now }).groups.find((g) => g.signal === 'S2').hash
  assert.equal(report.candidates.length, 1)
  const [candidate] = report.candidates
  assert.match(candidate.id, /^[0-9a-f]{24}$/)
  assert.match(hash, /^[0-9a-f]{16}$/)
  assert.deepEqual(candidate, {
    id: candidate.id, project: digest(cwd), tool: 'zcode', source: 'native-hook', kind: 'exact',
    fingerprints: [hash], requiresScopeCheck: true, evidence: [
      { session: digest(a), at: iso(-50), fingerprint: hash, taskId: task.id },
      { session: digest(b), at: iso(-20), fingerprint: hash, taskId: null },
    ],
  })
  assert.doesNotMatch(JSON.stringify(report), /private-|生产|不对|ExampleError|nebis-candidates-|repo/)
  assert.deepEqual(await sessions(structuredClone(candidate)), [a, b])
  assert.deepEqual(await sessions({ ...candidate, evidence: candidate.evidence.slice(1) }), [])
  assert.deepEqual(await sessions({ ...candidate, project: 'a'.repeat(24) }), [])
  record(a, -10)
  assert.deepEqual(await discover(), report)
  record('private-session-c', -1)
  assert.equal((await discover()).candidates[0].id, candidate.id)
  assert.deepEqual(await sessions(candidate), [])
})

test('同会话不同措辞不计重复，跨会话每个待核对组合均有独立证据并限制数量', async (t) => {
  const { record, discover, sessions } = sandbox(t)
  record('private-a', -100, [correction(ref, '错了，别覆盖线上配置文件')])
  assert.equal((await discover()).candidates.length, 0)
  record('private-b', -90, [correction('explicit#1234567890abcdef')])
  const { candidates } = await discover()
  assert.equal(new Set(candidates.map((c) => c.id)).size, 2)
  for (const c of candidates) {
    assert.equal(c.kind, 'verify')
    assert.equal(c.requiresScopeCheck, true)
    assert.equal(c.fingerprints.length, 2)
    assert.deepEqual(c.evidence.map((e) => e.fingerprint).sort(), c.fingerprints)
    assert.deepEqual(await sessions(c), ['private-a', 'private-b'])
  }
  assert.doesNotMatch(JSON.stringify(candidates), /private-|配置|1234567890abcdef/)
  for (let i = 0; i < 30; i++) record(`s-${i}`, i - 40, [correction(`错了，请检查订单字段 ${i}`)])
  assert.equal((await discover()).candidates.length, 10)
  assert.ok((await discover()).candidates.every((c) => c.kind === 'verify' && c.evidence.length === 2))
})

test('过滤合成会话、夹具、弱信号、注入和临时纠正，混合引用逐条核对', async (t) => {
  const { record, discover } = sandbox(t)
  for (const session of ['unknown', 'anon-host-1', 'anon-host-2', ' ', ' a ']) record(session, -5)
  for (const session of ['a', 'b']) {
    for (const extra of [{ kind: 'fixture' }, { source: 'agent' }, { scope: 'user' }, { project: 'other' }]) {
      record(session, -5, undefined, extra)
    }
    record(session, -4, [failure, { type: 'S2', categories: { preference: 1 }, refs: [ref] },
      correction('不对，临时保留配置', 'wrong, just this once preserve config', 'temporary#1234567890abcdef',
        '不对', 'line:12', '以后都保留配置', '<goal_round> 不对，保留配置', '<system-reminder> wrong file selected')])
  }
  assert.deepEqual((await discover()).candidates, [])
  for (const session of ['a', 'b']) record(session, -2, [correction(ref, '错了，仅限当前任务保留配置')])
  assert.equal((await discover()).candidates.length, 1)
})

test('系统临时目录别名仍指向同一项目，其他同名项目不得混入', async (t) => {
  const { cwd, record, discover, sessions } = sandbox(t)
  const hostPath = process.platform === 'darwin' ? cwd.replace(/^\/private\/(var|tmp)\//, '/$1/') : cwd
  record('a', -3)
  record('b', -2, undefined, { cwd: hostPath })
  record('c', -1, undefined, { cwd: path.join(hostPath, '..', 'other', 'repo') })
  const { candidates } = await discover()
  assert.equal(candidates.length, 1)
  assert.deepEqual(await sessions(candidates[0]), ['a', 'b'])
})

test('用户库中同名项目、不同宿主及来源分开，时间窗口包含起止边界，坏文件仅报告通用警告', async (t) => {
  const { cwd, record, discover, sessions } = sandbox(t, 'user')
  record('a', -day)
  record('b', -1, undefined, { cwd: path.join(cwd, '..', 'other', 'repo') })
  record('c', -1, undefined, { tool: 'codex' })
  record('d', -1, undefined, { source: 'plugin' })
  record('e', -day - 1)
  record('future', 1)
  assert.equal((await discover(1)).candidates.length, 0)
  assert.deepEqual(await sessions((await discover()).candidates[0]), ['e', 'a'])
  record('f', 0)
  fs.writeFileSync(path.join(os.homedir(), '.nebis', 'queue', 'private-broken.jsonl'), 'broken\n')
  const result = await discover(1)
  assert.equal(result.candidates.length, 1)
  assert.deepEqual(result.candidates[0].evidence.map((e) => e.at), [iso(-day), iso(0)])
  assert.ok(result.warnings.length)
  assert.doesNotMatch(JSON.stringify(result), /private-|nebis-candidates-/)
})

test('ZCode 在摘要前区分临时要求，DSH 插件晚到的明确纠正按任务摘要归属', async (t) => {
  const { cwd, record, discover } = sandbox(t)
  const tool = 'deepseek-harness'
  const tasks = []
  for (const [i, session] of ['a', 'b'].entries()) {
    const input = { session_id: session, hook_event_name: 'UserPromptSubmit', prompt: '不对，这次请保留生产配置' }
    const raw = translateHook(input, { tool: 'zcode', cwd })
    assert.equal(translateHook({ ...input, prompt: '<goal_round> 不对，请保留生产配置' }, { tool: 'zcode', cwd }), null)
    const row = normalize(raw, { tool: 'zcode', source: 'native-hook', cwd })
    assert.match(row.signals[0].refs[0], /^temporary#[0-9a-f]{16}$/)
    assert.equal(row.signals[0].categories.explicit, 1)
    assert.doesNotMatch(JSON.stringify(row.signals), /生产配置/)
    record(session, -10, row.signals)
    const taskId = 'private-task'
    const first = observeTask('project', cwd, { tool, session, taskId, prompt: '检查生产配置', now: now - 100 })
    tasks.push(first.id)
    observeTask('project', cwd, { tool, session, taskId: 'later', prompt: '调整布局', now: now - 80 })
    const delivery = normalize({ session, taskId, signals: [correction('explicit#1234567890abcdef')] }, { tool, source: 'plugin', cwd })
    record(session, -30 + i, delivery.signals, { tool, source: delivery.source, taskHash: delivery.taskHash })
  }
  const { candidates } = await discover()
  assert.equal(candidates.length, 1)
  assert.equal(candidates[0].tool, tool)
  assert.deepEqual(candidates[0].evidence.map((e) => e.taskId), tasks)
})

test('没有提示边界的插件记录凭 source 和 taskHash 归属任务，不依赖宿主名', async (t) => {
  const { cwd, record, discover } = sandbox(t)
  const tool = 'other-plugin'
  for (const [i, session] of ['a', 'b'].entries()) {
    const delivery = normalize({ session, taskId: `task-${i}`, signals: [correction('explicit#1234567890abcdef')] },
      { tool, source: 'plugin', cwd })
    assert.equal(delivery.source, 'plugin')
    record(session, -30 + i, delivery.signals, { tool, source: delivery.source, taskHash: delivery.taskHash })
  }
  const { candidates } = await discover()
  assert.equal(candidates.length, 1)
  assert(candidates[0].evidence.every((e) => typeof e.taskId === 'string' && e.taskId.length === 24))
})
