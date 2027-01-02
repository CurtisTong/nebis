import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { VERSION } from '../dist/cli-core.js'
import { applyPlan, nebisBackups, planUnwiring, planWiring } from '../dist/wire.js'
import { BUILTIN_ADAPTERS } from '../dist/adapters.js'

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
function cli(args, payload, code = 0) {
  const result = spawnSync(process.execPath, [fileURLToPath(new URL('../bin/nebis.mjs', import.meta.url)), ...args], {
    cwd, encoding: 'utf8', env, timeout: 10000, input: JSON.stringify(payload),
  })
  assert.equal(result.status, code, result.stderr + result.stdout)
  assert.doesNotMatch(result.stdout + result.stderr, /private-setting/)
  return result.stdout
}

// 在子进程中验证退出码，宿主目录和环境均与真实用户隔离。
function run(flags, code = 0, dir = cwd, args = []) {
  const script = `
    import { cmdSetup } from '${new URL('../dist/setup.js', import.meta.url)}'
    import { setJsonRequested } from '${new URL('../dist/cli-core.js', import.meta.url)}'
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
  assert.deepEqual(Object.keys(preview).sort(), ['activity', 'controlPlane', 'preflight', 'scope', 'store', 'suggestions', 'tool', 'version', 'wiring', 'write'])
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
  for (const [input, status] of [['{', 'invalid']]) {
    fs.writeFileSync(config, input)
    assert.equal(run(remove, 3).wiring.status, status)
    assert.equal(fs.readFileSync(config, 'utf8'), input)
  }
  // Disabled hooks are still removable. The disabled state blocks installing
  // and upgrading; uninstalling through setup must match adapters --uninstall.
  for (const input of [
    JSON.stringify({ hooks: { enabled: false } }),
    JSON.stringify(stop({ ...old, enabled: false })),
    JSON.stringify({ hooks: { events: { Stop: [{ enabled: false, hooks: [old] }] } } }),
  ]) {
    fs.writeFileSync(config, input)
    const result = run(uninstall)
    assert.notEqual(result.wiring.status, 'disabled')
    if (JSON.parse(input).hooks.events) {
      assert(result.wiring.removed > 0, `disabled hooks were not removed: ${JSON.stringify(result.wiring)}`)
    }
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
  assert.deepEqual(installed.wiring.missingEvents, [])
  assert.deepEqual(installed.wiring.staleEvents, [])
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
  assert.deepEqual(run(remove).activity, observed)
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
  // Uninstalling is still possible when the switch is off, like adapters --uninstall.
  assert.equal(run(removeClaude).wiring.removed, 0)
  assert.deepEqual(json(userConfig), { disableAllHooks: true })
  fs.writeFileSync(userConfig, JSON.stringify({}))
  run({ ...claude, write: true })
  const disabledWithHooks = json(userConfig)
  disabledWithHooks.disableAllHooks = true
  fs.writeFileSync(userConfig, JSON.stringify(disabledWithHooks))
  assert.equal(run({ ...claude, write: true }, 3).wiring.status, 'disabled')
  assert.equal(run(removeClaude).wiring.removed, 3)
  assert.deepEqual(json(userConfig), { disableAllHooks: true, hooks: {} })

  // 在写到一半时模拟磁盘满，原件与备份都必须可读，不能残留半份临时文件。
  const target = path.join(root, 'settings.json')
  const plan = { action: 'update', file: target, exists: true, before: '{"mode":1}', after: '{"mode":2}' }
  fs.writeFileSync(target, plan.before, { mode: 0o600 })
  const writeFile = fs.writeFileSync
  try {
    fs.writeFileSync = (file, text, options) => {
      if (text !== plan.after) return writeFile(file, text, options)
      writeFile(file, text.slice(0, 3), options)
      throw Object.assign(new Error('disk full'), { code: 'ENOSPC' })
    }
    assert.throws(() => applyPlan(plan, { write: true, pruneBackups: true }), { code: 'ENOSPC' })
  } finally {
    fs.writeFileSync = writeFile
  }
  assert.equal(fs.readFileSync(target, 'utf8'), plan.before)
  const [backup] = nebisBackups(target)
  assert.equal(fs.readFileSync(backup, 'utf8'), plan.before)
  assert.deepEqual(fs.readdirSync(root).filter((file) => file.startsWith('settings.json')).sort(), ['settings.json', path.basename(backup)])
  if (process.platform !== 'win32') {
    assert.equal(fs.statSync(backup).mode & 0o777, 0o600)
    fs.chmodSync(target, 0o640)
  }
  const inode = fs.statSync(target).ino
  assert(applyPlan(plan, { write: true }).applied)
  assert.equal(fs.readFileSync(target, 'utf8'), plan.after)
  if (process.platform !== 'win32') {
    assert.notEqual(fs.statSync(target).ino, inode)
    assert.equal(fs.statSync(target).mode & 0o777, 0o640)
  }

  // 备份写到一半失败时只清理本次的临时文件和残缺备份。
  const current = { ...plan, before: plan.after, after: plan.before }
  const existing = fs.readdirSync(root).sort()
  try {
    fs.writeFileSync = (file, text, options) => {
      writeFile(file, text.slice(0, 3), options)
      throw Object.assign(new Error('disk full'), { code: 'ENOSPC' })
    }
    assert.throws(() => applyPlan(current, { write: true }), { code: 'ENOSPC' })
  } finally { fs.writeFileSync = writeFile }
  assert.deepEqual(fs.readdirSync(root).sort(), existing)
  assert.equal(fs.readFileSync(target, 'utf8'), current.before)
  if (process.platform !== 'win32') {
    for (const change of [() => fs.chmodSync(target, 0o600), () => {
      fs.renameSync(target, `${target}.old`)
      writeFile(target, current.before, { mode: 0o600 })
    }]) {
      try {
        fs.writeFileSync = (file, text, options) => {
          writeFile(file, text, options)
          if (text === current.after) change()
        }
        assert.match(applyPlan(current, { write: true }).error, /changed/)
      } finally { fs.writeFileSync = writeFile }
      assert.equal(fs.statSync(target).mode & 0o777, 0o600)
      assert.equal(fs.readFileSync(target, 'utf8'), current.before)
    }
  }
  if (process.platform === 'darwin') {
    const acl = spawnSync('/bin/chmod', ['+a', 'everyone deny writeattr', target])
    assert.equal(acl.status, 0, String(acl.stderr))
    assert.match(applyPlan(current, { write: true }).error, /ACL/)
    assert.equal(fs.readFileSync(target, 'utf8'), current.before)
    assert.match(spawnSync('/bin/ls', ['-lde', target], { encoding: 'utf8' }).stdout, /deny writeattr/)
  }

  // 规划或落盘时遇到链接，不能写穿、替换链接或在目标旁边生成备份。
  const adapter = BUILTIN_ADAPTERS.find(({ id }) => id === 'zcode')
  const opts = { cwd: repo, home, scope: 'project', command: 'nebis hook --tool zcode' }
  const redirected = path.join(root, 'redirected')
  fs.mkdirSync(redirected)
  const alternate = { ...opts, cwd: redirected }
  const stale = planWiring(adapter, alternate)
  fs.symlinkSync(path.dirname(config), path.join(redirected, '.zcode'), 'junction')
  for (const result of [planWiring(adapter, alternate), planUnwiring(adapter, alternate), applyPlan(stale, { write: true })]) {
    assert.match(result.reason ?? result.error, /linked/)
  }
  assert(fs.lstatSync(path.join(redirected, '.zcode')).isSymbolicLink())
  fs.unlinkSync(path.join(redirected, '.zcode'))
  fs.mkdirSync(path.dirname(stale.file))
  for (const link of process.platform === 'win32' ? [fs.linkSync] : [fs.linkSync, fs.symlinkSync]) {
    link(linked, stale.file)
    assert.match(planWiring(adapter, alternate).reason, /linked/)
    assert.match(planUnwiring(adapter, alternate).reason, /linked/)
    assert.match(applyPlan(stale, { write: true }).error, /linked/)
    assert.deepEqual(json(linked), stop(old))
    assert.equal(fs.lstatSync(stale.file).isSymbolicLink(), link === fs.symlinkSync)
    fs.unlinkSync(stale.file)
  }
  if (process.platform !== 'win32') {
    const missing = path.join(root, 'missing.json')
    fs.symlinkSync(missing, stale.file)
    assert.match(planWiring(adapter, alternate).reason, /linked/)
    assert.match(applyPlan(stale, { write: true }).error, /linked/)
    assert.equal(fs.readlinkSync(stale.file), missing)
    assert(!fs.existsSync(missing))
    fs.unlinkSync(stale.file)
  }
  fs.writeFileSync(stale.file, '{"edited":true}')
  assert.match(applyPlan(stale, { write: true }).error, /changed/)
  assert.deepEqual(json(stale.file), { edited: true })
  assert.deepEqual(nebisBackups(stale.file), [])

  // 安装后没有用户改动时，连原有开关、空容器和文件格式都应还原。
  for (const initial of [
    { theme: 'dark' }, { hooks: {} }, { hooks: { enabled: true } }, { hooks: { enabled: true, events: {} } },
    { hooks: { events: { Stop: [] }, trust } }, { hooks: { events: { Stop: [{ hooks: [custom] }] } } },
  ]) {
    const text = JSON.stringify(initial)
    fs.writeFileSync(config, text)
    const added = run(write)
    assert.equal(fs.readFileSync(added.wiring.backup, 'utf8'), text)
    const removal = planUnwiring(adapter, opts)
    assert(run(remove).wiring.verified)
    assert.equal(fs.readFileSync(config, 'utf8'), text)
    assert.equal(removal.after, text)
    assert.equal(run(remove).wiring.action, 'unchanged')
  }
  fs.writeFileSync(config, '{"theme":"dark"}')
  run(write)
  const edited = json(config)
  edited.theme = 'light'
  edited.hooks.trust = trust
  edited.hooks.events.Other = [{ hooks: [custom] }]
  fs.writeFileSync(config, JSON.stringify(edited))
  run(remove)
  assert.deepEqual(json(config), { theme: 'light', hooks: { enabled: true, trust, events: { Other: [{ hooks: [custom] }] } } })

  const Other = [{ hooks: [custom] }]
  fs.writeFileSync(config, JSON.stringify({ hooks: { events: { Other } } }))
  run(write)
  run(remove)
  fs.writeFileSync(config, JSON.stringify({ hooks: { enabled: true, events: { Other, Stop: [{ hooks: [old] }] } } }))
  run(write)
  run(remove)
  assert.deepEqual(json(config), { hooks: { enabled: true, events: { Other } } })
  const empty = { hooks: { enabled: true, events: {} } }
  fs.writeFileSync(config, JSON.stringify(empty))
  fs.unlinkSync(run(write).wiring.backup)
  run(remove)
  assert.deepEqual(json(config), empty)

  const wrapper = { matcher: '^Write$', hooks: [{ type: 'command', command: 'wrapper nebis hook --tool zcode' }] }
  const wrapped = JSON.stringify({ hooks: { events: { Stop: [], PostToolUse: [wrapper] } } })
  fs.writeFileSync(config, wrapped)
  const originalBackup = run(write).wiring.backup
  assert(applyPlan(planUnwiring(adapter, opts), { write: true, pruneBackups: true }).applied)
  assert.equal(fs.readFileSync(config, 'utf8'), wrapped)
  assert.equal(fs.readFileSync(originalBackup, 'utf8'), wrapped)

  fs.unlinkSync(config)
  const receipts = () => fs.readdirSync(path.dirname(config)).filter((name) => name.endsWith('.created'))
  assert.equal(run(write).wiring.backup, null)
  assert.equal(receipts().length, 1)
  run(remove)
  assert.deepEqual(json(config), {})
  assert.deepEqual(receipts(), [])
  fs.unlinkSync(config)
  run(write)
  const receipt = path.join(path.dirname(config), receipts()[0])
  fs.unlinkSync(receipt)
  fs.linkSync(linked, receipt)
  run(remove)
  assert.deepEqual(json(config), empty)
  assert.deepEqual(json(receipt), stop(old))

  // 真实用户作用域下，混合分组中的日志文字不是命令，卸载备份也要保留。
  const zcli = (args, code = 0) => JSON.parse(cli([...args, '--tool', 'zcode', '--scope', 'user', '--write', '--json'], undefined, code))
  const userFile = zcli(['setup']).wiring.file
  const logging = { type: 'command', command: `printf '%s\\n' 'nebis hook' >> activity.log` }
  const populated = json(userFile)
  populated.hooks.events.Stop[0].hooks.push(logging)
  fs.writeFileSync(userFile, JSON.stringify(populated))
  const unwired = zcli(['adapters', '--uninstall']).plans[0]
  const left = json(userFile)
  assert.equal(unwired.removed, 4)
  assert.deepEqual(left, { hooks: { enabled: true, events: { Stop: [{ hooks: [logging] }] } } })
  assert.deepEqual(json(unwired.backup), populated)

  // 先接入旧版 Stop，再由 setup 补齐任务事件，最终要回到最初未开启的状态。
  const dormant = { hooks: { events: { Stop: [{ hooks: [custom] }] } } }
  fs.writeFileSync(userFile, JSON.stringify(dormant))
  const apply = (command) => zcli(['adapters', '--apply', '--command', command]).plans[0]
  const first = apply('nebis hook --tool zcode')
  assert.equal(first.action, 'update')
  const second = zcli(['setup']).wiring
  assert(second.applied && second.verified)
  assert.equal(json(second.backup).hooks.enabled, true)
  assert(zcli(['setup', '--uninstall']).wiring.verified)
  assert.deepEqual(json(userFile), dormant)
  assert.deepEqual(json(first.backup), dormant)

  // 显式安装的包装命令可以重装和卸载，自动升级不能替换它或同组用户处理器。
  const manual = { hooks: { enabled: true, events: { Stop: [{ hooks: [logging] }] } } }
  fs.writeFileSync(userFile, JSON.stringify(manual))
  const command = 'wrapper nebis hook --tool zcode'
  const originalFile = apply(command).backup
  assert.equal(apply(command).action, 'unchanged')
  const snapshot = fs.readFileSync(userFile, 'utf8')
  const userDir = path.dirname(userFile)
  const names = () => fs.readdirSync(userDir).sort()
  const beforeRefusal = names()
  assert.equal(zcli(['setup'], 3).wiring.status, 'invalid')
  assert.equal(zcli(['adapters', '--apply', '--auto-recall'], 5).plans[0].action, 'error')
  assert.equal(fs.readFileSync(userFile, 'utf8'), snapshot)
  assert.deepEqual(names(), beforeRefusal)
  assert.equal(zcli(['adapters', '--uninstall']).plans[0].removed, 1)
  assert.deepEqual(json(userFile), manual)
  assert.deepEqual(json(originalFile), manual)

  // 旧版直接调用没有凭据仍可移除。重装跨越多次替换时保留用户后加字段。
  const legacy = { ...old, command: 'node "/old cli/nebis.mjs" record --tool zcode --custom' }
  const foreign = { ...old, command: 'nebis hook --tool zcode --scope project' }
  const unmanaged = { ...old, command: 'wrapper nebis hook --tool zcode' }
  const legacyConfig = stop(legacy)
  legacyConfig.hooks.events.Stop[0].hooks.push(foreign, unmanaged)
  fs.writeFileSync(userFile, JSON.stringify(legacyConfig))
  assert.equal(zcli(['adapters', '--uninstall']).plans[0].removed, 1)
  assert.deepEqual(json(userFile).hooks.events.Stop[0].hooks, [custom, foreign, unmanaged])
  fs.writeFileSync(userFile, JSON.stringify(dormant))
  const baseline = apply('nebis record').backup
  assert.equal(apply('nebis hook --tool zcode').action, 'update')
  assert(zcli(['setup']).wiring.verified)
  const latest = json(userFile)
  latest.theme = 'light'
  fs.writeFileSync(userFile, JSON.stringify(latest))
  assert.equal(zcli(['adapters', '--uninstall']).plans[0].removed, 4)
  assert.deepEqual(json(userFile), { ...dormant, theme: 'light' })
  assert.deepEqual(json(baseline), dormant)
  assert(!names().some((name) => name.endsWith('.origin')))

  // 丢失重装凭据后，不能猜测哪一份历史备份对应本次安装。
  fs.writeFileSync(userFile, JSON.stringify(dormant))
  apply('nebis record')
  assert(zcli(['setup']).wiring.verified)
  fs.unlinkSync(path.join(userDir, names().find((name) => name.endsWith('.origin'))))
  assert(zcli(['setup', '--uninstall']).wiring.verified)
  assert.deepEqual(json(userFile), { hooks: { ...dormant.hooks, enabled: true } })
} finally {
  fs.rmSync(root, { recursive: true, force: true })
}
console.log('setup ok')
