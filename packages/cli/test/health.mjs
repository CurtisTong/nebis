import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { buildHealth } from '../dist/health.js'

const at = (days) => new Date(Date.UTC(2026, 10, 1) - days * 86400000).toISOString()
const failure = { type: 'S1', refs: ['private-error'] }
const correction = { type: 'S2', categories: { explicit: 2 }, refs: ['不对，重做'] }

function sandbox(t, scope = 'project') {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'nebis-health-')))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const home = path.join(root, 'home')
  const cwd = path.join(root, 'private-repo')
  const store = path.join(scope === 'project' ? cwd : home, '.nebis')
  for (const dir of [home, path.join(cwd, '.git'), path.join(store, 'queue')]) fs.mkdirSync(dir, { recursive: true })
  const env = { ...process.env, HOME: home, USERPROFILE: home }
  delete env.DSH_PROFILE_DIR
  delete env.NEBIS_REMOTE_DIR
  delete env.NEBIS_TEAM_DIR
  function skill(name, body = `---\nname: ${name}\ndescription: private-description\n---\nprivate-body`) {
    const dir = path.join(store, 'skills', name)
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(path.join(dir, 'SKILL.md'), body)
    return createHash('sha256').update(body).digest('hex').slice(0, 12)
  }
  const append = (file, row) => fs.appendFileSync(path.join(store, file), JSON.stringify(row) + '\n')
  function host(session, skills, signals = [], extra = {}) {
    append('queue/day.jsonl', { session, signals, ts: at(1), source: 'plugin', tool: 'private-tool',
      project: path.basename(cwd), cwd, artifacts: { skills_used: skills }, ...extra })
  }
  function usage(name, session, extra = {}) {
    append('usage.jsonl', { ts: at(1), kind: 'skill', scope, session, name, ...extra })
  }
  function run(flags = {}, args = [], status = 0) {
    const script = `
      import { cmdHealth } from '${new URL('../dist/health.js', import.meta.url)}'
      import { setJsonRequested } from '${new URL('../dist/cli-core.js', import.meta.url)}'
      Date.now = () => Date.parse('${at(0)}')
      const [flags, args] = JSON.parse(process.argv[1])
      setJsonRequested(flags.json)
      cmdHealth(flags, args, process.cwd())`
    const input = JSON.stringify([{ json: true, scope, ...flags }, args])
    const result = spawnSync(process.execPath, ['--input-type=module', '-e', script, input], { cwd, env, encoding: 'utf8' })
    assert.equal(result.status, status, result.stderr)
    assert.doesNotMatch(result.stdout + result.stderr, /private|重做|nebis-health-|SKILL\.md|\.jsonl/)
    return flags.json === false ? result.stdout : JSON.parse(result.stdout)
  }
  return { cwd, home, store, skill, append, host, usage, run }
}

