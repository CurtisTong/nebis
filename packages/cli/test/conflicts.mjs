import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'

import { detectConflicts } from '../dist/conflicts.js'

const moduleUrl = new URL('../dist/conflicts.js', import.meta.url).href

test('直接检测召回候选，私有工具名不进入冲突键', () => {
  const rows = ['使用内部构建器', '禁止使用内部构建器', '禁止使用其他工具'].map((text, i) => ({
    scope: 'project', kind: 'memory', id: `m-${i}`, text,
  }))
  const items = detectConflicts(rows.values())
  assert.equal(items.length, 1)
  assert.deepEqual(items[0].sources.map((s) => s.id), ['m-0', 'm-1'])
  assert.doesNotMatch(JSON.stringify(items), /内部构建器/)
})

function sandbox(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'nebis-conflicts-')))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const home = path.join(root, 'home')
  const repo = path.join(root, 'repo')
  const project = path.join(repo, '.nebis')
  const user = path.join(home, '.nebis')
  const team = path.join(root, 'team')
  const cwd = path.join(repo, 'src')
  for (const dir of [project, user, team, cwd]) fs.mkdirSync(dir, { recursive: true })
  const env = { ...process.env, HOME: home, USERPROFILE: home, NEBIS_TEAM_DIR: team }
  delete env.DSH_PROFILE_DIR
  delete env.NEBIS_REMOTE_DIR
  fs.writeFileSync(path.join(team, 'nebis-team.json'), JSON.stringify({
    schema: 1, id: 'test', name: 'Test', skills: { old: 'deprecated', withdrawn: 'revoked' },
  }))
  function memory(store, id, claim, extra = {}) {
    fs.appendFileSync(path.join(store, 'memory.jsonl'), JSON.stringify({ id, claim, status: 'merged', ...extra }) + '\n')
  }
  function skill(store, name, body, description = '构建约定') {
    const dir = path.join(store, 'skills', name)
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(path.join(dir, 'SKILL.md'), `---\nname: ${name}\ndescription: ${description}\n---\n${body}\n`)
  }
  function run(flags = {}, args = [], status = 0) {
    const options = { json: true, write: false, apply: false, ...flags }
    const code = `import {cmdConflicts} from ${JSON.stringify(moduleUrl)}\ncmdConflicts(${JSON.stringify(options)}, ${JSON.stringify(args)}, process.cwd())`
    const result = spawnSync(process.execPath, ['--input-type=module', '-e', code], { cwd, env, encoding: 'utf8' })
    assert.equal(result.status, status, result.stderr)
    assert(!result.stdout.includes(root))
    return options.json && !status ? JSON.parse(result.stdout) : result.stdout
  }
  function snapshot() {
    return fs.readdirSync(root, { recursive: true }).map((name) => {
      const file = path.join(root, name)
      return [name, fs.statSync(file).isFile() && fs.readFileSync(file, 'utf8')]
    })
  }
  return { project, user, team, repo, memory, skill, run, snapshot }
}

