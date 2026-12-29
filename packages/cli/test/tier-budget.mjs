import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { applyExport } from '../dist/export.js'

const cli = fileURLToPath(new URL('../bin/nebis.mjs', import.meta.url))
const body = (name, tier, description = name) =>
  `---\nname: ${name}\ndescription: ${description}\ntier: ${tier}\n---\n正文\n`

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nebis-tier-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const cwd = path.join(root, 'repo')
  const home = path.join(root, 'home')
  const team = path.join(root, 'team')
  const store = path.join(cwd, '.nebis')
  const links = path.join(cwd, '.agents', 'skills')
  const env = { ...process.env, HOME: home, USERPROFILE: home }
  delete env.DSH_PROFILE_DIR
  delete env.NEBIS_REMOTE_DIR
  delete env.NEBIS_TEAM_DIR
  for (const dir of [cwd, home, team]) fs.mkdirSync(dir)
  const run = (...args) => {
    const result = spawnSync(process.execPath, [cli, ...args, '--json'], { cwd, env, encoding: 'utf8' })
    assert.equal(result.status, 0, result.stderr || result.stdout)
    return JSON.parse(result.stdout)
  }
  run('init')
  function write(name, tier, description = name, scope = 'project') {
    if (scope === 'team') {
      env.NEBIS_TEAM_DIR = team
      fs.writeFileSync(path.join(team, 'nebis-team.json'), JSON.stringify({ schema: 1, id: 't', name: 'T' }))
    }
    const base = { project: store, user: path.join(home, '.nebis'), team }[scope]
    const dir = path.join(base, 'skills', name)
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(path.join(dir, 'SKILL.md'), body(name, tier, description))
  }
  let seq = 0
  function propose(target, tier, description = target) {
    const file = path.join(cwd, 'proposal.json')
    fs.writeFileSync(file, JSON.stringify({
      id: `p-20261201-${100 + ++seq}`, scope: 'skill', action: 'add', target, confidence: 'high',
      claim: '检查技能预算', evidence: [{ session: 's', step: 1, signal: 'S1' }],
      patch: { after: body(target, tier, description) },
    }))
    return run('propose', '--file', file)
  }
  const exportSkills = (...args) => run('export', '--tool', 'agents', ...args)
  return { cwd, store, links, write, run, propose, exportSkills }
}

const budgetReason = /skill-count-exceeds-max|description-budget-exceeded/

test('普通导出预告并清理降级的项目和团队链接，项目按需技能遮蔽团队常驻副本', (t) => {
  const { store, links, write, exportSkills } = fixture(t)
  write('local', 'core')
  write('shared', 'core', '团队', 'team')
  write('remote', 'core', '团队', 'team')
  exportSkills('--write')
  write('local', 'domain')
  write('shared', 'case')
  write('remote', 'case', '团队', 'team')
  const dry = exportSkills()
  const removals = dry.plans.filter((plan) => plan.action === 'remove')
  assert.deepEqual(removals.map((plan) => plan.skill).sort(), ['local', 'remote', 'shared'])
  assert.equal(dry.dryRun, true)
  for (const plan of removals) {
    assert.equal(plan.applied, false)
    assert.ok(fs.lstatSync(plan.dest).isSymbolicLink())
  }
  assert.ok(!fs.existsSync(path.join(store, 'skills', 'nebis-index')))
  const written = exportSkills('--write')
  assert.equal(written.index.entries, 3)
  assert.deepEqual(fs.readdirSync(links), ['nebis-index'])
  assert.equal(exportSkills('--write').plans.some((plan) => plan.applied), false)
})

test('降级不会删除第三方路径，执行计划前会再次核对链接来源', (t) => {
  const { cwd, links, write, exportSkills } = fixture(t)
  write('local', 'core')
  exportSkills('--write')
  write('local', 'case')
  const plan = exportSkills().plans.find((entry) => entry.skill === 'local')
  const dest = path.join(links, 'local')
  fs.unlinkSync(dest)
  fs.symlinkSync(cwd, dest, 'junction')
  assert.ok(plan && !applyExport(plan, { write: true }).applied)
  exportSkills('--write')
  assert.equal(fs.realpathSync(dest), fs.realpathSync(cwd))
  fs.unlinkSync(dest)
  const alias = path.join(cwd, 'third-party')
  fs.symlinkSync(plan.source, alias, 'junction')
  fs.symlinkSync(alias, dest, 'junction')
  assert.equal(applyExport(plan, { write: true }).applied, false)
  exportSkills('--write')
  assert.ok(fs.lstatSync(dest).isSymbolicLink())
  fs.unlinkSync(dest)
  fs.mkdirSync(dest)
  exportSkills('--write')
  assert.ok(fs.lstatSync(dest).isDirectory())
})

