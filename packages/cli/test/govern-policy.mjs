import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { memoryHash } from '../src/store.mjs'
import { governPolicy, policyHistory } from '../src/govern-policy.mjs'
import { dependencyFingerprint } from '../src/ranking.mjs'

const cli = fileURLToPath(new URL('../bin/nebis.mjs', import.meta.url))
const prompt = '订单导出'
const reason = '待核验历史规则'

function lab(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nebis-govern-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const cwd = path.join(root, 'project')
  const home = path.join(root, 'home')
  for (const dir of [cwd, home]) fs.mkdirSync(dir)
  const env = { PATH: process.env.PATH, HOME: home, USERPROFILE: home }
  for (const key of ['HOME', 'USERPROFILE', 'DSH_PROFILE_DIR', 'NEBIS_TEAM_DIR']) {
    const original = process.env[key]
    const set = (value) => value === undefined ? delete process.env[key] : process.env[key] = value
    set(env[key])
    t.after(() => set(original))
  }
  const file = (name) => path.join(cwd, '.nebis', name)
  const run = (args, input, code = 0) => {
    const result = spawnSync(process.execPath, [cli, ...args], { cwd, env, encoding: 'utf8', input: JSON.stringify(input) })
    assert.equal(result.status, code, result.stderr + result.stdout)
    return result.stdout.trim() && JSON.parse(result.stdout)
  }
  const query = (...args) => run([...args, '--json'])
  const preview = (...args) => query('recall', '--preview', prompt, ...args)
  const hook = (session) => run(['hook', '--tool', 'zcode'], {
    hook_event_name: 'UserPromptSubmit', prompt, session_id: session, cwd,
  })?.hookSpecificOutput?.additionalContext ?? ''
  query('init')
  const rows = ['订单导出须分页', '订单导出须归档'].map((claim, i) => ({ id: `m-${i}`, status: 'merged', claim }))
  const memory = () => fs.writeFileSync(file('memory.jsonl'), rows.map((row) => JSON.stringify(row)).join('\n') + '\n')
  memory()
  const ids = rows.map((row) => `memory:${row.id}@${memoryHash(row)}`)
  const pairs = (savings, overhead = {}, id = ids[0]) => {
    const baseline = { model: 'local', passed: true, acceptance: 'same', corrections: 0, humanMinutes: 0, tokens: 100 }
    const pairs = savings.map((delta, i) => ({ taskId: `task-${i}`, knowledgeIds: [id], baseline, candidate: { ...baseline, tokens: 100 - delta } }))
    fs.writeFileSync(file('pairs.json'), JSON.stringify({ source: 'real', overhead: { tokens: 0, humanMinutes: 0, ...overhead }, pairs }))
    return ['ranking', '--file', file('pairs.json')]
  }
  const history = () => policyHistory('project', cwd)
  const apply = (action, ids, scope = 'project') => {
    const input = { action, ids, reason }
    const { reviewToken, written } = governPolicy(scope, cwd, input)
    assert.equal(written, false)
    const result = governPolicy(scope, cwd, { ...input, reviewToken }, { write: true })
    assert.equal(result.written, true)
    assert.equal(result.action, action)
    assert.deepEqual(result.ids, ids)
    return result
  }
  return { cwd, home, file, run, query, preview, hook, rows, memory, ids, pairs, history, apply }
}

test('手工降权和暂停覆盖场景，恢复后使用原有快照，钩子不泄露审阅理由', (t) => {
  const { file, pairs, query, preview, hook, ids, apply, history } = lab(t)
  query(...pairs([40, 40, 40]), '--task-type', 'bugfix', '--write')
  const snapshot = file('stats/recall-ranking.bugfix.json')
  const before = fs.readFileSync(snapshot, 'utf8')
  const bug = () => preview('--task-type', 'bugfix')
  assert.equal(bug().selected[0].knowledgeId, ids[0])
  fs.writeFileSync(file('config.json'), JSON.stringify({ RECALL_TASK_TYPE: 'bugfix', RECALL_LIMIT: 1 }))
  apply('demote', [ids[0]])
  assert.equal(bug().selected[0].knowledgeId, ids[1])
  assert.match(hook('demoted'), /归档/)
  assert.equal(query('recall', prompt).hits[1].ranking.factor, 0.75)
  assert.equal(history()[0].reason, reason)
  assert.equal(apply('pause', ids).previous[0].action, 'demote')
  assert.equal(history().length, 2)
  assert.equal(bug().decision.skipped['manual-only'], 2)
  assert.equal(hook('paused'), '')
  assert(query('recall', prompt).hits.every((item) => item.ranking.manualOnly))
  assert(!JSON.stringify(bug()).includes(reason))
  assert(!JSON.stringify(query('recall', prompt)).includes(reason))
  apply('resume', ids)
  assert.deepEqual(history(), [])
  assert.equal(bug().selected[0].ranking.source, 'task-type')
  assert.match(hook('resumed'), /分页/)
  assert.equal(fs.readFileSync(snapshot, 'utf8'), before)
  const ledger = JSON.parse(fs.readFileSync(file('stats/govern-policy.json')))
  assert.deepEqual(ledger.history.map((row) => row.action), ['demote', 'pause', 'resume'])
  assert.doesNotMatch(JSON.stringify(ledger), /分页|归档|reviewToken/)
})

