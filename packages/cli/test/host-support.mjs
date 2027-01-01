/**
 * P0-06: host support levels, real-E2E evidence contract and documentation sync.
 *
 * Real host runs live in `scripts/verify-host-e2e.mjs` (opt-in, needs host
 * binaries). This suite stays offline: it guards the support-level metadata,
 * evidence shape, CLI presentation and the distinction between fixture tests
 * and real host E2E in the docs.
 */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import { SUPPORT_LEVELS, PILOT_HOSTS, VERIFICATION, allAdapters, inspectAll } from '../dist/adapters.js'

const repoRoot = path.resolve(fileURLToPath(new URL('../../../', import.meta.url)))
const cliBin = path.join(repoRoot, 'packages', 'cli', 'bin', 'nebis.mjs')
const HOST_IDS = ['claude-code', 'codex', 'cursor', 'zcode', 'opencode', 'deepseek-harness', 'workbuddy']

test('P0-06: support levels are explicit and the first-batch pilots are the three committed hosts', () => {
  assert.deepEqual(Object.keys(SUPPORT_LEVELS).sort(), ['committed', 'preview', 'unverified', 'verified-auxiliary'])
  assert.deepEqual([...PILOT_HOSTS], ['claude-code', 'codex', 'opencode'])
  for (const level of Object.values(SUPPORT_LEVELS)) {
    assert.ok(level.label && level.labelZh && level.definition, 'each support level carries bilingual labels and a definition')
  }
  const adapters = allAdapters({ cwd: repoRoot })
  assert.deepEqual(adapters.map((adapter) => adapter.id).sort(), [...HOST_IDS].sort())
  const committed = adapters.filter((adapter) => adapter.supportLevel === 'committed').map((adapter) => adapter.id).sort()
  assert.deepEqual(committed, [...PILOT_HOSTS].sort(), 'only the first-batch pilots are official commitments')
  for (const id of HOST_IDS) {
    const adapter = adapters.find((entry) => entry.id === id)
    assert.ok(Object.hasOwn(SUPPORT_LEVELS, adapter.supportLevel), `${id} has a valid support level`)
    assert.equal(VERIFICATION[id].supportLevel, adapter.supportLevel, `${id} adapter/verification supportLevel agree`)
  }
})

test('P0-06: committed hosts carry complete sanitized real-host evidence', () => {
  for (const id of PILOT_HOSTS) {
    const row = VERIFICATION[id]
    assert.equal(row.supportLevel, 'committed', `${id} is committed`)
    assert.deepEqual(row.levels, { schema: true, runtime: true, events: true, e2e: true }, `${id} is 4/4`)
    assert.ok(row.testedVersion && row.testedAt && row.verifiedOn, `${id} names the tested host version/date`)
    assert.ok(Array.isArray(row.evidence) && row.evidence.length > 0, `${id} has recorded real-host evidence`)
    for (const entry of row.evidence) {
      assert.ok(entry.version && entry.date && entry.command && entry.result, `${id} evidence has version/date/command/result`)
      assert.match(entry.date, /^\d{4}-\d{2}-\d{2}$/, `${id} evidence date is ISO`)
      assert.equal(entry.sanitized, true, `${id} evidence is marked sanitized`)
      assert.ok(entry.model && /loopback/i.test(entry.model), `${id} evidence states the loopback model stub boundary`)
      assert.equal(/\/Users\/|\/home\/|sk-[A-Za-z0-9]/.test(`${entry.command} ${entry.result}`), false, `${id} evidence is desensitized`)
    }
  }
})

test('P0-06: preview/unverified hosts are not shown as T0 commitments', () => {
  const cursor = allAdapters({ cwd: repoRoot }).find((adapter) => adapter.id === 'cursor')
  assert.equal(cursor.supportLevel, 'preview')
  assert.notEqual(cursor.tier, 'T0')
  assert.equal(cursor.tier, null)
  for (const id of HOST_IDS) {
    const row = VERIFICATION[id]
    if (['preview', 'unverified'].includes(row.supportLevel)) {
      assert.equal(row.tier, null, `${id} preview/unverified row hides the capability tier`)
      assert.equal(row.levels.e2e, false, `${id} preview/unverified row cannot claim e2e`)
    }
  }
})

