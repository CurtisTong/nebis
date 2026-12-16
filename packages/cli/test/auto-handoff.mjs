import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createAssistant } from '../../dsh/assistant.js'

const auto = { mode: 'auto', confirmed: true }
const ok = (value) => ({ ok: true, value })
const proposal = { id: 'p-20261210-001', claim: '核对文件路径。' }
const merge = { id: proposal.id, memoryId: 'm-1' }
const plan = { token: 'preview', conflicts: [], changes: [{ skill: 'nebis-memory', action: 'update' }] }
const record = { session: 'private-session', source: 'plugin', signals: [{ type: 'S1' }] }
const read = (file) => JSON.parse(fs.readFileSync(file, 'utf8'))

function fixture(t, options = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nebis-handoff-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const stateFile = options.stateFile ?? path.join(dir, 'state.json')
  const calls = []
  const reports = []
  let clock = Date.UTC(2026, 11, 10, 12)
  let batch = { id: 'b-first', attempts: 0, ...options.batch }
  const assistant = createAssistant({
    stateFile, scope: 'project', now: () => clock, changed() {}, environment: options.environment,
    due: () => !!batch && !options.idle,
    async run(args, input) {
      if (args.includes('--check')) return ok({ supported: true })
      calls.push(args[0])
      if (args[0] === 'reflection-usage') {
        reports.push(input)
        return ok({ recorded: input.outcome !== options.failUsage })
      }
      if (args[0] === 'status') return ok({ batch, ...options.statusExtra })
      if (args[0] === 'reflect') {
        batch = { ...batch, attempts: batch.attempts + 1, ...options.receipt }
        return ok({ due: true, batch, records: options.records ?? [record] })
      }
      assert.equal(args[0], 'reflect-submit')
      batch = null
      options.onSubmit?.()
      return ok({ closed: true, id: input.batchId, proposals: [proposal],
        autoMerge: { merged: input.auto ? [merge] : [], skipped: [] }, ...options.result })
    },
    reflector: options.reflector ?? Object.assign(async (_, { invoke }) => {
      const call = () => { calls.push('model'); options.onModel?.(); return [proposal] }
      return invoke ? invoke(call) : call()
    }, { reportsUsage: !!options.failUsage }),
    shortcuts: {
      async governConfirm(token) { calls.push(token); return token === 'refused' ? { ok: false } : ok({ action: token }) },
      async preview() { calls.push('preview'); return ok(options.preview ?? plan) },
      async apply(_, guard) { options.beforeWrite?.(); guard(); calls.push('apply'); return options.apply ?? ok({ applied: 1 }) },
      async rollback(id) { calls.push('rollback'); return ok({ id, rolledBack: true }) },
    },
  })
  assistant.start()
  t.after(() => assistant.stop())
  return { assistant, stateFile, calls, reports, async enable() {
    assert.equal((await assistant.configure(auto)).ok, true)
    await assistant.settled()
  }, async tick() {
    clock += 61_000
    assistant.check()
    await assistant.settled()
  } }
}

function paused(f, reason) {
  for (const view of [f.assistant.snapshot(), read(f.stateFile)]) {
    assert.equal(view.mode, 'paused')
    assert.equal(view.handoff, reason)
  }
}

test('默认人工，环境未知不能授权，空闲时也核对基线，恢复必须重新确认', async (t) => {
  let hash = null
  const f = fixture(t, { idle: true, environment: () => hash })
  assert.equal(f.assistant.snapshot().mode, 'manual')
  assert.equal((await f.assistant.configure(auto)).ok, false)
  hash = 'a'.repeat(64)
  assert.equal((await f.assistant.configure({ mode: 'auto' })).ok, false)
  await f.enable()
  const g = fixture(t, { stateFile: f.stateFile, idle: true, environment: () => hash })
  await g.tick()
  assert.equal(g.assistant.snapshot().mode, 'auto')
  hash = 'b'.repeat(64)
  await g.tick()
  paused(g, 'environment')
  hash = 'a'.repeat(64)
  await g.tick()
  assert.equal((await g.assistant.configure({ mode: 'auto' })).ok, false)
  paused(g, 'environment')
  await g.enable()
  assert.equal(g.assistant.snapshot().handoff, null)
  assert.deepEqual(g.calls, [])
})

