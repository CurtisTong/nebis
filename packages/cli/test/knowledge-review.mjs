import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { observeTask, taskDirectory, taskFile } from '../dist/boundaries.js'
import { observationSource } from '../dist/adapters.js'
import { recordDecision } from '../dist/decisions.js'
import { appendExposure, exposureKey } from '../dist/exposure.js'
import { buildKnowledgeReview } from '../dist/knowledge-review.js'
import { buildToday } from '../dist/today.js'
import { memoryHash } from '../dist/store.js'
import { appendJsonl, sha256 } from '../dist/util.js'

const now = Date.UTC(2026, 10, 18)
const at = (days) => new Date(now - days * 86400000).toISOString()
const body = '---\nname: demo\ndescription: private-description\n---\nCheck ENOENT here.\n'
const after = body + 'Check inputs before writing.\n'
const hash = (text) => sha256(text).slice(0, 12)
const id = `skill:demo@${hash(body)}`
const failure = { type: 'S1', refs: ['private-detail ENOENT'] }
const other = 'skill:other@0123456789ab'
const host = { tool: 'zcode', source: 'native-hook' }

function sandbox(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'nebis-knowledge-')))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const cwd = path.join(root, 'private-project')
  const home = path.join(root, 'home')
  const store = path.join(cwd, '.nebis')
  for (const dir of [home, path.join(cwd, '.git'), ...['queue', 'stats', 'skills/demo', 'proposals/pending', 'proposals/merged', 'replay/runs'].map((name) => path.join(store, name))]) {
    fs.mkdirSync(dir, { recursive: true })
  }
  t.mock.method(os, 'homedir', () => home)
  const env = process.env
  process.env = { HOME: home, USERPROFILE: home, PATH: env.PATH }
  t.after(() => { process.env = env })
  const file = (name) => path.join(store, name)
  const put = (name, data) => fs.writeFileSync(file(name), typeof data === 'string' ? data : JSON.stringify(data) + '\n')
  const snapshot = () => fs.readdirSync(store, { recursive: true }).map((p) => [p, fs.statSync(file(p)).mtimeMs])
  const read = (session, extra = {}) => appendJsonl(file('usage.jsonl'), { ...host, ts: at(2), scope: 'project', kind: 'skill',
    name: 'demo', session, version: hash(body), projectHash: sha256(cwd).slice(0, 24), ...extra })
  const event = (session, extra = {}) => appendJsonl(file('queue/day.jsonl'), { ...host, ts: at(1), session, project: cwd, signals: [failure], ...extra })
  const expose = (session, ids, days = 3) => appendExposure('project', cwd, exposureKey('zcode', session, cwd),
    ids.map((knowledgeId) => ({ knowledgeId, bytes: 20, estimatedTokens: 5 })), Date.parse(at(days)))
  const report = async (options) => buildKnowledgeReview('project', cwd, { now, ...options })
  function run(opts = {}, args = [], status = 0) {
    const script = `import { main } from '${new URL('../dist/cli.js', import.meta.url)}'
      Date.now = () => ${now}
      await main(process.argv.slice(1))`
    const flags = Object.entries({ json: true, scope: 'project', ...opts }).flatMap(([name, value]) =>
      value === false ? [] : value === true ? [`--${name}`] : [`--${name}`, value])
    const result = spawnSync(process.execPath, ['--input-type=module', '-e', script, 'knowledge', ...args, ...flags],
      { cwd, env: { HOME: home, USERPROFILE: home, PATH: process.env.PATH }, encoding: 'utf8' })
    assert.equal(result.status, status, result.stderr)
    assert.doesNotMatch(result.stdout + result.stderr, /private-|ENOENT|nebis-knowledge-|--force|--write|Check inputs/)
    return opts.json === false ? result.stdout : JSON.parse(result.stdout)
  }
  return { cwd, put, file, read, event, expose, report, snapshot, run }
}

