/**
 * SPEC-45: unified host capability matrix and degradation standards.
 */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import {
  BUILTIN_ADAPTERS,
  KNOWN_EXTERNAL,
  SUPPORT_LEVELS,
  VERIFICATION,
  allAdapters,
  hostCapabilityMatrixOf,
  hostDegradationOf,
  inspectAll,
} from '../dist/adapters.js'
import { TIER1_HOST_TARGETS, supportsPreToolGuardWiring } from '../dist/host-policy-wire.js'

const repoRoot = path.resolve(fileURLToPath(new URL('../../../', import.meta.url)))
const cliBin = path.join(repoRoot, 'packages', 'cli', 'bin', 'nebis.mjs')
const HOST_IDS = ['claude-code', 'codex', 'opencode', 'zcode', 'deepseek-harness', 'workbuddy', 'cursor']
const MATRIX_KEYS = [
  'supportedHooks',
  'preExecutionBlock',
  'postExecutionCapture',
  'contextInjection',
  'realtimeRevocation',
  'taskIsolation',
  'policyCompileTargets',
  'supportsPreToolGuard',
]
const ENUMS = {
  preExecutionBlock: new Set(['native-hook', 'host-policy', 'external-sandbox', 'none']),
  postExecutionCapture: new Set(['native-hook', 'plugin', 'mcp-agent', 'none']),
  contextInjection: new Set(['auto-hook', 'plugin-middleware', 'exported-skill-only', 'manual-recall']),
  realtimeRevocation: new Set(['pre-tool-guard', 'next-session-export', 'manual-reupload']),
  taskIsolation: new Set(['host-sandbox', 'external-replay-docker', 'none']),
}

function parseDocMatrix(text) {
  const lines = text.split(/\r?\n/)
  const start = lines.findIndex((line) => /^\|\s*(?:宿主|Host)\s*\|\s*supportedHooks\s*\|/.test(line))
  assert.ok(start >= 0, 'capability matrix header row exists')
  const rows = {}
  for (let i = start + 2; i < lines.length && lines[i].startsWith('|'); i += 1) {
    const cells = lines[i].split('|').slice(1, -1).map((cell) => cell.trim())
    assert.equal(cells.length, 9, `matrix row has 9 columns: ${lines[i]}`)
    const id = cells[0].replace(/`/g, '')
    const list = (cell) => (cell === '—' ? [] : [...cell.matchAll(/`([^`]+)`/g)].map((match) => match[1]))
    rows[id] = {
      supportedHooks: list(cells[1]),
      preExecutionBlock: cells[2].replace(/`/g, ''),
      postExecutionCapture: cells[3].replace(/`/g, ''),
      contextInjection: cells[4].replace(/`/g, ''),
      realtimeRevocation: cells[5].replace(/`/g, ''),
      taskIsolation: cells[6].replace(/`/g, ''),
      policyCompileTargets: list(cells[7]),
      supportsPreToolGuard: cells[8].replace(/`/g, '') === 'true',
    }
  }
  return rows
}

