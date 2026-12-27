/**
 * P0-03: recovery manual anchors and isolated regression coverage for key failure paths.
 */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import { defectDiagnosis } from '../src/doctor-diagnosis.mjs'
import { beginStoreTx, layout } from '../src/store.mjs'

const ROOT = path.resolve(fileURLToPath(new URL('../../..', import.meta.url)))
const BIN = path.join(ROOT, 'packages/cli/bin/nebis.mjs')
const GUIDE_REL = 'docs/guides/recovery.zh-CN.md'
const GUIDE_FILE = path.join(ROOT, GUIDE_REL)
const NODE_BIN = path.dirname(process.execPath)
const guideText = fs.readFileSync(GUIDE_FILE, 'utf8')
const anchors = new Set([...guideText.matchAll(/<a id="([^"]+)"><\/a>/g)].map((match) => match[1]))

function assertGuide(diagnosis, anchor) {
  assert.equal(diagnosis.guide, `${GUIDE_REL}#${anchor}`, JSON.stringify(diagnosis))
  assert.ok(anchors.has(anchor), `missing guide anchor: ${anchor}`)
}

function commandArgs(command) {
  const tokens = command.match(/'[^']*'|"[^"]*"|\S+/g) ?? []
  assert.equal(tokens[0], 'nebis', `nextCommand should start with nebis: ${command}`)
  return tokens.slice(1).map((token) => {
    const inline = token.match(/^(--[^=]+)="([^"]*)"$/)
    if (inline) return `${inline[1]}=${inline[2]}`
    return token.startsWith("'") || token.startsWith('"') ? token.slice(1, -1) : token
  })
}

function makeFixture(t, { withNebis = true } = {}) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'nebis-recovery-matrix-')))
  const home = path.join(root, 'home')
  const project = path.join(root, 'project')
  const bin = path.join(root, 'bin')
  fs.mkdirSync(home, { recursive: true })
  fs.mkdirSync(path.join(project, '.git'), { recursive: true })
  fs.mkdirSync(bin, { recursive: true })
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const wrapper = path.join(bin, process.platform === 'win32' ? 'nebis.cmd' : 'nebis')
  const writeWrapper = () => fs.writeFileSync(
    wrapper,
    process.platform === 'win32'
      ? `@"${process.execPath}" "${BIN}" %*\r\n`
      : `#!/bin/sh\nexec "${process.execPath}" "${BIN}" "$@"\n`,
    { mode: 0o755 },
  )
  if (withNebis) writeWrapper()
  const envFor = (extraPath = [bin]) => {
    const env = {
      ...process.env,
      HOME: home,
      USERPROFILE: home,
      PATH: [...extraPath, NODE_BIN, '/usr/bin', '/bin'].join(path.delimiter),
    }
    for (const key of Object.keys(env)) if (/^NEBIS_/.test(key)) delete env[key]
    for (const key of ['DSH_PROFILE_DIR', 'NEBIS_TEAM_DIR', 'NEBIS_REMOTE_DIR', 'NEBIS_REMOTE_PROVIDER']) delete env[key]
    return env
  }
  let env = envFor()
  const run = (args, opts = {}) =>
    spawnSync(process.execPath, [BIN, ...args], {
      cwd: opts.cwd ?? project,
      env: { ...env, ...(opts.env ?? {}) },
      encoding: 'utf8',
      input: opts.input,
      timeout: 30000,
    })
  const init = run(['init', '--scope', 'project', '--json'])
  assert.equal(init.status, 0, init.stderr)
  return {
    root, home, project, bin, wrapper, ledger: layout('project', { cwd: project, home }).ledger,
    run, writeWrapper,
    get env() { return env },
    setEnv(next) { env = next },
    envFor,
  }
}

function doctor(fx, args = []) {
  const result = fx.run(['doctor', '--json', ...args])
  assert.equal(result.status, 0, result.stderr)
  return JSON.parse(result.stdout)
}

function runNext(fx, diagnosis) {
  assert.ok(diagnosis.nextCommand, `missing nextCommand for ${diagnosis.code}`)
  const result = fx.run(commandArgs(diagnosis.nextCommand))
  assert.equal(result.status, diagnosis.expectedExitCode, result.stderr || result.stdout)
  return result
}

