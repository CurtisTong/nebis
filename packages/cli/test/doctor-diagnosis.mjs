/**
 * P0-02: doctor diagnoses carry structured, localized, executable remediation.
 */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import { beginStoreTx, layout } from '../dist/store.js'

const BIN = fileURLToPath(new URL('../bin/nebis.mjs', import.meta.url))
const NODE_BIN = path.dirname(process.execPath)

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
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'nebis-doctor-diagnosis-')))
  const home = path.join(root, 'home')
  const project = path.join(root, 'project')
  fs.mkdirSync(home, { recursive: true })
  fs.mkdirSync(path.join(project, '.git'), { recursive: true })
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const bin = path.join(root, 'bin')
  fs.mkdirSync(bin, { recursive: true })
  if (withNebis) {
    const wrapper = path.join(bin, process.platform === 'win32' ? 'nebis.cmd' : 'nebis')
    fs.writeFileSync(
      wrapper,
      process.platform === 'win32'
        ? `@"${process.execPath}" "${BIN}" %*\r\n`
        : `#!/bin/sh\nexec "${process.execPath}" "${BIN}" "$@"\n`,
      { mode: 0o755 },
    )
  }
  const env = {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    PATH: [bin, NODE_BIN, '/usr/bin', '/bin'].join(path.delimiter),
  }
  for (const key of ['DSH_PROFILE_DIR', 'NEBIS_TEAM_DIR', 'NEBIS_REMOTE_DIR', 'NEBIS_REMOTE_PROVIDER']) delete env[key]
  for (const key of Object.keys(env)) if (/^NEBIS_/.test(key)) delete env[key]
  const run = (args, opts = {}) =>
    spawnSync(process.execPath, [BIN, ...args], {
      cwd: opts.cwd ?? project,
      env: { ...env, ...(opts.env ?? {}) },
      encoding: 'utf8',
      input: opts.input,
      timeout: 20000,
    })
  const init = run(['init', '--scope', 'project', '--json'])
  assert.equal(init.status, 0, init.stderr)
  return { root, home, project, bin, env, run, ledger: layout('project', { cwd: project, home }).ledger }
}

function jsonDoctor(fx, args = [], opts = {}) {
  const result = fx.run(['doctor', '--json', ...args], opts)
  assert.equal(result.status, 0, result.stderr)
  return JSON.parse(result.stdout)
}

function runNextCommand(fx, diagnosis, opts = {}) {
  assert.ok(diagnosis.nextCommand, `missing nextCommand for ${diagnosis.code}`)
  assert.equal(typeof diagnosis.remediation, 'string')
  const result = fx.run(commandArgs(diagnosis.nextCommand), opts)
  assert.equal(result.status, diagnosis.expectedExitCode, result.stderr || result.stdout)
  return result
}

function assertStructured(diagnosis, code) {
  assert.equal(diagnosis.code, code)
  for (const field of ['reason', 'impact', 'remediation']) {
    assert.equal(typeof diagnosis[field], 'string', `${code} is missing ${field}`)
    assert.ok(diagnosis[field].length > 0, `${code} has an empty ${field}`)
  }
  assert.ok(Object.hasOwn(diagnosis, 'nextCommand'))
  assert.ok(Object.hasOwn(diagnosis, 'expectedExitCode'))
  if (diagnosis.nextCommand !== null) assert.equal(typeof diagnosis.nextCommand, 'string')
}

