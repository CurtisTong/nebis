import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import { createUiServer } from '../ui/server.mjs'

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..')
const BIN = path.join(REPO, 'packages', 'cli', 'bin', 'nebis.mjs')
const DIR_PROVIDER = path.join(REPO, 'packages', 'cli', 'examples', 'remote-provider-dir.mjs')

function makeTempEnv() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nebis-p1-'))
  const home = path.join(root, 'home')
  const project = path.join(root, 'project')
  const remoteDir = path.join(root, 'remote')
  fs.mkdirSync(home, { recursive: true })
  fs.mkdirSync(project, { recursive: true })
  const env = { ...process.env, HOME: home, USERPROFILE: home }
  delete env.NEBIS_TEAM_DIR
  delete env.DSH_PROFILE_DIR
  delete env.NEBIS_REMOTE_PROVIDER
  delete env.NEBIS_REMOTE_DIR
  return { root, home, project, remoteDir, env }
}

function runCli(args, { cwd, env, input } = {}) {
  return spawnSync(process.execPath, [BIN, ...args], { cwd, env, input, encoding: 'utf8' })
}

test('reference directory remote provider completes doctor, publish, verify, and pull end-to-end', () => {
  const { root, project, remoteDir, env } = makeTempEnv()
  try {
    const extEnv = { ...env, NEBIS_REMOTE_PROVIDER: DIR_PROVIDER, NEBIS_REMOTE_DIR: remoteDir }
    runCli(['init', '--scope', 'project'], { cwd: project, env: extEnv })

    // Record + propose + accept a memory claim
    const rec = JSON.stringify({
      tool: 'claude-code',
      session: 's-pub-1',
      outcome: 'partial',
      signals: [{ type: 'S2', name: 'user_correction', count: 1, refs: ['Always state tax on quotes.'] }],
    })
    assert.equal(runCli(['record', '--source', 'plugin', '--scope', 'project'], { cwd: project, env: extEnv, input: rec }).status, 0)

    const propFile = path.join(root, 'prop.json')
    fs.writeFileSync(propFile, JSON.stringify({
      id: 'p-20261218-101',
      scope: 'memory',
      action: 'add',
      target: 'memory.jsonl',
      confidence: 'high',
      kind: 'rule',
      claim: 'Always state tax status and validity window on external quotes.',
      evidence: [{ session: 's-pub-1', step: 1, signal: 'S2' }],
    }))
    assert.equal(runCli(['propose', '--file', propFile, '--scope', 'project'], { cwd: project, env: extEnv }).status, 0)
    assert.equal(runCli(['proposal', 'accept', 'p-20261218-101', '--scope', 'project'], { cwd: project, env: extEnv }).status, 0)

    // Doctor
    const doc = runCli(['remote', 'provider', 'doctor', 'custom', '--json'], { cwd: project, env: extEnv })
    assert.equal(doc.status, 0, doc.stderr)
    assert.equal(JSON.parse(doc.stdout).ok, true)

    // Publish --write
    const pub = runCli(['remote', 'publish', 'p-20261218-101', '--write', '--scope', 'project', '--json'], { cwd: project, env: extEnv })
    assert.equal(pub.status, 0, pub.stderr)
    const pubData = JSON.parse(pub.stdout)
    assert.equal(pubData.verified?.state ?? pubData.job?.state, 'verified')

    // Pull query finds the published page
    const pull = runCli(['remote', 'pull', 'validity', '--scope', 'project', '--json'], { cwd: project, env: extEnv })
    assert.equal(pull.status, 0, pull.stderr)
    const pullData = JSON.parse(pull.stdout)
    assert.equal(pullData.provider, 'custom')
    assert.equal(pullData.state, 'answered')
    assert.equal(pullData.hits.length, 1)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('local UI write-back bridge server enforces origin/header checks and writes pending drafts', async (t) => {
  const { root, project, env } = makeTempEnv()
  const prevHome = process.env.HOME
  const prevUserProfile = process.env.USERPROFILE
  process.env.HOME = env.HOME
  process.env.USERPROFILE = env.USERPROFILE
  runCli(['init', '--scope', 'project'], { cwd: project, env })

  const ui = createUiServer({ cwd: project, scope: 'project', locale: 'zh' })
  let info
  try {
    info = await ui.listen(0)
  } catch (err) {
    if (err.code === 'EPERM' || err.code === 'EACCES') {
      t.skip(`loopback listen restricted in this environment (${err.code})`)
      process.env.HOME = prevHome
      process.env.USERPROFILE = prevUserProfile
      fs.rmSync(root, { recursive: true, force: true })
      return
    }
    throw err
  }

  try {
    // 1. HTML includes bridge script
    const htmlRes = await fetch(`${info.url}/`)
    assert.equal(htmlRes.status, 200)
    const html = await htmlRes.text()
    assert.ok(html.includes('/bridge.js'))

    // 2. Cross-origin rejected
    const xOrigin = await fetch(`${info.url}/api/capture`, {
      method: 'POST',
      headers: { origin: 'http://evil.example', 'content-type': 'application/json', 'x-nebis-ui': '1' },
      body: JSON.stringify({ claim: 'nope' }),
    })
    assert.equal(xOrigin.status, 403)

    // 3. Missing X-Nebis-UI header rejected
    const noHdr = await fetch(`${info.url}/api/capture`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ claim: 'nope' }),
    })
    assert.equal(noHdr.status, 403)

    // 4. Valid capture writes pending proposal (never auto-merges) and can be accepted without --force
    const capRes = await fetch(`${info.url}/api/capture`, {
      method: 'POST',
      headers: { origin: info.url, 'content-type': 'application/json', 'x-nebis-ui': '1' },
      body: JSON.stringify({ claim: '周报先写阻塞项再写进展', tool: 'ui-manual' }),
    })
    assert.equal(capRes.status, 200)
    const capData = await capRes.json()
    assert.equal(capData.source, 'human')
    assert.equal(capData.written.proposals.length, 1)
    const id = capData.written.proposals[0]

    const accRes = await fetch(`${info.url}/api/accept`, {
      method: 'POST',
      headers: { origin: info.url, 'content-type': 'application/json', 'x-nebis-ui': '1' },
      body: JSON.stringify({ id }),
    })
    assert.equal(accRes.status, 200)
    const accData = await accRes.json()
    assert.equal(accData.applied, true)
    assert.equal(fs.readdirSync(path.join(project, '.nebis', 'proposals', 'pending')).length, 0)

    // 5. Reject moves proposal out of pending
    const cap2 = await fetch(`${info.url}/api/capture`, {
      method: 'POST',
      headers: { origin: info.url, 'content-type': 'application/json', 'x-nebis-ui': '1' },
      body: JSON.stringify({ claim: '临时测试草稿待拒绝', tool: 'ui-manual' }),
    })
    assert.equal(cap2.status, 200)
    const id2 = (await cap2.json()).written.proposals[0]
    const rejRes = await fetch(`${info.url}/api/reject`, {
      method: 'POST',
      headers: { origin: info.url, 'content-type': 'application/json', 'x-nebis-ui': '1' },
      body: JSON.stringify({ id: id2, reason: 'test cleanup' }),
    })
    assert.equal(rejRes.status, 200)
    assert.equal(fs.readdirSync(path.join(project, '.nebis', 'proposals', 'pending')).length, 0)
  } finally {
    await ui.close()
    process.env.HOME = prevHome
    process.env.USERPROFILE = prevUserProfile
    fs.rmSync(root, { recursive: true, force: true })
  }
})
