/**
 * The gbrain adapter's own tests.
 *
 * Everything here knows the platform's wrapper contract: `gbrain-put-smart` /
 * `gbrain-query-smart` output sections, the `~/.gbrain` routing file and token
 * cache, the doctor checks, and the terminal refusal wording. None of it is in
 * the nebis kernel any more — this package is the one place that may depend on
 * those shapes.
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import {
  doctor,
  parseQuerySections,
  parseTeamHits,
  publish,
  query,
  readCredentials,
  readRouting,
  verify,
} from '../src/gbrain.mjs'

const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'nebis-provider-gbrain-'))
process.on('exit', () => fs.rmSync(sandbox, { recursive: true, force: true }))

// A developer's real gbrain environment must not override the fake wrappers.
const baseEnv = { ...process.env, PATH: `${path.dirname(process.execPath)}:/usr/bin:/bin` }
for (const key of ['NEBIS_GBRAIN_PUT', 'NEBIS_GBRAIN_QUERY', 'GBRAIN_BIN']) delete baseEnv[key]

let count = 0
function homeDir(name) {
  count += 1
  const dir = path.join(sandbox, `${name}-${count}`)
  fs.mkdirSync(dir, { recursive: true })
  return dir
}

/** A wrapper whose whole behaviour is written into the file, per test. */
function script(dir, name, body) {
  fs.mkdirSync(dir, { recursive: true })
  const file = path.join(dir, name)
  fs.writeFileSync(file, `#!/usr/bin/env node\n${body}`, { mode: 0o755 })
  return file
}

/** The fake put wrapper: records the body, then succeeds or fails on demand. */
const FAKE_PUT = `#!/usr/bin/env node
const fs = require('fs')
const path = require('path')
const dir = process.env.NEBIS_FAKE_DIR
if (!dir) { process.stderr.write('NEBIS_FAKE_DIR unset'); process.exit(9) }
const argv = process.argv.slice(2)
const at = argv.indexOf('--slug')
const slug = at >= 0 ? argv[at + 1] : 'unknown'
let body = ''
process.stdin.setEncoding('utf8')
process.stdin.on('data', (chunk) => { body += chunk })
process.stdin.on('end', () => {
  fs.mkdirSync(path.join(dir, 'puts'), { recursive: true })
  const n = fs.readdirSync(path.join(dir, 'puts')).length + 1
  fs.writeFileSync(path.join(dir, 'puts', n + '.json'), JSON.stringify({ slug, argv, body }))
  const rc = Number(process.env.NEBIS_FAKE_RC || '0')
  if (rc !== 0) { process.stderr.write(process.env.NEBIS_FAKE_STDERR || 'team put_page HTTP FAIL http=000'); process.exit(rc) }
  const mode = process.env.NEBIS_FAKE_TEAM || 'write'
  if (mode === 'write') {
    fs.writeFileSync(path.join(dir, 'team.json'), JSON.stringify([{ slug, chunk_text: body, frontmatter: {} }]))
    const title = (/^title:\\s*"?(.*?)"?\\s*$/m.exec(body) || [])[1] || slug
    const stamp = process.env.NEBIS_FAKE_PAGE_TIME || new Date().toISOString()
    let index = []
    try { index = JSON.parse(fs.readFileSync(path.join(dir, 'team-index.json'), 'utf8')) } catch {}
    index = index.filter((row) => row.slug !== slug)
    index.unshift({ slug, type: process.env.NEBIS_FAKE_PAGE_TYPE || 'convention', title, updated_at: stamp })
    fs.writeFileSync(path.join(dir, 'team-index.json'), JSON.stringify(index))
  }
  process.exit(0)
})
`

