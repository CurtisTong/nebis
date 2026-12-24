import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { exposureWindow } from '../src/exposure-key.mjs'
import { buildEffects } from '../src/exposure.mjs'

const bin = fileURLToPath(new URL('../bin/nebis.mjs', import.meta.url))
function lab(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nebis-budget-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const cwd = path.join(root, 'project')
  const home = path.join(root, 'home')
  for (const dir of [cwd, home]) fs.mkdirSync(dir)
  const env = { ...process.env, HOME: home, USERPROFILE: home }
  delete env.DSH_PROFILE_DIR
  delete env.NEBIS_REMOTE_DIR
  delete env.NEBIS_TEAM_DIR
  function run(args, input, status = 0) {
    const p = spawnSync(process.execPath, [bin, ...args], { cwd, env, input: JSON.stringify(input), encoding: 'utf8' })
    assert.equal(p.status, status, `${args.join(' ')} ${p.stderr} ${p.stdout.slice(0, 200)}`)
    return p.stdout.trim() && JSON.parse(p.stdout)
  }
  const query = (...args) => run([...args, '--json'])
  const effects = () => buildEffects('project', cwd)
  const file = (p) => path.join(cwd, '.nebis', p)
  const config = (fields) => fs.writeFileSync(file('config.json'), JSON.stringify(fields))
  const memory = (...claims) => fs.writeFileSync(file('memory.jsonl'), claims.map((claim, i) => JSON.stringify({
    id: `m-${i}`, claim, status: 'merged',
  })).join('\n') + '\n')
  const hook = (prompt, session = 'private-session', tool = 'zcode') => run(['hook', '--tool', tool], {
    hook_event_name: 'UserPromptSubmit', prompt, session_id: session, cwd,
  })?.hookSpecificOutput?.additionalContext ?? ''
  query('init')
  return { cwd, home, run, query, effects, file, config, memory, hook }
}

test('自动召回抑制弱匹配、已知内容、同会话重复和仅标点不同的记忆，手动查询不变', (t) => {
  const { hook, memory, file, query } = lab(t)
  memory('订单导出要分页。', '订单导出要分页', '订单核对需归档')
  assert.equal(hook('订单查询'), '')
  assert.equal(hook('订单导出要分页。'), '')
  assert.equal(query('recall', '订单').hits.length, 2)
  assert(!fs.existsSync(file('stats/recalls')))
  const preview = query('recall', '--preview', '订单导出')
  assert.equal(preview.selected.length, 1)
  assert(!fs.existsSync(file('stats/recalls')))
  const actual = hook('订单导出')
  assert.equal(actual.match(/分页/g).length, 1)
  assert.equal(preview.bytes, Buffer.byteLength(actual))
  assert.equal(hook('订单导出'), '')
  assert.match(hook('订单导出', 'another'), /分页/)
  assert.match(hook('订单导出', 'private-session', 'claude-code'), /分页/)
  memory('订单导出必须分片。')
  assert.match(hook('订单导出'), /分片/)
  assert(!fs.existsSync(file('usage.jsonl')))
})

test('曝光日志损坏时保留前后完整行，无法确认会话额度时暂停自动召回', (t) => {
  const { hook, memory, file, query, effects } = lab(t)
  memory('订单导出要分页', '财务结账必须复核')
  const first = hook('订单导出')
  assert.match(first, /分页/)
  const dir = file('stats/recalls')
  const log = path.join(dir, fs.readdirSync(dir)[0])
  const row = fs.readFileSync(log, 'utf8')
  const preview = () => query('recall', '--preview', '--tool', 'zcode', '--session', 'private-session', '财务结账')
  const invalid = JSON.parse(row)
  invalid.items[0].knowledgeId = { toString: null }
  for (const [broken, count] of [
    ['{"ts":', 1], ['{private-text\n' + row, 2], ['{}\n', 1], [row.trimEnd(), 2],
    [JSON.stringify(invalid) + '\n' + row, 2],
  ]) {
    const before = row + broken
    fs.writeFileSync(log, before)
    const result = preview()
    assert.equal(result.policy.usedSessionBytes, count * Buffer.byteLength(first))
    assert.equal(result.policy.remainingSessionBytes, 0)
    assert.equal(result.decision.reason, 'session-budget')
    assert(result.warnings.length)
    assert.doesNotMatch(JSON.stringify(result), /private-text/)
    assert.equal(effects().items[0].exposures, count)
    assert.equal(hook('订单导出'), '')
    assert.equal(hook('财务结账', 'another'), '')
    assert.equal(fs.readFileSync(log, 'utf8'), before)
  }
  assert.equal(query('recall', '财务结账').hits.length, 1)
  fs.writeFileSync(log, row)
  fs.writeFileSync(path.join(dir, '2000-01-01.jsonl'), '{')
  assert.equal(hook('订单导出'), '')
  assert.match(hook('财务结账'), /复核/)
})

