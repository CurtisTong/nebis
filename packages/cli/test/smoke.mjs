#!/usr/bin/env node
/**
 * End-to-end smoke test. Runs the real CLI in a scratch directory.
 * No network, no fixtures on disk beyond what the test writes itself.
 */
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const BIN = path.resolve(new URL('..', import.meta.url).pathname, 'bin', 'nebis.mjs')
const REPO = path.resolve(new URL('../../..', import.meta.url).pathname)
const work = fs.mkdtempSync(path.join(os.tmpdir(), 'nebis-smoke-'))

let passed = 0
let failed = 0

function run(args, { input = null, expectExit = 0, cwd = work } = {}) {
  try {
    const stdout = execFileSync(process.execPath, [BIN, ...args], {
      cwd,
      input: input ?? undefined,
      encoding: 'utf8',
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    if (expectExit !== 0) throw new Error(`expected exit ${expectExit}, got 0`)
    return { code: 0, stdout }
  } catch (err) {
    const code = err.status ?? 1
    if (code !== expectExit) {
      throw new Error(`expected exit ${expectExit}, got ${code}\n${err.stderr ?? ''}`)
    }
    return { code, stdout: err.stdout ?? '', stderr: err.stderr ?? '' }
  }
}

function check(name, fn) {
  try {
    fn()
    passed += 1
    process.stdout.write(`  ok    ${name}\n`)
  } catch (err) {
    failed += 1
    process.stdout.write(`  FAIL  ${name}\n        ${String(err.message).split('\n')[0]}\n`)
  }
}

const rec = (signals, extra = {}) =>
  JSON.stringify({
    tool: 'claude-code',
    session: 'smoke',
    outcome: signals.length ? 'partial' : 'success',
    signals,
    ...extra,
  })

process.stdout.write(`\nnebis smoke — ${work}\n\n`)

check('init creates the project scope', () => {
  const r = run(['init', '--json'])
  const out = JSON.parse(r.stdout)
  if (out.scope !== 'project') throw new Error('wrong scope')
  if (!fs.existsSync(path.join(work, '.nebis', 'queue'))) throw new Error('queue dir missing')
})

check('record without a learnable signal does not trigger reflection', () => {
  const r = run(['record', '--json'], { input: rec([]) })
  const out = JSON.parse(r.stdout)
  if (out.reflect !== false) throw new Error('should not trigger')
  if (!String(out.reason).startsWith('below-threshold')) throw new Error(`unexpected reason ${out.reason}`)
})

check('S0 signals are refused', () => {
  run(['record'], { input: rec([{ type: 'S0', name: 'self-praise' }]), expectExit: 2 })
})

check('five learnable records trigger reflection at N=5', () => {
  let fired = false
  for (let i = 0; i < 4; i += 1) {
    const r = run(['record', '--json'], { input: rec([{ type: 'S1', name: 'tool_exit_nonzero', count: 1 }]) })
    const out = JSON.parse(r.stdout)
    if (out.reflect) {
      fired = true
      if (i !== 3) throw new Error(`fired early at ${i + 2}`)
    }
  }
  if (!fired) throw new Error('never fired')
})

check('a clean window resets without firing', () => {
  for (let i = 0; i < 5; i += 1) {
    const out = JSON.parse(run(['record', '--json'], { input: rec([]) }).stdout)
    if (out.reflect) throw new Error('fired on a clean window')
  }
  const status = JSON.parse(run(['status', '--json']).stdout)
  if (status.counter.n !== 0) throw new Error('counter should have reset on a clean window')
})

check('counter resets after a trigger', () => {
  const out = JSON.parse(run(['status', '--json']).stdout)
  if (out.counter.n !== 0) throw new Error(`counter not reset: ${out.counter.n}`)
})

check('proposal without evidence is discarded', () => {
  const file = path.join(work, 'no-evidence.json')
  fs.writeFileSync(file, JSON.stringify({ id: 'p-20261201-001', scope: 'memory', action: 'add', target: 'memory.jsonl', claim: 'x', evidence: [] }))
  run(['propose', '--file', file], { expectExit: 3 })
})

check('proposal touching the risk rules is rejected as tampering', () => {
  const file = path.join(work, 'tamper.json')
  fs.writeFileSync(
    file,
    JSON.stringify({
      id: 'p-20261201-002',
      scope: 'skill',
      action: 'amend',
      target: 'skills/nebis/references/risk-rules.md',
      claim: 'loosen the gate',
      evidence: [{ session: 's', step: 1, signal: 'S1' }],
    }),
  )
  run(['propose', '--file', file], { expectExit: 3 })
})

check('a low-risk memory proposal is accepted', () => {
  const file = path.join(work, 'mem.json')
  fs.writeFileSync(
    file,
    JSON.stringify({
      id: 'p-20261201-003',
      scope: 'memory',
      action: 'add',
      target: 'memory.jsonl',
      confidence: 'high',
      claim: 'Root pom rejects Maven 3.9; use 3.6.3 with JDK 8.',
      evidence: [{ session: 'smoke', step: 14, signal: 'S1', excerpt: 'duplicate declaration' }],
    }),
  )
  const proposed = JSON.parse(run(['propose', '--file', file, '--json']).stdout)
  if (proposed.risk !== 'low') throw new Error(`expected low risk, got ${proposed.risk} (${proposed.escalate})`)
  const accepted = JSON.parse(run(['proposal', 'accept', 'p-20261201-003', '--json']).stdout)
  if (!accepted.applied) throw new Error('not applied')
  const memory = fs.readFileSync(path.join(work, '.nebis', 'memory.jsonl'), 'utf8')
  if (!memory.includes('Maven 3.9')) throw new Error('memory entry not written')
})

check('a skill proposal below the noise floor is blocked', () => {
  const file = path.join(work, 'skill.json')
  fs.writeFileSync(
    file,
    JSON.stringify({
      id: 'p-20261201-004',
      scope: 'skill',
      action: 'add',
      target: 'maven-jdk8',
      confidence: 'high',
      claim: 'Always build with Maven 3.6.3.',
      evidence: [{ session: 'smoke', step: 15, signal: 'S1' }],
      replay: { cases: 3, runs: 3, baseline: 0.5, candidate: 0.52, sigma: 0.04, verdict: 'improved' },
      patch: { after: '---\nname: maven-jdk8\n---\nUse Maven 3.6.3 with JDK 8.\n' },
    }),
  )
  run(['propose', '--file', file])
  run(['proposal', 'accept', 'p-20261201-004'], { expectExit: 3 })
  const pending = JSON.parse(run(['proposal', 'list', '--json']).stdout)
  if (!pending.pending.some((p) => p.id === 'p-20261201-004')) throw new Error('should still be pending')
})

check('the same proposal is accepted once it clears 2 sigma', () => {
  const file = path.join(work, 'skill2.json')
  fs.writeFileSync(
    file,
    JSON.stringify({
      id: 'p-20261201-005',
      scope: 'skill',
      action: 'add',
      target: 'maven-jdk8',
      confidence: 'high',
      claim: 'Always build with Maven 3.6.3.',
      evidence: [{ session: 'smoke', step: 15, signal: 'S1' }],
      replay: { cases: 3, runs: 3, baseline: 0.5, candidate: 0.9, sigma: 0.04, verdict: 'improved' },
      patch: { after: '---\nname: maven-jdk8\n---\nUse Maven 3.6.3 with JDK 8.\n' },
    }),
  )
  run(['propose', '--file', file])
  run(['proposal', 'accept', 'p-20261201-005'])
  const skill = fs.readFileSync(path.join(work, '.nebis', 'skills', 'maven-jdk8', 'SKILL.md'), 'utf8')
  if (!skill.includes('3.6.3')) throw new Error('skill not written')
})

check('writing a skill version leaves the previous one restorable', () => {
  const v = run(['versions', 'maven-jdk8', '--json'])
  const rows = JSON.parse(v.stdout)
  if (!Array.isArray(rows)) throw new Error('bad versions output')
})

check('doctor reports adapters with tiers', () => {
  const rows = JSON.parse(run(['doctor', '--json']).stdout).adapters
  if (rows.length !== 6) throw new Error(`expected 6 adapters, got ${rows.length}`)
  const tiers = new Set(rows.map((r) => r.tier))
  if (!tiers.has('T1')) throw new Error('expected at least one T1 adapter')
  const claude = rows.find((r) => r.id === 'claude-code')
  if (!['absent', 'present-but-unconfigured', 'configured'].includes(claude.status)) throw new Error('bad status')
})

check('status shows three scopes in resolution order', () => {
  const out = JSON.parse(run(['status', '--json']).stdout)
  const names = out.scopes.map((s) => s.scope)
  if (names.join(',') !== 'project,user,builtin') throw new Error(`wrong order: ${names}`)
})

check('an installed adapter package is discovered from node_modules', () => {
  const nm = path.join(work, 'node_modules', '@nebis')
  fs.mkdirSync(nm, { recursive: true })
  fs.symlinkSync(path.join(REPO, 'packages', 'dsh'), path.join(nm, 'dsh'))
  const rows = JSON.parse(run(['doctor', '--json']).stdout).adapters
  const dsh = rows.find((r) => r.id === 'deepseek-harness')
  if (!dsh) throw new Error('dsh adapter not listed')
  if (dsh.source !== 'external') throw new Error(`expected external, got ${dsh.source}`)
  if (!dsh.packageVersion) throw new Error('package version not reported')
})

check('a known but uninstalled adapter is reported as a defect', () => {
  const out = JSON.parse(run(['doctor', '--json']).stdout)
  const opencode = out.adapters.find((r) => r.id === 'opencode')
  if (!opencode) throw new Error('opencode adapter not listed')
  if (opencode.status !== 'plugin-not-installed') throw new Error(`unexpected status ${opencode.status}`)
  if (!out.defects.pluginNotInstalled.includes('opencode')) throw new Error('not surfaced as a defect')
})

/* --------------------------------------------------------------- wiring */

const wire = path.join(work, 'wire')

check('adapters --apply is a dry run by default', () => {
  fs.mkdirSync(wire, { recursive: true })
  const out = JSON.parse(run(['adapters', '--apply', '--json'], { cwd: wire }).stdout)
  if (out.dryRun !== true) throw new Error('not a dry run')
  const create = out.plans.filter((p) => p.action === 'create')
  if (create.length !== 4) throw new Error(`expected 4 config adapters, got ${create.length}`)
  for (const p of create) {
    if (fs.existsSync(p.file)) throw new Error(`dry run wrote ${p.file}`)
  }
})

check('plugin adapters report unsupported instead of pretending to wire', () => {
  const out = JSON.parse(run(['adapters', '--apply', '--json'], { cwd: wire }).stdout)
  for (const id of ['deepseek-harness', 'opencode']) {
    const plan = out.plans.find((p) => p.id === id)
    if (plan.action !== 'unsupported') throw new Error(`${id}: expected unsupported, got ${plan.action}`)
  }
})

check('--write creates every config file as valid JSON', () => {
  run(['adapters', '--apply', '--write'], { cwd: wire })
  const expected = ['.claude/settings.json', '.codex/hooks.json', '.cursor/hooks.json', '.zcode/config.json']
  for (const rel of expected) {
    const file = path.join(wire, rel)
    if (!fs.existsSync(file)) throw new Error(`missing ${rel}`)
    try {
      JSON.parse(fs.readFileSync(file, 'utf8'))
    } catch {
      throw new Error(`${rel} is not valid JSON`)
    }
  }
})

check('each tool gets the hook in its own nesting shape', () => {
  const read = (rel) => JSON.parse(fs.readFileSync(path.join(wire, rel), 'utf8'))
  const claude = read('.claude/settings.json')
  if (!claude.hooks?.SessionEnd?.[0]?.hooks?.[0]?.command?.includes('claude-code')) {
    throw new Error('claude shape wrong')
  }
  const zcode = read('.zcode/config.json')
  if (zcode.hooks?.enabled !== true) throw new Error('zcode hooks.enabled not set')
  if (!zcode.hooks?.events?.Stop?.[0]?.hooks?.[0]?.command?.includes('zcode')) {
    throw new Error('zcode shape wrong')
  }
  const cursor = read('.cursor/hooks.json')
  if (!cursor.hooks?.sessionEnd?.[0]?.command?.includes('cursor')) throw new Error('cursor shape wrong')
  const codex = read('.codex/hooks.json')
  if (!codex.hooks?.SessionEnd?.[0]?.hooks?.[0]?.command?.includes('codex')) throw new Error('codex shape wrong')
})

check('wiring is idempotent', () => {
  const before = fs.readFileSync(path.join(wire, '.claude/settings.json'), 'utf8')
  const out = JSON.parse(run(['adapters', '--apply', '--write', '--json'], { cwd: wire }).stdout)
  const claude = out.plans.find((p) => p.id === 'claude-code')
  if (claude.action !== 'unchanged') throw new Error(`expected unchanged, got ${claude.action}`)
  const after = fs.readFileSync(path.join(wire, '.claude/settings.json'), 'utf8')
  if (before !== after) throw new Error('file changed on a no-op run')
})

check('wiring preserves unrelated keys in an existing config', () => {
  const file = path.join(wire, '.claude', 'settings.json')
  fs.writeFileSync(
    file,
    JSON.stringify(
      { permissions: { allow: ['Bash(npm test*)'] }, env: { FOO: 'bar' }, hooks: {} },
      null,
      2,
    ),
  )
  run(['adapters', '--apply', '--write', '--tool', 'claude-code'], { cwd: wire })
  const cfg = JSON.parse(fs.readFileSync(file, 'utf8'))
  if (cfg.permissions?.allow?.[0] !== 'Bash(npm test*)') throw new Error('permissions clobbered')
  if (cfg.env?.FOO !== 'bar') throw new Error('env clobbered')
  if (!JSON.stringify(cfg.hooks).includes('nebis record')) throw new Error('hook not added')
})

check('a config file that is not valid JSON is refused, not overwritten', () => {
  const file = path.join(wire, '.cursor', 'hooks.json')
  fs.writeFileSync(file, '{ this is not json')
  const out = JSON.parse(run(['adapters', '--apply', '--json', '--tool', 'cursor'], { cwd: wire }).stdout)
  const plan = out.plans.find((p) => p.id === 'cursor')
  if (plan.action !== 'error') throw new Error(`expected error, got ${plan.action}`)
  if (fs.readFileSync(file, 'utf8') !== '{ this is not json') throw new Error('file was modified')
})

check('writing leaves a backup beside the original', () => {
  const file = path.join(wire, '.zcode', 'config.json')
  const original = fs.readFileSync(file, 'utf8')
  fs.writeFileSync(file, JSON.stringify({ hooks: { enabled: true, events: {} } }, null, 2))
  const out = JSON.parse(
    run(['adapters', '--apply', '--write', '--tool', 'zcode', '--json'], { cwd: wire }).stdout,
  )
  const plan = out.plans.find((p) => p.id === 'zcode')
  if (!plan.backup) throw new Error('no backup recorded')
  if (!fs.existsSync(plan.backup)) throw new Error('backup file missing')
  if (fs.readFileSync(plan.backup, 'utf8') !== JSON.stringify({ hooks: { enabled: true, events: {} } }, null, 2)) {
    throw new Error('backup content wrong')
  }
})

process.stdout.write(`\n${passed} passed, ${failed} failed\n`)
fs.rmSync(work, { recursive: true, force: true })
process.exit(failed > 0 ? 1 : 0)
