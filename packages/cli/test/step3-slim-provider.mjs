import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import { checkConfigValues } from '../src/risk.mjs'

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
    assert.ok(shortRes.stdout.includes('eval <cmd>'))

    const fullRes = runCli(['--help', '--all'], { cwd: project, env })
    assert.equal(fullRes.status, 0)
    assert.ok(Buffer.byteLength(fullRes.stdout) > 10000)
    assert.ok(fullRes.stdout.includes('Options:'))
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('command groups (asset, eval, remote, ops) list subcommands and forward execution', () => {
  const { root, project, env } = makeTempEnv()
  try {
    runCli(['init', '--scope', 'project'], { cwd: project, env })

    const evalList = runCli(['eval', '--json'], { cwd: project, env })
    assert.equal(evalList.status, 0, evalList.stderr)
    const evalData = JSON.parse(evalList.stdout)
    assert.equal(evalData.group, 'eval')
    assert.equal(evalData.status, 'frozen')
    assert.ok(evalData.commands.includes('cost'))

    const fwd = runCli(['ops', 'doctor', '--json'], { cwd: project, env })
    assert.equal(fwd.status, 0, fwd.stderr)
    assert.ok(JSON.parse(fwd.stdout).adapters)

    const bad = runCli(['eval', 'nope'], { cwd: project, env })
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
