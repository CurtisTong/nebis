import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { sha256 } from '../dist/util.js'
import { buildImprove } from '../dist/improve.js'

const at = (days) => new Date(Date.UTC(2026, 10, 1) - days * 86400000).toISOString()
const now = Date.parse(at(0))
const failure = { type: 'S1', refs: ['private-output ENOENT'] }
const correction = { type: 'S2', categories: { explicit: 1 }, refs: ['不对，检查表格列名 private-detail'] }

function sandbox(t, scope = 'project') {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'nebis-improve-')))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const cwd = path.join(root, 'private-project')
  const home = path.join(root, 'home')
  const store = path.join(scope === 'project' ? cwd : home, '.nebis')
  for (const dir of [home, path.join(cwd, '.git'), path.join(store, 'queue')]) fs.mkdirSync(dir, { recursive: true })
  const env = { ...process.env, HOME: home, USERPROFILE: home }
  delete env.DSH_PROFILE_DIR
  delete env.NEBIS_REMOTE_DIR
  delete env.NEBIS_TEAM_DIR
  t.mock.method(os, 'homedir', () => home)
  const body = '---\nname: demo\ndescription: private-description ENOENT\n---\nprivate-body\nCheck ENOENT here.\n校验表格列名。\n'
  const version = sha256(body).slice(0, 12)
  fs.mkdirSync(path.join(store, 'skills', 'demo'), { recursive: true })
  fs.writeFileSync(path.join(store, 'skills', 'demo', 'SKILL.md'), body)
  const append = (file, row) => fs.appendFileSync(path.join(store, file), JSON.stringify(row) + '\n')
  const host = { tool: 'private-tool', source: 'native-hook' }
  const read = (session, extra) => append('usage.jsonl', { ...host, ts: at(2), scope, kind: 'skill', name: 'demo',
    session, version, projectHash: sha256(cwd).slice(0, 24), ...extra })
  const event = (session, extra) => append('queue/day.jsonl', { ...host, ts: at(1), session, cwd,
    project: path.basename(cwd), signals: [failure], artifacts: { skills_used: ['demo'] }, ...extra })
  const report = (opts) => buildImprove(scope, cwd, { now, ...opts })
  function run(flags = {}, args = [], status = 0) {
    const script = `import { cmdImprove } from '${new URL('../dist/improve.js', import.meta.url)}'
      import { setJsonRequested } from '${new URL('../dist/cli-core.js', import.meta.url)}'
      Date.now = () => ${now}
      const [flags, args] = JSON.parse(process.argv[1])
      setJsonRequested(flags.json)
      cmdImprove(flags, args, process.cwd())`
    const input = JSON.stringify([{ scope, json: true, ...flags }, args])
    const result = spawnSync(process.execPath, ['--input-type=module', '-e', script, input], { cwd, env, encoding: 'utf8' })
    assert.equal(result.status, status, result.stderr)
    assert.doesNotMatch(result.stdout + result.stderr, /private|ENOENT|表格列名|nebis-improve-/)
    return flags.json === false ? result.stdout : JSON.parse(result.stdout)
  }
  return { store, version, read, event, report, run }
}

test('当前版本的跨会话重复指纹才生成建议，只输出候选行和验收要点，磁盘保持不变', (t) => {
  const { store, version, read, event, report, run } = sandbox(t)
  for (const id of ['private-a', 'private-b']) {
    read(id)
    event(id, { signals: [failure, failure, correction, { type: 'S1', refs: ['private:failure#0123456789abcdef'] }] })
    event(id)
  }
  const snapshot = () => fs.readdirSync(store, { recursive: true }).map((p) => [p, fs.statSync(path.join(store, p)).mtimeMs])
  const before = snapshot()
  const result = run({}, ['demo'])
  assert.deepEqual(result, report())
  assert.deepEqual(result.window, { days: 30, start: at(30), end: at(0) })
  assert.match(result.note, /caus/i)
  assert.equal(result.suggestions.length, 3)
  for (const s of result.suggestions) {
    assert.equal(s.skill, 'demo')
    assert.equal(s.version, version)
    assert.equal(s.sessions, 2)
    assert.match(s.fingerprint, /^[a-f0-9]{16}$/)
    assert.ok(s.draft && s.checks.length >= 2)
    assert.equal(s.itemId, `improve:project:demo@${version}:${s.signal}:${s.fingerprint}`)
    assert.equal(s.feedbackKind, s.signal === 'S2' ? 'correction' : 'failure')
    assert.equal(s.healthItemId, 'health:project:demo')
    assert.equal(s.review.action, 'review-draft')
    assert.equal(s.review.command, 'nebis improve --skill demo --draft --scope project')
    assert.equal(s.review.trace, 'nebis trace demo --scope project')
    assert.equal(s.review.health, 'health:project:demo')
  }
  assert.deepEqual(result.suggestions.find((s) => s.signal === 'S2').lines, [7])
  assert.deepEqual(result.suggestions.find((s) => s.signal === 'S1' && s.lines.length).lines, [6])
  assert.match(result.suggestions.find((s) => !s.lines.length).draft, /locat|match/i)
  assert.match(run({ json: false }), /demo.*S1/)
  assert.deepEqual(run({}, ['other']).suggestions, [])
  assert.deepEqual(snapshot(), before)
})

