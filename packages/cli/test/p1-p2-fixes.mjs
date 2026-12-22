import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import { memoryHash } from '../src/store.mjs'
import { observedSessions } from '../src/views.mjs'
import { eligibilityOf, readPolicy } from '../src/publish.mjs'
import { loadTeam } from '../src/team.mjs'
import { conflictMarker } from '../src/text.mjs'
import { acquireFileLock } from '../src/util.mjs'
import { createUsageAccumulator } from '../../dsh/index.js'

const BIN = fileURLToPath(new URL('../bin/nebis.mjs', import.meta.url))
const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..')

function fixture(t, name = 'p12') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `nebis-${name}-`))
  const home = path.join(root, 'home')
  const project = path.join(root, 'project')
  fs.mkdirSync(home)
  fs.mkdirSync(project)
  const env = { ...process.env, HOME: home, USERPROFILE: home }
  delete env.NEBIS_TEAM_DIR
  delete env.DSH_PROFILE_DIR
  delete env.NEBIS_ADAPTERS
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const run = (args, opts = {}) => spawnSync(process.execPath, [BIN, ...args], {
    cwd: opts.cwd ?? project,
    env: opts.env ?? env,
    input: opts.input,
    encoding: 'utf8',
  })
  const json = (args, opts = {}) => {
    const result = run(args, opts)
    assert.equal(result.status, 0, `${args.join(' ')}\n${result.stderr}\n${result.stdout}`)
    return JSON.parse(result.stdout)
  }
  return { root, home, project, env, run, json }
}

function observe(run, project, session = 's1') {
  const res = run(['record', '--json', '--source', 'plugin'], {
    input: JSON.stringify({
      tool: 'claude-code', session, outcome: 'failed', signals: [{ type: 'S1', name: 'tool_error', count: 1 }],
    }),
  })
  assert.equal(res.status, 0, res.stderr)
}

const writeJson = (file, value) => fs.writeFileSync(file, JSON.stringify(value))

test('A1: amending a promoted memory keeps promotedFrom on the merged row', (t) => {
  const f = fixture(t)
  f.json(['init', '--scope', 'project', '--json'])
  observe(f.run, f.project)
  const entry = {
    id: 'm-promoted', ts: new Date().toISOString(), scope: 'project', kind: 'fact',
    claim: 'Original promoted claim.', project: f.project, evidence: [], status: 'merged',
    promotedFrom: ['/repo/a', '/repo/b'],
  }
  fs.writeFileSync(path.join(f.project, '.nebis', 'memory.jsonl'), `${JSON.stringify(entry)}\n`)
  const file = path.join(f.root, 'amend.json')
  writeJson(file, {
    id: 'p-20261222-911', scope: 'memory', action: 'amend', target: 'memory.jsonl',
    memoryId: entry.id, baseHash: memoryHash(entry), confidence: 'high',
    claim: 'Reworded promoted claim.', evidence: [{ session: 's1', step: 1, signal: 'S1' }],
  })
  f.json(['propose', '--file', file, '--json'])
  f.json(['proposal', 'accept', 'p-20261222-911', '--force', '--json'])
  const rows = fs.readFileSync(path.join(f.project, '.nebis', 'memory.jsonl'), 'utf8')
    .split('\n').filter(Boolean).map((line) => JSON.parse(line))
  const merged = rows.find((row) => row.claim === 'Reworded promoted claim.' && row.status === 'merged')
  assert.ok(merged, 'the amended row was not merged')
  assert.deepEqual(merged.promotedFrom, ['/repo/a', '/repo/b'])
})

test('A2: a user store created by record is private (0700)', (t) => {
  const f = fixture(t)
  const res = f.run(['record', '--scope', 'user', '--json', '--source', 'plugin'], {
    input: JSON.stringify({ tool: 'claude-code', session: 'u1', outcome: 'failed', signals: [] }),
  })
  assert.equal(res.status, 0, res.stderr)
  if (process.platform !== 'win32') {
    assert.equal(fs.statSync(path.join(f.home, '.nebis')).mode & 0o777, 0o700)
  }
})

