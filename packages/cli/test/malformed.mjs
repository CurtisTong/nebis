#!/usr/bin/env node
/**
 * Malformed-input simulation for publishing.
 *
 * The publish path reads three things it does not control: the platform
 * wrapper's stdout, the local job files, and the shared store. Each of them can
 * arrive truncated, hand-edited, half-written, or simply wrong — and the one
 * outcome that must never happen is a confident `verified` built from damaged
 * evidence.
 *
 * Every check here feeds a deliberately broken input and asserts one of:
 *
 *   - the kernel does not write (a broken job is not a licence to publish);
 *   - the kernel does not claim success (a page it cannot read back is not
 *     published, however clean the wrapper's exit code was);
 *   - the kernel does not crash with a stack trace, and says in one line what is
 *     wrong and where.
 *
 * The wrapper itself is a script on disk here, so the malformed stdout is what
 * the real adapter would receive.
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

import { query, readCredentials, readRouting, verify } from '../src/gbrain.mjs'

const BIN = path.resolve(fileURLToPath(new URL('..', import.meta.url)), 'bin', 'nebis.mjs')
const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'nebis-malformed-'))
const home = path.join(sandbox, 'home')
fs.mkdirSync(home, { recursive: true })

// The suite must not inherit the developer's real wrappers through PATH: a
// fallback that finds `~/.local/bin/gbrain-put-smart.sh` would make these tests
// talk to a live team brain.
const childEnv = (extra = {}) => ({
  ...process.env,
  HOME: home,
  USERPROFILE: home,
  PATH: `${path.dirname(process.execPath)}:/usr/bin:/bin`,
  ...extra,
})

let passed = 0
let failed = 0

function check(name, fn) {
  try {
    fn()
    passed += 1
    process.stdout.write(`  ok    ${name}\n`)
  } catch (err) {
    failed += 1
    process.stdout.write(`  FAIL  ${name}\n${String(err.message)}\n`)
  }
}

function run(args, { cwd, env = childEnv(), expectExit = 0, input = null } = {}) {
  const result = spawnSync(process.execPath, [BIN, ...args], {
    cwd,
    env,
    input: input ?? undefined,
    encoding: 'utf8',
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  const code = result.status ?? 1
  if (code !== expectExit) {
    throw new Error(`nebis ${args.join(' ')}: expected exit ${expectExit}, got ${code}\n${result.stdout}\n${result.stderr}`)
  }
  return { code, stdout: result.stdout ?? '', stderr: result.stderr ?? '' }
}

function json(args, opts = {}, expectExit = 0) {
  const result = run([...args, '--json'], { ...opts, expectExit })
  try {
    return JSON.parse(result.stdout)
  } catch {
    throw new Error(`expected JSON from nebis ${args.join(' ')}:\n${result.stdout.slice(0, 300)}\n${result.stderr.slice(0, 300)}`)
  }
}

/** A wrapper whose whole behaviour is written into the file, per check. */
function script(dir, name, body) {
  fs.mkdirSync(dir, { recursive: true })
  const file = path.join(dir, name)
  fs.writeFileSync(file, `#!/usr/bin/env node\n${body}`, { mode: 0o755 })
  return file
}

const putRecorder = (dir) => script(dir, 'put.js', `
const fs = require('fs'), path = require('path')
let body = ''
process.stdin.on('data', (d) => { body += d })
process.stdin.on('end', () => {
  fs.mkdirSync(path.join(${JSON.stringify(dir)}, 'puts'), { recursive: true })
  const n = fs.readdirSync(path.join(${JSON.stringify(dir)}, 'puts')).length + 1
  fs.writeFileSync(path.join(${JSON.stringify(dir)}, 'puts', n + '.json'), JSON.stringify({ body }))
  process.exit(0)
})
`)