test('空库、日志缺失、同版本注入和读取后的重复失败依次给出不同建议，命令只读', async (t) => {
  const { event, read, expose, report, run, put, snapshot } = sandbox(t)
  const sessions = ['private-a', 'private-b']
  for (const session of sessions) { event(session); event(session) }
  const diagnosis = async () => (await report()).issues[0].diagnosis
  assert.equal(await diagnosis(), 'no-knowledge')
  put('skills/demo/SKILL.md', body)
  assert.equal(await diagnosis(), 'insufficient-data')
  for (const session of sessions) expose(session, [id])
  assert.equal(await diagnosis(), 'injected-unread')
  for (const session of sessions) read(session)
  const before = snapshot()
  const review = run()
  assert.deepEqual(review, await report())
  assert.equal(review.issues[0].diagnosis, 'post-read-failure')
  assert.equal(review.issues[0].sessions, 2)
  assert.equal(review.workflows[0].draft.validation.status, 'not-run')
  assert.equal(review.versions[0].effects.postReadFlaggedSessions, 2)
  assert.ok(review.priority.length && review.priority.length <= 3)
  assert.match(run({ json: false, locale: 'zh' }), /知识复核/)
  assert.match(run({ json: false, locale: 'en' }), /Knowledge review/)
  for (const flags of [{ write: true }, { apply: true }, { force: true }, { rollback: true }, { file: 'x' }, { scope: 'team' }, { days: '0' }]) {
    assert.equal(run(flags, [], 2).code, 2)
  }
  assert.equal(run({}, ['accept'], 2).code, 2)
  assert.deepEqual(snapshot(), before)
})

test('读取出处不全时排除并说明条数，宿主观测的读取仍计入采纳证据', async (t) => {
  const { put, event, read, report } = sandbox(t)
  put('skills/demo/SKILL.md', body)
  // 宿主观测：tool、source、version 齐全，就能计入读取。
  read('host-seen')
  event('host-seen')
  assert.equal((await report()).versions[0].readSessions, 1)
  // 人工补记的读取没有 source，就不能冒充宿主观测；提示要说出被排除的条数。
  read('agent-claim', { source: undefined })
  read('agent-claim-2', { source: 'agent' })
  const mixed = await report()
  assert.equal(mixed.versions[0].readSessions, 1)
  assert.ok(mixed.warnings.some((w) => /Excluded 2 read\(s\)/.test(w) && /without host evidence/.test(w)))
})

test('未召回需要同指纹关联和后续会话的召回观测，记忆注入不要求打开，失效按有效期核对', async (t) => {
  const { put, event, expose, report } = sandbox(t)
  const memory = { id: 'm-1', ts: at(6), status: 'merged', claim: 'private-claim', evidence: [{ session: 'prior', signal: 'S1' }] }
  put('memory.jsonl', memory)
  event('prior', { ts: at(7) })
  for (const s of ['one', 'two']) event(s)
  assert.equal((await report()).issues[0].diagnosis, 'insufficient-data')
  for (const s of ['one', 'two']) expose(s, [other])
  assert.equal((await report()).issues[0].diagnosis, 'not-recalled')
  const version = `memory:m-1@${memoryHash(memory)}`
  for (const s of ['one', 'two']) expose(s, [version], 2)
  assert.equal((await report()).issues[0].diagnosis, 'insufficient-data')
  put('memory.jsonl', { ...memory, validUntil: at(4).slice(0, 10) })
  assert.equal((await report()).issues[0].diagnosis, 'expired')
  event('prior', { ts: at(7), signals: [{ type: 'S1', refs: ['EACCES'] }] })
  assert.equal((await report()).issues[0].diagnosis, 'insufficient-data')
})

test('只有可核对的未命中或过滤记录才参与未召回判断，实验对照组和未记录不能补足证据', async (t) => {
  const { cwd, put, event, report } = sandbox(t)
  put('memory.jsonl', { id: 'm-1', ts: at(6), status: 'merged', claim: 'private-claim', evidence: [{ session: 'prior', signal: 'S1' }] })
  event('prior', { ts: at(7) })
  for (const session of ['baseline', 'no-match', 'missing', 'filtered']) {
    const timestamp = Date.parse(at(3))
    const task = observeTask('project', cwd, { session, tool: 'zcode', prompt: 'private-input', now: timestamp })
    if (session !== 'missing') recordDecision('project', cwd, task, timestamp, { reason: session })
    event(session)
    assert.equal((await report()).issues[0].diagnosis, session === 'filtered' ? 'not-recalled' : 'insufficient-data')
  }
  assert.equal((await report()).issues[0].matchedSessions, 2)
})

