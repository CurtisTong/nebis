import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { summarizeTurn } from '../../dsh/index.js'
import { buildGaps } from '../src/gaps.mjs'
import { buildOutcomes } from '../src/outcomes.mjs'

const cli = fileURLToPath(new URL('../bin/nebis.mjs', import.meta.url))
const failure = (ref = 'ExampleError(ENOENT)') => ({ type: 'S1', name: 'tool_error', refs: [ref] })
const correction = (ref) => ({ type: 'S2', name: 'user_correction', refs: [ref], categories: { explicit: 1 } })

function sandbox(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nebis-gaps-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const cwd = path.join(root, 'project')
  const home = path.join(root, 'home')
  for (const dir of [cwd, home]) fs.mkdirSync(dir)
  const env = { ...process.env, HOME: home, USERPROFILE: home }
  delete env.DSH_PROFILE_DIR
  delete env.NEBIS_TEAM_DIR
  const run = (args, status = 0, input) => {
    const p = spawnSync(process.execPath, [cli, ...args, '--json'], { cwd, env, input: JSON.stringify(input), encoding: 'utf8' })
    assert.equal(p.status, status, `${args.join(' ')} ${p.stderr}`)
    return JSON.parse(p.stdout)
  }
  run(['init'])
  const store = path.join(cwd, '.nebis')
  function record(session, signals, extra = {}) {
    return run(['record', '--source', 'plugin'], 0, { session, signals, tool: 'opencode', ...extra })
  }
  return { cwd, home, store, run, record }
}

test('DSH 参数错误按不同会话计数，宿主注入和用户明确纠正分开', (t) => {
  const { cwd, home, run } = sandbox(t)
  t.mock.method(os, 'homedir', () => home)
  const error = { type: 'tool/result', data: { error: { name: 'ToolArgsError', code: 'INVALID_ARGS' } } }
  const message = (kind) => ({ type: 'user/message', data: { source: { kind }, content: [{ type: 'text', text: '不对，改一下这里' }] } })
  const capture = (sessionId, events) => run(['record', '--source', 'plugin'], 0, summarizeTurn({ sessionId, events }))
  capture('a', [error, error, error, message('goal')])
  assert.equal(run(['gaps']).total, 0)
  capture('b', [error, message('user')])
  const gaps = run(['gaps'])
  assert.equal(gaps.total, 1)
  assert.equal(gaps.groups[0].signal, 'S1')
  assert.equal(gaps.groups[0].sessions, 2)
  const outcomes = run(['outcomes'])
  assert.equal(outcomes.tools[0].current.correctedSessions, 1)
  assert.deepEqual(buildGaps('project', cwd, { now: Date.parse(gaps.window.end) }), gaps)
  assert.deepEqual(buildOutcomes('project', cwd, { now: Date.parse(outcomes.window.end) }), outcomes)
})

test('跨会话重复信号自动出现在精简批次，历史查询只读并能找到已有提案', (t) => {
  const { run, record, store, cwd } = sandbox(t)
  record('private-a', [failure(), failure()])
  record('private-a', [failure()])
  assert.equal(run(['gaps']).total, 0)
  record('private-b', [failure()])
  const before = run(['status'])
  const gaps = run(['gaps'])
  assert.deepEqual(run(['status']).counter, before.counter)
  assert.equal(gaps.total, 1)
  assert.equal(gaps.groups[0].sessions, 2)
  assert.equal(gaps.groups[0].next, 'investigate')
  assert.doesNotMatch(JSON.stringify(gaps), /private-|ExampleError|nebis-gaps-/)
  const shown = run(['gaps', '--show', gaps.groups[0].hash])
  assert.deepEqual(shown.groups[0].samples.map((row) => row.session), ['private-a', 'private-b'])
  assert.doesNotMatch(JSON.stringify(shown), /ExampleError|nebis-gaps-/)
  for (const key of ['bad', '0000000000000000']) run(['gaps', '--show', key], 2)
  const compact = run(['reflect', '--compact'])
  assert.equal(compact.repeated[0].hash, gaps.groups[0].hash)
  assert.deepEqual(compact.repeated[0].recordIndexes, [0, 2])
  assert.equal(compact.records[compact.repeated[0].recordIndexes[1]].session, 'private-b')
  const id = 'p-20261214-001'
  const proposal = { id, target: 'memory.jsonl', scope: 'memory', action: 'add', confidence: 'medium',
    claim: 'Check local fixtures', evidence: [{ session: 'private-a', step: 1, signal: 'S1' }] }
  fs.writeFileSync(path.join(cwd, 'proposal.json'), JSON.stringify(proposal))
  run(['propose', '--file', 'proposal.json'])
  assert.equal(run(['gaps']).groups[0].next, 'review')
  run(['proposal', 'accept', id])
  const known = run(['gaps']).groups[0]
  assert.deepEqual(known.proposals, [{ id, bucket: 'merged' }])
  assert.equal(known.next, 'recurrence')
  record('new', [failure()])
  assert.equal(run(['reflect', '--compact']).repeated[0].sessions, 2)
  assert.equal(run(['gaps']).groups[0].sessions, 3)
  assert(!fs.existsSync(path.join(store, 'usage.jsonl')))
})

