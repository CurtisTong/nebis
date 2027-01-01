import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { setTimeout as wait } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { apply } from '../../dsh/dist/index.js'
import opencode from '../../opencode/nebis.js'

const bin = fileURLToPath(new URL('../bin/nebis.mjs', import.meta.url))
const kernel = { command: process.execPath, commandArgs: [bin] }
const prompt = '修复订单导出 private_input'
const json = (file) => JSON.parse(fs.readFileSync(file, 'utf8'))

function sandbox(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'nebis-host-')))
  const home = path.join(root, 'home')
  const cwd = path.join(root, 'repo')
  for (const dir of [home, cwd]) fs.mkdirSync(dir)
  // 插件的实际子进程继承测试进程环境。隔离宿主目录、命令覆盖与插件发现。
  const keys = ['HOME', 'USERPROFILE', 'NEBIS_CMD', 'NEBIS_CMD_ARGS', 'NEBIS_OPENCODE_AUTO_RECALL', 'NEBIS_ADAPTERS', 'NEBIS_ADAPTER_PATHS', 'NEBIS_TEAM_DIR', 'NEBIS_REMOTE_DIR', 'DSH_PROFILE_DIR']
  const env = { ...process.env }
  for (const key of keys) delete process.env[key]
  Object.assign(process.env, { HOME: home, USERPROFILE: home })
  t.after(async () => {
    for (const key of keys) {
      if (env[key] === undefined) delete process.env[key]
      else process.env[key] = env[key]
    }
    // A plugin's spawned recorder may still be finishing its write just after
    // the queue file appears; retry briefly instead of racing its ENOTEMPTY.
    for (let attempt = 0; attempt < 100; attempt += 1) {
      try {
        fs.rmSync(root, { recursive: true, force: true })
        return
      } catch (err) {
        if (attempt === 99) throw err
        await wait(100)
      }
    }
  })
  assert.equal(os.homedir(), home)
  const run = (args, input, status = 0) => {
    const result = spawnSync(process.execPath, [bin, ...args], { cwd, input: JSON.stringify(input), encoding: 'utf8' })
    assert.equal(result.status, status, `${args.join(' ')} ${result.stderr}`)
    return result.stdout.trim()
  }
  const seed = (scope) => {
    run(['init', '--scope', scope])
    const store = path.join(scope === 'user' ? home : cwd, '.nebis')
    fs.writeFileSync(path.join(store, 'memory.jsonl'), JSON.stringify({ id: 'm-orders', status: 'merged', claim: `订单导出必须分页 ${scope}` }) + '\n')
    return (dir) => {
      const folder = path.join(store, dir)
      if (!fs.existsSync(folder)) return []
      return fs.readdirSync(folder).filter((file) => file.endsWith('.jsonl')).flatMap((file) =>
        fs.readFileSync(path.join(folder, file), 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse))
    }
  }
  return { home, cwd, run, seed }
}

function checkHistory(rows, tool) {
  const boundaries = rows('stats/boundaries')
  const recalls = rows('stats/recalls')
  assert.deepEqual(boundaries.map((row) => row.tool), [tool])
  assert.deepEqual(recalls.map((row) => row.tool), [tool])
  assert.equal(boundaries[0].session, recalls[0].session)
  assert.doesNotMatch(JSON.stringify([...boundaries, ...recalls]), /private_input|必须分页|host-session/)
  assert.deepEqual(rows('queue'), [])
}

test('宿主能力矩阵单独标记任务前契约，Cursor 及插件不写入未确认的配置', (t) => {
  const { run, cwd } = sandbox(t)
  const adapters = JSON.parse(run(['adapters', '--json']))
  const capability = (id) => adapters.find((item) => item.id === id).autoRecall
  for (const tool of ['zcode', 'claude-code', 'codex']) assert.equal(capability(tool).event, 'UserPromptSubmit')
  assert.equal(capability('cursor').supported, false)
  assert.match(capability('cursor').gap, /beforeSubmitPrompt/)
  assert.match(capability('opencode').gap, /2\.x/)
  assert.match(capability('deepseek-harness').optIn, /autoRecall/)
  for (const tool of ['cursor', 'opencode', 'deepseek-harness']) {
    run(['adapters', '--tool', tool, '--scope', 'project', '--apply', '--auto-recall', '--write'], undefined, 2)
  }
  assert.deepEqual(fs.readdirSync(cwd), [])
})

