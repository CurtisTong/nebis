import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { translateHook } from '../src/hook.mjs'
import { normalize } from '../src/record.mjs'

const billing = { provider: 'anthropic', model: 'claude-test', input: 7, cacheRead: 20, cacheWrite: 0, output: 4 }
const usage = { input_tokens: 7, cache_read_input_tokens: 20, cache_creation_input_tokens: 0, output_tokens: 4 }
const requestId = 'private-request'
const digest = createHash('sha256').update(requestId).digest('hex')
const assistant = { type: 'assistant', requestId, message: { id: 'm1', model: billing.model, usage, content: 'private-output' } }

function sandbox(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nebis-billing-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const home = path.join(root, 'home')
  const cwd = path.join(root, 'repo')
  for (const dir of [home, cwd]) fs.mkdirSync(dir)
  const env = { ...process.env, HOME: home, USERPROFILE: home }
  delete env.DSH_PROFILE_DIR
  delete env.NEBIS_REMOTE_DIR
  delete env.NEBIS_TEAM_DIR
  const bin = fileURLToPath(new URL('../bin/nebis.mjs', import.meta.url))
  const run = (args, row) => {
    const result = spawnSync(process.execPath, [bin, ...args], { cwd, env, input: JSON.stringify(row), encoding: 'utf8' })
    assert.equal(result.status, 0, result.stderr)
  }
  const transcript = (...entries) => {
    const file = path.join(root, 'transcript.jsonl')
    fs.writeFileSync(file, entries.map((e) => typeof e === 'string' ? e : JSON.stringify(e)).join('\n'))
    return { transcript_path: file, session_id: 'claude', hook_event_name: 'SessionEnd' }
  }
  return { run, transcript, cwd }
}

test('只保留完整计费、独立验收、实测时间和请求摘要', () => {
  const row = normalize({ billing: { ...billing, requestId, key: 'private-key' }, accepted: false, humanMinutes: 0, tokens: { in: 27, out: 4 } })
  assert.deepEqual(row.billing, billing)
  assert.equal(row.requestId, digest)
  assert.equal(row.accepted, false)
  assert.equal(row.humanMinutes, 0)
  assert.deepEqual(row.tokens, { in: 27, out: 4 })
  assert.doesNotMatch(JSON.stringify(row), /private-/)
  for (const bad of [undefined, null, '0', -1, 0.5, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
    assert.equal(normalize({ billing: { ...billing, cacheWrite: bad } }).billing, undefined)
  }
  for (const bad of ['', 'not a model', 'sk-private-key', 'https://private/path', {}, 'a'.repeat(300)]) {
    assert.equal(normalize({ billing: { ...billing, model: bad } }).billing, undefined)
  }
  for (const bad of [undefined, '2', -1, null, Infinity]) {
    const invalid = normalize({ accepted: 'true', humanMinutes: bad, requestId: {} })
    for (const key of ['accepted', 'humanMinutes', 'requestId', 'billing']) assert(!Object.hasOwn(invalid, key))
  }
})

test('Claude 同一请求重复块只算一次，多请求同模型累加，累计快照不叠加', (t) => {
  const { transcript } = sandbox(t)
  const read = (...entries) => normalize(translateHook(transcript(...entries), { tool: 'claude-code' }))
  const second = { ...assistant, requestId: 'r2', message: { ...assistant.message, id: 'm2' } }
  const row = read(assistant, assistant, second)
  assert.deepEqual(row.billing, { ...billing, input: 14, cacheRead: 40, output: 8 })
  assert.deepEqual(row.tokens, { in: 14, out: 8 })
  assert.equal(row.requestId, undefined)
  assert.equal(row.accepted, undefined)
  const snapshot = { type: 'cost-state', modelUsage: { 'claude-test': { inputTokens: 7, outputTokens: 4, cacheCreationInputTokens: 0, cacheReadInputTokens: 20 } } }
  assert.deepEqual(read(snapshot, snapshot).billing, billing)
  assert.deepEqual(read(assistant, snapshot).billing, billing)
  const mixed = read(assistant, { ...second, message: { ...second.message, model: 'other' } })
  assert.equal(mixed.billing, undefined)
  assert.deepEqual(mixed.tokens, { in: 14, out: 8 })
  assert.equal(read(assistant, { ...second, message: { ...second.message, usage: { input_tokens: 8 } } }).billing, undefined)
  assert.equal(read(assistant, '{').billing, undefined)
  assert.equal(read({ type: 'user', message: assistant.message }).billing, undefined)
})

test('ZCode 只取宿主顶层明确用量，工具输出和结束事件不能代替验收', () => {
  const read = (fields) => normalize(translateHook({ hook_event_name: 'Stop', ...fields }, { tool: 'zcode' }))
  const row = read({ model: billing.model, provider: billing.provider, usage, request_id: requestId, accepted: true, humanMinutes: 1.25 })
  assert.deepEqual(row.billing, billing)
  assert.equal(row.requestId, digest)
  assert.equal(row.accepted, true)
  assert.equal(row.humanMinutes, 1.25)
  const empty = read({ tool_response: { billing, requestId, accepted: true }, duration_ms: 60000 })
  for (const key of ['billing', 'accepted', 'humanMinutes', 'requestId']) assert(!Object.hasOwn(empty, key))
})

test('隔离 CLI 写入只留摘要，缺失计费时仍留普通记录', (t) => {
  const { run, cwd, transcript } = sandbox(t)
  run(['init'])
  run(['hook', '--tool', 'claude-code'], transcript({ type: 'user', message: { content: 'private-prompt' } }, assistant, assistant))
  run(['record', '--source', 'plugin'], { session: 'plugin', billing: { ...billing, cacheWrite: null }, requestId, accepted: false, humanMinutes: 1.25 })
  const dir = path.join(cwd, '.nebis', 'queue')
  const text = fs.readdirSync(dir).filter((f) => f.endsWith('.jsonl')).map((f) => fs.readFileSync(path.join(dir, f), 'utf8')).join('')
  assert.doesNotMatch(text, /private-/)
  const rows = text.trim().split('\n').map(JSON.parse)
  assert.equal(rows.length, 2)
  assert.deepEqual(rows[0].billing, billing)
  assert.equal(rows[0].accepted, undefined)
  assert.equal(rows[1].billing, undefined)
  assert.equal(rows[1].accepted, false)
  assert.equal(rows[1].humanMinutes, 1.25)
  for (const row of rows) assert.equal(row.requestId, digest)
})


test('已含缓存的输入先扣除读写，无法核对时不计价', () => {
  const read = (input, inputIncludesCache) => normalize({ billing: { ...billing, input, inputIncludesCache } }).billing
  assert.deepEqual(read(27, true), billing)
  assert.deepEqual(read(7, false), billing)
  assert.equal(read(7, true), undefined)
  assert.equal(read(27, 'true'), undefined)
})
