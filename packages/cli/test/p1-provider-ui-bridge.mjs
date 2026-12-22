import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import { createExternalProvider } from '../src/remote-provider.mjs'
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

    // Provider list still reports generic info: publish, not the removed put alias.
    const list = runCli(['remote', 'provider', 'list', '--json'], { cwd: project, env: extEnv })
    assert.equal(list.status, 0, list.stderr)
    const custom = JSON.parse(list.stdout).providers.find((provider) => provider.id === 'custom')
    assert.ok(custom, 'external provider is listed')
    assert.equal(custom.capabilities.publish, true)
    assert.equal('put' in custom.capabilities, false)
    assert.equal('put' in custom.wrappers, false)
    assert.equal('put' in custom.wrappers.configured, false)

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
    assert.equal(pullData.hits[0].score, 1)
    assert.equal(pullData.hits[0].chunkIndex, 0)
    assert.match(pullData.hits[0].text, /validity/i)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('remote-provider/v1 contract exposes publish and not put', () => {
  const provider = createExternalProvider(DIR_PROVIDER)
  assert.equal(typeof provider.publish, 'function')
  assert.equal(provider.put, undefined)
  assert.equal(provider.CAPABILITIES.publish, true)
  assert.equal('put' in provider.CAPABILITIES, false)
  const detected = provider.detect({ env: process.env })
  assert.equal(detected.wrappers.publish, DIR_PROVIDER)
  assert.equal('put' in detected.wrappers, false)
  assert.equal('put' in detected.wrappers.configured, false)

  function assertActionEnum(line) {
    const value = /"action":\s*(.+?),\s*"payload"/.exec(line)?.[1]
    assert.ok(value, `action enum not found: ${line}`)
    const actions = value.replaceAll('"', '').split('|').map((action) => action.trim())
    assert.ok(actions.includes('publish'), `publish is not an action: ${value}`)
    assert.ok(!actions.includes('put'), `put is still an action: ${value}`)
  }

  // Both protocol action enums name publish and not put.
  const source = fs.readFileSync(path.join(REPO, 'packages', 'cli', 'src', 'remote-provider.mjs'), 'utf8')
  const sourceEnum = source.split('\n').find((line) => line.includes('"action"'))
  assertActionEnum(sourceEnum)
  const doc = fs.readFileSync(path.join(REPO, 'packages', 'skill', 'skills', 'nebis', 'references', 'team-provider.md'), 'utf8')
  const docEnum = doc.split('\n').find((line) => line.includes('"action"'))
  assertActionEnum(docEnum)

  // The reference provider rejects the removed action instead of treating it as publish.
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nebis-provider-contract-'))
  try {
    const remoteDir = path.join(root, 'remote')
    const req = JSON.stringify({ schema: 1, action: 'put', payload: { slug: 'nebis/should-not-exist', body: '# nope' } })
    const res = spawnSync(process.execPath, [DIR_PROVIDER], {
      input: req,
      encoding: 'utf8',
      env: { ...process.env, NEBIS_REMOTE_DIR: remoteDir },
    })
    assert.equal(res.status, 0, res.stderr)
    const reply = JSON.parse(res.stdout)
    assert.equal(reply.ok, false)
    assert.match(reply.detail, /unsupported action: put/)
    assert.equal(fs.existsSync(remoteDir), false)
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
    assert.ok(html.includes('id="modal-export"'))
    const bridgeRes = await fetch(`${info.url}/bridge.js`)
    assert.equal(bridgeRes.status, 200)
    const bridgeJs = await bridgeRes.text()
    assert.match(bridgeJs, /exportPlan: function/)
    assert.match(bridgeJs, /exportNow: function \(\) \{ return post\('\/api\/export', \{ write: true \}\); \}/)
    const tokenMatch = /var token = "([a-f0-9]+)"/.exec(bridgeJs)
    assert.ok(tokenMatch, 'the bridge script must carry the per-server token')
    const token = tokenMatch[1]

    // 2. A missing token or a foreign Host is rejected, including reads.
    const noToken = await fetch(`${info.url}/api/data`, { headers: { origin: info.url, 'x-nebis-ui': '1' } })
    assert.equal(noToken.status, 403)
    const rebinding = await new Promise((resolve, reject) => {
      const req = http.get(
        { hostname: '127.0.0.1', port: info.port, path: '/api/data', headers: { host: `evil.example:${info.port}`, 'x-nebis-ui-token': token } },
        (res) => { res.resume(); resolve(res.statusCode) },
      )
      req.on('error', reject)
    })
    assert.equal(rebinding, 403)

    // 3. Cross-origin rejected
    const xOrigin = await fetch(`${info.url}/api/capture`, {
      method: 'POST',
      headers: { origin: 'http://evil.example', 'content-type': 'application/json', 'x-nebis-ui': '1', 'x-nebis-ui-token': token },
      body: JSON.stringify({ claim: 'nope' }),
    })
    assert.equal(xOrigin.status, 403)

    // 3. Missing X-Nebis-UI header rejected
    const noHdr = await fetch(`${info.url}/api/capture`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-nebis-ui-token': token },
      body: JSON.stringify({ claim: 'nope' }),
    })
    assert.equal(noHdr.status, 403)

    // 4. Valid capture (with applicability bounds) writes pending proposal, surfaces bounds in /api/data,
    //    accepts without --force, and exports nebis-memory with bounds.
    const capRes = await fetch(`${info.url}/api/capture`, {
      method: 'POST',
      headers: { origin: info.url, 'content-type': 'application/json', 'x-nebis-ui': '1', 'x-nebis-ui-token': token },
      body: JSON.stringify({
        claim: '周报先写阻塞项再写进展',
        when: '跨部门研发周报',
        notWhen: '日常站会口头同步',
        tags: ['weekly', 'docs'],
        validUntil: '2099-12-31',
        tool: 'ui-manual',
      }),
    })
    assert.equal(capRes.status, 200)
    const capData = await capRes.json()
    assert.equal(capData.source, 'human')
    assert.equal(capData.written.proposals.length, 1)
    const id = capData.written.proposals[0]

    const dataRes = await fetch(`${info.url}/api/data`, {
      headers: { origin: info.url, 'x-nebis-ui': '1', 'x-nebis-ui-token': token },
    })
    assert.equal(dataRes.status, 200)
    const dataPayload = await dataRes.json()
    const pendingItem = dataPayload.pending.find((p) => p.id === id)
    assert.ok(pendingItem)
    assert.equal(pendingItem.when, '跨部门研发周报')
    assert.equal(pendingItem.notWhen, '日常站会口头同步')
    assert.deepEqual(pendingItem.tags, ['weekly', 'docs'])
    assert.equal(pendingItem.validUntil, '2099-12-31')

    const accRes = await fetch(`${info.url}/api/accept`, {
      method: 'POST',
      headers: { origin: info.url, 'content-type': 'application/json', 'x-nebis-ui': '1', 'x-nebis-ui-token': token },
      body: JSON.stringify({ id }),
    })
    assert.equal(accRes.status, 200)
    const accData = await accRes.json()
    assert.equal(accData.applied, true)
    assert.equal(fs.readdirSync(path.join(project, '.nebis', 'proposals', 'pending')).length, 0)

    const memorySkillFile = path.join(project, '.nebis', 'skills', 'nebis-memory', 'SKILL.md')
    assert.equal(fs.existsSync(memorySkillFile), false)
    const previewRes = await fetch(`${info.url}/api/export`, {
      method: 'POST',
      headers: { origin: info.url, 'content-type': 'application/json', 'x-nebis-ui': '1', 'x-nebis-ui-token': token },
      body: JSON.stringify({}),
    })
    assert.equal(previewRes.status, 200)
    const preview = await previewRes.json()
    assert.equal(preview.dryRun, true)
    assert.equal(preview.memory.wouldWrite, true)
    assert.equal(fs.existsSync(memorySkillFile), false, 'export preview must not write nebis-memory')

    const expRes = await fetch(`${info.url}/api/export`, {
      method: 'POST',
      headers: { origin: info.url, 'content-type': 'application/json', 'x-nebis-ui': '1', 'x-nebis-ui-token': token },
      body: JSON.stringify({ write: true }),
    })
    assert.equal(expRes.status, 200)
    const expData = await expRes.json()
    assert.equal(expData.dryRun, false)
    assert.equal(expData.memory.written, true)
    const memSkill = fs.readFileSync(memorySkillFile, 'utf8')
    assert.ok(memSkill.includes('(when: 跨部门研发周报)'), memSkill)
    assert.ok(memSkill.includes('(not: 日常站会口头同步)'), memSkill)

    // 4b. A conflict is still previewable; the write is refused with a clear error.
    const conflictDir = path.join(project, '.claude', 'skills', 'nebis-memory')
    fs.mkdirSync(conflictDir, { recursive: true })
    fs.writeFileSync(path.join(conflictDir, 'SKILL.md'), 'handwritten')
    const conflictPreviewRes = await fetch(`${info.url}/api/export`, {
      method: 'POST',
      headers: { origin: info.url, 'content-type': 'application/json', 'x-nebis-ui': '1', 'x-nebis-ui-token': token },
      body: JSON.stringify({}),
    })
    assert.equal(conflictPreviewRes.status, 200)
    const conflictPreview = await conflictPreviewRes.json()
    assert.equal(conflictPreview.dryRun, true)
    assert.ok(conflictPreview.plans.some((p) => p.action === 'conflict'), JSON.stringify(conflictPreview.plans))
    const conflictRes = await fetch(`${info.url}/api/export`, {
      method: 'POST',
      headers: { origin: info.url, 'content-type': 'application/json', 'x-nebis-ui': '1', 'x-nebis-ui-token': token },
      body: JSON.stringify({ write: true }),
    })
    assert.equal(conflictRes.status, 400)
    const conflictData = await conflictRes.json()
    assert.match(conflictData.error, /refused/i)

    // 5. Reject moves proposal out of pending
    const cap2 = await fetch(`${info.url}/api/capture`, {
      method: 'POST',
      headers: { origin: info.url, 'content-type': 'application/json', 'x-nebis-ui': '1', 'x-nebis-ui-token': token },
      body: JSON.stringify({ claim: '临时测试草稿待拒绝', tool: 'ui-manual' }),
    })
    assert.equal(cap2.status, 200)
    const id2 = (await cap2.json()).written.proposals[0]
    const rejRes = await fetch(`${info.url}/api/reject`, {
      method: 'POST',
      headers: { origin: info.url, 'content-type': 'application/json', 'x-nebis-ui': '1', 'x-nebis-ui-token': token },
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
