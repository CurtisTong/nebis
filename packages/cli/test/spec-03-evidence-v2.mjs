import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import { normalize } from '../src/record.mjs'
import { assertProposalShape, ValidationError } from '../src/validate.mjs'
import nebisPlugin from '../../opencode/nebis.js'

const { summarize } = nebisPlugin.detectors
const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..')
const BIN = path.join(REPO, 'packages', 'cli', 'bin', 'nebis.mjs')

function sandbox(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nebis-spec03-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const home = path.join(root, 'home')
  const cwd = path.join(root, 'project')
  fs.mkdirSync(home, { recursive: true })
  fs.mkdirSync(cwd, { recursive: true })
  const env = { ...process.env, HOME: home, USERPROFILE: home }
  delete env.DSH_PROFILE_DIR
  delete env.NEBIS_REMOTE_DIR
  delete env.NEBIS_TEAM_DIR
  const run = (args, { input, status = 0 } = {}) => {
    const result = spawnSync(process.execPath, [BIN, ...args], { cwd, env, input, encoding: 'utf8' })
    assert.equal(result.status, status, `${args.join(' ')}\n${result.stderr}\n${result.stdout}`)
    return result
  }
  return { root, home, cwd, env, run }
}

function queueRows(cwd) {
  const dir = path.join(cwd, '.nebis', 'queue')
  return fs.readdirSync(dir).filter((f) => f.endsWith('.jsonl'))
    .flatMap((file) => fs.readFileSync(path.join(dir, file), 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse))
}

test('SPEC-03: normalize assigns a fresh obs id and ignores forged input ids', () => {
  const first = normalize({ session: 's', outcome: 'success', id: 'obs-19990101-000000000000' }, { tool: 'claude-code' })
  const second = normalize({ session: 's', outcome: 'success' }, { tool: 'claude-code' })
  for (const row of [first, second]) {
    assert.match(row.id, /^obs-\d{8}-[a-f0-9]{12}$/)
    assert.notEqual(row.id, 'obs-19990101-000000000000')
  }
  assert.notEqual(first.id, second.id)
})

test('SPEC-03: evidence observationId validation rejects malformed and duplicate ids', () => {
  const base = {
    id: 'p-20261222-001',
    scope: 'memory',
    action: 'add',
    target: 'memory.jsonl',
    claim: 'A rule',
    evidence: [{ session: 's', step: 1, signal: 'S1', observationId: 'obs-20261222-abcdef012345' }],
  }
  assert.doesNotThrow(() => assertProposalShape(base))
  assert.doesNotThrow(() => assertProposalShape({
    ...base,
    evidence: [{ session: 's', step: 1, signal: 'S1', observationId: 'safe-identifier_1' }],
  }))
  for (const observationId of ['obs-20261222-xyz', 'bad id', 'line\nbreak', 'x'.repeat(65), 42]) {
    assert.throws(
      () => assertProposalShape({ ...base, evidence: [{ session: 's', step: 1, signal: 'S1', observationId }] }),
      ValidationError,
      JSON.stringify(observationId),
    )
  }
  assert.throws(() => assertProposalShape({
    ...base,
    evidence: [
      { session: 's', step: 1, signal: 'S1', observationId: 'obs-20261222-abcdef012345' },
      { session: 's', step: 2, signal: 'S1', observationId: 'obs-20261222-abcdef012345' },
    ],
  }), ValidationError)
})

test('SPEC-03: proposal schema observationId rule matches validator', () => {
  const schema = JSON.parse(fs.readFileSync(
    path.join(REPO, 'packages', 'skill', 'skills', 'nebis', 'references', 'proposal.schema.json'), 'utf8',
  ))
  const rule = schema.properties.evidence.items.properties.observationId
  const matchesSchema = (value) => value.length <= rule.maxLength && rule.oneOf.some((branch) =>
    new RegExp(branch.pattern).test(value) &&
    !(branch.not && new RegExp(branch.not.pattern).test(value)))
  const base = {
    id: 'p-20261222-001',
    scope: 'memory',
    action: 'add',
    target: 'memory.jsonl',
    claim: 'A rule',
    evidence: [{ session: 's', step: 1, signal: 'S1', observationId: 'obs-20261222-abcdef012345' }],
  }
  const samples = [
    'obs-20261222-abcdef012345',
    'safe-identifier_1',
    'obs-20261222-xyz',
    'obs-20261222-ABCDEF012345',
    'obs-bad',
    'bad id',
    'x'.repeat(65),
  ]
  for (const observationId of samples) {
    let accepted = true
    try {
      assertProposalShape({ ...base, evidence: [{ session: 's', step: 1, signal: 'S1', observationId }] })
    } catch (error) {
      if (!(error instanceof ValidationError)) throw error
      accepted = false
    }
    assert.equal(accepted, matchesSchema(observationId), JSON.stringify(observationId))
  }
})