test('明确纠正与宿主注入分开，按项目、宿主及来源分组，时间窗口和数量限制有效', (t) => {
  const { run, record, store } = sandbox(t)
  const injected = correction('<goal_round> 不对，应该使用另一个依赖')
  const skill = path.join(store, 'skills', 'demo')
  fs.mkdirSync(skill, { recursive: true })
  fs.writeFileSync(path.join(skill, 'SKILL.md'), '---\nname: demo\ndescription: project build\n---\ntest\n')
  for (const name of ['a', 'b']) record(name, [injected, failure('line:7')], { artifacts: { skills_used: ['demo'] } })
  assert.equal(run(['gaps']).total, 0)
  assert.equal(run(['outcomes']).tools[0].current.correctedSessions, 0)
  assert.equal(run(['health']).skills[0].correctedSessions, 0)
  assert.equal(run(['analytics']).records.corrections.explicit, 0)
  const both = [correction('错了，应该使用 pnpm 而非 npm'), failure()]
  for (const name of ['a','b']) record(name, both)
  record('single', both, { tool: 'other' })
  run(['record'], 0, { session: 'asserted', signals: both, tool: 'other' })
  record('old', both, { ts: new Date(Date.now() - 35 * 86400000).toISOString() })
  const result = run(['gaps', '--limit', '1'])
  assert.equal(result.groups.length, 1)
  assert.equal(result.total, 2)
  assert.equal(result.groups[0].sessions, 2)
  assert.equal(run(['gaps', '--days', '40']).groups[0].sessions, 3)
  assert.equal(run(['gaps', '--tool', 'other']).total, 0)
  for (const args of [['--days', '0'], ['--limit', '51'], ['--write'], ['foo']]) run(['gaps', ...args], 2)
})

test('用户存储区分同名仓库，不能凭同一会话内多个错误猜测提案归属', (t) => {
  const { run, home } = sandbox(t)
  run(['init', '--scope', 'user'])
  const root = path.join(home, '.nebis')
  const row = (session, dir, signals) => ({ session, tool: 'zcode', project: 'repo', cwd: `/${dir}/repo/sub`, ts: new Date().toISOString(), signals, source: 'native-hook' })
  const rows = [row('a', 'first', [failure(), failure('ExampleError(EACCES)')]), row('b', 'second', [failure()])]
  const queue = path.join(root, 'queue', 'day.jsonl')
  fs.writeFileSync(queue, rows.map((r) => JSON.stringify(r)).join('\n') + '\n')
  const inspect = () => run(['gaps', '--scope', 'user'])
  assert.equal(inspect().total, 0)
  fs.appendFileSync(queue, JSON.stringify(row('c', 'first', [failure()])) + '\n')
  const id = 'p-20261214-002'
  fs.writeFileSync(path.join(root, 'proposals/pending', `${id}.json`), JSON.stringify({ id, evidence: [{ session: 'a', signal: 'S1' }] }))
  assert.deepEqual(inspect().groups[0].proposals, [])
  fs.writeFileSync(path.join(root, 'queue', 'damaged.jsonl'), 'broken\n')
  const report = inspect()
  assert.equal(report.total, 1)
  assert.ok(report.warnings.length)
})