test('跨轮关联，宿主和 usage 的重复读取只计一次，优先复查多个不同会话中的信号', (t) => {
  const { cwd, home, store, skill, host, usage, run } = sandbox(t)
  t.mock.method(os, 'homedir', () => home)
  skill('demo')
  skill('other')
  host('private-a', ['demo', 'demo', 'private-external'], [], { ts: at(3) })
  host('private-a', [], [failure, failure, correction])
  usage('demo', 'private-a', { ts: at(2) })
  host('private-b', [], [failure], { source: 'native-hook' })
  usage('demo', 'private-b')
  usage('demo', 'private-b')
  host('private-c', ['demo', 'other'], [{ type: 'S2', categories: { preference: 1 } }])
  host('private-d', ['other'], [failure, correction])
  const snapshot = () => fs.readdirSync(store, { recursive: true }).map((file) => [file, fs.statSync(path.join(store, file)).mtimeMs])
  const before = snapshot()
  const report = run({ scope: undefined })
  assert.deepEqual(buildHealth('project', cwd, { now: Date.parse(at(0)) }), report)
  assert.deepEqual(Object.keys(report).sort(), ['excluded', 'feedback', 'note', 'scope', 'skills', 'warnings', 'window'])
  assert.equal(report.scope, 'project')
  assert.deepEqual(report.window, { days: 30, start: at(30), end: at(0) })
  const [demo, other] = report.skills
  assert.deepEqual(demo, { name: 'demo', sessions: 3, flaggedSessions: 2, failedSessions: 2, failureRate: 0.6667,
    correctedSessions: 1, correctionRate: 0.3333, lastReadAt: at(1), status: 'observed', priority: 'review', reasons: demo.reasons,
    itemId: 'health:project:demo',
    review: { action: 'improve', command: 'nebis improve --skill demo --draft --scope project', trace: 'nebis trace demo --scope project' } })
  assert.ok(demo.reasons.length)
  assert.equal(other.priority, 'monitor')
  assert.equal(other.correctedSessions, 1)
  assert.match(report.note, /caus/i)
  assert.deepEqual(report.feedback.counts, { adoption: 1, rejection: 0, correction: 0, failure: 2 })
  assert.ok(report.feedback.items.some((item) => item.itemId === 'health:project:demo' && item.kind === 'failure' && item.status === 'open'))
  assert.ok(report.feedback.items.some((item) => item.itemId === 'health:project:other' && item.kind === 'failure' && item.status === 'observed'))
  assert.ok(report.feedback.items.some((item) => item.itemId === 'adoption:project:skill:demo' && item.kind === 'adoption' && item.evidence.count === 3))
  assert.match(run({ json: false }), /review.*demo.*S1.*66\.67%.*explicit S2.*33\.33%/i)
  assert.deepEqual(snapshot(), before)
})

test('同名项目和不同工具分别去重，裸会话 ID 与来源冲突都不能猜', (t) => {
  const { skill, host, usage, run } = sandbox(t, 'user')
  skill('direct')
  skill('indirect')
  host('private-same', ['direct'], [failure])
  host('private-same', ['direct'], [], { cwd: '/other/private-repo/sub' })
  host('private-same', ['direct'], [correction], { tool: 'private-other' })
  usage('indirect', 'private-same')
  host('private-conflict', ['direct'], [])
  host('private-conflict', [], [failure], { source: 'native-hook' })
  usage('indirect', 'private-conflict')
  const report = run()
  const direct = report.skills.find((row) => row.name === 'direct')
  assert.equal(direct.sessions, 3)
  assert.equal(direct.failedSessions, 1)
  assert.equal(direct.correctedSessions, 1)
  assert.equal(report.skills.find((row) => row.name === 'indirect').sessions, 0)
  assert.ok(report.warnings.length)
})

test('区分窗口外、长期无读取记录、缺证和未能匹配的 usage，拒绝不可信或缺字段的记录', (t) => {
  const { skill, host, usage, run } = sandbox(t)
  for (const name of ['recent', 'old', 'gap', 'alone', 'boundary']) skill(name)
  host('private-recent', ['recent'], [failure], { ts: at(8) })
  host('private-recent', [], [failure])
  usage('old', 'private-old', { ts: at(40) })
  usage('alone', 'private-alone')
  host('private-yes', ['boundary'], [], { ts: at(7) })
  for (const extra of [{ source: 'agent' }, { kind: 'fixture' }, { project: 'foreign' }, { tool: 'unknown' },
    { signals: null }, { session: '' }, { ts: at(-1) }, { ts: 'bad' }]) host('private-no', ['gap'], [failure], extra)
  for (const extra of [{ scope: 'user' }, { scope: null }, { kind: 'memory' }, { session: null }, { ts: at(-1) }]) usage('gap', 'private-yes', extra)
  const report = run({ days: '7' })
  const byName = Object.fromEntries(report.skills.map((row) => [row.name, row]))
  assert.equal(byName.boundary.sessions, 1)
  assert.equal(byName.recent.status, 'outside-window')
  assert.equal(byName.recent.lastReadAt, at(8))
  assert.equal(byName.old.status, 'stale')
  assert.equal(byName.old.lastReadAt, at(40))
  assert.equal(byName.gap.lastReadAt, null)
  assert.equal(byName.alone.lastReadAt, at(1))
  for (const name of ['gap', 'alone']) {
    assert.equal(byName[name].status, 'insufficient-data')
    assert.equal(byName[name].failureRate, null)
    assert.equal(byName[name].correctionRate, null)
  }
  assert.ok(report.excluded > 0)
  assert.doesNotMatch(run({ json: false }), /unused|never used/i)
})