let fixtures = 0
function project() {
  fixtures += 1
  const dir = path.join(sandbox, `p-${fixtures}`)
  fs.mkdirSync(path.join(dir, '.git'), { recursive: true })
  const fake = path.join(sandbox, `f-${fixtures}`)
  fs.mkdirSync(fake, { recursive: true })
  run(['init', '--json'], { cwd: dir })
  // The approved fixture cites session `s`; the gate only vouches for sessions the
  // queue holds. One observation keeps these tests about damaged files.
  run(['record', '--json', '--source', 'plugin'], {
    cwd: dir,
    input: JSON.stringify({ tool: 'claude-code', session: 's', outcome: 'failed', signals: [{ type: 'S1', name: 'x', count: 1 }] }),
  })
  const env = childEnv({
    NEBIS_FAKE_DIR: fake,
    NEBIS_GBRAIN_PUT: putRecorder(fake),
    NEBIS_GBRAIN_QUERY: script(fake, 'query.js', `
process.stdout.write('----- [personal] (rc=0, 1 lines) -----\\n(no hits)\\n')
process.stdout.write('----- [team] (rc=0, 0 lines) -----\\n[]\\n')
`),
  })
  return { dir, fake, env }
}

/** A project plus one approved memory proposal, and the id of that proposal. */
function approved(fx, claim = 'A claim the malformed tests can damage.') {
  const id = 'p-20261209-777'
  const file = path.join(fx.dir, 'proposal.json')
  fs.writeFileSync(
    file,
    JSON.stringify({ id, scope: 'memory', action: 'add', target: 'memory.jsonl', confidence: 'high', claim, evidence: [{ session: 's', step: 1, signal: 'S1' }] }),
  )
  run(['propose', '--file', file], { cwd: fx.dir, env: fx.env })
  run(['proposal', 'accept', id], { cwd: fx.dir, env: fx.env })
  return id
}

function installPlatform(targetHome) {
  fs.mkdirSync(path.join(targetHome, '.gbrain'), { recursive: true })
  fs.writeFileSync(
    path.join(targetHome, '.gbrain', 'team-routing.yaml'),
    ['install_state: complete', 'team_brain:', '  url: "https://team.invalid"', '  client_id: "cid"', '  client_secret: "secret"', 'whoami: "tester"', 'enabled: true', ''].join('\n'),
  )
  fs.writeFileSync(
    path.join(targetHome, '.gbrain', 'oauth-token-cache.json'),
    JSON.stringify({ access_token: 'tok', expires_at: Math.floor(Date.now() / 1000) + 3600, user_id: 'u-1' }),
  )
}
installPlatform(home)

const jobPath = (fx, id) => path.join(fx.dir, '.nebis', 'publish', 'jobs', `${id}.json`)
const job = (fx, id) => JSON.parse(fs.readFileSync(jobPath(fx, id), 'utf8'))
const puts = (fx) => {
  const dir = path.join(fx.fake, 'puts')
  return fs.existsSync(dir) ? fs.readdirSync(dir).length : 0
}

check('hook 参数错误时静默跳过，显式诊断时只报告跳过原因', () => {
  const cwd = path.join(sandbox, 'hook-args')
  fs.mkdirSync(cwd)
  run(['init'], { cwd })
  const input = JSON.stringify({ session_id: 'args', hook_event_name: 'Stop', cwd })
  const env = childEnv({ NEBIS_DEBUG: '0' })
  for (const args of [
    ['hook', '--tool', 'codex', '--tool=claude-code'],
    ['hook', '--zzz'],
    ['hook', '--tool'],
    ['hook', '--tool', 'claude-code', '--locale', 'bad'],
    ['hook', '--tool', 'claude-code', '--task', 'bad'],
    ['hook', '--tool', 'claude-code', '--preview'],
  ]) {
    const quiet = run(args, { cwd, input, env })
    assert.equal(quiet.stdout, '')
    assert.equal(quiet.stderr, '')
    const skipped = run(['--json', ...args], { cwd, input, env })
    assert.equal(skipped.stderr, '')
    assert.deepEqual(JSON.parse(skipped.stdout), { queued: false, reason: 'invalid-arguments' })
  }
  const debug = run(['hook', '--zzz'], { cwd, input, env: childEnv({ NEBIS_DEBUG: '1' }) })
  assert.match(debug.stderr, /^nebis: hook skipped: invalid-arguments.*\n$/)
  assert.deepEqual(fs.readdirSync(path.join(cwd, '.nebis', 'queue')), [])
  assert.equal(json(['hook', '--tool', 'claude-code'], { cwd, input }).queued, true)
})

