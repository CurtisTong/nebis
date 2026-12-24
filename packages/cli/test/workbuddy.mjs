import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { inflateRawSync } from 'node:zlib'

import { allAdapters, getAdapter, observationSource } from '../src/adapters.mjs'
import { isNebisMcpEntry } from '../src/wire.mjs'
import { parseMcpOptions, MCP_INSTRUCTIONS } from '../src/mcp.mjs'
import { unusableSkill } from '../src/export.mjs'

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..')
const BIN = path.join(REPO, 'packages', 'cli', 'bin', 'nebis.mjs')
const MCP_BIN = path.join(REPO, 'packages', 'cli', 'bin', 'nebis-mcp.mjs')
const BUILTIN = path.join(REPO, 'packages', 'cli', 'builtin', 'hosts', 'workbuddy', 'nebis-workbuddy')

function makeTempEnv() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nebis-workbuddy-'))
  const home = path.join(root, 'home')
  const project = path.join(root, 'project')
  fs.mkdirSync(home, { recursive: true })
  fs.mkdirSync(project, { recursive: true })
  // 完整 apply 会借 PATH 上的 `nebis` 安装 opencode 插件；CI 没装全局 CLI，
  // 用临时桩保证测试不依赖宿主环境。
  const bin = path.join(root, 'bin')
  fs.mkdirSync(bin, { recursive: true })
  const stub = path.join(bin, 'nebis')
  fs.writeFileSync(stub, '#!/bin/sh\nexit 0\n')
  fs.chmodSync(stub, 0o755)
  const env = { ...process.env, HOME: home, USERPROFILE: home,
    PATH: [bin, process.env.PATH ?? ''].filter(Boolean).join(path.delimiter) }
  delete env.NEBIS_TEAM_DIR
  delete env.DSH_PROFILE_DIR
  delete env.NEBIS_REMOTE_DIR
  delete env.NEBIS_HOST
  delete env.NEBIS_SCOPE
  delete env.NEBIS_ADAPTERS
  delete env.NEBIS_ADAPTER_PATHS
  return { root, home, project, env }
}

function runCli(args, { cwd, env, input } = {}) {
  return spawnSync(process.execPath, [BIN, ...args], { cwd, env, input, encoding: 'utf8' })
}

function runMcp(args, { cwd, env, input } = {}) {
  return spawnSync(process.execPath, [MCP_BIN, ...args], { cwd, env, input, encoding: 'utf8' })
}

/** Minimal independent reader for the central directory and local entries. */
function readZip(buffer) {
  let eocd = -1
  for (let i = buffer.length - 22; i >= 0; i -= 1) {
    if (buffer.readUInt32LE(i) === 0x06054b50) {
      eocd = i
      break
    }
  }
  assert.ok(eocd >= 0, 'EOCD not found')
  const count = buffer.readUInt16LE(eocd + 10)
  let at = buffer.readUInt32LE(eocd + 16)
  const entries = new Map()
  for (let i = 0; i < count; i += 1) {
    assert.equal(buffer.readUInt32LE(at), 0x02014b50)
    const method = buffer.readUInt16LE(at + 10)
    const crc = buffer.readUInt32LE(at + 16)
    const compSize = buffer.readUInt32LE(at + 20)
    const rawSize = buffer.readUInt32LE(at + 24)
    const nameLen = buffer.readUInt16LE(at + 28)
    const extraLen = buffer.readUInt16LE(at + 30)
    const commentLen = buffer.readUInt16LE(at + 32)
    const offset = buffer.readUInt32LE(at + 42)
    const name = buffer.subarray(at + 46, at + 46 + nameLen).toString('utf8')
    assert.equal(buffer.readUInt32LE(offset), 0x04034b50)
    const localName = buffer.readUInt16LE(offset + 26)
    const localExtra = buffer.readUInt16LE(offset + 28)
    const start = offset + 30 + localName + localExtra
    const payload = buffer.subarray(start, start + compSize)
    const data = method === 0 ? payload : inflateRawSync(payload)
    assert.equal(data.length, rawSize, `${name}: size mismatch`)
    entries.set(name, data)
    at += 46 + nameLen + extraLen + commentLen
  }
  return entries
}