test('额度变更保留授权与失败退避，另一个窗口暂停后拒绝旧请求', async (t) => {
  const f = fixture(t, { reflector: async () => { throw new Error('offline') } })
  await f.enable()
  const before = read(f.stateFile)
  const limits = { limitsOnly: true, dailyLimit: 4, failureLimit: 3 }
  assert.equal((await f.assistant.configure(limits)).ok, true)
  const saved = read(f.stateFile)
  assert.equal(saved.dailyLimit, 4)
  assert.equal(saved.failureLimit, 3)
  for (const key of ['authorization', 'used', 'failures', 'retryAfter', 'error']) assert.equal(saved[key], before[key])
  const other = fixture(t, { stateFile: f.stateFile })
  await other.assistant.configure({ mode: 'paused' })
  const paused = read(f.stateFile)
  assert.equal((await f.assistant.configure({ ...limits, dailyLimit: 5 })).code, 409)
  assert.deepEqual(read(f.stateFile), paused)
})

test('启用环境核对后旧授权缺少基线，模型身份消失或读取失败均暂停', async (t) => {
  for (const environment of [() => 'baseline', () => null, () => { throw new Error('private-route') }]) {
    const f = fixture(t, { idle: true })
    await f.enable()
    const g = fixture(t, { stateFile: f.stateFile, environment })
    await g.tick()
    paused(g, 'environment')
    assert.deepEqual(g.calls, [])
    assert.doesNotMatch(fs.readFileSync(f.stateFile, 'utf8'), /private-route/)
  }
})

test('直接触发、复盘中和导出写入前发生变化，均停止后续自动操作', async (t) => {
  for (const stage of ['reflect', 'onModel', 'beforeWrite']) {
    let hash = 'initial'
    const f = fixture(t, { idle: stage === 'reflect', environment: () => hash, [stage]: () => { hash = 'changed' } })
    await f.enable()
    if (stage === 'reflect') {
      hash = null
      assert.equal(f.assistant.reflect().ok, false)
      await f.assistant.settled()
      assert.deepEqual(f.calls, [])
    }
    paused(f, 'environment')
    assert.equal(f.calls.includes('reflect-submit'), stage === 'beforeWrite')
    assert.ok(!f.calls.includes('apply'))
  }
})

test('导出冲突、非授权操作、预演过期或写入数不符立即交给人工，不重试导出', async (t) => {
  for (const options of [
    { preview: { ...plan, conflicts: [{}] } }, { preview: { ...plan, memory: { truncated: 1 } } },
    { preview: { ...plan, changes: [{ skill: 'nebis-memory', action: 'replace' }] } },
    { preview: { ...plan, token: null } }, { apply: { ok: false, code: 3 } }, { apply: ok({ applied: 0 }) },
  ]) {
    const f = fixture(t, options)
    await f.enable()
    paused(f, 'export')
    assert.equal(f.assistant.snapshot().needsExport, true)
    assert.equal(f.assistant.snapshot().reversible[0].id, proposal.id)
    const calls = [...f.calls]
    await f.tick()
    assert.deepEqual(f.calls, calls)
    if (options.preview) assert.ok(!f.calls.includes('apply'))
  }
})