/** The fake query wrapper: always a personal section, a team section on demand. */
const FAKE_QUERY = `#!/usr/bin/env node
const fs = require('fs')
const path = require('path')
const dir = process.env.NEBIS_FAKE_DIR
process.stdout.write('----- [personal] (rc=0, 1 lines) -----\\n(no hits)\\n')
if (process.env.NEBIS_FAKE_NO_TEAM === '1') process.exit(0)
if (process.argv.slice(2).includes('--list')) {
  let index = []
  try { index = JSON.parse(fs.readFileSync(path.join(dir, 'team-index.json'), 'utf8')) } catch {}
  process.stdout.write('----- [team] (rc=0, ' + index.length + ' lines) -----\\n' + JSON.stringify(index) + '\\n')
  process.exit(process.env.NEBIS_FAKE_RC || 0)
}
let hits = []
try { hits = JSON.parse(fs.readFileSync(path.join(dir, 'team.json'), 'utf8')) } catch {}
if (process.env.NEBIS_FAKE_EMPTY_TEAM === '1') hits = []
process.stdout.write('----- [team] (rc=0, ' + hits.length + ' lines) -----\\n' + JSON.stringify(hits) + '\\n')
`

function installWrappers(targetHome) {
  const bin = path.join(targetHome, '.local', 'bin')
  fs.mkdirSync(bin, { recursive: true })
  fs.writeFileSync(path.join(bin, 'gbrain-put-smart.sh'), FAKE_PUT, { mode: 0o755 })
  fs.writeFileSync(path.join(bin, 'gbrain-query-smart.sh'), FAKE_QUERY, { mode: 0o755 })
}

/** The credential/routing files the adapter reads, without any real secret. */
function installPlatform(targetHome) {
  fs.mkdirSync(path.join(targetHome, '.gbrain'), { recursive: true })
  fs.writeFileSync(
    path.join(targetHome, '.gbrain', 'team-routing.yaml'),
    [
      'install_state: complete',
      'team_brain:',
      '  url: "https://team.invalid"',
      '  client_id: "test-client"',
      '  client_secret: "test-secret"',
      'whoami: "tester"',
      'enabled: true',
      '',
    ].join('\n'),
  )
  fs.writeFileSync(
    path.join(targetHome, '.gbrain', 'oauth-token-cache.json'),
    JSON.stringify({ access_token: 'test-token', expires_at: Math.floor(Date.now() / 1000) + 3600, user_id: 'u-1' }),
  )
}

/* -------------------------------------------------------------- pure parsing */

test('query output is split on the wrapper labels the platform prints', () => {
  const sections = parseQuerySections(
    ['----- [personal] (rc=0, 2 lines) -----', 'some text', '', '----- [team] (rc=0, 1 lines) -----', '[{"slug":"a"}]', ''].join('\n'),
  )
  assert.equal(sections.length, 2)
  assert.equal(sections[0].source, 'personal')
  assert.equal(sections[1].source, 'team')
  const hits = parseTeamHits(sections[1].text)
  assert.equal(hits.error, null)
  assert.equal(hits.hits.length, 1)
  assert.equal(hits.hits[0].slug, 'a')
  // No team section is the shape a failed team read leaves behind: it must not
  // be read as "zero hits".
  const missing = parseQuerySections('----- [personal] (rc=0, 1 lines) -----\nnothing\n')
  assert.ok(!missing.some((section) => section.source === 'team'))
  assert.ok(parseTeamHits('not json').error)
})

/* ---------------------------------------------------------- routing / token */

test('a quoted whoami with a trailing comment keeps neither the quotes nor the comment', () => {
  const dir = homeDir('routing-quotes')
  fs.mkdirSync(path.join(dir, '.gbrain'), { recursive: true })
  fs.writeFileSync(
    path.join(dir, '.gbrain', 'team-routing.yaml'),
    [
      'install_state: complete',
      'team_brain:',
      '  url: "https://team.invalid"   # internal',
      '  client_id: "cid"',
      '  client_secret: "secret"',
      'whoami: "someone"                   # e.g. name@example.com',
      'enabled: true',
      '',
    ].join('\n'),
  )
  const routing = readRouting({ home: dir })
  assert.equal(routing.whoami, 'someone')
  assert.equal(routing.url, 'https://team.invalid')
  assert.equal(routing.credentials, 'configured')
  assert.equal(routing.enabled, true)
})

