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
