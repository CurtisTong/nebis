import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { buildEffects, exposureKey } from '../dist/exposure.js'
import { promptContext } from '../dist/recall.js'
import { checkConfigValues } from '../dist/risk.js'

const cli = fileURLToPath(new URL('..', import.meta.url))
const promoted = { project: null, promotedFrom: ['/first', '/second'] }
const sources = { RECALL_SOURCES: ['builtin', 'user', 'team'], RECALL_LIMIT: 10, RECALL_MAX_BYTES: 2048, RECALL_MAX_TOKENS: 512 }

function lab(t, builtin = false) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'nebis-sources-')))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const cwd = path.join(root, 'repo')
  const home = path.join(root, 'home')
  const project = path.join(cwd, '.nebis')
  const user = path.join(home, '.nebis')
  const team = path.join(root, 'team')
  for (const dir of [project, user, team]) fs.mkdirSync(dir, { recursive: true })
  const env = { ...process.env, HOME: home, USERPROFILE: home }
  delete env.DSH_PROFILE_DIR
  delete env.NEBIS_REMOTE_DIR
  delete env.NEBIS_TEAM_DIR
  // 使用临时 CLI 副本构造内置技能，不修改仓库中的只读来源。
  const kernel = builtin ? path.join(root, 'cli') : cli
  if (builtin) {
    for (const name of ['dist', 'bin', 'builtin', 'package.json']) {
      fs.cpSync(path.join(cli, name), path.join(kernel, name), { recursive: true })
    }
  }
  function run(args, input) {
    const proc = spawnSync(process.execPath, [path.join(kernel, 'bin/nebis.mjs'), ...args], {
      cwd, env, encoding: 'utf8', input: JSON.stringify(input),
    })
    assert.equal(proc.status, 0, proc.stderr)
    return proc.stdout.trim()
  }
  const query = (...args) => JSON.parse(run([...args, '--json']))
  const preview = (text, ...flags) => query('recall', '--preview', ...flags, text)
  const hook = (prompt, session = 'one') => JSON.parse(run(['hook', '--tool', 'zcode'], {
    hook_event_name: 'UserPromptSubmit', session_id: session, prompt, cwd,
  }) || '{}').hookSpecificOutput?.additionalContext ?? ''
  const config = (fields) => fs.writeFileSync(path.join(project, 'config.json'), JSON.stringify(fields))
  const memory = (store, id, claim, fields = {}) => fs.appendFileSync(path.join(store, 'memory.jsonl'),
    JSON.stringify({ id, status: 'merged', claim, ...fields }) + '\n')
  function skill(store, name, description, body = '正文不进入提示') {
    const dir = path.join(store, 'skills', name)
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(path.join(dir, 'SKILL.md'), `---\nname: ${name}\ndescription: ${description}\n---\n${body}\n`)
  }
  return { cwd, user, project, team, builtin: path.join(kernel, 'builtin'), config, memory, skill, query, preview, hook, run }
}

