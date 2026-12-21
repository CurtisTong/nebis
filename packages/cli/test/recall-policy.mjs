import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { exposureWindow } from '../src/exposure-key.mjs'

const bin = fileURLToPath(new URL('../bin/nebis.mjs', import.meta.url))
function lab(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nebis-budget-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const cwd = path.join(root, 'project')
  const home = path.join(root, 'home')
  for (const dir of [cwd, home]) fs.mkdirSync(dir)
  const env = { ...process.env, HOME: home, USERPROFILE: home }
  delete env.DSH_PROFILE_DIR
  delete env.NEBIS_TEAM_DIR
  function run(args, input, status = 0) {
    const p = spawnSync(process.execPath, [bin, ...args], { cwd, env, input: JSON.stringify(input), encoding: 'utf8' })
    assert.equal(p.status, status, `${args.join(' ')} ${p.stderr} ${p.stdout.slice(0, 200)}`)
    return p.stdout.trim() && JSON.parse(p.stdout)
  }
  const query = (...args) => run([...args, '--json'])
  const file = (p) => path.join(cwd, '.nebis', p)
  const config = (fields) => fs.writeFileSync(file('config.json'), JSON.stringify(fields))
  const memory = (...claims) => fs.writeFileSync(file('memory.jsonl'), claims.map((claim, i) => JSON.stringify({
    id: `m-${i}`, claim, status: 'merged',
  })).join('\n') + '\n')
  const hook = (prompt, session = 'private-session', tool = 'zcode') => run(['hook', '--tool', tool], {
    hook_event_name: 'UserPromptSubmit', prompt, session_id: session, cwd,
  })?.hookSpecificOutput?.additionalContext ?? ''
  query('init')
  return { cwd, home, run, query, file, config, memory, hook }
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
  const { hook, memory, file, query } = lab(t)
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
    assert.equal(query('effects').items[0].exposures, count)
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
    // 同一组样本旧版每轮 126 字节提示头、三条各 270 字节，共 936 字节。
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
  const { memory, hook, run, query, file } = lab(t)
  memory('订单导出要分页')
  const prompt = '订单导出 private-text'
  const first = hook(prompt)
  const second = hook(prompt, 'another')
  query('usage', 'memory', 'm-0', '--session', 'private-session')
  run(['hook', '--tool', 'zcode'], { hook_event_name: 'PostToolUseFailure', tool_name: 'Read', error: 'private-error', session_id: 'private-session' })
  const effects = query('effects')
  const [row] = effects.items
  assert.match(row.knowledgeId, /^memory:m-0@[0-9a-f]{12}$/)
  assert.equal(row.exposures, 2)
  assert.equal(row.readSessions, 1)
  assert.equal(row.observedSessions, 1)
  assert.equal(row.failedSessions, 1)
  assert.equal(row.bytes + effects.fixedBytes, Buffer.byteLength(first) + Buffer.byteLength(second))
  const dir = file('stats/recalls')
  const log = fs.readFileSync(path.join(dir, fs.readdirSync(dir)[0]), 'utf8')
  assert.doesNotMatch(JSON.stringify(effects) + log, /private-|分页|another|nebis-budget-/)
  const stale = path.join(dir, '2000-01-01.jsonl')
  fs.writeFileSync(stale, '{}\n')
  assert.equal(query('gc').counts.recalls, 1)
  assert(fs.existsSync(stale))
  query('gc', '--write')
  assert(!fs.existsSync(stale))
  assert.equal(query('effects').items.length, 1)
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
  const { hook, memory, query, run } = lab(t)
  memory('订单导出需要复核')
  hook('订单导出')
  const fail = () => run(['hook', '--tool', 'zcode'], { hook_event_name: 'PostToolUseFailure', tool_name: 'Read', error: 'broken', session_id: 'private-session' })
  fail()
  query('usage', 'memory', 'm-0', '--session', 'private-session')
  const row = () => query('effects').items[0]
  assert.equal(row().readSessions, 1)
  assert.equal(row().postReadFlaggedSessions, 0)
  fail()
  hook('不对，应该按新的要求处理')
  assert.equal(row().postReadFlaggedSessions, 1)
  assert.equal(row().postReadSessions, 1)
})


