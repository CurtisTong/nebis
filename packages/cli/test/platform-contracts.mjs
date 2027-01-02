/**
 * SPEC-13: Platform Integration Contract v1 guards for the three surfaces:
 *   - nebis-team/v1  (Git repo + CI validation)
 *   - nebis-mcp/v1   (MCP stdio tools + export shape)
 *   - nebis-data/v1  (knowledge/health/conflicts/audit/benchmarks/registry status)
 */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

import { handleMcpMessage } from '../dist/mcp.js'

const CLI = fileURLToPath(new URL('../bin/nebis.mjs', import.meta.url))
const REGISTRY = fileURLToPath(new URL('../../registry/bin/nebis-registry.mjs', import.meta.url))
const REPO = path.resolve(path.dirname(CLI), '..', '..', '..')

function makeTemp(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'nebis-platform-')))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const home = path.join(root, 'home')
  const project = path.join(root, 'project')
  fs.mkdirSync(home, { recursive: true })
  fs.mkdirSync(project, { recursive: true })
  const env = { ...process.env, HOME: home, USERPROFILE: home }
  for (const name of ['DSH_PROFILE_DIR', 'NEBIS_TEAM_DIR', 'NEBIS_REMOTE_DIR', 'NEBIS_REMOTE_PROVIDER', 'NEBIS_TRUSTED_POLICY_HASH']) delete env[name]
  const run = (bin, args, { cwd = project, input } = {}) =>
    spawnSync(process.execPath, [bin, ...args], { cwd, env, encoding: 'utf8', input, timeout: 120000 })
  return { root, home, project, env, run }
}

function jsonOf(res, label) {
  assert.equal(res.status, 0, `${label}\nstdout: ${res.stdout}\nstderr: ${res.stderr}`)
  return JSON.parse(res.stdout)
}

function snapshotTree(root) {
  const entries = []
  const walk = (dir) => {
    if (!fs.existsSync(dir)) return
    for (const item of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, item.name)
      if (item.isDirectory()) walk(full)
      else entries.push([path.relative(root, full), fs.readFileSync(full).toString('base64')])
    }
  }
  walk(root)
  return JSON.stringify(entries.sort((a, b) => a[0].localeCompare(b[0])))
}

function mcpCall(ctx, id, name, args) {
  const res = handleMcpMessage({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } }, ctx)
  const payload = res.result.isError ? null : JSON.parse(res.result.content[0].text)
  return { res, payload }
}

test('nebis-team/v1: policy-hash and validate contract fields, errors and exit codes', (t) => {
  const { root, project, run } = makeTemp(t)
  const team = path.join(root, 'team-repo')
  fs.mkdirSync(path.join(team, 'assets'), { recursive: true })
  fs.writeFileSync(path.join(team, 'nebis-team.json'), JSON.stringify({ schema: 1, id: 'team-a', name: 'Team A', skills: {} }))
  fs.writeFileSync(path.join(team, 'assets', 'index.json'), JSON.stringify({ pages: {} }))

  const hashRes = jsonOf(run(CLI, ['remote', 'team', 'policy-hash', '--dir', team, '--json']), 'policy-hash')
  assert.equal(hashRes.dir, team)
  assert.match(hashRes.policyHash, /^[a-f0-9]{64}$/)

  const valid = jsonOf(run(CLI, ['remote', 'team', 'validate', '--dir', team, '--trusted-policy-hash', hashRes.policyHash, '--json']), 'validate ok')
  assert.equal(valid.ok, true)
  assert.equal(valid.dir, team)
  assert.equal(valid.policyHash, hashRes.policyHash)
  assert.equal(valid.trustedPolicyHash, hashRes.policyHash)
  assert.deepEqual(valid.checked, { pages: 0, skills: 0 })
  assert.deepEqual(valid.errors, [])

  fs.rmSync(path.join(team, 'assets', 'index.json'))
  const invalidRes = run(CLI, ['remote', 'team', 'validate', '--dir', team, '--json'])
  assert.equal(invalidRes.status, 1)
  const invalid = JSON.parse(invalidRes.stdout)
  assert.equal(invalid.ok, false)
  assert.ok(Array.isArray(invalid.errors) && invalid.errors.length >= 1)
  for (const item of invalid.errors) {
    assert.deepEqual(Object.keys(item).sort(), ['code', 'detail', 'file'])
    assert.equal(typeof item.code, 'string')
    assert.equal(typeof item.file, 'string')
    assert.equal(typeof item.detail, 'string')
  }
  assert.ok(invalid.errors.some((item) => item.code === 'index-missing'))

  const usage = run(CLI, ['remote', 'team', 'validate', '--dir', team, '--bogus', '--json'])
  assert.equal(usage.status, 2)
  assert.equal(typeof JSON.parse(usage.stdout).error, 'string')
  assert.equal(JSON.parse(usage.stdout).code, 2)
  assert.ok(project)
})