test('自动接线拒绝改写包装命令和嵌套配置，仍能升级直接调用并接受显式覆盖', (t) => {
  const { run, cwd } = sandbox(t)
  const dir = path.join(cwd, '.claude')
  fs.mkdirSync(dir)
  const file = path.join(dir, 'settings.json')
  const args = ['adapters', '--tool', 'claude-code', '--scope', 'project', '--apply', '--auto-recall', '--json', '--write']
  const old = { type: 'command', command: 'node /old/nebis.mjs hook --tool claude-code', timeout: 12 }
  const wrapper = { ...old, command: 'wrapper nebis hook --tool claude-code' }
  for (const [name, handler] of [
    ['SessionEnd', wrapper], ['UserPromptSubmit', wrapper], ['PostToolUse', wrapper],
    ['SessionEnd', { ...old, metadata: { command: 'nebis record' } }],
    ['UserPromptSubmit', { ...old, command: 'nebis hook --tool claude-code --scope user' }],
  ]) {
    const group = { hooks: [handler], ...(name === 'PostToolUse' && { matcher: '^Read$' }) }
    const before = JSON.stringify({ hooks: { [name]: [group] } })
    fs.writeFileSync(file, before)
    const [plan] = JSON.parse(run(args, undefined, 5)).plans
    assert.equal(plan.action, 'error')
    assert.match(plan.reason, new RegExp(name))
    assert.equal(fs.readFileSync(file, 'utf8'), before)
    assert.deepEqual(fs.readdirSync(dir), ['settings.json'])
  }
  fs.writeFileSync(file, JSON.stringify({ hooks: { SessionEnd: [{ hooks: [old] }], UserPromptSubmit: [{ hooks: [old] }] } }))
  const [upgrade] = JSON.parse(run(args)).plans
  assert.equal(upgrade.action, 'update')
  for (const name of ['SessionEnd', 'UserPromptSubmit']) {
    assert.deepEqual(json(file).hooks[name], [{ hooks: [{ ...old, command: upgrade.command }] }])
  }
  assert.equal(JSON.parse(run(args)).plans[0].action, 'unchanged')
  run([...args, '--command', wrapper.command])
  assert.equal(json(file).hooks.SessionEnd[0].hooks[0].command, `${wrapper.command} --scope project`)
})

test('Codex 只有显式启用才安装提交钩子，预览、升级和卸载都保留用户配置', (t) => {
  const { run, seed, cwd, home } = sandbox(t)
  const dir = path.join(cwd, '.codex')
  fs.mkdirSync(dir)
  const file = path.join(dir, 'hooks.json')
  const original = { hooks: { UserPromptSubmit: [{ hooks: [{ type: 'command', command: 'other' }, { type: 'command', command: 'wrapper nebis hook --tool codex' }] }] } }
  fs.writeFileSync(file, JSON.stringify(original))
  const args = ['adapters', '--tool', 'codex', '--scope', 'project', '--json']
  run([...args, '--apply', '--write', '--command', 'nebis hook --tool codex'])
  assert.deepEqual(json(file).hooks.UserPromptSubmit, original.hooks.UserPromptSubmit)
  const before = fs.readFileSync(file, 'utf8')
  run([...args, '--apply', '--auto-recall', '--command', 'wrapper nebis hook --tool codex', '--write'], undefined, 5)
  const setup = ['setup', '--tool', 'codex', '--json']
  const preview = JSON.parse(run(setup))
  assert.equal(preview.wiring.needsTrust, true)
  assert.deepEqual(preview.wiring.missingEvents, ['UserPromptSubmit'])
  assert.match(preview.suggestions.join(' '), /\/hooks/)
  assert.equal(fs.readFileSync(file, 'utf8'), before)
  assert.equal(JSON.parse(run([...setup, '--write'])).wiring.verified, true)
  const { hooks } = json(file)
  assert.deepEqual(Object.keys(hooks).sort(), ['SessionEnd', 'UserPromptSubmit'])
  assert.deepEqual(hooks.UserPromptSubmit[0], original.hooks.UserPromptSubmit[0])
  assert.equal(hooks.UserPromptSubmit[1].hooks[0].timeout, 3)
  assert.match(hooks.UserPromptSubmit[1].hooks[0].command, /hook --tool codex --scope project$/)
  assert.equal(JSON.parse(run([...args, '--apply', '--auto-recall', '--write'])).plans[0].action, 'unchanged')
  const rows = seed('project')
  const event = { session_id: 'host-session', turn_id: 'turn1', cwd, model: 'test', permission_mode: 'default', transcript_path: null }
  const submit = { ...event, hook_event_name: 'UserPromptSubmit', prompt }
  const hook = ['hook', '--tool', 'codex', '--scope', 'project']
  const output = JSON.parse(run(hook, submit)).hookSpecificOutput
  assert.equal(output.hookEventName, 'UserPromptSubmit')
  assert.match(output.additionalContext, /必须分页 project/)
  assert.doesNotMatch(output.additionalContext, /private_input/)
  checkHistory(rows, 'codex')
  assert.equal(run(hook, { ...event, hook_event_name: 'SessionEnd' }), '')
  assert.equal(rows('queue')[0].source, 'native-hook')
  const { activity } = JSON.parse(run(setup))
  for (const key of ['SessionEnd', 'UserPromptSubmit']) assert.equal(activity.events[key].count, 1)
  assert.equal(JSON.parse(run([...args, '--uninstall', '--write'])).plans[0].removed, 2)
  assert.deepEqual(json(file), original)
  assert.deepEqual(fs.readdirSync(home), [])
})