test('任务里写出技能主题仍需给入口，实际打开后按当前正文版本跳过', (t) => {
  const { file, hook, run, query } = lab(t)
  const dir = file('skills/orders')
  fs.mkdirSync(dir, { recursive: true })
  const body = path.join(dir, 'SKILL.md')
  const write = (revision) => fs.writeFileSync(body, `---\nname: orders\ndescription: 订单导出\ntier: domain\n---\n${revision}`)
  write('第一版')
  assert.match(hook('订单导出'), /orders\/SKILL.md/)
  run(['hook', '--tool', 'zcode'], { hook_event_name: 'PostToolUse', tool_name: 'Read', session_id: 'private-session', tool_input: { file_path: body } })
  assert.equal(query('effects').items[0].readSessions, 1)
  assert.equal(hook('订单导出'), '')
  write('第二版')
  assert.match(hook('订单导出'), /orders\/SKILL.md/)
  assert.equal(query('effects').items.length, 2)
})


test('单条版本实测只影响相近候选，预览、撤销和样本不足均不污染存量', (t) => {
  const { query, run, file, memory, hook, config } = lab(t)
  memory('订单导出使用游标', '订单导出使用分页')
  const text = '订单导出'
  const preview = () => query('recall', '--preview', text).selected
  const id = preview()[1].knowledgeId
  const pair = (taskId) => {
    const common = { model: 'private', passed: true, acceptance: 'check', humanMinutes: 0, corrections: 0 }
    return { taskId, knowledgeIds: [id], baseline: { ...common, tokens: 200 }, candidate: { ...common, tokens: 120 } }
  }
  const path = file('pairs.json')
  const data = { source: 'example', overhead: { tokens: 1, humanMinutes: 0 }, pairs: ['a','b','c'].map(pair) }
  const save = () => fs.writeFileSync(path, JSON.stringify(data))
  const args = ['ranking', '--file', path]
  save()
  run([...args, '--write', '--json'], undefined, 2)
  data.source = 'real'
  save()
  assert.equal(query(...args).items[0].reason, 'lower-cost')
  assert.equal(query('ranking').items.length, 0)
  query(...args, '--write')
  assert.equal(preview()[0].knowledgeId, id)
  assert.equal(query('recall', text).hits[0].id, 'm-0')
  config({ RECALL_LIMIT: 1 })
  assert.match(hook(text), /游标/)
  assert.doesNotMatch(fs.readFileSync(file('stats/recall-ranking.json'), 'utf8'), /private|订单|check/)
  data.pairs = data.pairs.map((item, index) => ({ ...item, taskId: 'a', round: index + 1 }))
  save()
  run([...args, '--write', '--json'], undefined, 3)
  assert.equal(preview()[0].knowledgeId, id)
  memory('订单导出使用分片', '订单导出使用分页')
  assert.doesNotMatch(hook(text, 'new'), /分片/)
  assert.equal(query(...args).items[0].reason, 'version-mismatch')
  query('ranking', '--uninstall', '--write')
  assert.deepEqual(query('ranking').items, [])
})

function rankingLab(t) {
  const labData = lab(t)
  const { memory, file, query } = labData
  memory('订单导出需复核', '订单导出需分页')
  const preview = (text = '修复订单导出', ...flags) => query('recall', '--preview', ...flags, text)
  const ids = preview().selected.map((item) => item.knowledgeId)
  const data = file('pairs.json')
  const batch = (...groups) => {
    const baseline = { model: 'private', acceptance: 'check', passed: true, humanMinutes: 0, corrections: 0, tokens: 100 }
    const pairs = groups.flatMap(([id, tokens, tasks = 3], i) => Array.from({ length: tasks }, (_, j) => ({
      taskId: `private-${i}-${j}`, knowledgeIds: [id], baseline, candidate: { ...baseline, tokens },
    })))
    fs.writeFileSync(data, JSON.stringify({ source: 'real', overhead: { tokens: 0, humanMinutes: 0 }, pairs }))
    return ['--file', data]
  }
  const snapshot = (type) => file(`stats/recall-ranking${type ? `.${type}` : ''}.json`)
  const rank = (type, ...args) => query('ranking', ...(type ? ['--task-type', type] : []), ...args)
  return { ...labData, preview, ids, batch, snapshot, rank }
}

