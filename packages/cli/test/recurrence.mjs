import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { buildRecurrence, readRecurrenceSnapshot } from '../src/recurrence.mjs'

const id = 'p-20260910-001'
const at = (days) => new Date(Date.UTC(2026, 8, 10) + days * 86400000).toISOString()
const s1 = (ref = 'PrivateError(ENOENT)') => ({ type: 'S1', name: 'tool_error', refs: [ref] })
const s2 = (ref, category = 'explicit') => ({ type: 'S2', name: 'user_correction', refs: [ref], categories: { [category]: 1 } })
const evidence = [{ session: 'private-seed', step: 1, signal: 'S1' }]

function sandbox(t, scope = 'project') {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'nebis-recurrence-')))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const home = path.join(root, 'home')
  const cwd = path.join(root, 'private-repo')
  const store = path.join(scope === 'project' ? cwd : home, '.nebis')
  for (const dir of [home, path.join(cwd, '.git'), path.join(store, 'queue')]) fs.mkdirSync(dir, { recursive: true })
  const env = { ...process.env, HOME: home, USERPROFILE: home }
  delete env.DSH_PROFILE_DIR
  delete env.NEBIS_REMOTE_DIR
  delete env.NEBIS_TEAM_DIR
  function proposal(fields = {}, bucket = 'merged') {
    const dir = path.join(store, 'proposals', bucket)
    fs.mkdirSync(dir, { recursive: true })
    const data = { id, scope: 'skill', target: 'private-skill', status: bucket, appliedAt: at(0), evidence, ...fields }
    fs.writeFileSync(path.join(dir, `${data.id}.json`), JSON.stringify(data))
  }
  function record(session, day, signals = [s1()], fields = {}) {
    const row = { session, ts: at(day), signals, cwd, project: path.basename(cwd), source: 'plugin', tool: 'private-host', ...fields }
    fs.appendFileSync(path.join(store, 'queue', 'day.jsonl'), JSON.stringify(row) + '\n')
  }
  function run(flags = {}, args = [id], status = 0, now = 10) {
    const script = `
      import { cmdRecurrence } from '${new URL('../src/recurrence.mjs', import.meta.url)}'
      import { setJsonRequested } from '${new URL('../src/cli-core.mjs', import.meta.url)}'
      Date.now = () => Date.parse('${at(now)}')
      const [flags, args] = JSON.parse(process.argv[1])
      setJsonRequested(flags.json)
      cmdRecurrence(flags, args, process.cwd())`
    const input = JSON.stringify([{ scope, json: true, ...flags }, args])
    const result = spawnSync(process.execPath, ['--input-type=module', '-e', script, input], { cwd, env, encoding: 'utf8' })
    assert.equal(result.status, status, result.stderr)
    assert.doesNotMatch(result.stdout + result.stderr, /private|ENOENT|不对|nebis-recurrence-/i)
    return flags.json === false ? result.stdout : JSON.parse(result.stdout)
  }
  return { cwd, home, store, proposal, record, run }
}

test('共用提案历史和队列时独立截取窗口，保留读取警告且不再访问原目录', (t) => {
  const { cwd, home, store, proposal, record, run } = sandbox(t)
  t.mock.method(os, 'homedir', () => home)
  const other = 'p-20260914-002'
  proposal()
  proposal({ id: other, target: 'another', appliedAt: at(4), rolledBackAt: at(6) }, 'rolled_back')
  record('private-seed', -1, [s1('PrivateError(EACCES)')])
  record('later', 1)
  record('private-seed', 2)
  record('later', 5)
  record('end', 6)
  fs.writeFileSync(path.join(store, 'queue', 'bad.jsonl'), 'broken\n')
  const now = Date.parse(at(10))
  const reports = [run(), run({}, [other])]
  assert.equal(reports[1].after.matchedSessions, 1)
  assert.match(reports[1].warnings.join(' '), /unreadable/i)
  assert.deepEqual(buildRecurrence('project', cwd, id, { now }), reports[0])
  const snapshot = readRecurrenceSnapshot('project', cwd)
  for (const dir of ['queue', 'proposals']) fs.renameSync(path.join(store, dir), path.join(store, `${dir}-old`))
  const build = (key) => buildRecurrence('project', cwd, key, { now, ...snapshot })
  assert.deepEqual([build(id), build(other)], reports)
  assert.throws(() => build('p-20260910-099'), /one local merged or rolled-back proposal/)
})

