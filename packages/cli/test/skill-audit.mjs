import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { buildSkillAudit } from '../src/skill-audit.mjs'
import { sha256 } from '../src/util.mjs'

const now = Date.UTC(2026, 10, 1)
const at = (days) => new Date(now - days * 86400000).toISOString()

function sandbox(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'nebis-audit-')))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const cwd = path.join(root, 'private-project')
  const home = path.join(root, 'home')
  const dir = path.join(root, 'private-extra')
  const store = path.join(cwd, '.nebis')
  const skills = path.join(store, 'skills')
  const user = path.join(home, '.nebis', 'skills')
  for (const p of [home, dir, path.join(cwd, '.git')]) fs.mkdirSync(p, { recursive: true })
  t.mock.method(os, 'homedir', () => home)
  const env = { ...process.env, HOME: home, USERPROFILE: home }
  delete env.DSH_PROFILE_DIR
  delete env.NEBIS_REMOTE_DIR
  delete env.NEBIS_TEAM_DIR
  function add(base, name, description, tier = 'core') {
    const text = `---\nname: ${name}\ndescription: ${description}\ntier: ${tier}\n---\nprivate-body\n`
    fs.mkdirSync(path.join(base, name), { recursive: true })
    fs.writeFileSync(path.join(base, name, 'SKILL.md'), text)
    return sha256(text).slice(0, 12)
  }
  const usage = (row) => fs.appendFileSync(path.join(store, 'usage.jsonl'), JSON.stringify({
    scope: 'project', kind: 'skill', name: 'alpha', ts: at(1), session: 'private-session', ...row,
  }) + '\n')
  const report = (options) => buildSkillAudit('project', cwd, { now, ...options })
  function run(args, flags = {}, status = 0) {
    const script = `import { cmdSkillAudit } from '${new URL('../src/skill-audit.mjs', import.meta.url)}'
      import { setJsonRequested } from '${new URL('../src/cli-core.mjs', import.meta.url)}'
      Date.now = () => ${now}
      const [flags, args] = JSON.parse(process.argv[1])
      setJsonRequested(flags.json)
      cmdSkillAudit(flags, args, process.cwd())`
    const input = JSON.stringify([{ json: true, ...flags }, args])
    const result = spawnSync(process.execPath, ['--input-type=module', '-e', script, input], { cwd, env, encoding: 'utf8' })
    assert.equal(result.status, status, result.stderr)
    assert.doesNotMatch(result.stdout + result.stderr, /private|nebis-audit-|表格列名|review invoices/i)
    return flags.json === false ? result.stdout : JSON.parse(result.stdout)
  }
  return { cwd, store, skills, user, dir, add, usage, report, run }
}

test('未初始化的项目不回退到用户库，外部目录须显式指定，技能和使用记录均不跟随链接', (t) => {
  const { cwd, store, skills, user, dir, add, run } = sandbox(t)
  add(user, 'personal', 'private-note')
  add(dir, 'external', 'private-external')
  assert.deepEqual(run(['audit']).skills, [])
  assert.equal(run(['audit'], { scope: 'user' }).skills[0].name, 'personal')
  assert.equal(run(['audit'], { dir: path.relative(cwd, dir) }).skills[0].name, 'external')
  assert.ok(!fs.existsSync(store))
  fs.symlinkSync(path.dirname(user), store, 'dir')
  assert.deepEqual(run(['audit']).skills, [])
  fs.unlinkSync(store)
  fs.mkdirSync(path.join(skills, 'personal'), { recursive: true })
  fs.symlinkSync(path.join(user, 'personal', 'SKILL.md'), path.join(skills, 'personal', 'SKILL.md'))
  fs.symlinkSync(path.join(dir, 'external'), path.join(skills, 'external'), 'dir')
  fs.symlinkSync(dir, path.join(cwd, 'linked'), 'dir')
  add(skills, 'alpha', 'private-note')
  fs.writeFileSync(path.join(dir, 'private-log'), JSON.stringify({ scope: 'project', kind: 'skill', name: 'alpha', ts: at(1) }))
  fs.symlinkSync(path.join(dir, 'private-log'), path.join(store, 'usage.jsonl'))
  const data = run(['audit'], { dir: 'linked' })
  assert.deepEqual(data.skills.map((s) => s.name), ['alpha'])
  assert.equal(data.skills[0].usage.reads, 0)
  assert.ok(data.warnings.length)
})