test('整批场景按知识版本覆盖全局，证据不足逐条回退，手动查询和其他场景不变', (t) => {
  const { preview, ids: [a, b], batch, snapshot, rank, hook, query, config, run } = rankingLab(t)
  const manual = () => query('recall', '修复订单导出')
  rank(null, ...batch([a, 130], [b, 120]), '--write')
  const global = fs.readFileSync(snapshot(), 'utf8')
  const initial = manual()
  const args = batch([a, 140, 5], [b, 40, 2])
  const proposed = rank('bugfix', ...args)
  assert.equal(proposed.taskType, 'bugfix')
  assert.equal(proposed.mode, 'preview')
  assert.deepEqual(proposed.items.map((row) => row.reason).sort(), ['higher-cost', 'insufficient'])
  assert.deepEqual(rank('bugfix').items, [])
  assert(!fs.existsSync(snapshot('bugfix')))
  assert.equal(preview().selected.length, 2)
  const saved = rank('bugfix', ...args, '--write')
  assert.equal(saved.mode, 'saved')
  assert.deepEqual(rank('bugfix').items, saved.items.filter((row) => row.manualOnly))
  const bugfix = preview()
  assert.equal(bugfix.decision.skipped['manual-only'], 1)
  assert.equal(bugfix.decision.manualOnly[0].knowledgeId, a)
  assert.equal(bugfix.decision.manualOnly[0].ranking.taskType, 'bugfix')
  assert.equal(bugfix.selected[0].knowledgeId, b)
  assert.equal(bugfix.selected[0].ranking.source, 'global')
  assert.equal(bugfix.selected[0].ranking.factor, 0.9)
  assert.equal(hook('修复订单导出'), bugfix.text)
  assert.doesNotMatch(bugfix.text, /bugfix|ranking|private|manualOnly/)
  assert.deepEqual(manual(), initial)
  for (const text of ['订单导出是什么？', '订单导出', '重构订单导出']) {
    assert.equal(preview(text).selected[0].knowledgeId, a)
  }
  const raw = fs.readFileSync(snapshot('bugfix'), 'utf8')
  assert.doesNotMatch(raw, /private|check|订单/)
  run(['ranking', '--task-type', 'bugfix', ...batch([a, 50, 2]), '--write', '--json'], undefined, 3)
  assert.equal(fs.readFileSync(snapshot('bugfix'), 'utf8'), raw)
  rank('default', ...batch([b, 40]), '--write')
  assert.equal(preview('订单导出').selected[0].ranking.taskType, 'default')
  assert.equal(preview('订单导出').selected[0].ranking.source, 'task-type')
  assert.equal(preview('订单导出').selected[0].knowledgeId, b)
  config({ RECALL_TASK_TYPE: 'bugfix' })
  assert.equal(hook('订单导出', 'configured'), bugfix.text)
  assert.equal(preview('修复订单导出', '--task-type', 'default').selected.length, 2)
  assert.equal(fs.readFileSync(snapshot(), 'utf8'), global)
  assert.deepEqual(manual(), initial)
})

test('场景查询、撤销、失效与错误快照独立，全局暂停可被同版本有效场景覆盖', (t) => {
  const { preview, ids: [a, b], batch, snapshot, rank, memory } = rankingLab(t)
  rank(null, ...batch([a, 200, 5]), '--write')
  for (const type of ['simple-qa', 'complex-dev', 'bugfix']) rank(type, ...batch([a, 50], [b, 120]), '--write')
  const bug = snapshot('bugfix')
  const raw = fs.readFileSync(bug, 'utf8')
  const saved = JSON.parse(raw)
  assert.equal(preview().selected[0].ranking.factor, 1.25)
  assert.equal(rank('bugfix', '--uninstall').mode, 'preview')
  assert.equal(fs.readFileSync(bug, 'utf8'), raw)
  for (const invalid of [{ created: '2000-01-01T00:00:00Z' }, { created: '2999-01-01T00:00:00Z' },
    { taskType: 'simple-qa' }, { taskType: undefined }, { items: [...saved.items, saved.items[0]] },
    { items: [{ ...saved.items[0], tasks: 2 }] }]) {
    fs.writeFileSync(bug, JSON.stringify({ ...saved, ...invalid }))
    const result = preview()
    assert.match(result.warnings[0], /bugfix/)
    assert.equal(result.selected[0].knowledgeId, b)
    assert.equal(result.decision.manualOnly[0].ranking.source, 'global')
    assert.deepEqual(rank('bugfix').items, [])
    assert.equal(preview('订单导出是什么？').selected[0].knowledgeId, a)
  }
  fs.writeFileSync(bug, raw)
  memory('订单导出需复核', '订单导出需归档')
  assert.equal(preview().selected[0].ranking, undefined)
  assert.equal(preview().selected[1].ranking.taskType, 'bugfix')
  assert.deepEqual(rank('bugfix').items.map((row) => row.knowledgeId), [b])
  memory('订单导出需复核', '订单导出需分页')
  assert.equal(rank('bugfix', '--uninstall', '--write').taskType, 'bugfix')
  assert.deepEqual(rank('bugfix').items, [])
  assert.equal(preview().selected[0].knowledgeId, b)
  assert.equal(preview('重构订单导出').selected[0].knowledgeId, a)
  rank(null, '--uninstall', '--write')
  assert.equal(preview().selected[0].knowledgeId, a)
  assert.equal(preview('重构订单导出').selected[0].ranking.taskType, 'complex-dev')
})