test('同一会话、读取前或同刻的信号、重试、跨版本和无来源记录不能凑足证据', (t) => {
  const { read, event, report } = sandbox(t)
  read('one'); read('one'); event('one'); event('one')
  event('artifact-only')
  read('prior'); event('prior', { ts: at(3) }); event('prior')
  read('equal'); event('equal', { ts: at(2) })
  read('changed'); read('changed', { version: '123456abcdef', ts: at(1.5) }); event('changed')
  for (const [i, extra] of [{ version: undefined }, { version: '123456abcdef' }, { scope: 'user' }, { source: undefined },
    { tool: 'other' }, { projectHash: 'other' }, { ts: at(31) }, { kind: 'memory' }].entries()) {
    read(`read-${i}`, extra); event(`read-${i}`)
  }
  for (const [i, extra] of [{ source: undefined }, { source: 'agent' }, { kind: 'fixture' }, { scope: 'user' },
    { ts: at(-1) }, { signals: [{ type: 'S1', refs: ['EACCES'] }] }, { project: 'other' }].entries()) {
    read(`host-${i}`); event(`host-${i}`, extra)
  }
  for (const id of [undefined, '', 'unknown', 'anon-abc-123456']) { read(id); event(id) }
  const result = report()
  assert.deepEqual(result.suggestions, [])
  assert.ok(result.warnings.length)
})

test('用户库按项目摘要隔离，忽略通用失败、偏好和无指纹纠错，按窗口过滤', (t) => {
  const { read, event, report } = sandbox(t, 'user')
  for (const id of ['one', 'two']) {
    read(id)
    event(id, { signals: [{ type: 'S1', refs: ['tool(exit 1)'] }, { type: 'S2', categories: { preference: 1 }, refs: correction.refs },
      { type: 'S2', categories: { explicit: 1 }, refs: ['不对'] }] })
  }
  event('one'); event('two', { cwd: '/other/private-project' })
  assert.deepEqual(report().suggestions, [])
  read('three'); event('three')
  assert.equal(report().suggestions.length, 1)
  assert.deepEqual(report({ days: 1 }).suggestions, [])
})

test('指定技能草稿绑定版本、行号和证据，给出前后验证与回归计划，拒绝自动应用', (t) => {
  const { store, read, event, run, version } = sandbox(t)
  for (const id of ['private-a', 'private-b']) {
    read(id)
    event(id, { signals: [failure, correction, { type: 'S1', refs: ['ShellError(ERR_INVALID_ARG_TYPE)', 'ShellError(TS2345)'] }] })
  }
  const flags = { skill: 'demo', draft: true }
  const before = fs.readdirSync(store, { recursive: true })
  const result = run(flags)
  assert.equal(result.suggestions.length, 4)
  for (const s of result.suggestions) {
    assert.equal(s.version, version)
    assert.equal(s.evidence.source, 'native-hook')
    assert.equal(s.evidence.firstSeen, at(1))
    assert.equal(s.evidence.lastSeen, at(1))
    assert.equal(s.sessions, 2)
    assert.ok(s.validation.before.includes(version))
    assert.ok(s.validation.after && s.validation.regression && s.validation.status === 'not-run')
  }
  assert.equal(new Set(result.suggestions.map((s) => s.draft)).size, 4)
  assert.deepEqual(result.suggestions.find((s) => s.signal === 'S2').lines, [7])
  assert.deepEqual(run({ skill: 'other', draft: true }).suggestions, [])
  const zh = run({ ...flags, locale: 'zh', json: false })
  for (const label of ['改进草稿', '第 6 行', '修改前', '修改后', '回归', '未执行']) assert.ok(zh.includes(label), zh)
  for (const extra of [{ apply: true }, { write: true }, { rollback: true }, { skill: '../private' }, { skill: '' }]) run({ ...flags, ...extra }, [], 2)
  run(flags, ['other'], 2)
  assert.deepEqual(fs.readdirSync(store, { recursive: true }), before)
})

test('空证据、损坏日志和非法参数均安全处理', (t) => {
  const { run, store } = sandbox(t)
  assert.deepEqual(run().suggestions, [])
  fs.writeFileSync(path.join(store, 'queue', 'private.jsonl'), 'private-garbage\n')
  assert.match(run().warnings.join(' '), /unreadable|incomplete/i)
  for (const flags of [{ days: '0' }, { days: '1.5' }, { scope: 'team' }, { write: true }, { rollback: true }]) run(flags, [], 2)
  run({}, ['one', 'two'], 2)
  run({}, ['../private'], 2)
})
