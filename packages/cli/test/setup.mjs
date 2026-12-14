import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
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
const claude = { tool: 'claude-code', scope: 'user' }

// 在子进程中验证退出码，宿主目录和环境均与真实用户隔离。
function run(flags, code = 0, dir = cwd, args = []) {
  const script = `
    import { cmdSetup } from '${new URL('../src/setup.mjs', import.meta.url)}'
    import { setJsonRequested } from '${new URL('../src/cli-core.mjs', import.meta.url)}'
    const [flags, args] = JSON.parse(process.argv[1])
    setJsonRequested(flags.json, flags.locale)
    cmdSetup(flags, args, process.cwd())`
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', script, JSON.stringify([{ json: true, ...flags }, args])], {
    cwd: dir, encoding: 'utf8', env: { HOME: home, USERPROFILE: home, PATH: path.join(root, 'bin') }, timeout: 10000,
  })
  assert.equal(result.status, code, result.stderr + result.stdout)
  assert.doesNotMatch(result.stdout + result.stderr, /private-setting/)
  return flags.json === false ? result.stdout : JSON.parse(result.stdout)
}

try {
  fs.mkdirSync(home)
  fs.mkdirSync(cwd, { recursive: true })
  fs.mkdirSync(path.join(repo, '.git'))
  for (const invalid of [{}, { tool: 'all' }, { tool: 'codex' }, { ...write, all: true }, { ...write, scope: 'team' }]) {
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
  assert.match(run({ ...zcode, json: false }), /dry run[\s\S]*--write[\s\S]*trust/)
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
  assert.equal(fs.readFileSync(config, 'utf8'), '{}')
  assert(!fs.existsSync(store))
  fs.unlinkSync(executable('claude'))
  assert.equal(run({}).tool, 'zcode')
  assert.match(run({ locale: 'zh', json: false }), /预览[\s\S]*兼容[\s\S]*--write[\s\S]*信任/)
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
  assert.deepEqual(fs.readdirSync(path.dirname(config)), ['config.json'])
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
  assert.equal(fs.readdirSync(path.dirname(config)).length, 2)
  assert(!fs.existsSync(path.join(repo, '.zcode/skills')))
  assert.deepEqual(fs.readdirSync(home), [])
  const queue = path.join(store, 'queue/2026-01-01.jsonl')
  const row = { ts: '2026-01-01T00:00:00.000Z', source: 'native-hook', tool: 'zcode' }
  fs.writeFileSync(queue, JSON.stringify({ ...row, tool: 'claude-code' }) + '\n' + JSON.stringify({ ...row, source: 'manual' }) + '\n')
  assert.equal(run(zcode).activity.lastSeenAt, null)
  fs.appendFileSync(queue, JSON.stringify(row) + '\n')
  assert.equal(run(zcode).activity.lastSeenAt, row.ts)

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
  fs.writeFileSync(userConfig, JSON.stringify({ disableAllHooks: true }))
  assert.equal(run({ ...claude, write: true }, 3).wiring.status, 'disabled')
  assert.deepEqual(json(userConfig), { disableAllHooks: true })
} finally {
  fs.rmSync(root, { recursive: true, force: true })
}
console.log('setup ok')