test('旧 v2 全局快照不迁移，用户与项目的同一版本、同一场景分别生效', (t) => {
  const { query, home, file, preview, ids: [id], batch, snapshot, rank } = rankingLab(t)
  query('init', '--scope', 'user')
  fs.copyFileSync(file('memory.jsonl'), path.join(home, '.nebis/memory.jsonl'))
  const row = { knowledgeId: id, tasks: 5, factor: 0.75, reason: 'higher-cost', evidence: {
    regressedTasks: 0, improvedPairs: 0, bothPassedTasks: 5, metric: 'money', grossSaved: -10, medianSaved: -2,
    currency: 'USD', basis: 'estimate',
  } }
  const legacy = { format: 'nebis.ranking.v2', created: new Date().toISOString(), items: [row] }
  fs.mkdirSync(path.dirname(snapshot()), { recursive: true })
  fs.writeFileSync(snapshot(), JSON.stringify(legacy))
  assert.deepEqual(rank(null).items, [row])
  assert.equal(preview().selected[1].ranking.source, 'global')
  rank('bugfix', ...batch([id, 50]), '--write')
  rank('bugfix', '--scope', 'user', ...batch([id, 120, 5]), '--write')
  assert.equal(preview().selected[0].ranking.factor, 1.25)
  assert.equal(preview('修复订单导出', '--scope', 'user').decision.manualOnly[0].knowledgeId, id)
  rank('bugfix', '--scope', 'user', '--uninstall', '--write')
  assert.equal(preview('修复订单导出', '--scope', 'user').selected[0].ranking, undefined)
  assert.equal(preview().selected[0].ranking.taskType, 'bugfix')
  assert.equal(fs.readFileSync(snapshot(), 'utf8'), JSON.stringify(legacy))
  fs.writeFileSync(snapshot(), JSON.stringify({ ...legacy, created: '2000-01-01T00:00:00Z' }))
  assert.equal(preview().selected[0].ranking.taskType, 'bugfix')
  assert.equal(preview('订单导出').selected[0].ranking, undefined)
})

test('场景在查询、文件预览和撤销前均校验参数，拒绝时不写入', (t) => {
  const { run, ids: [id], batch, snapshot } = rankingLab(t)
  const file = batch([id, 10])
  const reject = (...args) => assert.equal(run(['ranking', '--task-type', ...args, '--json'], undefined, 2).code, 2)
  for (const type of ['auto', 'unknown', '../bugfix', '']) {
    reject(type)
    reject(type, ...file)
    reject(type, '--uninstall', '--write')
  }
  for (const flags of [['--write'], ['--prices', file[1]], ['--uninstall', '--prices', file[1]],
    ['--uninstall', ...file, '--write'], ['--limit', '1'], ['--preview'], ['--file', ''], ['extra']]) {
    reject('bugfix', ...flags)
  }
  assert(!fs.existsSync(snapshot()))
  assert(!fs.existsSync(snapshot('bugfix')))
})