test('曝光历史不设宿主白名单，按标识形状接纳任意宿主并跳过畸形 tool', (t) => {
  const { cwd, file } = lab(t)
  const dir = file('stats/recalls')
  fs.mkdirSync(dir, { recursive: true })
  const row = (tool) => ({ ts: '2026-12-19T12:00:00.000Z', tool, headerBytes: 0,
    session: 'a'.repeat(24), project: 'b'.repeat(24),
    items: [{ knowledgeId: 'memory:m-0@0123456789ab', bytes: 10, estimatedTokens: 3 }] })
  const valid = row('my-custom-host')
  const dotted = row('acme.host')
  const malformed = ['', '   ', 'x'.repeat(65), 42, null].map(row)
  fs.writeFileSync(path.join(dir, '2026-12-19.jsonl'),
    [valid, dotted, ...malformed].map((entry) => JSON.stringify(entry)).join('\n') + '\n')
  const now = Date.parse('2026-12-20T00:00:00.000Z')
  const warnings = new Set()
  assert.deepEqual(exposureWindow('project', cwd, now - 86400000, now, warnings), [valid, dotted])
  assert.deepEqual([...warnings], ['Skipped invalid recall entries.'])
})

test('硬字节与估算 Token 两种上限均覆盖提示头，多轮共享预算且不截断规则', (t) => {
  const { hook, config, memory, query } = lab(t)
  memory('订单导出要分页', '财务结账必须复核')
  const doc = query('recall', '--preview', '订单导出')
  for (const fields of [{ RECALL_MAX_BYTES: doc.bytes - 1 }, { RECALL_MAX_TOKENS: doc.estimatedTokens - 1 }, { RECALL_SESSION_BYTES: 0 }]) {
    config(fields)
    assert.equal(hook('订单导出'), '')
  }
  config({ RECALL_SESSION_BYTES: doc.bytes, RECALL_MAX_BYTES: doc.bytes, RECALL_MAX_TOKENS: doc.estimatedTokens })
  assert.equal(Buffer.byteLength(hook('订单导出')), doc.bytes)
  assert.equal(hook('财务结账'), '')
  config({ RECALL_MIN_SCORE: 99 })
  assert.equal(hook('订单导出', 'fresh'), '')
  config({ RECALL_MAX_BYTES: -1 })
  assert.equal(query('status').config.RECALL_MAX_BYTES, 1024)
})

test('固定提示头和同分顺序不受存储顺序、会话或分类影响，诊断不进入上下文', (t) => {
  const { memory, hook, file, query, home } = lab(t)
  memory('订单导出按页查询', '订单导出需复核。', '订单导出需复核')
  query('init', '--scope', 'user')
  fs.writeFileSync(path.join(home, '.nebis/memory.jsonl'), JSON.stringify({ id: 'u1', status: 'merged', claim: '订单导出个人规则' }) + '\n')
  const preview = () => query('recall', '--preview', '订单导出')
  const first = preview()
  const rows = fs.readFileSync(file('memory.jsonl'), 'utf8').trim().split('\n')
  fs.writeFileSync(file('memory.jsonl'), rows.reverse().join('\n') + '\n')
  assert.deepEqual(preview(), first)
  assert.equal(first.selected.length, 2)
  assert.equal(query('recall', '订单导出').hits.length, 3)
  assert.doesNotMatch(first.text, /个人规则|taskType|session|budget|score|@|private/)
  assert.equal(first.bytes, Buffer.byteLength(first.text))
  assert.equal(first.bytes, first.headerBytes + first.selected.reduce((n, item) => n + item.bytes, 0))
  assert.equal(first.estimatedTokens, Math.ceil(first.bytes / 4))
  assert.equal(hook('订单导出'), first.text)
  assert.equal(hook('修复订单导出', 'other'), first.text)
  assert.equal(hook('订单导出'), '')
  memory('订单导出按页查询', '订单导出需复核。', '订单导出需复核', '订单导出需复核！')
  assert.equal(hook('订单导出'), '')
  const session = query('recall', '--preview', '--tool', 'zcode', '--session', 'private-session', '订单导出')
  assert.equal(session.policy.usedSessionBytes, first.bytes)
  assert.equal(session.policy.remainingSessionBytes, 2048 - first.bytes)
  assert.equal(session.bytes, 0)
})