test('P0-02: doctor reports executable structured diagnoses for every required scenario', (t) => {
  // 1. not on PATH — structured in kernel, defect entry, diagnostics and both languages.
  const noPath = makeFixture(t, { withNebis: false })
  const offline = jsonDoctor(noPath)
  assertStructured(offline.kernel.diagnosis, 'not-on-path')
  assert.equal(offline.kernel.diagnosis.nextCommand, 'npm i -g @nebis/cli')
  assert.equal(offline.kernel.diagnosis.expectedExitCode, 0)
  assert.equal(offline.defects.kernelNotOnPath[0].diagnosis.code, 'not-on-path')
  assert.ok(offline.diagnostics.some((item) => item.code === 'not-on-path' && item.source === 'defect'))
  const offlineEn = noPath.run(['doctor'])
  assert.equal(offlineEn.status, 0, offlineEn.stderr)
  assert.match(offlineEn.stdout, /diagnostics:/)
  assert.match(offlineEn.stdout, /\[not-on-path\] kernelNotOnPath/)
  assert.match(offlineEn.stdout, /impact: /)
  assert.match(offlineEn.stdout, /remediation: /)
  assert.match(offlineEn.stdout, /nextCommand: npm i -g @nebis\/cli \(expected exit 0\)/)
  const offlineZh = noPath.run(['doctor', '--locale', 'zh'])
  assert.equal(offlineZh.status, 0, offlineZh.stderr)
  assert.match(offlineZh.stdout, /诊断建议：/)
  assert.match(offlineZh.stdout, /\[not-on-path\]/)
  assert.match(offlineZh.stdout, /影响：/)
  assert.match(offlineZh.stdout, /修复：/)
  assert.match(offlineZh.stdout, /下一步：npm i -g @nebis\/cli（预期退出码 0）/)

  // 2. present-but-unconfigured -> apply the returned command -> configured-never-triggered.
  const fx = makeFixture(t)
  const settings = path.join(fx.project, '.claude', 'settings.json')
  fs.mkdirSync(path.dirname(settings), { recursive: true })
  fs.writeFileSync(settings, '{}')
  let report = jsonDoctor(fx)
  const present = report.adapters.find((row) => row.id === 'claude-code')
  assert.equal(present.verdict, 'present-but-unconfigured')
  assertStructured(present.diagnosis, 'present-but-unconfigured')
  assert.equal(present.diagnosis.nextCommand, 'nebis adapters --apply --tool claude-code --scope project --write')
  assert.equal(present.diagnosis.expectedExitCode, 0)
  assert.ok(report.diagnostics.some((item) => item.source === 'adapter' && item.code === 'present-but-unconfigured'))
  let text = fx.run(['doctor']).stdout
  assert.match(text, /\[present-but-unconfigured\] claude-code/)
  assert.match(text, /nextCommand: nebis adapters --apply --tool claude-code --scope project --write \(expected exit 0\)/)
  runNextCommand(fx, present.diagnosis)

  report = jsonDoctor(fx)
  const never = report.adapters.find((row) => row.id === 'claude-code')
  assert.equal(never.verdict, 'configured-never-triggered')
  assertStructured(never.diagnosis, 'configured-never-triggered')
  assert.equal(never.diagnosis.nextCommand, 'nebis setup --tool claude-code --scope project --write')
  assert.equal(never.diagnosis.expectedExitCode, 0)
  text = fx.run(['doctor']).stdout
  assert.match(text, /\[configured-never-triggered\] claude-code/)
  assert.match(text, /nextCommand: nebis setup --tool claude-code --scope project --write \(expected exit 0\)/)
  const zhText = fx.run(['doctor', '--locale', 'zh']).stdout
  assert.match(zhText, /\[configured-never-triggered\]/)
  assert.match(zhText, /修复：/)
  assert.match(zhText, /下一步：nebis setup --tool claude-code --scope project --write（预期退出码 0）/)
  runNextCommand(fx, never.diagnosis)
  assert.equal(jsonDoctor(fx).adapters.find((row) => row.id === 'claude-code').verdict, 'configured-never-triggered')

  // 3. mcp-config-invalid — manual JSON repair has no auto command; missing path has a working apply command.
  const mcp = makeFixture(t)
  const mcpFile = path.join(mcp.home, '.workbuddy', 'mcp.json')
  fs.mkdirSync(path.dirname(mcpFile), { recursive: true })
  fs.writeFileSync(mcpFile, '{broken')
  report = jsonDoctor(mcp)
  let wb = report.adapters.find((row) => row.id === 'workbuddy')
  assert.equal(wb.verdict, 'mcp-config-invalid')
  assertStructured(wb.diagnosis, 'mcp-config-invalid')
  assert.equal(wb.diagnosis.nextCommand, null)
  assert.equal(wb.diagnosis.expectedExitCode, null)
  assert.equal(report.defects.mcpConfigInvalid[0].diagnosis.code, 'mcp-config-invalid')
  assert.match(report.defects.mcpConfigInvalid[0].diagnosis.reason, /invalid JSON/)
  assert.ok(report.diagnostics.some((item) => item.source === 'defect' && item.code === 'mcp-config-invalid'))
  text = mcp.run(['doctor']).stdout
  assert.match(text, /\[mcp-config-invalid\] mcpConfigInvalid user workbuddy/)
  assert.match(text, /remediation: Fix the JSON syntax/)
  assert.match(text, /invalid JSON is never overwritten/)
  assert.match(mcp.run(['doctor', '--locale', 'zh']).stdout, /诊断建议：[\s\S]*\[mcp-config-invalid\]/)

  fs.writeFileSync(
    mcpFile,
    JSON.stringify({ mcpServers: { nebis: { command: path.join(mcp.root, 'nebis'), args: ['mcp'] } } }),
  )
  report = jsonDoctor(mcp)
  wb = report.adapters.find((row) => row.id === 'workbuddy')
  assertStructured(wb.diagnosis, 'mcp-config-invalid')
  assert.equal(wb.diagnosis.nextCommand, 'nebis adapters --apply --tool workbuddy --scope user --write')
  assert.equal(wb.diagnosis.expectedExitCode, 0)
  runNextCommand(mcp, wb.diagnosis)
  report = jsonDoctor(mcp)
  assert.equal(report.defects.mcpConfigInvalid.length, 0)
  assert.equal(report.adapters.find((row) => row.id === 'workbuddy').status, 'configured')

  // 4. stuck transaction -> executable recovery command clears the defect.
  const txFx = makeFixture(t)
  const tx = beginStoreTx(
    'project',
    {
      op: 'proposal.accept',
      proposalId: 'p-20261227-001',
      proposalScope: 'skill',
      target: 'guarded-skill',
      previousSkillText: null,
    },
    { cwd: txFx.project, home: txFx.home },
  )
  report = jsonDoctor(txFx)
  const pending = report.defects.pendingTransactions.find((item) => item.txId === tx.txId)
  assertStructured(pending.diagnosis, 'pending-transaction')
  assert.equal(pending.diagnosis.nextCommand, 'nebis doctor --recover-tx --write')
  assert.equal(pending.diagnosis.expectedExitCode, 0)
  assert.match(pending.diagnosis.impact, /ERR_TX_PENDING/)
  assert.ok(report.diagnostics.some((item) => item.code === 'pending-transaction' && item.target.scope === 'project'))
  text = txFx.run(['doctor']).stdout
  assert.match(text, /\[pending-transaction\] pendingTransactions project/)
  assert.match(text, /nextCommand: nebis doctor --recover-tx --write \(expected exit 0\)/)
  assert.match(txFx.run(['doctor', '--locale', 'zh']).stdout, /\[pending-transaction\][\s\S]*影响：/)
  runNextCommand(txFx, pending.diagnosis)
  assert.equal(jsonDoctor(txFx).defects.pendingTransactions.length, 0)

  // 5. torn ledger -> repair command preserves the tail and clears the defect.
  const torn = makeFixture(t)
  const tornText = '{"ts":"2026-12-27T00:00:00.000Z","event":"cut'
  fs.appendFileSync(torn.ledger, tornText)
  report = jsonDoctor(torn)
  const incomplete = report.defects.incompleteLedgers[0]
  assert.equal(incomplete.errorCode, 'ERR_LEDGER_TORN')
  assertStructured(incomplete.diagnosis, 'ledger-torn')
  assert.equal(incomplete.diagnosis.nextCommand, 'nebis doctor --repair-ledger --write')
  assert.equal(incomplete.diagnosis.expectedExitCode, 0)
  assert.match(incomplete.diagnosis.impact, /ERR_LEDGER_TORN/)
  assert.ok(report.diagnostics.some((item) => item.code === 'ledger-torn'))
  text = torn.run(['doctor']).stdout
  assert.match(text, /\[ledger-torn\] incompleteLedgers project/)
  assert.match(text, /nextCommand: nebis doctor --repair-ledger --write \(expected exit 0\)/)
  assert.match(torn.run(['doctor', '--locale', 'zh']).stdout, /\[ledger-torn\][\s\S]*修复：/)
  runNextCommand(torn, incomplete.diagnosis)
  assert.equal(jsonDoctor(torn).defects.incompleteLedgers.length, 0)

  // 6. ledger chain mismatch -> structured diagnosis, no unsafe auto-repair command.
  const chain = makeFixture(t)
  const added = chain.run([
    'add', 'Always state tax on quotes.', '--json',
  ])
  assert.equal(added.status, 0, added.stderr)
  const lines = fs.readFileSync(chain.ledger, 'utf8').split('\n').filter(Boolean)
  assert.ok(lines.length > 0, 'fixture should have ledger rows')
  const first = JSON.parse(lines[0])
  first.event = 'tampered'
  lines[0] = JSON.stringify(first)
  fs.writeFileSync(chain.ledger, lines.join('\n') + '\n')
  report = jsonDoctor(chain)
  const integrity = report.defects.ledgerIntegrity[0]
  assert.equal(integrity.errorCode, 'ERR_LEDGER_CHAIN')
  assertStructured(integrity.diagnosis, 'ledger-chain-mismatch')
  assert.equal(integrity.diagnosis.nextCommand, null)
  assert.equal(integrity.diagnosis.expectedExitCode, null)
  assert.match(integrity.diagnosis.remediation, /no automatic chain repair/)
  assert.ok(report.diagnostics.some((item) => item.code === 'ledger-chain-mismatch'))
  text = chain.run(['doctor']).stdout
  assert.match(text, /\[ledger-chain-mismatch\] ledgerIntegrity project/)
  assert.match(text, /remediation: .*no automatic chain repair/)
  assert.match(chain.run(['doctor', '--locale', 'zh']).stdout, /\[ledger-chain-mismatch\][\s\S]*不会自动修复/)
})

