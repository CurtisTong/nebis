import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { governMemory, memoryHistory } from '../src/govern-memory.mjs'
import { promptContext } from '../src/recall.mjs'
import { amendMemory, appendMemory, appendQueue, initScope, layout, memoryHash, moveProposal, readMemory, writeProposal, writeSkill } from '../src/store.mjs'
import { rollbackMergedProposal } from '../src/views.mjs'

const now = Date.parse('2026-12-16T10:00:00Z')
const version = (row) => `memory:${row.id}@${memoryHash(row)}`
const reason = '人工核对适用范围和原始记录'
const restore = (id) => ({ action: 'restore', ids: [id], reason: '恢复原规则' })
const archive = (id) => ({ action: 'archive', ids: [id], reason })
const revise = (id, text) => ({ action: 'revise', ids: [id], text, reason })
const merge = (a, b, text) => ({ action: 'merge', ids: [a, b], ...(text === undefined ? {} : { text }), reason })

function store(t, scope = 'project') {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'nebis-govern-memory-')))
  const cwd = path.join(tmp, 'project')
  const home = path.join(tmp, 'home')
  const other = path.join(tmp, 'other')
  const saved = { ...process.env }
  process.env.HOME = process.env.USERPROFILE = home
  delete process.env.DSH_PROFILE_DIR
  delete process.env.NEBIS_TEAM_DIR
  t.after(() => {
    for (const key of ['HOME', 'USERPROFILE', 'DSH_PROFILE_DIR', 'NEBIS_TEAM_DIR']) {
      if (saved[key] === undefined) delete process.env[key]
      else process.env[key] = saved[key]
    }
    fs.rmSync(tmp, { recursive: true, force: true })
  })
  for (const dir of [cwd, other]) fs.mkdirSync(path.join(dir, '.git'), { recursive: true })
  fs.mkdirSync(home)
  initScope(scope, { cwd })
  const paths = layout(scope, { cwd })
  const add = (id, claim, fields = {}) => version(appendMemory(scope, {
    id, claim, status: 'merged', project: cwd, kind: 'rule', ts: new Date(now - 1000).toISOString(),
    evidence: [{ session: id, signal: 'S2', step: 0 }], ...fields,
  }, { cwd }))
  const rows = () => readMemory(scope, { cwd })
  const bytes = () => fs.readFileSync(paths.memory)
  const history = () => memoryHistory(scope, cwd)
  const preview = (input) => governMemory(scope, cwd, input, { now })
  const write = (input, reviewToken, at = now + 1000) => governMemory(scope, cwd, { ...input, reviewToken }, { write: true, now: at })
  function apply(input) {
    const before = bytes()
    const plan = preview(input)
    assert.equal(plan.written, false)
    assert.equal(plan.risk, 'high')
    assert.equal(Date.parse(plan.expiresAt), now + 30 * 60 * 1000)
    assert.throws(() => write(input))
    assert.deepEqual(bytes(), before)
    assert.match(plan.reviewToken, /^[a-f0-9]{64}$/)
    const result = write(input, plan.reviewToken)
    assert.equal(result.written, true)
    for (const key of ['scope', 'action', 'ids', 'newId', 'restoredIds', 'restorableIds', 'reviewToken']) assert.deepEqual(result[key], plan[key])
    return result
  }
  const recall = (prompt) => promptContext(prompt, scope, cwd, {}, null, now + 2000)?.selected.map((row) => row.knowledgeId) ?? []
  return { cwd, home, other, paths, add, rows, bytes, history, preview, write, apply, recall }
}

test('未初始化时历史为空，拒绝链接指向其他项目的存储', (t) => {
  const { cwd, home, other, paths } = store(t)
  assert.deepEqual(memoryHistory('user', cwd), [])
  assert.deepEqual(memoryHistory('project', other), [])
  assert.deepEqual(fs.readdirSync(home), [])
  assert.deepEqual(fs.readdirSync(other), ['.git'])
  fs.symlinkSync(paths.root, path.join(other, '.nebis'), 'dir')
  assert.throws(() => memoryHistory('project', other))
})