test('SPEC-45: all 7 catalog hosts declare a complete capability matrix and degradation rules', () => {
  const catalog = [...BUILTIN_ADAPTERS, ...KNOWN_EXTERNAL]
  assert.deepEqual(catalog.map((adapter) => adapter.id).sort(), [...HOST_IDS].sort())
  const expectedMatrices = {}
  for (const id of HOST_IDS) {
    const adapter = catalog.find((entry) => entry.id === id)
    assert.ok(adapter, `${id} is in the catalog`)
    const matrix = hostCapabilityMatrixOf(id)
    assert.ok(matrix, `${id} has a capability matrix`)
    assert.deepEqual(adapter.capabilityMatrix, matrix, `${id} catalog entry matches helper`)
    assert.deepEqual(Object.keys(matrix).sort(), [...MATRIX_KEYS].sort(), `${id} matrix keys`)
    assert.ok(Array.isArray(matrix.supportedHooks), `${id}.supportedHooks is an array`)
    assert.ok(matrix.supportedHooks.every((hook) => typeof hook === 'string' && hook.length > 0))
    assert.ok(Array.isArray(matrix.policyCompileTargets), `${id}.policyCompileTargets is an array`)
    assert.ok(matrix.policyCompileTargets.every((target) => typeof target === 'string' && target.length > 0))
    for (const [field, allowed] of Object.entries(ENUMS)) {
      assert.ok(allowed.has(matrix[field]), `${id}.${field}=${matrix[field]} is a valid enum value`)
    }
    assert.equal(typeof matrix.supportsPreToolGuard, 'boolean', `${id}.supportsPreToolGuard is boolean`)

    const degradation = hostDegradationOf(id)
    assert.deepEqual(adapter.degradation, degradation, `${id} degradation matches helper`)
    assert.ok(Array.isArray(degradation) && degradation.length > 0, `${id} declares degradation rules`)
    for (const rule of degradation) {
      assert.ok(MATRIX_KEYS.includes(rule.capability), `${id} degradation capability ${rule.capability} is a matrix key`)
      assert.ok(typeof rule.limitation === 'string' && rule.limitation.trim().length > 0)
      assert.ok(typeof rule.fallbackBehavior === 'string' && rule.fallbackBehavior.trim().length > 0)
      assert.ok(rule.userAction === null || (typeof rule.userAction === 'string' && rule.userAction.trim().length > 0))
    }
    expectedMatrices[id] = matrix
  }
  assert.equal(hostCapabilityMatrixOf('not-a-host'), null)
  assert.deepEqual(hostDegradationOf('not-a-host'), [])

  assert.deepEqual(hostCapabilityMatrixOf('claude-code'), {
    supportedHooks: ['SessionEnd', 'UserPromptSubmit', 'PostToolUse', 'PreToolUse'],
    preExecutionBlock: 'native-hook',
    postExecutionCapture: 'native-hook',
    contextInjection: 'auto-hook',
    realtimeRevocation: 'pre-tool-guard',
    taskIsolation: 'host-sandbox',
    policyCompileTargets: ['claude-code'],
    supportsPreToolGuard: true,
  })
  assert.deepEqual(hostCapabilityMatrixOf('codex'), {
    supportedHooks: ['SessionEnd', 'UserPromptSubmit'],
    preExecutionBlock: 'host-policy',
    postExecutionCapture: 'native-hook',
    contextInjection: 'auto-hook',
    realtimeRevocation: 'next-session-export',
    taskIsolation: 'external-replay-docker',
    policyCompileTargets: ['codex', 'codex-rules'],
    supportsPreToolGuard: false,
  })
  assert.deepEqual(hostCapabilityMatrixOf('opencode'), {
    supportedHooks: [],
    preExecutionBlock: 'host-policy',
    postExecutionCapture: 'plugin',
    contextInjection: 'exported-skill-only',
    realtimeRevocation: 'next-session-export',
    taskIsolation: 'external-replay-docker',
    policyCompileTargets: ['opencode'],
    supportsPreToolGuard: false,
  })
  const codexDegradation = hostDegradationOf('codex').map((rule) => `${rule.limitation} ${rule.fallbackBehavior}`).join('\n')
  assert.match(codexDegradation, /\/hooks/, 'codex degradation documents /hooks trust')
  assert.match(codexDegradation, /PreToolUse/, 'codex degradation documents missing live PreToolUse interception')
  const opencodeDegradation = hostDegradationOf('opencode').map((rule) => `${rule.limitation} ${rule.fallbackBehavior} ${rule.userAction ?? ''}`).join('\n')
  assert.match(opencodeDegradation, /2\.x/, 'opencode degradation documents the 2.x boundary')
  assert.match(opencodeDegradation, /\.opencode\/skill\//, 'opencode degradation documents exported skill dir')
  assert.match(opencodeDegradation, /nebis recall/, 'opencode degradation documents manual recall')
  assert.deepEqual({ ...SUPPORT_LEVELS }.committed.label, 'Official commitment', 'SUPPORT_LEVELS unchanged')
  assert.equal(VERIFICATION.cursor.supportLevel, 'preview')
  assert.equal(VERIFICATION.cursor.tier, null)
  assert.equal(allAdapters({ cwd: repoRoot }).find((adapter) => adapter.id === 'cursor').tier, null)
})

test('SPEC-45: inspect rows and CLI outputs expose capabilityMatrix, degradation and compatibility fields', (t) => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'nebis-spec45-')))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const home = path.join(root, 'home')
  const project = path.join(root, 'project')
  fs.mkdirSync(home, { recursive: true })
  fs.mkdirSync(project, { recursive: true })
  const env = { ...process.env, HOME: home, USERPROFILE: home }
  for (const key of [
    'DSH_PROFILE_DIR',
    'NEBIS_TEAM_DIR',
    'NEBIS_REMOTE_DIR',
    'NEBIS_REMOTE_PROVIDER',
    'NEBIS_ADAPTERS',
    'NEBIS_ADAPTER_PATHS',
  ]) delete env[key]
  const run = (args) => spawnSync(process.execPath, [cliBin, ...args], {
    cwd: project,
    env,
    encoding: 'utf8',
    timeout: 30_000,
  })

  const inspected = inspectAll({ cwd: project })
  for (const id of HOST_IDS) {
    const row = inspected.find((entry) => entry.id === id)
    assert.ok(row, `${id} inspect row exists`)
    assert.deepEqual(row.capabilityMatrix, hostCapabilityMatrixOf(id), `${id} inspect matrix`)
    assert.deepEqual(row.degradation, hostDegradationOf(id), `${id} inspect degradation`)
    assert.equal(typeof row.capabilities, 'object', `${id} inspect keeps capabilities`)
  }

  const listed = run(['adapters', '--json'])
  assert.equal(listed.status, 0, listed.stderr)
  const rows = JSON.parse(listed.stdout)
  for (const id of HOST_IDS) {
    const row = rows.find((entry) => entry.id === id)
    assert.ok(row, `${id} adapters --json row exists`)
    assert.deepEqual(row.capabilityMatrix, hostCapabilityMatrixOf(id), `${id} adapters --json matrix`)
    assert.deepEqual(row.degradation, hostDegradationOf(id), `${id} adapters --json degradation`)
    assert.equal(typeof row.capabilities, 'object', `${id} adapters --json keeps capabilities`)
    assert.ok('tier' in row && 'capabilityLevel' in row, `${id} adapters --json keeps tier/capabilityLevel`)
  }

  const text = run(['adapters'])
  assert.equal(text.status, 0, text.stderr)
  assert.match(text.stdout, /capability matrix \(SPEC-45\):/, 'adapters text shows the capability summary')
  assert.match(text.stdout, /degradation codex:/, 'adapters text shows degradation rules')
  assert.match(text.stdout, /claude-code\s+committed\s+H0\b/, 'existing text row parsing is preserved')
  assert.match(text.stdout, /cursor\s+preview\s+—/, 'Cursor stays preview with no capability tier')
  assert.doesNotMatch(text.stdout, /cursor\s+(?:T0|H0)\b/i, 'Cursor is never presented as a committed tier')

  const doctor = run(['doctor', '--json'])
  assert.equal(doctor.status, 0, doctor.stderr)
  const report = JSON.parse(doctor.stdout)
  for (const id of HOST_IDS) {
    const row = report.adapters.find((entry) => entry.id === id)
    assert.ok(row, `${id} doctor adapters[] row exists`)
    assert.deepEqual(row.capabilityMatrix, hostCapabilityMatrixOf(id), `${id} doctor matrix`)
    assert.deepEqual(row.degradation, hostDegradationOf(id), `${id} doctor degradation`)
    assert.equal(typeof row.capabilities, 'object', `${id} doctor keeps capabilities`)
  }
})