test('来源缺失、无可核对会话或批次不唯一时不请求模型、不关批', async (t) => {
  for (const records of [[], [{ ...record, source: undefined }], [{ ...record, session: 'unknown' }],
    [record, { ...record, source: 'manual' }]]) {
    const f = fixture(t, { records })
    await f.enable()
    paused(f, 'source')
    assert.deepEqual(f.calls, ['status', 'reflect'])
    assert.equal(f.assistant.snapshot().used, 0)
  }
  const skipped = fixture(t, { reflector: Object.assign(async () => [], { reportsUsage: true }) })
  await skipped.enable()
  paused(skipped, 'observations')
  assert.deepEqual(skipped.calls, ['status', 'reflect'])
  for (const options of [{ receipt: { id: 'b-other' } }, { receipt: { attempts: 3 } }]) {
    const f = fixture(t, options)
    await f.enable()
    paused(f, 'ambiguous')
    assert.ok(!f.calls.includes('model'))
  }
  const attempted = fixture(t, { batch: { attempts: 1 } })
  await attempted.enable()
  paused(attempted, 'stale')
  assert.ok(!attempted.calls.includes('reflect'))
  // 批次恰好被读过一次，也不能把“这个存储库的配置读不出来”盖成“已经读过了”：
  // 两种问题的下一步完全不同，报错的那一条才是读者要处理的。
  const broken = fixture(t, { batch: { attempts: 1 }, statusExtra: { configErrors: [{ scope: 'project', error: 'unparsable' }] } })
  await broken.enable()
  paused(broken, 'ambiguous')
  assert.ok(!broken.calls.includes('reflect'))
})

test('无可发送观测而暂停后，批次已被读取，恢复时报批次待处理且不重读', async (t) => {
  const f = fixture(t, { reflector: Object.assign(async () => [], { reportsUsage: true }) })
  await f.enable()
  paused(f, 'observations')
  assert.equal(f.assistant.snapshot().used, 0)
  const before = f.calls.length
  await f.enable()
  paused(f, 'stale')
  assert.deepEqual(f.calls.slice(before), ['status'])
  assert.equal(f.assistant.snapshot().used, 0)
  assert.match(f.assistant.snapshot().error, /reflect or cancel/i)
})

test('重复或矛盾的采纳回执不触发导出，混合审核结果仍保留已采纳项', async (t) => {
  for (const result of [
    { proposals: [proposal, proposal] }, { autoMerge: { merged: [merge, merge], skipped: [] } },
    { autoMerge: { merged: [merge], skipped: [{ id: merge.id }] } }, { proposals: [] },
  ]) {
    const f = fixture(t, { result })
    await f.enable()
    paused(f, 'ambiguous')
    assert.ok(!f.calls.includes('preview'))
  }
  const other = { ...proposal, id: 'p-20261210-002', claim: '检查文件名。' }
  const f = fixture(t, { result: { proposals: [proposal, other],
    autoMerge: { merged: [merge], skipped: [{ id: other.id, reason: 'evidence-not-observed(private-session)' }] } } })
  await f.enable()
  paused(f, 'review')
  assert.ok(!f.calls.includes('preview'))
  assert.deepEqual(f.assistant.snapshot().reversible.map((row) => row.id), [proposal.id])
  assert.doesNotMatch(fs.readFileSync(f.stateFile, 'utf8'), /private-session/)
})

test('计费登记或结算失败立即暂停，补报原回执成功后仍需确认', async (t) => {
  for (const failUsage of ['started', 'success']) {
    const f = fixture(t, { failUsage })
    await f.enable()
    paused(f, 'usage')
    assert.equal(f.assistant.snapshot().used, failUsage === 'started' ? 0 : 1)
    assert.ok(!f.calls.includes('reflect-submit'))
    const g = fixture(t, { stateFile: f.stateFile })
    await g.tick()
    paused(g, 'usage')
    assert.deepEqual(g.reports, failUsage === 'started' ? [] : [f.reports[1]])
    assert.ok(!g.calls.includes('model'))
  }
})

test('自动采纳独立保留来源，历史截断和重启后仍可撤回一次', async (t) => {
  const f = fixture(t)
  await f.enable()
  for (let i = 0; i < 32; i++) await f.assistant.configure({ mode: 'manual' })
  const g = fixture(t, { stateFile: f.stateFile })
  const { history, reversible } = g.assistant.snapshot()
  assert.equal(history.length, 30)
  assert.ok(!history.some((row) => row.id === proposal.id))
  assert.deepEqual(reversible, [{ ...proposal, ...merge, kind: 'merged', at: new Date(Date.UTC(2026, 11, 10, 12)).toISOString(),
    mode: 'auto', batchId: 'b-first', attempt: 1, canRollback: true }])
  assert.equal((await g.assistant.rollback('p-20261210-009', '撤销')).ok, false)
  assert.equal((await g.assistant.rollback(proposal.id, '撤销')).ok, true)
  assert.deepEqual(read(f.stateFile).reversible, [])
  assert.equal((await g.assistant.rollback(proposal.id, '重复')).ok, false)
  assert.equal(g.calls.filter((name) => name === 'rollback').length, 1)
})