test('按有效来源分组，行号可回查，报告和拒绝路径都不改写存储', (t) => {
  const { project, team, user, repo, memory, skill, run, snapshot } = sandbox(t)
  memory(project, 'm-java', '本项目使用 JDK 8。')
  memory(project, 'm-install', '使用 pnpm')
  memory(project, 'm-tool', '必须使用 Docker')
  memory(user, 'm-local', 'PRIVATE_BODY\n禁止使用 docker。', { project: repo })
  memory(user, 'm-duplicate', '本项目使用 JDK 8!')
  skill(team, 'build', '# 规则\n- 本项目使用 `JDK 17`。')
  skill(user, 'install', 'PRIVATE_BODY', '包管理器：npm')
  const before = snapshot()
  const report = run()
  assert.equal(report.scope, 'project')
  assert.equal(report.total, 3)
  assert.deepEqual(report.warnings, [])
  const byKey = Object.fromEntries(report.items.map((item) => [item.key, item]))
  assert.deepEqual({ key: byKey.jdk.key, reason: byKey.jdk.reason, sources: byKey.jdk.sources }, { key: 'jdk', reason: 'different-values', sources: [
    { kind: 'memory', scope: 'project', id: 'm-java', line: 1 },
    { kind: 'skill', scope: 'team', id: 'build', line: 6 },
  ] })
  assert.equal(byKey.jdk.conflictKind, 'cross-scope-contradiction')
  assert.equal(byKey.jdk.resolution.winner.id, 'm-java')
  assert.equal(byKey.jdk.resolution.overridable, true)
  assert.ok(Array.isArray(byKey.jdk.scopes))
  assert.equal(byKey['package-manager'].sources[1].line, 3)
  assert.equal(byKey['use:docker'].reason, 'opposite-requirements')
  assert.equal(byKey['use:docker'].sources[1].line, 2)
  assert.equal(run({ scope: 'user' }).total, 0)
  const plain = run({ json: false })
  assert.match(plain, /manual review/)
  assert.match(plain, /\[team\/skill\] build:6/)
  assert.doesNotMatch(plain + JSON.stringify(report), /PRIVATE_BODY|本项目|JDK 17/)
  run({ write: true }, [], 2)
  run({}, ['delete'], 2)
  assert.deepEqual(snapshot(), before)
})

test('排除不同模块、示例、代码、失效知识、外项目和同名低优先级技能', (t) => {
  const { project, user, team, memory, skill, repo, run } = sandbox(t)
  memory(project, 'm-base', '本项目使用 JDK 8')
  const ignored = [{ kind: 'fixture' }, { status: 'rolled_back' }, { status: 'retired' }, { status: 'superseded' },
    { status: 'proposed' }, { validUntil: '2000-01-01' }, { validFrom: '2999-01-01' }]
  ignored.forEach((extra, i) => memory(project, `m-${i}`, '使用 JDK 17', extra))
  memory(user, 'm-other', '使用 JDK 17', { project: `${repo}-other` })
  skill(project, 'build', ['模块 A 使用 JDK 11', '服务 B 使用 JDK 12', '例如使用 JDK 13', '```text', '使用 JDK 14', '```',
    '~~~', '使用 JDK 15', '~~~', '    使用 JDK 16', '## 示例', '使用 JDK 17', '### 细节', '使用 JDK 18',
    '## 后端模块', '使用 JDK 19', '## 约定', '不要使用 JDK 21', '禁止使用 npm', '使用 pnpm'].join('\n'))
  for (const name of ['build', 'old', 'withdrawn']) skill(team, name, '使用 JDK 20')
  skill(user, 'build', '使用 JDK 22')
  skill(user, 'old', '使用 JDK 23')
  skill(team, 'shared', '使用 JDK 8')
  skill(user, 'shared', '使用 JDK 24')
  assert.deepEqual(run().items, [])
})

test('区分同值、不同值和否定，隐去配置值、凭据与异常标识', (t) => {
  const { project, user, memory, run, repo } = sandbox(t)
  memory(project, `${repo}/private`, 'MODE=privateAlpha\nAPI_KEY=privateToken\n使用 npm')
  memory(user, 'm-config', 'MODE = privateBeta\nAPI_KEY=otherToken\n禁止使用 npm')
  memory(user, 'm-agree', '包管理器为 npm')
  const report = run()
  assert.deepEqual(report.items.map(({ key, reason }) => [key, reason]), [
    ['config:MODE', 'different-values'], ['package-manager', 'opposite-requirements'],
  ])
  assert.doesNotMatch(JSON.stringify(report), /private|Token|API_KEY/)
  fs.appendFileSync(path.join(user, 'memory.jsonl'), 'broken private data\n')
  assert.deepEqual(run().warnings, ['user: unreadable memory'])
})
