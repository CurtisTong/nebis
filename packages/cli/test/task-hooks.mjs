import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { translateHook } from '../src/hook.mjs'
import { normalize } from '../src/record.mjs'
import { sha256 } from '../src/util.mjs'

const bin = fileURLToPath(new URL('../bin/nebis.mjs', import.meta.url))

function sandbox(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nebis-native-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const home = path.join(root, 'home')
  const cwd = path.join(root, 'repo')
  for (const dir of [home, cwd]) fs.mkdirSync(dir)
  const env = { ...process.env, HOME: home, USERPROFILE: home }
  delete env.NEBIS_TEAM_DIR
  delete env.DSH_PROFILE_DIR
  function run(args, input, status = 0) {
    const result = spawnSync(process.execPath, [bin, ...args], { cwd, env, encoding: 'utf8', input: JSON.stringify(input) })
    assert.equal(result.status, status, `${args.join(' ')} ${result.stderr}`)
    return result.stdout.trim()
  }
  run(['init'])
  const file = (name) => path.join(cwd, '.nebis', name)
  const event = (hook_event_name, fields = {}, tool = 'zcode') => run(['hook', '--tool', tool], {
    hook_event_name, session_id: 's1', cwd, ...fields,
  })
  const rows = () => fs.readdirSync(file('queue')).filter((f) => f.endsWith('.jsonl'))
    .flatMap((name) => fs.readFileSync(file(`queue/${name}`), 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse))
  return { cwd, home, file, run, event, rows, env }
}

for (const [command, args, id] of [
  ['hook', ['--tool', 'zcode'], { hook_event_name: 'Stop', event_id: 'private-event' }],
  ['record', ['--tool', 'opencode', '--source', 'plugin'], { requestId: 'private-request' }],
]) {
  test(`${command} 匿名重投保留两条观测，只按稳定标识计一次任务`, (t) => {
    const { run, rows } = sandbox(t)
    const send = (input) => run([command, ...args], input)
    const count = () => JSON.parse(run(['status', '--json'])).counter.n
    send(id)
    send(command === 'record' ? { request_id: id.requestId } : id)
    assert.equal(count(), 1)
    const records = rows()
    assert.equal(records.length, 2)
    if (command === 'record') assert.ok(records.every((row) => row.requestId === sha256(id.requestId)))
    assert.match(records[0].session, /^anon-/)
    assert.equal(records[1].session, records[0].session)
    assert.doesNotMatch(JSON.stringify(records), /private-/)
    assert.equal(JSON.parse(run(['tasks', '--json'])).summary.tasks, 0)
    for (let i = 0; i < 2; i++) send({ hook_event_name: 'Stop', turn_id: 1, task_id: 'local', error: 'same' })
    assert.equal(count(), 3)
  })
}

test('匿名标识隔离来源、宿主、目录、事件和独立任务，无可核对标识时不按内容合并', () => {
  const hook = (fields, tool = 'zcode', cwd = '/a') => translateHook({ hook_event_name: 'Stop', ...fields }, { tool, cwd }).session
  const record = (fields, source = 'plugin') => normalize(fields, { tool: 'zcode', cwd: '/a', source }).session
  const event = { event_id: 'evt' }
  assert.equal(hook(event), hook({ eventId: 'evt' }))
  assert.equal(hook({ request_id: 'req' }), hook({ requestId: 'req' }))
  assert.equal(record({ requestId: 'req' }), record({ requestHash: sha256('req') }))
  assert.equal(record({ requestId: 'req' }), record({ billing: { requestId: 'req' } }))
  const failure = { hook_event_name: 'PostToolUseFailure', request_id: 'req' }
  const ids = [hook(event), hook({ event_id: 'other' }), hook(event, 'codex'), hook(event, 'zcode', '/b'),
    hook({ ...event, hook_event_name: 'SessionEnd' }), hook({ ...event, task_id: 'a' }), hook({ ...event, task_id: 'b' }),
    hook({ ...failure, tool_use_id: 'a' }), hook({ ...failure, tool_use_id: 'b' }),
    hook({ request_id: 'evt' }), record(event), record(event, 'agent')]
  assert.equal(new Set(ids).size, ids.length)
  assert.notEqual(hook(failure), hook(failure))
  assert.equal(hook({ ...failure, tool_use_id: 'a' }), hook({ ...failure, toolUseId: 'a' }))
  for (const fields of [{}, { event_id: ' ' }, { eventId: 'unknown' }, { requestId: 'unknown' },
    { request_id: {} }, { requestHash: 'invalid' }, { turnId: 1 }]) {
    assert.notEqual(hook(fields), hook(fields))
    assert.notEqual(record(fields), record(fields))
  }
  assert.equal(hook({ ...event, session_id: 'real' }), 'real')
  assert.equal(record({ ...event, session: 'real' }), 'real')
})