test('只纳入有效技能，按最近一次写入分隔版本，跨版本的信号不串联', (t) => {
  const { skill, append, host, run } = sandbox(t)
  const after = skill('demo')
  skill('nebis-memory')
  skill('nebis-index')
  skill('private-invalid', 'private-invalid')
  append('ledger.jsonl', { scope: 'project', event: 'skill:write', ts: at(2), skill: 'demo', before: 'abcdef012345', after })
  host('private-old', ['demo'], [failure], { ts: at(3) })
  host('private-cross', [], [failure], { ts: at(4) })
  host('private-cross', ['demo'])
  const report = run()
  assert.equal(report.skills.length, 1)
  assert.equal(report.skills[0].sessions, 1)
  assert.equal(report.skills[0].failedSessions, 0)
  assert.ok(report.warnings.length)
})

test('读取异常和损坏数据不泄露细节，仍可分析其他日期的宿主记录', (t) => {
  const { store, skill, host, run } = sandbox(t)
  skill('demo')
  host('private-yes', ['demo'])
  fs.mkdirSync(path.join(store, 'usage.jsonl'))
  fs.writeFileSync(path.join(store, 'queue', 'private.jsonl'), 'private-invalid\n')
  const report = run()
  assert.equal(report.skills[0].sessions, 1)
  assert.ok(report.warnings.length >= 2)
  assert.match(run({ json: false }), /unreadable/i)
})

test('账本与正文不一致时不把旧版会话归入当前版', (t) => {
  const { skill, append, host, run } = sandbox(t)
  skill('demo')
  append('ledger.jsonl', { scope: 'project', event: 'skill:write', ts: at(3), skill: 'demo', after: 'abcdef012345' })
  host('private-a', ['demo'], [failure])
  host('private-b', ['demo'], [correction])
  const report = run()
  assert.equal(report.skills[0].status, 'insufficient-data')
  assert.equal(report.skills[0].sessions, 0)
  assert.match(report.warnings.join(' '), /version/i)
})

test('读取权限不足时保留已知日期，不据此判断长期无记录', (t) => {
  const { skill, store, usage, run } = sandbox(t)
  skill('demo')
  usage('demo', 'private-a', { ts: at(40) })
  const queue = path.join(store, 'queue')
  fs.chmodSync(queue, 0)
  try {
    if (process.getuid?.() === 0 || process.platform === 'win32') return t.skip('当前环境无法通过目录权限模拟拒绝读取')
    const report = run()
    assert.equal(report.skills[0].lastReadAt, at(40))
    assert.equal(report.skills[0].status, 'insufficient-data')
    assert.match(report.warnings.join(' '), /unreadable/i)
  } finally {
    fs.chmodSync(queue, 0o700)
  }
})

test('拒绝额外参数、非法作用域与无效天数，空库不写入', (t) => {
  const { run, store } = sandbox(t)
  assert.deepEqual(run().skills, [])
  assert.deepEqual(fs.readdirSync(store), ['queue'])
  for (const flags of [{ days: '0' }, { days: '1.5' }, { days: '3651' }, { scope: 'team' }]) assert.equal(run(flags, [], 2).code, 2)
  assert.equal(run({}, ['private-arg'], 2).code, 2)
})
