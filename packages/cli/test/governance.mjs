import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { environmentReader } from '../../dsh/dist/index.js'
import { createShortcuts } from '../../dsh/dist/shortcuts.js'
import { governanceReview } from '../dist/governance.js'
import { memoryHash } from '../dist/store.js'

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
  const raw = (args, data) => {
    const result = spawnSync(process.execPath, [cli, ...args], {
      cwd, env, encoding: 'utf8', input: data === undefined ? undefined : JSON.stringify(data),
    })
    let value = null
    try { value = result.stdout ? JSON.parse(result.stdout) : null } catch { /* text output */ }
    return { ok: result.status === 0, code: result.status, value, text: result.stdout, error: result.stderr || result.stdout }
  }
  assert(run(['init']).ok)
  const file = path.join(cwd, '.nebis', 'memory.jsonl')
  const add = (id, claim, extra = {}) => {
    const row = { id, claim, project: cwd, kind: 'rule', ts: new Date().toISOString(), status: 'merged',
      evidence: [{ session: id, step: 0, signal: 'S2' }], ...extra }
    fs.appendFileSync(file, JSON.stringify(row) + '\n')
    return `memory:${id}@${memoryHash(row)}`
  }
  return { file, add, cwd, run, raw, shortcuts: createShortcuts({ scope: 'project', run }) }
}

const ok = (result) => {
  assert(result.ok, result.error)
  return result.value
}

function commandArgs(command) {
  return (command.match(/(?:--[^=\s]+="[^"]*")|'[^']*'|"[^"]*"|\S+/g) || []).slice(1).map((token) => {
    const inline = token.match(/^(--[^=]+)="([^"]*)"$/)
    if (inline) return `${inline[1]}=${inline[2]}`
    return token.startsWith("'") || token.startsWith('"') ? token.slice(1, -1) : token
  })
}

const withText = (command, placeholder, text) => command.replace(`--text="<${placeholder}>"`, `--text=${JSON.stringify(text)}`)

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
  assert.match(kind().nextCommand, /--action demote --id memory:a@0123456789ab --reason "negative-evidence" --json$/)
  record('four')
  assert.equal(kind().action, 'pause')
  assert.match(kind().nextCommand, /--action pause --id memory:a@0123456789ab --reason "negative-evidence" --json$/)
  record('five')
  record('six')
  assert.equal(kind().action, 'archive')
  assert.match(kind().nextCommand, /--action archive --id memory:a@0123456789ab --reason "negative-evidence" --json$/)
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