test('P0-03: recovery manual anchors cover required fields and diagnosis links', () => {
  const required = [
    'doctor-diagnostics', 'install-failed', 'hook-not-triggered', 'present-but-unconfigured',
    'mcp-config-invalid', 'export-exit-3', 'transaction-pending', 'ledger-torn',
    'ledger-chain', 'memory-corrupted', 'permission-lock', 'unusable-skill',
  ]
  for (const anchor of required) assert.ok(anchors.has(anchor), `missing anchor ${anchor}`)
  const sections = guideText.split('<a id="').slice(1)
  const byAnchor = Object.fromEntries(sections.map((chunk) => [chunk.slice(0, chunk.indexOf('"')), chunk]))
  for (const anchor of required.filter((item) => item !== 'doctor-diagnostics')) {
    const section = byAnchor[anchor]
    for (const field of ['症状', '原因', '影响', '恢复步骤', '验证命令']) {
      assert.ok(section.includes(field), `${anchor} is missing ${field}`)
    }
  }
  for (const [key, anchor] of [
    ['teamKnowledge', 'export-exit-3'],
    ['unusableSkills', 'unusable-skill'],
    ['unreadableMemory', 'memory-corrupted'],
    ['mergeConflicts', 'memory-corrupted'],
    ['droppedTurns', 'permission-lock'],
  ]) {
    assertGuide(defectDiagnosis(key, {}, 0), anchor)
  }
})