test('项目默认单库，扩展来源只接纳有效晋升记忆、已发布团队技能与内置技能', (t) => {
  const { cwd, project, user, team, builtin, config, memory, skill, preview, hook, query } = lab(t, true)
  memory(project, 'm-local', '订单导出本地校验')
  memory(user, 'm-good', '订单导出跨库分页', promoted)
  memory(user, 'm-copy', '订单导出本地校验。', promoted)
  for (const [i, fields] of [{}, { project: cwd }, { ...promoted, project: '/private' },
    { promotedFrom: ['a', 'a'] }, { promotedFrom: ['a', ' '] }, { ...promoted, validUntil: '2001-01-01' },
    { ...promoted, status: 'retired' }, { ...promoted, kind: 'fixture' }].entries()) {
    memory(user, `m-${i}`, `订单导出私有${i}`, fields)
  }
  skill(user, 'private', '订单导出私有技能')
  fs.mkdirSync(path.join(team, 'skills'))
  fs.symlinkSync(path.join(user, 'skills/private'), path.join(team, 'skills/private'), 'junction')
  skill(project, 'shadow', '无关主题')
  skill(team, 'shadow', '订单导出旧技能')
  skill(team, 'shared', '订单导出团队技能')
  skill(team, 'old', '订单导出废弃技能')
  skill(team, 'withdrawn', '订单导出撤销技能')
  skill(builtin, 'shared', '订单导出旧技能')
  skill(builtin, 'base', '订单导出内置技能')
  const prompt = '订单导出'
  config({ TEAM_DIR: team })
  assert.deepEqual(preview(prompt).selected.map((row) => row.scope), ['project'])
  config({ ...sources, TEAM_DIR: team })
  assert(!preview(prompt).selected.some((row) => row.scope === 'team'))
  fs.writeFileSync(path.join(team, 'nebis-team.json'), JSON.stringify({
    schema: 1, name: 'Test', id: 'test', skills: { old: 'deprecated', withdrawn: 'revoked' },
  }))
  const first = preview(prompt)
  assert.deepEqual(first.policy.sources, ['project', 'team', 'user', 'builtin'])
  assert.deepEqual(first.selected.map((row) => row.scope), first.policy.sources)
  assert.deepEqual(first.text.split('\n').slice(1).map((line) => JSON.parse(line).scope), first.policy.sources)
  assert.match(first.text, /\$NEBIS_TEAM_DIR\/skills\/shared\/SKILL.md/)
  assert.match(first.text, /builtin\/skills\/base\/SKILL.md/)
  assert.doesNotMatch(JSON.stringify(first), /私有|废弃|撤销|旧技能|正文|nebis-sources-|first|second/)
  assert(!fs.existsSync(path.join(project, 'stats/recalls')))
  assert.equal(hook(prompt), first.text)
  assert.equal(hook(prompt), '')
  assert.equal(preview(prompt, '--tool', 'zcode', '--session', 'one').policy.usedSessionBytes, Buffer.byteLength(first.text))
  assert.equal(hook(prompt, 'two'), first.text)
  assert(!fs.existsSync(path.join(user, 'stats')))
  assert(!fs.existsSync(path.join(team, 'stats')))
  assert(query('recall', '--scope', 'project', prompt).hits.every((item) => item.scope === 'project'))
  assert(preview(prompt, '--scope', 'user').selected.every((item) => item.scope === 'user'))
  config({ ...sources, TEAM_DIR: team, RECALL_SESSION_BYTES: first.bytes - 1 })
  const limited = preview(prompt)
  assert.equal(limited.selected.length, 3)
  assert.equal(limited.decision.skipped.budget, 1)
  assert.equal(limited.bytes, limited.headerBytes + limited.selected.reduce((sum, row) => sum + row.bytes, 0))
})

test('同名同版本技能切换来源后单独计量，预览按宿主和会话读取曝光', (t) => {
  const { project, team, config, skill, preview, query, hook } = lab(t)
  config({ TEAM_DIR: team, RECALL_SOURCES: ['team'] })
  fs.writeFileSync(path.join(team, 'nebis-team.json'), JSON.stringify({ schema: 1, name: 'Test', id: 'test' }))
  const prompt = '数据校验'
  skill(team, 'verify', '数据校验规范')
  const first = hook(prompt)
  assert.match(first, /"scope":"team"/)
  assert.equal(hook(prompt), '')
  skill(project, 'verify', '数据校验规范')
  const second = hook(prompt)
  assert.match(second, /"scope":"project"/)
  const effects = buildEffects('project', path.dirname(project)).items
  assert.equal(effects.length, 2)
  assert.equal(effects[0].knowledgeId, effects[1].knowledgeId)
  assert.deepEqual(effects.map((row) => row.scope ?? 'project').sort(), ['project', 'team'])
  assert(effects.every((row) => row.exposures === 1))
  for (const host of ['zcode', 'claude-code', 'codex', 'opencode', 'deepseek-harness']) {
    const result = preview(prompt, '--tool', host, '--session', 'one')
    assert.equal(result.text, host === 'zcode' ? null : second)
    assert.equal(result.policy.usedSessionBytes, host === 'zcode' ? Buffer.byteLength(first + second) : 0)
  }
})

test('跨库冲突按来源隔离同名 ID，脱敏标识不能绕过冲突，暂停版本只供手动查询', (t) => {
  const { project, user, config, memory, preview, query } = lab(t)
  memory(project, 'same', '使用 JDK 17')
  memory(user, 'same', 'JDK 构建须复核', promoted)
  memory(user, 'token-id', '使用 JDK 8', promoted)
  memory(user, 'private', '禁止使用 JDK 17', { project: '/other' })
  const prompt = '使用 JDK 构建'
  assert.equal(preview(prompt).selected.length, 1)
  config(sources)
  const result = preview(prompt)
  assert.equal(result.decision.skipped.conflict, 2)
  assert.deepEqual(result.selected.map((row) => row.scope), ['user'])
  const knowledgeId = result.selected[0].knowledgeId
  const stats = path.join(user, 'stats')
  fs.mkdirSync(stats)
  fs.writeFileSync(path.join(stats, 'recall-ranking.json'), JSON.stringify({ format: 'nebis.ranking.v2', created: new Date().toISOString(),
    items: [{ knowledgeId, manualOnly: true, tasks: 5, reason: 'regressed', factor: 0.75,
      evidence: { regressedTasks: 5, improvedPairs: 0, bothPassedTasks: 0 } }] }))
  const paused = preview(prompt)
  assert.equal(paused.text, null)
  assert.equal(paused.decision.skipped['manual-only'], 1)
  assert.equal(paused.decision.manualOnly[0].scope, 'user')
  assert(query('recall', prompt).hits.some((row) => row.scope === 'user' && row.ranking?.manualOnly))
})