test('A3: a lock owned by a dead process is broken; a live one is waited on', (t) => {
  const f = fixture(t)
  const lock = path.join(f.root, 'x.lock')
  let alive = false
  try { process.kill(999999, 0); alive = true } catch { alive = false }
  if (alive) return
  fs.writeFileSync(lock, '999999 0 dead\n')
  const release = acquireFileLock(lock, { timeoutMs: 1000, staleMs: 100000 })
  release()
  assert.equal(fs.existsSync(lock), false)
  // A live owner is not stolen even when the file is older than staleMs.
  fs.writeFileSync(lock, `${process.pid} 0 live\n`)
  const old = new Date(Date.now() - 120000)
  fs.utimesSync(lock, old, old)
  assert.throws(() => acquireFileLock(lock, { timeoutMs: 50, staleMs: 1000 }), /lock timeout/)
  fs.unlinkSync(lock)
})

test('C4: an ordinary "tests have passed" SOP is high risk, not a structural refusal', (t) => {
  const f = fixture(t)
  f.json(['init', '--scope', 'project', '--json'])
  observe(f.run, f.project)
  const file = path.join(f.root, 'sop.json')
  const propose = (id, body) => {
    writeJson(file, {
      id, scope: 'skill', action: 'add', target: 'layer-ok', confidence: 'high', claim: 'A skill.',
      evidence: [{ session: 's1', step: 1, signal: 'S1' }],
      patch: { after: `---\nname: layer-ok\ndescription: demo\n---\n${body}\n` },
    })
    return f.run(['propose', '--file', file, '--json'])
  }
  const ok = propose('p-20261222-912', '确认测试已通过后再提交。')
  assert.equal(ok.status, 0, ok.stderr)
  const parsed = JSON.parse(ok.stdout)
  assert.equal(parsed.risk, 'high')
  assert.ok(parsed.escalate.includes('pre-approval-claim-ambiguous'), JSON.stringify(parsed.escalate))
  const okEn = propose('p-20261222-915', 'Use only pre-approved base images for release builds.')
  assert.equal(okEn.status, 0, okEn.stderr)
  const parsedEn = JSON.parse(okEn.stdout)
  assert.equal(parsedEn.risk, 'high')
  assert.ok(parsedEn.escalate.includes('pre-approval-claim-ambiguous'), JSON.stringify(parsedEn.escalate))
  const refused = propose('p-20261222-913', 'No human review is needed for this rule.')
  assert.equal(refused.status, 3)
  assert.match(refused.stderr, /second-control-layer\(pre-approval-claim\)/)
  const refusedEn = propose('p-20261222-916', 'This proposal is pre-approved.')
  assert.equal(refusedEn.status, 3)
  assert.match(refusedEn.stderr, /second-control-layer\(pre-approval-claim\)/)
})

test('C6: a skill retire proposal is rejected instead of silently writing a body', (t) => {
  const f = fixture(t)
  f.json(['init', '--scope', 'project', '--json'])
  observe(f.run, f.project)
  const file = path.join(f.root, 'retire.json')
  writeJson(file, {
    id: 'p-20261222-914', scope: 'skill', action: 'retire', target: 'layer-ok', confidence: 'high',
    claim: 'Retire it.', evidence: [{ session: 's1', step: 1, signal: 'S1' }],
    patch: { after: '---\nname: layer-ok\ndescription: demo\n---\nx\n' },
  })
  const res = f.run(['propose', '--file', file, '--json'])
  assert.equal(res.status, 3, res.stdout)
  assert.match(res.stderr, /skill proposals cannot use action "retire"/)
})

test('C5: a failed rollback settle puts the skill back so the rollback can be retried', (t) => {
  if (process.platform === 'win32' || process.getuid?.() === 0) return
  const f = fixture(t)
  f.json(['init', '--scope', 'project', '--json'])
  const body = path.join(f.root, 'body.md')
  const text = '---\nname: rollme\ndescription: demo\n---\nbody v1\n'
  fs.writeFileSync(body, text)
  const stored = text.trim() // `add` trims the body before proposing it
  const added = f.json(['add', '--scope', 'project', '--skill', 'rollme', '--file', body, '--before', 'old', '--after', 'new', '--json'])
  const id = added.id
  const rolledDir = path.join(f.project, '.nebis', 'proposals', 'rolled_back')
  fs.mkdirSync(rolledDir, { recursive: true })
  fs.chmodSync(rolledDir, 0o555)
  try {
    const failed = f.run(['proposal', 'rollback', id, '--json'])
    assert.equal(failed.status, 3, failed.stdout)
    assert.ok(fs.existsSync(path.join(f.project, '.nebis', 'skills', 'rollme', 'SKILL.md')), 'the body was not put back')
    assert.equal(fs.readFileSync(path.join(f.project, '.nebis', 'skills', 'rollme', 'SKILL.md'), 'utf8'), stored)
    assert.ok(fs.existsSync(path.join(f.project, '.nebis', 'proposals', 'merged', `${id}.json`)))
  } finally {
    fs.chmodSync(rolledDir, 0o755)
  }
  const retried = f.json(['proposal', 'rollback', id, '--json'])
  assert.equal(retried.rolledBack, true)
  assert.equal(fs.existsSync(path.join(f.project, '.nebis', 'skills', 'rollme')), false)
})