test('SPEC-45: installed legacy manifests inherit the catalog capability matrix', (t) => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'nebis-spec45-ext-')))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const pkg = path.join(root, 'node_modules', '@nebis', 'opencode')
  fs.mkdirSync(pkg, { recursive: true })
  fs.writeFileSync(path.join(pkg, 'package.json'), JSON.stringify({ name: '@nebis/opencode', version: '0.0.0' }))
  fs.writeFileSync(path.join(pkg, 'nebis-adapter.json'), JSON.stringify({
    id: 'opencode',
    label: 'opencode',
    tier: 'T1',
    mechanism: 'plugin',
    capabilities: { promptSubmit: true },
  }))
  const row = allAdapters({ cwd: root }).find((adapter) => adapter.id === 'opencode')
  assert.ok(row)
  assert.equal(row.source, 'external')
  assert.deepEqual(row.capabilityMatrix, hostCapabilityMatrixOf('opencode'))
  assert.deepEqual(row.degradation, hostDegradationOf('opencode'))
})

test('SPEC-45: host-policy-wire derives Tier 1 targets and PreToolUse guard support from the catalog', () => {
  assert.deepEqual([...TIER1_HOST_TARGETS], ['claude-code', 'codex', 'codex-rules', 'opencode'])
  assert.equal(supportsPreToolGuardWiring('claude-code'), true)
  for (const target of ['codex', 'codex-rules', 'opencode']) {
    assert.equal(supportsPreToolGuardWiring(target), false, `${target} has no PreToolUse guard`)
  }
  const declaredTargets = new Set(
    HOST_IDS.flatMap((id) => hostCapabilityMatrixOf(id)?.policyCompileTargets ?? []),
  )
  assert.deepEqual(new Set(TIER1_HOST_TARGETS), declaredTargets)
})

