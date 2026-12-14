import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

const bin = fileURLToPath(new URL('../bin/nebis.mjs', import.meta.url))

function sandbox(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'nebis-efficiency-')))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const home = path.join(root, 'home')
  const cwd = path.join(root, "repo's & tests")
  const team = path.join(root, 'team')
  const sub = path.join(cwd, 'src')
  for (const dir of [home, sub]) fs.mkdirSync(dir, { recursive: true })
  const env = { ...process.env, HOME: home, USERPROFILE: home }
  delete env.DSH_PROFILE_DIR
  delete env.NEBIS_TEAM_DIR
  function run(args, { input, status = 0, at = sub, json = true } = {}) {
    const result = spawnSync(process.execPath, [bin, ...args, ...(json ? ['--json'] : [])], {
      cwd: at, env, encoding: 'utf8', input: JSON.stringify(input),
    })
    assert.equal(result.status, status, `${args.join(' ')} ${result.stderr}`)
    return json ? JSON.parse(result.stdout) : result.stdout
  }
  const project = path.join(cwd, '.nebis')
  const user = path.join(home, '.nebis')
  run(['init'], { at: cwd })
  run(['init', '--scope', 'user'])
  function skill(store, name, description, tier = 'domain') {
    const dir = path.join(store, 'skills', name)
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(path.join(dir, 'SKILL.md'), `---\nname: ${name}\ndescription: ${description}\ntier: ${tier}\n---\nPRIVATE_BODY\n`)
  }
  function memory(store, id, claim, fields = {}) {
    fs.appendFileSync(path.join(store, 'memory.jsonl'), JSON.stringify({ id, status: 'merged', claim, ...fields }) + '\n')
  }
  return { cwd, home, project, user, team, env, run, skill, memory }
}

test('任务召回只返回相关且生效的记忆和技能，不产生读取记录', (t) => {
  const { cwd, project, user, team, env, run, skill, memory } = sandbox(t)
  skill(project, 'orders', '订单导出需要分页')
  skill(user, 'orders', 'shadowsecret')
  skill(team, 'order-history', '订单导出的性能回归', 'case')
  fs.writeFileSync(path.join(team, 'nebis-team.json'), JSON.stringify({ schema: 1, id: 'test', name: 'Test' }))
  env.NEBIS_TEAM_DIR = team
  memory(project, 'm-1', '订单导出使用分页。', { tags: ['invoice'] })
  memory(user, 'm-2', '订单导出使用分页。')
  memory(user, 'm-3', '订单导出在另一仓库使用 CSV', { project: `${cwd}-other` })
  memory(user, 'm-4', '订单导出必须脱敏', { project: cwd })
  memory(project, 'm-5', '订单导出旧版本', { validUntil: '2000-01-01' })
  memory(project, 'm-6', '订单导出草稿', { status: 'rolled_back' })
  memory(project, 'm-7', '订单导出测试', { kind: 'fixture' })
  memory(project, 'm-8', '订单导出未来规则', { validFrom: '2999-01-01' })
  const found = run(['recall', '修复订单导出的性能问题', '--limit', '8'])
  assert.deepEqual(found.hits.map((h) => h.id).sort(), ['m-1', 'm-4', 'order-history', 'orders'])
  assert.equal(found.hits.find((h) => h.id === 'order-history').tier, 'case')
  assert.equal(found.hits.find((h) => h.id === 'm-1').scope, 'project')
  assert.equal(found.hits.find((h) => h.id === 'orders').file, path.join(project, 'skills/orders/SKILL.md'))
  assert(!JSON.stringify(found).includes('PRIVATE_BODY'))
  assert.equal(run(['recall', '订单导出']).hits.length, 3)
  assert.equal(run(['recall', 'INVOICE', '--limit', '1']).hits[0].id, 'm-1')
  assert.equal(run(['recall', 'shadowsecret']).hits.length, 0)
  assert.equal(run(['recall', 'shadowsecret', '--scope', 'user']).hits[0].scope, 'user')
  assert.equal(run(['recall', '订单导出', '--scope', 'project']).hits.length, 2)
  assert.deepEqual(run(['recall', 'no-such-topic']).hits, [])
  for (const root of [project, user]) assert(!fs.existsSync(path.join(root, 'usage.jsonl')))
  for (const args of [[], ['x', '--limit', '0'], ['x', '--limit', '51'], ['x', '--write']]) {
    assert.equal(run(['recall', ...args], { status: 2 }).code, 2)
  }
})

