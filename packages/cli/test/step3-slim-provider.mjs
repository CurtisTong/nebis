import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import { RiskError, checkConfigValues, classify, touchesProtected } from '../src/risk.mjs'
import { EXTERNAL_TIMEOUTS, createExternalProvider } from '../src/remote-provider.mjs'
import { skillTargets } from '../src/export.mjs'
import { withFileLock } from '../src/util.mjs'

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..')
const BIN = path.join(REPO, 'packages', 'cli', 'bin', 'nebis.mjs')

function makeTempEnv() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nebis-step3-'))
  const home = path.join(root, 'home')
  const project = path.join(root, 'project')
  fs.mkdirSync(home, { recursive: true })
  fs.mkdirSync(project, { recursive: true })
  const env = { ...process.env, HOME: home, USERPROFILE: home }
  delete env.NEBIS_TEAM_DIR
  delete env.DSH_PROFILE_DIR
  delete env.NEBIS_REMOTE_DIR
  delete env.NEBIS_REMOTE_PROVIDER
  return { root, home, project, env }
}

function runCli(args, { cwd, env, input } = {}) {
  return spawnSync(process.execPath, [BIN, ...args], { cwd, env, input, encoding: 'utf8' })
}

test('default --help is compact and --help --all prints the full reference', () => {
  const { root, project, env } = makeTempEnv()
  try {
    const shortRes = runCli(['--help'], { cwd: project, env })
    assert.equal(shortRes.status, 0)
    assert.ok(Buffer.byteLength(shortRes.stdout) < 3072)
    assert.ok(shortRes.stdout.includes('--help --all'))
    assert.ok(shortRes.stdout.includes('ops <cmd>'))
    assert.ok(!shortRes.stdout.includes('eval <cmd>'))

    const fullRes = runCli(['--help', '--all'], { cwd: project, env })
    assert.equal(fullRes.status, 0)
    assert.ok(Buffer.byteLength(fullRes.stdout) > 5000)
    assert.ok(fullRes.stdout.includes('Options:'))
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('command groups (asset, remote, ops) list subcommands and forward execution', () => {
  const { root, project, env } = makeTempEnv()
  try {
    runCli(['init', '--scope', 'project'], { cwd: project, env })

    const opsList = runCli(['ops', '--json'], { cwd: project, env })
    assert.equal(opsList.status, 0, opsList.stderr)
    const opsData = JSON.parse(opsList.stdout)
    assert.equal(opsData.group, 'ops')
    assert.equal(opsData.status, 'active')
    assert.ok(opsData.commands.includes('report'))

    const fwd = runCli(['ops', 'doctor', '--json'], { cwd: project, env })
    assert.equal(fwd.status, 0, fwd.stderr)
    assert.ok(JSON.parse(fwd.stdout).adapters)

    const bad = runCli(['ops', 'nope'], { cwd: project, env })
    assert.equal(bad.status, 2)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('external remote provider works via NEBIS_REMOTE_PROVIDER for provider doctor and pull', () => {
  const { root, project, env } = makeTempEnv()
  try {
    runCli(['init', '--scope', 'project'], { cwd: project, env })
    const script = path.join(root, 'fake-provider.mjs')
    fs.writeFileSync(script, `#!/usr/bin/env node
const raw = await new Promise((resolve) => {
  let buf = ''; process.stdin.on('data', (c) => buf += c); process.stdin.on('end', () => resolve(buf));
});
const req = JSON.parse(raw);
if (req.action === 'doctor') {
  console.log(JSON.stringify({ ok: true, checks: [{ id: 'custom-ping', status: 'ok', detail: 'stub ready' }] }));
} else if (req.action === 'query') {
  console.log(JSON.stringify({ ok: true, teamSeen: true, hits: [{ slug: 'team/rule-1', title: 'Rule 1', text: 'Use checklists', score: 0.9, chunk: 0 }] }));
} else {
  console.log(JSON.stringify({ ok: false, detail: 'unsupported' }));
}
`, { mode: 0o755 })

    const extEnv = { ...env, NEBIS_REMOTE_PROVIDER: script }

    const doc = runCli(['remote', 'provider', 'doctor', 'custom', '--json'], { cwd: project, env: extEnv })
    assert.equal(doc.status, 0, doc.stderr)
    const docData = JSON.parse(doc.stdout)
    assert.equal(docData.provider, 'custom')
    assert.equal(docData.ok, true)

    const pull = runCli(['remote', 'pull', 'checklists', '--json'], { cwd: project, env: extEnv })
    assert.equal(pull.status, 0, pull.stderr)
    const pullData = JSON.parse(pull.stdout)
    assert.equal(pullData.provider, 'custom')
    assert.equal(pullData.state, 'answered')
    assert.equal(pullData.hits.length, 1)

    assert.equal(checkConfigValues({ REMOTE_PROVIDER: null }).length, 0)
    assert.equal(checkConfigValues({ REMOTE_PROVIDER: '/usr/local/bin/my-provider' }).length, 0)
    assert.equal(checkConfigValues({ REMOTE_PROVIDER: '' }).length, 1)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('SKILL.md stays compact and references eval-and-governance.md', () => {
  const skill = fs.readFileSync(path.join(REPO, 'packages', 'skill', 'skills', 'nebis', 'SKILL.md'), 'utf8')
  const lineCount = skill.split('\n').length
  assert.ok(lineCount <= 120, `SKILL.md grew too large: ${lineCount} lines`)
  assert.ok(skill.includes('references/eval-and-governance.md'))
  assert.ok(fs.existsSync(path.join(REPO, 'packages', 'skill', 'skills', 'nebis', 'references', 'eval-and-governance.md')))
})

test('remote-provider: publish/verify budgets, ETIMEDOUT -> timedOut:true, and verify strips env', () => {
  assert.ok(EXTERNAL_TIMEOUTS.publish >= 180000, 'publish timeout must exceed a 180s wrapper budget')
  assert.ok(EXTERNAL_TIMEOUTS.verify >= 60000, 'verify timeout must allow multi-query fallback')

  const { root, env } = makeTempEnv()
  try {
    const slow = path.join(root, 'slow-provider.mjs')
    fs.writeFileSync(slow, `#!/usr/bin/env node
setTimeout(() => {}, 10000);
`, { mode: 0o755 })
    const slowProvider = createExternalProvider(slow)
    const timed = slowProvider.publish({ body: 'x', slug: 'nebis/s', type: 'memory', env, timeoutMs: 80 })
    assert.equal(timed.ok, false)
    assert.equal(timed.timedOut, true)
    assert.equal(timed.rc, null)

    const echo = path.join(root, 'echo-provider.mjs')
    fs.writeFileSync(echo, `#!/usr/bin/env node
const raw = await new Promise((resolve) => {
  let buf = ''; process.stdin.on('data', (c) => buf += c); process.stdin.on('end', () => resolve(buf));
});
const req = JSON.parse(raw);
console.log(JSON.stringify({ ok: true, hasEnvKey: Object.prototype.hasOwnProperty.call(req.payload ?? {}, 'env') }));
`, { mode: 0o755 })
    const echoProvider = createExternalProvider(echo)
    const verified = echoProvider.verify({ proposalId: 'p-20261221-001', bodyHash: 'abc', slug: 's', env: { ...env, SECRET_TOKEN: 'do-not-serialize' } })
    assert.equal(verified.ok, true)
    assert.equal(verified.hasEnvKey, false, 'verify must not serialize process env into provider stdin JSON')
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('provider list folds multiline external label and command in text output', () => {
  const { root, project, env } = makeTempEnv()
  try {
    runCli(['init', '--scope', 'project'], { cwd: project, env })
    const script = path.join(root, 'multiline-provider.mjs')
    fs.writeFileSync(script, `#!/usr/bin/env node
const raw = await new Promise((resolve) => {
  let buf = ''; process.stdin.on('data', (c) => buf += c); process.stdin.on('end', () => resolve(buf));
});
const req = JSON.parse(raw);
if (req.action === 'detect') {
  console.log(JSON.stringify({
    available: true,
    label: 'LineOne\\nFAKE_LINE',
    wrappers: { publish: '/tmp/bin\\nFAKE_CMD' },
  }));
} else {
  console.log(JSON.stringify({ ok: true, checks: [] }));
}
`, { mode: 0o755 })
    const extEnv = { ...env, NEBIS_REMOTE_PROVIDER: script }
    const textRes = runCli(['remote', 'provider', 'list'], { cwd: project, env: extEnv })
    assert.equal(textRes.status, 0, textRes.stderr)
    assert.ok(!textRes.stdout.split('\n').some((line) => line.startsWith('FAKE_LINE') || line.startsWith('FAKE_CMD')))
    assert.ok(textRes.stdout.includes('LineOne FAKE_LINE'))

    const jsonRes = runCli(['remote', 'provider', 'list', '--json'], { cwd: project, env: extEnv })
    assert.equal(jsonRes.status, 0, jsonRes.stderr)
    assert.equal(JSON.parse(jsonRes.stdout).providers[0].label, 'LineOne\nFAKE_LINE')
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('risk and export discover third-party protectedPaths and exportTargets dynamically from cwd and kernelRoot', () => {
  const { root } = makeTempEnv()
  try {
    const cwdHost = path.join(root, 'cwd-project')
    const kernelRoot = path.join(root, 'fake-kernel')
    const emptyCwd = path.join(root, 'empty-cwd')
    fs.mkdirSync(path.join(cwdHost, 'node_modules', 'acme-host'), { recursive: true })
    fs.mkdirSync(path.join(kernelRoot, 'node_modules', 'kernel-host'), { recursive: true })
    fs.mkdirSync(emptyCwd, { recursive: true })

    fs.writeFileSync(path.join(cwdHost, 'node_modules', 'acme-host', 'nebis-adapter.json'), JSON.stringify({
      id: 'acme-host',
      label: 'Acme Host',
      tier: 'T1',
      protectedPaths: ['.acme/policy/'],
    }))
    fs.writeFileSync(path.join(kernelRoot, 'node_modules', 'kernel-host', 'nebis-adapter.json'), JSON.stringify({
      id: 'kernel-host',
      label: 'Kernel Host',
      tier: 'T1',
      protectedPaths: ['.kernel-host/guard/'],
      exportTargets: { project: ['.kernel-host', 'skills'], user: ['.kernel-host', 'skills'] },
    }))

    const cwdProposal = { scope: 'memory', action: 'add', target: '.acme/policy/rules.json', claim: 'test', confidence: 'high', evidence: [] }
    assert.equal(touchesProtected(cwdProposal, { cwd: cwdHost }), true)
    assert.throws(() => classify(cwdProposal, {}, {}, { cwd: cwdHost }), RiskError)
    assert.equal(touchesProtected(cwdProposal, { cwd: emptyCwd }), false)

    const kernelProposal = { scope: 'memory', action: 'add', target: '.kernel-host/guard/config.yml', claim: 'test', confidence: 'high', evidence: [] }
    assert.equal(touchesProtected(kernelProposal, { cwd: emptyCwd, kernelRoot }), true)

    const targets = skillTargets({ cwd: emptyCwd, kernelRoot })
    assert.ok(targets.some((t) => t.id === 'kernel-host'), 'skillTargets must discover exportTargets under kernelRoot')
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('withFileLock: holds across async work, releases on reject, and fails fast on same-process re-entry', async () => {
  const { root } = makeTempEnv()
  try {
    const lock = path.join(root, '.lock')
    // Async callback keeps the lock until the promise resolves and fails fast on same-process contention.
    let releaseGate
    const gate = new Promise((resolve) => { releaseGate = resolve })
    const inFlight = withFileLock(lock, async () => {
      assert.equal(fs.existsSync(lock), true, 'lock exists while async callback is running')
      await gate
      return 'done'
    })
    assert.equal(fs.existsSync(lock), true, 'lock stays held before promise settles')
    const started = Date.now()
    assert.throws(
      () => withFileLock(lock, () => 'nested', { timeoutMs: 2000 }),
      /lock already held by this process/,
    )
    assert.ok(Date.now() - started < 500, 'same-process contention must fail fast instead of blocking the event loop')
    releaseGate()
    assert.equal(await inFlight, 'done')
    assert.equal(fs.existsSync(lock), false, 'lock is removed after async callback resolves')

    // Async rejection must also release the lock cleanly.
    await assert.rejects(
      () => withFileLock(lock, async () => {
        await Promise.resolve()
        throw new Error('boom')
      }),
      /boom/,
    )
    assert.equal(fs.existsSync(lock), false, 'lock is removed after async callback rejects')
    assert.equal(withFileLock(lock, () => 'after-reject'), 'after-reject')
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})