test('Codex 用户级 setup 可从 config.toml 检测宿主，保留信任设置和已有处理器', (t) => {
  const { home, run } = sandbox(t)
  const dir = path.join(home, '.codex')
  fs.mkdirSync(dir)
  const toml = path.join(dir, 'config.toml')
  const file = path.join(dir, 'hooks.json')
  const original = '[features]\nhooks = true\n'
  fs.writeFileSync(toml, original)
  const setup = ['setup', '--tool', 'codex', '--scope', 'user', '--json']
  const preview = JSON.parse(run(setup))
  assert(preview.wiring.environment.recommendations.find((item) => item.tool === 'codex').detectedBy.includes('user'))
  assert.equal(preview.wiring.needsTrust, true)
  assert(!fs.existsSync(file))
  run([...setup, '--write'])
  const existing = json(file)
  const custom = { type: 'command', command: 'my-helper' }
  existing.hooks.UserPromptSubmit[0].hooks.push(custom)
  fs.writeFileSync(file, JSON.stringify(existing))
  const removed = JSON.parse(run([...setup, '--uninstall', '--write']))
  assert.equal(removed.wiring.removed, 2)
  assert.equal(removed.wiring.needsTrust, false)
  assert.deepEqual(json(file), { hooks: { UserPromptSubmit: [{ hooks: [custom] }] } })
  assert.equal(fs.readFileSync(toml, 'utf8'), original)
})

test('OpenCode 1.x 仅向当前主会话的模型请求追加一次合成参考，2.x 继续只观察事件', async (t) => {
  const { cwd, seed } = sandbox(t)
  const rows = seed('project')
  const sessionID = 'host-session'
  const info = { role: 'user', id: 'msg_new', sessionID }
  const parts = [{ type: 'text', text: prompt }]
  const session = { id: sessionID, directory: cwd }
  const input = { directory: cwd, client: { session: {
    get: async () => ({ data: session }), messages: async () => ({ data: [{ info, parts }] }),
  } } }
  const transform = 'experimental.chat.messages.transform'
  assert.equal((await opencode.server(input, kernel))[transform], undefined)
  process.env.NEBIS_OPENCODE_AUTO_RECALL = '1'
  assert.equal((await opencode.server(input, { ...kernel, autoRecall: false }))[transform], undefined)
  const hooks = await opencode.server(input, kernel)
  const message = { info, parts }
  const trigger = async (target = message, submit = true) => {
    if (submit) await hooks['chat.message']({ sessionID }, { message: target.info, parts: target.parts })
    const output = { messages: [target] }
    await hooks[transform]({}, output)
    return output.messages[0]
  }
  assert.equal(await trigger(message, false), message)
  for (const patch of [{ parentID: 'owner' }, { directory: path.dirname(cwd) }]) {
    Object.assign(session, patch)
    assert.equal(await trigger(), message)
    delete session.parentID
    session.directory = cwd
  }
  for (const marker of ['synthetic', 'ignored']) {
    const skipped = { info, parts: [{ ...parts[0], [marker]: true }] }
    assert.equal(await trigger(skipped), skipped)
  }
  assert.deepEqual(rows('stats/boundaries'), [])
  const result = await trigger()
  assert.equal(message.parts.length, 1)
  assert.equal(result.parts[1].synthetic, true)
  assert.match(result.parts[1].text, /必须分页 project/)
  assert.equal(await trigger(message, false), message)
  checkHistory(rows, 'opencode')
  await hooks.event({ event: { type: 'session.idle', properties: { sessionID } } })
  const [record] = rows('queue')
  assert.equal(record.session, sessionID)
  assert.equal(record.source, 'plugin')
  assert.deepEqual(record.signals, [])
  const cleanup = await opencode.setup({ options: { ...kernel, autoRecall: true }, event: { subscribe: () => [] } })
  cleanup()
  assert.equal(rows('stats/boundaries').length, 1)
})

