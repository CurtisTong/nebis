import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import { createExternalProvider } from '../dist/remote-provider.js'
import { memoryHash } from '../dist/store.js'
import { sha256 } from '../dist/util.js'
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
  const source = fs.readFileSync(path.join(REPO, 'packages', 'cli', 'src', 'remote-provider.ts'), 'utf8')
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
    // 1. HTML includes bridge script + clickjacking / CORP headers
    const htmlRes = await fetch(`${info.url}/`)
    assert.equal(htmlRes.status, 200)
    assert.equal(htmlRes.headers.get('x-frame-options'), 'DENY')
    assert.equal(htmlRes.headers.get('cross-origin-resource-policy'), 'same-origin')
    assert.match(String(htmlRes.headers.get('content-security-policy') ?? ''), /frame-ancestors 'none'/)
    const html = await htmlRes.text()
    assert.ok(html.includes('/bridge.js'))
    assert.ok(html.includes('id="modal-export"'))
    const crossSiteBridge = await fetch(`${info.url}/bridge.js`, { headers: { 'sec-fetch-site': 'cross-site' } })
    assert.equal(crossSiteBridge.status, 403)
    const bridgeRes = await fetch(`${info.url}/bridge.js`, { headers: { 'sec-fetch-site': 'same-origin' } })
    assert.equal(bridgeRes.status, 200)
    assert.equal(bridgeRes.headers.get('cross-origin-resource-policy'), 'same-origin')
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