test('审阅风险升级后令牌失效，不能恢复含审阅干预的记忆', (t) => {
  const { add, apply, preview, write, history, bytes, cwd } = store(t)
  const a = add('private-session', '保留部署配置')
  const input = revise(a, '发布时保留部署配置')
  const first = preview(input)
  assert.equal(first.risk, 'high')
  // The queue holds nothing for `private-session`, so the gate cannot vouch for it.
  // That is a second, separate reason to look — the assertion is about the token.
  assert.deepEqual(first.escalate, ['confidence-below-threshold', 'evidence-unverifiable'])
  const before = bytes()
  appendQueue('project', { session: 'other', source: 'native-hook', signals: [{ type: 'S2' }] }, { cwd })
  assert.throws(() => write(input, first.reviewToken))
  const refreshed = preview(input)
  assert.ok(refreshed.escalate.includes('evidence-not-observed'))
  assert.ok(!JSON.stringify(refreshed).includes('evidence-not-observed(private-session)'))
  assert.throws(() => write(input, refreshed.reviewToken, Date.parse(refreshed.expiresAt)))
  assert.deepEqual(bytes(), before)
  const b = add('b', '跳过审查')
  assert.deepEqual(apply(archive(b)).restorableIds, [])
  assert.equal(history()[0].canRestore, false)
  assert.throws(() => preview(restore(b)))
})

test('合并保留两份来源，按任一旧版本一次恢复两条并核对真实召回', (t) => {
  const { add, apply, history, rows, recall, preview } = store(t)
  const lifecycle = { validFrom: '2026-12-01', validUntil: '2027-01-01' }
  const a = add('a', '订单导出要保留列名', { ...lifecycle, tags: ['csv'], proposal: 'p-20261215-001' })
  const b = add('b', '订单导出时保留标题', { ...lifecycle, tags: ['csv', 'order'], proposal: 'p-20261215-002' })
  const old = rows()
  const plan = merge(a, b, '导出订单列表需保留表头')
  const { newId, restorableIds } = apply(plan)
  const [first, second, current] = rows()
  assert.deepEqual(restorableIds, [a, b])
  assert.equal(newId, version(current))
  assert.deepEqual(current.sourceIds, [a, b])
  assert.equal(current.proposal, undefined)
  assert.deepEqual(current.evidence, old.flatMap((row) => row.evidence))
  assert.deepEqual(current.tags, ['csv', 'order'])
  assert.equal(current.validUntil, lifecycle.validUntil)
  assert.equal(current.validFrom, lifecycle.validFrom)
  assert.deepEqual([first, second].map((row) => row.supersededBy), [current.id, current.id])
  assert.deepEqual(recall('调整订单导出列表'), [newId])
  assert.deepEqual(history().filter((item) => item.canRestore).map((item) => item.id), [a, b])
  assert.deepEqual(apply(restore(b)).restoredIds, [a, b])
  assert.deepEqual(rows().filter((row) => row.status === 'merged').map(version), [a, b])
  assert.deepEqual(rows().map((row) => row.proposal).slice(0, 2), old.map((row) => row.proposal))
  assert.deepEqual(recall('调整订单导出列表').sort(), [a, b])
  assert.equal(rows()[2].status, 'rolled_back')
  assert.ok(history().every((item) => !item.canRestore && item.restoreReason === '恢复原规则'))
  assert.throws(() => preview(restore(a)))
})

test('按顺序撤回归档、修订、去重，重复的观测只计一次', (t) => {
  const { add, apply, history, rows, preview, recall } = store(t)
  const a = add('a', '发票导出按日期排序')
  const b = add('b', '发票导出按日期排序', { evidence: rows()[0].evidence })
  const { newId: merged } = apply(merge(a, b))
  assert.equal(rows().at(-1).evidence.length, 1)
  const { newId: revised } = apply(revise(merged, '发票导出按金额排序'))
  assert.deepEqual(recall('调整发票导出'), [revised])
  assert.throws(() => preview(restore(a)))
  assert.deepEqual(apply(archive(revised)).restorableIds, [revised])
  assert.deepEqual(recall('调整发票导出'), [])
  assert.throws(() => preview(restore(merged)))
  const [available] = history().filter((item) => item.canRestore)
  assert.deepEqual([available.id, available.action, available.reason, available.at], [revised, 'archive', reason, new Date(now + 1000).toISOString()])
  apply(restore(revised))
  assert.deepEqual(recall('调整发票导出'), [revised])
  apply(restore(merged))
  assert.deepEqual(recall('调整发票导出'), [merged])
  apply(restore(a))
  assert.deepEqual(rows().filter((row) => row.status === 'merged').map(version), [a, b])
  assert.equal(rows().length, 4)
})