check('其他命令的位置参数或选项值为 hook 时仍拒绝错误参数', () => {
  for (const args of [
    ['record', '--tool', 'hook', '--tool', 'codex'],
    ['--tool', 'hook', 'record', '--zzz'],
    ['recall', 'hook', '--zzz'],
    ['record', '--locale', 'bad'],
    ['record', '--preview'],
  ]) {
    const result = run(args, { cwd: sandbox, expectExit: 2 })
    assert.match(result.stderr, /given twice|Unknown option|invalid --locale|--preview is only for recall/)
  }
})

/* ------------------------------------------------------- wrapper stdout */

check('a lookalike header inside personal output does not open a team section', () => {
  const fx = project()
  const wrapper = script(fx.fake, 'query-lookalike.js', `
process.stdout.write('----- [personal] (rc=0, 2 lines) -----\\n')
process.stdout.write('note: ----- [team] (rc=0) ----\\n')  // four trailing dashes
process.stdout.write('still personal\\n')
`)
  const result = query({ text: 'p-20261209-777', env: { ...fx.env, NEBIS_GBRAIN_QUERY: wrapper }, home, timeoutMs: 5000 })
  if (result.teamSeen) throw new Error('a lookalike header was read as a team section')
  if (result.failure !== 'no-team-section') throw new Error(`failure=${result.failure}`)
  // The path is just a note; it must not become a "verified" verdict either.
  const verdict = verify({ proposalId: 'p-20261209-777', bodyHash: 'abc123abc123', slug: 'nebis/p-20261209-777', env: { ...fx.env, NEBIS_GBRAIN_QUERY: wrapper }, home })
  // Not "missing": the team was never asked, so nothing is known about it.
  if (verdict.state !== 'unchecked') throw new Error(`state=${verdict.state}`)
})

check('unparseable team output is unreachable, not "not there"', () => {
  const fx = project()
  const wrapper = script(fx.fake, 'query-garbage.js', `
process.stdout.write('----- [personal] (rc=0, 1 lines) -----\\n(no hits)\\n')
process.stdout.write('----- [team] (rc=0, 1 lines) -----\\n<html>502 Bad Gateway</html>\\n')
`)
  const verdict = verify({ proposalId: 'p-20261209-777', bodyHash: 'abc123abc123', slug: 'nebis/p-20261209-777', env: { ...fx.env, NEBIS_GBRAIN_QUERY: wrapper }, home })
  if (verdict.state !== 'unreachable') throw new Error(`an HTML error page became ${verdict.state}`)
})

check('an empty team body is a miss, not a crash', () => {
  const fx = project()
  const wrapper = script(fx.fake, 'query-empty.js', `
process.stdout.write('----- [team] (rc=0, 0 lines) -----\\n\\n')
`)
  const verdict = verify({ proposalId: 'p-20261209-777', bodyHash: 'abc123abc123', slug: 'nebis/p-20261209-777', env: { ...fx.env, NEBIS_GBRAIN_QUERY: wrapper }, home })
  if (verdict.state !== 'missing') throw new Error(`state=${verdict.state}`)
})

