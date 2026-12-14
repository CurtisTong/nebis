import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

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
  return { cwd, run, query, file, config, memory, hook }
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
