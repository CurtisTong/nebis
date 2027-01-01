#!/usr/bin/env node
/**
 * Publish-to-team tests.
 *
 * The remote backend is stood in by the generic `remote-provider/v1` stub in
 * `support/remote-provider-stub.mjs`: it records the markdown it was handed,
 * can fail on demand, and answers queries from a small JSON "team brain". That
 * is enough to test the promise that matters — a publish is only `verified`
 * when the page is readable back — without a network or a credential, and
 * without depending on one provider's wrapper scripts.
 *
 * What is deliberately *not* tested here: the platform's own semantics (dedup,
 * frontmatter retention, withdraw). Those are Phase A of
 * `docs/archive/team-knowledge-publish.md`; the adapter only claims what the wrapper
 * contract documents, and `provider doctor` says so.
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawn, spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

import { bodyHashOf, eligibilityOf, planItem, readPolicy, renderBody, replayEvidenceOf, titleOf } from '../dist/publish.js'

const BIN = path.resolve(fileURLToPath(new URL('..', import.meta.url)), 'bin', 'nebis.mjs')

const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'nebis-publish-'))
const home = path.join(sandbox, 'home')
const work = path.join(sandbox, 'work')
fs.mkdirSync(home, { recursive: true })
fs.mkdirSync(work, { recursive: true })
process.env.HOME = home
process.env.USERPROFILE = home
delete process.env.NEBIS_REMOTE_DIR
// The stub provider is reached by absolute path; PATH is narrowed so nothing a
// developer has installed can answer through a name lookup.
process.env.PATH = `${path.dirname(process.execPath)}:/usr/bin:/bin`

let passed = 0
let failed = 0

let pendingAsync = []
function checkAsync(name, fn) {
  pendingAsync.push({ name, fn })
}

async function flushAsync() {
  for (const { name, fn } of pendingAsync) {
    try {
      await fn()
      passed += 1
      process.stdout.write(`  ok    ${name}\n`)
    } catch (err) {
      failed += 1
      process.stdout.write(`  FAIL  ${name}\n        ${String(err.message).split('\n')[0]}\n`)
    }
  }
  pendingAsync = []
}

/** Start a command and resolve with its result, without blocking the loop. */
function runDetached(args, { cwd = work, env = process.env } = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [BIN, ...args], { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (chunk) => (stdout += chunk))
    child.stderr.on('data', (chunk) => (stderr += chunk))
    child.on('close', (code) => resolve({ code: code ?? 1, stdout, stderr }))
  })
}

function check(name, fn) {
  try {
    fn()
    passed += 1
    process.stdout.write(`  ok    ${name}\n`)
  } catch (err) {
    failed += 1
    process.stdout.write(`  FAIL  ${name}\n        ${String(err.message).split('\n')[0]}\n`)
  }
}