test('a CRLF routing file and a quoted boolean are still readable', () => {
  const dir = homeDir('routing-crlf')
  fs.mkdirSync(path.join(dir, '.gbrain'), { recursive: true })
  fs.writeFileSync(
    path.join(dir, '.gbrain', 'team-routing.yaml'),
    'install_state: complete\r\nteam_brain:\r\n  url: "https://team.invalid"\r\n  client_id: "cid"\r\n  client_secret: "s"\r\nwhoami: "t"\r\nenabled: "true"\r\n',
  )
  const routing = readRouting({ home: dir })
  assert.equal(routing.enabled, true)
  assert.equal(routing.credentials, 'configured')
})

test('a truncated token cache is a missing token, never a bound one', () => {
  const dir = homeDir('token-truncated')
  fs.mkdirSync(path.join(dir, '.gbrain'), { recursive: true })
  fs.writeFileSync(path.join(dir, '.gbrain', 'oauth-token-cache.json'), '{"access_token":"abc","expires_at":')
  const credentials = readCredentials({ home: dir, routing: { whoami: null } })
  assert.equal(credentials.present, false)
  assert.equal(credentials.userBound, false)
})

test('a token cache that is an array has no user binding', () => {
  const dir = homeDir('token-array')
  fs.mkdirSync(path.join(dir, '.gbrain'), { recursive: true })
  fs.writeFileSync(path.join(dir, '.gbrain', 'oauth-token-cache.json'), '[{"access_token":"abc"}]')
  const credentials = readCredentials({ home: dir, routing: { whoami: null } })
  assert.equal(credentials.userBound, false)
  assert.equal(credentials.expired, null)
})

test('a _broken cache is reported broken even when it still carries a token', () => {
  const dir = homeDir('token-broken')
  fs.mkdirSync(path.join(dir, '.gbrain'), { recursive: true })
  fs.writeFileSync(
    path.join(dir, '.gbrain', 'oauth-token-cache.json'),
    JSON.stringify({ access_token: 'still-here', expires_at: Date.now() / 1000 + 3600, user_id: 'u', _broken: 'refresh failed' }),
  )
  const credentials = readCredentials({ home: dir, routing: { whoami: 't' } })
  assert.equal(credentials.broken, true)
})

/* ------------------------------------------------------- wrapper stdout */

function withQuery(fakeDir, body, name) {
  const wrapper = script(fakeDir, name, body)
  return { ...baseEnv, NEBIS_FAKE_DIR: fakeDir, NEBIS_GBRAIN_QUERY: wrapper }
}

test('a lookalike header inside personal output does not open a team section', () => {
  const fake = homeDir('lookalike')
  const env = withQuery(fake, `
process.stdout.write('----- [personal] (rc=0, 2 lines) -----\\n')
process.stdout.write('note: ----- [team] (rc=0) ----\\n')
process.stdout.write('still personal\\n')
`, 'query-lookalike.js')
  const result = query({ text: 'p-20261209-777', env, home: homeDir('lookalike-home'), timeoutMs: 5000 })
  assert.equal(result.teamSeen, false)
  assert.equal(result.failure, 'no-team-section')
  const verdict = verify({ proposalId: 'p-20261209-777', bodyHash: 'abc123abc123', slug: 'nebis/p-20261209-777', env, home: homeDir('lookalike-home') })
  assert.equal(verdict.state, 'unchecked')
  assert.equal(verdict.consulted, false)
})

test('unparseable team output is unreachable, not "not there"', () => {
  const fake = homeDir('garbage')
  const env = withQuery(fake, `
process.stdout.write('----- [personal] (rc=0, 1 lines) -----\\n(no hits)\\n')
process.stdout.write('----- [team] (rc=0, 1 lines) -----\\n<html>502 Bad Gateway</html>\\n')
`, 'query-garbage.js')
  const verdict = verify({ proposalId: 'p-20261209-777', bodyHash: 'abc123abc123', slug: 'nebis/p-20261209-777', env, home: homeDir('garbage-home') })
  assert.equal(verdict.state, 'unreachable')
})

