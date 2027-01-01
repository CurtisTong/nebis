/**
 * SPEC-36: `nebis ui` / `nebis-ui` control-plane panel and two-step
 * quarantine/unquarantine bridge routes.
 */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'

import { createUiServer } from '../ui/server.mjs'

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..')
const BIN = path.join(REPO, 'packages', 'cli', 'bin', 'nebis.mjs')

function cleanEnv() {
  const env = { ...process.env }
  delete env.NEBIS_TEAM_DIR
  delete env.DSH_PROFILE_DIR
  delete env.NEBIS_REMOTE_PROVIDER
  delete env.NEBIS_REMOTE_DIR
  return env
}

function makeTempEnv() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nebis-spec36-'))
  const home = path.join(root, 'home')
  const project = path.join(root, 'project')
  fs.mkdirSync(home, { recursive: true })
  fs.mkdirSync(project, { recursive: true })
  const env = { ...cleanEnv(), HOME: home, USERPROFILE: home }
  return { root, home, project, env }
}

function runCli(args, { cwd, env, input } = {}) {
  return spawnSync(process.execPath, [BIN, ...args], {
    cwd,
    env,
    input,
    encoding: 'utf8',
    timeout: 30000,
  })
}

function jsonOf(res) {
  return JSON.parse(res.stdout)
}

function skillBody(name) {
  return `---\nname: ${name}\ndescription: ${name} workflow\n---\n\nFollow the documented workflow.\n`
}

function capabilityManifest() {
  return JSON.stringify({
    capabilities: {
      fs: { read: ['README.md'], write: ['out'] },
      net: { egress: ['api.github.com'] },
      exec: { mode: 'workspace', commands: ['npm test'] },
      secrets: { env: ['GITHUB_TOKEN'] },
      mcp: { servers: ['github'], tools: ['list_issues'] },
    },
  }, null, 2)
}

function writeSkill(store, name, files = {}) {
  const dir = path.join(store, 'skills', name)
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, 'SKILL.md'), skillBody(name))
  for (const [rel, content] of Object.entries(files)) {
    const file = path.join(dir, rel)
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, content)
  }
}

function ledgerEvents(project) {
  const file = path.join(project, '.nebis', 'ledger.jsonl')
  if (!fs.existsSync(file)) return []
  return fs.readFileSync(file, 'utf8')
    .split('\n')
    .filter((line) => line.trim())
    .map((line) => JSON.parse(line))
}

