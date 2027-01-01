import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const cli = fileURLToPath(new URL('../bin/nebis.mjs', import.meta.url))
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nebis-demo-test-'))
const home = path.join(root, 'home')
const cwd = path.join(root, 'project')
const tmp = path.join(root, 'tmp')
const env = { HOME: home, USERPROFILE: home, PATH: cwd, TMPDIR: tmp, TMP: tmp, TEMP: tmp, SystemRoot: process.env.SystemRoot }
function invoke(args, status = 0) {
  const result = spawnSync(process.execPath, [cli, 'demo', ...args], { cwd, env, encoding: 'utf8' })
  assert.equal(result.status, status, `${result.stderr}\n${result.stdout}`)
  assert.deepEqual(fs.readdirSync(tmp), [])
  return result.stdout
}
try {
  fs.mkdirSync(tmp)
  for (const dir of [home, cwd]) {
    fs.mkdirSync(path.join(dir, '.nebis'), { recursive: true })
    fs.writeFileSync(path.join(dir, '.nebis/config.json'), 'invalid configuration')
  }
  // 外部同名程序和工作目录中的检查器都不能被调用。
  fs.writeFileSync(path.join(cwd, 'node'), '#!/bin/sh\nexit 42\n', { mode: 0o755 })
  fs.writeFileSync(path.join(cwd, 'check.cjs'), 'process.exit(42)')
  const result = JSON.parse(invoke(['--locale', 'zh', '--json']))
  assert.equal(result.format, 'nebis.demo')
  assert.equal(result.example, true)
  assert.equal(result.cleaned, true)
  assert.equal(result.locale, 'zh')
  assert.deepEqual(result.steps.map((step) => step.command), ['record', 'recall', 'reflect', 'propose', 'replay', 'report'])
  assert.equal(result.steps[1].hits, 1)
  assert.equal(result.steps[3].runId, result.steps[4].id)
  assert.equal(result.steps[3].bucket, 'pending')
  assert.deepEqual(result.steps[4].passes, { baseline: 0, candidate: 3 })
  assert.equal(result.report.capture.learnable, 1)
  assert.equal(result.report.reflection.proposalsFiled, 1)
  assert.equal(result.report.gate.merged.total, 0)
  assert.equal(JSON.stringify(result).includes(root), false)
  assert.match(invoke(['--locale', 'en']), /Example[\s\S]+0\/3 → 3\/3/)

  const control = JSON.parse(invoke(['--mode', 'control-plane', '--locale', 'en', '--json']))
  assert.equal(control.format, 'nebis.demo')
  assert.equal(control.mode, 'control-plane')
  assert.equal(control.example, true)
  assert.equal(control.cleaned, true)
  assert.equal(control.skill, 'release-helper')
  assert.equal(control.preset, 'strict')
  assert.equal(control.enforcementTier, 'tier2-compiled-backends')
  assert.deepEqual(
    control.steps[3].targets,
    ['claude-code', 'codex', 'openshell', 'mcp-gateway', 'ahp'],
  )
  assert.equal(control.steps[3].ledgerEvent, 'policy:compiled')
  assert.equal(control.steps[5].runtimeConformance, 'observed-violation')
  assert.deepEqual(control.steps[5].violationCodes, ['runtime-undeclared-egress'])
  assert.deepEqual(control.steps[5].autoQuarantined, ['release-helper'])
  assert.equal(control.steps[5].symlinkRemoved, true)
  assert.equal(control.steps[5].revokedTokens, true)
  assert.equal(control.steps[5].ledgerEvent, 'skill:quarantined')
  assert.equal(control.steps[6].exitCode, 3)
  assert.equal(control.steps[6].reasonCode, 'skill-quarantined')
  assert.equal(control.steps[7].provenanceFormat, 'nebis-admission-provenance/v1')
  assert.equal(control.provenance.format, 'nebis-admission-provenance/v1')
  assert.ok(control.provenance.predicate.decisions.some((decision) =>
    decision.skill === 'release-helper' && decision.reasons.includes('skill-quarantined')))
  assert.equal(JSON.stringify(control).includes(root), false)
  assert.match(
    invoke(['--mode', 'control-plane', '--locale', 'en']),
    /Control-plane example[\s\S]+policy:compiled[\s\S]+auto-quarantined release-helper[\s\S]+exit 3, skill-quarantined[\s\S]+nebis-admission-provenance\/v1/,
  )
  assert.match(
    invoke(['--mode', 'control-plane', '--locale', 'zh']),
    /控制平面示例[\s\S]+policy:compiled[\s\S]+自动隔离 release-helper[\s\S]+exit 3，skill-quarantined[\s\S]+nebis-admission-provenance\/v1/,
  )

  invoke(['--write'], 2)
  invoke(['--file', 'check.cjs'], 2)
  invoke(['--mode', 'bogus'], 2)
  for (const dir of [home, cwd]) {
    assert.deepEqual(fs.readdirSync(path.join(dir, '.nebis')), ['config.json'])
    assert.equal(fs.readFileSync(path.join(dir, '.nebis/config.json'), 'utf8'), 'invalid configuration')
  }
  console.log('demo ok')
} finally {
  fs.rmSync(root, { recursive: true, force: true })
}