test('技能和记忆同批暂停，来源隔离，内容变更不继承旧策略', (t) => {
  const { file, query, preview, hook, ids, apply, history, rows, memory, home } = lab(t)
  const dir = file('skills/orders')
  fs.mkdirSync(dir, { recursive: true })
  const skill = (text) => fs.writeFileSync(path.join(dir, 'SKILL.md'), `---\nname: orders\ndescription: 订单导出\ntier: domain\n---\n${text}`)
  skill('初版')
  const id = preview().selected.find((item) => item.knowledgeId.startsWith('skill:')).knowledgeId
  query('init', '--scope', 'user')
  fs.copyFileSync(file('memory.jsonl'), path.join(home, '.nebis/memory.jsonl'))
  apply('pause', [ids[0], id])
  assert.equal(preview('--scope', 'user').selected.length, 2)
  assert.equal(preview().decision.skipped['manual-only'], 2)
  assert.doesNotMatch(hook('paused'), /orders|分页/)
  assert(query('recall', prompt).hits.find((row) => row.kind === 'skill').ranking.manualOnly)
  apply('resume', [id])
  assert.match(hook('resumed'), /orders\/SKILL.md/)
  apply('pause', [id])
  skill('修订版')
  rows[0].claim = '订单导出须分片'
  memory()
  assert.deepEqual(history(), [])
  assert.throws(() => apply('resume', [id]))
  assert.match(hook('updated'), /orders\/SKILL.md/)
  assert.match(hook('another'), /分片/)
  apply('pause', [ids[0]], 'user')
  assert.equal(preview('--scope', 'user').selected.length, 1)
  assert.equal(preview().selected.length, 3)
})

test('错误输入、过期令牌、预览后内容或策略变化均不得部分写入', (t) => {
  const { cwd, file, ids, rows, memory, apply, history } = lab(t)
  const now = Date.now()
  const input = { action: 'pause', ids, reason }
  const govern = (data, write = false, time = now) => governPolicy('project', cwd, data, { write, now: time })
  const { reviewToken } = govern(input)
  const reviewed = { ...input, reviewToken }
  for (const bad of [null, {}, reviewed, { ...input, ids: [] }, { ...input, ids: [ids[0], ids[0]] },
    { ...input, ids: ['memory:m-0'] }, { ...input, ids: [['memory:m-0']] }, { ...input, reason: '  ' },
    { ...input, action: 'resume' }, { ...input, action: 'delete' }, { ...input, weight: 5 }]) assert.throws(() => govern(bad))
  for (const bad of [input, { ...reviewed, action: 'demote' }, { ...reviewed, reason: '变更' }, { ...reviewed, ids: [ids[1]] }]) {
    assert.throws(() => govern(bad, true))
  }
  assert.throws(() => govern(reviewed, true, now + 1800000))
  assert.throws(() => govern(reviewed, true, now - 1))
  assert.throws(() => governPolicy('builtin', cwd, input))
  rows[1].validUntil = '2000-01-01'
  memory()
  assert.throws(() => govern(reviewed, true))
  assert(!fs.existsSync(file('stats/govern-policy.json')))
  delete rows[1].validUntil
  memory()
  apply('demote', [ids[1]])
  assert.throws(() => govern(reviewed, true))
  assert.deepEqual(history().map((row) => row.action), ['demote'])
})

test('无法核对手工策略时停止该来源自动召回，保留手动核查且拒绝覆盖', (t) => {
  const { query, hook, file, ids, apply, preview } = lab(t)
  apply('pause', ids)
  const ledger = file('stats/govern-policy.json')
  const broken = fs.readFileSync(ledger, 'utf8').replace('pause', 'demote')
  fs.writeFileSync(ledger, broken)
  assert.throws(() => apply('resume', ids))
  assert.equal(hook('broken'), '')
  assert.match(preview().warnings.join(' '), /manual policy/)
  assert.equal(query('recall', prompt).hits.length, 2)
  assert.equal(fs.readFileSync(ledger, 'utf8'), broken)
})