test('P0-06: CLI adapters output exposes support levels, evidence and hides Cursor T0 text', (t) => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'nebis-host-support-')))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const home = path.join(root, 'home')
  const project = path.join(root, 'project')
  fs.mkdirSync(home, { recursive: true })
  fs.mkdirSync(project, { recursive: true })
  const env = { ...process.env, HOME: home, USERPROFILE: home }
  for (const key of ['DSH_PROFILE_DIR', 'NEBIS_TEAM_DIR', 'NEBIS_REMOTE_DIR', 'NEBIS_REMOTE_PROVIDER']) delete env[key]
  const run = (args) => spawnSync(process.execPath, [cliBin, ...args], {
    cwd: project,
    env,
    encoding: 'utf8',
    timeout: 20_000,
  })
  const json = run(['adapters', '--json'])
  assert.equal(json.status, 0, json.stderr)
  const rows = JSON.parse(json.stdout)
  const byId = Object.fromEntries(rows.map((row) => [row.id, row]))
  assert.equal(byId['claude-code'].supportLevel, 'committed')
  assert.equal(byId['claude-code'].capabilityLevel, 'H0')
  assert.equal(byId.codex.supportLevel, 'committed')
  assert.equal(byId.codex.capabilityLevel, 'H0')
  assert.equal(byId.opencode.supportLevel, 'committed')
  assert.equal(byId.opencode.capabilityLevel, 'H1')
  assert.equal(byId.zcode.capabilityLevel, 'H0*')
  assert.equal(byId.cursor.supportLevel, 'preview')
  assert.notEqual(byId.cursor.tier, 'T0')
  assert.equal(byId.cursor.capabilityLevel, null)
  assert.ok(Array.isArray(byId['claude-code'].supportEvidence) && byId['claude-code'].supportEvidence.length > 0)
  const text = run(['adapters'])
  assert.equal(text.status, 0, text.stderr)
  assert.match(text.stdout, /claude-code\s+committed\s+H0\b/)
  assert.match(text.stdout, /opencode\s+committed\s+H1\b/)
  assert.match(text.stdout, /cursor\s+preview\s+—/)
  assert.doesNotMatch(text.stdout, /cursor\s+(?:T0|H0)\b/i)

  const inspected = inspectAll({ cwd: project })
  assert.ok(inspected.some((row) => row.supportLevel === 'committed' && row.supportEvidence.length > 0))
})

test('P0-06: opencode recorder is detached so 2.6.x headless teardown does not kill the record', () => {
  const source = fs.readFileSync(path.join(repoRoot, 'packages', 'opencode', 'nebis.js'), 'utf8')
  assert.match(source, /const child = spawn\([\s\S]{0,400}detached:\s*true/, 'opencode recorder child must be detached')
  assert.match(source, /windowsHide:\s*true/, 'detached child should not flash a console window on Windows')
})

test('P0-06: an installed external manifest cannot downgrade the host support level', (t) => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'nebis-host-support-ext-')))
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
  assert.equal(row.supportLevel, 'committed', 'old installed manifest inherits the kernel support level')
})

test('P0-06: README, validation doc and docs index stay in sync with the support matrix', () => {
  const readmeEn = fs.readFileSync(path.join(repoRoot, 'README.md'), 'utf8')
  const readmeZh = fs.readFileSync(path.join(repoRoot, 'README.zh-CN.md'), 'utf8')
  const validation = fs.readFileSync(path.join(repoRoot, 'docs', 'testing', 'product-validation.zh-CN.md'), 'utf8')
  const docsIndex = fs.readFileSync(path.join(repoRoot, 'docs', 'README.md'), 'utf8')
  const spec01 = fs.readFileSync(path.join(repoRoot, 'docs', 'spec-01-adapter-matrix-sync.zh-CN.md'), 'utf8')

  for (const [name, text] of [['README.md', readmeEn], ['README.zh-CN.md', readmeZh]]) {
    assert.match(text, /docs\/testing\/product-validation\.zh-CN\.md/, `${name} links the validation record`)
    assert.match(text, /scripts\/verify-host-e2e\.mjs/, `${name} names the real-host verification script`)
    assert.doesNotMatch(text, /\|\s*Cursor\s*\|\s*\*\*T0\*\*/, `${name} must not present Cursor as T0`)
  }
  assert.match(readmeEn, /Official commitment/)
  assert.match(readmeEn, /Verified auxiliary/)
  assert.match(readmeZh, /正式承诺/)
  assert.match(readmeZh, /已验证辅助/)
  assert.match(readmeZh, /预览（仅配置生成）/)
  assert.match(readmeZh, /未验证/)

  for (const id of PILOT_HOSTS) {
    const evidence = VERIFICATION[id].evidence[0]
    assert.ok(validation.includes(evidence.version), `validation doc names ${id} version ${evidence.version}`)
    assert.ok(validation.includes(evidence.date), `validation doc names ${id} date ${evidence.date}`)
    assert.ok(validation.includes(evidence.command), `validation doc names ${id} command`)
  }
  assert.match(validation, /夹具测试/, 'validation doc defines fixture tests')
  assert.match(validation, /不是\*\*真实宿主|不是真实宿主|不冒充|不得称其为“真实宿主 E2E”/, 'validation doc distinguishes fixtures from real host E2E')
  assert.match(validation, /e2e-hosts\.mjs/)
  assert.match(validation, /e2e-host-consistency\.mjs/)
  assert.match(validation, /adapter-contracts\.mjs/)
  assert.match(docsIndex, /product-validation\.zh-CN\.md/, 'docs index links the validation record')
  assert.match(spec01, /supportLevel/, 'SPEC-01 records the support-level amendment')
  assert.equal(fs.existsSync(path.join(repoRoot, 'scripts', 'verify-host-e2e.mjs')), true)

  const help = spawnSync(process.execPath, [path.join(repoRoot, 'scripts', 'verify-host-e2e.mjs'), '--help'], {
    cwd: repoRoot,
    encoding: 'utf8',
    timeout: 10_000,
  })
  assert.equal(help.status, 0, help.stderr)
  assert.match(help.stdout, /trigger\/capture\/process\/return/)
})