function run(args, { cwd = work, env = process.env, expectExit = 0, input = null } = {}) {
  const result = spawnSync(process.execPath, [BIN, ...args], {
    cwd,
    env,
    input: input ?? undefined,
    encoding: 'utf8',
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  const code = result.status ?? 1
  if (code !== expectExit) {
    throw new Error(`nebis ${args.join(' ')}: expected exit ${expectExit}, got ${code}\n${result.stderr ?? ''}${result.stdout ?? ''}`)
  }
  return { code, stdout: result.stdout ?? '', stderr: result.stderr ?? '' }
}

function jsonAt(args, opts = {}, expectExit = 0) {
  const result = run([...args, '--json'], { ...opts, expectExit })
  try {
    return JSON.parse(result.stdout)
  } catch {
    throw new Error(`expected JSON from nebis ${args.join(' ')}:\n${result.stdout.slice(0, 400)}\n${result.stderr.slice(0, 400)}`)
  }
}

function json(args, opts) {
  return jsonAt(args, opts, 0)
}

/** The generic `remote-provider/v1` stub the kernel talks to. */
const STUB = path.join(path.dirname(fileURLToPath(import.meta.url)), 'support', 'remote-provider-stub.mjs')

let fixtureCount = 0
/** A project store plus its own fake team brain, so tests cannot see each other. */
function fixture({ config = null } = {}) {
  fixtureCount += 1
  const dir = path.join(sandbox, `project-${fixtureCount}`)
  const fake = path.join(sandbox, `fake-${fixtureCount}`)
  fs.mkdirSync(dir, { recursive: true })
  fs.mkdirSync(fake, { recursive: true })
  fs.writeFileSync(path.join(dir, 'README.md'), '# fixture\n')
  run(['init', '--json'], { cwd: dir })
  // Every merge fixture cites session `s`, and the gate only vouches for a session
  // the queue actually holds. One observation keeps these fixtures about
  // publishing rather than about the evidence gate.
  run(['record', '--json', '--source', 'plugin'], {
    cwd: dir,
    input: JSON.stringify({ tool: 'claude-code', session: 's', outcome: 'failed', signals: [{ type: 'S1', name: 'x', count: 1 }] }),
  })
  if (config) fs.writeFileSync(path.join(dir, '.nebis', 'config.json'), JSON.stringify(config))
  return {
    dir,
    fake,
    env: { ...process.env, HOME: home, NEBIS_FAKE_DIR: fake, NEBIS_REMOTE_PROVIDER: STUB },
    file: (name) => path.join(dir, name),
  }
}

let proposalCount = 100
/** File a proposal and accept it, so it is in `merged/` — the only publishable state. */
function mergedMemory(fx, claim, overrides = {}) {
  proposalCount += 1
  const id = `p-20261209-${proposalCount}`
  const file = fx.file(`${id}.json`)
  fs.writeFileSync(
    file,
    JSON.stringify({
      id,
      scope: 'memory',
      action: 'add',
      target: 'memory.jsonl',
      confidence: 'high',
      claim,
      evidence: [{ session: 's', step: 1, signal: 'S1' }],
      ...overrides,
    }),
  )
  run(['propose', '--file', file], { cwd: fx.dir, env: fx.env })
  run(['proposal', 'accept', id], { cwd: fx.dir, env: fx.env })
  return id
}

function mergedSkill(fx, name, overrides = {}) {
  proposalCount += 1
  const id = `p-20261209-${proposalCount}`
  const file = fx.file(`${id}.json`)
  fs.writeFileSync(
    file,
    JSON.stringify({
      id,
      scope: 'skill',
      action: 'add',
      target: name,
      confidence: 'high',
      claim: `adopt the ${name} workflow`,
      evidence: [{ session: 's', step: 1, signal: 'S1' }],
      patch: { after: `---\nname: ${name}\ndescription: the ${name} workflow\n---\n\nWhen the build fails, read the first error line before changing anything.\n` },
      ...overrides,
    }),
  )
  run(['propose', '--file', file], { cwd: fx.dir, env: fx.env })
  // A skill proposal needs the replay gate, so without a run it is high risk by
  // design. `--force` is how a person merges it anyway; what the publish policy
  // does with a skill is a separate decision, and that is what this tests.
  run(['proposal', 'accept', id, '--force'], { cwd: fx.dir, env: fx.env })
  return id
}

function puts(fx) {
  const dir = path.join(fx.fake, 'puts')
  if (!fs.existsSync(dir)) return []
  return fs.readdirSync(dir).map((name) => JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8')))
}

function jobOf(fx, id) {
  return JSON.parse(fs.readFileSync(path.join(fx.dir, '.nebis', 'publish', 'jobs', `${id}.json`), 'utf8'))
}

/* ------------------------------------------------------------------ pure */

check('the policy is read from config, defaulting to the conservative side', () => {
  const defaults = readPolicy({})
  if (!defaults.enabled || defaults.allowSkills || defaults.prefix !== 'nebis') {
    throw new Error(`defaults=${JSON.stringify(defaults)}`)
  }
  const configured = readPolicy({ PUBLISH_ENABLED: false, PUBLISH_ALLOW_SKILLS: true, PUBLISH_DENY_PROJECTS: ['private'], PUBLISH_SLUG_PREFIX: 'team' })
  if (configured.enabled || !configured.allowSkills || configured.prefix !== 'team') throw new Error(JSON.stringify(configured))
  if (configured.hash === defaults.hash) throw new Error('the policy hash did not change with the policy')
})

check('the body hash covers the knowledge, not the render', () => {
  const a = bodyHashOf({ kind: 'memory', text: 'same claim', projectId: 'p1' })
  const b = bodyHashOf({ kind: 'memory', text: 'same claim', projectId: 'p1' })
  const changed = bodyHashOf({ kind: 'memory', text: 'different claim', projectId: 'p1' })
  const moved = bodyHashOf({ kind: 'memory', text: 'same claim', projectId: 'p2' })
  if (a !== b) throw new Error('the same knowledge hashed differently')
  if (a === changed || a === moved) throw new Error('the hash does not distinguish knowledge or project')
})

check('the rendered body carries the way back to the proposal', () => {
  const proposal = { id: 'p-20261209-777', scope: 'memory', action: 'add', claim: 'Use the wrapper.', appliedAt: '2026-12-09T01:02:03Z' }
  const item = {
    proposalId: proposal.id,
    kind: 'memory',
    title: titleOf(proposal, proposal.claim),
    bodyHash: 'abc123def456',
    project: { name: 'acme', id: 'pid123' },
  }
  const body = renderBody({ proposal, item, policy: readPolicy({}), publishedAt: proposal.appliedAt })
  for (const expected of ['p-20261209-777', 'sha256:abc123def456', 'nebis_project: pid123', 'project: "acme"', 'type: convention', '2026-12-09']) {
    if (!body.includes(expected)) throw new Error(`body is missing ${expected}\n${body}`)
  }
  if (/\/Users\/|\/home\//.test(body)) throw new Error('the body contains an absolute path')
})

check('a claim that names a local path is refused before it can travel', () => {
  const policy = readPolicy({})
  const reasons = eligibilityOf({
    proposal: { scope: 'memory', action: 'add' },
    policy,
    project: { name: 'acme', id: 'x' },
    text: 'the config lives at /Users/someone/secret/config.json',
  })
  if (!reasons.some((reason) => reason.startsWith('contains-local-path'))) throw new Error(JSON.stringify(reasons))
})

check('skills need both the switch and the replay gate', () => {
  const strict = readPolicy({})
  const noReplay = eligibilityOf({ proposal: { scope: 'skill', action: 'add' }, policy: strict, project: { name: 'a', id: 'x' }, text: 'body' })
  if (!noReplay.some((reason) => reason.startsWith('skills-not-enabled'))) throw new Error(JSON.stringify(noReplay))
  const loose = readPolicy({ PUBLISH_ALLOW_SKILLS: true })
  const gated = eligibilityOf({ proposal: { scope: 'skill', action: 'add' }, policy: loose, project: { name: 'a', id: 'x' }, text: 'body' })
  if (!gated.includes('skill-without-replay-gate')) throw new Error(JSON.stringify(gated))
  const fresh = { found: true, ageDays: 2, retentionDays: 90 }
  const replay = eligibilityOf({
    proposal: { scope: 'skill', action: 'add', replay: { candidateVerified: true } },
    policy: loose,
    project: { name: 'a', id: 'x' },
    text: 'body',
    replay: fresh,
  })
  if (replay.length !== 0) throw new Error(JSON.stringify(replay))
})

check('with skills allowed, the evidence behind one has to still exist and be current', () => {
  // The gate was believed at accept time; this asks whether its evidence is still
  // there. A page presenting a skill as measured, backed by a run that retention
  // has already removed, is a claim nobody can check any more.
  const loose = readPolicy({ PUBLISH_ALLOW_SKILLS: true })
  const proposal = { scope: 'skill', action: 'add', replay: { candidateVerified: true } }
  const judge = (replay) => eligibilityOf({ proposal, policy: loose, project: { name: 'a', id: 'x' }, text: 'body', replay })

  const missing = judge({ found: false, ageDays: null, retentionDays: 90 })
  if (!missing.some((reason) => reason.startsWith('skill-replay-missing'))) throw new Error(JSON.stringify(missing))

  const expired = judge({ found: true, ageDays: 200.4, retentionDays: 90 })
  if (!expired.includes('skill-replay-expired(200d > REPLAY_RETENTION_DAYS 90d)')) throw new Error(JSON.stringify(expired))

  // A run with no readable timestamp cannot prove it is inside the window, and
  // "cannot prove" is not "is fine": found is what is asked, not assumed.
  const undated = judge({ found: true, ageDays: null, retentionDays: 90 })
  if (undated.length !== 0) throw new Error(`a run without a readable date was refused: ${JSON.stringify(undated)}`)

  const unchecked = judge(null)
  if (!unchecked.some((reason) => reason.startsWith('skill-replay-unchecked'))) throw new Error(JSON.stringify(unchecked))

  // With skills switched off the switch is the thing to fix: adding a replay reason
  // would send the member to a fix that leaves them stopped anyway.
  const strict = readPolicy({})
  const off = eligibilityOf({ proposal, policy: strict, project: { name: 'a', id: 'x' }, text: 'body', replay: { found: false, ageDays: null, retentionDays: 90 } })
  if (!off.some((reason) => reason.startsWith('skills-not-enabled')) || off.some((reason) => reason.startsWith('skill-replay-'))) {
    throw new Error(JSON.stringify(off))
  }
})

check('the run a skill cites is looked up in the store, and absence is reported as absence', () => {
  // The lookup reads one file. It does not need a whole store: what it has to get
  // right is the three answers — a run inside the window, one past it, and one
  // that is not there — plus the retention the caller is judging against.
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'nebis-publish-replay-'))
  try {
    const cwd = path.join(directory, 'repo')
    const runs = path.join(cwd, '.nebis', 'replay', 'runs')
    fs.mkdirSync(runs, { recursive: true })
    const day = 86400000
    const writeRun = (id, finished) => fs.writeFileSync(path.join(runs, `${id}.json`), JSON.stringify({ id, finished, verdict: 'improved' }))
    writeRun('r-fresh', new Date(Date.now() - 2 * day).toISOString())

    const fresh = replayEvidenceOf({ proposal: { scope: 'skill', replay: { runId: 'r-fresh' } }, storeScope: 'project', cwd, config: {} })
    if (fresh.found !== true || fresh.ageDays > 3 || fresh.retentionDays !== 90) throw new Error(JSON.stringify(fresh))

    writeRun('r-old', new Date(Date.now() - 200 * day).toISOString())
    const old = replayEvidenceOf({
      proposal: { scope: 'skill', replay: { runId: 'r-old' } },
      storeScope: 'project',
      cwd,
      config: { REPLAY_RETENTION_DAYS: 30 },
    })
    if (old.retentionDays !== 30 || old.ageDays < 199) throw new Error(JSON.stringify(old))

    const gone = replayEvidenceOf({ proposal: { scope: 'skill', replay: { runId: 'r-gone' } }, storeScope: 'project', cwd, config: {} })
    if (gone.found !== false) throw new Error(JSON.stringify(gone))

    // A proposal that cites nothing at all: still absent, not an error.
    const none = replayEvidenceOf({ proposal: { scope: 'skill' }, storeScope: 'project', cwd, config: {} })
    if (none.found !== false) throw new Error(JSON.stringify(none))
  } finally {
    fs.rmSync(directory, { recursive: true, force: true })
  }
})

check('a plan item carries the run lookup with it, so nothing can skip the check', () => {
  // `eligibilityOf` can be called without a lookup; `planItem` — the one path a
  // plan takes — must never do that, or the reason list says "publishable" about a
  // skill whose evidence nobody looked for.
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'nebis-publish-plan-'))
  try {
    const policy = readPolicy({ PUBLISH_ALLOW_SKILLS: true })
    const proposal = {
      id: 'p-20261211-001',
      scope: 'skill',
      action: 'amend',
      target: 'demo',
      claim: 'a rule worth sharing',
      patch: { after: '---\nname: demo\ndescription: d\n---\n\nbody\n' },
      replay: { runId: 'r-not-there', verdict: 'improved' },
    }
    const item = planItem({ proposal, bucket: 'merged', policy, cwd: directory, storeScope: 'project', config: {} })
    if (!item.reasons.some((reason) => reason.startsWith('skill-replay-missing'))) throw new Error(JSON.stringify(item.reasons))
    if (item.eligible !== false) throw new Error('a skill with no evidence left was called publishable')

    const runs = path.join(directory, '.nebis', 'replay', 'runs')
    fs.mkdirSync(runs, { recursive: true })
    fs.writeFileSync(path.join(runs, 'r-not-there.json'), JSON.stringify({ id: 'r-not-there', finished: new Date().toISOString(), verdict: 'improved' }))
    const current = planItem({ proposal, bucket: 'merged', policy, cwd: directory, storeScope: 'project', config: {} })
    if (current.reasons.length !== 0) throw new Error(JSON.stringify(current.reasons))
    if (current.eligible !== true) throw new Error('a skill with fresh evidence was not publishable')
  } finally {
    fs.rmSync(directory, { recursive: true, force: true })
  }
})