test('an empty team body is a miss, not a crash', () => {
  const fake = homeDir('empty')
  const env = withQuery(fake, `process.stdout.write('----- [team] (rc=0, 0 lines) -----\\n\\n')\n`, 'query-empty.js')
  const verdict = verify({ proposalId: 'p-20261209-777', bodyHash: 'abc123abc123', slug: 'nebis/p-20261209-777', env, home: homeDir('empty-home') })
  assert.equal(verdict.state, 'missing')
})

test('every hit-list shape the platform might return is accepted, and junk is dropped', () => {
  const fake = homeDir('shapes')
  const shapes = [
    ['array', '[{"slug":"a","frontmatter":{"nebis_proposal":"p-20261209-777"}}]', 1],
    ['results', '{"results":[{"slug":"a"},{"slug":"b"}]}', 2],
    ['hits', '{"hits":[{"slug":"a"}]}', 1],
    ['data', '{"data":[{"slug":"a"}]}', 1],
    ['single', '{"slug":"a"}', 1],
    ['junk', '[null, 3, "x", {"slug":"a"}]', 1],
  ]
  for (const [name, payload, expected] of shapes) {
    const env = withQuery(fake, `process.stdout.write('----- [team] (rc=0, 1 lines) -----\\n' + ${JSON.stringify(payload)} + '\\n')\n`, `query-${name}.js`)
    const result = query({ text: 'x', env, home: homeDir(`shape-${name}`), timeoutMs: 5000 })
    assert.equal(result.teamSeen, true, name)
    assert.equal(result.ok, true, name)
    assert.equal(result.hits.length, expected, name)
  }
})

test('a page that merely mentions the proposal id does not own it', () => {
  const fake = homeDir('prose')
  const env = withQuery(fake, `
const hits = [{ slug: 'team/other-page', chunk_text: 'supersedes p-20261209-777 ... sha256:abc123abc123', frontmatter: {} }]
process.stdout.write('----- [team] (rc=0, 1 lines) -----\\n' + JSON.stringify(hits) + '\\n')
`, 'query-prose.js')
  const verdict = verify({ proposalId: 'p-20261209-777', bodyHash: 'abc123abc123', slug: 'nebis/p-20261209-777', env, home: homeDir('prose-home') })
  assert.equal(verdict.state, 'conflict')
})

test('a full page of unrelated hits is not proof the page is absent', () => {
  const fake = homeDir('full')
  const filler = Array.from({ length: 10 }, (_, i) => ({ slug: `team/other-${i}`, chunk_text: `unrelated ${i}`, frontmatter: {} }))
  const env = withQuery(fake, `
const hits = ${JSON.stringify(filler)}
process.stdout.write('----- [team] (rc=0, 10 lines) -----\\n' + JSON.stringify(hits) + '\\n')
`, 'query-full.js')
  const verdict = verify({ proposalId: 'p-20261209-777', bodyHash: 'abc123abc123', slug: 'nebis/p-20261209-777', env, home: homeDir('full-home') })
  assert.equal(verdict.state, 'unchecked')
  assert.equal(verdict.consulted, true)
})

test('a hash that only starts with ours does not confirm the page', () => {
  const fake = homeDir('hashprefix')
  const env = withQuery(fake, `
const hits = [{ slug: 'nebis/p-20261209-777', chunk_text: 'nebis_proposal: p-20261209-777\\nsha256:abc123abc123ff', frontmatter: {} }]
process.stdout.write('----- [team] (rc=0, 1 lines) -----\\n' + JSON.stringify(hits) + '\\n')
`, 'query-hashprefix.js')
  const verdict = verify({ proposalId: 'p-20261209-777', bodyHash: 'abc123abc123', slug: 'nebis/p-20261209-777', env, home: homeDir('hashprefix-home') })
  assert.notEqual(verdict.state, 'verified')
})