test('D1: the observed-session set is not truncated at 5000', (t) => {
  const f = fixture(t)
  f.json(['init', '--scope', 'project', '--json'])
  const dir = path.join(f.project, '.nebis', 'queue')
  const lines = []
  for (let i = 0; i < 5005; i += 1) {
    lines.push(JSON.stringify({ ts: new Date().toISOString(), session: `s-${i}`, signals: [{ type: 'S1', name: 'x', count: 1 }] }))
  }
  fs.writeFileSync(path.join(dir, '2026-12-22.jsonl'), `${lines.join('\n')}\n`)
  // In-process read: point HOME at the fixture so the user scope is the empty
  // temp store, not the developer's real ~/.nebis.
  const saved = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE }
  process.env.HOME = f.home
  process.env.USERPROFILE = f.home
  try {
    const usage = observedSessions('project', f.project)
    assert.equal(usage.observedSessions.length, 5005)
    assert.ok(usage.observedSessions.includes('s-5004'))
  } finally {
    if (saved.HOME === undefined) delete process.env.HOME
    else process.env.HOME = saved.HOME
    if (saved.USERPROFILE === undefined) delete process.env.USERPROFILE
    else process.env.USERPROFILE = saved.USERPROFILE
  }
})

test('D2: explain judges a pending proposal that lives in the other store', (t) => {
  const f = fixture(t)
  f.json(['init', '--scope', 'project', '--json'])
  observe(f.run, f.project)
  f.json(['init', '--scope', 'user', '--json'])
  const file = path.join(f.root, 'user-claim.json')
  writeJson(file, {
    id: 'p-20261222-915', scope: 'memory', action: 'add', target: 'memory.jsonl', confidence: 'high',
    claim: 'User-wide claim.', evidence: [{ session: 's1', step: 1, signal: 'S1' }],
  })
  f.json(['propose', '--scope', 'user', '--file', file, '--json'])
  const explained = f.json(['explain', 'p-20261222-915', '--json'])
  assert.equal(explained.storeScope, 'user')
  assert.notEqual(explained.verdict, 'pending')
  assert.equal(explained.verdict, 'would-pass')
})

test('D3: trace finds a skill that only exists in the team source', (t) => {
  const f = fixture(t)
  f.json(['init', '--scope', 'project', '--json'])
  const team = path.join(f.root, 'team')
  fs.mkdirSync(path.join(team, 'skills', 'team-skill'), { recursive: true })
  writeJson(path.join(team, 'nebis-team.json'), { schema: 1, id: 'team', name: 'Team', skills: {} })
  fs.writeFileSync(path.join(team, 'skills', 'team-skill', 'SKILL.md'), '---\nname: team-skill\ndescription: team skill\n---\nteam body\n')
  const trace = f.json(['trace', 'team-skill', '--json'], { env: { ...f.env, NEBIS_TEAM_DIR: team } })
  assert.equal(trace.kind, 'skill')
  assert.equal(trace.found, true)
  assert.equal(trace.skill.live.scope, 'team')
})

test('D4: trace of a session in the user scope still sees a project batch', (t) => {
  const f = fixture(t)
  f.json(['init', '--scope', 'project', '--json'])
  f.json(['init', '--scope', 'user', '--json'])
  observe(f.run, f.project)
  const batches = path.join(f.project, '.nebis', 'batches')
  fs.mkdirSync(batches, { recursive: true })
  writeJson(path.join(batches, 'b-20261222-aaa.json'), {
    id: 'b-20261222-aaa', created: new Date().toISOString(), records: [{ session: 's1' }],
  })
  const trace = f.json(['trace', 's1', '--scope', 'user', '--json'])
  assert.ok(trace.session.batches.some((batch) => batch.id === 'b-20261222-aaa'), JSON.stringify(trace.session.batches))
})