test('匿名 Claude SessionEnd 仅从完整转录的唯一真实请求识别重投', (t) => {
  const { cwd, run, rows } = sandbox(t)
  const transcript_path = path.join(cwd, 'transcript.jsonl')
  const payload = { transcript_path, hook_event_name: 'SessionEnd' }
  const assistant = (requestId) => ({ type: 'assistant', requestId, message: { role: 'assistant' } })
  const write = (...entries) => fs.writeFileSync(transcript_path, entries.map((r) => JSON.stringify(r)).join('\n') + '\n')
  write(assistant('private-request'), assistant('private-request'))
  for (let i = 0; i < 2; i++) run(['hook', '--tool', 'claude-code'], payload)
  assert.equal(JSON.parse(run(['status', '--json'])).counter.n, 1)
  const [first, retry] = rows()
  assert.equal(first.session, retry.session)
  assert.doesNotMatch(JSON.stringify(first), /private-request/)
  const session = () => translateHook(payload, { tool: 'claude-code', cwd }).session
  write(assistant('other'))
  assert.notEqual(session(), first.session)
  for (const entries of [[assistant()], [assistant('unknown')], [assistant('one'), assistant('two')],
    [{ type: 'assistant', message: { id: 'message-only' } }]]) {
    write(...entries)
    assert.notEqual(session(), session())
  }
  write(assistant('private-request'))
  fs.appendFileSync(transcript_path, '{')
  assert.notEqual(session(), session())
})

test('插件上报占位请求摘要时匿名任务仍然独立', () => {
  const session = () => normalize({ requestHash: sha256('unknown') }, { tool: 'opencode', source: 'plugin' }).session
  assert.notEqual(session(), session())
})

test('边界日志截断时保留完整前缀并可诊断，原始字节、宿主输出和其他会话不受影响', (t) => {
  const { event, file, run } = sandbox(t)
  const submit = (session_id) => event('UserPromptSubmit', { session_id, prompt: '实现 private-prompt' })
  submit('private-session')
  const dir = file('stats/boundaries')
  const log = path.join(dir, fs.readdirSync(dir)[0])
  const valid = fs.readFileSync(log)
  fs.appendFileSync(log, '{"private-tail":')
  const before = fs.readFileSync(log)
  assert.equal(submit('private-session'), '')
  assert.equal(submit('independent'), '')
  const drops = JSON.parse(run(['doctor', '--json'])).defects.droppedTurns
  assert.deepEqual(drops.map(({ tool, reason }) => [tool, reason]), [['zcode', 'task-boundary-incomplete']])
  const report = JSON.parse(run(['tasks', '--json']))
  assert.equal(report.summary.tasks, 2)
  assert.match(report.warnings.join(' '), /boundaries.*incomplete/i)
  assert.doesNotMatch(JSON.stringify([drops, report]), /private-|nebis-native-/)
  assert.deepEqual(fs.readFileSync(log), before)
  fs.writeFileSync(log, valid)
  submit('private-session')
  assert.equal(fs.readFileSync(log, 'utf8').trim().split('\n').length, 2)
})