test('a wrapper that never answers is unreachable, and fast', () => {
  const fake = homeDir('hang')
  const env = withQuery(fake, `setTimeout(() => process.stdout.write('done'), 5000)\n`, 'query-hang.js')
  const started = Date.now()
  const result = query({ text: 'x', env, home: homeDir('hang-home'), timeoutMs: 300 })
  const elapsed = Date.now() - started
  assert.equal(result.teamSeen, false)
  assert.equal(result.failure, 'timeout')
  assert.ok(elapsed < 2500, `the timeout took ${elapsed}ms`)
})

test('oversized wrapper output is a failure, not a truncated "verified"', () => {
  const fake = homeDir('huge')
  const env = withQuery(fake, `
const big = 'x'.repeat(17 * 1024 * 1024)
process.stdout.write('----- [team] (rc=0, 1 lines) -----\\n')
process.stdout.write('[{"slug":"nebis/p-20261209-777","chunk_text":"nebis_proposal: p-20261209-777 sha256:abc123abc123 ' + big + '"}]')
`, 'query-huge.js')
  const verdict = verify({ proposalId: 'p-20261209-777', bodyHash: 'abc123abc123', slug: 'nebis/p-20261209-777', env, home: homeDir('huge-home') })
  assert.notEqual(verdict.state, 'verified')
})

test('a wrapper that exits non-zero but prints a page is still evidence', () => {
  const fake = homeDir('nonzero')
  const env = withQuery(fake, `
process.stdout.write('----- [team] (rc=1, 1 lines) -----\\n')
process.stdout.write('[{"slug":"nebis/p-20261209-777","chunk_text":"nebis_proposal: p-20261209-777 sha256:abc123abc123","frontmatter":{}}]\\n')
process.exit(1)
`, 'query-nonzero.js')
  const verdict = verify({ proposalId: 'p-20261209-777', bodyHash: 'abc123abc123', slug: 'nebis/p-20261209-777', env, home: homeDir('nonzero-home') })
  assert.equal(verdict.state, 'verified')
})

/* ---------------------------------------------------------------- publish */

test('publish declares a revision_required refusal with a human reason', () => {
  const fake = homeDir('refusal')
  const wrapper = script(fake, 'put-refusal.js', `
let body=''
process.stdin.on('data', (d) => { body += d })
process.stdin.on('end', () => {
  process.stderr.write('Error [revision_required]: The page already exists\\n')
  process.exit(1)
})
`)
  const result = publish({ body: '# x', slug: 'nebis/x', type: 'convention', env: { ...baseEnv, NEBIS_GBRAIN_PUT: wrapper }, home: homeDir('refusal-home') })
  assert.equal(result.ok, false)
  assert.equal(result.terminalRefusal, 'revision_required')
  assert.match(result.reason, /gbrain delete <slug>/)
  assert.match(result.reason, /new slug/)
})

test('an ordinary wrapper failure is not declared terminal', () => {
  const fake = homeDir('plainfail')
  const wrapper = script(fake, 'put-fail.js', `
process.stdin.resume()
process.stdin.on('end', () => { process.stderr.write('team put_page HTTP FAIL http=000\\n'); process.exit(1) })
`)
  const result = publish({ body: '# x', slug: 'nebis/x', type: 'convention', env: { ...baseEnv, NEBIS_GBRAIN_PUT: wrapper }, home: homeDir('plainfail-home') })
  assert.equal(result.ok, false)
  assert.equal(result.terminalRefusal, undefined)
})

/* ----------------------------------------------------------------- doctor */

