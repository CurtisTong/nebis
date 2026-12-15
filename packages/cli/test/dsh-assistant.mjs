import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createPanel, runKernelJson } from '../../dsh/panel.js'
import { createAssistant } from '../../dsh/assistant.js'
import { createReflector } from '../../dsh/reflection.js'

const cli = fileURLToPath(new URL('../bin/nebis.mjs', import.meta.url))
const auto = { mode: 'auto', confirmed: true }
const ok = (value) => ({ ok: true, value })
const proposal = { id: 'p-20261210-123', claim: '检查调用的文件路径。' }
const preview = { token: 'preview', changes: [{ skill: 'nebis-memory', action: 'update' }], conflicts: [] }

function temp(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nebis-dsh-'))
  t.after(() => fs.rmSync(dir, { force: true, recursive: true }))
  return dir
}

function fixture(t, options = {}) {
  let clock = Date.now()
  let batch = { id: 'b-test', attempts: 0 }
  const submissions = []
  const calls = []
  const run = async (args, input) => {
    calls.push(args)
    if (args[0] === 'status') return ok({ batch, reflectWouldOpen: false })
    if (args.includes('--check')) return ok({ supported: true })
    if (args[0] === 'reflect') {
      assert.deepEqual(args, ['reflect', '--compact', '--expect-batch', batch.id, '--expect-attempt', String(batch.attempts)])
      batch = { ...batch, attempts: batch.attempts + 1 }
      return ok({ due: true, batch, records: [{}] })
    }
    assert.equal(args[0], 'reflect-submit')
    submissions.push(input)
    assert.equal(input.batchId, batch.id)
    assert.equal(input.attempt, batch.attempts)
    batch = null
    return ok({ id: input.batchId, closed: true, proposals: [proposal], autoMerge: { merged: input.auto ? [proposal] : [], skipped: [] } })
  }
  const assistant = createAssistant({
    run, scope: 'user', stateFile: null, now: () => clock, changed() {}, due: () => !!batch,
    shortcuts: { preview: async () => ok(preview), apply: async () => ok({ applied: 1 }) },
    reflector: async () => [proposal], ...options,
  })
  assistant.start()
  t.after(() => assistant.stop())
  return { assistant, submissions, calls, advance: (ms) => { clock += ms }, set: (value) => { batch = value } }
}

test('默认人工，明确同意才可开启；手动复盘不自动合并', async (t) => {
  const { assistant, calls, submissions } = fixture(t)
  assistant.check()
  assert.equal(assistant.snapshot().mode, 'manual')
  assert.equal((await assistant.configure({ mode: 'auto' })).ok, false)
  assert.equal((await assistant.configure({ ...auto, dailyLimit: 0 })).ok, false)
  assert.equal((await assistant.configure({ ...auto, failureLimit: 6 })).ok, false)
  assert.equal(calls.length, 0)
  assert.equal(assistant.reflect().ok, true)
  assert.equal(assistant.reflect().code, 409)
  await assistant.settled()
  assert.equal(submissions.length, 1)
  assert.equal(submissions[0].auto, false)
  assert.equal(assistant.snapshot().needsExport, false)
  assert.ok(!assistant.snapshot().history.some((event) => event.kind === 'exported'))
})

test('已由外部读取的批次不被自动接管；旧 CLI 不得启动模型', async (t) => {
  const f = fixture(t, { run: async () => ({ ok: false, code: 2 }) })
  assert.equal((await f.assistant.configure(auto)).ok, false)
  assert.equal(f.assistant.snapshot().mode, 'manual')
  const other = fixture(t, { reflector: null })
  assert.equal(other.assistant.reflect().ok, false)
  assert.equal((await other.assistant.configure(auto)).ok, false)
  const external = { id: 'b-other', attempts: 2 }
  const g = fixture(t)
  g.set(external)
  await g.assistant.configure(auto)
  await g.assistant.settled()
  assert.equal(g.calls.filter(([op]) => op === 'reflect').length, 0)
  assert.equal(g.assistant.snapshot().used, 0)
})