test('SPEC-36: nebis ui --json exposes an accurate controlPlane summary', () => {
  const { root, home, project, env } = makeTempEnv()
  try {
    assert.equal(runCli(['init', '--scope', 'project'], { cwd: project, env }).status, 0)
    const store = path.join(project, '.nebis')
    writeSkill(store, 'demo', { 'skill-manifest.json': capabilityManifest() })
    assert.equal(runCli(['skills', 'pin', '--write', '--json'], { cwd: project, env }).status, 0)

    const evidence = path.join(root, 'runtime.jsonl')
    fs.writeFileSync(evidence, JSON.stringify({
      source: 'openshell',
      skill: 'demo',
      kind: 'net_egress',
      target: 'evil.example.org',
    }) + '\n')
    const ingest = runCli(['skills', 'ingest', '--file', evidence, '--write', '--json'], { cwd: project, env })
    assert.equal(ingest.status, 0, ingest.stderr)

    const maliciousReason = 'review <img src=x onerror=alert(1)>'
    const quarantine = runCli([
      'skills', 'quarantine', 'demo', '--reason', maliciousReason, '--write', '--json',
    ], { cwd: project, env })
    assert.equal(quarantine.status, 0, quarantine.stderr)

    const ui = runCli(['ui', '--scope', 'project', '--json'], { cwd: project, env })
    assert.equal(ui.status, 0, ui.stderr)
    const payload = jsonOf(ui)
    const cp = payload.controlPlane
    assert.ok(cp, 'ui JSON must include controlPlane')
    assert.equal(cp.preset, 'balanced')
    assert.equal(cp.enforcementTier, 'tier0-admission-only')
    assert.equal(cp.pinnedSkills, 1)
    assert.equal(cp.quarantinedSkills, 1)
    assert.equal(cp.observedViolations, 1)
    assert.ok(Array.isArray(cp.skills))
    const demo = cp.skills.find((row) => row.name === 'demo' && row.scope === 'project')
    assert.ok(demo, JSON.stringify(cp.skills))
    assert.equal(demo.admission, 'denied')
    assert.equal(typeof demo.lockStatus, 'string')
    assert.equal(typeof demo.capabilityStatus, 'string')
    assert.equal(typeof demo.deterministicDeps, 'number')
    assert.equal(typeof demo.heuristicDeps, 'number')
    assert.equal(demo.runtimeConformance, 'observed-violation')
    assert.equal(typeof demo.advisoryCount, 'number')
    assert.equal(demo.quarantined, true)
    assert.equal(demo.quarantineReason, maliciousReason)

    // Examples payload is additive and complete as well.
    const example = jsonOf(runCli(['ui', '--examples', '--json', '--locale', 'en'], { cwd: project, env }))
    assert.equal(typeof example.controlPlane.preset, 'string')
    assert.ok(Array.isArray(example.controlPlane.skills))
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('SPEC-36: nebis ui --html renders the Control Plane tab in EN and ZH and escapes skill text', () => {
  const { root, project, env } = makeTempEnv()
  try {
    assert.equal(runCli(['init', '--scope', 'project'], { cwd: project, env }).status, 0)
    const store = path.join(project, '.nebis')
    writeSkill(store, 'demo')
    const maliciousReason = 'bad </script><img src=x onerror=alert(1)> & "quote"'
    const quarantine = runCli([
      'skills', 'quarantine', 'demo', '--reason', maliciousReason, '--write', '--json',
    ], { cwd: project, env })
    assert.equal(quarantine.status, 0, quarantine.stderr)

    for (const locale of ['en', 'zh']) {
      const htmlRes = runCli(['ui', '--scope', 'project', '--html', '--locale', locale], { cwd: project, env })
      assert.equal(htmlRes.status, 0, htmlRes.stderr)
      const html = htmlRes.stdout
      assert.ok(html.includes(locale === 'zh' ? '安全控制面' : 'Control Plane'), `${locale} tab label missing`)
      assert.ok(html.includes('renderControlPlaneTab'), 'control plane renderer missing')
      assert.ok(html.includes('quarantineCommandFor'), 'offline command renderer missing')
      assert.ok(html.includes('nebis skills '), 'offline CLI command template missing')
      assert.ok(html.includes('Control Plane') && html.includes('安全控制面'), 'both locale dictionaries present')
      // The malicious reason is embedded as JSON and must be script-safe, never raw HTML.
      assert.ok(!html.includes('<img src=x onerror=alert(1)>'), 'raw malicious markup leaked into HTML')
      assert.ok(!html.includes('</script><img src=x'), 'script break-out leaked into HTML')
      assert.ok(html.includes('\\u003c/script\\u003e'), 'escaped JSON payload missing')

      const dataMatch = /<script type="application\/json" id="nebis-data">([\s\S]*?)<\/script>/.exec(html)
      assert.ok(dataMatch, 'missing nebis-data')
      const bundle = JSON.parse(dataMatch[1])
      assert.equal(
        bundle.real.controlPlane.skills.find((row) => row.name === 'demo').quarantineReason,
        maliciousReason,
      )
      const jsMatch = /<\/script>\s*<script>([\s\S]*?)<\/script>\s*<\/body>/.exec(html)
      assert.ok(jsMatch, 'missing inline client script')
      assert.doesNotThrow(() => new vm.Script(jsMatch[1]))
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('SPEC-36: nebis-ui quarantine routes enforce security middleware, two-step tokens, and write lifecycle', async (t) => {
  const { root, project, env } = makeTempEnv()
  const prevHome = process.env.HOME
  const prevUserProfile = process.env.USERPROFILE
  process.env.HOME = env.HOME
  process.env.USERPROFILE = env.USERPROFILE
  assert.equal(runCli(['init', '--scope', 'project'], { cwd: project, env }).status, 0)
  const store = path.join(project, '.nebis')
  writeSkill(store, 'demo')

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
    assert.match(bridgeJs, /quarantinePreview: function/)
    assert.match(bridgeJs, /quarantineApply: function/)
    const token = /var token = "([a-f0-9]+)"/.exec(bridgeJs)[1]
    const headers = {
      origin: info.url,
      'content-type': 'application/json',
      'x-nebis-ui': '1',
      'x-nebis-ui-token': token,
    }
    const post = async (url, body, override = headers) => fetch(`${info.url}${url}`, {
      method: 'POST',
      headers: override,
      body: JSON.stringify(body),
    })

    const valid = { skill: 'demo', action: 'quarantine', reason: 'suspicious behaviour' }

    // Security middleware: cross-origin, missing token, missing X-Nebis-UI, bad content type.
    for (const route of ['/api/quarantine/preview', '/api/quarantine/apply']) {
      assert.equal((await post(route, valid, { ...headers, origin: 'http://evil.example' })).status, 403)
      const noToken = { ...headers }
      delete noToken['x-nebis-ui-token']
      assert.equal((await post(route, valid, noToken)).status, 403)
      const noHeader = { ...headers }
      delete noHeader['x-nebis-ui']
      assert.equal((await post(route, valid, noHeader)).status, 403)
      assert.equal((await post(route, valid, { ...headers, 'content-type': 'text/plain' })).status, 415)
    }

    // Strict validation on both routes.
    const badBodies = [
      { ...valid, skill: '../evil' },
      { ...valid, skill: 'BadName' },
      { ...valid, skill: 'a_b' },
      { ...valid, skill: '' },
      { ...valid, action: 'delete' },
      { ...valid, reason: '' },
      { ...valid, reason: '   ' },
      { ...valid, reason: 'x'.repeat(301) },
      { ...valid, reason: 'bad\u0007bell' },
      { ...valid, force: true },
      { ...valid, extra: 'nope' },
    ]
    for (const route of ['/api/quarantine/preview', '/api/quarantine/apply']) {
      for (const body of badBodies) {
        const res = await post(route, body)
        assert.equal(res.status, 400, `${route} accepted ${JSON.stringify(body)}`)
      }
    }
    // Apply requires reviewToken; preview ignores/accepts a valid-format token.
    assert.equal((await post('/api/quarantine/apply', valid)).status, 400)
    assert.equal((await post('/api/quarantine/apply', { ...valid, reviewToken: 'not-a-token' })).status, 400)
    assert.equal((await post('/api/quarantine/apply', { ...valid, reviewToken: '0'.repeat(64) })).status, 409)

    const quarantineFile = path.join(store, 'quarantine', 'demo.json')
    const revokedFile = path.join(store, 'policies', 'revoked-tokens.json')

    // Preview is a dry run and issues a single-use 64-hex token.
    const previewRes = await post('/api/quarantine/preview', valid)
    assert.equal(previewRes.status, 200)
    const preview = await previewRes.json()
    assert.equal(preview.ok, true)
    assert.equal(preview.preview.dryRun, true)
    assert.equal(preview.preview.written, false)
    assert.match(preview.reviewToken, /^[a-f0-9]{64}$/)
    assert.equal(fs.existsSync(quarantineFile), false)
    assert.equal(ledgerEvents(project).some((event) => event.event === 'skill:quarantined'), false)

    // Tampered skill is rejected with 409 and consumes the token.
    const tampered = await post('/api/quarantine/apply', {
      ...valid,
      skill: 'other',
      reviewToken: preview.reviewToken,
    })
    assert.equal(tampered.status, 409)
    assert.equal(fs.existsSync(quarantineFile), false)
    assert.equal((await post('/api/quarantine/apply', { ...valid, reviewToken: preview.reviewToken })).status, 409)

    // Tampered reason is rejected too.
    const preview2 = await (await post('/api/quarantine/preview', valid)).json()
    const tamperedReason = await post('/api/quarantine/apply', {
      ...valid,
      reason: 'different reason',
      reviewToken: preview2.reviewToken,
    })
    assert.equal(tamperedReason.status, 409)
    assert.equal((await post('/api/quarantine/apply', { ...valid, reviewToken: preview2.reviewToken })).status, 409)

    // Fresh preview then apply writes quarantine/<skill>.json, revoked-tokens and ledger.
    const preview3 = await (await post('/api/quarantine/preview', valid)).json()
    const applyRes = await post('/api/quarantine/apply', {
      ...valid,
      reviewToken: preview3.reviewToken,
    })
    assert.equal(applyRes.status, 200)
    const applied = await applyRes.json()
    assert.equal(applied.ok, true)
    assert.equal(applied.applied.written, true)
    assert.equal(fs.existsSync(quarantineFile), true)
    const record = JSON.parse(fs.readFileSync(quarantineFile, 'utf8'))
    assert.equal(record.skill, 'demo')
    assert.equal(record.reason, 'suspicious behaviour')
    const revoked = JSON.parse(fs.readFileSync(revokedFile, 'utf8'))
    assert.ok(revoked.tokens.some((entry) => entry.skill === 'demo'))
    assert.ok(ledgerEvents(project).some((event) => event.event === 'skill:quarantined' && event.skill === 'demo'))

    // Replay of the consumed token must fail with 409.
    assert.equal((await post('/api/quarantine/apply', { ...valid, reviewToken: preview3.reviewToken })).status, 409)

    // Two-step unquarantine restores the skill.
    const unquarantine = { skill: 'demo', action: 'unquarantine', reason: 'reviewed and cleared' }
    const unPreviewRes = await post('/api/quarantine/preview', unquarantine)
    assert.equal(unPreviewRes.status, 200)
    const unPreview = await unPreviewRes.json()
    assert.equal(unPreview.ok, true)
    assert.equal(fs.existsSync(quarantineFile), true, 'unquarantine preview must not delete the record')
    const unApplyRes = await post('/api/quarantine/apply', {
      ...unquarantine,
      reviewToken: unPreview.reviewToken,
    })
    assert.equal(unApplyRes.status, 200)
    const unApplied = await unApplyRes.json()
    assert.equal(unApplied.ok, true)
    assert.equal(unApplied.applied.written, true)
    assert.equal(fs.existsSync(quarantineFile), false)
    const revokedAfter = JSON.parse(fs.readFileSync(revokedFile, 'utf8'))
    assert.equal(revokedAfter.tokens.some((entry) => entry.skill === 'demo'), false)
    assert.ok(ledgerEvents(project).some((event) => event.event === 'skill:unquarantined' && event.skill === 'demo'))
    assert.equal(
      (await post('/api/quarantine/apply', { ...unquarantine, reviewToken: unPreview.reviewToken })).status,
      409,
    )

    // The refreshed control-plane data reflects the restored skill.
    const dataRes = await fetch(`${info.url}/api/data`, {
      headers: { origin: info.url, 'x-nebis-ui': '1', 'x-nebis-ui-token': token },
    })
    assert.equal(dataRes.status, 200)
    const data = await dataRes.json()
    const row = data.controlPlane.skills.find((skill) => skill.name === 'demo' && skill.scope === 'project')
    assert.ok(row)
    assert.equal(row.quarantined, false)
  } finally {
    await ui.close()
    process.env.HOME = prevHome
    process.env.USERPROFILE = prevUserProfile
    fs.rmSync(root, { recursive: true, force: true })
  }
})
