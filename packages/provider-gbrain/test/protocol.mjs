/**
 * `nebis-provider-gbrain` as the kernel sees it: one process, one JSON request
 * on stdin, one JSON response on stdout, for every `remote-provider/v1` action.
 */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const BIN = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'nebis-provider-gbrain.mjs')
const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'nebis-provider-gbrain-protocol-'))
process.on('exit', () => fs.rmSync(sandbox, { recursive: true, force: true }))

const basePath = `${path.dirname(process.execPath)}:/usr/bin:/bin`
// A developer's real gbrain environment must not override the fake wrappers.
const cleanEnv = { ...process.env }
for (const key of ['NEBIS_GBRAIN_PUT', 'NEBIS_GBRAIN_QUERY', 'GBRAIN_BIN']) delete cleanEnv[key]

let count = 0
function fresh(name) {
  count += 1
  const dir = path.join(sandbox, `${name}-${count}`)
  fs.mkdirSync(dir, { recursive: true })
  return dir
}

function script(dir, name, body) {
  fs.mkdirSync(dir, { recursive: true })
  const file = path.join(dir, name)
  fs.writeFileSync(file, `#!/usr/bin/env node\n${body}`, { mode: 0o755 })
  return file
}

const FAKE_PUT = `#!/usr/bin/env node
const fs = require('fs')
const path = require('path')
const dir = process.env.NEBIS_FAKE_DIR
const argv = process.argv.slice(2)
const slug = argv[argv.indexOf('--slug') + 1] || 'unknown'
let body = ''
process.stdin.on('data', (chunk) => { body += chunk })
process.stdin.on('end', () => {
  fs.mkdirSync(path.join(dir, 'puts'), { recursive: true })
  const n = fs.readdirSync(path.join(dir, 'puts')).length + 1
  fs.writeFileSync(path.join(dir, 'puts', n + '.json'), JSON.stringify({ slug, body }))
  if (process.env.NEBIS_FAKE_STDERR) { process.stderr.write(process.env.NEBIS_FAKE_STDERR); process.exit(1) }
  fs.writeFileSync(path.join(dir, 'team.json'), JSON.stringify([{ slug, chunk_text: body, frontmatter: {} }]))
  process.exit(0)
})
`
const FAKE_QUERY = `#!/usr/bin/env node
const fs = require('fs')
const path = require('path')
const dir = process.env.NEBIS_FAKE_DIR
const argv = process.argv.slice(2)
if (argv.includes('--list')) {
  let index = []
  try { index = JSON.parse(fs.readFileSync(path.join(dir, 'team-index.json'), 'utf8')) } catch {}
  process.stdout.write('----- [personal] (rc=0, 1 lines) -----\\n(no hits)\\n')
  process.stdout.write('----- [team] (rc=0, ' + index.length + ' lines) -----\\n' + JSON.stringify(index) + '\\n')
  process.exit(0)
}
let hits = []
try { hits = JSON.parse(fs.readFileSync(path.join(dir, 'team.json'), 'utf8')) } catch {}
process.stdout.write('----- [personal] (rc=0, 1 lines) -----\\n(no hits)\\n')
process.stdout.write('----- [team] (rc=0, ' + hits.length + ' lines) -----\\n' + JSON.stringify(hits) + '\\n')
`

function homeWithWrappers(name) {
  const home = fresh(name)
  const bin = path.join(home, '.local', 'bin')
  fs.mkdirSync(bin, { recursive: true })
  fs.writeFileSync(path.join(bin, 'gbrain-put-smart.sh'), FAKE_PUT, { mode: 0o755 })
  fs.writeFileSync(path.join(bin, 'gbrain-query-smart.sh'), FAKE_QUERY, { mode: 0o755 })
  fs.mkdirSync(path.join(home, '.gbrain'), { recursive: true })
  fs.writeFileSync(
    path.join(home, '.gbrain', 'team-routing.yaml'),
    [
      'install_state: complete',
      'team_brain:',
      '  url: "https://team.invalid"',
      '  client_id: "cid"',
      '  client_secret: "secret"',
      'whoami: "tester"',
      'enabled: true',
      '',
    ].join('\n'),
  )
  fs.writeFileSync(
    path.join(home, '.gbrain', 'oauth-token-cache.json'),
    JSON.stringify({ access_token: 'tok', expires_at: Math.floor(Date.now() / 1000) + 3600, user_id: 'u-1' }),
  )
  return home
}

function call(action, payload = {}, { home, fake, env = {} } = {}) {
  const result = spawnSync(process.execPath, [BIN], {
    input: JSON.stringify({ schema: 1, action, payload }),
    encoding: 'utf8',
    env: {
      ...cleanEnv,
      HOME: home,
      USERPROFILE: home,
      PATH: basePath,
      NEBIS_FAKE_DIR: fake,
      ...env,
    },
  })
  let response = null
  try {
    response = JSON.parse(result.stdout)
  } catch {
    throw new Error(`non-JSON response for ${action}: ${result.stdout}\n${result.stderr}`)
  }
  return { status: result.status, response }
}

test('detect reports whether the wrappers and routing are present', () => {
  const bareHome = fresh('bare-home')
  const bare = call('detect', {}, { home: bareHome, fake: fresh('bare-fake') })
  assert.equal(bare.response.available, false)
  assert.equal(bare.response.ok, false)

  const home = homeWithWrappers('detect-home')
  const ready = call('detect', {}, { home, fake: fresh('detect-fake') })
  assert.equal(ready.response.available, true)
  assert.equal(ready.response.ok, true)
  assert.match(ready.response.wrappers.publish, /gbrain-put-smart/)
  assert.equal('put' in ready.response.wrappers, false)
})

