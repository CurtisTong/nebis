import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { VERSION } from '../src/cli-core.mjs'

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'nebis-setup-')))
const home = path.join(root, 'home')
const repo = path.join(root, 'repo')
const cwd = path.join(repo, 'src')
const config = path.join(repo, '.zcode/config.json')
const store = path.join(repo, '.nebis')
const json = (file) => JSON.parse(fs.readFileSync(file, 'utf8'))
const zcode = { tool: 'zcode' }
const write = { ...zcode, write: true }
const uninstall = { ...zcode, uninstall: true }
const remove = { ...uninstall, write: true }
const claude = { tool: 'claude-code', scope: 'user' }

const env = { HOME: home, USERPROFILE: home, PATH: path.join(root, 'bin') }
function cli(args, payload) {
  const result = spawnSync(process.execPath, [fileURLToPath(new URL('../bin/nebis.mjs', import.meta.url)), ...args], {
    cwd, encoding: 'utf8', env, timeout: 10000, input: JSON.stringify(payload),
  })
  assert.equal(result.status, 0, result.stderr + result.stdout)
  assert.doesNotMatch(result.stdout + result.stderr, /private-setting/)
  return result.stdout
}

// 在子进程中验证退出码，宿主目录和环境均与真实用户隔离。
function run(flags, code = 0, dir = cwd, args = []) {
  const script = `
    import { cmdSetup } from '${new URL('../src/setup.mjs', import.meta.url)}'
    import { setJsonRequested } from '${new URL('../src/cli-core.mjs', import.meta.url)}'
    const [flags, args] = JSON.parse(process.argv[1])
    setJsonRequested(flags.json, flags.locale)
    cmdSetup(flags, args, process.cwd())`
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', script, JSON.stringify([{ json: true, ...flags }, args])], {
    cwd: dir, encoding: 'utf8', env, timeout: 10000,
  })
  assert.equal(result.status, code, result.stderr + result.stdout)
  assert.doesNotMatch(result.stdout + result.stderr, /private-setting/)
  return flags.json === false ? result.stdout : JSON.parse(result.stdout)
}

