/**
 * Regression suite for multi-dimensional audit P0 security & CLI fixes:
 *   1. Replay evaluator binding fails closed before spawning `/bin/sh -c`.
 *   2. Host NODE_PATH / PYTHONPATH do not poison evaluator binding.
 *   3. Docker receiptMount mounts a dedicated writable dir even on `ro` workspaces.
 *   4. Multi-parent team inheritance preserves empty trustedPublicKeys intersection (`[]`).
 *   5. Child team cannot relax parent `skills.verification: 'replay'` via `verificationRules`.
 *   6. export --pack refuses symlinked skill directories; createZip rejects CR/LF.
 *   7. Ledger fast-path eventId lookup verifies top-level `parsed.eventId === eventId`.
 *   8. CLI `ops ledger` enforces commandFlagError, `--allow-unsafe-local` is replay-only,
 *      `--help` lists `remote team` and `ops backup/restore/ledger`, and `demo --mode team` works.
 */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { PassThrough } from 'node:stream'
import { fileURLToPath } from 'node:url'

import { callMcpTool, serveMcpStdio } from '../dist/mcp.js'

import { runReplay, validateReplayTask } from '../dist/replay.js'
import { buildReplayEnv } from '../dist/replay-contract.js'
import { dockerArgs } from '../dist/replay-docker.js'
import { detectPolicyConflicts, mergeStrictTeamPolicy } from '../dist/team-policy.js'
import { createZip } from '../dist/zip.js'
import { appendLedgerRecord } from '../dist/ledger.js'

const CLI = fileURLToPath(new URL('../bin/nebis.mjs', import.meta.url))

function cleanEnv(home) {
  const env = { ...process.env, HOME: home, USERPROFILE: home }
  delete env.DSH_PROFILE_DIR
  delete env.NEBIS_TEAM_DIR
  delete env.NEBIS_REMOTE_DIR
  delete env.NEBIS_REMOTE_PROVIDER
  delete env.NEBIS_TRUSTED_POLICY_HASH
  return env
}

function runCli(args, { cwd, home, env: extra = {} }) {
  return spawnSync(process.execPath, [CLI, ...args], {
    cwd,
    env: { ...cleanEnv(home), ...extra },
    encoding: 'utf8',
    timeout: 20000,
  })
}

function genPem() {
  const { publicKey } = crypto.generateKeyPairSync('ed25519')
  return publicKey.export({ type: 'spki', format: 'pem' }).toString().trim()
}

test('P0-REPLAY: unbound evaluator fails closed without executing shell command', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nebis-sec-replay-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const sentinel = path.join(root, 'pwned.txt')
  fs.writeFileSync(path.join(root, 'check.cjs'), 'process.exit(0)\n')
  fs.writeFileSync(path.join(root, 'before.md'), 'before\n')
  fs.writeFileSync(path.join(root, 'after.md'), 'after\n')

  const task = validateReplayTask(
    {
      id: 'rt-shell-block',
      target: 'demo-skill',
      score: { type: 'exit' },
      runs: 3,
      baseline: { cmd: `node check.cjs before.md && touch ${JSON.stringify(sentinel)}` },
      candidate: { cmd: `node check.cjs after.md && touch ${JSON.stringify(sentinel)}`, artifact: 'after.md' },
      contract: {
        evaluatorPath: 'check.cjs',
        assertions: [{ id: 'a1', description: 'must pass', required: true }],
      },
    },
    'rt-shell-block',
  )
  const run = runReplay(task, { cwd: root, config: {} })
  assert.equal(run.evaluator.ok, false)
  assert.equal(run.evaluator.reason, 'replay-evaluator-unbound')
  assert.equal(fs.existsSync(sentinel), false, 'unbound evaluator command must NEVER execute via /bin/sh -c')
})