test('截断前两项验收各自保留，未能划界的后续记录不覆盖最后一项，反馈拒写', (t) => {
  const { run, event, file } = sandbox(t)
  const tasks = () => JSON.parse(run(['tasks', '--json']))
  for (const [task_id, accepted, humanMinutes] of [['a', false, 20], ['b', true, 10]]) {
    event('UserPromptSubmit', { task_id, prompt: `实现 ${task_id}` })
    event('Stop', { task_id, accepted, humanMinutes })
  }
  const before = tasks().tasks
  assert.deepEqual(before.map((row) => [row.accepted, row.humanMinutes]).sort(), [[false, 20], [true, 10]])
  const dir = file('stats/boundaries')
  const log = path.join(dir, fs.readdirSync(dir)[0])
  fs.appendFileSync(log, '{"private-tail":')
  const original = fs.readFileSync(log)
  assert.deepEqual(tasks().tasks, before)
  event('UserPromptSubmit', { prompt: '新的独立任务' })
  event('Stop', { accepted: false, humanMinutes: 100 })
  const result = tasks()
  assert.deepEqual(result.tasks, before)
  assert.equal(result.excluded, 1)
  assert.match(result.warnings.join(' '), /ambiguous task/)
  const failure = run(['feedback', '--task', before[0].id, '--accepted', '--write', '--json'], undefined, 2)
  assert.match(failure, /Incomplete task history/)
  assert.ok(!fs.existsSync(file(`stats/feedback/${before[0].id}.jsonl`)))
  assert.deepEqual(fs.readFileSync(log), original)
})

test('任务前按需返回有限上下文，原始输入和命中都不入队', (t) => {
  const { event, rows, file } = sandbox(t)
  const values = Array.from({ length: 8 }, (_, i) => ({ id: `m-${i}`, status: 'merged', claim: `订单导出必须分页${i}` }))
  values.push({ id: 'm-old', status: 'merged', claim: '订单导出过期规则', validUntil: '2000-01-01' })
  fs.writeFileSync(file('memory.jsonl'), values.map((x) => JSON.stringify(x)).join('\n') + '\n')
  for (const tool of ['zcode', 'claude-code']) {
    const result = JSON.parse(event('UserPromptSubmit', { prompt: '修复订单导出 private_input' }, tool))
    assert.deepEqual(Object.keys(result), ['hookSpecificOutput'])
    const { hookEventName, additionalContext } = result.hookSpecificOutput
    assert.equal(hookEventName, 'UserPromptSubmit')
    assert.equal(additionalContext.match(/必须分页/g).length, 3)
    assert.doesNotMatch(additionalContext, /private_input|过期规则/)
    assert(Buffer.byteLength(additionalContext) <= 2048)
    assert.equal(event('UserPromptSubmit', { prompt: 'unrelated' }, tool), '')
  }
  assert.deepEqual(rows(), [])
  assert(!fs.existsSync(file('usage.jsonl')))
})