check('every hit-list shape the platform might return is accepted, and junk is dropped', () => {
  const fx = project()
  const shapes = [
    ['array', '[{"slug":"a","frontmatter":{"nebis_proposal":"p-20261209-777"}}]', 1],
    ['results', '{"results":[{"slug":"a"},{"slug":"b"}]}', 2],
    ['hits', '{"hits":[{"slug":"a"}]}', 1],
    ['data', '{"data":[{"slug":"a"}]}', 1],
    ['single', '{"slug":"a"}', 1],
    ['junk', '[null, 3, "x", {"slug":"a"}]', 1],
  ]
  for (const [name, payload, expected] of shapes) {
    const wrapper = script(fx.fake, `query-${name}.js`, `process.stdout.write('----- [team] (rc=0, 1 lines) -----\\n' + ${JSON.stringify(payload)} + '\\n')\n`)
    const result = query({ text: 'x', env: { ...fx.env, NEBIS_GBRAIN_QUERY: wrapper }, home, timeoutMs: 5000 })
    if (!result.teamSeen || !result.ok) throw new Error(`${name}: teamSeen=${result.teamSeen} ok=${result.ok} detail=${result.detail}`)
    if (result.hits.length !== expected) throw new Error(`${name}: hits=${result.hits.length}, expected ${expected}`)
  }
})

check('a page that merely mentions the proposal id does not own it', () => {
  const fx = project()
  // A hit that names the id in prose, has our hash text, but is somebody else's
  // page. Treating substring presence as ownership would report it verified.
  const wrapper = script(fx.fake, 'query-prose.js', `
const hits = [{ slug: 'team/other-page', chunk_text: 'supersedes p-20261209-777 ... sha256:abc123abc123', frontmatter: {} }]
process.stdout.write('----- [team] (rc=0, 1 lines) -----\\n' + JSON.stringify(hits) + '\\n')
`)
  const verdict = verify({ proposalId: 'p-20261209-777', bodyHash: 'abc123abc123', slug: 'nebis/p-20261209-777', env: { ...fx.env, NEBIS_GBRAIN_QUERY: wrapper }, home })
  if (verdict.state === 'verified') throw new Error('prose mentioning the id was accepted as ownership')
  if (verdict.state !== 'conflict') throw new Error(`state=${verdict.state}; a hit naming the id must be a conflict, not a miss`)
})

check('a full page of unrelated hits is not proof the page is absent', () => {
  const fx = project()
  const filler = Array.from({ length: 10 }, (_, i) => ({ slug: `team/other-${i}`, chunk_text: `unrelated ${i}`, frontmatter: {} }))
  const wrapper = script(fx.fake, 'query-full.js', `
const hits = ${JSON.stringify(filler)}
process.stdout.write('----- [team] (rc=0, 10 lines) -----\\n' + JSON.stringify(hits) + '\\n')
`)
  const verdict = verify({ proposalId: 'p-20261209-777', bodyHash: 'abc123abc123', slug: 'nebis/p-20261209-777', env: { ...fx.env, NEBIS_GBRAIN_QUERY: wrapper }, home })
  // Ranked out of a full page: the search did not show it, which is not the
  // same claim as "the team brain does not have it".
  if (verdict.state !== 'unchecked') throw new Error(`state=${verdict.state}`)
})

check('a hash that only starts with ours does not confirm the page', () => {
  const fx = project()
  const wrapper = script(fx.fake, 'query-hashprefix.js', `
const hits = [{ slug: 'nebis/p-20261209-777', chunk_text: 'nebis_proposal: p-20261209-777\\nsha256:abc123abc123ff', frontmatter: {} }]
process.stdout.write('----- [team] (rc=0, 1 lines) -----\\n' + JSON.stringify(hits) + '\\n')
`)
  const verdict = verify({ proposalId: 'p-20261209-777', bodyHash: 'abc123abc123', slug: 'nebis/p-20261209-777', env: { ...fx.env, NEBIS_GBRAIN_QUERY: wrapper }, home })
  if (verdict.state === 'verified') throw new Error('a longer hash with our prefix was accepted')
})

check('a wrapper that never answers is unreachable, and fast', () => {
  const fx = project()
  const wrapper = script(fx.fake, 'query-hang.js', `setTimeout(() => process.stdout.write('done'), 5000)\n`)
  const started = Date.now()
  const result = query({ text: 'x', env: { ...fx.env, NEBIS_GBRAIN_QUERY: wrapper }, home, timeoutMs: 300 })
  const elapsed = Date.now() - started
  if (result.teamSeen) throw new Error('a hung wrapper produced a team section')
  if (result.failure !== 'timeout') throw new Error(`failure=${result.failure}`)
  if (elapsed > 2500) throw new Error(`the timeout took ${elapsed}ms`)
})