test('仅比较证据所属项目和宿主，重试、跨窗口的旧会话及无关引用不增加复发数', (t) => {
  const { store, proposal, record, run } = sandbox(t)
  proposal()
  record('private-seed', -7)
  record('private-seed', -1)
  record('else', -1, [s1('PrivateError(EACCES)')])
  record('private-seed', 1)
  record('new', 0)
  record('new', 3)
  record('other', 2, [s1('PrivateError(EACCES)')])
  record('agent', 1, undefined, { source: 'agent' })
  record('hook', 1, undefined, { source: 'native-hook' })
  record('tool', 1, undefined, { tool: 'other' })
  record('project', 1, undefined, { project: 'other' })
  record('end', 7)
  const snapshot = () => fs.readdirSync(store, { recursive: true }).map((file) => [file, fs.statSync(path.join(store, file)).mtimeMs])
  const before = snapshot()
  const report = run()
  assert.deepEqual(Object.keys(report).sort(), ['after', 'before', 'fingerprints', 'note', 'proposalId', 'scope', 'status', 'warnings', 'window'])
  assert.equal(report.status, 'observed')
  assert.deepEqual(report.before, { sessions: 2, matchedSessions: 1, rate: 0.5 })
  assert.deepEqual(report.after, report.before)
  assert.equal(report.fingerprints.length, 1)
  assert.equal(report.fingerprints[0].signal, 'S1')
  assert.match(report.fingerprints[0].hash, /^[a-f0-9]{16}$/)
  assert.match(run({ json: false }), /observed/)
  assert.deepEqual(snapshot(), before)
})

test('显式 S2 逐条核实，排除混合反馈中的偏好和未引用的信号种类', (t) => {
  const { proposal, record, run } = sandbox(t, 'user')
  proposal({ evidence: [{ ...evidence[0], signal: 'S2' }] })
  const quote = '不对，private 字段应该用 string'
  const preference = '以后都用 private 字段'
  record('private-seed', -2, [s1(), { ...s2(quote), refs: [quote, preference], categories: { explicit: 1, preference: 1 } }])
  record('same', 2, [s2(quote.replace(' ', '   '))])
  record('different', 3, [s1(), s2(quote.replace('string', 'number'))])
  record('weak', 4, [s2(preference, 'preference')])
  record('collision', 1, [s2(quote)], { cwd: '/another/private-repo' })
  const report = run()
  assert.equal(report.status, 'observed')
  assert.deepEqual(report.fingerprints.map((f) => f.signal), ['S2'])
  assert.equal(report.after.matchedSessions, 1)
  assert.equal(report.after.sessions, 3)
})

test('ZCode 的脱敏引用须完整且类型相符，同一新会话匹配两个指纹只算一次', (t) => {
  const { proposal, record, run } = sandbox(t)
  const host = { source: 'native-hook', tool: 'zcode' }
  const pair = [s1('Bash:failure#1234567890abcdef'), s2('explicit#abcdef1234567890')]
  proposal({ evidence: [...evidence, { ...evidence[0], signal: 'S2' }] })
  record('private-seed', -1, [...pair, s1('Bash'), s1('ERROR'), s1('Bash:failure#123'), s2('explicit#123')], host)
  record('same', 1, pair, host)
  record('other', 2, [s1('Bash:failure#0000000000000000'), s2('explicit#abcdef1234567890', 'preference')], host)
  const result = run()
  assert.equal(result.status, 'observed')
  assert.equal(result.fingerprints.length, 2)
  assert.deepEqual(result.after, { sessions: 2, matchedSessions: 1, rate: 0.5 })
  assert.doesNotMatch(JSON.stringify(result), /1234567890abcdef|abcdef1234567890/)
})