test('同刻、读取前的重试、跨项目、跨版本、匿名或通用错误不能生成改进草稿', async (t) => {
  const { put, event, read, report } = sandbox(t)
  put('skills/demo/SKILL.md', body)
  for (const session of ['one', 'two']) {
    read(session)
    event(session, { ts: at(2) })
    event(session)
    read(session, { projectHash: 'a'.repeat(24) })
    read(session, { version: 'b'.repeat(12) })
    event(session, { signals: [{ type: 'S1', refs: ['Shell(exit 1)'] }] })
    event('anon-' + session)
    event(session, { source: 'agent' })
  }
  const r = await report()
  assert.equal(r.issues.length, 1)
  assert.equal(r.issues[0].diagnosis, 'insufficient-data')
  assert.deepEqual(r.workflows, [])
  assert.deepEqual((await report({ days: 1 })).workflows, [])
})

test('按单版本聚合任务，混合任务不分摊费用，验收采用需凭证，排序只作复核依据', async (t) => {
  const { cwd, put, event, expose, read, report } = sandbox(t)
  put('skills/demo/SKILL.md', body)
  put('stats/recall-ranking.json', { format: 'nebis.ranking.v2', created: at(1), items: [{ knowledgeId: id, factor: 0.9, tasks: 3,
    reason: 'regressed', evidence: { regressedTasks: 2, bothPassedTasks: 1, improvedPairs: 0, extra: 'private-note' } }] })
  for (const session of ['one', 'two']) {
    const task = observeTask('project', cwd, { session, tool: 'zcode', prompt: 'private-input', now: Date.parse(at(4)) })
    expose(session, session === 'one' ? [id] : [id, other])
    read(session)
    event(session, { billing: { provider: 'demo', model: 'm1', input: 100, cacheRead: 0, cacheWrite: 0, output: 10 } })
    const dir = taskDirectory('project', cwd, 'feedback')
    fs.mkdirSync(dir, { recursive: true })
    appendJsonl(taskFile(dir, task.id), { ts: at(0.5), source: 'manual', status: 'accepted', knowledgeId: id,
      evidence: 'test', proofHash: '1'.repeat(64), minutes: 3, maintenanceMinutes: 1 })
  }
  const review = await report()
  const item = review.versions.find((v) => v.knowledgeId === id)
  assert.equal(item.adoption.accepted, 1)
  assert.equal(item.adoption.recurrenceRate, null)
  assert.equal(item.tasks.count, 1)
  assert.equal(item.tasks.mixed, 1)
  assert.equal(item.tasks.tokens, 110)
  assert.equal(item.tasks.maintenanceMinutes, 1)
  assert.equal(item.tasks.amount, null)
  assert.equal(item.ranking[0].reason, 'regressed')
  assert.equal(item.action, 'review-quality')
  assert.doesNotMatch(JSON.stringify(review), /private-/)
})

test('同名同哈希的跨库注入及采用凭证不能计入本库，证据损坏时不推断未读取', async (t) => {
  const { cwd, put, event, report, expose } = sandbox(t)
  put('skills/demo/SKILL.md', body)
  for (const session of ['first', 'second']) {
    const task = observeTask('project', cwd, { session, tool: 'zcode', prompt: 'private-input', now: Date.parse(at(4)) })
    appendExposure('project', cwd, exposureKey('zcode', session, cwd), [{ knowledgeId: id, bytes: 20, estimatedTokens: 5, scope: 'user' }], Date.parse(at(3)))
    event(session, { tokens: { in: 20, out: 10 } })
    const dir = taskDirectory('project', cwd, 'feedback')
    fs.mkdirSync(dir, { recursive: true })
    appendJsonl(taskFile(dir, task.id), { ts: at(0.5), source: 'manual', status: 'accepted', knowledgeId: id,
      evidence: 'ci', proofHash: 'a'.repeat(64), minutes: 2 })
  }
  const review = await report()
  assert.equal(review.issues[0].diagnosis, 'insufficient-data')
  assert.equal(review.versions[0].effects, null)
  assert.equal(review.versions[0].tasks.count, 0)
  assert.equal(review.versions[0].adoption, null)
  put('usage.jsonl', 'invalid\n')
  for (const session of ['third', 'fourth']) { expose(session, [id]); event(session) }
  const broken = await report()
  assert.equal(broken.issues[0].diagnosis, 'insufficient-data')
  assert.ok(broken.warnings.length)
  assert.notEqual(broken.versions[0].action, 'review-description')
})

