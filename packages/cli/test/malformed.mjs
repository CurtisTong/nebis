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
 * The remote backend is the generic `remote-provider/v1` stub in
 * `support/remote-provider-stub.mjs`; the backend-specific parsing tests (one
 * wrapper's stdout, routing file, token cache) live in
 * `@nebis/provider-gbrain`'s own suite.
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'


const BIN = path.resolve(fileURLToPath(new URL('..', import.meta.url)), 'bin', 'nebis.mjs')
const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'nebis-malformed-'))
const home = path.join(sandbox, 'home')
fs.mkdirSync(home, { recursive: true })
delete process.env.DSH_PROFILE_DIR
delete process.env.NEBIS_TEAM_DIR
delete process.env.NEBIS_REMOTE_DIR

// The suite must not inherit a real provider through PATH: PATH is narrowed so
// nothing a developer installed can answer through a name lookup.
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

/** The generic `remote-provider/v1` stub used by every fixture below. */
const STUB = path.join(path.dirname(fileURLToPath(import.meta.url)), 'support', 'remote-provider-stub.mjs')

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
  const env = childEnv({ NEBIS_FAKE_DIR: fake, NEBIS_REMOTE_PROVIDER: STUB })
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

check('a provider that reports not ready stops the write before anything is sent', () => {
  const fx = project()
  const id = approved(fx)
  // The provider's own doctor (probe=false) is the only pre-flight gate; when it
  // says it is not ready, nothing is written because nothing could be verified.
  const result = json(['publish', id, '--write'], { cwd: fx.dir, env: { ...fx.env, NEBIS_FAKE_DOCTOR_OK: '0' } }, 1)
  if (!/provider-not-ready/.test(result.reason ?? '')) throw new Error(`reason=${result.reason}`)
  if (puts(fx) !== 0) throw new Error('a page was written with no way to verify it')
})

check('a page pending withdrawal is not quietly re-published', () => {
  const fx = project()
  const id = approved(fx)
  // First publish it, then ask for withdrawal, then try to write again. The
  // generic stub records the put and writes the page into its fake team.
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
  // A provider reporting 2 for "configuration/credential stub": the page was
  // never attempted. That must not become a state only a human can clear.
  const refused = { ...fx.env, NEBIS_FAKE_RC: '2' }
  const first = json(['publish', id, '--write'], { cwd: fx.dir, env: refused }, 1)
  if (first.state !== 'retryable-failure') throw new Error(`state=${first.state}`)
  if (!/wrapper-refused\(rc=2\)/.test(first.reason ?? '')) throw new Error(`reason=${first.reason}`)
  const retry = json(['publish', 'retry', id], { cwd: fx.dir, env: refused }, 1)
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

process.stdout.write(`\n${passed} passed, ${failed} failed\n`)
fs.rmSync(sandbox, { recursive: true, force: true })
process.exit(failed > 0 ? 1 : 0)