test('任务分类影响自动预算，显式预览、配置和全局硬上限按优先级生效', (t) => {
  const { query, config, memory, hook } = lab(t)
  memory(...['甲', '乙', '丙'].map((id) => `订单导出${id}${'长'.repeat(66)}`))
  const preview = (text, ...args) => query('recall', '--preview', ...args, text)
  for (const [text, type, limit, maxBytes, maxTokens, count] of [
    ['订单导出是什么？', 'simple-qa', 1, 384, 96, 1],
    ['请修复订单导出异常', 'bugfix', 3, 768, 192, 2],
    ['请跨模块重构订单导出并补充测试', 'complex-dev', 3, 1024, 320, 3],
    ['订单导出', 'default', 3, 1024, 320, 3],
  ]) {
    const result = preview(text)
    assert.deepEqual(result.policy, { taskType: type, source: 'auto', limit, maxBytes, maxTokens, minScore: 2,
      sessionBytes: 2048, usedSessionBytes: 0, remainingSessionBytes: 2048, tokenEstimate: 'ceil(utf8Bytes/4)', placement: 'additionalContext' })
    assert.equal(result.selected.length, count)
    assert.equal(result.limit, limit)
    assert.equal(result.headerBytes, 87)
    assert.equal(result.bytes, 87 + count * 270)
    assert.equal(hook(text, type), result.text)
  }
  assert.equal(preview('What is export?').policy.taskType, 'simple-qa')
  assert.equal(preview('Fix export regression').policy.taskType, 'bugfix')
  assert.equal(preview('Refactor export across modules').policy.taskType, 'complex-dev')
  config({ RECALL_TASK_TYPE: 'simple-qa', RECALL_TASK_BUDGETS: { 'simple-qa': { limit: 0 } } })
  assert.equal(preview('订单导出').policy.source, 'config')
  assert.equal(hook('订单导出'), '')
  assert.equal(query('recall', '订单导出').hits.length, 3)
  config({ RECALL_LIMIT: 1, RECALL_MAX_BYTES: 512, RECALL_MAX_TOKENS: 100,
    RECALL_TASK_BUDGETS: { bugfix: { limit: 4, maxBytes: 2048, maxTokens: 101 } } })
  const capped = preview('修复订单导出', '--limit', '7')
  assert.equal(capped.policy.limit, 1)
  assert.equal(capped.policy.maxBytes, 512)
  assert.equal(capped.policy.maxTokens, 100)
  assert.equal(capped.selected.length, 1)
  config({ RECALL_TASK_BUDGETS: { bugfix: { maxTokens: capped.estimatedTokens - 1 } } })
  assert.equal(preview('修复订单导出').bytes, 0)
  config({ RECALL_TASK_TYPE: 'typo', RECALL_TASK_BUDGETS: { bugfix: { maxBytes: -1 } } })
  assert.equal(preview('修复订单导出').policy.maxBytes, 768)
})

test('只有自动召回预览可指定任务类型，临时覆盖不影响后续钩子', (t) => {
  const { query, run, config, memory, hook } = lab(t)
  memory('订单导出需复核', '订单导出需分页')
  config({ RECALL_TASK_TYPE: 'simple-qa' })
  const forced = query('recall', '--preview', '--task-type', 'complex-dev', '订单导出')
  assert.equal(forced.policy.source, 'flag')
  assert.equal(forced.selected.length, 2)
  assert.equal(query('recall', '--preview', '--task-type', 'auto', '修复订单导出').policy.taskType, 'bugfix')
  assert.equal(hook('订单导出').split('\n').length, 2)
  for (const args of [['--task-type', 'bugfix'], ['--preview', '--task-type', 'typo']]) {
    run(['recall', ...args, '订单导出', '--json'], undefined, 2)
  }
})

