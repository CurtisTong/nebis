import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { environmentReader } from '../../dsh/index.js'
import { createShortcuts } from '../../dsh/shortcuts.js'
import { governanceReview } from '../src/governance.mjs'
import { memoryHash } from '../src/store.mjs'

const cli = fileURLToPath(new URL('../bin/nebis.mjs', import.meta.url))
function sandbox(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'nebis-govern-')))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const cwd = path.join(root, 'repo')
  const home = path.join(root, 'home')
  fs.mkdirSync(cwd)
  fs.mkdirSync(home)
  const env = { HOME: home, USERPROFILE: home, PATH: process.env.PATH }
  const run = (args, data) => {
    const result = spawnSync(process.execPath, [cli, ...args, '--scope', 'project', '--json'], {
      cwd, env, encoding: 'utf8', input: JSON.stringify(data ?? {}),
    })
    return { ok: result.status === 0, code: result.status, value: JSON.parse(result.stdout), error: result.stderr || result.stdout }
  }
  assert(run(['init']).ok)
  const file = path.join(cwd, '.nebis', 'memory.jsonl')
  const add = (id, claim, extra = {}) => {
    const row = { id, claim, project: cwd, kind: 'rule', ts: new Date().toISOString(), status: 'merged',
      evidence: [{ session: id, step: 0, signal: 'S2' }], ...extra }
    fs.appendFileSync(file, JSON.stringify(row) + '\n')
    return `memory:${id}@${memoryHash(row)}`
  }
  return { file, add, cwd, run, shortcuts: createShortcuts({ scope: 'project', run }) }
}

const ok = (result) => {
  assert(result.ok, result.error)
  return result.value
}

test('知识面板只读汇总，按需检查来源，合并后可恢复并验证历史与失效令牌', async (t) => {
  const { file, add, run, shortcuts } = sandbox(t)
  const a = add('one', '订单导出保留字段顺序')
  const b = add('two', '订单导出保留字段顺序')
  add('old', '复核旧字段', { validUntil: '2024-01-01' })
  add('java8', '本项目使用 JDK 8。')
  add('java17', '本项目使用 JDK 17。')
  const before = fs.readFileSync(file)
  const report = ok(run(['knowledge'])).governance
  assert.equal(report.first.kind, 'conflict')
  for (const kind of ['duplicate', 'conflict', 'expired', 'uncertain']) assert(report.items.some((i) => i.kind === kind))
  assert.doesNotMatch(JSON.stringify(report), /订单导出|JDK/)
  assert.equal(ok(await shortcuts.governInspect([a, b])).sources.length, 2)
  assert(!(await shortcuts.governInspect([a.replace('one', 'none')])).ok)
  const decision = { ids: [a, b], action: 'merge', text: '订单导出按原字段顺序输出', reason: '重复规则' }
  const preview = ok(await shortcuts.governPreview(decision))
  assert.deepEqual(fs.readFileSync(file), before)
  ok(await shortcuts.governConfirm(preview.token))
  assert(!(await shortcuts.governConfirm(preview.token)).ok)
  const history = ok(await shortcuts.knowledge()).governance.history
  assert(history.some((entry) => entry.id === b && entry.canRestore))
  const recovery = ok(await shortcuts.governPreview({ ids: [b], action: 'restore', reason: '核对恢复' }))
  assert.deepEqual(recovery.restored.map((row) => row.id), [a, b])
  ok(await shortcuts.governConfirm(recovery.token))
  const restored = ok(run(['knowledge'])).governance
  assert(restored.items.some((row) => row.kind === 'duplicate'))
  assert(!restored.history.some((entry) => entry.canRestore))
  const pause = ok(await shortcuts.governPreview({ ids: [a], action: 'pause', reason: '临时暂停' }))
  ok(await shortcuts.governConfirm(pause.token))
  assert.equal(ok(await shortcuts.knowledge()).governance.policies[0].id, a)
  const resume = ok(await shortcuts.governPreview({ ids: [a], action: 'resume', reason: '重新评估完成' }))
  ok(await shortcuts.governConfirm(resume.token))
  assert.deepEqual(ok(await shortcuts.knowledge()).governance.policies, [])
})

test('单次曝光、同一会话和缺采用凭证不足以建议降权', (t) => {
  const { cwd } = sandbox(t)
  const id = 'memory:a@0123456789ab'
  const current = new Map([[id, { memory: { id: 'a', claim: '保留已有配置' }, state: 'active' }]])
  const versions = [{ knowledgeId: id, state: 'active', staleReasons: [], tasks: { acceptance: { known: 0 } } }]
  const tasks = []
  const groups = new Map()
  const kind = () => governanceReview('project', cwd, { current, versions, tasks, groups, warnings: new Set(), now: Date.now(), days: 30 }).first
  function record(session, adopted = true, tool = 'zcode') {
    const key = tasks.length
    groups.set(key, { project: cwd, session, source: 'native-hook', tool })
    tasks.push({ id: key, tool, accepted: false, adoptedIds: adopted ? [id] : [], feedback: [{ status: 'rejected', source: 'manual', knowledgeId: id }] })
  }
  record('one')
  record('one')
  record('two', false)
  record('other', true, 'claude-code')
  assert.equal(kind().kind, 'uncertain')
  record('three')
  assert.equal(kind().action, 'demote')
  record('four')
  assert.equal(kind().action, 'pause')
  record('five')
  record('six')
  assert.equal(kind().action, 'archive')
})

test('宿主只核对模型与项目依赖摘要，文件删除、替换和模型切换均须复评', (t) => {
  const { cwd } = sandbox(t)
  const selection = { provider: 'local', model: 'fixture' }
  const env = environmentReader(cwd, () => selection)
  const original = env()
  const file = path.join(cwd, 'package-lock.json')
  fs.writeFileSync(file, '{"v":1}')
  const added = env()
  assert.match(added, /^[a-f0-9]{64}$/)
  assert.notEqual(added, original)
  fs.writeFileSync(file, '{"v":2}')
  assert.notEqual(env(), added)
  fs.unlinkSync(file)
  assert.equal(env(), original)
  selection.model = 'other'
  assert.notEqual(env(), original)
  selection.provider = ''
  assert.equal(env(), null)
})