test('持续增耗分级降权，重复轮次不增加任务数，预览和恢复均以显式写入为界', (t) => {
  const { query, run, file, memory, hook, config } = lab(t)
  memory('订单导出需复核', '订单导出需分页')
  const first = () => query('recall', '--preview', '订单导出').selected[0]
  const id = first().knowledgeId
  const data = file('pairs.json')
  const snapshot = file('stats/recall-ranking.json')
  const args = ['ranking', '--file', data]
  const base = { model: 'private', passed: true, acceptance: 'check', humanMinutes: 1, corrections: 0, tokens: 100 }
  const pair = (taskId, tokens = 140, round = 1) => ({ taskId, round, knowledgeIds: [id], baseline: base, candidate: { ...base, tokens } })
  const preview = (...pairs) => {
    fs.writeFileSync(data, JSON.stringify({ source: 'real', overhead: { tokens: 0, humanMinutes: 0 }, pairs }))
    return query(...args).items[0]
  }
  const three = [pair('a'), pair('b'), pair('c')]
  assert.equal(preview(pair('a'), pair('a', 140, 2), pair('a', 140, 3)).factor, 1)
  assert.equal(preview(pair('a', 9000), pair('b', 90), pair('c', 90)).factor, 1)
  assert.equal(preview(pair('a', 0), pair('b'), pair('c')).factor, 1)
  const mild = preview(...three, pair('a', 140, 2), pair('a', 140, 3))
  assert.equal(mild.reason, 'higher-cost')
  assert.equal(mild.factor, 0.9)
  assert.equal(mild.evidence.bothPassedTasks, 3)
  assert.equal(mild.evidence.metric, 'tokens')
  assert.equal(mild.evidence.grossSaved, -200)
  assert.equal(mild.evidence.medianSaved, -40)
  assert(!fs.existsSync(snapshot))
  assert.equal(first().knowledgeId, id)
  query(...args, '--write')
  assert.notEqual(first().knowledgeId, id)
  assert.equal(query('recall', '订单导出').hits[1].ranking.factor, 0.9)
  assert.equal(preview(...three, pair('d'), pair('e')).factor, 0.75)
  assert.deepEqual(query('ranking').items, [mild])
  query(...args, '--write')
  const saved = fs.readFileSync(snapshot, 'utf8')
  assert.equal(JSON.parse(saved).items[0].factor, 0.75)
  assert.doesNotMatch(saved, /private|check|订单|taskId/)
  assert.equal(preview(...three.slice(0, 2), { ...pair('c'), knowledgeIds: [id, 'memory:other'] }).factor, 1)
  run([...args, '--write', '--json'], undefined, 3)
  assert.equal(fs.readFileSync(snapshot, 'utf8'), saved)
  config({ RECALL_LIMIT: 1 })
  assert.match(hook('订单导出'), /复核/)
  memory('订单导出需复核', '订单导出需归档')
  assert.match(hook('订单导出', 'new'), /归档/)
  assert.equal(preview(...three).reason, 'version-mismatch')
  query('ranking', '--uninstall')
  assert.equal(fs.readFileSync(snapshot, 'utf8'), saved)
  query('ranking', '--uninstall', '--write')
  assert.deepEqual(query('ranking').items, [])
})

test('旧快照按原有效期读取，新快照中权重和证据不一致时回到相关性排序', (t) => {
  const { query, file, memory } = lab(t)
  memory('订单导出需复核', '订单导出需分页')
  const first = () => query('recall', '--preview', '订单导出').selected[0].knowledgeId
  const knowledgeId = first()
  const item = { knowledgeId, tasks: 3, factor: 0.75, reason: 'regressed' }
  const snapshot = file('stats/recall-ranking.json')
  fs.mkdirSync(path.dirname(snapshot), { recursive: true })
  const save = (format, row, created = new Date().toISOString()) =>
    fs.writeFileSync(snapshot, JSON.stringify({ format, created, items: [row] }))
  save('nebis.ranking.v1', item)
  assert.notEqual(first(), knowledgeId)
  save('nebis.ranking.v1', item, '2000-01-01T00:00:00.000Z')
  assert.equal(first(), knowledgeId)
  save('nebis.ranking.v2', { ...item, evidence: { regressedTasks: 2, improvedPairs: 0, bothPassedTasks: 1 } })
  assert.equal(first(), knowledgeId)
  assert.match(query('ranking').warnings[0], /unreadable ranking/)
})