test('doctor refuses without a wrapper, a route or a token, and says how to fix each', () => {
  const bare = homeDir('bare-doctor')
  const report = doctor({ home: bare, env: baseEnv })
  assert.equal(report.ok, false)
  const ids = report.checks.filter((entry) => entry.status === 'fail').map((entry) => entry.id)
  for (const expected of ['put-wrapper', 'query-wrapper', 'routing-file', 'oauth-token']) {
    assert.ok(ids.includes(expected), `${expected} is not reported: ${JSON.stringify(ids)}`)
  }
  for (const entry of report.checks) assert.ok(entry.detail, `${entry.id} has no detail`)
  assert.ok(report.checks.some((entry) => entry.fix), 'no check offers a fix')
  // It reports; it never installs. The wrapper must still be absent afterwards.
  assert.equal(fs.existsSync(path.join(bare, '.local', 'bin', 'gbrain-put-smart.sh')), false)
})

test('doctor is green when the platform pieces are present and the team answers', () => {
  const fixtureHome = homeDir('ready-home')
  installWrappers(fixtureHome)
  installPlatform(fixtureHome)
  const report = doctor({ home: fixtureHome, env: { ...baseEnv, NEBIS_FAKE_DIR: homeDir('ready-fake') } })
  assert.equal(report.ok, true, JSON.stringify(report.checks))
  const probe = report.checks.find((entry) => entry.id === 'team-query')
  assert.ok(probe, 'the team probe did not run')
  assert.equal(probe.status, 'ok')
})

test('doctor names the missing personal-brain CLI, which makes every publish rc=1', () => {
  const fixtureHome = homeDir('nopersonal-home')
  installWrappers(fixtureHome)
  installPlatform(fixtureHome)
  const report = doctor({ home: fixtureHome, env: { ...baseEnv, NEBIS_FAKE_DIR: homeDir('nopersonal-fake') }, probe: false })
  const entry = report.checks.find((row) => row.id === 'personal-cli')
  assert.ok(entry, `no personal-cli check: ${JSON.stringify(report.checks.map((c) => c.id))}`)
  assert.equal(entry.status, 'warn')
  // The consequence has to be in the message: rc=1 on every put, a queued copy
  // per attempt, and the team side may still be fine.
  assert.match(entry.detail, /rc=1/)
  assert.match(entry.detail, /team side may still be written/i)
  assert.ok(entry.fix, 'no fix suggested')
})

test('doctor --no-probe reads files and never calls the team', () => {
  const fixtureHome = homeDir('noprobe-home')
  installWrappers(fixtureHome)
  installPlatform(fixtureHome)
  const report = doctor({ home: fixtureHome, env: { ...baseEnv, NEBIS_FAKE_DIR: homeDir('noprobe-fake') }, probe: false })
  const probe = report.checks.find((entry) => entry.id === 'team-query')
  assert.equal(probe.status, 'skip')
  assert.equal(report.ok, true)
})

test('a recent-page listing without the marker and body hash is not verified', () => {
  const fake = homeDir('listing-fake')
  const slug = 'nebis/p-20261222-777'
  const env = withQuery(fake, `
const args = process.argv.slice(2)
process.stdout.write('----- [personal] (rc=0, 1 lines) -----\\n(no hits)\\n')
if (args.includes('--list')) {
  const stamp = new Date().toISOString()
  process.stdout.write('----- [team] (rc=0, 1 lines) -----\\n' + JSON.stringify([
    { slug: ${JSON.stringify(slug)}, type: 'convention', title: 'someone else edited this', updated_at: stamp },
  ]) + '\\n')
} else {
  process.stdout.write('----- [team] (rc=0, 1 lines) -----\\n[]\\n')
}
`, 'query-listing.js')
  const verdict = verify({
    proposalId: 'p-20261222-777',
    bodyHash: 'abc123abc123',
    slug,
    env,
    home: homeDir('listing-home'),
    writtenAfter: new Date().toISOString(),
  })
  assert.equal(verdict.state, 'unchecked')
  assert.equal(verdict.consulted, true)
  assert.match(verdict.detail, /no body/)
  assert.equal(verdict.remote, null)
})