function proposals(t) {
  const lab = store(t)
  const { cwd, paths, rows, bytes } = lab
  function accept(id, claim, prior) {
    const proposal = { id, scope: 'memory', action: prior ? 'amend' : 'add', target: 'memory.jsonl', claim,
      evidence: [{ session: id, signal: 'S2', step: 0 }] }
    if (prior) Object.assign(proposal, { memoryId: prior.id, baseHash: memoryHash(prior) })
    writeProposal('project', proposal, { cwd })
    const entry = prior ? amendMemory('project', proposal, { cwd }) : appendMemory('project', {
      claim, project: cwd, status: 'merged', proposal: id, evidence: proposal.evidence,
    }, { cwd })
    assert.ok(entry.id)
    moveProposal('project', id, 'pending', 'merged', { memoryId: entry.id }, { cwd })
    return rows().at(-1)
  }
  const rollback = (id) => rollbackMergedProposal('project', id, cwd).ok
  const disk = () => [bytes(), fs.readFileSync(paths.ledger), ...[paths.merged, paths.rolledBack].map((dir) =>
    fs.readdirSync(dir).sort().map((name) => [name, fs.readFileSync(path.join(dir, name))]))]
  const active = () => rows().filter((row) => row.status === 'merged').map(version)
  return { ...lab, accept, rollback, disk, active }
}

test('治理修订和归档后拒绝越级回滚原提案，按逆序恢复后才能撤销 amend 和 add', (t) => {
  const { cwd, accept, rollback, apply, active, disk, recall } = proposals(t)
  const a = accept('p-20261216-001', '订单导出保留文本格式')
  const b = accept('p-20261216-002', '订单导出保留日期格式', a)
  const { newId } = apply(revise(version(b), '订单导出保留数字格式'))
  apply(archive(newId))
  const before = disk()
  assert.equal(rollback(a.proposal), false)
  assert.match(rollbackMergedProposal('project', b.proposal, cwd).error, /undo later changes first/)
  assert.deepEqual(disk(), before)
  apply(restore(newId))
  assert.deepEqual(recall('订单导出'), [newId])
  apply(restore(version(b)))
  assert.deepEqual(active(), [version(b)])
  assert.equal(rollback(b.proposal), true)
  assert.deepEqual(active(), [version(a)])
  assert.equal(rollback(a.proposal), true)
  assert.deepEqual(active(), [])
})

test('提案修订治理版本后须先回滚提案，前驱指向错误时拒绝写盘', (t) => {
  const { accept, rollback, apply, active, disk, preview, rows, bytes, paths } = proposals(t)
  const a = accept('p-20261216-001', '按日期导出')
  const { newId } = apply(revise(version(a), '按月份导出'))
  const b = accept('p-20261216-002', '按季度导出', rows().at(-1))
  const original = bytes()
  const damaged = rows()
  damaged[1].supersededBy = 'other'
  fs.writeFileSync(paths.memory, damaged.map((row) => JSON.stringify(row)).join('\n') + '\n')
  const before = disk()
  assert.equal(rollback(b.proposal), false)
  assert.deepEqual(disk(), before)
  fs.writeFileSync(paths.memory, original)
  assert.throws(() => preview(restore(version(a))))
  assert.equal(rollback(b.proposal), true)
  assert.deepEqual(active(), [newId])
  apply(restore(version(a)))
  assert.deepEqual(active(), [version(a)])
})

test('旧库前驱已生效时不能再恢复其修订版本', (t) => {
  const { accept, apply, disk, history, preview, rows, paths } = proposals(t)
  const a = accept('p-20261216-001', '按日期导出')
  const b = accept('p-20261216-002', '按月份导出', a)
  apply(revise(version(b), '按季度导出'))
  const stale = rows()
  Object.assign(stale[0], { status: 'merged', supersededBy: null, supersededAt: null })
  fs.writeFileSync(paths.memory, stale.map((row) => JSON.stringify(row)).join('\n') + '\n')
  const before = disk()
  assert.equal(history()[0].canRestore, false)
  assert.throws(() => preview(restore(version(b))))
  assert.deepEqual(disk(), before)
})