test('质量优先，单任务多次退化和混合质量证据均不降权', (t) => {
  const { query, file, memory } = lab(t)
  memory('订单导出需分页')
  const id = query('recall', '--preview', '订单导出').selected[0].knowledgeId
  const data = file('pairs.json')
  const pair = (taskId, before, after, round = 1) => {
    const common = { model: 'local', acceptance: 'check', humanMinutes: 1, corrections: 0 }
    return { taskId, round, knowledgeIds: [id], baseline: { ...common, passed: before, tokens: 100 },
      candidate: { ...common, passed: after, tokens: 200 } }
  }
  const assess = (...pairs) => {
    fs.writeFileSync(data, JSON.stringify({ source: 'real', overhead: { tokens: 0, humanMinutes: 0 }, pairs }))
    return query('ranking', '--file', data).items[0]
  }
  const losses = ['a', 'b', 'c', 'd', 'e'].map((id) => pair(id, true, false))
  const ties = ['x', 'y', 'z'].map((id) => pair(id, true, true))
  const gain = pair('g', false, true)
  assert.equal(assess(...losses.slice(0, 2)).factor, 1)
  assert.equal(assess(losses[0], pair('a', true, false, 2), ...ties).factor, 1)
  assert.equal(assess(...losses, gain).factor, 1)
  assert.equal(assess(...ties, gain).factor, 1.25)
  const mild = assess(...losses.slice(0, 2), ties[0])
  assert.equal(mild.reason, 'regressed')
  assert.equal(mild.evidence.regressedTasks, 2)
  assert.equal(mild.factor, 0.9)
  assert.equal(assess(...losses).factor, 0.75)
})

test('冲突的规则不自动注入，不妨碍其他候选和人工核对', (t) => {
  const { query, memory, hook } = lab(t)
  memory('本项目使用 JDK 8', '本项目使用 JDK 17', '构建环境需要检查依赖')
  const text = '本项目使用 JDK 构建环境'
  const prompt = hook(text)
  assert.doesNotMatch(prompt, /JDK/)
  assert.match(prompt, /检查依赖/)
  assert.equal(query('conflicts').total, 1)
  assert.equal(query('insights').counts.conflicts, 1)
  assert.equal(query('recall', text).hits.length, 3)
})


test('明确指定价格时按金额降权，模拟或漏价不能改变本地权重', (t) => {
  const { query, run, file, memory } = lab(t)
  memory('订单导出使用游标')
  const id = query('recall', '--preview', '订单导出').selected[0].knowledgeId
  const runData = (input, cacheRead) => ({ model: 'm', acceptance: 'check', passed: true, humanMinutes: 0, corrections: 0,
    tokens: input + cacheRead, billing: { provider: 'test', model: 'm', ts: '2026-01-01', input, cacheRead, cacheWrite: 0, output: 0 } })
  const pairs = ['a', 'b', 'c'].map((taskId) => ({ taskId, knowledgeIds: [id], baseline: runData(0, 200), candidate: runData(120, 0) }))
  fs.writeFileSync(file('pairs.json'), JSON.stringify({ source: 'real', pairs, overhead: { tokens: 0, humanMinutes: 0 } }))
  const args = ['ranking', '--file', file('pairs.json'), '--prices', file('rates.json')]
  const prices = [{ provider: 'test', model: 'm', effectiveFrom: '2026-01-01', currency: 'USD', input: 1, cacheRead: 0.1, cacheWrite: 1, output: 1 }]
  const save = (data) => fs.writeFileSync(file('rates.json'), JSON.stringify(data))
  save({ prices: [] })
  assert.equal(query(...args).items[0].factor, 1)
  save({ prices, basis: 'scenario' })
  const scoped = [...args, '--task-type', 'bugfix']
  assert.equal(query(...scoped).items[0].evidence.basis, 'scenario')
  run([...scoped, '--write', '--json'], undefined, 2)
  run([...args, '--write', '--json'], undefined, 2)
  assert.deepEqual(query('ranking').items, [])
  assert.deepEqual(query('ranking', '--task-type', 'bugfix').items, [])
  save({ prices })
  const priced = query(...scoped, '--write').items[0]
  assert.equal(priced.evidence.metric, 'money')
  assert.deepEqual(query('ranking', '--task-type', 'bugfix').items, [priced])
  assert.deepEqual(query('ranking').items, [])
  const snapshot = file('stats/recall-ranking.bugfix.json')
  const forged = JSON.parse(fs.readFileSync(snapshot))
  forged.items[0].evidence.basis = 'scenario'
  fs.writeFileSync(snapshot, JSON.stringify(forged))
  assert.deepEqual(query('ranking', '--task-type', 'bugfix').items, [])
  const item = query(...args, '--write').items[0]
  assert.equal(item.evidence.metric, 'money')
  assert.equal(item.factor, 0.9)
  assert.deepEqual(query('ranking').items, [item])
})