test('多次读取和单次曝光后纠正只供复核，必须显式审阅写入才能改变策略', (t) => {
  const { file, hook, ids, query, run, preview, history, rows, memory } = lab(t)
  rows.pop()
  memory()
  hook('one')
  for (const session of ['one', 'two', 'three']) query('usage', 'memory', 'm-0', '--session', session)
  run(['hook', '--tool', 'zcode'], { hook_event_name: 'UserPromptSubmit', prompt: '不对，应该按新的要求处理', session_id: 'one' })
  const observed = query('effects').items.find((row) => row.knowledgeId === ids[0])
  assert.equal(observed.exposures, 1)
  assert.equal(observed.correctedTasks, 1)
  assert.equal(observed.postReadFlaggedTasks, 1)
  query('knowledge')
  assert.deepEqual(query('ranking').items, [])
  assert.deepEqual(history(), [])
  assert(!fs.existsSync(file('stats/recall-ranking.json')))
  const action = { action: 'pause', ids: [ids[0]], reason }
  const args = ['knowledge', 'govern', '--json']
  const { reviewToken } = run(args, action)
  assert(preview().selected.every((item) => !item.ranking))
  run([...args, '--write'], action, 3)
  run([...args, '--write'], { ...action, reviewToken })
  assert.equal(preview().decision.manualOnly[0].knowledgeId, ids[0])
})

test('单条版本升权须经移除最佳独立任务、整批维护开销和净收益检查', (t) => {
  const { file, query, run, pairs } = lab(t)
  assert.equal(query(...pairs([50, 50, 50]), '--write').items[0].factor, 1.25)
  const snapshot = file('stats/recall-ranking.json')
  const original = fs.readFileSync(snapshot, 'utf8')
  for (const [deltas, overhead] of [[[95, 5, -20]], [[90, 10, 10], { tokens: 21 }], [[40, 40, 40], { humanMinutes: 2 }]]) {
    const args = pairs(deltas, overhead)
    assert.equal(query(...args).items[0].factor, 1)
    run([...args, '--write', '--json'], undefined, 3)
    assert.equal(fs.readFileSync(snapshot, 'utf8'), original)
  }
})

test('分项计价时移除最佳任务仍须覆盖整批维护费，缺价不能回退到 Token 升权', (t) => {
  const { file, pairs, query } = lab(t)
  const args = [...pairs([60, 40, 30]), '--prices', file('prices.json')]
  const data = JSON.parse(fs.readFileSync(file('pairs.json')))
  const billing = (input) => ({ provider: 'demo', model: 'local', ts: '2026-01-01', input, output: 0, cacheRead: 0, cacheWrite: 0 })
  for (const { baseline, candidate } of data.pairs) {
    baseline.billing = billing(baseline.tokens)
    candidate.billing = billing(candidate.tokens)
  }
  const price = { provider: 'demo', model: 'local', effectiveFrom: '2026-01-01', currency: 'USD', input: 1, output: 1, cacheRead: 1, cacheWrite: 1 }
  fs.writeFileSync(file('prices.json'), JSON.stringify({ prices: [price] }))
  const rank = (tokens) => {
    data.overhead = { tokens, billing: billing(tokens), humanMinutes: 0 }
    fs.writeFileSync(file('pairs.json'), JSON.stringify(data))
    return query(...args).items[0].factor
  }
  assert.equal(rank(71), 1)
  assert.equal(rank(69), 1.25)
  delete data.pairs[1].candidate.billing
  assert.equal(rank(0), 1)
})

test('新权重在项目依赖变化后停用，旧快照原样保留以供复核', (t) => {
  const { cwd, file, pairs, query, preview, ids } = lab(t)
  const lock = path.join(cwd, 'package-lock.json')
  fs.writeFileSync(lock, '{"private-dependency":1}')
  const fingerprint = dependencyFingerprint(cwd)
  assert.equal(dependencyFingerprint(file('skills')), fingerprint)
  query(...pairs([50, 50, 50]), '--write')
  assert.equal(preview().selected[0].knowledgeId, ids[0])
  const original = fs.readFileSync(file('stats/recall-ranking.json'), 'utf8')
  assert.doesNotMatch(original, /private-dependency/)
  fs.writeFileSync(lock, '{"private-dependency":2}')
  assert.deepEqual(query('ranking').items, [])
  assert.match(preview().warnings.join(' '), /dependenc/i)
  assert.equal(preview().selected[0].knowledgeId, ids[1])
  assert.equal(fs.readFileSync(file('stats/recall-ranking.json'), 'utf8'), original)
})