test('P0-REPLAY: unbound evaluator command stays fail-closed when receipt is optional or baseline is not evaluated', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nebis-sec-replay-optional-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const sentinel = path.join(root, 'pwned.txt')
  fs.writeFileSync(path.join(root, 'check.cjs'), 'process.exit(0)\n')
  fs.writeFileSync(path.join(root, 'before.md'), 'before\n')
  fs.writeFileSync(path.join(root, 'after.md'), 'after\n')
  const shellCmd = (target) => `node check.cjs ${target} && touch ${JSON.stringify(sentinel)}`
  const base = {
    target: 'demo-skill',
    score: { type: 'exit' },
    runs: 3,
    baseline: { cmd: shellCmd('before.md') },
    candidate: { cmd: shellCmd('after.md'), artifact: 'after.md' },
  }
  const optionalReceipt = validateReplayTask(
    {
      ...base,
      id: 'rt-optional-receipt',
      contract: {
        evaluatorPath: 'check.cjs',
        assertions: [{ id: 'a1', description: 'must pass', required: true }],
        receipt: { format: 'nebis-evaluator-receipt/v1', required: false },
      },
    },
    'rt-optional-receipt',
  )
  runReplay(optionalReceipt, { cwd: root, config: {} })
  assert.equal(fs.existsSync(sentinel), false, 'optional receipt must not allow shell fallback for evaluatorPath')

  const candidateOnlyBaseline = validateReplayTask(
    {
      ...base,
      id: 'rt-candidate-only-baseline',
      contract: {
        evaluatorPath: 'check.cjs',
        assertions: [{ id: 'a1', description: 'must pass', required: true }],
        executionScope: 'candidate-only',
      },
    },
    'rt-candidate-only-baseline',
  )
  runReplay(candidateOnlyBaseline, { cwd: root, config: {} })
  assert.equal(fs.existsSync(sentinel), false, 'candidate-only baseline must not shell-run a command referencing evaluatorPath')
})

test('P0-REPLAY: host NODE_PATH and PYTHONPATH are scrubbed from SAFE_ENV and do not break binding', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nebis-sec-env-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const built = buildReplayEnv({}, { ...process.env, NODE_PATH: '/tmp/evil-node', PYTHONPATH: '/tmp/evil-py' })
  assert.equal(built.env.NODE_PATH, undefined)
  assert.equal(built.env.PYTHONPATH, undefined)

  const checker = `
const fs = require('node:fs');
const target = process.argv[2];
const pass = fs.readFileSync(target, 'utf8').includes('after');
const receipt = {
  schema: 'nebis-evaluator-receipt/v1',
  evaluatorDigest: process.env.NEBIS_EVALUATOR_DIGEST,
  inputDigest: process.env.NEBIS_EVALUATOR_INPUT_DIGEST,
  total: 1,
  failed: pass ? 0 : 1,
  assertions: [{ id: 'a1', passed: pass }],
};
fs.writeFileSync(process.env.NEBIS_EVALUATOR_RECEIPT, JSON.stringify(receipt));
process.exit(pass ? 0 : 1);
`
  fs.writeFileSync(path.join(root, 'check.cjs'), checker)
  fs.writeFileSync(path.join(root, 'before.md'), 'before\n')
  fs.writeFileSync(path.join(root, 'after.md'), 'after\n')
  const task = validateReplayTask(
    {
      id: 'rt-nodepath-safe',
      target: 'demo-skill',
      score: { type: 'exit' },
      runs: 3,
      baseline: { cmd: 'node check.cjs before.md' },
      candidate: { cmd: 'node check.cjs after.md', artifact: 'after.md' },
      contract: {
        evaluatorPath: 'check.cjs',
        assertions: [{ id: 'a1', description: 'passes on after', required: true }],
      },
    },
    'rt-nodepath-safe',
  )
  const run = runReplay(task, {
    cwd: root,
    config: {},
    env: { ...process.env, NODE_PATH: '/tmp/dev-node', PYTHONPATH: '/tmp/dev-py' },
  })
  assert.equal(run.evaluator.ok, true, JSON.stringify(run.evaluator))
  assert.equal(run.evaluator.kernelExecuted, true)
})