test('自动匹配不靠问句和操作用语凑分，保留主题、技能标签和手动查询', (t) => {
  const { memory, file, query, hook } = lab(t)
  memory('What is a cursor? How to fix invoice exports.', '为什么订单导出需要分页？', '如何解释发票校验是什么？')
  for (const text of ['What is DNS?', 'How to fix Redis?', '为什么网络断开？', '解释一下域名是什么？']) {
    assert.equal(hook(text), '')
    assert.equal(query('recall', '--preview', text).decision.action, 'skip')
    assert(query('recall', text).hits.length > 0)
  }
  assert(!fs.existsSync(file('stats/recalls')))
  assert.match(hook('为什么订单导出变慢？'), /分页/)
  assert.match(hook('How to fix invoice exports?', 'english'), /cursor/)
  fs.writeFileSync(file('memory.jsonl'), JSON.stringify({ id: 'm-tag', status: 'merged', tags: ['redis'], claim: '缓存键按租户隔离' }) + '\n')
  assert.match(hook('What is Redis?', 'tag'), /缓存键/)
  fs.writeFileSync(file('memory.jsonl'), JSON.stringify({ id: 'm-bus', status: 'merged', tags: ['CAN'], claim: '总线报文使用扩展帧' }) + '\n')
  assert.match(hook('What is CAN?', 'acronym'), /总线报文/)
  assert.equal(hook('Can you explain DNS?', 'question'), '')
})

test('持续负收益的单一候选可仅保留手动检索，预览、撤销、过期和版本变化可逆', (t) => {
  const { memory, file, query, hook } = lab(t)
  memory('订单导出要分页')
  const preview = () => query('recall', '--preview', '订单导出')
  const id = preview().selected[0].knowledgeId
  const baseline = { model: 'm', acceptance: 'same', passed: true, corrections: 1, humanMinutes: 1, tokens: 10 }
  const pair = (i, patch = {}) => ({ taskId: `t-${i}`, knowledgeIds: [id], baseline, candidate: { ...baseline, tokens: 20, ...patch } })
  const rank = (pairs, ...args) => {
    fs.writeFileSync(file('pairs.json'), JSON.stringify({ source: 'real', overhead: { tokens: 0, humanMinutes: 0 }, pairs }))
    return query('ranking', '--file', file('pairs.json'), ...args).items[0]
  }
  const four = [1, 2, 3, 4].map((i) => pair(i))
  for (const other of [{ ...pair(1), round: 2 }, pair(5, { tokens: 9 }), pair(5, { corrections: 0 }), pair(5, { humanMinutes: 0 })]) {
    assert(!rank([...four, other], '--write').manualOnly)
    assert.equal(preview().selected.length, 1)
  }
  const losses = [...four, pair(5)]
  assert.equal(rank(losses).manualOnly, true)
  assert.equal(preview().selected.length, 1)
  rank(losses, '--write')
  assert.equal(hook('订单导出'), '')
  assert.equal(hook('订单导出', 'other', 'claude-code'), '')
  assert(!fs.existsSync(file('stats/recalls')))
  assert.equal(preview().decision.skipped['manual-only'], 1)
  assert.equal(preview().text, null)
  assert.equal(query('recall', '订单导出').hits[0].ranking.manualOnly, true)
  const snapshot = file('stats/recall-ranking.json')
  const saved = JSON.parse(fs.readFileSync(snapshot))
  fs.writeFileSync(snapshot, JSON.stringify({ ...saved, created: '2000-01-01T00:00:00Z' }))
  assert.equal(preview().selected.length, 1)
  rank(losses, '--write')
  memory('订单导出要分页', '订单导出按游标查询')
  assert.equal(preview().selected.length, 1)
  assert.match(preview().text, /游标/)
  memory('订单导出要归档')
  assert.match(preview().text, /归档/)
  memory('订单导出要分页')
  query('ranking', '--uninstall', '--write')
  assert.match(hook('订单导出'), /分页/)
  assert.equal(rank(losses.map((_, i) => pair(i, { passed: false })), '--write').manualOnly, true)
  assert.equal(preview().text, null)
})