test('P0-03: install/PATH failure link, recovery and verification in an isolated home', (t) => {
  const fx = makeFixture(t, { withNebis: false })
  let report = doctor(fx)
  assertGuide(report.kernel.diagnosis, 'install-failed')
  assertGuide(report.defects.kernelNotOnPath[0].diagnosis, 'install-failed')
  assertGuide(report.diagnostics.find((item) => item.code === 'not-on-path'), 'install-failed')
  const text = fx.run(['doctor']).stdout
  assert.match(text, /guide: docs\/guides\/recovery\.zh-CN\.md#install-failed/)
  const zh = fx.run(['doctor', '--locale', 'zh']).stdout
  assert.match(zh, /手册：docs\/guides\/recovery\.zh-CN\.md#install-failed/)
  assert.equal(report.kernel.diagnosis.nextCommand, 'npm i -g @nebis/cli')
  assert.equal(report.kernel.diagnosis.expectedExitCode, 0)

  // Recovery: put nebis on PATH and verify --version plus doctor.
  fx.writeWrapper()
  fx.setEnv(fx.envFor())
  assert.equal(fx.run(['--version']).status, 0)
  report = doctor(fx)
  assert.ok(report.kernel.onPath)
  assert.equal(report.defects.kernelNotOnPath.length, 0)
  assert.equal(report.kernel.diagnosis.code, 'kernel-on-path')
})

test('P0-03: hook not triggered recovery moves present-but-unconfigured to live in an isolated home', (t) => {
  const fx = makeFixture(t)
  const settings = path.join(fx.project, '.claude', 'settings.json')
  fs.mkdirSync(path.dirname(settings), { recursive: true })
  fs.writeFileSync(settings, '{}')
  let report = doctor(fx)
  let row = report.adapters.find((item) => item.id === 'claude-code')
  assert.equal(row.verdict, 'present-but-unconfigured')
  assertGuide(row.diagnosis, 'present-but-unconfigured')
  assert.match(fx.run(['doctor']).stdout, /guide: docs\/guides\/recovery\.zh-CN\.md#present-but-unconfigured/)
  runNext(fx, row.diagnosis)

  report = doctor(fx)
  row = report.adapters.find((item) => item.id === 'claude-code')
  assert.equal(row.verdict, 'configured-never-triggered')
  assertGuide(row.diagnosis, 'hook-not-triggered')
  assert.match(fx.run(['doctor']).stdout, /guide: docs\/guides\/recovery\.zh-CN\.md#hook-not-triggered/)
  runNext(fx, row.diagnosis)

  const recorded = fx.run(['record', '--json', '--source', 'plugin'], {
    input: JSON.stringify({
      tool: 'claude-code', session: 'recovery-live', outcome: 'failed',
      signals: [{ type: 'S1', name: 'example', count: 1 }],
    }),
  })
  assert.equal(recorded.status, 0, recorded.stderr)
  report = doctor(fx)
  assert.equal(report.adapters.find((item) => item.id === 'claude-code').verdict, 'live')
})

test('P0-03: MCP invalid config recovers by repair then managed apply, clearing defects', (t) => {
  const fx = makeFixture(t)
  const mcpFile = path.join(fx.home, '.workbuddy', 'mcp.json')
  fs.mkdirSync(path.dirname(mcpFile), { recursive: true })
  fs.writeFileSync(mcpFile, '{broken')
  let report = doctor(fx)
  assert.equal(report.adapters.find((item) => item.id === 'workbuddy').verdict, 'mcp-config-invalid')
  assertGuide(report.defects.mcpConfigInvalid[0].diagnosis, 'mcp-config-invalid')
  assert.equal(report.defects.mcpConfigInvalid[0].diagnosis.nextCommand, null)
  assert.match(fx.run(['doctor']).stdout, /guide: docs\/guides\/recovery\.zh-CN\.md#mcp-config-invalid/)

  // Manual JSON repair to a recognised nebis entry with a stale path, then managed re-apply.
  fs.writeFileSync(
    mcpFile,
    JSON.stringify({ mcpServers: { nebis: { command: path.join(fx.root, 'nebis'), args: ['mcp'] } } }),
  )
  report = doctor(fx)
  const diagnosis = report.defects.mcpConfigInvalid[0].diagnosis
  assert.equal(diagnosis.nextCommand, 'nebis adapters --apply --tool workbuddy --scope user --write')
  runNext(fx, diagnosis)
  report = doctor(fx)
  assert.equal(report.defects.mcpConfigInvalid.length, 0)
  assert.equal(report.adapters.find((item) => item.id === 'workbuddy').status, 'configured')
})

test('P0-03: export exit code 3 identifies admission refusal and succeeds after team fix', (t) => {
  const fx = makeFixture(t)
  const team = path.join(fx.root, 'team')
  fs.mkdirSync(path.join(team, 'assets'), { recursive: true })
  fs.mkdirSync(path.join(team, 'skills', 'extra'), { recursive: true })
  fs.writeFileSync(path.join(team, 'assets', 'index.json'), JSON.stringify({ pages: {} }))
  const manifest = {
    schema: 1, id: 'team-recovery', name: 'Recovery Team', version: '1.0.0',
    policy: { skills: { allowedSkills: [] } },
    skills: {},
  }
  fs.writeFileSync(path.join(team, 'nebis-team.json'), JSON.stringify(manifest, null, 2) + '\n')
  fs.writeFileSync(
    path.join(team, 'skills', 'extra', 'SKILL.md'),
    '---\nname: extra\ndescription: extra workflow\n---\nFollow the recovery workflow.\n',
  )
  const env = { ...fx.env, NEBIS_TEAM_DIR: team }
  const validateBefore = fx.run(['remote', 'team', 'validate', '--dir', team, '--json'], { env })
  assert.equal(validateBefore.status, 1, validateBefore.stderr)
  const refused = fx.run(['export', '--scope', 'project', '--tool', 'agents', '--write', '--json'], { env })
  assert.equal(refused.status, 3, refused.stderr)
  const refusedPayload = JSON.parse(refused.stdout)
  assert.match(refusedPayload.error, /skill admission refused/)
  assert.equal(refusedPayload.errorCode, 'ERR_SKILL_ADMISSION')
  assert.ok(!fs.existsSync(path.join(fx.project, '.agents', 'skills', 'extra')))
  const ledger = fs.readFileSync(fx.ledger, 'utf8').trim().split('\n').map((line) => JSON.parse(line))
  const admission = ledger.filter((row) => row.event === 'skill:admission').at(-1)
  assert.equal(admission.ok, false)

  // Fix the team policy and verify both validate and export succeed.
  manifest.policy.skills.allowedSkills = ['extra']
  fs.writeFileSync(path.join(team, 'nebis-team.json'), JSON.stringify(manifest, null, 2) + '\n')
  assert.equal(fx.run(['remote', 'team', 'validate', '--dir', team, '--json'], { env }).status, 0)
  const exported = fx.run(['export', '--scope', 'project', '--tool', 'agents', '--write', '--json'], { env })
  assert.equal(exported.status, 0, exported.stderr || exported.stdout)
  assert.ok(fs.existsSync(path.join(fx.project, '.agents', 'skills', 'extra')))
})

test('P0-03: pending transaction recovery and torn ledger repair work in isolated homes', (t) => {
  const txFx = makeFixture(t)
  const tx = beginStoreTx(
    'project',
    { op: 'proposal.accept', proposalId: 'p-20261227-002', proposalScope: 'skill', target: 'guarded', previousSkillText: null },
    { cwd: txFx.project, home: txFx.home },
  )
  let report = doctor(txFx)
  const pending = report.defects.pendingTransactions.find((item) => item.txId === tx.txId)
  assertGuide(pending.diagnosis, 'transaction-pending')
  assert.match(txFx.run(['doctor']).stdout, /guide: docs\/guides\/recovery\.zh-CN\.md#transaction-pending/)
  runNext(txFx, pending.diagnosis)
  assert.equal(doctor(txFx).defects.pendingTransactions.length, 0)

  const ledgerFx = makeFixture(t)
  const torn = '{"ts":"2026-12-27T00:00:00.000Z","event":"cut'
  fs.appendFileSync(ledgerFx.ledger, torn)
  report = doctor(ledgerFx)
  const incomplete = report.defects.incompleteLedgers[0]
  assertGuide(incomplete.diagnosis, 'ledger-torn')
  assert.match(ledgerFx.run(['doctor']).stdout, /guide: docs\/guides\/recovery\.zh-CN\.md#ledger-torn/)
  runNext(ledgerFx, incomplete.diagnosis)
  assert.equal(doctor(ledgerFx).defects.incompleteLedgers.length, 0)
  const quarantine = path.join(path.dirname(ledgerFx.ledger), '.ledger-quarantine')
  assert.equal(fs.readdirSync(quarantine).length, 1)
  assert.equal(fs.readFileSync(path.join(quarantine, fs.readdirSync(quarantine)[0]), 'utf8'), torn)
})

test('P0-03: ledger chain failure is fail-closed, manual, and linked from doctor output', (t) => {
  const fx = makeFixture(t)
  const added = fx.run(['add', 'Always state tax on quotes.', '--json'])
  assert.equal(added.status, 0, added.stderr)
  const lines = fs.readFileSync(fx.ledger, 'utf8').split('\n').filter(Boolean)
  const first = JSON.parse(lines[0])
  first.event = 'tampered'
  lines[0] = JSON.stringify(first)
  fs.writeFileSync(fx.ledger, lines.join('\n') + '\n')
  const report = doctor(fx)
  const integrity = report.defects.ledgerIntegrity[0]
  assertGuide(integrity.diagnosis, 'ledger-chain')
  assert.equal(integrity.diagnosis.nextCommand, null)
  assert.match(fx.run(['doctor']).stdout, /guide: docs\/guides\/recovery\.zh-CN\.md#ledger-chain/)
  const reportCmd = fx.run(['report', '--skill-admissions', '--json'])
  assert.equal(reportCmd.status, 3, reportCmd.stderr)
})

test('P0-03: damaged memory and merge conflicts recover after manual repair', (t) => {
  const fx = makeFixture(t)
  const memory = path.join(fx.project, '.nebis', 'memory.jsonl')
  fs.writeFileSync(memory, JSON.stringify({ id: 'm-valid', status: 'merged', claim: 'valid', kind: 'fact' }) + '\n{broken\n')
  let report = doctor(fx)
  assert.equal(report.defects.unreadableMemory.length, 1)
  assertGuide(report.defects.unreadableMemory[0].diagnosis, 'memory-corrupted')
  assert.match(fx.run(['doctor']).stdout, /guide: docs\/guides\/recovery\.zh-CN\.md#memory-corrupted/)

  const config = path.join(fx.project, '.nebis', 'config.json')
  fs.writeFileSync(config, '<<<<<<< HEAD\n{"N_TASKS": 5}\n=======\n{"N_TASKS": 6}\n>>>>>>> branch\n')
  report = doctor(fx)
  assert.equal(report.defects.mergeConflicts.length, 1)
  assertGuide(report.defects.mergeConflicts[0].diagnosis, 'memory-corrupted')

  fs.writeFileSync(memory, JSON.stringify({ id: 'm-valid', status: 'merged', claim: 'valid', kind: 'fact' }) + '\n')
  fs.writeFileSync(config, JSON.stringify({ N_TASKS: 5 }, null, 2) + '\n')
  report = doctor(fx)
  assert.equal(report.defects.unreadableMemory.length, 0)
  assert.equal(report.defects.mergeConflicts.length, 0)
})

test('P0-03: permission errors, stale lock recovery and hook drops are diagnosed and linked', (t) => {
  const fx = makeFixture(t)
  const lock = path.join(fx.project, '.nebis', '.lock')

  // Stale lock from a dead owner is recovered automatically and audited.
  fs.writeFileSync(lock, '999999 1700000000000 dead\n')
  const recovered = fx.run(['record', '--json', '--source', 'plugin'], {
    input: JSON.stringify({
      tool: 'claude-code', session: 'stale-lock', outcome: 'failed',
      signals: [{ type: 'S1', name: 'example', count: 1 }],
    }),
  })
  assert.equal(recovered.status, 0, recovered.stderr)
  assert.ok(!fs.existsSync(lock))
  const ledger = fs.readFileSync(fx.ledger, 'utf8').trim().split('\n').map((line) => JSON.parse(line))
  assert.ok(ledger.some((row) => row.event === 'lock:stale-recovered'))

  // A live lock makes the hook skip without blocking the host and leaves a dropped-turn diagnosis.
  fs.writeFileSync(lock, `${process.pid} ${Date.now()} live\n`)
  const hook = fx.run(['hook', '--tool', 'claude-code', '--json'], {
    input: JSON.stringify({ session_id: 'busy', cwd: fx.project, hook_event_name: 'Stop' }),
  })
  assert.equal(hook.status, 0, hook.stderr)
  assert.equal(JSON.parse(hook.stdout).queued, false)
  let report = doctor(fx)
  assert.ok(report.defects.droppedTurns.length >= 1)
  assertGuide(report.defects.droppedTurns[0].diagnosis, 'permission-lock')
  const text = fx.run(['doctor']).stdout
  assert.match(text, /guide: docs\/guides\/recovery\.zh-CN\.md#permission-lock/)
  assert.match(fx.run(['doctor', '--locale', 'zh']).stdout, /手册：docs\/guides\/recovery\.zh-CN\.md#permission-lock/)
  fs.unlinkSync(lock)
  const after = fx.run(['record', '--json', '--source', 'plugin'], {
    input: JSON.stringify({
      tool: 'claude-code', session: 'after-lock', outcome: 'failed',
      signals: [{ type: 'S1', name: 'example', count: 1 }],
    }),
  })
  assert.equal(after.status, 0, after.stderr)

  // Read-only store permission error names the cause and clears after chmod (POSIX, non-root).
  if (process.platform !== 'win32' && process.getuid?.() !== 0) {
    fs.chmodSync(path.join(fx.project, '.nebis'), 0o555)
    try {
      const denied = fx.run(['record', '--json', '--source', 'plugin'], {
        input: JSON.stringify({
          tool: 'claude-code', session: 'ro', outcome: 'failed',
          signals: [{ type: 'S1', name: 'example', count: 1 }],
        }),
      })
      assert.notEqual(denied.status, 0)
      assert.match(denied.stderr + denied.stdout, /permission denied/i)
    } finally {
      fs.chmodSync(path.join(fx.project, '.nebis'), 0o755)
    }
    const writable = fx.run(['record', '--json', '--source', 'plugin'], {
      input: JSON.stringify({
        tool: 'claude-code', session: 'rw', outcome: 'failed',
        signals: [{ type: 'S1', name: 'example', count: 1 }],
      }),
    })
    assert.equal(writable.status, 0, writable.stderr)
  }
})

test('P0-03: unusable skill diagnosis links to its recovery entry and clears after repair', (t) => {
  const fx = makeFixture(t)
  const skill = path.join(fx.project, '.nebis', 'skills', 'empty')
  fs.mkdirSync(skill, { recursive: true })
  let report = doctor(fx)
  const issue = report.defects.unusableSkills.find((item) => item.name === 'empty')
  assert.equal(issue.problem, 'no-skill-md')
  assertGuide(issue.diagnosis, 'unusable-skill')
  assert.match(fx.run(['doctor']).stdout, /guide: docs\/guides\/recovery\.zh-CN\.md#unusable-skill/)
  fs.writeFileSync(path.join(skill, 'SKILL.md'), '---\nname: empty\ndescription: repaired skill\n---\nbody\n')
  report = doctor(fx)
  assert.ok(!report.defects.unusableSkills.some((item) => item.name === 'empty'))
})