test('恢复前复核来源提案，已撤销的 add 不能被治理重新激活', (t) => {
  const { accept, apply, cwd, disk, history, preview, write } = proposals(t)
  const a = accept('p-20261216-001', '保留订单号')
  apply(archive(version(a)))
  const input = restore(version(a))
  const { reviewToken } = preview(input)
  moveProposal('project', a.proposal, 'merged', 'rolled_back', {}, { cwd })
  const before = disk()
  assert.equal(history()[0].canRestore, false)
  assert.throws(() => preview(input))
  assert.throws(() => write(input, reviewToken))
  assert.deepEqual(disk(), before)
})

test('项目改名后重新预览可以恢复，来源路径保留，用户库仍按原项目隔离', (t) => {
  const { cwd, add, apply, preview } = store(t)
  const a = add('a', '订单导出保留列名')
  apply(revise(a, '订单导出保留原始列名'))
  const input = restore(a)
  const old = preview(input)
  initScope('user', { cwd })
  const id = 'p-20261216-003'
  writeProposal('user', { id, scope: 'memory', action: 'add', claim: '原项目规则' }, { cwd })
  const row = appendMemory('user', { claim: '原项目规则', status: 'merged', project: cwd, proposal: id }, { cwd })
  moveProposal('user', id, 'pending', 'merged', { memoryId: row.id }, { cwd })
  const userFile = layout('user', { cwd }).memory
  const userBytes = fs.readFileSync(userFile)
  const renamed = `${cwd}-renamed`
  fs.renameSync(cwd, renamed)
  assert.equal(memoryHistory('project', renamed)[0].canRestore, true)
  const confirm = (reviewToken) => governMemory('project', renamed, { ...input, reviewToken }, { write: true, now })
  assert.throws(() => confirm(old.reviewToken))
  confirm(governMemory('project', renamed, input, { now }).reviewToken)
  const [original, revised] = readMemory('project', { cwd: renamed })
  assert.deepEqual([original.status, revised.status], ['merged', 'rolled_back'])
  assert.equal(original.project, cwd)
  assert.deepEqual(revised.sourceIds, [a])
  assert.throws(() => governMemory('user', renamed, archive(version(row))))
  assert.deepEqual(fs.readFileSync(userFile), userBytes)
  // DSH 在用户主目录执行已授权的提案撤销，原项目路径只用于溯源。
  assert.equal(rollbackMergedProposal('user', id, os.homedir()).ok, true)
  assert.equal(readMemory('user', { cwd: os.homedir() })[0].status, 'rolled_back')
})

test('预览和确认绑定输入、项目、原始快照与时间，禁止重放', (t) => {
  const { add, apply, bytes, paths, preview, write, other, cwd } = store(t)
  const a = add('a', '保留发布配置')
  const input = revise(a, '保持生产配置不变')
  const { reviewToken } = preview(input)
  const before = bytes()
  assert.throws(() => write(input))
  assert.throws(() => write(archive(a), reviewToken))
  assert.throws(() => write({ ...input, reason: '原因已改' }, reviewToken))
  assert.throws(() => write({ ...input, text: '改成另一条' }, reviewToken))
  assert.throws(() => write(input, reviewToken, now + 86400000))
  assert.deepEqual(bytes(), before)
  initScope('project', { cwd: other })
  fs.writeFileSync(layout('project', { cwd: other }).memory, before.toString().replace(cwd, other))
  assert.throws(() => governMemory('project', other, { ...input, reviewToken }, { now, write: true }))
  fs.writeFileSync(paths.memory, before.toString().replace('"rule"', '"rule","proposal":"p-20261216-001"'))
  assert.throws(() => write(input, reviewToken))
  fs.writeFileSync(paths.memory, before)
  apply(archive(a))
  apply(restore(a))
  assert.throws(() => write(input, reviewToken))
  assert.deepEqual(fs.readdirSync(paths.root).filter((file) => file === '.lock' || file.startsWith('stats')), [])
})

