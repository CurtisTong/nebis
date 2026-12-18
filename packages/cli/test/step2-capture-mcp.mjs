import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import { parseImportInput } from '../src/import.mjs'
import { handleMcpMessage } from '../src/mcp.mjs'
import { checkConfigValues, classify, passesGate } from '../src/risk.mjs'
import { ValidationError, assertProposalShape, hasValidBeforeAfter } from '../src/validate.mjs'

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..')
const BIN = path.join(REPO, 'packages', 'cli', 'bin', 'nebis.mjs')
const MCP_BIN = path.join(REPO, 'packages', 'cli', 'bin', 'nebis-mcp.mjs')

function makeTempEnv() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nebis-step2-'))
  const home = path.join(root, 'home')
  const project = path.join(root, 'project')
  fs.mkdirSync(home, { recursive: true })
  fs.mkdirSync(project, { recursive: true })
  const env = { ...process.env, HOME: home, USERPROFILE: home }
  delete env.NEBIS_TEAM_DIR
  delete env.DSH_PROFILE_DIR
  return { root, home, project, env }
}

function runCli(args, { cwd, env, input } = {}) {
  return spawnSync(process.execPath, [BIN, ...args], { cwd, env, input, encoding: 'utf8' })
}

test('T2 before-after validation rejects identical/empty pairs and accepts distinct pairs', () => {
  const base = {
    id: 'p-20261218-001',
    scope: 'skill',
    action: 'add',
    target: 'weekly-update',
    claim: 'Lead weekly updates with blockers.',
    patch: { before: null, after: '---\nname: weekly-update\ndescription: weekly\n---\nBody\n' },
    evidence: [{ session: 's-1', step: 1, signal: 'S2' }],
    verification: 'before-after',
  }

  assert.equal(hasValidBeforeAfter({ ...base, beforeAfter: { before: 'old', after: 'new' } }), true)
  assert.equal(hasValidBeforeAfter({ ...base, beforeAfter: { before: 'same', after: 'same' } }), false)

  assert.throws(
    () => assertProposalShape({ ...base, beforeAfter: { before: 'same', after: 'same' } }),
    ValidationError,
  )
  assert.throws(
    () => assertProposalShape({ ...base, verification: 'bogus' }),
    ValidationError,
  )
  assert.doesNotThrow(() =>
    assertProposalShape({ ...base, beforeAfter: { before: 'vague update', after: '1. Blocker: X' } }),
  )
})

test('T2 gate requires opt-in SKILL_VERIFICATION=before-after and stays replay by default', () => {
  const proposal = {
    id: 'p-20261218-002',
    scope: 'skill',
    action: 'add',
    target: 'weekly-update',
    confidence: 'high',
    claim: 'Lead weekly updates with blockers.',
    patch: { before: null, after: '---\nname: weekly-update\ndescription: weekly\n---\nBody\n' },
    evidence: [{ session: 's-1', step: 1, signal: 'S2' }],
    verification: 'before-after',
    beforeAfter: { before: 'Had many meetings.', after: '1. Blocker: legal copy pending.' },
  }

  // Default (replay) still blocks without a replay run
  const defaultRisk = classify(proposal, {})
  assert.ok(defaultRisk.escalate.includes('replay-missing'))
  assert.equal(passesGate(proposal, {}, null).pass, false)

  // Opt-in before-after passes without replay run
  const t2Cfg = { SKILL_VERIFICATION: 'before-after' }
  const t2Risk = classify(proposal, t2Cfg)
  assert.ok(!t2Risk.escalate.includes('replay-missing'))
  assert.ok(!t2Risk.escalate.includes('before-after-missing'))
  const gate = passesGate(proposal, t2Cfg, null)
  assert.equal(gate.pass, true)
  assert.equal(gate.reason, 'before-after-reviewed')

  // Missing beforeAfter under opt-in fails with before-after-missing
  const missing = { ...proposal, beforeAfter: undefined }
  assert.ok(classify(missing, t2Cfg).escalate.includes('before-after-missing'))
  assert.equal(passesGate(missing, t2Cfg, null).reason, 'before-after-missing')

  // Config check validates SKILL_VERIFICATION
  assert.equal(checkConfigValues({ SKILL_VERIFICATION: 'before-after' }).length, 0)
  assert.equal(checkConfigValues({ SKILL_VERIFICATION: 'invalid' }).length, 1)
})