test('两个宿主共享授权时只执行一次，在另一端暂停也能阻止采纳', async (t) => {
  const stateFile = path.join(temp(t), 'shared.json')
  const started = deferred()
  const response = deferred()
  const first = fixture(t, { stateFile, reflector: async () => { started.resolve(); return response.promise } })
  await first.assistant.configure(auto)
  await started.promise
  const second = fixture(t, { stateFile })
  second.assistant.check()
  assert.equal(second.assistant.reflect().code, 409)
  assert.equal(second.calls.length, 0)
  await second.assistant.configure({ mode: 'paused' })
  response.resolve([proposal])
  await first.assistant.settled()
  assert.equal(first.assistant.snapshot().mode, 'paused')
  assert.deepEqual(first.submissions, [])
})

test('暂停时丢弃迟到的模型响应，恢复后只继续自己持有的尝试', async (t) => {
  const ready = deferred()
  const result = deferred()
  const { assistant, submissions } = fixture(t, { reflector: (_, { signal }) => { ready.resolve(signal); return result.promise } })
  await assistant.configure(auto)
  const signal = await ready.promise
  assert.equal(assistant.snapshot().phase, 'analyzing')
  await assistant.configure({ mode: 'paused' })
  assert.equal(signal.aborted, true)
  result.resolve([proposal])
  await assistant.settled()
  assert.equal(submissions.length, 0)
  assert.equal(assistant.snapshot().mode, 'paused')
  assert.equal((await assistant.configure({ mode: 'auto' })).ok, false)
  await assistant.configure(auto)
  await assistant.settled()
  assert.equal(submissions.length, 1)
  assert.equal(submissions[0].attempt, 2)
})

function deferred() {
  let resolve
  const promise = new Promise((done) => { resolve = done })
  return { resolve, promise }
}

test('失败退避，连续失败后暂停，重启保留用量和暂停状态', async (t) => {
  const stateFile = path.join(temp(t), 'test.json')
  const { assistant, advance } = fixture(t, { stateFile, reflector: async () => { throw new Error('offline') } })
  await assistant.configure(auto)
  await assistant.settled()
  assistant.check()
  assert.equal(assistant.snapshot().used, 1)
  advance(61_000)
  assistant.check()
  await assistant.settled()
  assert.equal(assistant.snapshot().mode, 'paused')
  assert.equal(assistant.snapshot().failures, 2)
  const restarted = fixture(t, { stateFile }).assistant
  assert.equal(restarted.snapshot().mode, 'paused')
  assert.equal(restarted.snapshot().used, 2)
  assert.equal(restarted.snapshot().history[0].kind, 'paused')
  assert.equal((await restarted.configure({ mode: 'manual' })).value.mode, 'manual')
})

test('每日上限不因开关模式重置；下一天允许继续', async (t) => {
  const { assistant, set, advance, submissions } = fixture(t)
  await assistant.configure({ ...auto, dailyLimit: 1 })
  await assistant.settled()
  assert.equal(assistant.snapshot().history[0].kind, 'exported')
  set({ id: 'b-next', attempts: 0 })
  await assistant.configure({ mode: 'manual' })
  await assistant.configure(auto)
  assert.equal(assistant.reflect().ok, false)
  advance(86400_000)
  assistant.check()
  await assistant.settled()
  assert.equal(submissions.length, 2)
})

test('自动导出失败只重试导出；额外技能的写入转人工', async (t) => {
  let writes = 0
  const { assistant, submissions, advance } = fixture(t, { shortcuts: {
    preview: async () => ok(preview), apply: async () => ++writes === 1 ? { ok: false, error: 'busy' } : ok({ applied: 1 }),
  } })
  await assistant.configure(auto)
  await assistant.settled()
  assert.equal(assistant.snapshot().needsExport, true)
  advance(61_000)
  assistant.check()
  await assistant.settled()
  assert.equal(writes, 2)
  assert.equal(submissions.length, 1)
  assert.equal(assistant.snapshot().needsExport, false)
  const other = fixture(t, { shortcuts: {
    preview: async () => ok({ ...preview, changes: [{ skill: 'unrelated', action: 'create' }] }),
  } }).assistant
  await other.configure(auto)
  await other.settled()
  assert.equal(other.snapshot().history[0].kind, 'skipped')
  assert.equal(other.snapshot().needsExport, true)
})