test('SPEC-26: doctor reports staleExports as a structured stale-export diagnosis in text/JSON/problems', (t) => {
  const fx = makeFixture(t)
  const team = path.join(fx.root, 'team')
  fs.mkdirSync(path.join(team, 'skills', 'team-helper'), { recursive: true })
  fs.writeFileSync(
    path.join(team, 'skills', 'team-helper', 'SKILL.md'),
    '---\nname: team-helper\ndescription: Team helper.\n---\n\nBody.\n',
  )
  fs.writeFileSync(
    path.join(team, 'nebis-team.json'),
    JSON.stringify({
      schema: 1,
      id: 'stale-team',
      name: 'Stale Team',
      version: '1.0.0',
      skills: { 'team-helper': { status: 'revoked', reason: 'withdrawn' } },
    }),
  )
  const packDir = path.join(fx.project, '.nebis', 'exports', 'workbuddy')
  fs.mkdirSync(packDir, { recursive: true })
  fs.writeFileSync(path.join(packDir, 'team-helper.zip'), 'old zip')
  fs.writeFileSync(
    path.join(packDir, 'pack-manifest.json'),
    JSON.stringify({
      format: 'nebis-export-pack/v1',
      schema: 1,
      pack: 'workbuddy',
      scope: 'project',
      teamId: 'stale-team',
      files: [{ name: 'team-helper.zip', kind: 'team-skill', skill: 'team-helper', level: 'team' }],
    }),
  )
  const env = { NEBIS_TEAM_DIR: team }
  const report = jsonOfRun(fx.run(['doctor', '--json'], { env }))
  const defect = report.defects.staleExports.find((item) => item.kind === 'revoked-pack' && item.skill === 'team-helper')
  assert.ok(defect, JSON.stringify(report.defects.staleExports))
  assertStructured(defect.diagnosis, 'stale-export')
  assert.ok(report.diagnostics.some((item) => item.source === 'defect' && item.code === 'stale-export' && item.key === 'staleExports'))
  assert.ok(report.problems.groups.some((group) => group.key === 'staleExports'))
  const text = fx.run(['doctor'], { env })
  assert.equal(text.status, 0, text.stderr)
  assert.match(text.stdout, /\[stale-export\] staleExports/)
  assert.match(text.stdout, /previously exported pack includes a revoked skill/i)
})

function jsonOfRun(res) {
  assert.equal(res.status, 0, res.stderr)
  return JSON.parse(res.stdout)
}