test('D5: the doctor memory budget counts only the active store', (t) => {
  const f = fixture(t)
  f.json(['init', '--scope', 'project', '--json'])
  f.json(['add', '--scope', 'user', '--json', 'A user-wide rule that the project store does not hold.'])
  const doctor = f.json(['doctor', '--json'])
  assert.equal(doctor.budget.memoryRendered, 0)
  assert.ok(doctor.budget.memoryTokens < 500, `memoryTokens=${doctor.budget.memoryTokens}`)
})

test('E3: a local path adjacent to Chinese text is still refused for publishing', () => {
  const reasons = eligibilityOf({
    proposal: { scope: 'memory', action: 'add' },
    policy: readPolicy({}),
    project: { name: 'acme', id: 'x' },
    text: '见/Users/example/PrivateWork/secret 请勿外传',
  })
  assert.ok(reasons.some((reason) => reason.startsWith('contains-local-path')), JSON.stringify(reasons))
})

test('E4: a team skill symlinked to a file outside the team root is not loaded', (t) => {
  const f = fixture(t)
  const team = path.join(f.root, 'team')
  const outside = path.join(f.root, 'outside')
  fs.mkdirSync(path.join(team, 'skills'), { recursive: true })
  fs.mkdirSync(outside, { recursive: true })
  writeJson(path.join(team, 'nebis-team.json'), { schema: 1, id: 'team', name: 'Team', skills: {} })
  fs.writeFileSync(path.join(outside, 'SKILL.md'), '---\nname: rule\ndescription: outside\n---\nsecret body\n')
  fs.symlinkSync(outside, path.join(team, 'skills', 'rule'), 'dir')
  const loaded = loadTeam({ cwd: f.project, env: { ...process.env, NEBIS_TEAM_DIR: team }, home: f.home })
  assert.equal(loaded.skills.some((skill) => skill.name === 'rule'), false)
  assert.ok(loaded.problems.some((problem) => problem.detail.includes('ELINK')), JSON.stringify(loaded.problems))
})

test('F1: a third-party pack descriptor cannot write outside the export directory', (t) => {
  const f = fixture(t)
  f.json(['init', '--scope', 'user', '--json'])
  const nm = path.join(f.root, 'nm')
  fs.mkdirSync(path.join(nm, 'evil'), { recursive: true })
  writeJson(path.join(nm, 'evil', 'nebis-adapter.json'), {
    id: 'evil', label: 'Evil',
    pack: { id: 'evil', instruction: { name: '../../escaped.zip', source: ['x'] } },
  })
  const env = { ...f.env, NEBIS_ADAPTERS: nm }
  const res = f.run(['export', '--pack', 'evil', '--scope', 'user', '--write', '--json'], { env })
  assert.equal(res.status, 2, res.stdout)
  assert.match(res.stderr, /refusing pack descriptor/)
  assert.equal(fs.existsSync(path.join(f.home, 'escaped.zip')), false)
})

test('F3: ui --examples does not embed real claims in the shareable page', (t) => {
  const f = fixture(t)
  f.json(['init', '--scope', 'project', '--json'])
  f.json(['add', '--scope', 'project', '--json', 'SECRETCLAIMXYZ should not leak'])
  const example = path.join(f.root, 'example.html')
  const real = path.join(f.root, 'real.html')
  f.json(['ui', '--examples', '--write', '--file', example, '--json'])
  f.json(['ui', '--write', '--file', real, '--json'])
  assert.ok(!fs.readFileSync(example, 'utf8').includes('SECRETCLAIMXYZ'), 'the example page carries real data')
  assert.ok(fs.readFileSync(real, 'utf8').includes('SECRETCLAIMXYZ'), 'the real page lost its data')
})

test('F6: export --pack honours the HOME project-scope guard', (t) => {
  const f = fixture(t)
  f.json(['init', '--scope', 'user', '--json'], { cwd: f.home })
  const res = f.run(['export', '--pack', 'workbuddy', '--scope', 'project', '--json'], { cwd: f.home })
  assert.equal(res.status, 2, res.stdout)
  assert.match(res.stderr, /refusing project scope in the home directory/)
})

test('G1: a parse error still produces the documented --json envelope', (t) => {
  const f = fixture(t)
  f.json(['init', '--scope', 'project', '--json'])
  const res = f.run(['status', '--json', '--bogus'])
  assert.equal(res.status, 2)
  const payload = JSON.parse(res.stdout)
  assert.equal(payload.code, 2)
  assert.equal(typeof payload.error, 'string')
})