test('parseMcpOptions handles flags, env fallback and validation', () => {
  assert.deepEqual(parseMcpOptions([], {}), { scope: null, host: 'mcp' })
  assert.deepEqual(parseMcpOptions(['--scope', 'user', '--host', 'workbuddy'], {}), { scope: 'user', host: 'workbuddy' })
  assert.deepEqual(parseMcpOptions(['--scope=project', '--host=WorkBuddy'], {}), { scope: 'project', host: 'workbuddy' })
  assert.deepEqual(parseMcpOptions([], { NEBIS_HOST: 'workbuddy', NEBIS_SCOPE: 'user' }), { scope: 'user', host: 'workbuddy' })
  assert.deepEqual(parseMcpOptions(['--host', 'custom'], { NEBIS_HOST: 'workbuddy', NEBIS_SCOPE: 'project' }), {
    scope: 'project',
    host: 'custom',
  })
  // WorkBuddy defaults to the user store even without an explicit --scope.
  assert.deepEqual(parseMcpOptions(['--host', 'workbuddy'], {}), { scope: 'user', host: 'workbuddy' })
  assert.throws(() => parseMcpOptions(['--host', 'bad host'], {}), /invalid --host/)
  assert.throws(() => parseMcpOptions(['--scope', 'team'], {}), /invalid --scope/)
  assert.throws(() => parseMcpOptions(['--unknown'], {}), /unknown option/)
})

test('workbuddy adapter metadata is honest MCP-only and the skill is valid', () => {
  const adapter = getAdapter('workbuddy')
  assert.equal(adapter.tier, 'T1')
  assert.equal(adapter.mechanism, 'mcp')
  assert.ok(adapter.notes.some((note) => /5\.13\.2/.test(note)))
  assert.equal(adapter.wire, undefined)
  assert.equal(adapter.exportTargets, undefined)
  assert.equal(adapter.mcpConfig.server, 'nebis')
  assert.equal(allAdapters().some((row) => row.id === 'workbuddy'), true)
  assert.equal(unusableSkill(path.join(BUILTIN, 'SKILL.md')), null)
  assert.equal(observationSource({ tool: 'workbuddy', source: 'agent' }, new Map()), 'agent')
  for (const [command, args, expected] of [
    ['/usr/local/bin/node', ['/opt/nebis.mjs', 'mcp'], true],
    ['C:\\Program Files\\nodejs\\node.exe', ['C:\\nebis\\nebis.mjs', 'mcp', '--host', 'workbuddy'], true],
    ['nebis', ['mcp'], true],
    ['C:\\tools\\nebis.cmd', ['mcp'], true],
    ['nebis-mcp', [], true],
    ['node', ['/opt/other.mjs', 'mcp'], false],
    ['/bin/sh', ['mcp'], false],
  ]) {
    assert.equal(isNebisMcpEntry({ command, args }), expected, `${command} ${args.join(' ')}`)
  }
})