check('oversized wrapper output is a failure, not a truncated "verified"', () => {
  const fx = project()
  const wrapper = script(fx.fake, 'query-huge.js', `
const big = 'x'.repeat(17 * 1024 * 1024)
process.stdout.write('----- [team] (rc=0, 1 lines) -----\\n')
process.stdout.write('[{"slug":"nebis/p-20261209-777","chunk_text":"nebis_proposal: p-20261209-777 sha256:abc123abc123 ' + big + '"}]')
`)
  const verdict = verify({ proposalId: 'p-20261209-777', bodyHash: 'abc123abc123', slug: 'nebis/p-20261209-777', env: { ...fx.env, NEBIS_GBRAIN_QUERY: wrapper }, home })
  if (verdict.state === 'verified') throw new Error('a 17MB body was parsed as a verification')
})

check('a wrapper that exits non-zero but prints a page is still evidence', () => {
  const fx = project()
  const wrapper = script(fx.fake, 'query-nonzero.js', `
process.stdout.write('----- [team] (rc=1, 1 lines) -----\\n')
process.stdout.write('[{"slug":"nebis/p-20261209-777","chunk_text":"nebis_proposal: p-20261209-777 sha256:abc123abc123","frontmatter":{}}]\\n')
process.exit(1)
`)
  const verdict = verify({ proposalId: 'p-20261209-777', bodyHash: 'abc123abc123', slug: 'nebis/p-20261209-777', env: { ...fx.env, NEBIS_GBRAIN_QUERY: wrapper }, home })
  if (verdict.state !== 'verified') throw new Error(`state=${verdict.state}`)
})

/* --------------------------------------------------- local state on disk */

check('a corrupt job file is reported, and blocks the write instead of being trusted', () => {
  const fx = project()
  const id = approved(fx)
  fs.mkdirSync(path.dirname(jobPath(fx, id)), { recursive: true })
  fs.writeFileSync(jobPath(fx, id), '{ not json')
  const status = json(['publish', 'status'], { cwd: fx.dir, env: fx.env })
  if (status.unreadable.length !== 1) throw new Error(`unreadable=${JSON.stringify(status.unreadable)}`)
  const refused = run(['publish', id, '--write'], { cwd: fx.dir, env: fx.env, expectExit: 1 })
  if (!/unreadable/.test(refused.stderr)) throw new Error(refused.stderr)
  if (puts(fx) !== 0) throw new Error('a corrupt job was treated as permission to write')
})

check('a job that is a JSON array is unreadable, not a state called "undefined"', () => {
  const fx = project()
  const id = approved(fx)
  fs.mkdirSync(path.dirname(jobPath(fx, id)), { recursive: true })
  fs.writeFileSync(jobPath(fx, id), '[{"proposalId":"p-20261209-777"}]')
  const status = json(['publish', 'status'], { cwd: fx.dir, env: fx.env })
  if (status.unreadable.length !== 1) throw new Error(JSON.stringify(status))
  if (Object.keys(status.counts).some((key) => key === 'undefined')) throw new Error(JSON.stringify(status.counts))
})

check('a job that claims verified without naming the page is sent back for a real check', () => {
  const fx = project()
  const id = approved(fx)
  // Hand-written "proof": the exact shape a partial write or a bad restore leaves.
  fs.mkdirSync(path.dirname(jobPath(fx, id)), { recursive: true })
  fs.writeFileSync(
    jobPath(fx, id),
    JSON.stringify({ proposalId: id, state: 'verified', bodyHash: 'abc123abc123', remote: null, attempts: [] }),
  )
  const result = json(['publish', id, '--write'], { cwd: fx.dir, env: fx.env }, 3)
  if (result.state === 'verified') throw new Error('a job with no remote record was reported verified')
  if (!/job-inconsistent/.test(result.reason ?? '')) throw new Error(`reason=${result.reason}`)
  if (puts(fx) !== 0) throw new Error('an inconsistent job still reached the wrapper')
})