test('SPEC-03: observationId binds evidence to one queue record and rejects cross-record claims', (t) => {
  const { cwd, run } = sandbox(t)
  run(['init', '--scope', 'project', '--json'])
  fs.writeFileSync(path.join(cwd, '.nebis', 'config.json'), JSON.stringify({ MAX_PROPOSALS_PER_BATCH: 50 }))
  run(['record', '--source', 'plugin', '--json'], {
    input: JSON.stringify({
      tool: 'claude-code', session: 'same-session', outcome: 'partial',
      signals: [{ type: 'S1', name: 'build', count: 1 }],
    }),
  })
  run(['record', '--source', 'plugin', '--json'], {
    input: JSON.stringify({
      tool: 'claude-code', session: 'same-session', outcome: 'partial',
      signals: [{ type: 'S2', name: 'correction', count: 1, categories: { explicit: 1 } }],
    }),
  })
  run(['record', '--source', 'plugin', '--json'], {
    input: JSON.stringify({
      tool: 'claude-code', session: 'other-session', outcome: 'success',
      signals: [],
    }),
  })
  const rows = queueRows(cwd)
  const s1 = rows.find((row) => row.session === 'same-session' && row.signals?.some((s) => s.type === 'S1'))
  const s2 = rows.find((row) => row.session === 'same-session' && row.signals?.some((s) => s.type === 'S2'))
  const other = rows.find((row) => row.session === 'other-session')
  assert.match(s1.id, /^obs-\d{8}-[a-f0-9]{12}$/)
  assert.match(s2.id, /^obs-\d{8}-[a-f0-9]{12}$/)
  assert.notEqual(s1.id, s2.id)

  let counter = 0
  const propose = (evidence, extra = {}) => {
    counter += 1
    const file = path.join(cwd, `proposal-${counter}.json`)
    fs.writeFileSync(file, JSON.stringify({
      id: `p-20261222-${String(counter).padStart(3, '0')}`,
      scope: 'memory',
      action: 'add',
      target: 'memory.jsonl',
      confidence: 'high',
      claim: `claim ${counter}`,
      evidence,
      ...extra,
    }))
    return JSON.parse(run(['propose', '--file', file, '--json']).stdout)
  }

  const good = propose([{ session: s1.session, step: 1, signal: 'S1', observationId: s1.id }])
  assert.equal(good.risk, 'low')
  assert.deepEqual(good.escalate ?? [], [])

  const wrongSignal = propose([{ session: s1.session, step: 1, signal: 'S2', observationId: s1.id }])
  assert.equal(wrongSignal.risk, 'high')
  assert.ok(wrongSignal.escalate.some((e) => e.startsWith(`evidence-observation-signal-mismatch(${s1.id}:S2)`)), JSON.stringify(wrongSignal.escalate))

  const wrongSession = propose([{ session: other.session, step: 1, signal: 'S1', observationId: s1.id }])
  assert.equal(wrongSession.risk, 'high')
  assert.ok(wrongSession.escalate.some((e) => e.startsWith(`evidence-observation-session-mismatch(${s1.id})`)), JSON.stringify(wrongSession.escalate))

  const missing = propose([{ session: s1.session, step: 1, signal: 'S1', observationId: 'obs-20261222-000000000000' }])
  assert.equal(missing.risk, 'high')
  assert.ok(missing.escalate.some((e) => e.startsWith('evidence-observation-missing(obs-20261222-000000000000)')), JSON.stringify(missing.escalate))

  // Legacy proposals without observationId keep the session-level behaviour.
  const legacy = propose([{ session: s1.session, step: 1, signal: 'S1' }])
  assert.equal(legacy.risk, 'low')

  // An S2 observation carrying only weak correction categories is still flagged.
  run(['record', '--source', 'plugin', '--json'], {
    input: JSON.stringify({
      tool: 'claude-code', session: 'weak-session', outcome: 'partial',
      signals: [{ type: 'S2', name: 'correction', count: 1, categories: { preference: 1 } }],
    }),
  })
  const weakRow = queueRows(cwd).find((row) => row.session === 'weak-session')
  const weak = propose([{ session: weakRow.session, step: 1, signal: 'S2', observationId: weakRow.id }])
  assert.ok(weak.escalate.some((e) => e.startsWith('evidence-correction-weak')), JSON.stringify(weak.escalate))

  // An agent-asserted observation is not mechanical/user evidence.
  run(['record', '--source', 'agent', '--json'], {
    input: JSON.stringify({
      tool: 'claude-code', session: 'agent-session', outcome: 'failed',
      signals: [{ type: 'S1', name: 'build', count: 1 }],
    }),
  })
  const agentRow = queueRows(cwd).find((row) => row.session === 'agent-session')
  const asserted = propose([{ session: agentRow.session, step: 1, signal: 'S1', observationId: agentRow.id }])
  assert.ok(asserted.escalate.some((e) => e.startsWith('evidence-agent-asserted')), JSON.stringify(asserted.escalate))

  const explained = JSON.parse(run(['explain', 'evidence-observation-signal-mismatch', '--json', '--locale', 'en']).stdout)
  assert.equal(explained.category, 'evidence')
  assert.match(explained.advice, /signal/)
})