try {
  fs.mkdirSync(home)
  fs.mkdirSync(cwd, { recursive: true })
  fs.mkdirSync(path.join(repo, '.git'))
  for (const invalid of [{}, { tool: 'all' }, { tool: 'cursor' }, { ...write, all: true }, { ...write, scope: 'team' }]) {
    assert.equal(run(invalid, 2).code, 2)
  }
  run(write, 2, home)
  run(write, 2, cwd, ['extra'])
  const preview = run(zcode)
  assert.deepEqual(Object.keys(preview).sort(), ['activity', 'scope', 'store', 'suggestions', 'tool', 'version', 'wiring', 'write'])
  assert.equal(preview.version, VERSION)
  assert.equal(preview.scope, 'project')
  assert.equal(preview.wiring.status, 'missing')
  assert.equal(preview.wiring.file, config)
  assert.equal(preview.wiring.needsTrust, true)
  assert.equal(preview.activity.lastSeenAt, null)
  assert.equal(preview.wiring.uninstall, false)
  assert.equal(preview.wiring.privacy.promptBodyStored, false)
  assert.equal(preview.wiring.privacy.sync, 'explicit --db')
  assert.equal(preview.wiring.privacy.experiments, 'opt-in')
  assert.deepEqual(preview.activity.events.UserPromptSubmit, { count: 0, lastSeenAt: null })
  const en = run({ ...zcode, json: false })
  assert.match(en, /dry run[\s\S]*--write[\s\S]*trust/)
  assert.match(en, /UserPromptSubmit.*task.*no prompt text/i)
  assert.match(en, /sync.*--db.*experiments.*opt-in/i)
  const absent = run(remove)
  assert.equal(absent.wiring.action, 'unchanged')
  assert.equal(absent.wiring.status, 'uninstalled')
  assert.equal(absent.wiring.backup, null)
  assert(!absent.wiring.applied && absent.wiring.verified && !absent.store.created)
  assert.deepEqual(fs.readdirSync(repo).sort(), ['.git', 'src'])
  assert.deepEqual(fs.readdirSync(home), [])

  assert.match(run({ write: true }, 2).error, /--tool/)
  assert(!fs.existsSync(store))
  const bin = path.join(root, 'bin')
  fs.mkdirSync(bin)
  const executable = (name) => path.join(bin, name + (process.platform === 'win32' ? '.CMD' : ''))
  fs.writeFileSync(executable('claude'), 'exit 1', { mode: 0o755 })
  const auto = run({})
  assert.equal(auto.tool, 'claude-code')
  assert.deepEqual(auto.wiring.environment.detectedTools, ['claude-code'])
  assert.deepEqual(auto.wiring.environment.recommendations, [
    { tool: 'claude-code', detectedBy: ['PATH'], command: 'nebis setup --tool claude-code --scope project' },
  ])
  assert(auto.wiring.environment.autoDetected && auto.wiring.compatibility.compatible)
  assert.equal(auto.wiring.upgrade.status, 'unknown')
  assert(!fs.existsSync(store))
  assert(!fs.existsSync(path.join(repo, '.claude')))
  const local = path.join(repo, 'node_modules/@nebis/cli/package.json')
  fs.mkdirSync(path.dirname(local), { recursive: true })
  for (const [version, status] of [['0.0.1', 'local-older'], [VERSION, 'current'], ['100.0.0', 'local-newer'], ['private-setting', 'unknown']]) {
    fs.writeFileSync(local, JSON.stringify({ name: '@nebis/cli', version }))
    assert.equal(run({}).wiring.upgrade.status, status)
  }
  fs.mkdirSync(path.dirname(config))
  fs.writeFileSync(config, '{}')
  assert.match(run({ write: true }, 2).error, /--tool/)
  assert.match(run({ write: true, uninstall: true }, 2).error, /--tool claude-code .*--uninstall.*--tool zcode .*--uninstall/)
  assert.deepEqual(run(zcode).wiring.environment.recommendations.map((r) => r.detectedBy), [['PATH'], ['project']])
  assert.equal(fs.readFileSync(config, 'utf8'), '{}')
  assert(!fs.existsSync(store))
  fs.unlinkSync(executable('claude'))
  assert.equal(run({}).tool, 'zcode')
  const zh = run({ locale: 'zh', json: false })
  assert.match(zh, /预览[\s\S]*兼容[\s\S]*--write[\s\S]*信任/)
  assert.match(zh, /真实 UserPromptSubmit.*任务摘要.*不保存提示正文[\s\S]*sync.*--db.*实验需要主动启用/)
  assert.deepEqual(run({ locale: 'zh' }), run({ locale: 'en' }))
  fs.mkdirSync(store)
  const invalidDir = path.join(store, 'skills')
  fs.writeFileSync(invalidDir, 'private-setting')
  assert.equal(run(write, 3).wiring.compatibility.compatible, false)
  assert.deepEqual(fs.readdirSync(store), ['skills'])
  assert.equal(fs.readFileSync(config, 'utf8'), '{}')
  fs.unlinkSync(invalidDir)
  fs.rmdirSync(store)
  const custom = { type: 'command', command: 'custom-hook', timeout: 9 }
  const old = { type: 'command', command: 'node /old/nebis.mjs hook --tool zcode', timeout: 22 }
  const stop = (handler) => ({ hooks: { enabled: true, events: { Stop: [{ hooks: [custom, handler] }] } } })
  for (const [input, status] of [
    ['{"private-setting":', 'invalid'], ['[]', 'invalid'], ['null', 'invalid'], [{ hooks: [] }, 'invalid'],
    [{ hooks: { events: { Stop: {} } } }, 'invalid'], [{ hooks: { enabled: false } }, 'disabled'],
    [stop({ ...old, enabled: false }), 'disabled'], [stop({ ...old, command: 'wrapper nebis hook --tool zcode' }), 'invalid'],
    [stop({ ...old, metadata: { command: 'nebis record' } }), 'invalid'],
  ]) {
    const text = typeof input === 'string' ? input : JSON.stringify(input)
    fs.writeFileSync(config, text)
    assert.equal(run(write, 3).wiring.status, status)
    assert.equal(fs.readFileSync(config, 'utf8'), text)
    assert(!fs.existsSync(store))
  }
  for (const [input, status] of [
    ['{', 'invalid'], [JSON.stringify({ hooks: { enabled: false } }), 'disabled'],
    [JSON.stringify(stop({ ...old, enabled: false })), 'disabled'],
    [JSON.stringify({ hooks: { events: { Stop: [{ enabled: false, hooks: [old] }] } } }), 'disabled'],
  ]) {
    fs.writeFileSync(config, input)
    assert.equal(run(remove, 3).wiring.status, status)
    assert.equal(fs.readFileSync(config, 'utf8'), input)
  }
  const linked = path.join(root, 'linked.json')
  fs.writeFileSync(linked, JSON.stringify(stop(old)))
  fs.unlinkSync(config)
  for (const link of process.platform === 'win32' ? [fs.linkSync] : [fs.linkSync, fs.symlinkSync]) {
    link(linked, config)
    for (const action of [write, remove]) assert.match(run(action, 3).wiring.reason, /linked/)
    assert.deepEqual(json(linked), stop(old))
    fs.unlinkSync(config)
  }
  fs.writeFileSync(config, JSON.stringify(stop(old)))
  if (process.platform !== 'win32') {
    fs.symlinkSync(home, store)
    assert.match(run(remove, 3).wiring.reason, /linked/)
    assert.deepEqual(json(config), stop(old))
    fs.unlinkSync(store)
  }
  assert.deepEqual(fs.readdirSync(path.dirname(config)), ['config.json'])
  const withoutStore = run(remove)
  assert(withoutStore.wiring.verified && withoutStore.wiring.applied && !withoutStore.store.initialized)
  assert.deepEqual(json(config), { hooks: { enabled: true, events: { Stop: [{ hooks: [custom] }] } } })
  assert.deepEqual(json(withoutStore.wiring.backup), stop(old))
  assert(!fs.existsSync(store))
  const original = JSON.stringify({ other: 'private-setting', ...stop(old) })
  fs.writeFileSync(config, original)
  const upgrade = run(zcode).wiring
  assert.equal(upgrade.status, 'outdated')
  assert.deepEqual(upgrade.staleEvents, ['Stop'])
  assert.deepEqual(upgrade.missingEvents, ['UserPromptSubmit', 'PostToolUse', 'PostToolUseFailure'])
  assert(!fs.existsSync(store))
  assert.equal(fs.readFileSync(config, 'utf8'), original)
  const installed = run({ write: true })
  assert.equal(installed.tool, 'zcode')
  assert(installed.wiring.environment.autoDetected)
  assert(installed.store.created && installed.store.initialized && installed.wiring.applied && installed.wiring.verified)
  assert.equal(installed.wiring.status, 'installed')
  assert.equal(fs.readFileSync(installed.wiring.backup, 'utf8'), original)
  const updated = json(config)
  assert.equal(updated.other, 'private-setting')
  const events = updated.hooks.events
  assert.deepEqual(events.Stop[0].hooks[0], custom)
  assert.equal(events.Stop[0].hooks[1].timeout, 22)
  assert.equal(events.PostToolUse[0].matcher, '^Read$')
  assert.equal(Object.keys(events).length, 4)
  for (const groups of Object.values(events)) assert.match(groups[0].hooks.at(-1).command, /nebis\.mjs['"]? hook --tool zcode --scope project$/)
  const repeated = run(write)
  assert.equal(repeated.wiring.action, 'unchanged')
  assert(!repeated.wiring.applied && !repeated.store.created && repeated.wiring.verified)
  assert.equal(fs.readdirSync(path.dirname(config)).length, 3)
  assert.equal(installed.activity.lastSeenAt, null)
  assert(Object.values(installed.activity.events).every(({ count }) => count === 0))
  assert(!fs.existsSync(path.join(repo, '.zcode/skills')))
  assert.deepEqual(fs.readdirSync(home), [])
  const queue = path.join(store, 'queue/2026-01-01.jsonl')
  const row = { ts: '2026-01-01T00:00:00.000Z', source: 'native-hook', tool: 'zcode' }
  fs.writeFileSync(queue, JSON.stringify({ ...row, tool: 'claude-code' }) + '\n' + JSON.stringify({ ...row, source: 'manual' }) + '\n')
  assert.equal(run(zcode).activity.lastSeenAt, null)
  fs.appendFileSync(queue, JSON.stringify(row) + '\n')
  const historical = run(zcode).activity
  assert.equal(historical.lastSeenAt, row.ts)
  assert.equal(historical.events.Stop.count, 0)
  fs.appendFileSync(queue, JSON.stringify({ ...row, event: 'Stop', ts: '2099-12-31T00:00:00.000Z' }) + '\n')
  const hook = ['hook', '--tool', 'zcode', '--scope', 'project']
  const session = { session_id: 'setup-session', cwd: repo }
  const prompt = { ...session, hook_event_name: 'UserPromptSubmit', prompt: 'private-setting' }
  cli([...hook, '--json'], prompt)
  assert.equal(run(zcode).activity.events.UserPromptSubmit.count, 0)
  cli(hook, prompt)
  const submitted = run(zcode).activity
  assert.equal(submitted.events.UserPromptSubmit.count, 1)
  assert.equal(submitted.lastSeenAt, submitted.events.UserPromptSubmit.lastSeenAt)
  const skill = path.join(store, 'skills/example/SKILL.md')
  fs.mkdirSync(path.dirname(skill))
  fs.writeFileSync(skill, 'private-setting')
  cli(hook, { ...session, hook_event_name: 'PostToolUse', tool_name: 'Read', tool_input: { file_path: skill } })
  cli(hook, { ...session, hook_event_name: 'PostToolUseFailure', tool_name: 'Read', error: 'private-setting' })
  cli(hook, { ...session, hook_event_name: 'Stop' })
  const observed = run(zcode).activity
  assert(!observed.incomplete)
  assert(Object.values(observed.events).every(({ count, lastSeenAt }) => count === 1 && lastSeenAt))
  assert.equal(observed.lastSeenAt, observed.events.Stop.lastSeenAt)
  const damaged = path.join(store, 'queue/damaged.jsonl')
  fs.writeFileSync(damaged, '{private-setting\n')
  assert(run(zcode).activity.incomplete)
  fs.unlinkSync(damaged)
  fs.linkSync(linked, damaged)
  const partial = run(zcode).activity
  assert(partial.incomplete)
  assert.deepEqual(partial.events, observed.events)
  fs.unlinkSync(damaged)
  fs.writeFileSync(config, JSON.stringify({ hooks: { enabled: false } }))
  assert.deepEqual(run(remove, 3).activity, observed)
  fs.writeFileSync(config, JSON.stringify(updated))

  const userConfig = path.join(home, '.claude/settings.json')
  const userSetup = run({ ...claude, write: true })
  assert.equal(userSetup.wiring.file, userConfig)
  assert.equal(userSetup.wiring.action, 'create')
  assert.equal(userSetup.wiring.backup, null)
  assert(fs.existsSync(path.join(home, '.nebis/memory.jsonl')))
  assert(!fs.existsSync(path.join(repo, '.claude')))
  const settings = json(userConfig)
  assert.deepEqual(Object.keys(settings.hooks).sort(), ['PostToolUse', 'SessionEnd', 'UserPromptSubmit'])
  assert.match(settings.hooks.SessionEnd[0].hooks[0].command, /hook --tool claude-code$/)
  delete settings.hooks.PostToolUse
  fs.writeFileSync(userConfig, JSON.stringify(settings))
  assert.deepEqual(run(claude).wiring.missingEvents, ['PostToolUse'])
  assert(run({ ...claude, write: true }).wiring.verified)
  cli(['hook', '--tool', 'claude-code', '--scope', 'user'], { ...session, hook_event_name: 'SessionEnd' })
  const userActivity = run(claude).activity
  assert.equal(userActivity.events.SessionEnd.count, 1)
  assert.equal(userActivity.events.UserPromptSubmit.count, 0)
  assert.equal(userActivity.events.Stop, undefined)
  const otherTool = fs.readFileSync(userConfig, 'utf8')
  const retained = [custom, ...[
    'wrapper nebis hook --tool zcode', 'nebis hook --tool zcode | cat', 'nebis hook --tool zcode --custom',
    'nebis hook --tool claude-code', 'nebis hook --tool zcode --scope user', 'VAR=/opt/nebis hook --tool zcode',
    '"$(private-setting)/nebis" hook --tool zcode',
  ].map((command) => ({ type: 'command', command })), { type: 'prompt', prompt: 'private-setting' }]
  const matched = { matcher: 'Bash', hooks: [old] }
  const trust = { approved: ['private-setting'] }
  updated.hooks.trust = trust
  events.Stop[0].hooks.push(...retained.slice(1))
  events.Stop.push(matched, { hooks: [{ ...old, command: 'node "/old path/nebis.mjs" record --tool zcode' }] })
  events.PostToolUse.push(matched)
  events.Other = [{ hooks: [old] }]
  const mixed = JSON.stringify(updated)
  fs.writeFileSync(config, mixed)
  const filesBefore = fs.readdirSync(path.dirname(config))
  const previewRemoval = JSON.parse(cli(['setup', '--tool', 'zcode', '--uninstall', '--json']))
  assert(previewRemoval.wiring.uninstall && !previewRemoval.wiring.applied && !previewRemoval.wiring.verified)
  assert.equal(previewRemoval.wiring.removed, 5)
  assert.deepEqual(previewRemoval.wiring.removedEvents, ['Stop', 'UserPromptSubmit', 'PostToolUse', 'PostToolUseFailure'])
  assert.match(run({ ...uninstall, locale: 'zh', json: false }), /卸载预览[\s\S]*计划移除 5 条[\s\S]*--uninstall --write/)
  assert.equal(fs.readFileSync(config, 'utf8'), mixed)
  assert.deepEqual(fs.readdirSync(path.dirname(config)), filesBefore)
  const removed = run(remove)
  assert(removed.wiring.applied && removed.wiring.verified && removed.wiring.status === 'uninstalled')
  assert.equal(fs.readFileSync(removed.wiring.backup, 'utf8'), mixed)
  assert.equal(fs.readFileSync(installed.wiring.backup, 'utf8'), original)
  assert.deepEqual(json(config), { other: 'private-setting', hooks: { enabled: true, trust, events: {
    Stop: [{ hooks: retained }, matched], PostToolUse: [matched], Other: [{ hooks: [old] }],
  } } })
  assert.deepEqual(removed.activity, observed)
  assert.equal(fs.readFileSync(skill, 'utf8'), 'private-setting')
  assert.equal(fs.readFileSync(userConfig, 'utf8'), otherTool)
  const again = run(remove)
  assert.equal(again.wiring.removed, 0)
  assert(again.wiring.verified && !again.wiring.applied && !again.wiring.backup)
  assert.equal(fs.readdirSync(path.dirname(config)).length, filesBefore.length + 1)
  const removeClaude = { ...claude, uninstall: true, write: true }
  const userRemoved = run(removeClaude)
  assert.equal(userRemoved.wiring.removed, 3)
  assert.equal(fs.readFileSync(userRemoved.wiring.backup, 'utf8'), otherTool)
  assert.deepEqual(json(userConfig).hooks, {})
  assert(fs.existsSync(path.join(home, '.nebis/memory.jsonl')))
  assert.equal(run(removeClaude).wiring.action, 'unchanged')
  fs.writeFileSync(userConfig, JSON.stringify({ disableAllHooks: true }))
  assert.equal(run({ ...claude, write: true }, 3).wiring.status, 'disabled')
  assert.equal(run(removeClaude, 3).wiring.status, 'disabled')
  assert.deepEqual(json(userConfig), { disableAllHooks: true })
} finally {
  fs.rmSync(root, { recursive: true, force: true })
}
console.log('setup ok')