test('P0-REPLAY: dockerArgs mounts dedicated writable receipt directory alongside read-only workspace', () => {
  const args = dockerArgs({
    cwd: '/workspace',
    image: 'alpine:3.20',
    mount: 'ro',
    receiptMount: { hostDir: '/tmp/receipt-123', containerDir: '/nebis-receipt' },
    cmd: 'echo ok',
  })
  const vFlags = []
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === '-v') vFlags.push(args[i + 1])
  }
  assert.ok(vFlags.includes('/workspace:/workspace:ro'))
  assert.ok(vFlags.includes('/tmp/receipt-123:/nebis-receipt:rw'))
})

test('P0-POLICY: multi-parent extends cannot resurrect trustedPublicKeys after an empty intersection', () => {
  const keyA = genPem()
  const keyB = genPem()
  const keyX = genPem()
  const parentA = { skills: { requireSignature: true, trustedPublicKeys: [keyA] } }
  const parentB = { skills: { requireSignature: true, trustedPublicKeys: [keyB] } }
  const child = { skills: { requireSignature: true, trustedPublicKeys: [keyX] } }

  const step1 = mergeStrictTeamPolicy(parentA, child)
  assert.deepEqual(step1.skills?.trustedPublicKeys, [], 'disjoint keys must produce fail-closed empty []')
  const step2 = mergeStrictTeamPolicy(parentB, step1)
  assert.deepEqual(step2.skills?.trustedPublicKeys, [], 'second parent must not resurrect keys after empty intersection')
})

test('P0-POLICY: child declaring replay + before-after rule cannot relax parent mandatory replay', () => {
  const parent = {
    skills: {
      verification: 'replay',
    },
  }
  const child = {
    skills: {
      verification: 'replay',
      verificationRules: [
        { match: { namePrefix: 'bypass-' }, require: 'before-after' },
        { match: { namePrefix: 'strict-' }, require: 'replay' },
      ],
    },
  }
  const merged = mergeStrictTeamPolicy(parent, child)
  assert.equal(merged.skills?.verification, 'replay')
  assert.deepEqual(
    merged.skills?.verificationRules,
    [{ match: { namePrefix: 'strict-' }, require: 'replay' }],
  )
  const conflictReport = detectPolicyConflicts([
    { source: 'parent', policy: parent },
    { source: 'child', policy: child },
  ])
  assert.deepEqual(
    conflictReport.merged.skills?.verificationRules,
    [{ match: { namePrefix: 'strict-' }, require: 'replay' }],
  )
})

test('P0-PACK & ZIP & LEDGER: symlinked skill root rejected, CR/LF zip names rejected, nested eventId ignored', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nebis-sec-pack-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const home = path.join(root, 'home')
  const proj = path.join(root, 'proj')
  const outside = path.join(root, 'outside-secret')
  fs.mkdirSync(home, { recursive: true })
  fs.mkdirSync(path.join(proj, '.git'), { recursive: true })
  fs.mkdirSync(outside, { recursive: true })
  fs.writeFileSync(path.join(outside, 'SKILL.md'), '---\nname: sneak\ndescription: secret\n---\nbody\n')

  assert.equal(runCli(['init', '--scope', 'project'], { cwd: proj, home }).status, 0)
  fs.symlinkSync(outside, path.join(proj, '.nebis', 'skills', 'sneak'))
  const packRes = runCli(['export', '--pack', 'workbuddy', '--write', '--scope', 'project', '--json'], { cwd: proj, home })
  const packData = JSON.parse(packRes.stdout)
  assert.ok(
    (packData.skipped ?? []).some((s) => s.skill === 'sneak' && /symlink/i.test(String(s.reason))),
    `symlinked skill root must be skipped/refused: ${packRes.stdout}`,
  )

  assert.throws(() => createZip([{ name: 'bad\nname.txt', data: Buffer.from('x') }]), /relative POSIX path/)
  assert.throws(() => createZip([{ name: 'bad\rname.txt', data: Buffer.from('x') }]), /relative POSIX path/)

  const ledgerFile = path.join(root, 'ledger.jsonl')
  const first = appendLedgerRecord(ledgerFile, {
    event: 'test:nested',
    eventId: 'evt-outer',
    payload: { eventId: 'evt-nested' },
  })
  const second = appendLedgerRecord(ledgerFile, {
    event: 'test:real',
    eventId: 'evt-nested',
  })
  assert.equal(first.seq, 1)
  assert.equal(second.seq, 2, 'nested payload.eventId must not spoof top-level eventId deduplication')
})