/* --------------------------------------------------------------- provider */

check('provider list shows only the configured provider, and nothing when none is configured', () => {
  const fx = fixture()
  const listed = json(['provider', 'list'], { cwd: fx.dir, env: fx.env })
  if (listed.providers.length !== 1) throw new Error(JSON.stringify(listed.providers))
  const provider = listed.providers[0]
  if (provider.id !== 'custom' || !provider.available) throw new Error(JSON.stringify(provider))
  if (!provider.capabilities.publish || !provider.capabilities.verify) throw new Error(JSON.stringify(provider.capabilities))
  // Generic fields only: the old built-in provider's `put wrapper` / `token
  // cache` labels are not part of the kernel's provider list any more.
  const text = run(['provider', 'list'], { cwd: fx.dir, env: fx.env }).stdout
  if (!/custom/.test(text) || /put wrapper|token cache/i.test(text)) throw new Error(text)
  // A machine with no provider configured is not an error: the list is empty and
  // the text says how to configure one.
  const bare = { ...fx.env }
  delete bare.NEBIS_REMOTE_PROVIDER
  delete bare.REMOTE_PROVIDER
  const none = json(['provider', 'list'], { cwd: fx.dir, env: bare })
  if (none.providers.length !== 0) throw new Error(JSON.stringify(none))
  const noneText = run(['provider', 'list'], { cwd: fx.dir, env: bare }).stdout
  if (!/NEBIS_REMOTE_PROVIDER/.test(noneText) || !/REMOTE_PROVIDER/.test(noneText)) throw new Error(noneText)
})

check('provider doctor and publish refuse clearly when no provider is configured', () => {
  const fx = fixture()
  const id = mergedMemory(fx, 'A claim that cannot travel without a configured provider.')
  const bare = { ...fx.env }
  delete bare.NEBIS_REMOTE_PROVIDER
  delete bare.REMOTE_PROVIDER
  const doctor = run(['provider', 'doctor', '--json'], { cwd: fx.dir, env: bare, expectExit: 2 })
  if (!/no remote provider configured/.test(doctor.stderr)) throw new Error(doctor.stderr)
  if (!/NEBIS_REMOTE_PROVIDER/.test(doctor.stdout)) throw new Error(doctor.stdout)
  const write = run(['publish', id, '--write', '--json'], { cwd: fx.dir, env: bare, expectExit: 2 })
  if (!/no remote provider configured/.test(write.stderr)) throw new Error(write.stderr)
  const pull = run(['pull', 'anything', '--json'], { cwd: fx.dir, env: bare, expectExit: 2 })
  if (!/no remote provider configured/.test(pull.stderr)) throw new Error(pull.stderr)
  // Planning and status are local and still work without a provider; their
  // `provider` field is null, not a hardcoded backend id.
  const plan = json(['publish', 'plan'], { cwd: fx.dir, env: bare })
  if (plan.provider !== null) throw new Error(`provider=${plan.provider}`)
  if (puts(fx).length !== 0) throw new Error('a provider-less invocation wrote')
})

check('provider doctor is generic: preflight and checks come from the provider', () => {
  const fx = fixture()
  const report = json(['provider', 'doctor', 'custom'], { cwd: fx.dir, env: fx.env })
  if (report.provider !== 'custom' || report.ok !== true || report.preflight !== true) throw new Error(JSON.stringify(report))
  if (report.contract !== 'remote-provider/v1') throw new Error(`contract=${report.contract}`)
  if (!Array.isArray(report.checks) || report.checks.length === 0) throw new Error(JSON.stringify(report.checks))
  const notReady = jsonAt(['provider', 'doctor', 'custom'], { cwd: fx.dir, env: { ...fx.env, NEBIS_FAKE_DOCTOR_OK: '0' } }, 1)
  if (notReady.ok !== false || notReady.preflight !== false) throw new Error(JSON.stringify(notReady))
  // Publish pre-flight asks the same doctor without probing: a provider that
  // reports itself not ready stops the write before anything is sent, and the
  // `probe=false` in the detail proves the gate did not query the team.
  const id = mergedMemory(fx, 'A claim blocked by a provider that reports not ready.')
  const blocked = jsonAt(['publish', id, '--write'], { cwd: fx.dir, env: { ...fx.env, NEBIS_FAKE_DOCTOR_OK: '0' } }, 1)
  if (blocked.state !== 'retryable-failure' || !/provider-not-ready/.test(String(blocked.reason ?? ''))) throw new Error(JSON.stringify(blocked))
  if (puts(fx).length !== 0) throw new Error('a write was attempted while the provider said it was not ready')
  if (!/probe=false/.test(String(blocked.job?.detail ?? ''))) throw new Error(JSON.stringify(blocked.job?.detail))
})

/* ---------------------------------------------------------------- publish */

check('publish plan is a plan: eligible work is shown and nothing is written', () => {
  const fx = fixture()
  const id = mergedMemory(fx, 'Read the first failing test, not the last one.')
  const payload = json(['publish', 'plan'], { cwd: fx.dir, env: fx.env })
  const item = payload.items.find((entry) => entry.proposalId === id)
  if (!item) throw new Error('the merged proposal is not planned')
  if (!item.eligible || item.reasons.length !== 0) throw new Error(JSON.stringify(item.reasons))
  if (item.slug !== `nebis/${id}`) throw new Error(`slug=${item.slug}`)
  if (!/^[0-9a-f]{12}$/.test(item.bodyHash)) throw new Error(`hash=${item.bodyHash}`)
  if (item.state !== 'approved') throw new Error(`state=${item.state}`)
  if (puts(fx).length !== 0) throw new Error('the plan wrote to the wrapper')
  const jobDir = path.join(fx.dir, '.nebis', 'publish', 'jobs')
  if (fs.existsSync(jobDir) && fs.readdirSync(jobDir).length > 0) throw new Error('the plan created a job file')
})

check('an unapproved proposal is visible in the plan and refused by --write', () => {
  const fx = fixture()
  proposalCount += 1
  const id = `p-20261209-${proposalCount}`
  fs.writeFileSync(
    fx.file(`${id}.json`),
    JSON.stringify({ id, scope: 'memory', action: 'add', target: 'memory.jsonl', confidence: 'high', claim: 'not approved yet', evidence: [{ session: 's', step: 1, signal: 'S1' }] }),
  )
  run(['propose', '--file', fx.file(`${id}.json`)], { cwd: fx.dir, env: fx.env })
  const plan = json(['publish', 'plan'], { cwd: fx.dir, env: fx.env })
  if (!plan.notApproved.some((entry) => entry.proposalId === id)) throw new Error('a pending proposal is invisible')
  const refused = run(['publish', id, '--write'], { cwd: fx.dir, env: fx.env, expectExit: 3 })
  if (!/pending/.test(refused.stderr)) throw new Error(refused.stderr)
  if (puts(fx).length !== 0) throw new Error('an unapproved proposal reached the wrapper')
})