test('治理操作仅在变更知识成功后提示手工导出，撤销待自动导出的授权', async (t) => {
  for (const action of ['merge', 'revise', 'archive', 'restore', 'ignore', 'refused']) {
    const changed = !['ignore', 'refused'].includes(action)
    const f = fixture(t, { idle: true })
    await f.enable()
    assert.equal((await f.assistant.govern(action)).ok, action !== 'refused')
    await f.tick()
    assert.equal(read(f.stateFile).needsExport, changed)
    assert.equal(read(f.stateFile).pendingExport, false)
    assert.deepEqual(f.calls, [action])
  }
  const f = fixture(t, { apply: { ok: false, error: 'busy' } })
  await f.enable()
  assert.equal(read(f.stateFile).pendingExport, true)
  await f.assistant.govern('archive')
  await f.tick()
  assert.equal(read(f.stateFile).pendingExport, false)
  assert.equal(f.calls.filter((op) => op === 'apply').length, 1)
})

test('旧设置迁移可撤销项，设置损坏后恢复原文件仍需显式确认', async (t) => {
  const f = fixture(t, { idle: true })
  f.assistant.accepted(proposal.id, { applied: true }, { ...proposal, scope: 'memory', action: 'add' })
  await f.enable()
  const saved = read(f.stateFile)
  delete saved.reversible
  fs.writeFileSync(f.stateFile, JSON.stringify(saved))
  const g = fixture(t, { stateFile: f.stateFile })
  assert.equal(g.assistant.snapshot().reversible[0].id, proposal.id)
  fs.writeFileSync(f.stateFile, '{')
  await g.tick()
  assert.equal(g.assistant.snapshot().available, false)
  fs.writeFileSync(f.stateFile, JSON.stringify(saved))
  await g.tick()
  paused(g, 'storage')
  assert.deepEqual(g.calls, [])
  assert.equal((await g.assistant.rollback(proposal.id, '撤销')).ok, true)
})

test('已有未确认提交时，即使没有新批次也停止，不重新提交', async (t) => {
  const f = fixture(t, { idle: true })
  await f.enable()
  const saved = read(f.stateFile)
  saved.submitting = { id: 'b-old', attempt: 1 }
  fs.writeFileSync(f.stateFile, JSON.stringify(saved))
  const g = fixture(t, { stateFile: f.stateFile, idle: true })
  await g.tick()
  paused(g, 'ambiguous')
  assert.equal(g.assistant.snapshot().needsExport, true)
  assert.deepEqual(g.calls, [])
})

test('提交后保存失败保留待恢复的采纳回执，恢复写入后不能沿用旧授权', async (t) => {
  let blocked = false
  const f = fixture(t, { onSubmit() { blocked = true } })
  const rename = fs.renameSync
  t.mock.method(fs, 'renameSync', (from, to) => {
    if (blocked && to === f.stateFile) throw new Error('private-storage')
    rename(from, to)
  })
  await f.enable()
  assert.equal(f.assistant.snapshot().mode, 'paused')
  assert.ok(!f.calls.includes('preview'))
  blocked = false
  await f.tick()
  paused(f, 'storage')
  assert.equal(read(f.stateFile).reversible[0].id, proposal.id)
  assert.equal(f.assistant.snapshot().needsExport, true)
  assert.doesNotMatch(fs.readFileSync(f.stateFile, 'utf8'), /private-storage/)
  assert.equal((await f.assistant.rollback(proposal.id, '撤销')).ok, true)
})