test('精简复盘保留一次完整可学习记录，旧接口仍可重入查看全量快照', (t) => {
  const { run } = sandbox(t)
  for (let i = 0; i < 5; i++) {
    const signals = i === 2 ? [{ type: 'S1', name: 'build', refs: ['JDK 17'] }] : []
    run(['record', '--source', 'plugin'], { input: { session: `s-${i}`, tool: 'opencode', signals } })
  }
  const brief = run(['reflect', '--compact'])
  assert.equal(brief.batch.records, 5)
  assert.equal(brief.records.length, 1)
  assert.deepEqual(brief.records[0].signals[0].refs, ['JDK 17'])
  const full = run(['reflect'])
  assert.equal(full.batch.id, brief.batch.id)
  assert.equal(full.records.length, 5)
  assert.deepEqual(full.records, full.batch.records)
  assert.equal(run(['reflect', '--compact', '--done'], { status: 2 }).code, 2)
  assert.equal(run(['reflect', '--done']).id, brief.batch.id)
})

test('手工模拟信号不能让未触发的宿主显示为运行中', (t) => {
  const { run } = sandbox(t)
  const input = { tool: 'codex', session: 'manual', signals: [] }
  run(['record'], { input })
  const doctor = run(['doctor'])
  const adapter = doctor.adapters.find((item) => item.id === input.tool)
  assert.equal(doctor.queueByTool.codex, 1)
  assert.notEqual(adapter.verdict, 'live')
  assert.equal(adapter.recorded, 0)
  assert.equal(adapter.lastSeen, null)
  run(['record', '--source', 'plugin'], { input: { ...input, session: 'observed' } })
  assert.equal(run(['doctor']).adapters.find((item) => item.id === input.tool).verdict, 'live')
})

test('两个时间窗口按宿主和会话去重，缺失观测不作为零失败或零成本', (t) => {
  const { run } = sandbox(t)
  const record = (session, days, signals, source = 'plugin', tokens = {}) => {
    const ts = new Date(Date.now() - days * 86400000).toISOString()
    run(['record', '--source', source], { input: { session, ts, tool: 'opencode', signals, tokens } })
  }
  const fail = { type: 'S1', name: 'build' }
  const corrected = { type: 'S2', name: 'feedback', categories: { explicit: 1 } }
  record('old', 10, [fail, corrected])
  record('old', 9, [fail])
  record('new', 4, [{ type: 'S2', name: 'feedback', categories: { preference: 1 } }])
  record('other', 2, [fail], 'plugin', { in: 80, out: 20 })
  record('self', 1, [corrected], 'agent')
  record('outside', 20, [fail])
  const data = run(['outcomes', '--days', '7'])
  assert.equal(data.excluded, 1)
  assert.equal(data.tools.length, 1)
  const { previous, current } = data.tools[0]
  assert.equal(previous.sessions, 1)
  assert.equal(previous.failureRate, 1)
  assert.equal(previous.correctionRate, 1)
  assert.equal(previous.reportedTokens, null)
  assert.equal(current.sessions, 2)
  assert.equal(current.correctionRate, 0)
  assert.equal(current.failureRate, 0.5)
  assert.equal(current.reportedTokens, 100)
  assert.equal(current.recordsWithTokens, 1)
  assert.equal(run(['outcomes', '--days', '3']).tools[0].previous.failureRate, 0)
  assert.equal(run(['outcomes', '--days', '30']).tools[0].previous.failureRate, null)
  assert.deepEqual(run(['outcomes', '--tool', 'claude-code']).tools, [])
  assert.equal(run(['outcomes', '--days', '0'], { status: 2 }).code, 2)
})

test('定时模板固定作用域和目录，回滚必须显式选择', (t) => {
  const { run, cwd, home } = sandbox(t)
  const cron = run(['schedule', '--scope', 'project', '--emit', 'cron']).unit
  assert(cron.includes(`cd '${cwd.replaceAll("'", "'\\''")}' && nebis audit --scope project`))
  assert(!cron.includes('--rollback'))
  const unit = run(['schedule', '--emit', 'launchd', '--job', 'audit', '--rollback']).unit
  assert(unit.includes('<key>WorkingDirectory</key>'))
  assert(unit.includes(cwd.replaceAll('&', '&amp;')))
  for (const arg of ['--scope', 'project', '--rollback']) assert(unit.includes(`<string>${arg}</string>`))
  const user = run(['schedule', '--scope', 'user', '--emit', 'cron']).unit
  assert(user.includes(`cd '${home}' && nebis reflect --scope user`))
  assert.equal(run(['schedule', '--job', 'replay', '--emit', 'cron', '--rollback'], { status: 2 }).code, 2)
})