check('publish without --write stops at the plan', () => {
  const fx = fixture()
  const id = mergedMemory(fx, 'One claim that is ready.')
  const payload = json(['publish', id], { cwd: fx.dir, env: fx.env })
  if (payload.write !== false) throw new Error('the dry run claims it wrote')
  if (payload.item.proposalId !== id) throw new Error('the wrong item is planned')
  if (puts(fx).length !== 0) throw new Error('a dry run wrote to the wrapper')
})

check('--write publishes, then verifies by query-back, and records the remote slug', () => {
  const fx = fixture()
  const id = mergedMemory(fx, 'Pin the wrapper version when a publish changes behaviour.')
  const payload = json(['publish', id, '--write'], { cwd: fx.dir, env: fx.env })
  if (payload.state !== 'verified') throw new Error(`state=${payload.state} reason=${payload.reason}`)
  if (payload.remote?.slug !== `nebis/${id}`) throw new Error(`remote=${JSON.stringify(payload.remote)}`)
  if (payload.wrapper?.rc !== 0) throw new Error(`wrapper=${JSON.stringify(payload.wrapper)}`)
  const written = puts(fx)
  if (written.length !== 1) throw new Error(`puts=${written.length}`)
  const body = written[0].body
  for (const expected of [id, `sha256:${payload.item.bodyHash}`, 'type: convention', 'nebis_project:']) {
    if (!body.includes(expected)) throw new Error(`the published body is missing ${expected}`)
  }
  if (/\/Users\//.test(body)) throw new Error('the published body leaks an absolute path')
  const job = jobOf(fx, id)
  if (job.state !== 'verified' || job.remote.slug !== `nebis/${id}`) throw new Error(JSON.stringify(job))
  if (job.bodyHash !== payload.item.bodyHash) throw new Error('the job hash and the plan hash disagree')
})

check('a second --write finds the page instead of writing a duplicate', () => {
  const fx = fixture()
  const id = mergedMemory(fx, 'A claim that is already in the team brain.')
  run(['publish', id, '--write'], { cwd: fx.dir, env: fx.env })
  const again = json(['publish', id, '--write'], { cwd: fx.dir, env: fx.env })
  if (again.state !== 'verified') throw new Error(`state=${again.state}`)
  if (!again.alreadyVerified) throw new Error('the second run did not recognise the existing page')
  if (puts(fx).length !== 1) throw new Error(`a duplicate was written (${puts(fx).length} puts)`)
})

check('a wrapper failure is retryable, and the retry verifies the real page', () => {
  const fx = fixture()
  const id = mergedMemory(fx, 'Refuse to trust an exit code without a query-back.')
  const state = jsonAt(['publish', id, '--write'], { cwd: fx.dir, env: { ...fx.env, NEBIS_FAKE_RC: '1' } }, 1)
  if (state.state !== 'retryable-failure') throw new Error(`state=${state.state}`)
  if (state.remote) throw new Error('a failed write recorded a remote page')
  if (jobOf(fx, id).state === 'verified') throw new Error('a failed write was recorded as verified')
  const retried = json(['publish', 'retry', '--all'], { cwd: fx.dir, env: fx.env })
  if (!retried.retried.some((entry) => entry.proposalId === id && entry.state === 'verified')) {
    throw new Error(JSON.stringify(retried))
  }
  if (jobOf(fx, id).state !== 'verified') throw new Error('the retry did not persist')
})

check('a zero exit code without a team section is not a published page', () => {
  const fx = fixture()
  const id = mergedMemory(fx, 'The wrapper said ok and the team did not.')
  const payload = jsonAt(['publish', id, '--write'], { cwd: fx.dir, env: { ...fx.env, NEBIS_FAKE_NO_TEAM: '1' } }, 1)
  if (payload.state === 'verified') throw new Error('rc=0 without a team read-back was reported verified')
  if (!/team-not-consulted|verify-miss/.test(payload.reason ?? '')) throw new Error(`reason=${payload.reason}`)
  if (payload.remote) throw new Error('a remote page was invented')
  if (jobOf(fx, id).state !== 'retryable-failure') throw new Error('the job does not remember the miss')
})

check('two verify misses become needs-review, and only a person re-runs it', () => {
  const fx = fixture()
  const id = mergedMemory(fx, 'Trust only a page that can be read back.')
  run(['publish', id, '--write'], { cwd: fx.dir, env: { ...fx.env, NEBIS_FAKE_NO_TEAM: '1' }, expectExit: 1 })
  const payload = jsonAt(['publish', 'retry', id], { cwd: fx.dir, env: { ...fx.env, NEBIS_FAKE_NO_TEAM: '1' } }, 1)
  if (!payload.retried.some((entry) => entry.state === 'needs-review')) throw new Error(JSON.stringify(payload))
  const refused = run(['publish', 'retry', id], { cwd: fx.dir, env: fx.env, expectExit: 3 })
  if (!/needs-review/.test(refused.stderr)) throw new Error(refused.stderr)
  // A human looking at the page and re-running is the escape hatch, and it
  // verifies rather than blindly writing.
  const human = json(['publish', id, '--write'], { cwd: fx.dir, env: fx.env })
  if (human.state !== 'verified') throw new Error(`state=${human.state}`)
})

check('a deterministic wrapper refusal is parked for a person, not retried', () => {
  const fx = fixture()
  const id = mergedMemory(fx, 'A claim whose wrapper refuses the same way every time.')
  // Measured on a live dual write: the personal brain already held the page, so
  // `capture` answered `revision_required`; the wrapper returned rc=1 and every
  // retry wrote again, failed identically and queued another copy in the
  // platform's pending captures. A body that meets the same refusal every time is
  // not a transient, and the attempt budget must not be spent on it.
  const refused = {
    ...fx.env,
    NEBIS_FAKE_TERMINAL_REFUSAL: 'revision_required',
    NEBIS_FAKE_TERMINAL_REASON: 'the remote page already exists at an older revision; publish under a new slug or resolve it remotely',
  }
  const payload = jsonAt(['publish', id, '--write'], { cwd: fx.dir, env: refused }, 3)
  if (payload.state !== 'needs-review') throw new Error(`state=${payload.state}`)
  if (!/wrapper-refused\(revision_required\)/.test(String(payload.reason ?? ''))) throw new Error(`reason=${payload.reason}`)
  // The kernel carries the provider's own human reason through; it does not
  // hardcode one backend's wording.
  if (!/publish under a new slug/.test(String(payload.reason ?? ''))) throw new Error(`no fix in: ${payload.reason}`)
  // Nothing was retried: one attempt, one record.
  if (jobOf(fx, id).attempts.length !== 1) throw new Error(`attempts=${jobOf(fx, id).attempts.length}`)
})

check('a conflicting body hash stops before the wrapper runs', () => {
  const fx = fixture()
  const id = mergedMemory(fx, 'A claim that already exists with other content.')
  fs.writeFileSync(
    path.join(fx.fake, 'team.json'),
    JSON.stringify([
      { slug: `nebis/${id}`, chunk_text: `nebis_proposal: ${id}\n\nold body\n\nsha256:000000000000`, frontmatter: {} },
    ]),
  )
  const payload = jsonAt(['publish', id, '--write'], { cwd: fx.dir, env: { ...fx.env, NEBIS_FAKE_TEAM: 'keep' } }, 3)
  if (payload.state !== 'needs-review') throw new Error(`state=${payload.state}`)
  if (!/different body hash/.test(payload.reason ?? '')) throw new Error(`reason=${payload.reason}`)
  if (puts(fx).length !== 0) throw new Error('a conflicting page was overwritten')
})

check('an occupied slug without our marker is a conflict, not a duplicate', () => {
  const fx = fixture()
  const id = mergedMemory(fx, 'Our knowledge claims a slug someone else already has.')
  fs.writeFileSync(
    path.join(fx.fake, 'team.json'),
    JSON.stringify([{ slug: `nebis/${id}`, chunk_text: 'someone else wrote this', frontmatter: {} }]),
  )
  const payload = jsonAt(['publish', id, '--write'], { cwd: fx.dir, env: { ...fx.env, NEBIS_FAKE_TEAM: 'keep' } }, 3)
  if (!/already exists/.test(payload.reason ?? '')) throw new Error(JSON.stringify(payload))
  if (puts(fx).length !== 0) throw new Error('a taken slug was written anyway')
})

check('the deny list and the skill switch refuse locally, before any write', () => {
  const denied = fixture({ config: { PUBLISH_DENY_PROJECTS: ['project-' + (fixtureCount + 1)] } })
  // The fixture name is only known after creation; rewrite the config with it.
  fs.writeFileSync(
    path.join(denied.dir, '.nebis', 'config.json'),
    JSON.stringify({ PUBLISH_DENY_PROJECTS: [path.basename(denied.dir)] }),
  )
  const id = mergedMemory(denied, 'A private project claim that must not travel.')
  const refused = run(['publish', id, '--write'], { cwd: denied.dir, env: denied.env, expectExit: 3 })
  if (!/private-project/.test(refused.stderr)) throw new Error(refused.stderr)
  if (puts(denied).length !== 0) throw new Error('a private project was published')

  const skills = fixture({ config: { PUBLISH_ALLOW_SKILLS: false } })
  const skillId = mergedSkill(skills, 'publish-test-skill')
  const skillRefused = run(['publish', skillId, '--write'], { cwd: skills.dir, env: skills.env, expectExit: 3 })
  if (!/skills-not-enabled/.test(skillRefused.stderr)) throw new Error(skillRefused.stderr)
  if (puts(skills).length !== 0) throw new Error('a skill was published with the switch off')
})

check('a user-scope claim publishes only when its origin is a real project', () => {
  const fx = fixture()
  const env = { ...fx.env, HOME: home }
  run(['init', '--json', '--scope', 'user'], { cwd: work, env })
  // These proposals are accepted from directories that hold no project store, so
  // the observation they cite has to live in the user queue — the one place the
  // gate can always look.
  const bare = path.join(sandbox, 'user-scope-bare')
  fs.mkdirSync(bare, { recursive: true })
  // SPEC-24: a user-scope row is bound to the project it was recorded in. A
  // claim accepted from a bare directory cites an observation recorded from
  // that same bare directory (no project tag), so it is not a cross-project
  // reference.
  run(['record', '--json', '--source', 'plugin', '--scope', 'user'], {
    cwd: bare,
    env,
    input: JSON.stringify({ tool: 'claude-code', session: 's', outcome: 'failed', signals: [{ type: 'S1', name: 'x', count: 1 }] }),
  })
  const fileIt = (dir, id, claim, session = 's') => {
    const file = path.join(dir, `${id}.json`)
    fs.writeFileSync(
      file,
      JSON.stringify({ id, scope: 'memory', action: 'add', target: 'memory.jsonl', confidence: 'high', claim, evidence: [{ session, step: 1, signal: 'S1' }] }),
    )
    run(['propose', '--file', file, '--scope', 'user'], { cwd: dir, env })
    run(['proposal', 'accept', id, '--scope', 'user'], { cwd: dir, env })
  }

  // Accepted from a directory that is not a repository: the merged row records
  // no origin, so the page would have to borrow the publisher's cwd. Refuse by
  // default (and never allow in `publish all`).
  fileIt(bare, 'p-20261209-950', 'A claim that belongs to no repository.')
  const barePlan = json(['publish', 'plan', '--scope', 'user'], { cwd: bare, env })
  const bareItem = barePlan.items.find((entry) => entry.proposalId === 'p-20261209-950')
  if (!bareItem.reasons.some((reason) => reason.startsWith('personal-scope'))) throw new Error(JSON.stringify(bareItem.reasons))
  run(['publish', 'p-20261209-950', '--scope', 'user', '--write'], { cwd: bare, env, expectExit: 3 })

  // An explicit single-proposal `--write --force` lets a human publish a
  // reviewed cross-project / non-git user claim as `project: global`, recording
  // the policy override on the job.
  const forced = json(['publish', 'p-20261209-950', '--scope', 'user', '--write', '--force'], { cwd: bare, env })
  if (forced.state !== 'verified') throw new Error(`expected verified, got ${JSON.stringify(forced)}`)
  if (!Array.isArray(forced.job?.overrode) || !forced.job.overrode.some((r) => r.startsWith('policy:personal-scope'))) {
    throw new Error(`missing policy override on job: ${JSON.stringify(forced.job?.overrode)}`)
  }

  // `--force` still cannot bypass other fences such as a local path leak.
  fileIt(bare, 'p-20261209-952', 'Do not leak /Users/example/secret.txt into team assets.')
  const leaked = run(['publish', 'p-20261209-952', '--scope', 'user', '--write', '--force'], { cwd: bare, env, expectExit: 3 })
  if (!/contains-local-path/.test(leaked.stderr)) throw new Error(`expected contains-local-path, got ${leaked.stderr}`)

  // Accepted inside a repository: the merged row names it, so the page carries
  // the real origin even when published from somewhere else.
  const repo = path.join(sandbox, 'user-scope-origin')
  fs.mkdirSync(path.join(repo, '.git'), { recursive: true })
  run(['record', '--json', '--source', 'plugin', '--scope', 'user'], {
    cwd: repo,
    env,
    input: JSON.stringify({ tool: 'claude-code', session: 's-repo', outcome: 'failed', signals: [{ type: 'S1', name: 'x', count: 1 }] }),
  })
  fileIt(repo, 'p-20261209-951', 'A claim that came from a repository.', 's-repo')
  const repoPlan = json(['publish', 'plan', '--scope', 'user'], { cwd: bare, env })
  const repoItem = repoPlan.items.find((entry) => entry.proposalId === 'p-20261209-951')
  if (!repoItem.eligible) throw new Error(JSON.stringify(repoItem.reasons))
  if (repoItem.project.name !== 'user-scope-origin') throw new Error(JSON.stringify(repoItem.project))
})

checkAsync('two publishers of one proposal cannot both write it', async () => {
  const fx = fixture()
  const id = mergedMemory(fx, 'Only one process may publish this claim.')
  // A slow wrapper widens the window the lock exists to close: without it the
  // second process passes the "already there?" check while the first is inside
  // the wrapper, and both write — leaving a duplicate in the platform's own
  // pending queue for every failed half.
  const env = { ...fx.env, NEBIS_FAKE_SLEEP: '700' }
  const [first, second] = await Promise.all([
    runDetached(['publish', id, '--write', '--json'], { cwd: fx.dir, env }),
    (async () => {
      await new Promise((resolve) => setTimeout(resolve, 250))
      return runDetached(['publish', id, '--write', '--json'], { cwd: fx.dir, env })
    })(),
  ])
  const codes = [first.code, second.code].sort()
  if (codes[0] !== 0 || codes[1] !== 1) throw new Error(`exits=${JSON.stringify(codes)}\n${first.stderr}\n${second.stderr}`)
  const winner = first.code === 0 ? first : second
  const loser = first.code === 0 ? second : first
  if (JSON.parse(winner.stdout).state !== 'verified') throw new Error(`winner=${winner.stdout.slice(0, 200)}`)
  if (!/already being published|publish-in-progress/.test(loser.stderr)) throw new Error(`loser=${loser.stderr}`)
  if (puts(fx).length !== 1) throw new Error(`the proposal was written ${puts(fx).length} times`)
})

check('automatic retries stop at the attempt budget instead of filling the platform queue', () => {
  const fx = fixture()
  const id = mergedMemory(fx, 'A claim whose wrapper will never succeed here.')
  const failing = { ...fx.env, NEBIS_FAKE_RC: '1' }
  // The first attempt is the human's explicit --write; it is not capped.
  run(['publish', id, '--write'], { cwd: fx.dir, env: failing, expectExit: 1 })
  let state = jobOf(fx, id).state
  let attempts = jobOf(fx, id).attempts.length
  for (let round = 0; round < 4; round += 1) {
    const out = jsonAt(['publish', 'retry', id], { cwd: fx.dir, env: failing }, 1)
    state = out.retried[0].state
    attempts = jobOf(fx, id).attempts.length
  }
  if (attempts !== 5) throw new Error(`attempts=${attempts}`)
  if (state !== 'needs-review') throw new Error(`state=${state}`)
  if (!/retry-exhausted\(5\)/.test(jobOf(fx, id).reason ?? '')) throw new Error(`reason=${jobOf(fx, id).reason}`)
  // And the budget cannot be spent again by `--all`: a clean sweep with nothing
  // retryable is a success, not a failure.
  const sweep = jsonAt(['publish', 'retry', '--all'], { cwd: fx.dir, env: failing }, 0)
  if (sweep.retried.some((entry) => entry.proposalId === id)) throw new Error('an exhausted job was retried again')
  const after = jobOf(fx, id).attempts.length
  if (after !== 5) throw new Error(`attempts grew to ${after}`)
})

check('a recent-page listing without a readable body is not a verified publish', () => {
  const fx = fixture()
  const id = mergedMemory(fx, 'A claim the semantic search will never surface.')
  // The live team brain ranks by meaning, not by identity: a page written
  // seconds ago is not in the hits for its own slug (measured 2026-12-10: 192
  // unrelated hits, ours among none of them). `--list` is ordered by updated_at
  // but carries no body, so it can say a slug was touched and not what it says.
  const payload = jsonAt(['publish', id, '--write'], { cwd: fx.dir, env: { ...fx.env, NEBIS_FAKE_EMPTY_TEAM: '1' } }, 1)
  if (payload.state === 'verified') throw new Error('a listing-only read was reported as verified')
  if (!/team-not-confirmed/.test(String(payload.reason ?? ''))) throw new Error(`reason=${payload.reason}`)
  if (!/listing carries no body/.test(String(payload.reason ?? ''))) throw new Error(`reason=${payload.reason}`)
  if (jobOf(fx, id).state === 'verified') throw new Error(`job=${jobOf(fx, id).state}`)
})

check('a stale listing entry does not make a failed write look published', () => {
  const fx = fixture()
  const id = mergedMemory(fx, 'A claim whose page was written long before this attempt.')
  const old = new Date(Date.now() - 6 * 3600 * 1000).toISOString()
  // The slug is in the recent list, but it was updated six hours ago: that is a
  // different publish, and accepting it would report this attempt as done.
  fs.writeFileSync(
    path.join(fx.fake, 'team-index.json'),
    JSON.stringify([{ slug: `nebis/${id}`, type: 'convention', title: 'older', updated_at: old }]),
  )
  // `NEBIS_FAKE_TEAM=0` is the both_optional failure shape: the wrapper exits 0
  // without writing to the team, so the only evidence is whatever was already
  // there — which is the point of the test.
  const payload = jsonAt(
    ['publish', id, '--write'],
    { cwd: fx.dir, env: { ...fx.env, NEBIS_FAKE_EMPTY_TEAM: '1', NEBIS_FAKE_TEAM: '0' } },
    1,
  )
  if (payload.state === 'verified') throw new Error('a six-hour-old listing entry was read as this write')
})

check('the reason distinguishes "never asked" from "asked and not surfaced"', () => {
  const fx = fixture()
  const id = mergedMemory(fx, 'A claim that names which side of the wrapper failed.')
  // No [team] section at all: the wrapper never routed this to the team.
  const first = jsonAt(['publish', id, '--write'], { cwd: fx.dir, env: { ...fx.env, NEBIS_FAKE_NO_TEAM: '1' } }, 1)
  if (!/team-not-consulted/.test(String(first.reason ?? ''))) throw new Error(`reason=${first.reason}`)
  // The team answered — a full page of other people's pages — and ours was not
  // in it, and no listing entry backs it up. That is a different sentence,
  // because a re-run asks the same question rather than repairing a routing
  // problem. The write is suppressed so the put wrapper cannot add a fresh
  // index entry of its own.
  // A fresh store: the first call already spent this job's miss budget, and what
  // is being compared here is the *wording*, not the escalation.
  const fx2 = fixture()
  const id2 = mergedMemory(fx2, 'A claim that names which side of the wrapper failed.')
  fs.rmSync(path.join(fx2.fake, 'team-index.json'), { force: true })
  fs.writeFileSync(
    path.join(fx2.fake, 'team.json'),
    JSON.stringify(
      Array.from({ length: 10 }, (_, i) => ({
        slug: `gotcha/unrelated-${i}`,
        title: `Unrelated ${i}`,
        chunk_text: `nothing to do with this proposal ${i}`,
        frontmatter: {},
      })),
    ),
  )
  const second = jsonAt(
    ['publish', id2, '--write'],
    { cwd: fx2.dir, env: { ...fx2.env, NEBIS_FAKE_TEAM: '0' } },
    1,
  )
  if (!/team-not-confirmed/.test(String(second.reason ?? ''))) throw new Error(`reason=${second.reason}`)
  if (/did not route this to the team brain/.test(String(second.reason ?? ''))) {
    throw new Error('the old wording came back')
  }
})

check('publish status --verify reports a page that is no longer there, and exits 3', () => {
  const fx = fixture()
  const id = mergedMemory(fx, 'A claim that will disappear from the team brain.')
  run(['publish', id, '--write'], { cwd: fx.dir, env: fx.env })
  const present = json(['publish', 'status', '--verify'], { cwd: fx.dir, env: fx.env })
  const seen = present.remoteNow.find((entry) => entry.proposalId === id)
  if (seen.now !== 'verified' || seen.recorded !== 'verified') throw new Error(JSON.stringify(seen))

  // The team page goes away (a restore, an admin, a real deletion upstream). A
  // real deletion leaves the recent-page listing as well, so both fixtures go.
  fs.rmSync(path.join(fx.fake, 'team.json'), { force: true })
  fs.rmSync(path.join(fx.fake, 'team-index.json'), { force: true })
  const gone = jsonAt(['publish', 'status', '--verify'], { cwd: fx.dir, env: fx.env }, 3)
  const entry = gone.remoteNow.find((row) => row.proposalId === id)
  if (entry.now !== 'missing') throw new Error(JSON.stringify(entry))
  if (jobOf(fx, id).state !== 'verified') throw new Error('a read command rewrote the recorded state')
})

check('publish status --verify does not call a page missing when the team was not consulted', () => {
  const fx = fixture()
  const id = mergedMemory(fx, 'A claim checked while the team brain is down.')
  run(['publish', id, '--write'], { cwd: fx.dir, env: fx.env })
  const payload = jsonAt(['publish', 'status', '--verify'], { cwd: fx.dir, env: { ...fx.env, NEBIS_FAKE_NO_TEAM: '1' } }, 0)
  const entry = payload.remoteNow.find((row) => row.proposalId === id)
  // No [team] section means the team was not consulted: "missing" would be a
  // claim about the team's contents made without asking it — and it is not a
  // reason for a non-zero exit, because nothing was lost.
  if (entry.now === 'missing') throw new Error('an unreachable team was reported as a missing page')
  if (entry.now !== 'unchecked') throw new Error(JSON.stringify(entry))
  if (fs.readFileSync(path.join(fx.fake, 'team.json'), 'utf8') === '') throw new Error('the fixture lost its page')
})

check('a page that vanished can be put back, but only by a person', () => {
  const fx = fixture()
  const id = mergedMemory(fx, 'A claim whose team page is deleted upstream.')
  run(['publish', id, '--write'], { cwd: fx.dir, env: fx.env })
  if (puts(fx).length !== 1) throw new Error(`puts=${puts(fx).length}`)

  // The page is gone from the team brain. The local job still says verified,
  // and until this check existed there was no command that could repair it:
  // `publish --write` short-circuited on the recorded state and `retry` skips a
  // verified job, so the only fix was deleting the job file by hand.
  fs.rmSync(path.join(fx.fake, 'team.json'), { force: true })
  fs.rmSync(path.join(fx.fake, 'team-index.json'), { force: true })

  const refused = run(['publish', id, '--write'], { cwd: fx.dir, env: fx.env, expectExit: 3 })
  if (!/does not return this page any more/.test(refused.stdout)) throw new Error(`refusal=${refused.stdout}`)
  if (!/--force/.test(refused.stdout)) throw new Error('the refusal does not say how to repair it')
  if (jobOf(fx, id).state !== 'needs-review') throw new Error(`state=${jobOf(fx, id).state}`)
  // It refused before writing: a repair that writes on the way to refusing would
  // have already done the thing it was asking permission for.
  if (puts(fx).length !== 1) throw new Error(`the refused publish wrote anyway (${puts(fx).length} puts)`)

  // A parked job stays parked: `--write` again is a person asking, not a person
  // accepting the reason. Without this, "needs review" cost one extra command.
  const stillParked = run(['publish', id, '--write'], { cwd: fx.dir, env: fx.env, expectExit: 3 })
  if (!/waiting on a person/.test(stillParked.stdout)) throw new Error(`second refusal=${stillParked.stdout}`)
  if (puts(fx).length !== 1) throw new Error('a parked job wrote without --force')

  const forced = jsonAt(['publish', id, '--write', '--force'], { cwd: fx.dir, env: fx.env }, 0)
  if (forced.state !== 'verified') throw new Error(`state=${forced.state}`)
  if (puts(fx).length !== 2) throw new Error(`the repair did not write (${puts(fx).length} puts)`)
  const after = jobOf(fx, id)
  if (!(after.overrode ?? []).some((entry) => /remote-drift\(missing\)/.test(entry))) {
    throw new Error(`the override was not recorded: ${JSON.stringify(after.overrode)}`)
  }
  // The refusal's explanation described a problem that no longer exists.
  if (after.detail) throw new Error(`a verified job still carries the drift detail: ${after.detail}`)
})

check('a verified job is re-checked, not assumed, when the team cannot be asked', () => {
  const fx = fixture()
  const id = mergedMemory(fx, 'A claim published while the team is reachable, then offline.')
  run(['publish', id, '--write'], { cwd: fx.dir, env: fx.env })

  // No [team] section: the question could not be asked. That is not a reason to
  // call a published page gone — the old short-circuit protected this, and it
  // still must.
  const offline = { ...fx.env, NEBIS_FAKE_NO_TEAM: '1' }
  const again = jsonAt(['publish', id, '--write'], { cwd: fx.dir, env: offline }, 0)
  if (again.alreadyVerified !== true) throw new Error(`alreadyVerified=${again.alreadyVerified}`)
  if (jobOf(fx, id).state !== 'verified') throw new Error(`state=${jobOf(fx, id).state}`)
})

check('withdraw marks the local record and never claims the page is gone', () => {
  const fx = fixture()
  const id = mergedMemory(fx, 'A published claim that a team admin must remove.')
  run(['publish', id, '--write'], { cwd: fx.dir, env: fx.env })
  const payload = jsonAt(['publish', 'withdraw', id], { cwd: fx.dir, env: fx.env }, 3)
  const result = run(['publish', 'withdraw', id], { cwd: fx.dir, env: fx.env, expectExit: 3 })
  if (payload.supported !== false) throw new Error('withdraw claimed platform support it does not have')
  if (payload.state !== 'withdrawal-pending') throw new Error(`state=${payload.state}`)
  if (!/still readable in team search/.test(result.stdout)) throw new Error('the text view does not say the page is still there')
  if (jobOf(fx, id).state !== 'withdrawal-pending') throw new Error('the job does not record the outstanding withdrawal')
})

check('status counts every state and distinguishes verified from attempted', () => {
  const fx = fixture()
  const good = mergedMemory(fx, 'A claim that will be verified.')
  const bad = mergedMemory(fx, 'A claim whose wrapper will fail.')
  run(['publish', good, '--write'], { cwd: fx.dir, env: fx.env })
  run(['publish', bad, '--write'], { cwd: fx.dir, env: { ...fx.env, NEBIS_FAKE_RC: '1' }, expectExit: 1 })
  const payload = json(['publish', 'status'], { cwd: fx.dir, env: fx.env })
  if (payload.counts.verified !== 1) throw new Error(JSON.stringify(payload.counts))
  if (payload.counts['retryable-failure'] !== 1) throw new Error(JSON.stringify(payload.counts))
  const verified = payload.jobs.find((job) => job.proposalId === good)
  if (!verified.remote?.verifiedAt) throw new Error('a verified job has no verification time')
  const failed = payload.jobs.find((job) => job.proposalId === bad)
  if (failed.remote) throw new Error('a failed job carries a remote page')
})

check('publish all is a plan until --write, takes no id, and has no --force', () => {
  const fx = fixture()
  const first = mergedMemory(fx, 'Invoice exports preserve field order.')
  const second = mergedMemory(fx, 'Run health probes before deploying.')
  const skill = mergedSkill(fx, 'batch-refused-skill')
  const plan = json(['publish', 'all'], { cwd: fx.dir, env: fx.env })
  if (plan.write !== false) throw new Error('the dry run claims it wrote')
  if (plan.ready.map((entry) => entry.proposalId).join(',') !== [first, second].sort().join(',')) {
    throw new Error(`ready=${JSON.stringify(plan.ready)}`)
  }
  if (plan.ready.some((entry) => entry.slug !== `nebis/${entry.proposalId}` || !/^[0-9a-f]{12}$/.test(entry.bodyHash))) {
    throw new Error(`a ready item is missing its slug or hash: ${JSON.stringify(plan.ready)}`)
  }
  // A skill is refused by policy, so the batch leaves it alone and says why.
  const refused = plan.skipped.find((entry) => entry.proposalId === skill)
  if (!refused || !/skills-not-enabled/.test(refused.reason)) throw new Error(`skipped=${JSON.stringify(plan.skipped)}`)
  if (puts(fx).length !== 0) throw new Error('the dry run wrote to the wrapper')
  const jobDir = path.join(fx.dir, '.nebis', 'publish', 'jobs')
  if (fs.existsSync(jobDir) && fs.readdirSync(jobDir).length > 0) throw new Error('the dry run created a job file')

  // A batch that could override would turn "I reviewed this one" into "override
  // whatever the loop finds".
  const forced = run(['publish', 'all', '--write', '--force'], { cwd: fx.dir, env: fx.env, expectExit: 2 })
  if (!/never overrides/.test(forced.stderr)) throw new Error(forced.stderr)
  const withId = run(['publish', 'all', first], { cwd: fx.dir, env: fx.env, expectExit: 2 })
  if (!/takes no proposal id/.test(withId.stderr)) throw new Error(withId.stderr)
  if (puts(fx).length !== 0) throw new Error('a refused invocation reached the wrapper')
})

check('publish all --write publishes each ready item once, and a second run writes nothing', () => {
  const fx = fixture()
  const ids = [mergedMemory(fx, 'First claim for the batch.'), mergedMemory(fx, 'Second claim for the batch.'), mergedMemory(fx, 'Third claim for the batch.')]
  const skill = mergedSkill(fx, 'batch-skipped-skill')
  const payload = json(['publish', 'all', '--write'], { cwd: fx.dir, env: fx.env })
  if (payload.write !== true) throw new Error('the write run does not say it wrote')
  if (payload.results.map((entry) => entry.proposalId).join(',') !== ids.slice().sort().join(',')) {
    throw new Error(`results=${JSON.stringify(payload.results)}`)
  }
  for (const entry of payload.results) {
    if (entry.state !== 'verified' || entry.slug !== `nebis/${entry.proposalId}`) throw new Error(`result=${JSON.stringify(entry)}`)
    if (jobOf(fx, entry.proposalId).state !== 'verified') throw new Error('the job did not persist')
  }
  if (puts(fx).length !== ids.length) throw new Error(`puts=${puts(fx).length}, expected ${ids.length}`)
  if (!payload.skipped.some((entry) => entry.proposalId === skill)) throw new Error('the refused skill was not reported as skipped')

  // Everything is verified now, so there is nothing to do — and nothing is
  // re-asked of the team, which is `publish status --verify`'s job, not the
  // batch's.
  const again = json(['publish', 'all', '--write'], { cwd: fx.dir, env: fx.env })
  if (again.results.length !== 0) throw new Error(`a second run published again: ${JSON.stringify(again.results)}`)
  if (again.skipped.filter((entry) => /already-verified/.test(entry.reason)).length !== ids.length) {
    throw new Error(`skipped=${JSON.stringify(again.skipped)}`)
  }
  if (puts(fx).length !== ids.length) throw new Error(`a second run wrote (${puts(fx).length} puts)`)
})

check('publish all leaves parked jobs and unreadable job files to a person', () => {
  const fx = fixture()
  const parked = mergedMemory(fx, 'A claim whose job is waiting on a person.')
  const unreadable = mergedMemory(fx, 'A claim whose job file nobody can read.')
  // A deterministic wrapper refusal parks the job; the batch must not walk past it.
  run(['publish', parked, '--write'], {
    cwd: fx.dir,
    env: { ...fx.env, NEBIS_FAKE_TERMINAL_REFUSAL: 'revision_required', NEBIS_FAKE_TERMINAL_REASON: 'the remote page already exists' },
    expectExit: 3,
  })
  if (jobOf(fx, parked).state !== 'needs-review') throw new Error(`fixture state=${jobOf(fx, parked).state}`)
  fs.writeFileSync(path.join(fx.dir, '.nebis', 'publish', 'jobs', `${unreadable}.json`), '{broken')

  const plan = json(['publish', 'all'], { cwd: fx.dir, env: fx.env })
  if (plan.ready.length !== 0) throw new Error(`ready=${JSON.stringify(plan.ready)}`)
  const parkedEntry = plan.skipped.find((entry) => entry.proposalId === parked)
  if (parkedEntry?.state !== 'needs-review' || !/wrapper-refused/.test(parkedEntry.reason)) {
    throw new Error(`parked=${JSON.stringify(parkedEntry)}`)
  }
  const unreadableEntry = plan.skipped.find((entry) => entry.proposalId === unreadable)
  if (unreadableEntry?.state !== 'unreadable' || !/job-unreadable/.test(unreadableEntry.reason)) {
    throw new Error(`unreadable=${JSON.stringify(unreadableEntry)}`)
  }
  if (!plan.unreadable.some((entry) => entry.file.endsWith(`${unreadable}.json`))) throw new Error('the unreadable job file is not named')

  // Nothing attempted and something a person has to look at is not a clean sweep.
  const payload = jsonAt(['publish', 'all', '--write'], { cwd: fx.dir, env: fx.env }, 3)
  if (payload.results.length !== 0) throw new Error(`results=${JSON.stringify(payload.results)}`)
  if (puts(fx).length !== 1) throw new Error(`the batch wrote (${puts(fx).length} puts)`)

  // A job that claims `verified` without naming the page it was verified against
  // is the shape `jobIntegrity` refuses; a batch that skipped it as "already
  // published" would be trusting a record nobody can check.
  const fx2 = fixture()
  const forged = mergedMemory(fx2, 'A claim whose job file claims more than it can show.')
  const jobsDir = path.join(fx2.dir, '.nebis', 'publish', 'jobs')
  fs.mkdirSync(jobsDir, { recursive: true })
  fs.writeFileSync(
    path.join(jobsDir, `${forged}.json`),
    JSON.stringify({ schema: 1, proposalId: forged, provider: 'custom', state: 'verified', bodyHash: 'abcdef123456', remote: null }),
  )
  const inconsistent = jsonAt(['publish', 'all', '--write'], { cwd: fx2.dir, env: fx2.env }, 3)
  if (inconsistent.results.length !== 0) throw new Error(`results=${JSON.stringify(inconsistent.results)}`)
  const entry = inconsistent.skipped.find((row) => row.proposalId === forged)
  if (entry?.state !== 'unreadable' || !/job-inconsistent/.test(entry.reason)) throw new Error(`forged=${JSON.stringify(entry)}`)
  if (puts(fx2).length !== 0) throw new Error('a job that could not be trusted was published anyway')
})

check('publish all goes on after a failure and exits with the worst outcome', () => {
  const fx = fixture()
  const good = mergedMemory(fx, 'A claim that will land.')
  const bad = mergedMemory(fx, 'A claim whose wrapper will refuse it.')
  const failing = {
    ...fx.env,
    NEBIS_FAKE_FAIL_SLUG: `nebis/${bad}`,
    NEBIS_FAKE_TERMINAL_REFUSAL: 'revision_required',
    NEBIS_FAKE_TERMINAL_REASON: 'the remote page already exists',
  }
  // The failing item ends needs-review (3), the other verified, and the run
  // still tried both: one bad item must not hide the rest of the queue.
  const payload = jsonAt(['publish', 'all', '--write'], { cwd: fx.dir, env: failing }, 3)
  if (payload.results.length !== 2) throw new Error(`results=${JSON.stringify(payload.results)}`)
  if (payload.results.find((entry) => entry.proposalId === good)?.state !== 'verified') throw new Error(JSON.stringify(payload.results))
  const refused = payload.results.find((entry) => entry.proposalId === bad)
  if (refused?.state !== 'needs-review' || !/wrapper-refused/.test(String(refused.reason))) throw new Error(JSON.stringify(refused))
  if (jobOf(fx, good).state !== 'verified') throw new Error('the good item did not persist')

  // The same failure without a deterministic reason is retryable (1), and
  // `retry --all` is what picks it up later.
  const fx2 = fixture()
  const ok = mergedMemory(fx2, 'A claim that lands in the second fixture.')
  const flaky = mergedMemory(fx2, 'A claim that fails for a transient reason.')
  const second = jsonAt(['publish', 'all', '--write'], { cwd: fx2.dir, env: { ...fx2.env, NEBIS_FAKE_FAIL_SLUG: `nebis/${flaky}` } }, 1)
  if (second.results.find((entry) => entry.proposalId === ok)?.state !== 'verified') throw new Error(JSON.stringify(second.results))
  if (second.results.find((entry) => entry.proposalId === flaky)?.state !== 'retryable-failure') throw new Error(JSON.stringify(second.results))
})

check('a bad publish config value is warned about, not silently interpreted', () => {
  const fx = fixture({ config: { PUBLISH_ALLOW_SKILLS: 'yes' } })
  const status = json(['status'], { cwd: fx.dir, env: fx.env })
  if (!status.configWarnings.some((warning) => warning.key === 'PUBLISH_ALLOW_SKILLS')) {
    throw new Error(JSON.stringify(status.configWarnings))
  }
  // And the effective policy stays off: the ignored value is not a licence.
  const plan = json(['publish', 'plan'], { cwd: fx.dir, env: fx.env })
  if (plan.policy.allowSkills) throw new Error('the invalid value enabled skills')
})

await flushAsync()

process.stdout.write(`\n${passed} passed, ${failed} failed\n`)
fs.rmSync(sandbox, { recursive: true, force: true })
process.exit(failed > 0 ? 1 : 0)