test('SPEC-03: reflect exposes observation ids to the reviewer', (t) => {
  const { cwd, run } = sandbox(t)
  run(['init', '--scope', 'project', '--json'])
  fs.writeFileSync(path.join(cwd, '.nebis', 'config.json'), JSON.stringify({ N_TASKS: 1 }))
  run(['record', '--source', 'plugin', '--json'], {
    input: JSON.stringify({
      tool: 'claude-code', session: 'reflect-session', outcome: 'failed',
      signals: [{ type: 'S1', name: 'build', count: 1 }],
    }),
  })
  const id = queueRows(cwd)[0].id
  const reflected = run(['reflect', '--compact']).stdout
  assert.match(reflected, new RegExp(`id=${id}`))
})

test('SPEC-03: opencode filters injected text and non-human message metadata', () => {
  const record = summarize([
    { role: 'assistant', parts: [{ type: 'tool', state: { status: 'completed' } }] },
    { role: 'user', parts: [{ type: 'text', text: '<skill_content name="x">\nwrong instead 改成\n</skill_content>' }] },
    { role: 'user', parts: [{ type: 'text', text: '<nebis-recall>wrong instead</nebis-recall>' }] },
    { type: 'user', text: 'wrong instead, redo it', synthetic: true },
    { type: 'user', text: 'wrong instead, redo it', ignored: true },
    { info: { role: 'user', source: { kind: 'skill-invocation' } }, parts: [{ type: 'text', text: 'wrong instead' }] },
    { role: 'user', parts: [{ type: 'text', text: 'wrong instead', synthetic: true }] },
    { role: 'user', parts: [{ type: 'text', text: '不对，重做' }] },
  ], 'oc-filter')
  const s2 = record.signals.find((signal) => signal.type === 'S2')
  assert.ok(s2, 'real user correction still produces S2')
  assert.equal(s2.count, 1, JSON.stringify(record.signals))
  assert.equal(s2.categories.explicit, 1)

  const injectedOnly = summarize([
    { role: 'assistant', parts: [{ type: 'tool', state: { status: 'completed' } }] },
    { type: 'user', text: 'wrong instead, redo it', synthetic: true },
    { role: 'user', parts: [{ type: 'text', text: '<skill_content>wrong instead</skill_content>' }] },
  ], 'oc-injected-only')
  assert.equal(injectedOnly.signals.find((signal) => signal.type === 'S2'), undefined)
})