test('语义匹配按完整短语单组计分，手动检索、预览与钩子一致且不回灌概念组', (t) => {
  const { project, config, memory, query, preview, hook, run } = lab(t)
  const groups = [['缓存穿透', 'cache miss', 'cache bypass'], ['npm', '依赖管理']]
  memory(project, 'm-cache', '遇到 cache miss 或 cache bypass 时要校验空值')
  memory(project, 'm-deps', '依赖管理使用锁文件')
  assert.equal(preview('缓存穿透').text, null)
  config({ RECALL_SEMANTIC_GROUPS: groups })
  const result = preview('缓存穿透')
  assert.deepEqual(result.selected[0].match, { lexicalScore: 0, semanticScore: 2, groups: [1] })
  assert.equal(result.policy.semanticGroups, 2)
  assert.equal(query('recall', '缓存穿透').hits[0].score, 2)
  assert.match(run(['recall', '--preview', '缓存穿透']), /semantic|语义/i)
  assert.equal(hook('缓存穿透'), result.text)
  assert.doesNotMatch(result.text, /semantic|groups|缓存穿透/)
  assert.equal(hook('cache miss'), '')
  assert.equal(preview('pnpm').text, null)
  assert.equal(preview('ＮＰＭ').selected[0].score, 2)
  assert.equal(preview('cache miss').selected[0].match.semanticScore, 0)
  config({ RECALL_SEMANTIC_GROUPS: groups, RECALL_MIN_SCORE: 3 })
  assert.equal(preview('缓存穿透').decision.skipped['low-score'], 1)
  config({ RECALL_SEMANTIC_GROUPS: [...groups, ['oops']] })
  assert.equal(preview('缓存穿透').text, null)
})

test('无效配置整项拒绝，空列表关闭扩展', () => {
  for (const value of [null, 'team', ['user', 'user'], ['project'], ['team', 'unknown']]) {
    assert.equal(checkConfigValues({ RECALL_SOURCES: value })[0].key, 'RECALL_SOURCES')
  }
  for (const value of [true, {}, ['order'], [['one']], [['one', 'ＯＮＥ']], [['ab', '']], [['ab', 42]],
    [['ab', 'x'.repeat(65)]], [Array.from({ length: 13 }, (_, i) => `term${i}`)], Array(65).fill(['ab', 'cd'])]) {
    assert.equal(checkConfigValues({ RECALL_SEMANTIC_GROUPS: value })[0].key, 'RECALL_SEMANTIC_GROUPS')
  }
  assert.deepEqual(checkConfigValues({ RECALL_SOURCES: [], RECALL_SEMANTIC_GROUPS: [] }), [])
})

test('决策回调仅在已有曝光或未命中时执行，回调异常和篡改不会改变注入', (t) => {
  const { project, cwd, memory } = lab(t)
  memory(project, 'm-local', '订单导出要复核')
  const key = exposureKey('zcode', 'private-session', cwd)
  const now = Date.now()
  const decisions = []
  const notify = (result) => {
    decisions.push({ result: structuredClone(result), recorded: fs.existsSync(path.join(project, 'stats/recalls')) })
    result.text = '篡改'
    result.selected.length = 0
    throw new Error('决策记录失败')
  }
  const call = (prompt) => promptContext(prompt, 'project', cwd, {}, key, now, notify)
  assert.equal(call('无关主题'), null)
  assert.equal(decisions[0].result.decision.reason, 'no-match')
  assert.equal(decisions[0].recorded, false)
  const actual = call('订单导出')
  assert.match(actual.text, /复核/)
  assert.equal(actual.selected.length, 1)
  assert.equal(decisions[1].recorded, true)
  assert.deepEqual(decisions[1].result, actual)
  assert.equal(call('订单导出'), null)
  assert.equal(decisions[2].result.decision.skipped.seen, 1)
  const later = now + 2 * 86400000
  const log = path.join(project, 'stats/recalls', `${new Date(later).toISOString().slice(0, 10)}.jsonl`)
  fs.mkdirSync(log)
  assert.equal(promptContext('订单导出', 'project', cwd, {}, key, later, notify), null)
  assert.equal(decisions[3].result.decision.reason, 'session-budget')
  fs.rmdirSync(log)
  // 日志可读但追加失败时仍不能通知已注入。
  t.mock.method(fs, 'appendFileSync', () => { throw new Error('追加失败') })
  assert.throws(() => promptContext('订单导出', 'project', cwd, {}, key, later, notify), /追加失败/)
  assert.equal(decisions.length, 4)
})
