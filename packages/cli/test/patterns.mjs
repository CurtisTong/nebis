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

test('按具体证据区分环境、参数、代码、反馈和未知，保留脱敏来源和不确定性', (t) => {
  const { cwd, record } = sandbox(t)
  for (const id of ['one', 'two']) {
    record(id, [error('ShellError(ENOENT)', 'ShellError(ERR_INVALID_ARG_TYPE)', 'ShellError(TS2345)',
      'Shell:failure#abcde01234567890', 'Shell(exit 1)'), correction('不对，应该使用 private 参数')])
  }
  const report = buildPatterns('project', cwd)
  assert.deepEqual(report.groups.map((g) => g.category).sort(), ['code', 'environment', 'feedback', 'parameters', 'unknown'])
  for (const group of report.groups) {
    assert.equal(group.source, 'plugin')
    assert.match(group.originHash, /^[a-f0-9]{16}$/)
    assert.equal(group.confidence, group.category === 'unknown' ? 'low' : 'medium')
    assert.equal(group.fingerprints.length, 1)
  }
  assert.doesNotMatch(JSON.stringify(report), /nebis-patterns|Shell|private|INVALID_ARG|TS2345|abcde01234567890/)
  const output = t.mock.method(process.stdout, 'write', () => true)
  cmdPatterns({ scope: 'project', locale: 'zh' }, [], cwd)
  for (const label of ['环境', '参数', '代码', '反馈', '未知', '置信度', 'plugin']) assert.ok(output.mock.calls[0].arguments[0].includes(label))
})

test('同一类别的不同错误码、相同工具名与匿名会话不构成重复证据', (t) => {
  const { cwd, record } = sandbox(t)
  record('first', [error('ShellError(ENOENT)', 'Shell:failure#0000000000000000', 'Shell(exit 1)')])
  record('second', [error('ShellError(EACCES)', 'Shell:failure#1111111111111111', 'Shell(exit 1)')])
  record('anon-abc-123456', [error('ShellError(ENOENT)')])
  record('first', [error('EDIT', 'EDIT:failure#0000000000000000')])
  record('second', [error('EDIT', 'EDIT:failure#1111111111111111')])
  assert.equal(buildPatterns('project', cwd).total, 0)
})

test('宿主队列目录不可读时保留脱敏警告', (t) => {
  const { cwd, file } = sandbox(t)
  fs.rmdirSync(path.dirname(file))
  fs.writeFileSync(path.dirname(file), 'private')
  const report = buildPatterns('project', cwd)
  assert.equal(report.total, 0)
  assert.match(report.warnings.join(' '), /unreadable/i)
  assert.doesNotMatch(JSON.stringify(report), /private|nebis-patterns/)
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