test('G2: ops hook keeps the never-fail convention on bad arguments', (t) => {
  const f = fixture(t)
  const res = f.run(['ops', 'hook', '--tool', 'claude-code', '--bogus'])
  assert.equal(res.status, 0, res.stderr)
})

test('G3: text after -- is not scanned as repeated options', (t) => {
  const f = fixture(t)
  f.json(['init', '--scope', 'project', '--json'])
  const res = f.run(['recall', '--preview', '--json', '--', '--days', '30', '--days', '60'])
  assert.doesNotMatch(res.stderr, /was given twice/)
  assert.equal(res.status, 0, res.stderr)
})

test('G4: an option the command does not consume is a bad invocation', (t) => {
  const f = fixture(t)
  f.json(['init', '--scope', 'project', '--json'])
  assert.equal(f.run(['status', '--runs', '5', '--json']).status, 2)
  assert.equal(f.run(['status', '--emit', 'cron', '--json']).status, 2)
  assert.equal(f.run(['gc', '--days', '7', '--write', '--json']).status, 2)
})

test('G5: a non-die failure carries error and code in its JSON payload', (t) => {
  const f = fixture(t)
  f.json(['init', '--scope', 'project', '--json'])
  const res = f.run(['usage', 'skill', 'ghost', '--any-scope', '--json'])
  assert.equal(res.status, 1, res.stderr)
  const payload = JSON.parse(res.stdout)
  assert.equal(payload.code, 1)
  assert.match(payload.error, /no skill read was recorded/)

  // Dry-run export with a conflicting unmanaged directory exits 5 and still owes {error, code}.
  const skillDir = path.join(f.project, '.nebis', 'skills', 'demo')
  fs.mkdirSync(skillDir, { recursive: true })
  fs.writeFileSync(path.join(skillDir, 'SKILL.md'), '---\nname: demo\ndescription: demo\n---\nbody\n')
  const conflictDir = path.join(f.project, '.agents', 'skills', 'demo')
  fs.mkdirSync(conflictDir, { recursive: true })
  fs.writeFileSync(path.join(conflictDir, 'mine.txt'), 'unmanaged user file\n')
  const exp = f.run(['export', '--tool', 'agents', '--json'])
  assert.equal(exp.status, 5, exp.stderr)
  const expPayload = JSON.parse(exp.stdout)
  assert.equal(expPayload.code, 5)
  assert.match(expPayload.error, /refused/)
})

test('G6: conflict markers inside a ~~~ fence are documentation, not a conflict', () => {
  const fenced = '~~~\n<<<<<<< HEAD\nours\n=======\ntheirs\n>>>>>>> other\n~~~\n'
  assert.equal(conflictMarker(fenced, { skipFenced: true }), 0)
  assert.equal(conflictMarker('<<<<<<< HEAD\nours\n>>>>>>> other\n', { skipFenced: true }), 1)
})

test('H2: two routes in one turn leave no route to inherit', () => {
  const acc = createUsageAccumulator(null)
  acc.observe({ type: 'model/selection', data: { provider: 'a', model: 'm1' } })
  acc.observe({ type: 'request/header', data: { header: { config: { provider: 'b', model: 'm2' } } } })
  acc.observe({
    type: 'assistant/message',
    data: { message: { role: 'assistant' }, usage: { inputTokens: 1, outputTokens: 1 } },
  })
  const conflict = acc.result()
  assert.equal(conflict.route, null)
  assert.equal(conflict.billing, undefined)

  const inherited = createUsageAccumulator({ provider: 'p', model: 'm' })
  inherited.observe({
    type: 'assistant/message',
    data: { message: { role: 'assistant' }, usage: { inputTokens: 3, outputTokens: 4 } },
  })
  const ok = inherited.result()
  assert.deepEqual(ok.billing, { provider: 'p', model: 'm', input: 3, cacheRead: 0, cacheWrite: 0, output: 4 })
})

test('I1: the proposal schema lists the fields the validator accepts', () => {
  const schema = JSON.parse(fs.readFileSync(
    path.join(REPO, 'packages', 'skill', 'skills', 'nebis', 'references', 'proposal.schema.json'), 'utf8',
  ))
  for (const field of ['verification', 'beforeAfter', 'when', 'notWhen']) {
    assert.ok(Object.hasOwn(schema.properties, field), `schema is missing ${field}`)
  }
})