test('SPEC-14: UI bridge govern and audit rollback enforce two-step preview/apply with reviewToken and snapshot checks', async (t) => {
  const { root, project, env } = makeTempEnv()
  const prevHome = process.env.HOME
  const prevUserProfile = process.env.USERPROFILE
  process.env.HOME = env.HOME
  process.env.USERPROFILE = env.USERPROFILE
  runCli(['init', '--scope', 'project'], { cwd: project, env })
  const store = path.join(project, '.nebis')
  const nowIso = new Date().toISOString()
  const oldIso = new Date(Date.now() - 10 * 86400000).toISOString()
  const future = new Date(Date.now() + 30 * 86400000).toISOString().slice(0, 10)
  const governRow = { id: 'm-govern', scope: 'project', status: 'merged', kind: 'rule', claim: 'Governed rule.', ts: nowIso,
    evidence: [{ session: 's-g', step: 1, signal: 'S1' }] }
  const oldRow = { id: 'm-old', scope: 'project', status: 'merged', kind: 'rule', claim: 'Old audit rule.', ts: oldIso, evidence: [] }
  fs.writeFileSync(path.join(store, 'memory.jsonl'), [governRow, oldRow].map((row) => JSON.stringify(row)).join('\n') + '\n')
  const governId = `memory:m-govern@${memoryHash(governRow)}`
  const memoryFile = path.join(store, 'memory.jsonl')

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
    const bridgeJs = await (await fetch(`${info.url}/bridge.js`)).text()
    for (const method of ['governPreview', 'governApply', 'rollbackPreview', 'rollbackApply']) {
      assert.match(bridgeJs, new RegExp(method + ': function'))
    }
    const token = /var token = "([a-f0-9]+)"/.exec(bridgeJs)[1]
    const headers = { origin: info.url, 'content-type': 'application/json', 'x-nebis-ui': '1', 'x-nebis-ui-token': token }
    const post = async (url, body, override = headers) => fetch(`${info.url}${url}`, { method: 'POST', headers: override, body: JSON.stringify(body) })
    const lines = () => fs.readFileSync(memoryFile, 'utf8').trim().split('\n').map((line) => JSON.parse(line))

    // Reject malformed inputs and unknown fields (including force) before invoking the CLI.
    for (const bad of [
      { id: 'memory:x@aaaa', action: 'pause', reason: 'bad' },
      { id: governId, action: 'restore', reason: 'not in whitelist' },
      { id: governId, action: 'pause', reason: 'force attempt', force: true },
      { id: governId, action: 'pause', reason: '' },
      { id: governId, action: 'revise', reason: 'missing text' },
      { id: governId, action: 'pause', reason: 'unknown', text: 'x' },
      { id: 'memory:x@' + 'a'.repeat(12) + '; rm -rf /', action: 'pause', reason: 'inject' },
    ]) {
      const res = await post('/api/knowledge/govern/preview', bad)
      assert.equal(res.status, 400, JSON.stringify(bad))
    }
    const crossOrigin = await post('/api/knowledge/govern/preview', { id: governId, action: 'pause', reason: 'x' },
      { ...headers, origin: 'http://evil.example' })
    assert.equal(crossOrigin.status, 403)

    // Govern preview does not write; apply requires the issued reviewToken.
    const before = fs.readFileSync(memoryFile, 'utf8')
    const previewRes = await post('/api/knowledge/govern/preview', { id: governId, action: 'pause', reason: 'temporary pause' })
    assert.equal(previewRes.status, 200)
    const preview = await previewRes.json()
    assert.equal(preview.written, false)
    assert.match(preview.reviewToken, /^[a-f0-9]{64}$/)
    assert.equal(fs.readFileSync(memoryFile, 'utf8'), before)
    assert.equal((await post('/api/knowledge/govern/apply', { id: governId, action: 'pause', reason: 'temporary pause' })).status, 400)
    assert.equal((await post('/api/knowledge/govern/apply', { id: governId, action: 'pause', reason: 'temporary pause', reviewToken: '0'.repeat(64) })).status, 400)
    const applyRes = await post('/api/knowledge/govern/apply', { id: governId, action: 'pause', reason: 'temporary pause', reviewToken: preview.reviewToken })
    assert.equal(applyRes.status, 200)
    assert.equal((await applyRes.json()).written, true)
    const knowledge = JSON.parse(runCli(['knowledge', '--scope', 'project', '--json'], { cwd: project, env }).stdout)
    assert.ok(knowledge.governance.policies.some((item) => item.id === governId))

    // Revise expiry only via preview/apply.
    const reviseRes = await post('/api/knowledge/govern/preview', { id: governId, action: 'revise', reason: 'extend expiry', validUntil: future })
    assert.equal(reviseRes.status, 200)
    const revisePreview = await reviseRes.json()
    const reviseApply = await post('/api/knowledge/govern/apply', { id: governId, action: 'revise', reason: 'extend expiry', validUntil: future, reviewToken: revisePreview.reviewToken })
    assert.equal(reviseApply.status, 200)
    assert.ok(lines().some((row) => row.claim === 'Governed rule.' && row.validUntil === future))

    // Audit rollback preview returns candidates + snapshot hash + one-time token.
    const rbPreviewRes = await post('/api/audit/rollback/preview', {})
    assert.equal(rbPreviewRes.status, 200)
    const rbPreview = await rbPreviewRes.json()
    assert.ok(rbPreview.candidates.some((row) => row.id === 'm-old'))
    assert.match(rbPreview.reviewToken, /^[a-f0-9]{64}$/)
    assert.match(rbPreview.snapshotHash, /^[a-f0-9]{64}$/)
    assert.equal(lines().find((row) => row.id === 'm-old').status, 'merged')
    assert.equal((await post('/api/audit/rollback/apply', {})).status, 400)
    assert.equal((await post('/api/audit/rollback/apply', { reviewToken: rbPreview.reviewToken, force: true })).status, 400)
    assert.equal((await post('/api/audit/rollback/apply', { reviewToken: '0'.repeat(64) })).status, 400)

    // Snapshot drift rejects with 409 and does not write.
    const extraOld = { id: 'm-old-2', scope: 'project', status: 'merged', kind: 'rule', claim: 'Another old rule.',
      ts: new Date(Date.now() - 12 * 86400000).toISOString(), evidence: [] }
    fs.appendFileSync(memoryFile, JSON.stringify(extraOld) + '\n')
    const drifted = await post('/api/audit/rollback/apply', { reviewToken: rbPreview.reviewToken })
    assert.equal(drifted.status, 409)
    assert.equal(lines().find((row) => row.id === 'm-old').status, 'merged')

    // Fresh preview then apply succeeds and the token cannot be replayed.
    const rbPreview2 = await (await post('/api/audit/rollback/preview', {})).json()
    const rbApply = await post('/api/audit/rollback/apply', { reviewToken: rbPreview2.reviewToken })
    assert.equal(rbApply.status, 200)
    assert.notEqual(lines().find((row) => row.id === 'm-old').status, 'merged')
    assert.equal((await post('/api/audit/rollback/apply', { reviewToken: rbPreview2.reviewToken })).status, 400)
  } finally {
    await ui.close()
    process.env.HOME = prevHome
    process.env.USERPROFILE = prevUserProfile
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('SPEC-14: audit rollback snapshot covers audited claim and usage changes', async (t) => {
  const { root, project, env } = makeTempEnv()
  const prevHome = process.env.HOME
  const prevUserProfile = process.env.USERPROFILE
  process.env.HOME = env.HOME
  process.env.USERPROFILE = env.USERPROFILE
  const init = runCli(['init', '--scope', 'project'], { cwd: project, env })
  assert.equal(init.status, 0, init.stderr)
  const store = path.join(project, '.nebis')
  const memoryFile = path.join(store, 'memory.jsonl')
  const entry = {
    id: 'm-snapshot', scope: 'project', status: 'merged', kind: 'rule', claim: 'REVIEWED CLAIM',
    ts: new Date(Date.now() - 40 * 86400000).toISOString(),
    validUntil: new Date(Date.now() - 86400000).toISOString().slice(0, 10),
    evidence: [],
  }
  fs.writeFileSync(memoryFile, JSON.stringify(entry) + '\n')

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
    const bridgeJs = await (await fetch(`${info.url}/bridge.js`)).text()
    const token = /var token = "([a-f0-9]+)"/.exec(bridgeJs)[1]
    const headers = { origin: info.url, 'content-type': 'application/json', 'x-nebis-ui': '1', 'x-nebis-ui-token': token }
    const post = async (url, body) => fetch(`${info.url}${url}`, { method: 'POST', headers, body: JSON.stringify(body) })
    const row = () => JSON.parse(fs.readFileSync(memoryFile, 'utf8').trim())

    const first = await (await post('/api/audit/rollback/preview', {})).json()
    assert.ok(first.candidates.some((item) => item.id === 'm-snapshot' && item.claim === 'REVIEWED CLAIM' && item.used === false))

    // The reviewer approved the old claim. Moving the expiry to the same
    // lifecycle while replacing that claim must invalidate the token.
    fs.writeFileSync(memoryFile, JSON.stringify({ ...entry, claim: 'UNREVIEWED NEW CLAIM' }) + '\n')
    const changedClaim = await post('/api/audit/rollback/apply', { reviewToken: first.reviewToken })
    assert.equal(changedClaim.status, 409)
    assert.equal(row().status, 'merged')

    const second = await (await post('/api/audit/rollback/preview', {})).json()
    assert.ok(second.candidates.some((item) => item.id === 'm-snapshot' && item.claim === 'UNREVIEWED NEW CLAIM' && item.used === false))
    fs.appendFileSync(path.join(store, 'usage.jsonl'), JSON.stringify({
      ts: new Date().toISOString(), scope: 'project', kind: 'memory', name: 'm-snapshot',
    }) + '\n')
    const changedUse = await post('/api/audit/rollback/apply', { reviewToken: second.reviewToken })
    assert.equal(changedUse.status, 409)
    assert.equal(row().status, 'merged')
  } finally {
    await ui.close()
    process.env.HOME = prevHome
    process.env.USERPROFILE = prevUserProfile
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('SPEC-14: audit rollback reviewToken stays bound to the resolved scope and root', async (t) => {
  const { root, home, env } = makeTempEnv()
  const prevHome = process.env.HOME
  const prevUserProfile = process.env.USERPROFILE
  process.env.HOME = env.HOME
  process.env.USERPROFILE = env.USERPROFILE
  const work = path.join(home, 'work')
  fs.mkdirSync(work, { recursive: true })
  const init = runCli(['init', '--scope', 'user'], { cwd: work, env })
  assert.equal(init.status, 0, init.stderr)
  const old = 40 * 86400000
  const entry = {
    id: 'm-scope', scope: 'user', status: 'merged', kind: 'rule', claim: 'Scoped rule.',
    ts: new Date(Date.now() - old).toISOString(),
    validUntil: new Date(Date.now() - 86400000).toISOString().slice(0, 10),
    evidence: [],
  }
  const userFile = path.join(home, '.nebis', 'memory.jsonl')
  fs.writeFileSync(userFile, JSON.stringify(entry) + '\n')
  const ui = createUiServer({ cwd: work, scope: null, locale: 'zh' })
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
    const bridgeJs = await (await fetch(`${info.url}/bridge.js`)).text()
    const token = /var token = "([a-f0-9]+)"/.exec(bridgeJs)[1]
    const headers = { origin: info.url, 'content-type': 'application/json', 'x-nebis-ui': '1', 'x-nebis-ui-token': token }
    const post = async (url, body) => fetch(`${info.url}${url}`, { method: 'POST', headers, body: JSON.stringify(body) })

    const preview = await (await post('/api/audit/rollback/preview', {})).json()
    assert.ok(preview.candidates.some((item) => item.id === 'm-scope'))

    // The default scope was user when the preview was taken. Creating the
    // project store changes the default to project; the old token must not be
    // usable against that other store, even when its rows look identical.
    fs.mkdirSync(path.join(work, '.nebis'), { recursive: true })
    const projectFile = path.join(work, '.nebis', 'memory.jsonl')
    fs.writeFileSync(projectFile, JSON.stringify({ ...entry, scope: 'project' }) + '\n')
    const applied = await post('/api/audit/rollback/apply', { reviewToken: preview.reviewToken })
    assert.equal(applied.status, 409)
    assert.equal(JSON.parse(fs.readFileSync(userFile, 'utf8')).status, 'merged')
    assert.equal(JSON.parse(fs.readFileSync(projectFile, 'utf8')).status, 'merged')
    fs.rmSync(path.join(work, '.nebis'), { recursive: true, force: true })

    // Also bind the resolved root when scope stays user. Moving HOME changes
    // which user store the CLI would read, so a preview from the old root
    // cannot apply to the new one.
    const otherHome = path.join(root, 'other-home')
    fs.mkdirSync(otherHome, { recursive: true })
    const secondPreview = await (await post('/api/audit/rollback/preview', {})).json()
    assert.ok(secondPreview.candidates.some((item) => item.id === 'm-scope'))
    process.env.HOME = otherHome
    process.env.USERPROFILE = otherHome
    const movedHome = await post('/api/audit/rollback/apply', { reviewToken: secondPreview.reviewToken })
    assert.equal(movedHome.status, 409)
    assert.equal(JSON.parse(fs.readFileSync(userFile, 'utf8')).status, 'merged')
  } finally {
    await ui.close()
    process.env.HOME = prevHome
    process.env.USERPROFILE = prevUserProfile
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('SPEC-14: partial audit rollback failures exit nonzero and reach the bridge', async (t) => {
  const { root, project, env } = makeTempEnv()
  const prevHome = process.env.HOME
  const prevUserProfile = process.env.USERPROFILE
  process.env.HOME = env.HOME
  process.env.USERPROFILE = env.USERPROFILE
  const init = runCli(['init', '--scope', 'project'], { cwd: project, env })
  assert.equal(init.status, 0, init.stderr)
  const store = path.join(project, '.nebis')
  const skillDir = path.join(store, 'skills', 'stale-skill')
  fs.mkdirSync(skillDir, { recursive: true })
  const body = '---\nname: stale-skill\ndescription: stale\n---\nCurrent body.\n'
  fs.writeFileSync(path.join(skillDir, 'SKILL.md'), body)
  fs.mkdirSync(path.join(store, 'proposals', 'merged'), { recursive: true })
  fs.writeFileSync(path.join(store, 'proposals', 'merged', 'p-20261201-001.json'), JSON.stringify({
    id: 'p-20261201-001', scope: 'skill', action: 'amend', target: 'stale-skill', status: 'merged',
    afterHash: sha256(body).slice(0, 12), patch: { after: body }, evidence: [],
    ts: new Date(Date.now() - 40 * 86400000).toISOString(),
    appliedAt: new Date(Date.now() - 40 * 86400000).toISOString(),
  }))

  const direct = runCli(['audit', '--scope', 'project', '--rollback', '--json'], { cwd: project, env })
  assert.equal(direct.status, 5)
  const directData = JSON.parse(direct.stdout)
  assert.equal(directData.code, 5)
  assert.match(directData.error, /rollback failed for 1 item/)
  const failed = directData.rows.find((row) => row.id === 'p-20261201-001')
  assert.equal(failed.rolledBack, false)
  assert.match(failed.rollbackError, /no prior version link/)
  assert.equal(fs.readFileSync(path.join(skillDir, 'SKILL.md'), 'utf8'), body)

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
    const bridgeJs = await (await fetch(`${info.url}/bridge.js`)).text()
    const token = /var token = "([a-f0-9]+)"/.exec(bridgeJs)[1]
    const headers = { origin: info.url, 'content-type': 'application/json', 'x-nebis-ui': '1', 'x-nebis-ui-token': token }
    const post = async (url, body) => fetch(`${info.url}${url}`, { method: 'POST', headers, body: JSON.stringify(body) })
    const preview = await (await post('/api/audit/rollback/preview', {})).json()
    assert.ok(preview.candidates.some((row) => row.id === 'p-20261201-001'))
    const applied = await post('/api/audit/rollback/apply', { reviewToken: preview.reviewToken })
    assert.equal(applied.status, 400)
    const data = await applied.json()
    assert.equal(data.code, 5)
    assert.match(data.error, /rollback failed for 1 item/)
    assert.equal(data.rows.find((row) => row.id === 'p-20261201-001').rolledBack, false)
    assert.equal(fs.readFileSync(path.join(skillDir, 'SKILL.md'), 'utf8'), body)
  } finally {
    await ui.close()
    process.env.HOME = prevHome
    process.env.USERPROFILE = prevUserProfile
    fs.rmSync(root, { recursive: true, force: true })
  }
})