test('快捷操作拒绝跨源、表单、任意命令及伪造的撤销目标', async () => {
  const panel = createPanel({ run: async () => assert.fail('非法请求不应到达内核') })
  const handle = panel.routes()['/api/nebis/shortcut']
  const post = (body, origin = 'http://local', type = 'application/json') => handle(new Request('http://local/api/nebis/shortcut', {
    method: 'POST', headers: { origin, 'Content-Type': type }, body: JSON.stringify(body),
  }))
  assert.equal((await post({ op: 'settings', ...auto }, 'http://other')).status, 403)
  assert.equal((await post({ op: 'reflect' }, 'http://local', 'text/plain')).status, 415)
  assert.equal((await post({ op: 'exec', command: 'status' })).status, 400)
  assert.equal((await (await post({ op: 'rollback', id: proposal.id, reason: 'test' })).json()).ok, false)
})

test('通过真实内核完成开启、独立复盘、采纳、DSH 导出、撤销和清除失效链接', async (t) => {
  const home = temp(t)
  const env = { ...process.env, HOME: home, USERPROFILE: home }
  delete env.NEBIS_TEAM_DIR
  delete env.DSH_PROFILE_DIR
  const run = runKernelJson({ command: process.execPath, commandArgs: [cli], scope: 'user', cwd: home, env })
  const call = async (args, input) => {
    const answer = await run(args, input)
    assert.equal(answer.ok, true, JSON.stringify(answer))
    return answer.value
  }
  const root = (await call(['init'])).root
  assert.equal(root, path.join(home, '.nebis'))
  fs.writeFileSync(path.join(root, 'config.json'), JSON.stringify({ N_TASKS: 4 }))
  for (let i = 1; i <= 4; i++) {
    await call(['record', '--source', 'plugin'], { session: `session-${i}`, tool: 'deepseek-harness', outcome: 'failed',
      signals: [{ type: 'S1', name: 'tool_exit_nonzero', count: 1, refs: ['ENOENT'] }] })
  }
  // macOS 临时目录本身可能带链接。显式加一层，确保其他平台也覆盖该情况。
  const alias = path.join(home, 'alias')
  fs.symlinkSync(home, alias, 'junction')
  const diagnostic = runKernelJson({ command: process.execPath, commandArgs: [cli], scope: 'user', cwd: home,
    env: { ...env, HOME: alias, USERPROFILE: alias } })
  const doctor = await diagnostic(['doctor'])
  assert.equal(doctor.value.adapters.find((item) => item.id === 'deepseek-harness').recorded, 4)
  fs.unlinkSync(alias)
  const reflector = createReflector({ agentDefaultModel: { currentSelection: () => ({ provider: 'fixture', model: 'test' }) },
    llm: { async *stream(request) {
      assert.deepEqual(request.tools, [])
      const evidence = [1, 2, 3, 4].map((step) => ({ step, signal: 'S1' }))
      const text = JSON.stringify([{ claim: proposal.claim, confidence: 'high', evidence }])
      yield { type: 'text-delta', index: 0, text }
      yield { type: 'finish', reason: { kind: 'stop' } }
    } },
  })
  const panel = createPanel({ root, run, reflector, stateFile: path.join(home, 'settings.json') })
  const dispose = panel.start()
  t.after(dispose)
  const post = async (op, params = {}) => {
    const response = await panel.routes()['/api/nebis/shortcut'](new Request('http://host/api/nebis/shortcut', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ op, locale: 'zh', ...params }),
    }))
    const result = await response.json()
    assert.equal(result.ok, true, JSON.stringify(result))
    return result.value
  }
  assert.equal((await post('today')).due, true)
  await post('settings', auto)
  await panel.assistant.settled()
  const snapshot = panel.revisionState().assistant
  assert.equal(snapshot.error, null, JSON.stringify(snapshot))
  const merge = snapshot.history.find((row) => row.kind === 'merged')
  assert.ok(merge?.canRollback, JSON.stringify(snapshot))
  const target = path.join(home, '.dsh', 'skills', 'nebis-memory', 'SKILL.md')
  assert.ok(fs.readFileSync(target, 'utf8').includes(proposal.claim))
  assert.equal((await post('search', { query: '文件路径' })).hits.length, 1)
  await post('rollback', { id: merge.id, reason: '测试撤销' })
  assert.equal(panel.assistant.snapshot().needsExport, true)
  const plan = await post('preview')
  assert.ok(plan.changes.some((row) => row.action === 'remove'))
  await post('apply', { token: plan.token })
  assert.equal(fs.existsSync(target), false)
  assert.equal(panel.assistant.snapshot().needsExport, false)
})
