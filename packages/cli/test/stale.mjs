import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { buildStale, cmdStale } from '../dist/stale.js'
import { memoryHash } from '../dist/store.js'
import { sha256 } from '../dist/util.js'

function sandbox(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nebis-stale-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const cwd = path.join(root, 'project')
  const home = path.join(root, 'home')
  fs.mkdirSync(home)
  t.mock.method(os, 'homedir', () => home)
  fs.mkdirSync(path.join(cwd, '.nebis'), { recursive: true })
  const write = (name, value) => fs.writeFileSync(path.join(cwd, name), typeof value === 'string' ? value : JSON.stringify(value))
  return { cwd, home, write }
}

const now = Date.parse('2026-05-10T00:00:00Z')
const memory = { id: 'm-test', ts: '2025-01-01', status: 'merged', claim: 'private-claim' }
const knowledgeId = `memory:${memory.id}@${memoryHash(memory)}`

test('有效期包含当天，使用记录只匹配当前版本，排除退役和未来生效条目', (t) => {
  const { cwd, write } = sandbox(t)
  const rows = [memory, { ...memory, id: 'old', validUntil: '2026-05-09' },
    { ...memory, id: 'today', validUntil: '2026-05-10', ts: '2026-05-09' },
    { ...memory, id: 'future', validFrom: '2026-06-01' }, { ...memory, id: 'gone', status: 'retired' }]
  const text = rows.map((r) => JSON.stringify(r)).join('\n') + '\n'
  write('.nebis/memory.jsonl', text)
  const use = { scope: 'project', kind: 'memory', name: memory.id, ts: '2026-05-09', version: 'aaaaaaaaaaaa' }
  write('.nebis/usage.jsonl', use)
  const report = buildStale('project', cwd, { now })
  assert.equal(report.checked, 3)
  assert.deepEqual(report.items.map((i) => i.reasons), [['inactive'], ['expired', 'inactive']])
  write('.nebis/usage.jsonl', { ...use, version: memoryHash(memory) })
  assert.equal(buildStale('project', cwd, { now }).total, 1)
  assert.equal(fs.readFileSync(path.join(cwd, '.nebis/memory.jsonl'), 'utf8'), text)
  assert.doesNotMatch(JSON.stringify(report), /private-claim/)
  const output = t.mock.method(process.stdout, 'write', () => true)
  cmdStale({ locale: 'zh', scope: 'project' }, [], cwd)
  assert.match(output.mock.calls[0].arguments[0], /过期复核/)
  cmdStale({ json: true, scope: 'project', days: '7' }, [], cwd)
  const json = JSON.parse(output.mock.calls[1].arguments[0])
  assert.equal(json.window.days, 7)
  assert.equal(json.total, json.items.length)
})

test('明示基准按声明和文件原始字节比较，拒绝越界、符号链接和无效哈希', (t) => {
  const { cwd, home, write } = sandbox(t)
  write('.nebis/memory.jsonl', memory)
  write('package.json', { devDependencies: { demo: '^1' } })
  write('config', 'ok')
  const file = 'baseline.json'
  const run = () => buildStale('project', cwd, { now, file })
  const baseline = (files) => write(file, { items: [{ knowledgeId, dependencies: { demo: '^1' }, files }] })
  baseline({ config: sha256('ok') })
  assert.deepEqual(run().items[0].reasons, ['inactive'])
  write('package.json', { dependencies: { demo: '^2' } })
  write('config', 'changed')
  assert.deepEqual(run().items[0].reasons, ['dependency-changed', 'file-changed', 'inactive'])
  fs.symlinkSync(home, path.join(cwd, 'link'))
  for (const name of ['../home/data', path.join(home, 'data'), 'link/data']) {
    baseline({ [name]: sha256('ok') })
    assert.throws(run)
  }
  baseline({ config: 'broken' })
  assert.throws(run)
  assert.throws(() => buildStale('project', cwd, { file: '../home/data' }))
})

test('读取生成的 nebis-memory 技能算作其中记忆的使用，不把它误判为 inactive', (t) => {
  const { cwd, write } = sandbox(t)
  write('.nebis/memory.jsonl', memory)
  const skillVersion = 'abcdef123456'
  write('.nebis/usage.jsonl', {
    scope: 'project', kind: 'skill', name: 'nebis-memory', version: skillVersion, ts: '2026-05-09',
  })
  write('.nebis/ledger.jsonl', {
    ts: '2026-05-08', scope: 'project', event: 'skill:write', skill: 'nebis-memory', reason: 'memory-export',
    after: skillVersion, memoryIds: [memory.id],
  })
  const report = buildStale('project', cwd, { now })
  assert.equal(report.items.find((item) => item.knowledgeId === knowledgeId), undefined, JSON.stringify(report.items))
})

test('旧版或无成员映射的 nebis-memory 读取保留未知，不把记忆判为 inactive', (t) => {
  const { cwd, write } = sandbox(t)
  write('.nebis/memory.jsonl', memory)
  write('.nebis/usage.jsonl', {
    scope: 'project', kind: 'skill', name: 'nebis-memory', version: 'abcdef123456', ts: '2026-05-09',
  })
  const report = buildStale('project', cwd, { now })
  assert.equal(report.items.find((item) => item.knowledgeId === knowledgeId), undefined, JSON.stringify(report.items))
})

test('其他作用域或夹具的 nebis-memory 读取不算本库使用', (t) => {
  const { cwd, write } = sandbox(t)
  write('.nebis/memory.jsonl', memory)
  const skillVersion = 'abcdef123456'
  write('.nebis/usage.jsonl',
    JSON.stringify({ scope: 'user', kind: 'skill', name: 'nebis-memory', version: skillVersion, ts: '2026-05-09' }) + '\n')
  write('.nebis/ledger.jsonl', {
    ts: '2026-05-08', scope: 'project', event: 'skill:write', skill: 'nebis-memory', reason: 'memory-export',
    after: skillVersion, memoryIds: [memory.id],
  })
  const report = buildStale('project', cwd, { now })
  assert.equal(report.items.find((item) => item.knowledgeId === knowledgeId)?.reasons.includes('inactive'), true, JSON.stringify(report.items))
})