test('草稿、回放、提案和合并后的复发通过证据和正文哈希关联，错误的候选不冒充已验证', async (t) => {
  const { put, file, read, event, report, run } = sandbox(t)
  put('skills/demo/SKILL.md', body)
  for (const session of ['private-one', 'private-two']) { read(session, { ts: at(5) }); event(session, { ts: at(4) }) }
  const original = (await report()).workflows[0].id
  const proposal = { id: 'p-20261116-001', scope: 'skill', action: 'amend', target: 'demo', ts: at(2.5), baseHash: hash(body),
    patch: { after }, evidence: [{ session: 'private-one', signal: 'S1' }], replay: { runId: 'r-1', verdict: 'improved' } }
  const pending = `proposals/pending/${proposal.id}.json`
  const replay = { id: 'r-1', task: 'rt-example', target: 'demo', targetHash: hash(body), candidateHash: hash(after), verdict: 'regressed', finished: at(3) }
  put('replay/runs/r-1.json', replay)
  assert.equal((await report()).workflows[0].runs[0].id, 'r-1')
  put(pending, proposal)
  put('replay/runs/r-1.json', { ...replay, candidateHash: 'f'.repeat(12) })
  const blocked = run().workflows[0].proposals[0]
  assert.equal(blocked.replay.status, 'mismatch')
  assert.equal(blocked.replay.verdict, null)
  assert.equal(blocked.gate.allowed, false)
  assert.ok(fs.existsSync(file(pending)))
  put('replay/runs/r-1.json', replay)
  assert.equal((await report()).workflows[0].proposals[0].replay.verdict, 'regressed')
  fs.unlinkSync(file(pending))
  put(`proposals/merged/${proposal.id}.json`, { ...proposal, beforeHash: hash(body), afterHash: hash(after), appliedAt: at(2), overrode: ['gate'] })
  put('skills/demo/SKILL.md', after)
  event('later')
  const flow = run().workflows[0]
  assert.equal(flow.id, original)
  assert.equal(flow.draft, null)
  assert.equal(flow.proposals[0].overridden, true)
  assert.equal(flow.proposals[0].recurrence.status, 'observed')
  assert.equal(flow.proposals[0].recurrence.after.matchedSessions, 1)
})

test('观测来源由记录自带 source 或 adapter mechanism 决定，未知工具保持旧默认', () => {
  const mechanisms = new Map([['opencode', 'plugin'], ['zcode', 'config']])
  assert.equal(observationSource({ tool: 'opencode' }, mechanisms), 'plugin')
  assert.equal(observationSource({ tool: 'zcode' }, mechanisms), 'native-hook')
  assert.equal(observationSource({ tool: 'zcode', source: 'plugin' }, mechanisms), 'plugin')
  assert.equal(observationSource({ tool: 'unregistered' }, mechanisms), 'native-hook')
})

test('插件宿主的曝光与读取按 adapter mechanism 配到同一来源', async (t) => {
  const { cwd, put, event, read, report } = sandbox(t)
  put('skills/demo/SKILL.md', body)
  for (const session of ['plugin-session-a', 'plugin-session-b']) {
    event(session, { tool: 'deepseek-harness', source: 'plugin' })
    event(session, { tool: 'deepseek-harness', source: 'plugin' })
    appendExposure('project', cwd, exposureKey('deepseek-harness', session, cwd),
      [{ knowledgeId: id, bytes: 20, estimatedTokens: 5 }], Date.parse(at(3)))
    read(session, { tool: 'deepseek-harness', source: 'plugin' })
  }
  assert.equal((await report()).issues[0].diagnosis, 'post-read-failure')
})