test('ZCode 只在已观测的工作之后采集纠正，不把工具输入或提示词原文带入存储', (t) => {
  const { event, rows, run } = sandbox(t)
  const prompt = '错了，应该使用 pnpm private_input'
  assert.equal(event('UserPromptSubmit', { prompt }), '')
  assert.equal(rows().length, 0)
  assert.equal(event('Stop', { last_assistant_message: 'done' }), '')
  assert.equal(event('UserPromptSubmit', { prompt, session_id: 'other' }), '')
  assert.equal(event('UserPromptSubmit', { prompt: '帮我解释不对称加密' }), '')
  assert.equal(event('UserPromptSubmit', { prompt }), '')
  assert.equal(event('PostToolUseFailure', { tool_name: 'Bash', error: 'npm failed private_error', tool_input: { command: 'private_command' } }), '')
  const records = rows()
  assert.equal(records.length, 3)
  assert(records.every((row) => row.source === 'native-hook' && row.tool === 'zcode'))
  assert.equal(records[1].signals[0].categories.explicit, 1)
  assert.match(records[1].signals[0].refs[0], /^explicit#[0-9a-f]{16}$/)
  assert.match(records[2].signals[0].refs[0], /^Bash:failure#[0-9a-f]{16}$/)
  assert.doesNotMatch(JSON.stringify(records), /private_|pnpm/)
  assert.equal(JSON.parse(run(['status', '--json'])).counter.n, 1)
  assert.equal(JSON.parse(run(['reflect', '--compact', '--json'])).records.length, 2)
})

test('中断不计工具错误，禁用的钩子和手动命令不被改写', (t) => {
  const { run, cwd, event, rows } = sandbox(t)
  event('PostToolUseFailure', { is_interrupt: true, tool_name: 'Read', error: 'cancelled' })
  assert.equal(rows()[0].outcome, 'aborted')
  assert.deepEqual(rows()[0].signals, [])
  const dir = path.join(cwd, '.zcode')
  fs.mkdirSync(dir)
  const config = path.join(dir, 'config.json')
  const before = JSON.stringify({ hooks: { enabled: false, events: {} } })
  fs.writeFileSync(config, before)
  const args = ['adapters', '--apply', '--auto-recall', '--tool', 'zcode', '--scope', 'project', '--write', '--json']
  assert.equal(JSON.parse(run(args, undefined, 5)).plans[0].action, 'error')
  assert.equal(fs.readFileSync(config, 'utf8'), before)
  assert.equal(JSON.parse(run([...args, '--command', 'nebis record'], undefined, 5)).plans[0].action, 'error')
  assert.deepEqual(fs.readdirSync(dir), ['config.json'])
})

test('只把成功读取的受管技能正文关联到当前会话，不采集普通文件或工具返回内容', (t) => {
  const { cwd, run, file, rows, event } = sandbox(t)
  const own = file('skills/orders')
  const other = path.join(cwd, 'other/orders')
  for (const dir of [own, other]) {
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(path.join(dir, 'SKILL.md'), '---\nname: orders\ndescription: Order export\n---\nprivate-text')
  }
  run(['export', '--tool', 'agents', '--write'])
  const payload = (file_path) => ({ tool_name: 'Read', tool_input: { file_path }, tool_response: 'private-text' })
  event('PostToolUse', payload(path.join(other, 'SKILL.md')))
  event('PostToolUse', payload('README.md'))
  event('PostToolUse', { ...payload(path.join(own, 'SKILL.md')), tool_name: 'Write' })
  event('PostToolUse', { ...payload(path.join(own, 'SKILL.md')), tool_response: { is_error: true } })
  assert(!fs.existsSync(file('usage.jsonl')))
  for (const tool of ['zcode', 'claude-code']) {
    event('PostToolUse', { ...payload('.agents/skills/orders/SKILL.md'), session_id: tool }, tool)
  }
  const log = fs.readFileSync(file('usage.jsonl'), 'utf8')
  assert.doesNotMatch(log, /private-text|SKILL.md|\.agents/)
  assert.deepEqual(log.trim().split('\n').map((line) => JSON.parse(line).session), ['zcode', 'claude-code'])
  assert.equal(rows().length, 0)
  event('Stop', { session_id: 'zcode' })
  assert.equal(JSON.parse(run(['health', '--json'])).skills[0].sessions, 1)
})

test('显式安装任务事件后可重入和卸载，保留其他钩子', (t) => {
  const { run, cwd } = sandbox(t)
  for (const tool of ['zcode', 'claude-code']) {
    const file = path.join(cwd, tool === 'zcode' ? '.zcode/config.json' : '.claude/settings.json')
    fs.mkdirSync(path.dirname(file), { recursive: true })
    const events = { UserPromptSubmit: [{ hooks: [{ type: 'command', command: 'other' }] }] }
    const before = { hooks: tool === 'zcode' ? { enabled: true, events } : events }
    fs.writeFileSync(file, JSON.stringify(before))
    const args = ['adapters', '--scope', 'project', '--tool', tool, '--json']
    const install = [...args, '--apply', '--auto-recall']
    const inspect = () => JSON.parse(fs.readFileSync(file, 'utf8'))
    if (tool === 'zcode') assert.equal(JSON.parse(run(install)).plans[0].needsTrust, true)
    else run(install)
    assert.deepEqual(inspect(), before)
    run([...install, '--write'])
    const active = inspect().hooks
    const hooks = active.events ?? active
    assert.equal(hooks.UserPromptSubmit.length, 2)
    assert.equal(hooks.PostToolUse[0].matcher, '^Read$')
    if (tool === 'zcode') {
      assert.equal(JSON.parse(run(['doctor', '--json'])).adapters.find((row) => row.id === tool).verified, 4)
      assert.equal(hooks.Stop.length, 1)
      assert.equal(hooks.PostToolUseFailure.length, 1)
    } else assert.equal(hooks.SessionEnd.length, 1)
    assert.equal(JSON.parse(run([...install, '--write'])).plans[0].action, 'unchanged')
    run([...args, '--uninstall', '--write'])
    assert.deepEqual(inspect(), before)
  }
  run(['adapters', '--apply', '--auto-recall', '--tool', 'cursor'], undefined, 2)
  run(['adapters', '--apply', '--auto-recall'], undefined, 2)
})