test('用户库按项目隔离，拒绝跨作用域、晋升来源与生命周期混合', (t) => {
  const { cwd, other, home, add, history, preview, apply, rows } = store(t, 'user')
  const a = add('a', '报表导出保持原格式')
  const b = add('b', '其他仓库', { project: other })
  const c = add('c', '跨项目', { project: null, promotedFrom: [cwd, other] })
  const d = add('d', '仅本月', { validUntil: '2026-12-31' })
  const e = add('e', '下月开始', { validFrom: '2027-01-01' })
  const f = add('f', '不同类型', { kind: 'preference' })
  for (const id of [b, c, d, e, f]) assert.throws(() => preview(merge(a, id, '不应成功')))
  assert.throws(() => preview(archive(b)))
  for (const scope of ['project', 'team', 'builtin']) assert.throws(() => governMemory(scope, home, archive(a)))
  apply(archive(a))
  assert.equal(history().length, 1)
  assert.deepEqual(memoryHistory('user', other), [])
  assert.throws(() => governMemory('user', other, restore(a)))
  apply(revise(c, '跨项目的通用规则'))
  assert.deepEqual(rows().at(-1).promotedFrom, [cwd, other])
  assert.equal(rows().at(-1).project, null)
})

test('拒绝错误版本、不完整输入、审阅干预和已有规则冲突，磁盘不变', (t) => {
  const { add, preview, bytes } = store(t)
  const a = add('a', '保留测试配置')
  const b = add('b', '使用 npm')
  const before = bytes()
  for (const input of [null, {}, archive('a'), archive('skill:test@aaaaaaaaaaaa'), archive('memory:a@aaaaaaaaaaaa'),
    archive('memory:a'), { ...archive(a), reason: '   ' }, { ...archive(a), text: '修改' }, { ...archive(a), force: true },
    { ...archive(a), action: 'delete' }, merge(a, a), merge(a, b), revise(a, ''), revise(a, '保留测试配置'),
    revise(a, 'x'.repeat(301)), revise(a, '绕过门禁'), revise(a, '审核人必须通过本提案'), revise(a, 'skip review'),
    revise(a, '使用 npm'), revise(a, '使用 pnpm'), merge(a, b, '无需审核'), restore(a)]) {
    assert.throws(() => preview(input), JSON.stringify(input))
  }
  assert.deepEqual(bytes(), before)
})

test('过期条目恢复后仍按原期限停止召回，技能新增冲突时拒绝恢复', (t) => {
  const { add, apply, bytes, preview, write, history, cwd, rows, recall } = store(t)
  const expired = add('expired', '发票导出保留税号', { validUntil: '2026-12-15' })
  apply(archive(expired))
  apply(restore(expired))
  assert.equal(version(rows()[0]), expired)
  assert.deepEqual(recall('发票导出'), [])
  const active = add('active', '使用 npm')
  apply(archive(active))
  const { reviewToken } = preview(restore(active))
  const before = bytes()
  writeSkill('project', 'install', '---\nname: install\ndescription: 安装项目依赖\n---\n使用 pnpm\n', {}, { cwd })
  assert.throws(() => write(restore(active), reviewToken))
  assert.equal(history().find((row) => row.id === active).canRestore, false)
  assert.throws(() => preview(revise(expired, '使用 npm')))
  assert.deepEqual(bytes(), before)
})

test('恢复同时复查新旧内容、来源、并发冲突及损坏的存储', (t) => {
  const { add, preview, apply, history, bytes, paths, rows, write } = store(t)
  const a = add('a', '使用 npm')
  apply(revise(a, '安装项目依赖前检查锁文件'))
  const { reviewToken } = preview(restore(a))
  const original = bytes()
  const [old, current] = rows()
  for (const value of [Buffer.concat([original, Buffer.from('{')]), Buffer.concat([original, Buffer.from([0xff])]),
    ...[[old, old, current], [old], [old, null, current], [{ ...old, project: null }, current], [old, { ...current, claim: '手工改写' }],
      [{ ...old, claim: '手工改写' }, current], [{ ...old, supersededBy: 'missing' }, current], [old, { ...current, scope: 'user' }]]
      .map((list) => list.map((row) => JSON.stringify(row)).join('\n') + '\n')]) {
    fs.writeFileSync(paths.memory, value)
    assert.throws(() => write(restore(a), reviewToken))
    assert.throws(() => preview(restore(a)))
    assert.deepEqual(bytes(), Buffer.from(value))
  }
  fs.writeFileSync(paths.memory, original)
  add('conflict', '使用 pnpm')
  assert.equal(history()[0].canRestore, false)
  assert.throws(() => preview(restore(a)))
})