test('P1-07 重复知识建议进入 priority/today 且文本给出可预览合并命令', async (t) => {
  const { cwd, put, report, run } = sandbox(t)
  const ts = at(2)
  const rows = [
    { id: 'm-dup-a', ts, status: 'merged', claim: '订单导出保留字段顺序' },
    { id: 'm-dup-b', ts, status: 'merged', claim: '订单导出保留字段顺序。' },
  ]
  put('memory.jsonl', rows.map((row) => JSON.stringify(row)).join('\n') + '\n')
  const review = await report()
  const item = review.priority.find((entry) => entry.action === 'merge-duplicate')
  assert.ok(item)
  assert.equal(item.kind, 'duplicate')
  assert.equal(item.recommendedAction, 'merge')
  assert.deepEqual(item.reasonCodes, [])
  assert.match(item.command, /^nebis knowledge govern --scope project --action merge /)
  assert.match(item.nextCommand, /--reason "duplicate" --json$/)
  assert.equal(review.priorityTotal, review.priority.length)
  const today = await buildToday('project', cwd, { now })
  assert.ok(today.priority.some((entry) => entry.action === 'merge-duplicate'))
  assert.ok(today.actions.some((entry) => entry.action === 'merge-duplicate' && entry.command === item.command))
  const text = run({ json: false, locale: 'zh' })
  assert.match(text, /合并重复知识/)
  assert.match(text, /--action merge/)
})

test('退役建议只按同一失败指纹的后续复发计算，无关 S1 不构成复发', async (t) => {
  const { put, event, expose, report } = sandbox(t)
  const memory = {
    id: 'm-strict-recurrence',
    ts: at(4),
    status: 'merged',
    claim: 'Auto review 拒绝凭据外发。',
    proposal: 'p-20261118-101',
    evidence: [{ session: 'prior', step: 1, signal: 'S1' }],
  }
  put('memory.jsonl', memory)
  put('proposals/merged/p-20261118-101.json', {
    id: 'p-20261118-101', scope: 'memory', action: 'add', target: 'memory.jsonl',
    status: 'merged', appliedAt: at(3), memoryId: memory.id,
    evidence: [{ session: 'prior', step: 1, signal: 'S1' }],
  })
  const version = `memory:${memory.id}@${memoryHash(memory)}`
  event('prior', { ts: at(4), signals: [{ type: 'S1', refs: ['AutoReviewDeniedError(AUTO_REVIEW_DENIED)'] }] })
  for (const session of ['one', 'two', 'three']) expose(session, [version], 2)
  // 曝光后出现的是无关的补丁失败，不能算作这条记忆的复发。
  event('one', { ts: at(1), signals: [{ type: 'S1', refs: ['FsError(FS_PATCH_MISMATCH)'] }] })
  event('two', { ts: at(1), signals: [{ type: 'S1', refs: ['FsError(FS_PATCH_MISMATCH)'] }] })
  event('three', { ts: at(1), signals: [] })
  const unrelated = await report()
  assert.equal(unrelated.retireSuggestions.length, 0, JSON.stringify(unrelated.retireSuggestions))

  // 同一指纹再次出现时才给出退役候选。
  event('one', { ts: at(0.5), signals: [{ type: 'S1', refs: ['AutoReviewDeniedError(AUTO_REVIEW_DENIED)'] }] })
  event('two', { ts: at(0.5), signals: [{ type: 'S1', refs: ['AutoReviewDeniedError(AUTO_REVIEW_DENIED)'] }] })
  const related = await report()
  const suggestion = related.retireSuggestions.find((s) => s.knowledgeId === version)
  assert.ok(suggestion, JSON.stringify(related.retireSuggestions))
  assert.equal(suggestion.reason, 'recalled-still-recurring')
  assert.equal(suggestion.recurrences, 2)
  assert.equal(suggestion.recurrenceStatus, 'observed')
})