test('parseImportInput supports JSON, JSONL, role-prefixed chat Markdown, and paragraphs', () => {
  const j = parseImportInput(JSON.stringify({ claim: 'Rule A', tool: 'workbuddy' }))
  assert.equal(j.format, 'json')
  assert.equal(j.items.length, 1)
  assert.equal(j.items[0].tool, 'workbuddy')

  const jl = parseImportInput('{"claim":"One"}\n{"claim":"Two"}\n')
  assert.equal(jl.format, 'jsonl')
  assert.equal(jl.items.length, 2)

  const chat = parseImportInput('用户: 不要使用内部缩写\n助手: 好的\n我: 报价必须注明含税')
  assert.equal(chat.format, 'text')
  assert.equal(chat.items.length, 2)
  assert.equal(chat.items[0].claim, '不要使用内部缩写')
  assert.equal(chat.items[1].claim, '报价必须注明含税')
})

test('nebis import previews by default, writes queue + pending draft with --draft --write, and never auto-merges', () => {
  const { root, project, env } = makeTempEnv()
  try {
    runCli(['init', '--scope', 'project'], { cwd: project, env })
    const input = JSON.stringify({
      scope: 'skill',
      kind: 'playbook',
      title: '周报模板',
      claim: '周报先写阻塞项再写完成项',
      body: '1. 阻塞项\n2. 核心进展\n3. 下周计划',
      tool: 'workbuddy',
      beforeAfter: { before: '本周开了会', after: '1. 阻塞：法务待确认' },
    })

    // Dry-run
    const dry = runCli(['import', '--scope', 'project', '--draft', '--json'], { cwd: project, env, input })
    assert.equal(dry.status, 0, dry.stderr)
    const dryPayload = JSON.parse(dry.stdout)
    assert.equal(dryPayload.write, false)
    assert.equal(dryPayload.count, 1)
    assert.equal(dryPayload.written, null)
    assert.equal(dryPayload.items[0].verification, 'before-after')
    assert.match(dryPayload.items[0].proposalId, /^p-\d{8}-\d{3}$/)
    assert.equal(fs.readdirSync(path.join(project, '.nebis', 'proposals', 'pending')).length, 0)

    // Write
    const saved = runCli(['import', '--scope', 'project', '--draft', '--write', '--json'], { cwd: project, env, input })
    assert.equal(saved.status, 0, saved.stderr)
    const savedPayload = JSON.parse(saved.stdout)
    assert.equal(savedPayload.written.queue, 1)
    assert.equal(savedPayload.written.proposals.length, 1)
    assert.equal(fs.readdirSync(path.join(project, '.nebis', 'proposals', 'pending')).length, 1)
    // Never auto-merged into skills/
    assert.equal(fs.readdirSync(path.join(project, '.nebis', 'skills')).length, 0)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('MCP stdio server handles initialize, tools/list, capture, list_assets, and recall end-to-end', () => {
  const { root, project, env } = makeTempEnv()
  try {
    runCli(['init', '--scope', 'project'], { cwd: project, env })

    const initResp = handleMcpMessage({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05' } })
    assert.equal(initResp.result.serverInfo.name, 'nebis')
    assert.equal(handleMcpMessage({ jsonrpc: '2.0', method: 'notifications/initialized' }), null)

    const requests = [
      { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05' } },
      { jsonrpc: '2.0', id: 2, method: 'tools/list' },
      { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'capture', arguments: { claim: '对外报价必须写明含税与有效期', tool: 'workbuddy', write: true, scope: 'project' } } },
      { jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'list_assets', arguments: { scope: 'project', locale: 'zh' } } },
      { jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'recall', arguments: { query: '报价', scope: 'project' } } },
    ].map((r) => JSON.stringify(r)).join('\n') + '\n'

    const res = spawnSync(process.execPath, [MCP_BIN], { cwd: project, env, input: requests, encoding: 'utf8' })
    assert.equal(res.status, 0, res.stderr)
    const lines = res.stdout.trim().split('\n').map((l) => JSON.parse(l))
    assert.equal(lines.length, 5)

    const tools = lines[1].result.tools.map((t) => t.name)
    assert.deepEqual(tools, ['recall', 'capture', 'list_assets'])

    const cap = JSON.parse(lines[2].result.content[0].text)
    assert.equal(lines[2].result.isError, false)
    assert.equal(cap.written.proposals.length, 1)

    const list = JSON.parse(lines[3].result.content[0].text)
    assert.equal(lines[3].result.isError, false)
    assert.equal(list.pendingCount, 1)

    assert.equal(lines[4].result.isError, false)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})