test('doctor returns the checks, preflight, contract and honours probe=false', () => {
  const home = homeWithWrappers('doctor-home')
  const fake = fresh('doctor-fake')
  const probed = call('doctor', { probe: true }, { home, fake })
  assert.equal(probed.response.ok, true, JSON.stringify(probed.response.checks))
  assert.equal(probed.response.preflight, true)
  assert.ok(Array.isArray(probed.response.checks))
  assert.equal(probed.response.provider, 'gbrain')
  assert.match(String(probed.response.contract), /wrapper/)
  assert.equal(probed.response.checks.find((entry) => entry.id === 'team-query').status, 'ok')

  const noProbe = call('doctor', { probe: false }, { home, fake })
  assert.equal(noProbe.response.ok, true)
  assert.equal(noProbe.response.checks.find((entry) => entry.id === 'team-query').status, 'skip')
})

test('publish writes through the put wrapper and verify reads the page back', () => {
  const home = homeWithWrappers('publish-home')
  const fake = fresh('publish-fake')
  const body = '---\ntitle: A rule\n---\n\nnebis_proposal: p-20261209-777\nsha256:abc123abc123\n'
  const published = call('publish', { body, slug: 'nebis/p-20261209-777', type: 'convention' }, { home, fake })
  assert.equal(published.response.ok, true)
  assert.equal(published.response.rc, 0)
  const verified = call(
    'verify',
    { proposalId: 'p-20261209-777', bodyHash: 'abc123abc123', slug: 'nebis/p-20261209-777' },
    { home, fake },
  )
  assert.equal(verified.response.state, 'verified')
  assert.equal(verified.response.consulted, true)
  assert.equal(verified.response.remote.slug, 'nebis/p-20261209-777')
})

test('publish returns terminalRefusal and reason when the wrapper prints revision_required', () => {
  const home = homeWithWrappers('refusal-home')
  const fake = fresh('refusal-fake')
  const result = call(
    'publish',
    { body: 'body', slug: 'nebis/p-20261209-777', type: 'convention' },
    { home, fake, env: { NEBIS_FAKE_STDERR: 'Error [revision_required]: The page already exists\n' } },
  )
  assert.equal(result.response.rc, 1)
  assert.equal(result.response.terminalRefusal, 'revision_required')
  assert.match(result.response.reason, /gbrain delete <slug>/)
})

test('query and listPages answer from the wrapper output', () => {
  const home = homeWithWrappers('read-home')
  const fake = fresh('read-fake')
  fs.writeFileSync(
    path.join(fake, 'team.json'),
    JSON.stringify([{ slug: 'team/rule', title: 'Rule', chunk_text: 'Use checklists', score: 0.9, chunk: 0 }]),
  )
  fs.writeFileSync(
    path.join(fake, 'team-index.json'),
    JSON.stringify([{ slug: 'team/rule', type: 'convention', title: 'Rule', updated_at: '2026-12-10T01:20:00.000Z' }]),
  )
  const queried = call('query', { text: 'checklists', limit: 5 }, { home, fake })
  assert.equal(queried.response.ok, true)
  assert.equal(queried.response.teamSeen, true)
  assert.equal(queried.response.hits.length, 1)
  assert.equal(queried.response.hits[0].slug, 'team/rule')
  const listed = call('listPages', { term: 'recent', limit: 5 }, { home, fake })
  assert.equal(listed.response.ok, true)
  assert.equal(listed.response.pages.length, 1)
  assert.equal(listed.response.pages[0].updated_at, '2026-12-10T01:20:00.000Z')
})

test('withdraw reports the wrapper has no delete path', () => {
  const home = homeWithWrappers('withdraw-home')
  const result = call('withdraw', { proposalId: 'p-20261209-777' }, { home, fake: fresh('withdraw-fake') })
  assert.equal(result.response.supported, false)
  assert.match(result.response.detail, /delete_page/)
  assert.equal(result.response.remoteCapability.tool, 'delete_page')
})

test('an unknown action is an error reply, not a crash', () => {
  const home = homeWithWrappers('unknown-home')
  const result = call('nope', {}, { home, fake: fresh('unknown-fake') })
  assert.equal(result.response.ok, false)
  assert.match(result.response.detail, /unsupported action: nope/)
})

test('invalid JSON on stdin is answered with a JSON error and a non-zero exit', () => {
  const result = spawnSync(process.execPath, [BIN], {
    input: '{not json',
    encoding: 'utf8',
    env: { ...cleanEnv, HOME: fresh('invalid-home'), PATH: basePath },
  })
  assert.equal(result.status, 1)
  const response = JSON.parse(result.stdout)
  assert.equal(response.ok, false)
  assert.match(response.detail, /invalid JSON/)
})

test('the bin entry is executable and declared in the package manifest', () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(path.dirname(BIN), '..', 'package.json'), 'utf8'))
  assert.equal(manifest.name, '@nebis/provider-gbrain')
  assert.equal(manifest.bin['nebis-provider-gbrain'], './bin/nebis-provider-gbrain.mjs')
  assert.ok(fs.statSync(BIN).mode & 0o111, 'the bin entry must be executable')
})