test('预览解释预算、复述、低分、已见和无匹配，不把原因写进注入或曝光', (t) => {
  const { memory, file, query, hook, config } = lab(t)
  memory('订单导出需复核')
  const preview = (text) => query('recall', '--preview', '--tool', 'zcode', '--session', 'private-session', text)
  assert.equal(preview('天气').decision.reason, 'no-match')
  assert.equal(preview('订单').decision.skipped['low-score'], 1)
  assert.equal(preview('订单导出需复核').decision.skipped.stated, 1)
  config({ RECALL_MAX_BYTES: 5 })
  assert.equal(preview('订单导出').decision.skipped.budget, 1)
  config({ RECALL_SESSION_BYTES: 0 })
  assert.equal(preview('订单导出').decision.reason, 'session-budget')
  config({})
  const planned = preview('订单导出')
  assert.equal(planned.decision.action, 'inject')
  assert.equal(hook('订单导出'), planned.text)
  assert.equal(preview('订单导出').decision.skipped.seen, 1)
  assert.doesNotMatch(planned.text, /decision|skipped|score|private/)
  const dir = file('stats/recalls')
  assert.doesNotMatch(fs.readFileSync(path.join(dir, fs.readdirSync(dir)[0]), 'utf8'), /decision|skipped|订单导出|private/)
})

test('预览不带 --tool 时不以 zcode 身份读取会话曝光，也不写假宿主', (t) => {
  const { memory, query, hook, file } = lab(t)
  memory('订单导出要分页')
  const injected = hook('订单导出')
  assert.match(injected, /分页/)
  const dir = file('stats/recalls')
  const log = () => fs.readFileSync(path.join(dir, fs.readdirSync(dir)[0]), 'utf8')
  const before = log()
  const withoutTool = query('recall', '--preview', '--session', 'private-session', '订单导出')
  assert.equal(withoutTool.policy.usedSessionBytes, 0)
  assert.equal(withoutTool.selected.length, 1)
  assert.equal(log(), before)
  const asZcode = query('recall', '--preview', '--tool', 'zcode', '--session', 'private-session', '订单导出')
  assert.equal(asZcode.policy.usedSessionBytes, Buffer.byteLength(injected))
  assert.equal(asZcode.decision.skipped.seen, 1)
  assert.equal(log(), before)
})


test('金额暂停要求同一有效价格，混合费率、证据不全和异常快照只保留保守行为', (t) => {
  const { query, memory, file } = lab(t)
  memory('订单导出需分页')
  const preview = () => query('recall', '--preview', '订单导出')
  const id = preview().selected[0].knowledgeId
  const arm = (input, cacheRead, ts) => ({ model: 'm', passed: true, humanMinutes: 0, corrections: 0,
    acceptance: 'check', tokens: input + cacheRead, billing: { provider: 'demo', model: 'm', input, cacheRead, cacheWrite: 0, output: 0, ts } })
  const pairs = ['a', 'b', 'c', 'd', 'e'].map((taskId, i) => ({ taskId, knowledgeIds: [id],
    baseline: arm(0, 100, '2026-01-01'), candidate: arm(60, 0, i === 4 ? '2026-02-01' : '2026-01-01') }))
  const rate = { provider: 'demo', model: 'm', input: 1, cacheRead: 0.1, cacheWrite: 1, output: 1, effectiveFrom: '2026-01-01', currency: 'USD' }
  const rank = (prices, ...flags) => {
    fs.writeFileSync(file('rates.json'), JSON.stringify({ prices }))
    fs.writeFileSync(file('pairs.json'), JSON.stringify({ source: 'real', pairs, overhead: { tokens: 0, humanMinutes: 0 } }))
    return query('ranking', '--file', file('pairs.json'), '--prices', file('rates.json'), ...flags).items[0]
  }
  assert(!rank([rate, { ...rate, effectiveFrom: '2026-02-01' }], '--write').manualOnly)
  assert.equal(preview().selected.length, 1)
  assert.equal(rank([rate], '--write').manualOnly, true)
  assert.equal(preview().selected.length, 0)
  const path = file('stats/recall-ranking.json')
  const saved = JSON.parse(fs.readFileSync(path))
  delete saved.items[0].manualOnly
  fs.writeFileSync(path, JSON.stringify(saved))
  assert.equal(preview().selected.length, 1)
  saved.items[0].manualOnly = true
  saved.items[0].tasks = 8
  fs.writeFileSync(path, JSON.stringify(saved))
  assert.equal(preview().selected.length, 1)
  assert.match(preview().warnings[0], /unreadable ranking/)
  delete pairs[0].candidate.billing
  assert(!rank([rate]).manualOnly)
})
