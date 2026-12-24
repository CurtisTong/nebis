import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import { translateHook } from '../src/hook.mjs'
import { fingerprintsFor } from '../src/observations.mjs'
import { parseImportInput } from '../src/import.mjs'
import { callMcpTool, handleMcpMessage } from '../src/mcp.mjs'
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
  delete env.NEBIS_REMOTE_DIR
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

test('T2 gate defaults to before-after and blocks when SKILL_VERIFICATION=replay is set', () => {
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

  // Default (before-after) passes without replay run when beforeAfter is valid
  const defaultRisk = classify(proposal, {})
  assert.ok(!defaultRisk.escalate.includes('replay-missing'))
  assert.ok(!defaultRisk.escalate.includes('before-after-missing'))
  const gate = passesGate(proposal, {}, null)
  assert.equal(gate.pass, true)
  assert.equal(gate.reason, 'before-after-reviewed')

  // Opt-in strict replay still blocks without a replay run
  const replayCfg = { SKILL_VERIFICATION: 'replay' }
  const replayRisk = classify(proposal, replayCfg)
  assert.ok(replayRisk.escalate.includes('replay-missing'))
  assert.equal(passesGate(proposal, replayCfg, null).pass, false)

  // Missing beforeAfter under default fails with before-after-missing
  const missing = { ...proposal, beforeAfter: undefined }
  assert.ok(classify(missing, {}).escalate.includes('before-after-missing'))
  assert.equal(passesGate(missing, {}, null).reason, 'before-after-missing')

  // Config check validates SKILL_VERIFICATION
  assert.equal(checkConfigValues({ SKILL_VERIFICATION: 'before-after' }).length, 0)
  assert.equal(checkConfigValues({ SKILL_VERIFICATION: 'replay' }).length, 0)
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
    assert.equal(savedPayload.source, 'human')
    assert.equal(savedPayload.written.queue, 1)
    assert.equal(savedPayload.written.proposals.length, 1)
    assert.equal(fs.readdirSync(path.join(project, '.nebis', 'proposals', 'pending')).length, 1)
    // Never auto-merged into skills/
    assert.equal(fs.readdirSync(path.join(project, '.nebis', 'skills')).length, 0)

    // Human-imported T2 playbook can be accepted without --force
    const id = savedPayload.written.proposals[0]
    const acc = runCli(['proposal', 'accept', id, '--scope', 'project', '--json'], { cwd: project, env })
    assert.equal(acc.status, 0, acc.stderr)
    assert.equal(JSON.parse(acc.stdout).applied, true)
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
    assert.equal(cap.source, 'agent')
    assert.equal(cap.written.proposals.length, 1)

    const list = JSON.parse(lines[3].result.content[0].text)
    assert.equal(lines[3].result.isError, false)
    assert.equal(list.pendingCount, 1)

    assert.equal(lines[4].result.isError, false)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('nebis add records, accepts, and exports in one step and proposal accept refreshes nebis-memory', () => {
  const { root, project, env } = makeTempEnv()
  try {
    // 1. Direct memory add auto-inits and generates nebis-memory without --force
    const addMem = runCli(['add', '--scope', 'project', '--json', '先跑局部测试再决定是否全量'], { cwd: project, env })
    assert.equal(addMem.status, 0, addMem.stderr)
    const memData = JSON.parse(addMem.stdout)
    assert.equal(memData.applied, true)
    assert.equal(memData.forced, false)
    assert.equal(memData.exported, true)
    assert.match(memData.id, /^p-\d{8}-\d{3}$/)
    const memSkillPath = path.join(project, '.nebis', 'skills', 'nebis-memory', 'SKILL.md')
    assert.ok(fs.readFileSync(memSkillPath, 'utf8').includes('先跑局部测试再决定是否全量'))

    // 2. --draft writes pending without accepting; single proposal accept refreshes nebis-memory automatically
    const addDraft = runCli(['add', '--scope', 'project', '--draft', '--json', '提交前检查版本号一致'], { cwd: project, env })
    assert.equal(addDraft.status, 0, addDraft.stderr)
    const draftData = JSON.parse(addDraft.stdout)
    assert.equal(draftData.draft, true)
    assert.equal(draftData.applied, false)

    const acc = runCli(['proposal', 'accept', draftData.id, '--scope', 'project', '--json'], { cwd: project, env })
    assert.equal(acc.status, 0, acc.stderr)
    const accData = JSON.parse(acc.stdout)
    assert.equal(accData.applied, true)
    assert.equal(accData.memoryRefreshed?.written, true)
    assert.ok(fs.readFileSync(memSkillPath, 'utf8').includes('提交前检查版本号一致'))

    // 3. Skill add with --before/--after passes cleanly without --force
    const bodyFile = path.join(root, 'checklist.md')
    fs.writeFileSync(bodyFile, '# release\n\n1. Run tests\n2. Tag\n')
    const addSkill = runCli(
      ['add', '--scope', 'project', '--skill', 'release-check', '--file', bodyFile, '--before', 'Forgot tag', '--after', '1. Run tests\n2. Tag', '--json', '发布前检查'],
      { cwd: project, env },
    )
    assert.equal(addSkill.status, 0, addSkill.stderr)
    const skillData = JSON.parse(addSkill.stdout)
    assert.equal(skillData.applied, true)
    assert.equal(skillData.forced, false)
    assert.ok(fs.existsSync(path.join(project, '.nebis', 'skills', 'release-check', 'SKILL.md')))
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('translateHook appends short redacted snippets to error and correction refs', () => {
  const { root } = makeTempEnv()
  try {
    const transcript = path.join(root, 'claude.jsonl')
    fs.writeFileSync(transcript, [
      JSON.stringify({ type: 'user', message: { role: 'user', content: 'run tests' } }),
      JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'npm test' } }] } }),
      JSON.stringify({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', is_error: true, content: 'Error in /Users/example/app: failed with sk-secret123456' }] } }),
      JSON.stringify({ type: 'user', message: { role: 'user', content: '不对，请先跑局部测试' } }),
    ].join('\n') + '\n')
    const rec = translateHook({ session_id: 's-hook-1', transcript_path: transcript, cwd: root }, { tool: 'claude-code', cwd: root })
    const s1 = rec.signals.find((s) => s.type === 'S1')
    const s2 = rec.signals.find((s) => s.type === 'S2')
    assert.ok(s1.refs[0].startsWith('line:3: Bash: Error in ~/app:'), s1.refs[0])
    assert.ok(!s1.refs[0].includes('sk-secret123456'), s1.refs[0])
    assert.ok(!s1.refs[0].includes('/Users/example'), s1.refs[0])
    assert.ok(s2.refs[0].includes('line:4: 不对，请先跑局部测试'), s2.refs[0])
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('memory applicability fields (when/notWhen/tags/validUntil) flow through add, recall, export, mcp, and ui', () => {
  const { root, project, env } = makeTempEnv()
  try {
    assert.equal(runCli(['init', '--scope', 'project', '--json'], { cwd: project, env }).status, 0)

    // 1. nebis add with --when, --not-when, --tags, --valid-until
    const addRes = runCli(
      [
        'add', '--scope', 'project', '--json',
        '--when', 'Java 8 Maven 多模块构建',
        '--not-when', 'Gradle 或单模块项目',
        '--tags', 'java,maven',
        '--valid-until', '2099-12-31',
        '统一在父 POM 的 dependencyManagement 锁定版本',
      ],
      { cwd: project, env },
    )
    assert.equal(addRes.status, 0, addRes.stderr)
    const addData = JSON.parse(addRes.stdout)
    assert.equal(addData.applied, true)

    // 2. Skill add rejects memory-only applicability flags
    const badSkill = runCli(
      ['add', '--scope', 'project', '--skill', 'bad-skill', '--when', 'Java 8', 'rule'],
      { cwd: project, env },
    )
    assert.notEqual(badSkill.status, 0)

    // 3. Exported nebis-memory carries (when: ...) and (not: ...)
    const memSkill = fs.readFileSync(path.join(project, '.nebis', 'skills', 'nebis-memory', 'SKILL.md'), 'utf8')
    assert.ok(memSkill.includes('(when: Java 8 Maven 多模块构建)'), memSkill)
    assert.ok(memSkill.includes('(not: Gradle 或单模块项目)'), memSkill)

    // 4. Recall matches `when` positively and returns both `when` and `notWhen`,
    //    while NOT boosting a query that only mentions `notWhen`.
    const recallHit = runCli(['recall', '--scope', 'project', '--json', 'Java 8'], { cwd: project, env })
    assert.equal(recallHit.status, 0, recallHit.stderr)
    const hitData = JSON.parse(recallHit.stdout)
    assert.equal(hitData.hits.length, 1)
    assert.equal(hitData.hits[0].when, 'Java 8 Maven 多模块构建')
    assert.equal(hitData.hits[0].notWhen, 'Gradle 或单模块项目')

    const recallNotWhen = runCli(['recall', '--scope', 'project', '--json', 'Gradle'], { cwd: project, env })
    assert.equal(recallNotWhen.status, 0, recallNotWhen.stderr)
    assert.equal(JSON.parse(recallNotWhen.stdout).hits.length, 0)

    // 5. UI JSON exposes when/notWhen/tags/validUntil and includes bounds in copyPrompt
    const uiRes = runCli(['ui', '--scope', 'project', '--json', '--locale', 'zh'], { cwd: project, env })
    assert.equal(uiRes.status, 0, uiRes.stderr)
    const uiAsset = JSON.parse(uiRes.stdout).assets.find((a) => a.body.includes('dependencyManagement'))
    assert.ok(uiAsset)
    assert.equal(uiAsset.when, 'Java 8 Maven 多模块构建')
    assert.equal(uiAsset.notWhen, 'Gradle 或单模块项目')
    assert.deepEqual(uiAsset.tags, ['java', 'maven'])
    assert.equal(uiAsset.validUntil, '2099-12-31')
    assert.ok(uiAsset.copyPrompt.includes('适用场景：Java 8 Maven 多模块构建'))
    assert.ok(uiAsset.copyPrompt.includes('不适用：Gradle 或单模块项目'))

    // 6. MCP capture passes when/notWhen/tags/validUntil into pending proposal
    const mcpRes = callMcpTool(
      'capture',
      {
        claim: '接口返回金额统一用字符串表示分',
        when: '支付与交易接口',
        notWhen: '内部统计报表',
        tags: ['payment', 'api'],
        validUntil: '2099-06-30',
        scope: 'project',
        write: true,
      },
      {
        cwd: project,
        runCli: (args, opts) => runCli(args, { ...opts, env }),
      },
    )
    assert.equal(mcpRes.isError, false, JSON.stringify(mcpRes.payload))
    const pid = mcpRes.payload.written.proposals[0]
    const pending = JSON.parse(fs.readFileSync(path.join(project, '.nebis', 'proposals', 'pending', `${pid}.json`), 'utf8'))
    assert.equal(pending.when, '支付与交易接口')
    assert.equal(pending.notWhen, '内部统计报表')
    assert.deepEqual(pending.tags, ['payment', 'api'])
    assert.equal(pending.validUntil, '2099-06-30')
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('a quiet observed session cannot vouch for an S1/S2 it never produced', () => {
  const { root, project, env } = makeTempEnv()
  try {
    assert.equal(runCli(['init', '--scope', 'project', '--json'], { cwd: project, env }).status, 0)
    const recorded = runCli(['record', '--json', '--source', 'plugin'], {
      cwd: project,
      env,
      input: JSON.stringify({ tool: 'claude-code', session: 'quiet-session', outcome: 'success' }),
    })
    assert.equal(recorded.status, 0, recorded.stderr)
    const proposal = {
      id: 'p-20261222-901',
      scope: 'memory',
      action: 'add',
      target: 'memory.jsonl',
      confidence: 'high',
      claim: 'A quiet session supposedly produced this.',
      evidence: [{ session: 'quiet-session', step: 1, signal: 'S1' }],
    }
    const file = path.join(project, 'quiet.json')
    fs.writeFileSync(file, JSON.stringify(proposal))
    const proposed = runCli(['propose', '--file', file], { cwd: project, env })
    assert.equal(proposed.status, 0, proposed.stderr)
    const pending = JSON.parse(runCli(['proposal', 'list', '--json'], { cwd: project, env }).stdout)
      .pending.find((row) => row.id === proposal.id)
    assert.ok(pending)
    assert.ok(pending.escalate.includes('evidence-signal-unobserved(quiet-session:S1)'), JSON.stringify(pending.escalate))
    assert.equal(pending.risk, 'high')
    const accepted = runCli(['proposal', 'accept', proposal.id], { cwd: project, env })
    assert.equal(accepted.status, 3, accepted.stderr)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('the same failure on another transcript line has the same fingerprint', () => {
  const line = (text) => JSON.stringify(text)
  const transcript = (filler) => [
    ...Array.from({ length: filler }, () => line({ type: 'summary', summary: 'ignored' })),
    line({ type: 'user', message: { role: 'user', content: 'run tests' } }),
    line({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'npm test' } }] } }),
    line({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', is_error: true, content: 'Error: ENOENT missing file' }] } }),
    line({ type: 'user', message: { role: 'user', content: '不对，请先跑局部测试' } }),
  ].join('\n') + '\n'
  const dirs = []
  const hook = (filler) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nebis-fp-'))
    dirs.push(dir)
    const file = path.join(dir, 'transcript.jsonl')
    fs.writeFileSync(file, transcript(filler))
    return translateHook({ session_id: 'fp-session', transcript_path: file, cwd: os.tmpdir() }, { tool: 'claude-code', cwd: os.tmpdir() })
  }
  try {
    const a = hook(0)
    const b = hook(3)
    assert.ok(a.signals.length > 0)
    const left = fingerprintsFor(a, 'origin').map((entry) => entry.hash).sort()
    const right = fingerprintsFor(b, 'origin').map((entry) => entry.hash).sort()
    assert.ok(left.length > 0)
    assert.deepEqual(left, right)
  } finally {
    for (const dir of dirs) fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('hook refs redact URL userinfo, key assignments, JWTs and Windows home paths', () => {
  const cases = [
    ['https://alice:hunter2@example.test/private', 'hunter2'],
    ['OPENAI_API_KEY=supersecret123', 'supersecret123'],
    ['eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abcdefghijklmnopqrstuv', 'eyJhbGci'],
    ['C:\\Users\\alice\\secret.txt', 'alice'],
  ]
  for (const [secret, forbidden] of cases) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nebis-redact-'))
    const file = path.join(dir, 'transcript.jsonl')
    fs.writeFileSync(file, [
      JSON.stringify({ type: 'user', message: { role: 'user', content: 'run tests' } }),
      JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'npm test' } }] } }),
      JSON.stringify({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', is_error: true, content: secret }] } }),
    ].join('\n') + '\n')
    const rec = translateHook({ session_id: 'redact-session', transcript_path: file, cwd: os.tmpdir() }, { tool: 'claude-code', cwd: os.tmpdir() })
    const ref = rec.signals.find((signal) => signal.type === 'S1').refs[0]
    assert.ok(!ref.includes(forbidden), ref)
    assert.ok(ref.includes('[redacted]') || ref.includes('~'), ref)
    fs.rmSync(dir, { recursive: true, force: true })
  }
})