test('按版本和窗口统计使用证据，折叠多行描述，区分常驻与按需加载，审计不写入', (t) => {
  const { skills, dir, store, add, usage, report, run } = sandbox(t)
  const text = '表格列名'.repeat(55)
  const version = add(skills, 'alpha', `>-\n  ${text}\n  private`)
  add(skills, 'beta', 'review invoices', 'domain')
  add(dir, 'alpha', 'private')
  usage({ version }); usage({ version, ts: at(2) })
  for (const extra of [{ ts: at(31) }, { ts: at(-1) }, { projectHash: 'other' }, { scope: 'user' }, { version: '123456abcdef' }, { kind: 'memory' }]) usage(extra)
  const snapshot = () => fs.readdirSync(store, { recursive: true }).map((p) => [p, fs.statSync(path.join(store, p)).mtimeMs])
  const before = snapshot()
  const data = run(['audit'], { dir })
  assert.deepEqual(data, report({ dir }))
  const [alpha, beta, external] = data.skills
  assert.equal(alpha.version, version)
  assert.equal(alpha.descriptionChars, [...`${text} private`].length)
  assert.equal(alpha.residentTokens, Math.ceil(Buffer.byteLength(`${text} private`) / 4))
  assert.equal(beta.residentTokens, 0)
  assert.equal(data.summary.residentTokens, alpha.residentTokens + external.residentTokens)
  assert.deepEqual(alpha.usage, { reads: 2, sessions: 1, lastReadAt: at(1) })
  assert.equal(external.usage, null)
  assert.ok(data.overlaps.some((o) => o.reason === 'same-name'))
  assert.equal(report({ dir: skills }).skills.length, 2)
  assert.deepEqual(snapshot(), before)
})

test('描述重复、显式触发词和中文近似只给候选建议，无证据不判定为低频', (t) => {
  const { add, skills, usage, run } = sandbox(t)
  const version = add(skills, 'alpha', 'review invoices with /private-check')
  add(skills, 'beta', 'Review invoices with /private-check')
  add(skills, 'other', '触发 /private-check 导入凭证')
  add(skills, 'gamma', '校验表格列名并生成汇总报告')
  add(skills, 'delta', '校验表格列名并生成汇总报表')
  add(skills, 'long', 'private '.repeat(50))
  usage({ version, ts: at(45) })
  const overlap = run(['overlap'])
  assert.equal(overlap.mode, 'overlap')
  assert.deepEqual(new Set(overlap.overlaps.map((o) => o.reason)), new Set(['duplicate-description', 'shared-trigger', 'similar-description']))
  const optimize = run(['optimize'])
  assert.deepEqual(new Set(optimize.recommendations.map((r) => r.action)), new Set(['merge', 'clarify-triggers', 'demote', 'load-on-demand', 'shorten']))
  assert.deepEqual(optimize.recommendations.filter((r) => r.action === 'demote').map((r) => r.skills), [['project:alpha']])
  assert.match(run(['optimize'], { locale: 'zh', json: false }), /按需加载/)
  assert.match(run(['overlap'], { locale: 'zh', json: false }), /触发/)
})

test('拒绝写入、错误作用域和多余参数，损坏的文件只显示脱敏警告', (t) => {
  const { skills, store, add, run } = sandbox(t)
  add(skills, 'alpha', '')
  add(skills, 'private_invalid', 'private')
  fs.writeFileSync(path.join(store, 'usage.jsonl'), 'private\n')
  const data = run(['audit'], { dir: 'private-missing' })
  assert.ok(data.warnings.length)
  assert.deepEqual(data.skills, [])
  for (const args of [[], ['other'], ['audit', 'private']]) run(args, {}, 2)
  for (const flags of [{ write: true }, { apply: true }, { rollback: true }, { days: 0 }, { scope: 'team' }, { dir: '' }]) run(['audit'], flags, 2)
})