test('nebis-mcp/v1: three tool schemas, strict read-only boundary, capture preview/write, and export shape', (t) => {
  const { project, home, env, run } = makeTemp(t)
  jsonOf(run(CLI, ['init', '--scope', 'project', '--json']), 'init')
  fs.writeFileSync(path.join(project, '.nebis', 'memory.jsonl'), `${JSON.stringify({
    id: 'm-pnpm', scope: 'project', status: 'merged', kind: 'rule',
    claim: 'Use pnpm for dependencies and never npm.', ts: new Date().toISOString(),
    evidence: [{ session: 's-platform', step: 1, signal: 'S1' }],
  })}\n`)

  const ctx = { cwd: project, defaultScope: 'project', host: 'mcp' }
  const init = handleMcpMessage({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05' } }, ctx)
  assert.equal(init.result.protocolVersion, '2024-11-05')
  assert.equal(init.result.serverInfo.name, 'nebis')

  const listed = handleMcpMessage({ jsonrpc: '2.0', id: 2, method: 'tools/list' }, ctx)
  const tools = listed.result.tools
  assert.deepEqual(tools.map((tool) => tool.name), ['recall', 'capture', 'list_assets'])
  for (const tool of tools) assert.equal(tool.inputSchema.additionalProperties, false)
  const byName = Object.fromEntries(tools.map((tool) => [tool.name, tool.inputSchema]))
  assert.ok(byName.recall.required.includes('query'))
  for (const key of ['query', 'limit', 'scope']) assert.ok(byName.recall.properties[key], `recall missing ${key}`)
  for (const key of ['claim', 'title', 'body', 'kind', 'tool', 'before', 'after', 'when', 'notWhen', 'tags', 'aliases', 'validUntil', 'scope', 'write']) {
    assert.ok(byName.capture.properties[key], `capture missing ${key}`)
  }
  for (const key of ['scope', 'kind', 'query', 'days', 'locale', 'examples']) assert.ok(byName.list_assets.properties[key])

  const beforeRead = snapshotTree(project)
  const beforeHome = snapshotTree(home)
  const recalled = mcpCall(ctx, 3, 'recall', { query: 'pnpm dependencies' })
  assert.equal(recalled.res.result.isError, false)
  assert.equal(recalled.payload.hits.find((hit) => hit.id === 'm-pnpm')?.scope, 'project')
  assert.ok(Array.isArray(recalled.payload.hits) && recalled.payload.hits.some((hit) => hit.id === 'm-pnpm'))
  const preview = mcpCall(ctx, 4, 'capture', { claim: 'Always run the full test suite before commit.' })
  assert.equal(preview.res.result.isError, false)
  const assets = mcpCall(ctx, 5, 'list_assets', { query: 'pnpm' })
  assert.equal(assets.res.result.isError, false)
  assert.ok(Array.isArray(assets.payload.assets) && assets.payload.assets.some((asset) => asset.summary?.includes('pnpm') || asset.title?.includes('pnpm')))
  assert.equal(snapshotTree(project), beforeRead, 'recall/capture(preview)/list_assets must not write to the store')
  assert.equal(snapshotTree(home), beforeHome, 'read-only MCP tools must not write the user home')

  const memoryBefore = fs.readFileSync(path.join(project, '.nebis', 'memory.jsonl'), 'utf8')
  const stored = mcpCall(ctx, 6, 'capture', { claim: 'Always run the full test suite before commit.', write: true })
  assert.equal(stored.res.result.isError, false)
  const pendingDir = path.join(project, '.nebis', 'proposals', 'pending')
  const pendingFiles = fs.existsSync(pendingDir) ? fs.readdirSync(pendingDir).filter((name) => name.endsWith('.json')) : []
  assert.ok(pendingFiles.length >= 1, 'capture write:true must create a pending proposal')
  assert.equal(fs.readFileSync(path.join(project, '.nebis', 'memory.jsonl'), 'utf8'), memoryBefore, 'capture must never auto-merge')

  const badArgs = mcpCall(ctx, 7, 'recall', {})
  assert.equal(badArgs.res.result.isError, true)
  assert.match(JSON.parse(badArgs.res.result.content[0].text).error, /non-empty/)
  const unknown = mcpCall(ctx, 8, 'unknown_tool', {})
  assert.equal(unknown.res.result.isError, true)
  const badRpc = handleMcpMessage({ jsonrpc: '2.0', id: 9, method: 'nope' }, ctx)
  assert.equal(badRpc.error.code, -32601)

  const exported = jsonOf(run(CLI, ['export', '--json', '--all']), 'export')
  for (const key of ['dryRun', 'scope', 'targets', 'plans', 'memory', 'uninstall', 'index']) {
    assert.ok(Object.hasOwn(exported, key), `export missing ${key}`)
  }
  assert.ok(Array.isArray(exported.targets) && Array.isArray(exported.plans))
  assert.equal(exported.dryRun, true)
  assert.ok(env.HOME)
})

test('nebis-data/v1: knowledge/health/conflicts/audit/benchmark/registry status contracts', (t) => {
  const { root, home, project, env, run } = makeTemp(t)
  jsonOf(run(CLI, ['init', '--scope', 'project', '--json']), 'init')
  const yesterday = new Date(Date.now() - 86400000).toISOString().slice(0, 10)
  fs.writeFileSync(path.join(project, '.nebis', 'memory.jsonl'), [
    { id: 'm-expired', scope: 'project', status: 'merged', kind: 'rule', claim: 'Expired platform rule.' + 'x'.repeat(0),
      validUntil: yesterday, ts: new Date(Date.now() - 40 * 86400000).toISOString(), evidence: [{ session: 's1', step: 1, signal: 'S1' }] },
  ].map((row) => JSON.stringify(row)).join('\n') + '\n')

  const knowledge = jsonOf(run(CLI, ['knowledge', '--scope', 'project', '--json']), 'knowledge')
  for (const key of ['scope', 'window', 'issues', 'versions', 'workflows', 'retireSuggestions', 'priority', 'priorityTotal', 'truncated', 'governance', 'warnings', 'note']) {
    assert.ok(Object.hasOwn(knowledge, key), `knowledge missing ${key}`)
  }
  const version = knowledge.versions.find((item) => item.knowledgeId.startsWith('memory:m-expired@'))
  assert.ok(version && version.decay, 'knowledge versions must carry decay')
  assert.equal(version.decay.status, 'retire-recommended')
  assert.ok(version.decay.reasonCodes.includes('expired'))
  assert.equal(typeof version.decay.recommendedAction, 'string')

  const health = jsonOf(run(CLI, ['health', '--scope', 'project', '--json']), 'health')
  for (const key of ['scope', 'window', 'skills', 'excluded', 'warnings', 'note']) assert.ok(Object.hasOwn(health, key), `health missing ${key}`)
  assert.ok(Array.isArray(health.skills))

  const conflicts = jsonOf(run(CLI, ['conflicts', '--scope', 'project', '--json']), 'conflicts')
  for (const key of ['scope', 'total', 'items', 'warnings', 'note']) assert.ok(Object.hasOwn(conflicts, key), `conflicts missing ${key}`)
  assert.ok(Array.isArray(conflicts.items))

  const audit = jsonOf(run(CLI, ['audit', '--scope', 'project', '--json']), 'audit')
  for (const key of ['windowDays', 'rows', 'usageTruncated', 'usageUnreadable', 'unreadable', 'usageRetentionDays', 'governance']) {
    assert.ok(Object.hasOwn(audit, key), `audit missing ${key}`)
  }
  assert.ok(Array.isArray(audit.governance.memory) && Array.isArray(audit.governance.policies))

  const bench = spawnSync(process.execPath, [path.join(REPO, 'benchmarks', 'run-all.mjs'), '--json'], {
    cwd: REPO, env, encoding: 'utf8', timeout: 180000,
  })
  assert.equal(bench.status, 0, bench.stderr)
  const report = JSON.parse(bench.stdout)
  assert.equal(report.schema, 1)
  for (const key of ['generatedAt', 'driver', 'suites', 'projects', 'baselineDiff']) assert.ok(Object.hasOwn(report, key), `report missing ${key}`)
  assert.ok(report.suites.recall.bySlice.lexical && report.suites.recall.bySlice.negative)
  assert.ok(report.suites.e2e.counts && typeof report.suites.e2e.knowledgeFixRate === 'number')
  assert.ok(report.projects.length >= 2)

  // Registry status contract: owner metadata and receipt-based consumers.
  const team = path.join(root, 'team-directory')
  const storeA = path.join(root, 'store-a')
  const storeB = path.join(root, 'store-b')
  for (const store of [storeA, storeB]) {
    fs.mkdirSync(path.join(store, '.nebis', 'skills', 'shared'), { recursive: true })
    fs.writeFileSync(path.join(store, '.nebis', 'skills', 'shared', 'SKILL.md'), '---\nname: shared\ndescription: shared skill\n---\nbody\n')
  }
  const published = jsonOf(run(REGISTRY, ['publish', '--from', `${storeA},${storeB}`, '--out', team, '--id', 'platform', '--name', 'Platform', '--owner', 'shared=platform-eng', '--write', '--json'], { cwd: root }), 'registry publish')
  assert.equal(published.manifest.skills.shared.owner, 'platform-eng')
  const receiptPath = path.join(root, 'receipt.json')
  const receipt = run(REGISTRY, ['receipt', '--out', team, '--consumer', 'web', '--json'], { cwd: root })
  assert.equal(receipt.status, 0, receipt.stderr)
  fs.writeFileSync(receiptPath, receipt.stdout)
  const status = jsonOf(run(REGISTRY, ['status', '--out', team, '--json', '--from', receiptPath], { cwd: root }), 'registry status')
  for (const key of ['schema', 'id', 'name', 'version', 'description', 'publishedAt', 'generatedBy', 'sources', 'skills', 'provenance', 'digest', 'present', 'outDir']) {
    assert.ok(Object.hasOwn(status, key), `registry status missing ${key}`)
  }
  assert.equal(status.skills.shared.owner, 'platform-eng')
  assert.deepEqual(status.skills.shared.consumers, { total: 1, upToDate: 1, outdated: [] })
  assert.ok(home)
})

test('platform integration doc covers v1 & v1.1 contracts, exit codes, and carries no private details', () => {
  const doc = fs.readFileSync(path.join(REPO, 'docs', 'platform-integration.zh-CN.md'), 'utf8')
  for (const needle of [
    'nebis-team/v1',
    'nebis-mcp/v1',
    'nebis-data/v1',
    'nebis-event/v1',
    'nebis-health/v1',
    'nebis-admission-provenance/v1',
    'nebis-scenario-validation/v1',
    'nebis-task-effect/v1',
    'HostCapabilityMatrix',
    'HostDegradationRule',
    'securityControlPlane',
    'policyDecisionChain',
    'policyInheritance',
    'policy-hash',
    'validate',
    'tools/list',
    'recall',
    'capture',
    'list_assets',
    'knowledgeFixRate',
    'EXIT_CODES',
    'owner',
    'consumers',
  ]) {
    assert.ok(doc.includes(needle), `platform doc missing ${needle}`)
  }
  assert.doesNotMatch(doc, /\/Users\/[A-Za-z0-9._-]+\//)
  assert.doesNotMatch(doc, /\b10\.\d{1,3}\.\d{1,3}\.\d{1,3}\b/)
  assert.doesNotMatch(doc, /\.(?:internal|intranet|corp|lan|localdomain)\b/i)
  for (const match of doc.matchAll(/\[[^\]]*\]\(([^)#]+)(?:#[^)]*)?\)/g)) {
    const target = match[1]
    if (/^[a-z]+:/.test(target)) continue
    assert.ok(fs.existsSync(path.resolve(REPO, 'docs', target)), `dead link in platform doc: ${target}`)
  }
  const index = fs.readFileSync(path.join(REPO, 'docs', 'README.md'), 'utf8')
  assert.ok(index.includes('platform-integration.zh-CN.md'))
})

test('v1.1 platform control-plane contracts: unified event, capability matrix, observability, provenance & SBOM', (t) => {
  const { project, run } = makeTemp(t)
  jsonOf(run(CLI, ['init', '--scope', 'project', '--preset', 'balanced', '--json']), 'init balanced')

  const status = jsonOf(run(CLI, ['status', '--scope', 'project', '--json']), 'status v1.1')
  assert.equal(status.observability?.schema, 'nebis-health/v1')
  assert.equal(typeof status.securityControlPlane?.preset, 'string')
  assert.equal(typeof status.securityControlPlane?.enforcementTier, 'string')
  assert.ok(Array.isArray(status.lifecycle?.coreWorkflow))

  const doctor = jsonOf(run(CLI, ['doctor', '--json']), 'doctor v1.1')
  assert.equal(doctor.observability?.schema, 'nebis-health/v1')
  assert.equal(doctor.observability.overallHealth, status.observability.overallHealth)
  assert.ok(Array.isArray(doctor.adapters) && doctor.adapters.length >= 7)
  for (const row of doctor.adapters) {
    assert.ok(row.capabilityMatrix && Array.isArray(row.capabilityMatrix.supportedHooks), `adapter ${row.id} missing capabilityMatrix`)
    assert.ok(Array.isArray(row.degradation), `adapter ${row.id} missing degradation`)
  }

  const report = jsonOf(run(CLI, ['report', '--scope', 'project', '--skill-admissions', '--provenance', '--json']), 'report provenance')
  assert.equal(report.observability?.schema, 'nebis-health/v1')
  assert.equal(report.observability.overallHealth, status.observability.overallHealth)
  assert.equal(report.provenance?.format, 'nebis-admission-provenance/v1')
  assert.equal(report.provenance?._type, 'https://in-toto.io/Statement/v1')

  const sbom = jsonOf(run(CLI, ['report', '--scope', 'project', '--skill-admissions', '--sbom', '--json']), 'report sbom')
  assert.equal(sbom.sbom?.bomFormat, 'CycloneDX')
  assert.equal(sbom.sbom?.specVersion, '1.6')
})