test('DSH 只为根代理第一步的用户消息注入并保留中间件决策，结束记录仍在用户存储', async (t) => {
  const { cwd, seed } = sandbox(t)
  const user = seed('user')
  const project = seed('project')
  const session = { header: { id: 'host-session', cwd } }
  const agent = { session }
  const handlers = {}
  const ctx = {
    on: (name, fn) => { handlers[name] = fn },
    inject: (services, callback) => { if (services.includes('subagents')) callback(ctx) },
    subagents: { rootOf: () => agent },
  }
  const config = { ...kernel, panel: { enabled: false }, alwaysRecord: true }
  apply(ctx, config)()
  assert.equal(handlers['agent/pre-step'], undefined)
  const cleanup = apply(ctx, { ...config, autoRecall: true })
  const event = (type, data) => handlers['session/event'](session, { type, data })
  const step = handlers['agent/pre-step']
  const payload = { agent, step: 1, turn: 2, signal: new AbortController().signal }
  const message = { role: 'user', content: [{ type: 'text', text: prompt }], source: { kind: 'user' } }
  const enter = { kind: 'enter', startsRequestSeries: true, messages: [message] }
  event('turn/start', { turn: 2 })
  for (const patch of [{ step: 2 }, { agent: { session } }, { signal: AbortSignal.abort() }]) {
    assert.equal(await step({ ...payload, ...patch }, () => enter), enter)
  }
  for (const skip of [{ kind: 'reject' }, { kind: 'enter', messages: [{ ...message, source: { kind: 'skill-catalog' } }] }]) {
    assert.equal(await step(payload, () => skip), skip)
  }
  assert.deepEqual(user('stats/boundaries'), [])
  const result = await step(payload, () => enter)
  assert.equal(result.startsRequestSeries, true)
  assert.equal(enter.messages.length, 1)
  const addition = result.messages[1]
  assert.equal(addition.source.kind, 'nebis-dsh')
  assert.match(addition.content[0].text, /必须分页 user/)
  assert.equal(await step(payload, () => result), result)
  checkHistory(user, 'deepseek-harness')
  event('user/message', addition)
  event('turn/end', { turn: 2 })
  for (let i = 0; i < 200; i++) {
    if (user('queue').length && !fs.existsSync(path.join(os.homedir(), '.nebis/.lock'))) break
    await wait(25)
  }
  const [record] = user('queue')
  assert.equal(record.session, session.header.id)
  assert.equal(record.cwd, cwd)
  assert.equal(record.source, 'plugin')
  assert.deepEqual(record.signals, [])
  assert.deepEqual(project('stats/recalls'), [])
  assert.deepEqual(project('queue'), [])
  cleanup()
})

test('两个插件遇到内核缺失、异常输出或超时，均保留原请求', async (t) => {
  const { cwd } = sandbox(t)
  const sessionID = 'host-session'
  const agent = { session: { header: { id: sessionID, cwd } } }
  const info = { role: 'user', sessionID, id: 'msg_test' }
  const parts = [{ type: 'text', text: prompt }]
  const enter = { kind: 'enter', messages: [{ role: 'user', content: parts, source: { kind: 'user' } }] }
  const input = { directory: cwd, client: { session: { get: async () => ({ data: { id: sessionID, directory: cwd } }) } } }
  for (const config of [
    { command: path.join(cwd, 'missing') },
    { command: process.execPath, commandArgs: ['-e', 'process.stdout.write("invalid")'] },
    { command: process.execPath, commandArgs: ['-e', 'setTimeout(() => {}, 15000)'] },
  ]) {
    let step
    const cleanup = apply({
      on() {},
      inject: (_, callback) => callback({ subagents: { rootOf: () => agent }, on: (_, fn) => { step = fn } }),
    }, { ...config, panel: { enabled: false }, autoRecall: true })
    const hooks = await opencode.server(input, { ...config, autoRecall: true })
    const message = { info, parts }
    const messages = [message]
    await hooks['chat.message']({ sessionID }, { message: info })
    const [decision] = await Promise.all([
      step({ agent, step: 1, turn: 1 }, () => enter),
      hooks['experimental.chat.messages.transform']({}, { messages }),
    ])
    assert.equal(decision, enter)
    assert.equal(messages[0], message)
    cleanup()
  }
})

test('DSH 未开启召回时用户库保留记录且没有注入', async (t) => {
  const { cwd, seed } = sandbox(t)
  const user = seed('user')
  const project = seed('project')
  const handlers = {}
  const stop = apply({ on: (name, handler) => { handlers[name] = handler } }, { ...kernel, panel: { enabled: false }, alwaysRecord: true })
  try {
    const session = { header: { id: 'review-session', cwd } }
    handlers['session/event'](session, { type: 'turn/end', data: { turn: 1 } })
    for (let i = 0; i < 200 && !user('queue').length; i++) await wait(25)
    assert.equal(user('queue').length, 1)
    assert.equal(user('queue')[0].tool, 'deepseek-harness')
    assert.deepEqual(user('stats/recalls'), [])
    assert.deepEqual(project('queue'), [])
  } finally { stop() }
})