check('a job file whose id disagrees with its name is not loaded', () => {
  const fx = project()
  const id = approved(fx)
  fs.mkdirSync(path.dirname(jobPath(fx, id)), { recursive: true })
  fs.writeFileSync(
    jobPath(fx, id),
    JSON.stringify({ proposalId: 'p-20261209-999', state: 'retryable-failure', bodyHash: 'x', attempts: [] }),
  )
  const status = json(['publish', 'status'], { cwd: fx.dir, env: fx.env })
  if (status.unreadable.length !== 1) throw new Error(JSON.stringify(status))
  const retry = json(['publish', 'retry', '--all'], { cwd: fx.dir, env: fx.env }, 3)
  if (!retry.skipped.some((entry) => entry.state === 'unreadable')) throw new Error(JSON.stringify(retry))
  if (puts(fx) !== 0) throw new Error('a mismatched job reached the wrapper')
})

check('an unknown job state is a person’s decision, not a reason to write', () => {
  const fx = project()
  const id = approved(fx)
  fs.mkdirSync(path.dirname(jobPath(fx, id)), { recursive: true })
  fs.writeFileSync(
    jobPath(fx, id),
    JSON.stringify({ proposalId: id, state: 'publishing-ish', bodyHash: 'abc123abc123', attempts: [] }),
  )
  const result = json(['publish', id, '--write'], { cwd: fx.dir, env: fx.env }, 3)
  if (!/job-inconsistent/.test(result.reason ?? '')) throw new Error(`reason=${result.reason}`)
  if (puts(fx) !== 0) throw new Error('an unknown state reached the wrapper')
})

check('a traversal id in a job cannot write outside publish/jobs', () => {
  const fx = project()
  const id = approved(fx)
  const escape = path.join(fx.dir, '.nebis', 'publish', 'jobs', 'p-20261209-998.json')
  fs.mkdirSync(path.dirname(escape), { recursive: true })
  fs.writeFileSync(escape, JSON.stringify({ proposalId: '../../../../evil', state: 'retryable-failure', bodyHash: 'x', attempts: [] }))
  const status = json(['publish', 'status'], { cwd: fx.dir, env: fx.env })
  if (status.unreadable.length !== 1) throw new Error(JSON.stringify(status))
  json(['publish', 'retry', '--all'], { cwd: fx.dir, env: fx.env }, 3)
  if (fs.existsSync(path.join(fx.dir, 'evil.json'))) throw new Error('a traversal id created a file outside the store')
})

check('a corrupt merged proposal file is reported by the plan, not fatal', () => {
  const fx = project()
  const id = approved(fx)
  fs.writeFileSync(path.join(fx.dir, '.nebis', 'proposals', 'merged', 'p-20261209-990.json'), '{ broken')
  const plan = json(['publish', 'plan'], { cwd: fx.dir, env: fx.env })
  if (!plan.items.some((item) => item.proposalId === id)) throw new Error('the readable proposal disappeared with the broken one')
  if (plan.unreadable.length !== 1) throw new Error(`unreadable=${JSON.stringify(plan.unreadable)}`)
  const text = run(['publish', 'plan'], { cwd: fx.dir, env: fx.env })
  if (!/could not be read/.test(text.stdout)) throw new Error(text.stdout)
})

check('retry with both an id and --all is a bad invocation, not "retry everything"', () => {
  const fx = project()
  const id = approved(fx)
  const refused = run(['publish', 'retry', id, '--all'], { cwd: fx.dir, env: fx.env, expectExit: 2 })
  if (!/not both/.test(refused.stderr)) throw new Error(refused.stderr)
  if (puts(fx) !== 0) throw new Error('an ambiguous retry wrote to the wrapper')
})

/* --------------------------------------------------------- preflight gaps */