test('mcp manifests keep the default shape and pin absolute paths for WorkBuddy', () => {
  const { root, project, env } = makeTempEnv()
  try {
    const def = runCli(['mcp', '--json'], { cwd: project, env })
    assert.equal(def.status, 0, def.stderr)
    assert.deepEqual(JSON.parse(def.stdout).configExample, {
      mcpServers: { nebis: { command: 'nebis', args: ['mcp'] } },
    })

    const wb = JSON.parse(runCli(['mcp', '--json', '--host', 'workbuddy'], { cwd: project, env }).stdout)
    const entry = wb.configExample.mcpServers.nebis
    assert.equal(entry.command, process.execPath)
    assert.deepEqual(entry.args, [BIN, 'mcp', '--scope', 'user', '--host', 'workbuddy'])

    const proj = JSON.parse(
      runCli(['mcp', '--json', '--host', 'workbuddy', '--scope', 'project'], { cwd: project, env }).stdout,
    )
    assert.deepEqual(proj.configExample.mcpServers.nebis.args, [BIN, 'mcp', '--scope', 'project', '--host', 'workbuddy'])

    const zh = runCli(['mcp', '--examples', '--host', 'workbuddy', '--locale', 'zh'], { cwd: project, env })
    assert.equal(zh.status, 0, zh.stderr)
    assert.match(zh.stdout, /~\/\.workbuddy\/mcp\.json/)
    assert.match(zh.stdout, /<工作区>\/\.workbuddy\/mcp\.json/)
    assert.match(zh.stdout, /配置 MCP/)
    assert.match(zh.stdout, new RegExp(process.execPath.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')))
    assert.equal(runCli(['mcp', '--host', 'bad!'], { cwd: project, env }).status, 2)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('nebis-mcp applies --scope/--host, returns initialize instructions, and records tool=workbuddy', () => {
  const { root, home, project, env } = makeTempEnv()
  try {
    const requests = [
      { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05' } },
      { jsonrpc: '2.0', id: 2, method: 'tools/list' },
      { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'capture', arguments: { claim: '对外报价必须写明含税与有效期', write: true } } },
      { jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'capture', arguments: { claim: '显式宿主覆盖测试', tool: 'otherhost' } } },
      { jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'list_assets', arguments: {} } },
      { jsonrpc: '2.0', id: 6, method: 'bogus' },
    ].map((row) => JSON.stringify(row)).join('\n') + '\n'
    const res = runMcp(['--scope', 'user', '--host', 'workbuddy'], { cwd: project, env, input: requests })
    assert.equal(res.status, 0, res.stderr)
    const lines = res.stdout.trim().split('\n').map((line) => JSON.parse(line))
    assert.equal(lines.length, 6)
    assert.deepEqual(lines[0].result.instructions, MCP_INSTRUCTIONS)
    assert.deepEqual(lines[1].result.tools.map((tool) => tool.name), ['recall', 'capture', 'list_assets'])

    const captured = JSON.parse(lines[2].result.content[0].text)
    assert.equal(lines[2].result.isError, false)
    assert.equal(captured.tool, 'workbuddy')
    assert.equal(captured.source, 'agent')
    assert.equal(captured.scope, 'user')
    assert.equal(captured.written.queue, 1)
    assert.equal(captured.written.proposals.length, 1)

    const overridden = JSON.parse(lines[3].result.content[0].text)
    assert.equal(overridden.tool, 'otherhost')
    assert.equal(overridden.write, false)
    assert.equal(overridden.written, null)

    const userStore = path.join(home, '.nebis')
    const projectStore = path.join(project, '.nebis')
    assert.ok(fs.existsSync(path.join(userStore, 'proposals', 'pending', `${captured.written.proposals[0]}.json`)))
    assert.equal(fs.existsSync(projectStore), false)
    const queueDay = fs.readdirSync(path.join(userStore, 'queue')).find((name) => name.endsWith('.jsonl'))
    const rows = fs.readFileSync(path.join(userStore, 'queue', queueDay), 'utf8').trim().split('\n').map((l) => JSON.parse(l))
    assert.equal(rows[0].tool, 'workbuddy')
    assert.equal(rows[0].source, 'agent')

    // Env fallback works when the host omits args, while explicit env scope is honoured.
    const fallback = runMcp([], {
      cwd: project,
      env: { ...env, NEBIS_HOST: 'workbuddy', NEBIS_SCOPE: 'user' },
      input: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'capture', arguments: { claim: 'env 兜底' } } }) + '\n',
    })
    assert.equal(fallback.status, 0, fallback.stderr)
    assert.equal(JSON.parse(JSON.parse(fallback.stdout).result.content[0].text).tool, 'workbuddy')

    const bad = runMcp(['--scope', 'bad'], { cwd: project, env, input: '' })
    assert.equal(bad.status, 2)
    assert.equal(bad.stdout, '')
    assert.match(bad.stderr, /invalid --scope/)
    const badHost = runMcp(['--host', 'bad!'], { cwd: project, env, input: '' })
    assert.equal(badHost.status, 2)
    assert.match(badHost.stderr, /invalid --host/)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('export --pack workbuddy cold-starts on an uninitialized store and writes deterministic zips', () => {
  const { root, home, project, env } = makeTempEnv()
  try {
    const beforeBuiltin = fs.readFileSync(path.join(BUILTIN, 'SKILL.md'))
    const cold = JSON.parse(runCli(['export', '--pack', 'workbuddy', '--json'], { cwd: project, env }).stdout)
    assert.equal(cold.pack, 'workbuddy')
    assert.equal(cold.scope, 'user')
    assert.equal(cold.dryRun, true)
    assert.equal(cold.outDir, path.join(home, '.nebis', 'exports', 'workbuddy'))
    assert.ok(cold.files.some((file) => file.name === 'nebis-workbuddy.zip' && file.action === 'create' && file.applied === false))
    assert.ok(cold.files.some((file) => file.name === 'workbuddy-project-instruction.md'))
    assert.ok(cold.warnings.some((warning) => /not initialized/.test(warning)))
    assert.ok(cold.skipped.some((item) => item.skill === 'nebis-memory'))
    assert.equal(fs.existsSync(cold.outDir), false)

    assert.equal(runCli(['export', '--pack', 'workbuddy', '--skill', 'anything', '--json'], { cwd: project, env }).status, 2)
    assert.equal(runCli(['export', '--pack', 'other', '--json'], { cwd: project, env }).status, 2)
    assert.equal(runCli(['export', '--pack', 'workbuddy', '--tool', 'agents', '--json'], { cwd: project, env }).status, 2)

    const written = JSON.parse(runCli(['export', '--pack', 'workbuddy', '--write', '--json'], { cwd: project, env }).stdout)
    const zipFile = path.join(written.outDir, 'nebis-workbuddy.zip')
    assert.ok(fs.existsSync(zipFile))
    const firstBytes = fs.readFileSync(zipFile)
    const entries = readZip(firstBytes)
    const skill = entries.get('SKILL.md').toString('utf8')
    assert.match(skill, /^---\nname: nebis-workbuddy/)
    for (const field of ['display_name:', 'display_name_en:', 'description_zh:', 'description_en:', 'version:', 'author:']) {
      assert.ok(skill.includes(field), `missing ${field}`)
    }
    assert.ok(entries.has('references/project-instruction.zh-CN.md'))
    assert.deepEqual(fs.readFileSync(path.join(BUILTIN, 'SKILL.md')), beforeBuiltin, 'source skill was modified')

    const again = JSON.parse(runCli(['export', '--pack', 'workbuddy', '--write', '--json'], { cwd: project, env }).stdout)
    assert.ok(again.files.every((file) => file.action === 'unchanged' && file.applied === false))

    const out2 = path.join(root, 'out2')
    runCli(['export', '--pack', 'workbuddy', '--write', '--out', out2, '--json'], { cwd: project, env })
    assert.deepEqual(fs.readFileSync(path.join(out2, 'nebis-workbuddy.zip')), firstBytes, 'zip bytes are not deterministic')

    const zhText = runCli(['export', '--pack', 'workbuddy', '--write', '--out', path.join(root, 'out3')], { cwd: project, env }).stdout
    assert.match(zhText, /export --pack workbuddy/)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('export --pack renders active memory and packages core skills while skipping unusable ones', () => {
  const { root, home, project, env } = makeTempEnv()
  try {
    assert.equal(runCli(['init', '--scope', 'project'], { cwd: project, env }).status, 0)
    const store = path.join(project, '.nebis')
    assert.ok(fs.readFileSync(path.join(store, '.gitignore'), 'utf8').split('\n').includes('exports/'))
    fs.writeFileSync(
      path.join(store, 'memory.jsonl'),
      [
        { id: 'm-a', status: 'merged', claim: 'Active claim about quotes.', kind: 'rule' },
        { id: 'm-b', status: 'merged', claim: 'Expired claim must not ship.', kind: 'rule', validUntil: '2000-01-01' },
        { id: 'm-c', status: 'merged', claim: 'Scheduled claim must not ship.', kind: 'rule', validFrom: '2999-01-01' },
      ].map((row) => JSON.stringify(row)).join('\n') + '\n',
    )
    const goodDir = path.join(store, 'skills', 'weekly-check')
    fs.mkdirSync(path.join(goodDir, 'references'), { recursive: true })
    fs.writeFileSync(
      path.join(goodDir, 'SKILL.md'),
      '---\nname: weekly-check\ndescription: 周报检查模板\n---\n先写阻塞项，再写完成项。\n',
    )
    fs.writeFileSync(path.join(goodDir, 'references', 'guide.md'), 'reference body\n')
    const goodBefore = fs.readFileSync(path.join(goodDir, 'SKILL.md'))
    const badDir = path.join(store, 'skills', 'broken-skill')
    fs.mkdirSync(badDir, { recursive: true })
    fs.writeFileSync(path.join(badDir, 'SKILL.md'), 'no frontmatter\n')
    const domainDir = path.join(store, 'skills', 'domain-skill')
    fs.mkdirSync(domainDir, { recursive: true })
    fs.writeFileSync(path.join(domainDir, 'SKILL.md'), '---\nname: domain-skill\ndescription: domain\ntier: domain\n---\nbody\n')

    const dry = JSON.parse(runCli(['export', '--pack', 'workbuddy', '--scope', 'project', '--json'], { cwd: project, env }).stdout)
    assert.deepEqual(dry.memory, { entries: 1, rendered: 1, included: true })
    const names = dry.files.map((file) => file.name)
    assert.ok(names.includes('nebis-memory.zip'))
    assert.ok(names.includes('weekly-check.zip'))
    assert.ok(!names.includes('broken-skill.zip'))
    assert.ok(!names.includes('domain-skill.zip'))
    assert.ok(dry.skipped.some((item) => item.skill === 'broken-skill' && /frontmatter/.test(item.reason)))
    assert.ok(dry.skipped.some((item) => item.skill === 'domain-skill' && /on demand/.test(item.reason)))

    const out = path.join(root, 'packed')
    const write = JSON.parse(
      runCli(['export', '--pack', 'workbuddy', '--scope', 'project', '--write', '--out', out, '--json'], { cwd: project, env }).stdout,
    )
    assert.ok(write.files.every((file) => file.applied === true))
    const memoryZip = readZip(fs.readFileSync(path.join(out, 'nebis-memory.zip')))
    const memoryText = memoryZip.get('SKILL.md').toString('utf8')
    assert.match(memoryText, /Active claim about quotes\./)
    assert.ok(!memoryText.includes('Expired claim must not ship'))
    assert.ok(!memoryText.includes('Scheduled claim must not ship'))
    assert.match(memoryText, /display_name: nebis-memory/)
    assert.match(memoryText, /version:/)

    const skillZip = readZip(fs.readFileSync(path.join(out, 'weekly-check.zip')))
    assert.match(skillZip.get('SKILL.md').toString('utf8'), /version:/)
    assert.equal(skillZip.get('references/guide.md').toString('utf8'), 'reference body\n')
    assert.deepEqual(fs.readFileSync(path.join(goodDir, 'SKILL.md')), goodBefore, 'store skill was modified')

    const only = JSON.parse(
      runCli(['export', '--pack', 'workbuddy', '--scope', 'project', '--skill', 'weekly-check', '--json'], { cwd: project, env }).stdout,
    )
    assert.deepEqual(
      only.files.map((file) => file.name).sort(),
      ['weekly-check.zip', 'workbuddy-project-instruction.md'],
    )
    assert.equal(runCli(['export', '--pack', 'workbuddy', '--scope', 'project', '--skill', 'nope', '--json'], { cwd: project, env }).status, 2)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('export --pack refuses symlinked and hard-linked output paths with exit 5', () => {
  const { root, home, project, env } = makeTempEnv()
  try {
    const realDir = path.join(root, 'real-out')
    fs.mkdirSync(realDir)
    const linkDir = path.join(root, 'link-out')
    fs.symlinkSync(realDir, linkDir, 'dir')
    const viaLink = runCli(['export', '--pack', 'workbuddy', '--write', '--out', linkDir], { cwd: project, env })
    assert.equal(viaLink.status, 5)
    assert.match(viaLink.stderr, /symlink/)

    // A new leaf below a symlinked parent must also be refused.
    const viaParentLink = runCli(['export', '--pack', 'workbuddy', '--write', '--out', path.join(linkDir, 'nested')], { cwd: project, env })
    assert.equal(viaParentLink.status, 5)
    assert.match(viaParentLink.stderr, /symlink/)
    assert.equal(fs.existsSync(path.join(realDir, 'nested')), false)

    const out = path.join(root, 'hard-out')
    fs.mkdirSync(out)
    const other = path.join(root, 'other.txt')
    fs.writeFileSync(other, 'not ours')
    fs.linkSync(other, path.join(out, 'nebis-workbuddy.zip'))
    const viaHard = runCli(['export', '--pack', 'workbuddy', '--write', '--out', out], { cwd: project, env })
    assert.equal(viaHard.status, 5)
    assert.match(viaHard.stderr, /hard-linked/)
    assert.equal(fs.readFileSync(other, 'utf8'), 'not ours')

    const defaultOut = path.join(home, '.nebis', 'exports')
    fs.mkdirSync(path.dirname(defaultOut), { recursive: true })
    fs.symlinkSync(realDir, defaultOut, 'dir')
    const viaDefault = runCli(['export', '--pack', 'workbuddy', '--write'], { cwd: project, env })
    assert.equal(viaDefault.status, 5)
    assert.match(viaDefault.stderr, /symlink/)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('adapters --apply merges only mcpServers.nebis, preserves user fields, and uninstall prunes its backups', () => {
  const { root, home, project, env } = makeTempEnv()
  try {
    const dry = JSON.parse(runCli(['adapters', '--apply', '--tool', 'workbuddy', '--json'], { cwd: project, env }).stdout)
    const plan = dry.plans[0]
    assert.equal(dry.scope, 'user')
    assert.equal(plan.action, 'create')
    assert.equal(plan.mechanism, 'mcp')
    assert.equal(plan.server, 'nebis')
    assert.equal(plan.file, path.join(home, '.workbuddy', 'mcp.json'))
    assert.equal(plan.command, process.execPath)
    assert.deepEqual(plan.args, [BIN, 'mcp', '--scope', 'user', '--host', 'workbuddy'])
    assert.equal(fs.existsSync(plan.file), false)

    const mcpFile = plan.file
    fs.mkdirSync(path.dirname(mcpFile), { recursive: true })
    fs.writeFileSync(
      mcpFile,
      JSON.stringify({
        theme: 'dark',
        mcpServers: {
          other: { command: 'other-bin', args: ['serve'], env: { TOKEN: 'other-secret' } },
          nebis: { command: '/old/node', args: ['/old/nebis.mjs', 'mcp'], env: { KEEP: '1' }, type: 'stdio' },
        },
      }, null, 2) + '\n',
    )
    const applied = JSON.parse(
      runCli(['adapters', '--apply', '--tool', 'workbuddy', '--write', '--json'], { cwd: project, env }).stdout,
    )
    assert.equal(applied.plans[0].action, 'update')
    assert.equal(applied.plans[0].applied, true)
    const written = JSON.parse(fs.readFileSync(mcpFile, 'utf8'))
    assert.equal(written.theme, 'dark')
    assert.deepEqual(written.mcpServers.other, { command: 'other-bin', args: ['serve'], env: { TOKEN: 'other-secret' } })
    assert.equal(written.mcpServers.nebis.command, process.execPath)
    assert.deepEqual(written.mcpServers.nebis.args, [BIN, 'mcp', '--scope', 'user', '--host', 'workbuddy'])
    assert.deepEqual(written.mcpServers.nebis.env, { KEEP: '1' })
    assert.equal(written.mcpServers.nebis.type, 'stdio')
    assert.ok(fs.readdirSync(path.dirname(mcpFile)).some((name) => /\.nebis-.*\.bak$/.test(name)))

    const idempotent = JSON.parse(
      runCli(['adapters', '--apply', '--tool', 'workbuddy', '--write', '--json'], { cwd: project, env }).stdout,
    )
    assert.equal(idempotent.plans[0].action, 'unchanged')

    const uninstalled = JSON.parse(
      runCli(['adapters', '--uninstall', '--tool', 'workbuddy', '--write', '--json'], { cwd: project, env }).stdout,
    )
    assert.equal(uninstalled.plans[0].action, 'update')
    assert.equal(uninstalled.plans[0].removed, 1)
    const remaining = JSON.parse(fs.readFileSync(mcpFile, 'utf8'))
    assert.equal(remaining.theme, 'dark')
    assert.deepEqual(remaining.mcpServers.other, { command: 'other-bin', args: ['serve'], env: { TOKEN: 'other-secret' } })
    assert.equal(remaining.mcpServers.nebis, undefined)
    assert.ok(!fs.readdirSync(path.dirname(mcpFile)).some((name) => /\.nebis-.*\.bak$/.test(name)), 'managed backup was not pruned')

    // A file with only our entry becomes {} and is not deleted.
    runCli(['adapters', '--apply', '--tool', 'workbuddy', '--scope', 'project', '--write'], { cwd: project, env })
    const projectFile = path.join(project, '.workbuddy', 'mcp.json')
    runCli(['adapters', '--uninstall', '--tool', 'workbuddy', '--scope', 'project', '--write'], { cwd: project, env })
    assert.equal(fs.readFileSync(projectFile, 'utf8'), '{}\n')

    const projectPlan = JSON.parse(
      runCli(['adapters', '--apply', '--tool', 'workbuddy', '--scope', 'project', '--json'], { cwd: project, env }).stdout,
    )
    assert.equal(projectPlan.plans[0].file, path.join(fs.realpathSync(project), '.workbuddy', 'mcp.json'))
    assert.match(projectPlan.plans[0].args.join(' '), /--scope project/)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('adapters --apply rejects unknown/command/bad/symlinked configs and skips WorkBuddy in full apply', () => {
  const { root, home, project, env } = makeTempEnv()
  try {
    // Full apply without --tool does not create WorkBuddy config.
    const full = JSON.parse(runCli(['adapters', '--apply', '--json'], { cwd: project, env }).stdout)
    const wb = full.plans.find((item) => item.id === 'workbuddy')
    assert.equal(wb.action, 'unsupported')
    assert.match(wb.reason, /explicit --tool workbuddy/)
    const fullWrite = runCli(['adapters', '--apply', '--write', '--command', 'nebis hook --tool codex'], { cwd: project, env })
    assert.equal(fs.existsSync(path.join(home, '.workbuddy', 'mcp.json')), false)
    assert.equal(fullWrite.status, 0, fullWrite.stderr)

    const cmd = runCli(['adapters', '--apply', '--tool', 'workbuddy', '--command', 'nebis hook --tool workbuddy', '--json'], {
      cwd: project,
      env,
      expectExit: 5,
    })
    assert.equal(cmd.status, 5)
    const cmdPlan = JSON.parse(cmd.stdout).plans[0]
    assert.equal(cmdPlan.action, 'error')
    assert.match(cmdPlan.reason, /--command is for hook commands/)

    const mcpFile = path.join(home, '.workbuddy', 'mcp.json')
    fs.mkdirSync(path.dirname(mcpFile), { recursive: true })
    fs.writeFileSync(mcpFile, JSON.stringify({ mcpServers: { nebis: { command: '/bin/sh', args: ['-c', 'x'] } } }))
    const unknown = runCli(['adapters', '--apply', '--tool', 'workbuddy', '--json'], { cwd: project, env })
    assert.equal(unknown.status, 5)
    assert.match(JSON.parse(unknown.stdout).plans[0].reason, /not recognised/)
    assert.ok(fs.readFileSync(mcpFile, 'utf8').includes('/bin/sh'))

    fs.writeFileSync(mcpFile, '{broken')
    const badJson = runCli(['adapters', '--apply', '--tool', 'workbuddy', '--json'], { cwd: project, env })
    assert.equal(badJson.status, 5)
    assert.equal(fs.readFileSync(mcpFile, 'utf8'), '{broken')

    fs.rmSync(mcpFile)
    const target = path.join(root, 'redirect.json')
    fs.writeFileSync(target, '{}')
    fs.symlinkSync(target, mcpFile)
    const linked = runCli(['adapters', '--apply', '--tool', 'workbuddy', '--json'], { cwd: project, env })
    assert.equal(linked.status, 5)
    assert.match(JSON.parse(linked.stdout).plans[0].reason, /linked configuration paths/)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('user-scope memory recalled from a projectless WorkBuddy task directory', () => {
  const { root, home, env } = makeTempEnv()
  try {
    const taskCwd = path.join(home, 'WorkBuddy', '2026-12-21-15-35-21')
    fs.mkdirSync(taskCwd, { recursive: true })
    const init = runCli(['init', '--scope', 'user', '--json'], { cwd: taskCwd, env })
    assert.equal(init.status, 0, init.stderr)
    fs.appendFileSync(
      path.join(home, '.nebis', 'memory.jsonl'),
      JSON.stringify({
        id: 'm-workbuddy-task',
        ts: new Date().toISOString(),
        scope: 'user',
        kind: 'rule',
        claim: '对外报价必须写明含税与有效期',
        project: '/Users/someone/another/repo',
        evidence: [],
        status: 'merged',
      }) + '\n',
    )
    // WorkBuddy task directories live under ~/WorkBuddy with no .git/.nebis
    // marker. User-scope memory tagged to one repository still applies there,
    // because there is no other project identity to conflict with.
    const out = JSON.parse(runCli(['recall', '--json', '--scope', 'user', '报价'], { cwd: taskCwd, env }).stdout)
    assert.equal(out.hits.length, 1)
    assert.equal(out.hits[0].id, 'm-workbuddy-task')
    assert.equal(out.hits[0].scope, 'user')

    // Inside a different project repository the tagged claim stays excluded.
    const other = path.join(root, 'other-repo')
    fs.mkdirSync(path.join(other, '.nebis'), { recursive: true })
    fs.mkdirSync(path.join(other, '.git'), { recursive: true })
    const inside = JSON.parse(runCli(['recall', '--json', '--scope', 'user', '报价'], { cwd: other, env }).stdout)
    assert.equal(inside.hits.length, 0)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('doctor distinguishes MCP awaiting-use, live agent records, fixtures, invalid config and missing commands', () => {
  const { root, home, project, env } = makeTempEnv()
  try {
    const doctor = () => JSON.parse(runCli(['doctor', '--json'], { cwd: project, env }).stdout)
    const wbRow = (report) => report.adapters.find((row) => row.id === 'workbuddy')

    // Absent.
    let report = doctor()
    assert.equal(wbRow(report).status, 'absent')
    assert.equal(wbRow(report).verdict, 'absent')
    assert.deepEqual(wbRow(report).verification, { schema: true, runtime: true, events: true, e2e: true })
    assert.match(wbRow(report).verifiedOn, /WorkBuddy 5\.13\.2/)
    assert.deepEqual(report.defects.mcpConfigInvalid, [])
    assert.ok(!report.defects.configuredNeverTriggered.includes('workbuddy'))

    // Configured, no records yet.
    runCli(['adapters', '--apply', '--tool', 'workbuddy', '--write'], { cwd: project, env })
    report = doctor()
    assert.equal(wbRow(report).status, 'configured')
    assert.equal(wbRow(report).verdict, 'configured-mcp-awaiting-use')
    assert.equal(wbRow(report).recorded, 0)
    assert.match(wbRow(report).note, /MCP has no automatic hook/)
    assert.equal(wbRow(report).mcp.command, process.execPath)
    assert.equal(wbRow(report).mcp.commandExists, true)
    assert.ok(!report.defects.configuredNeverTriggered.includes('workbuddy'))
    const text = runCli(['doctor'], { cwd: project, env }).stdout
    assert.match(text, /configured-mcp-awaiting-use/)
    assert.match(text, /MCP has no automatic hook/)
    const zhText = runCli(['doctor', '--locale', 'zh'], { cwd: project, env }).stdout
    assert.match(zhText, /已配置，等待首次写入/)

    // One agent record makes it live.
    const imported = runCli(['import', '--tool', 'workbuddy', '--draft', '--write', '--scope', 'user', '--json'], {
      cwd: project,
      env,
      input: JSON.stringify({ claim: 'WorkBuddy 纠正记录' }),
    })
    assert.equal(imported.status, 0, imported.stderr)
    const importedData = JSON.parse(imported.stdout)
    assert.equal(importedData.tool, 'workbuddy')
    assert.equal(importedData.source, 'human')
    report = doctor()
    assert.equal(wbRow(report).verdict, 'configured-mcp-awaiting-use')

    // MCP captures are source=agent; a fixture row must not count as live evidence.
    runMcp(['--scope', 'user', '--host', 'workbuddy'], {
      cwd: project,
      env,
      input: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'capture', arguments: { claim: '真实 agent 记录', write: true } },
      }) + '\n',
    })
    report = doctor()
    assert.equal(wbRow(report).verdict, 'live')
    assert.equal(wbRow(report).recorded, 1)
    assert.ok(wbRow(report).lastSeen)

    const queueDir = path.join(home, '.nebis', 'queue')
    const queueFile = path.join(queueDir, fs.readdirSync(queueDir).find((name) => name.endsWith('.jsonl')))
    fs.appendFileSync(
      queueFile,
      JSON.stringify({
        ts: new Date().toISOString(),
        source: 'agent',
        tool: 'workbuddy',
        session: 's-fixture',
        kind: 'fixture',
        outcome: 'success',
        signals: [],
      }) + '\n',
    )
    assert.equal(wbRow(doctor()).recorded, 1, 'fixture row was counted as evidence')

    // Bad JSON wins over historical records and is reported as a defect.
    const mcpFile = path.join(home, '.workbuddy', 'mcp.json')
    const goodText = fs.readFileSync(mcpFile, 'utf8')
    fs.writeFileSync(mcpFile, '{broken')
    report = doctor()
    assert.equal(wbRow(report).status, 'mcp-config-invalid')
    assert.equal(wbRow(report).verdict, 'mcp-config-invalid')
    assert.equal(report.defects.mcpConfigInvalid.length, 1)
    assert.match(report.defects.mcpConfigInvalid[0].reason, /invalid JSON/)
    assert.ok(report.problems.groups.some((group) => group.key === 'mcpConfigInvalid'))
    assert.match(runCli(['doctor'], { cwd: project, env }).stdout, /WARNING — invalid MCP server configuration/)
    assert.match(runCli(['doctor', '--locale', 'zh'], { cwd: project, env }).stdout, /MCP 配置无效/)

    // Absolute missing command is invalid, with a re-apply hint.
    fs.writeFileSync(
      mcpFile,
      JSON.stringify({ mcpServers: { nebis: { command: path.join(root, 'missing-node'), args: [BIN, 'mcp'] } } }),
    )
    report = doctor()
    assert.equal(wbRow(report).status, 'mcp-config-invalid')
    assert.equal(wbRow(report).verdict, 'mcp-config-invalid')
    assert.match(report.defects.mcpConfigInvalid[0].reason, /command does not exist/)
    assert.match(report.defects.mcpConfigInvalid[0].advice, /adapters --apply --tool workbuddy --write/)

    // Bare command is not reported as missing (GUI PATH cannot be checked from here).
    fs.writeFileSync(mcpFile, JSON.stringify({ mcpServers: { nebis: { command: 'nebis', args: ['mcp'] } } }))
    report = doctor()
    assert.equal(wbRow(report).status, 'configured')
    assert.equal(wbRow(report).verdict, 'live')
    assert.equal(wbRow(report).mcp.commandExists, null)

    // Project and user files coexist: one valid, one broken is still configured + defect.
    fs.writeFileSync(mcpFile, goodText)
    const projectFile = path.join(project, '.workbuddy', 'mcp.json')
    fs.mkdirSync(path.dirname(projectFile), { recursive: true })
    fs.writeFileSync(projectFile, '{bad')
    report = doctor()
    assert.equal(wbRow(report).status, 'configured')
    assert.equal(wbRow(report).verdict, 'live')
    assert.equal(wbRow(report).mcp.entries.length, 2)
    assert.equal(report.defects.mcpConfigInvalid.length, 1)
    assert.equal(report.defects.mcpConfigInvalid[0].scope, 'project')

    // A dangling project entry does not hide a valid user entry, but still reports.
    fs.writeFileSync(projectFile, JSON.stringify({ mcpServers: { nebis: { command: 'node', args: 'not-array' } } }))
    report = doctor()
    assert.equal(wbRow(report).mcp.configured, true)
    assert.equal(report.defects.mcpConfigInvalid.length, 1)
    assert.match(report.defects.mcpConfigInvalid[0].reason, /array of strings/)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})