test('P1-07 重复/过期建议可预览、确认、留审计并进入 priority/today', (t) => {
  const { file, add, run, raw } = sandbox(t)
  const a = add('dup-a', '订单导出保留字段顺序')
  const b = add('dup-b', '订单导出保留字段顺序。')
  const c = add('near-a', '部署前必须检查健康探针')
  const d = add('near-b', '部署前检查健康探针')
  const expired = add('old', '复核旧字段', { validUntil: '2024-01-01' })
  const before = fs.readFileSync(file)
  const review = ok(run(['knowledge']))
  assert.deepEqual(fs.readFileSync(file), before)

  const gov = review.governance
  assert.doesNotMatch(JSON.stringify(gov), /订单导出|健康探针|复核旧字段/)
  const exact = gov.items.find((item) => item.kind === 'duplicate' && item.ids.includes(a) && item.ids.includes(b))
  assert.ok(exact)
  assert.equal(exact.action, 'merge')
  assert.equal(exact.evidence.reason, 'duplicate')
  assert.equal(exact.knowledgeStates[a], 'Active')
  assert.match(exact.nextCommand, /^nebis knowledge govern --scope project --action merge --id memory:.* --id memory:.* --reason "duplicate" --json$/)
  assert.doesNotMatch(exact.nextCommand, /--text=/)

  const near = gov.items.find((item) => item.kind === 'duplicate' && item.ids.includes(c) && item.ids.includes(d))
  assert.ok(near)
  assert.equal(near.action, 'merge')
  assert.equal(near.evidence.reason, 'similar-claim')
  assert.equal(typeof near.evidence.similarity, 'number')
  assert.match(near.nextCommand, /--reason "duplicate" --text="<merged-body>" --json$/)

  const expiredItem = gov.items.find((item) => item.kind === 'expired' && item.ids.includes(expired))
  assert.ok(expiredItem)
  assert.equal(expiredItem.action, 'archive')
  assert.equal(expiredItem.knowledgeStates[expired], 'Archived')
  assert.match(expiredItem.nextCommand, /^nebis knowledge govern --scope project --action archive --id memory:.* --reason "expired" --reason-codes 'expired' --context '/)

  const priority = review.priority.find((item) => item.action === 'merge-duplicate' && item.evidence.ids.includes(a))
  assert.ok(priority)
  assert.equal(priority.kind, 'duplicate')
  assert.equal(priority.recommendedAction, 'merge')
  assert.equal(priority.nextCommand, exact.nextCommand)
  assert.deepEqual(priority.reasonCodes, [])
  assert.equal(review.versions.find((version) => version.knowledgeId === a).knowledgeState.state, 'Active')
  assert.equal(review.versions.find((version) => version.knowledgeId === expired).knowledgeState.state, 'Archived')

  const today = ok(raw(['today', '--scope', 'project', '--json']))
  assert.ok(today.priority.some((item) => item.action === 'merge-duplicate'))
  assert.ok(today.actions.some((item) => item.action === 'merge-duplicate' && item.command === exact.nextCommand))
  const text = raw(['knowledge', '--scope', 'project', '--locale', 'zh'])
  assert.ok(text.ok, text.error)
  assert.match(text.text, /维护建议/)
  assert.match(text.text, /--action merge/)
  assert.match(text.text, /--action archive/)

  // Preview must not write; each emitted command must be accepted by the CLI.
  const expiredPreview = ok(raw(commandArgs(expiredItem.nextCommand)))
  assert.equal(expiredPreview.written, false)
  assert.match(expiredPreview.reviewToken, /^[a-f0-9]{64}$/)
  assert.deepEqual(fs.readFileSync(file), before)
  ok(raw([...commandArgs(expiredItem.nextCommand), '--write', '--review-token', expiredPreview.reviewToken]))

  const exactPreview = ok(raw(commandArgs(exact.nextCommand)))
  assert.equal(exactPreview.written, false)
  const exactApplied = ok(raw([...commandArgs(exact.nextCommand), '--write', '--review-token', exactPreview.reviewToken]))
  assert.equal(exactApplied.written, true)
  assert.ok(exactApplied.newId)

  const nearCommand = withText(near.nextCommand, 'merged-body', '部署前必须检查健康探针')
  const nearPreview = ok(raw(commandArgs(nearCommand)))
  assert.equal(nearPreview.written, false)
  const nearApplied = ok(raw([...commandArgs(nearCommand), '--write', '--review-token', nearPreview.reviewToken]))
  assert.equal(nearApplied.written, true)
  assert.ok(nearApplied.newId)

  const audit = ok(run(['audit']))
  const events = audit.governance.memory
  assert.ok(events.some((event) => event.action === 'archive' && event.id === expired && event.reasonCodes?.includes('expired')))
  assert.ok(events.some((event) => event.action === 'merge' && event.ids?.includes(a) && event.ids?.includes(b)))
  assert.ok(events.some((event) => event.action === 'merge' && event.ids?.includes(c) && event.ids?.includes(d)))
  const after = ok(run(['knowledge']))
  assert.ok(after.governance.history.some((event) => event.action === 'merge' && event.ids?.includes(a)))
  assert.ok(after.governance.history.some((event) => event.action === 'archive' && event.id === expired && event.reasonCodes?.includes('expired')))
  assert.equal(after.versions.find((version) => version.knowledgeId === exactApplied.newId).knowledgeState.state, 'Active')
  assert.equal(after.versions.find((version) => version.knowledgeId === nearApplied.newId).knowledgeState.state, 'Active')
})

test('P1-07 冲突建议按版本给出可执行命令，冲突对不误报为重复，修订后留审计', (t) => {
  const { file, add, run, raw } = sandbox(t)
  const a = add('java8', '本项目使用 JDK 8。')
  const b = add('java17', '本项目使用 JDK 17。')
  const before = fs.readFileSync(file)
  const review = ok(run(['knowledge']))
  const conflict = review.governance.items.find((item) => item.kind === 'conflict')
  assert.ok(conflict)
  assert.equal(conflict.action, 'revise')
  assert.deepEqual(new Set(conflict.ids), new Set([a, b]))
  assert.equal(conflict.commands.length, 2)
  for (const entry of conflict.commands) {
    assert.match(entry.command, /^nebis knowledge govern --scope project --action revise --id memory:.* --reason "conflicting" --reason-codes 'conflicting' --context '/)
    assert.match(entry.command, /--text="<revised-body>" --json$/)
  }
  assert.ok(!review.governance.items.some((item) => item.kind === 'duplicate' && item.ids.includes(a) && item.ids.includes(b)))
  assert.equal(review.priority.filter((item) => item.evidence?.reasonCodes?.includes('conflicting')).length, 2)
  const text = raw(['knowledge', '--scope', 'project', '--locale', 'zh'])
  assert.ok(text.ok, text.error)
  assert.match(text.text, /维护建议/)
  assert.match(text.text, /conflict · revise/)
  assert.match(text.text, /--action revise/)

  const command = conflict.commands.find((entry) => entry.id === a).command
  const revised = withText(command, 'revised-body', '本项目统一使用 JDK 17（由架构组确认）。')
  const preview = ok(raw(commandArgs(revised)))
  assert.equal(preview.written, false)
  assert.deepEqual(fs.readFileSync(file), before)
  const applied = ok(raw([...commandArgs(revised), '--write', '--review-token', preview.reviewToken]))
  assert.equal(applied.written, true)
  assert.ok(applied.newId)

  const audit = ok(run(['audit']))
  const event = audit.governance.memory.find((entry) => entry.action === 'revise' && entry.ids?.includes(a))
  assert.ok(event)
  assert.ok(event.reasonCodes?.includes('conflicting'))
  assert.equal(event.context.windowDays, 30)
  const after = ok(run(['knowledge']))
  assert.ok(!after.governance.items.some((item) => item.kind === 'conflict'))
})

test('P1-07 暂停或降权的重复条目不建议合并，改为带策略信息的 inspect', (t) => {
  const { add, run, raw } = sandbox(t)
  const a = add('pause-a', '订单导出保留字段顺序')
  const b = add('pause-b', '订单导出保留字段顺序')
  const c = add('demote-a', '数据库迁移前必须备份')
  const d = add('demote-b', '数据库迁移前必须备份')
  for (const [action, id] of [['pause', a], ['demote', c]]) {
    const preview = ok(raw(['knowledge', 'govern', '--scope', 'project', '--action', action, '--id', id, '--reason', 'temporary review', '--json']))
    assert.equal(preview.written, false)
    ok(raw(['knowledge', 'govern', '--scope', 'project', '--action', action, '--id', id, '--reason', 'temporary review',
      '--write', '--review-token', preview.reviewToken, '--json']))
  }
  const review = ok(run(['knowledge']))
  const paused = review.governance.items.find((item) => item.kind === 'duplicate' && item.ids.includes(a) && item.ids.includes(b))
  assert.ok(paused)
  assert.equal(paused.action, 'inspect')
  assert.equal(paused.evidence.reason, 'policy-governed')
  assert.equal(paused.evidence.policyAction, 'pause')
  assert.deepEqual(paused.evidence.policyActions, ['pause'])
  assert.equal(paused.nextCommand, undefined)
  assert.equal(paused.knowledgeStates[a], 'Paused')
  const demoted = review.governance.items.find((item) => item.kind === 'duplicate' && item.ids.includes(c) && item.ids.includes(d))
  assert.ok(demoted)
  assert.equal(demoted.action, 'inspect')
  assert.equal(demoted.evidence.policyAction, 'demote')
  assert.deepEqual(demoted.evidence.policyActions, ['demote'])
  assert.equal(demoted.nextCommand, undefined)
  assert.ok(!review.priority.some((item) => item.action === 'merge-duplicate'))
})

test('P1-07 合并建议遵守适用条件/有效期兼容，否定句与技能重复保持只读复核', (t) => {
  const { cwd, add, run, raw } = sandbox(t)
  const sameA = add('same-a', '订单导出保留字段顺序', { validUntil: '2099-01-01' })
  const sameB = add('same-b', '订单导出保留字段顺序')
  const negA = add('neg-a', 'Always run tests before deploy')
  const negB = add('neg-b', 'Never run tests before deploy')
  for (const name of ['alpha', 'beta']) {
    const dir = path.join(cwd, '.nebis', 'skills', name)
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(path.join(dir, 'SKILL.md'),
      `---\nname: ${name}\ndescription: Deploy service with kubectl and check pod status.\n---\nBody ${name}.\n`)
  }
  const review = ok(run(['knowledge']))
  const incompatible = review.governance.items.find((item) => item.kind === 'duplicate' && item.ids.includes(sameA) && item.ids.includes(sameB))
  assert.ok(incompatible)
  assert.equal(incompatible.action, 'inspect')
  assert.equal(incompatible.evidence.reason, 'duplicate-incompatible')
  assert.equal(incompatible.nextCommand, undefined)
  assert.ok(!review.governance.items.some((item) => item.kind === 'duplicate' && item.ids.includes(negA) && item.ids.includes(negB)))
  const skill = review.governance.items.find((item) => item.kind === 'duplicate' && item.ids.every((id) => id.startsWith('skill:')))
  assert.ok(skill)
  assert.equal(skill.action, 'inspect')
  assert.equal(skill.evidence.reason, 'duplicate-description')
  assert.equal(skill.nextCommand, 'nebis skills overlap --scope project --json')
  assert.doesNotMatch(JSON.stringify(skill), /knowledge govern/)
  assert.ok(raw(commandArgs(skill.nextCommand)).ok)
})

test('P1-07 仅技能的冲突保持 inspect 只读复核，不生成技能治理命令', (t) => {
  const { cwd, run, raw } = sandbox(t)
  for (const [name, description, line] of [
    ['java8-skill', 'Build service A', '本项目使用 JDK 8。'],
    ['java17-skill', 'Deploy service B', '本项目使用 JDK 17。'],
  ]) {
    const dir = path.join(cwd, '.nebis', 'skills', name)
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(path.join(dir, 'SKILL.md'), `---\nname: ${name}\ndescription: ${description}\n---\n${line}\n`)
  }
  const review = ok(run(['knowledge']))
  const conflict = review.governance.items.find((item) => item.kind === 'conflict' && item.ids.every((id) => id.startsWith('skill:')))
  assert.ok(conflict)
  assert.equal(conflict.action, 'inspect')
  assert.equal(conflict.nextCommand, 'nebis conflicts --scope project --json')
  assert.doesNotMatch(JSON.stringify(conflict), /knowledge govern/)
  assert.ok(raw(commandArgs(conflict.nextCommand)).ok)
})
