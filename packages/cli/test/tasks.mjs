import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { appendExposure, exposureKey, projectDigest } from '../src/exposure.mjs'
import { appendQueue, appendUsage, layout } from '../src/store.mjs'
import { buildTasks } from '../src/tasks.mjs'

const now = Date.parse('2026-12-13T12:00:00Z')
const iso = (delta = 0) => new Date(now + delta).toISOString()
const billing = { provider: 'private-provider', model: 'private-model', input: 5, cacheRead: 3, cacheWrite: 2, output: 1 }
const item = { knowledgeId: 'skill:private-skill@123456789abc', bytes: 8, estimatedTokens: 2 }
const row = (fields = {}) => ({
  project: 'private-repo', tool: 'zcode', session: 'private-session', source: 'native-hook',
  ts: iso(), signals: [], outcome: 'success', ...fields,
})

function sandbox(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'nebis-tasks-')))
  const cwd = path.join(root, 'private-repo')
  const home = path.join(root, 'private-home')
  for (const dir of [cwd, home]) fs.mkdirSync(path.join(dir, '.nebis'), { recursive: true })
  for (const key of ['HOME', 'USERPROFILE', 'DSH_PROFILE_DIR', 'NEBIS_TEAM_DIR']) {
    const before = process.env[key]
    t.after(() => { if (before === undefined) delete process.env[key]; else process.env[key] = before })
    if (key === 'HOME' || key === 'USERPROFILE') process.env[key] = home
    else delete process.env[key]
  }
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  return { cwd, root }
}

test('按任务合并重试和累计快照，执行成功与明确验收分别统计', (t) => {
  const { cwd } = sandbox(t)
  const failed = row({ ts: iso(-10), outcome: 'failed', accepted: true, tokens: { in: 3, out: 1 },
    signals: [{ type: 'S1', count: 4, refs: ['private-log'] }, { type: 'S2', categories: { explicit: 2 } }] })
  const rows = [failed, failed, row({ ts: iso(-1), accepted: false, humanMinutes: 0, tokens: { in: 6, out: 2 } }),
    row({ tokens: { in: 0, out: 0 } }), row({ session: 'private-b', signals: [{ type: 'S2', categories: { preference: 1 } }] }),
    row({ session: 'private-c', tool: 'opencode', source: 'plugin', outcome: 'aborted', accepted: true })]
  const report = buildTasks('project', cwd, { now, rows })
  const { summary, tasks, tools } = report
  assert.equal(summary.tasks, 3)
  assert.equal(summary.failedTasks, 1)
  assert.equal(summary.correctedTasks, 1)
  assert.equal(summary.tokenTasks, 1)
  assert.equal(summary.reportedTokens, 8)
  assert.equal(summary.humanMinutesTasks, 1)
  assert.equal(summary.humanMinutes, 0)
  assert.deepEqual(summary.outcomes, { success: 2, partial: 0, failed: 0, aborted: 1, unknown: 0 })
  assert.deepEqual(summary.acceptance, { known: 2, accepted: 1, rejected: 1, unknown: 1, coverage: 0.6667, rate: 0.5 })
  assert.equal(tools.find((group) => group.tool === 'zcode').acceptance.rate, 0)
  assert.equal(tasks.find((task) => task.failed).accepted, false)
  assert.equal(tasks.find((task) => task.accepted === null).tokens, null)
  assert.deepEqual(buildTasks('project', cwd, { now, rows: rows.reverse() }), report)
  assert.doesNotMatch(JSON.stringify(report), /private-|nebis-tasks-/)
})

test('请求分项计入缓存，同请求去重，冲突与累计混用不能假装精确', (t) => {
  const { cwd } = sandbox(t)
  const first = row({ requestId: 'private-1', billing })
  const second = row({ billing: { ...billing, requestId: 'private-2' } })
  const rows = [first, { ...first, ts: iso(-5) }, second, row({ session: 'other' })]
  const report = buildTasks('project', cwd, { rows, now, model: billing.model })
  assert.equal(report.summary.tasks, 1)
  assert.equal(report.summary.reportedTokens, 22)
  assert.doesNotMatch(JSON.stringify(report), /private-/)
  for (const extra of [row({ billing }), { ...first, billing: { ...billing, input: 70 } }]) {
    const ambiguous = buildTasks('project', cwd, { now, rows: [first, extra] })
    assert.equal(ambiguous.summary.reportedTokens, null)
    assert.ok(ambiguous.warnings.length)
  }
  const zero = row({ billing: { ...billing, input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } })
  assert.equal(buildTasks('project', cwd, { now, rows: [zero] }).summary.reportedTokens, 0)
  const turn = row({ source: 'plugin', tool: 'opencode', tokens: { in: 1, out: 2 } })
  assert.equal(buildTasks('project', cwd, { now, rows: [turn, turn, { ...turn, ts: iso(-1) }] }).summary.reportedTokens, 3)
  const billed = { ...turn, billing }
  assert.equal(buildTasks('project', cwd, { now, rows: [billed, billed, { ...billed, ts: iso(-1) }] }).summary.reportedTokens, 22)
})