test('SPEC-45: known-limitations docs stay aligned with the catalog single source of truth', () => {
  const files = {
    zh: path.join(repoRoot, 'docs', 'product', 'known-limitations.zh-CN.md'),
    en: path.join(repoRoot, 'docs', 'product', 'known-limitations.md'),
  }
  const expected = Object.fromEntries(HOST_IDS.map((id) => [id, hostCapabilityMatrixOf(id)]))
  for (const [lang, file] of Object.entries(files)) {
    const text = fs.readFileSync(file, 'utf8')
    assert.ok(text.includes('0.7.0-beta.1'), `${lang} document states version 0.7.0-beta.1`)
    const table = parseDocMatrix(text)
    assert.deepEqual(table, expected, `${lang} capability matrix table matches adapters-catalog.ts`)
    for (const id of HOST_IDS) {
      assert.ok(text.includes(id), `${lang} document names host ${id}`)
    }
    assert.match(text, /PreToolUse/, `${lang} documents PreToolUse boundary`)
    assert.match(text, /\/hooks/, `${lang} documents /hooks trust requirement`)
    assert.match(text, /opencode 2\.x/, `${lang} documents opencode 2.x boundary`)
    assert.match(text, /\.opencode\/skill\//, `${lang} documents exported opencode skill dir`)
    assert.match(text, /nebis recall/, `${lang} documents manual recall fallback`)
  }
  const zh = fs.readFileSync(files.zh, 'utf8')
  const en = fs.readFileSync(files.en, 'utf8')
  assert.match(zh, /多宿主能力矩阵与降级标准/)
  assert.match(en, /Unified host capability matrix and degradation standards/)
  for (const id of HOST_IDS) {
    assert.ok(zh.includes(`\`${id}\``), `zh document includes ${id}`)
    assert.ok(en.includes(`\`${id}\``), `en document includes ${id}`)
  }
})