test('曝光、真实读取、同会话反馈分开计量，日志不保存正文及原始会话，过期按日清理', (t) => {
  const { memory, hook, run, query, effects, file } = lab(t)
  memory('订单导出要分页')
  const prompt = '订单导出 private-text'
  const first = hook(prompt)
  const second = hook(prompt, 'another')
  query('usage', 'memory', 'm-0', '--session', 'private-session')
  run(['hook', '--tool', 'zcode'], { hook_event_name: 'PostToolUseFailure', tool_name: 'Read', error: 'private-error', session_id: 'private-session' })
  const res = effects()
  const [row] = res.items
  assert.match(row.knowledgeId, /^memory:m-0@[0-9a-f]{12}$/)
  assert.equal(row.exposures, 2)
  assert.equal(row.readSessions, 1)
  assert.equal(row.observedSessions, 1)
  assert.equal(row.failedSessions, 1)
  assert.equal(row.bytes + res.fixedBytes, Buffer.byteLength(first) + Buffer.byteLength(second))
  const dir = file('stats/recalls')
  const log = fs.readFileSync(path.join(dir, fs.readdirSync(dir)[0]), 'utf8')
  assert.doesNotMatch(JSON.stringify(res) + log, /private-|分页|another|nebis-budget-/)
  const stale = path.join(dir, '2000-01-01.jsonl')
  fs.writeFileSync(stale, '{}\n')
  assert.equal(query('gc').counts.recalls, 1)
  assert(fs.existsSync(stale))
  query('gc', '--write')
  assert(!fs.existsSync(stale))
  assert.equal(effects().items.length, 1)
})

test('滚动预算计入每次提示头，预览可指定会话，选择前跳过超长和已读版本', (t) => {
  const { memory, hook, query, config } = lab(t)
  memory('订单导出必须分页', '财务结账需要复核')
  const preview = (text) => query('recall', '--preview', '--session', 'private-session', '--tool', 'zcode', text)
  const a = preview('订单导出')
  const b = preview('财务结账')
  config({ RECALL_SESSION_BYTES: a.bytes + b.bytes - 1 })
  assert.equal(Buffer.byteLength(hook('订单导出')), a.bytes)
  assert.equal(preview('财务结账').bytes, 0)
  assert.equal(hook('财务结账'), '')
  config({ RECALL_LIMIT: 1 })
  memory('订单导出分页成功', '订单导出分页文件' + '长'.repeat(450))
  assert.match(hook('订单导出分页', 'fresh'), /分页成功/)
  query('usage', 'memory', 'm-0', '--session', 'read-only')
  assert.equal(hook('订单导出分页', 'read-only'), '')
  memory('订单导出分页版本二')
  assert.match(hook('订单导出分页', 'read-only'), /版本二/)
})

test('语义不同的运算符不应去重，已陈述的短规则不再回灌', (t) => {
  const { memory, hook, query } = lab(t)
  memory('订单数量 > 0', '订单数量 < 0')
  assert.equal(query('recall', '订单数量').hits.length, 2)
  memory('订单需要分页')
  assert.equal(hook('请按订单需要分页来做'), '')
})

test('明确读取前的失败不可当作读取后的反馈，多类信号在同会话只算一次', (t) => {
  const { hook, memory, query, run, effects } = lab(t)
  memory('订单导出需要复核')
  hook('订单导出')
  const fail = () => run(['hook', '--tool', 'zcode'], { hook_event_name: 'PostToolUseFailure', tool_name: 'Read', error: 'broken', session_id: 'private-session' })
  fail()
  query('usage', 'memory', 'm-0', '--session', 'private-session')
  const row = () => effects().items[0]
  assert.equal(row().readSessions, 1)
  assert.equal(row().postReadFlaggedSessions, 0)
  fail()
  hook('不对，应该按新的要求处理')
  assert.equal(row().postReadFlaggedSessions, 1)
  assert.equal(row().postReadSessions, 1)
})

test('任务里写出技能主题仍需给入口，实际打开后按当前正文版本跳过', (t) => {
  const { file, hook, run, effects } = lab(t)
  const dir = file('skills/orders')
  fs.mkdirSync(dir, { recursive: true })
  const body = path.join(dir, 'SKILL.md')
  const write = (revision) => fs.writeFileSync(body, `---\nname: orders\ndescription: 订单导出\ntier: domain\n---\n${revision}`)
  write('第一版')
  assert.match(hook('订单导出'), /orders\/SKILL.md/)
  run(['hook', '--tool', 'zcode'], { hook_event_name: 'PostToolUse', tool_name: 'Read', session_id: 'private-session', tool_input: { file_path: body } })
  assert.equal(effects().items[0].readSessions, 1)
  assert.equal(hook('订单导出'), '')
  write('第二版')
  assert.match(hook('订单导出'), /orders\/SKILL.md/)
  assert.equal(effects().items.length, 2)
})