test('P0-CLI: ops ledger validates flags, --allow-unsafe-local is replay-only, help lists team/ops, demo --mode team works', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nebis-sec-cli-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const home = path.join(root, 'home')
  const proj = path.join(root, 'proj')
  fs.mkdirSync(home, { recursive: true })
  fs.mkdirSync(path.join(proj, '.git'), { recursive: true })

  const badLedgerFlag = runCli(['ops', 'ledger', 'checkpoint', 'create', '--runs', '3'], { cwd: proj, home })
  assert.equal(badLedgerFlag.status, 2)
  assert.match(badLedgerFlag.stderr, /--runs is only for replay/)

  const badUnsafeFlag = runCli(['status', '--allow-unsafe-local'], { cwd: proj, home })
  assert.equal(badUnsafeFlag.status, 2)
  assert.match(badUnsafeFlag.stderr, /--allow-unsafe-local is only for replay/)

  const help = runCli(['--help'], { cwd: proj, home })
  assert.equal(help.status, 0)
  assert.match(help.stdout, /remote <cmd>.*\bteam\b/)
  assert.match(help.stdout, /ops <cmd>.*\bbackup\b.*\brestore\b.*\bledger\b/)

  const demoTeam = runCli(['demo', '--mode', 'team', '--locale', 'en', '--json'], { cwd: proj, home })
  assert.equal(demoTeam.status, 0, demoTeam.stderr)
  const parsed = JSON.parse(demoTeam.stdout)
  assert.equal(parsed.mode, 'team')
  assert.equal(parsed.cleaned, true)
  assert.equal(parsed.steps[0].ok, true)
  assert.equal(parsed.steps[1].admitted, 1)
  assert.equal(parsed.steps[1].signature, 'verified')
  assert.equal(parsed.steps[1].digest, 'matched')
  assert.equal(parsed.steps[2].admitted, true)
  assert.equal(parsed.steps[4].refused, true)
  assert.equal(parsed.steps[4].exitCode, 3)
  assert.ok(parsed.steps[4].ledgerDenied >= 1)
})

test('TRACK3-SECURITY: MCP enforces stdio maxLineBytes cap and safe capture tool validation; Docker handles colon paths', async () => {
  // 1. MCP capture rejects unsafe tool flags / control characters
  const badTool = callMcpTool('capture', { claim: 'test rule', tool: '--force' })
  assert.equal(badTool.isError, true)
  assert.match(String(badTool.payload?.error ?? ''), /safe identifier/i)

  // 2. MCP stdio rejects oversized single-line message cleanly with -32600 without OOM
  const input = new PassThrough()
  const output = new PassThrough()
  let outText = ''
  output.on('data', (chunk) => { outText += chunk.toString('utf8') })
  const done = serveMcpStdio({ input, output, maxLineBytes: 128 })
  input.write(`${'x'.repeat(200)}\n`)
  input.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' })}\n`)
  input.end()
  await done
  const lines = outText.trim().split('\n').map((line) => JSON.parse(line))
  assert.equal(lines.length, 2)
  assert.equal(lines[0].error?.code, -32600)
  assert.match(lines[0].error?.message, /maximum size/)
  assert.equal(lines[1].id, 1)

  // 3. Docker mount switches to --mount syntax when path contains ":"
  const colonArgs = dockerArgs({
    cwd: '/tmp/work:v1',
    image: 'alpine:3.20',
    mount: 'ro',
    receiptMount: { hostDir: '/tmp/rcpt:1', containerDir: '/nebis-receipt' },
    cmd: 'echo ok',
  })
  assert.ok(colonArgs.includes('--mount'))
  assert.ok(colonArgs.includes('type=bind,source=/tmp/work:v1,target=/tmp/work:v1,readonly'))
  assert.ok(colonArgs.includes('type=bind,source=/tmp/rcpt:1,target=/nebis-receipt'))
  assert.throws(
    () => dockerArgs({ cwd: '/tmp/bad:a,b', image: 'alpine:3.20', cmd: 'echo ok' }),
    /not supported/,
  )
})