check('without the query wrapper nothing is written, because nothing could be verified', () => {
  const fx = project()
  const id = approved(fx)
  fs.rmSync(path.join(fx.fake, 'query.js'))
  const result = json(['publish', id, '--write'], { cwd: fx.dir, env: fx.env }, 1)
  if (!/query-wrapper-missing/.test(result.reason ?? '')) throw new Error(`reason=${result.reason}`)
  if (puts(fx) !== 0) throw new Error('a page was written with no way to verify it')
})

check('a page pending withdrawal is not quietly re-published', () => {
  const fx = project()
  const id = approved(fx)
  // First publish it, then ask for withdrawal, then try to write again.
  fs.writeFileSync(
    path.join(fx.fake, 'query.js'),
    `#!/usr/bin/env node
const fs=require('fs'),path=require('path')
const dir=${JSON.stringify(fx.fake)}
let hits=[]
try{hits=JSON.parse(fs.readFileSync(path.join(dir,'team.json'),'utf8'))}catch{}
process.stdout.write('----- [personal] (rc=0, 1 lines) -----\\n(no hits)\\n')
process.stdout.write('----- [team] (rc=0, '+hits.length+' lines) -----\\n'+JSON.stringify(hits)+'\\n')
`,
    { mode: 0o755 },
  )
  fs.writeFileSync(
    path.join(fx.fake, 'put.js'),
    `#!/usr/bin/env node
const fs=require('fs'),path=require('path')
const dir=${JSON.stringify(fx.fake)}
const a=process.argv.slice(2)
const slug=a[a.indexOf('--slug')+1]
let body=''
process.stdin.on('data',(d)=>{body+=d})
process.stdin.on('end',()=>{
  fs.mkdirSync(path.join(dir,'puts'),{recursive:true})
  const n=fs.readdirSync(path.join(dir,'puts')).length+1
  fs.writeFileSync(path.join(dir,'puts',n+'.json'),JSON.stringify({body}))
  fs.writeFileSync(path.join(dir,'team.json'),JSON.stringify([{slug,chunk_text:body,frontmatter:{}}]))
  process.exit(0)
})
`,
    { mode: 0o755 },
  )
  const first = json(['publish', id, '--write'], { cwd: fx.dir, env: fx.env })
  if (first.state !== 'verified') throw new Error(`first publish=${first.state} ${first.reason}`)
  run(['publish', 'withdraw', id], { cwd: fx.dir, env: fx.env, expectExit: 3 })
  const again = json(['publish', id, '--write'], { cwd: fx.dir, env: fx.env }, 3)
  if (again.state !== 'withdrawal-pending') throw new Error(`state=${again.state}`)
  if (puts(fx) !== 1) throw new Error(`a withdrawn page was re-published (${puts(fx)} writes)`)
})

check('a wrapper refusal (rc=2) stays retryable, so fixing the machine is enough', () => {
  const fx = project()
  const id = approved(fx)
  // The real wrapper uses 2 for "configuration/credential stub": the page was
  // never attempted. That must not become a state only a human can clear.
  fs.writeFileSync(
    path.join(fx.fake, 'put.js'),
    `#!/usr/bin/env node\nprocess.stdin.resume();process.stdin.on('end',()=>process.exit(2))\n`,
    { mode: 0o755 },
  )
  const first = json(['publish', id, '--write'], { cwd: fx.dir, env: fx.env }, 1)
  if (first.state !== 'retryable-failure') throw new Error(`state=${first.state}`)
  if (!/wrapper-refused\(rc=2\)/.test(first.reason ?? '')) throw new Error(`reason=${first.reason}`)
  const retry = json(['publish', 'retry', id], { cwd: fx.dir, env: fx.env }, 1)
  if (!retry.retried.some((entry) => entry.proposalId === id && entry.state === 'retryable-failure')) {
    throw new Error(JSON.stringify(retry))
  }
})

