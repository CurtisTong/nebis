import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { buildPatterns, cmdPatterns } from '../src/patterns.mjs'

const error = (...refs) => ({ type: 'S1', refs })
const correction = (...refs) => ({ type: 'S2', categories: { explicit: 1 }, refs })
function sandbox(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nebis-patterns-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const cwd = path.join(root, 'project')
  const home = path.join(root, 'home')
  fs.mkdirSync(home)
  t.mock.method(os, 'homedir', () => home)
  const queue = path.join(cwd, '.nebis', 'queue')
  fs.mkdirSync(queue, { recursive: true })
  const file = path.join(queue, 'day.jsonl')
  const record = (session, signals, extra = {}) => fs.appendFileSync(file, JSON.stringify({
    ts: new Date().toISOString(), project: fs.realpathSync(cwd), tool: 'private-tool', source: 'plugin', session, signals, ...extra,
  }) + '\n')
  return { cwd, record, file }
}

test('跨表达归组，仅输出聚合信息和指纹，重复会话只计一次', (t) => {
  const { cwd, record, file } = sandbox(t)
  record('private-a', [error('OpenError(ENOENT)'), correction('不对，应该使用 private 参数')])
  record('private-a', [error('OpenError(ENOENT)')])
  assert.equal(buildPatterns('project', cwd).total, 0)
  record('private-b', [error('ENOENT private-path'), correction('错了，应该使用 private 参数。')])
  const before = fs.readFileSync(file, 'utf8')
  const report = buildPatterns('project', cwd)
  assert.deepEqual(report.groups.map((g) => [g.sessions, g.variants]), [[2, 2], [2, 2]])
  assert.doesNotMatch(JSON.stringify(report), /private|ENOENT|nebis-patterns|应该使用/)
  const output = t.mock.method(process.stdout, 'write', () => true)
  cmdPatterns({ scope: 'project', locale: 'zh' }, [], cwd)
  assert.match(output.mock.calls[0].arguments[0], /候选根因/)
  cmdPatterns({ json: true, scope: 'project', days: '7' }, [], cwd)
  const json = JSON.parse(output.mock.calls[1].arguments[0])
  assert.equal(json.window.days, 7)
  assert.deepEqual(json.groups, report.groups)
  assert.equal(fs.readFileSync(file, 'utf8'), before)
})

test('排除跨项目、跨工具、注入、弱纠正、通用退出码及时间窗外记录', (t) => {
  const { cwd, record } = sandbox(t)
  const signal = error('OpenError(ENOENT)')
  record('first', [signal, correction('不对，必须启用缓存')])
  record('second', [error('OpenError(EACCES)'), correction('不对，必须禁用缓存')])
  for (const extra of [{ project: 'elsewhere' }, { tool: 'other' }, { source: 'manual' }, { scope: 'user' },
    { ts: '2000-01-01' }, { ts: '2100-01-01' }, { kind: 'fixture' }]) record('other', [signal], extra)
  for (const id of ['a', 'b']) record(id, [error('bash(exit 1)', 'payload:error'),
    correction('<goal_round> 不对，应该使用别的', '以后不要再这样做', '重做'),
    { type: 'S2', refs: ['错了，必须重试请求'], categories: { preference: 1 } }])
  assert.equal(buildPatterns('project', cwd, { days: 1 }).total, 0)
})