test('项目常驻副本接管已导出的团队快照链接，移除项目副本后恢复团队快照', (t) => {
  const { store, links, write, exportSkills } = fixture(t)
  write('shared', 'core', '团队', 'team')
  exportSkills('--write')
  const dest = path.join(links, 'shared')
  const snapshots = fs.realpathSync(path.join(store, 'exports', 'snapshots'))
  assert.ok(fs.realpathSync(dest).startsWith(`${snapshots}${path.sep}`))

  write('shared', 'core', '项目')
  const takeover = exportSkills()
  assert.ok(takeover.plans.some((plan) => plan.skill === 'shared' && plan.action === 'remove' && plan.source.includes('snapshots')))
  assert.ok(takeover.plans.some((plan) => plan.skill === 'shared' && plan.action === 'create' && plan.level === 'project'))
  exportSkills('--write')
  assert.equal(fs.realpathSync(dest), fs.realpathSync(path.join(store, 'skills', 'shared')))

  fs.rmSync(path.join(store, 'skills', 'shared'), { recursive: true, force: true })
  exportSkills('--write')
  assert.ok(fs.realpathSync(dest).startsWith(`${snapshots}${path.sep}`))
})

test('14 个按需技能在首次导出前后都只占一个索引，新增常驻技能不会超限', (t) => {
  const { links, write, run, propose, exportSkills } = fixture(t)
  for (let i = 0; i < 14; i++) write(`area-${i}`, 'domain', 'x'.repeat(650))
  const first = run('doctor').budget
  assert.equal(first.skills, 1)
  assert.equal(first.skillsByScope.project, 1)
  assert.equal(first.descOver, false)
  exportSkills('--write')
  const index = fs.readFileSync(path.join(links, 'nebis-index', 'SKILL.md'), 'utf8')
  assert.equal(first.descChars, /^description: (.+)$/m.exec(index)[1].length)
  assert.deepEqual(run('doctor').budget, first)
  assert.doesNotMatch(propose('extra', 'core').escalate.join(), budgetReason)
  assert.doesNotMatch(run('report').gate.pending.rows[0].veto?.detail ?? '', budgetReason)
})

test('先按项目、团队、用户解析同名技能，再统计常驻描述和提案增量', (t) => {
  const { store, write, run, propose } = fixture(t)
  write('shared', 'core', 'x'.repeat(4000), 'user')
  write('shared', 'core', 'abc', 'team')
  write('local', 'domain', 'x'.repeat(4000), 'team')
  write('local', 'core', 'de')
  fs.writeFileSync(path.join(store, 'config.json'), JSON.stringify({ MAX_SKILLS: 2 }))
  const budget = run('doctor').budget
  assert.equal(budget.skills, 2)
  assert.equal(budget.descChars, 5)
  assert.doesNotMatch(propose('shared', 'core').escalate.join(), budgetReason)
  assert.match(propose('first', 'domain').escalate.join(), /skill-count-exceeds-max\(3\/2\)/)
  assert.doesNotMatch(propose('local', 'case').escalate.join(), budgetReason)
})

test('预测新增和替换后的描述字符，多个提案分别使用同一份存量', (t) => {
  const { store, write, run, propose } = fixture(t)
  fs.writeFileSync(path.join(store, 'config.json'), JSON.stringify({ MAX_SKILLS: 2, SKILL_DESC_BUDGET_PCT: 0.02 }))
  write('rules', 'core', '短')
  write('area', 'domain')
  const added = propose('history', 'case', 'x'.repeat(500))
  const amended = propose('rules', 'core', 'x'.repeat(100))
  assert.doesNotMatch(added.escalate.join(), budgetReason)
  assert.match(amended.escalate.join(), /description-budget-exceeded/)
  const rows = run('report').gate.pending.rows
  assert.doesNotMatch(rows.find((row) => row.id === added.id).veto?.detail ?? '', budgetReason)
  assert.match(rows.find((row) => row.id === amended.id).veto.detail, /description-budget-exceeded/)
})

test('最后一个按需技能升回常驻后，预测预算移除旧索引并计算完整描述', (t) => {
  const { store, run, write, propose, exportSkills } = fixture(t)
  write('area', 'domain')
  exportSkills('--write')
  fs.writeFileSync(path.join(store, 'config.json'), JSON.stringify({ MAX_SKILLS: 1, SKILL_DESC_BUDGET_PCT: 0.03 }))
  assert.doesNotMatch(propose('area', 'core', 'x'.repeat(230)).escalate.join(), budgetReason)
  write('area', 'core', 'x'.repeat(230))
  const before = run('doctor').budget
  assert.equal(before.skills, 1)
  assert.equal(before.descChars, 230)
  exportSkills('--write')
  assert.deepEqual(run('doctor').budget, before)
})

test('报告把已拒绝的测试夹具排除在拒绝统计和最近决策之外', (t) => {
  const { store, run } = fixture(t)
  const id = 'p-20261201-901'
  const ts = new Date().toISOString()
  fs.writeFileSync(path.join(store, 'proposals', 'rejected', `${id}.json`), JSON.stringify({
    id, ts, rejectedAt: ts, status: 'rejected', kind: 'fixture', reason: 'test',
  }))
  const { gate } = run('report')
  assert.equal(gate.fixtures, 1)
  assert.equal(gate.rejected.total, 0)
  assert.deepEqual(gate.rejected.byCode, [])
  assert.deepEqual(gate.recent.rows, [])
})