test('同时刻的矛盾结论留空，缺来源与跨模型的误归因被排除', (t) => {
  const { cwd } = sandbox(t)
  const rows = [row({ accepted: true, humanMinutes: 1 }), row({ accepted: false, outcome: 'aborted', humanMinutes: 2 }),
    row({ session: 'private-other' }), row({ session: 'private-other', source: 'plugin' })]
  const report = buildTasks('project', cwd, { now, rows })
  assert.equal(report.tasks.length, 1)
  assert.equal(report.tasks[0].accepted, null)
  assert.equal(report.tasks[0].humanMinutes, null)
  assert.equal(report.tasks[0].outcome, 'unknown')
  assert.deepEqual(report, buildTasks('project', cwd, { now, rows: rows.reverse() }))
  const mixed = [row({ billing }), row({ billing: { ...billing, model: 'other' } })]
  assert.equal(buildTasks('project', cwd, { now, rows: mixed, model: billing.model }).tasks.length, 0)
})

test('用户库同名项目和跨工具会话隔离，重复曝光、读取只计一次，过滤前判定歧义', (t) => {
  const { cwd, root } = sandbox(t)
  const other = path.join(root, 'other', 'private-repo')
  fs.mkdirSync(path.join(other, '.git'), { recursive: true })
  const rows = [row({ cwd }), row({ cwd: other }), row({ cwd, tool: 'claude-code' })]
  const read = { kind: 'skill', name: 'private-skill', scope: 'user', projectHash: projectDigest(cwd),
    session: 'private-session', version: '123456789abc', ts: iso(-1) }
  for (const change of [{}, { projectHash: undefined, tool: 'zcode' }, { ts: iso(1), tool: 'zcode' },
    { tool: 'zcode', source: 'agent' }, { tool: 'zcode', scope: 'project' }, { ts: iso(-8 * 86400000), tool: 'zcode' }]) {
    appendUsage('user', { ...read, ...change }, { cwd })
  }
  for (let i = 0; i < 2; i++) {
    appendExposure('user', cwd, exposureKey('zcode', read.session, cwd), [item], now - 2)
    appendUsage('user', { ...read, projectHash: projectDigest(other), tool: 'zcode' }, { cwd })
  }
  const { summary, tasks } = buildTasks('user', cwd, { rows, now, tool: 'zcode' })
  assert.equal(summary.tasks, 2)
  assert.equal(summary.exposedTasks, 1)
  assert.equal(summary.usedTasks, 1)
  assert.equal(tasks.filter((task) => task.exposed && task.used).length, 0)
  assert.equal(new Set(tasks.map((task) => task.id)).size, 2)
  assert.doesNotMatch(JSON.stringify(tasks), /private-|nebis-tasks-/)
})

test('排除越界、匿名、夹具、自报和项目不符记录，空窗口不推断成本和验收率', (t) => {
  const { cwd } = sandbox(t)
  const rows = [null, ...[{ ts: iso(1) }, { ts: iso(-7 * 86400000 - 1) }, { ts: 'private' }, { source: 'agent' },
    { scope: 'user' }, { project: 'other' }, { session: 'unknown' }, { session: 'anon-private' },
    { kind: 'fixture' }, { signals: null }, { tool: '/private-path' }].map(row)]
  const { summary, tasks } = buildTasks('project', cwd, { rows, now })
  assert.deepEqual(tasks, [])
  assert.equal(summary.acceptance.coverage, null)
  assert.equal(summary.acceptance.rate, null)
  assert.equal(summary.reportedTokens, null)
  assert.equal(summary.humanMinutes, null)
  const edge = row({ ts: iso(-7 * 86400000), accepted: 'false', outcome: 'private-outcome' })
  const task = buildTasks('project', cwd, { rows: [edge], now }).tasks[0]
  assert.equal(task.accepted, null)
  assert.equal(task.outcome, 'unknown')
  assert.equal(task.exposed, null)
  assert.equal(task.used, null)
})

test('只读命令读取隔离队列，损坏日志和非法参数不回显内容或路径', (t) => {
  const { cwd, root } = sandbox(t)
  const paths = layout('project', { cwd })
  appendQueue('project', row({ ts: new Date().toISOString(), billing, accepted: false }), { cwd })
  fs.writeFileSync(path.join(paths.queue, 'private-file.jsonl'), 'private-text\n')
  const script = `
    import { cmdTasks } from '${new URL('../src/tasks.mjs', import.meta.url)}'
    import { setJsonRequested } from '${new URL('../src/cli-core.mjs', import.meta.url)}'
    const [flags, args] = JSON.parse(process.argv[1])
    setJsonRequested(flags.json)
    cmdTasks(flags, args, process.cwd())`
  function run(flags, status = 0, args = []) {
    const before = fs.readdirSync(root, { recursive: true }).map((name) => [name, fs.statSync(path.join(root, name)).mtimeMs])
    const result = spawnSync(process.execPath, ['--input-type=module', '-e', script, JSON.stringify([flags, args])], { cwd, encoding: 'utf8' })
    assert.equal(result.status, status, result.stderr)
    assert.doesNotMatch(result.stdout + result.stderr, /private-|nebis-tasks-/)
    assert.deepEqual(fs.readdirSync(root, { recursive: true }).map((name) => [name, fs.statSync(path.join(root, name)).mtimeMs]), before)
    return flags.json ? JSON.parse(result.stdout) : result.stdout
  }
  const report = run({ json: true, tool: 'zcode', model: billing.model })
  assert.equal(report.window.days, 7)
  assert.equal(report.summary.acceptance.rejected, 1)
  assert.ok(report.warnings.length)
  assert.match(run({}), /acceptance/i)
  for (const bad of [{ write: true }, { days: 'private-days' }, { scope: 'private-scope' }, { tool: '../private-tool' }, { model: '' }]) {
    assert.equal(run({ ...bad, json: true }, 2).code, 2)
  }
  run({ json: true }, 2, ['private-arg'])
})