test('无具体指纹、证据过旧、来源不可信或只有合并后证据时保留未知状态', (t) => {
  const { proposal, record, run } = sandbox(t)
  const generic = [s1('line:17'), s1('payload:error'), s1('tool:error'), s1('exit 1'), s1('bash(error)'), s1('tool_error'), s2('不对，重做')]
  proposal({ evidence: [...evidence, { ...evidence[0], signal: 'S2' }] })
  record('private-seed', -1, generic)
  record('private-seed', -1, undefined, { source: 'agent' })
  record('private-seed', -8)
  record('uncited', -1)
  record('private-seed', 1)
  record('after', 2, [...generic, s1()])
  const report = run()
  assert.equal(report.status, 'insufficient-data')
  assert.deepEqual(report.fingerprints, [])
  assert.equal(report.after.rate, null)
  assert.ok(report.warnings.length)
})

test('证据指向多个具体错误或后续只有未知结果时不做归因', (t) => {
  const { proposal, record, run } = sandbox(t)
  proposal()
  record('private-seed', -1)
  record('unknown-result', 1, [], { outcome: 'unknown' })
  assert.equal(run().status, 'insufficient-data')
  record('private-seed', -2, [s1('PrivateError(EACCES)')])
  record('new', 2)
  assert.deepEqual(run().fingerprints, [])
})

test('回滚、后续已撤回的技能替换以及尚未走完的观察期都对称截断', (t) => {
  for (const reason of ['rollback', 'replacement', 'now']) {
    const { proposal, record, run } = sandbox(t)
    if (reason === 'rollback') proposal({ rolledBackAt: at(2) }, 'rolled_back')
    else proposal()
    if (reason === 'replacement') proposal({ id: 'p-20260912-002', appliedAt: at(2), rolledBackAt: at(4) }, 'rolled_back')
    record('early', -3)
    record('private-seed', -1)
    record('eligible', 1, [s1('PrivateError(EACCES)')])
    record('late', 2)
    const report = run({}, [id], 0, reason === 'now' ? 2 : 10)
    assert.equal(report.window.beforeStart, at(-2))
    assert.equal(report.window.afterEnd, at(2))
    assert.equal(report.before.sessions, 1)
    assert.deepEqual(report.after, { sessions: 1, matchedSessions: 0, rate: 0 })
    assert.equal(report.status, 'not-observed')
    assert.ok(report.warnings.length)
  }
})

test('记忆替换时间限制归因，缺少合并时间或回滚时间时不猜测', (t) => {
  const { store, proposal, record, run } = sandbox(t)
  proposal({ scope: 'memory', memoryId: 'm-1' })
  fs.writeFileSync(path.join(store, 'memory.jsonl'), JSON.stringify({ id: 'm-1', status: 'superseded', supersededAt: at(2) }))
  record('private-seed', -1)
  record('late', 3)
  assert.equal(run().window.afterEnd, at(2))
  assert.equal(run().status, 'insufficient-data')
  proposal({ appliedAt: null, ts: at(0) })
  assert.equal(run().status, 'insufficient-data')
  proposal({ id: 'p-20260911-002', target: 'other' }, 'rolled_back')
  assert.equal(run({}, ['p-20260911-002']).status, 'insufficient-data')
})

test('无后续观测、损坏队列和超出留存期有明确限制，拒绝错误参数', (t) => {
  const { store, proposal, record, run } = sandbox(t)
  proposal()
  record('private-seed', -1, [s1('bash(exit 7)')], { source: 'native-hook' })
  const empty = run({ days: '2' })
  assert.equal(empty.fingerprints.length, 1)
  assert.equal(empty.after.rate, null)
  assert.equal(empty.status, 'insufficient-data')
  fs.writeFileSync(path.join(store, 'queue', 'private.jsonl'), 'private\n')
  record('later', 1, [s1('bash(exit 2)')], { source: 'native-hook' })
  const stale = run({}, [id], 0, 120)
  assert.equal(stale.status, 'insufficient-data')
  assert.match(stale.warnings.join(' '), /retention/i)
  assert.match(stale.warnings.join(' '), /unreadable/i)
  fs.writeFileSync(path.join(store, 'queue', 'private.jsonl'), 'null\n')
  assert.equal(run().status, 'insufficient-data')
  for (const [flags, args] of [[{}, []], [{}, ['../bad']], [{}, [id, id]], [{}, ['p-20260910-099']], [{ days: '0' }], [{ days: '1.5' }], [{ days: '3651' }], [{ scope: 'team' }]]) {
    assert.equal(run(flags, args, 2).code, 2)
  }
})