check('a job marked verified with a different hash is not "already published"', () => {
  const fx = project()
  const id = approved(fx)
  fs.mkdirSync(path.dirname(jobPath(fx, id)), { recursive: true })
  fs.writeFileSync(
    jobPath(fx, id),
    JSON.stringify({
      proposalId: id,
      state: 'verified',
      bodyHash: 'abc123abc123',
      remote: { slug: `nebis/${id}`, bodyHash: 'abc123abc123', verifiedAt: new Date().toISOString() },
      attempts: [],
    }),
  )
  const result = json(['publish', id, '--write'], { cwd: fx.dir, env: fx.env }, 3)
  if (result.state === 'verified') throw new Error('a different body was reported as already published')
  if (!/body-changed-since-publish/.test(result.reason ?? '')) throw new Error(`reason=${result.reason}`)
  if (puts(fx) !== 0) throw new Error('a changed body was written over the team page')
})

/* ------------------------------------------------------- the routing file */

check('a quoted whoami with a trailing comment keeps neither the quotes nor the comment', () => {
  const dir = path.join(sandbox, 'routing-quotes')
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
  if (routing.whoami !== 'someone') throw new Error(`whoami=${JSON.stringify(routing.whoami)}`)
  if (routing.url !== 'https://team.invalid') throw new Error(`url=${JSON.stringify(routing.url)}`)
  if (routing.credentials !== 'configured') throw new Error(`credentials=${routing.credentials}`)
  if (!routing.enabled) throw new Error('enabled was not read')
})

check('a CRLF routing file and a quoted boolean are still readable', () => {
  const dir = path.join(sandbox, 'routing-crlf')
  fs.mkdirSync(path.join(dir, '.gbrain'), { recursive: true })
  fs.writeFileSync(
    path.join(dir, '.gbrain', 'team-routing.yaml'),
    'install_state: complete\r\nteam_brain:\r\n  url: "https://team.invalid"\r\n  client_id: "cid"\r\n  client_secret: "s"\r\nwhoami: "t"\r\nenabled: "true"\r\n',
  )
  const routing = readRouting({ home: dir })
  if (!routing.enabled) throw new Error('a quoted/CRLF enabled flag was read as false')
  if (routing.credentials !== 'configured') throw new Error(`credentials=${routing.credentials}`)
})

check('a truncated token cache is a missing token, never a bound one', () => {
  const dir = path.join(sandbox, 'token-truncated')
  fs.mkdirSync(path.join(dir, '.gbrain'), { recursive: true })
  fs.writeFileSync(path.join(dir, '.gbrain', 'oauth-token-cache.json'), '{"access_token":"abc","expires_at":')
  const credentials = readCredentials({ home: dir, routing: { whoami: null } })
  if (credentials.present) throw new Error('a truncated cache was read as present')
  if (credentials.userBound) throw new Error('a truncated cache was read as user-bound')
})

check('a token cache that is an array has no user binding', () => {
  const dir = path.join(sandbox, 'token-array')
  fs.mkdirSync(path.join(dir, '.gbrain'), { recursive: true })
  fs.writeFileSync(path.join(dir, '.gbrain', 'oauth-token-cache.json'), '[{"access_token":"abc"}]')
  const credentials = readCredentials({ home: dir, routing: { whoami: null } })
  if (credentials.userBound) throw new Error('an array cache was read as user-bound')
  if (credentials.expired !== null) throw new Error(`expired=${credentials.expired}`)
})

check('a _broken cache is reported broken even when it still carries a token', () => {
  const dir = path.join(sandbox, 'token-broken')
  fs.mkdirSync(path.join(dir, '.gbrain'), { recursive: true })
  fs.writeFileSync(
    path.join(dir, '.gbrain', 'oauth-token-cache.json'),
    JSON.stringify({ access_token: 'still-here', expires_at: Date.now() / 1000 + 3600, user_id: 'u', _broken: 'refresh failed' }),
  )
  const credentials = readCredentials({ home: dir, routing: { whoami: 't' } })
  if (!credentials.broken) throw new Error('the _broken marker was ignored')
})

process.stdout.write(`\n${passed} passed, ${failed} failed\n`)
fs.rmSync(sandbox, { recursive: true, force: true })
process.exit(failed > 0 ? 1 : 0)
