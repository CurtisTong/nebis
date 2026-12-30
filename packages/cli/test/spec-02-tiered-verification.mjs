import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import { checkConfigValues, classify, passesGate, resolveSkillVerification } from '../dist/risk.js'

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..')
const BIN = path.join(REPO, 'packages', 'cli', 'bin', 'nebis.mjs')

function sandbox(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nebis-spec02-'))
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

const skillProposal = (target, extra = {}) => ({
  id: 'p-20261222-001',
  scope: 'skill',
  action: 'add',
  target,
  confidence: 'high',
  claim: `${target} guidance`,
  patch: { before: null, after: `---\nname: ${target}\ndescription: ${target}\n---\nBody\n` },
  evidence: [{ session: 's-1', step: 1, signal: 'S1' }],
  verification: 'before-after',
  beforeAfter: { before: 'vague answer', after: 'clear answer' },
  ...extra,
})

test('SPEC-02: ordered SKILL_VERIFICATION_RULES keep SOP before-after and require replay per asset', () => {
  const cfg = {
    SKILL_VERIFICATION: 'before-after',
    // SPEC-23: the synthetic replay run below predates the Evaluator Contract;
    // explicit legacy mode keeps the policy-rule assertion under test.
    REPLAY_ALLOW_LEGACY_EVALUATOR: true,
    SKILL_VERIFICATION_RULES: [
      { match: { namePrefix: 'sec-' }, require: 'replay' },
      { match: { category: 'dev', tag: 'payment' }, require: 'replay' },
      { match: { category: 'doc' }, require: 'before-after' },
    ],
  }
  const sop = skillProposal('weekly-update')
  const sec = skillProposal('sec-auth-check')
  assert.deepEqual(resolveSkillVerification(sop, cfg), { required: 'before-after', ruleIndex: null })
  assert.deepEqual(resolveSkillVerification(sec, cfg), { required: 'replay', ruleIndex: 1 })

  // First match wins: a later doc rule cannot override the prefix rule.
  const secDoc = skillProposal('sec-doc', { category: 'doc' })
  assert.deepEqual(resolveSkillVerification(secDoc, cfg), { required: 'replay', ruleIndex: 1 })

  // AND semantics across match fields, read from frontmatter too.
  const payment = skillProposal('checkout', {
    patch: { before: null, after: '---\nname: checkout\ndescription: checkout\ncategory: dev\ntags: [payment, api]\n---\nBody\n' },
  })
  assert.deepEqual(resolveSkillVerification(payment, cfg), { required: 'replay', ruleIndex: 2 })
  const otherDev = skillProposal('checkout', {
    patch: { before: null, after: '---\nname: checkout\ndescription: checkout\ncategory: dev\ntags: [api]\n---\nBody\n' },
  })
  assert.deepEqual(resolveSkillVerification(otherDev, cfg), { required: 'before-after', ruleIndex: null })

  const usage = {
    observedSessions: ['s-1'],
    observedSignals: { 's-1': ['S1'] },
    observedSources: { 's-1': { S1: ['plugin'] } },
    observedCategories: {},
    observedRecords: {},
  }
  // SOP stays low and passes before-after; sec-* escalates with the policy code.
  assert.equal(classify(sop, cfg, usage).risk, 'low')
  assert.equal(passesGate(sop, cfg, null).pass, true)
  const secRisk = classify(sec, cfg, usage)
  assert.equal(secRisk.risk, 'high')
  assert.ok(secRisk.escalate.includes('replay-required-by-policy'), JSON.stringify(secRisk.escalate))
  assert.equal(passesGate(sec, cfg, null).pass, false)
  assert.equal(passesGate(sec, cfg, null).reason, 'replay-required-by-policy')

  // A valid replay run satisfies the policy rule.
  const run = {
    verdict: 'improved',
    runs: 3,
    runsRequested: 3,
    runsOverridden: false,
    score: 'number',
    target: 'sec-auth-check',
    executor: { type: 'local' },
    candidateVerified: true,
    taskChanged: false,
    legacyEvaluatorAllowed: true,
    delta: 2,
    se: 0.5,
    sigma: 1,
    baseline: { results: [] },
    candidate: { results: [] },
    warnings: [],
  }
  const withReplay = { ...sec, replay: { verdict: 'improved', candidateVerified: true, taskChanged: false, executor: { type: 'local' } } }
  assert.equal(classify(withReplay, cfg, usage).escalate.includes('replay-required-by-policy'), false)
  assert.equal(passesGate(withReplay, cfg, run).pass, true)

  // Backward compatibility: no rules + global replay keeps the old replay-missing reason.
  assert.deepEqual(resolveSkillVerification(sop, { SKILL_VERIFICATION: 'before-after' }), { required: 'before-after', ruleIndex: null })
  assert.deepEqual(resolveSkillVerification(sop, { SKILL_VERIFICATION: 'replay' }), { required: 'replay', ruleIndex: null })
  assert.ok(classify(sop, { SKILL_VERIFICATION: 'replay' }, usage).escalate.includes('replay-missing'))
})

test('SPEC-02: invalid SKILL_VERIFICATION_RULES are rejected by checkConfigValues', () => {
  assert.deepEqual(checkConfigValues({ SKILL_VERIFICATION_RULES: [] }), [])
  assert.deepEqual(checkConfigValues({ SKILL_VERIFICATION_RULES: [{ match: { namePrefix: 'sec-' }, require: 'replay' }] }), [])
  const invalid = [
    'not-an-array',
    Array.from({ length: 33 }, (_, i) => ({ match: { namePrefix: `p${i}-` }, require: 'replay' })),
    [null],
    [{ match: {}, require: 'replay' }],
    [{ match: { namePrefix: 'sec-' }, require: 'replay', extra: true }],
    [{ match: { unknown: 'x' }, require: 'replay' }],
    [{ match: { category: 'security' }, require: 'replay' }],
    [{ match: { namePrefix: '' }, require: 'replay' }],
    [{ match: { namePrefix: 'bad\nname' }, require: 'replay' }],
    [{ match: { tag: 'x'.repeat(65) }, require: 'replay' }],
    [{ match: { namePrefix: 'sec-' }, require: 'invalid' }],
  ]
  for (const value of invalid) {
    const problems = checkConfigValues({ SKILL_VERIFICATION_RULES: value })
    assert.equal(problems.length, 1, JSON.stringify(value))
    assert.equal(problems[0].key, 'SKILL_VERIFICATION_RULES')
  }
})

test('SPEC-02: proposal show reports the active rule and explain covers the new code', (t) => {
  const { cwd, run } = sandbox(t)
  run(['init', '--scope', 'project', '--json'])
  fs.writeFileSync(path.join(cwd, '.nebis', 'config.json'), JSON.stringify({
    SKILL_VERIFICATION: 'before-after',
    SKILL_VERIFICATION_RULES: [{ match: { namePrefix: 'sec-' }, require: 'replay' }],
  }))
  run(['record', '--source', 'plugin', '--json'], {
    input: JSON.stringify({
      tool: 'claude-code', session: 's-1', outcome: 'failed',
      signals: [{ type: 'S1', name: 'build', count: 1 }],
    }),
  })
  const queueDir = path.join(cwd, '.nebis', 'queue')
  const row = JSON.parse(fs.readFileSync(path.join(queueDir, fs.readdirSync(queueDir).find((f) => f.endsWith('.jsonl'))), 'utf8').trim().split('\n')[0])

  const propose = (proposal) => {
    const file = path.join(cwd, 'proposal.json')
    fs.writeFileSync(file, JSON.stringify({ ...proposal, evidence: [{ session: row.session, step: 1, signal: 'S1' }] }))
    return JSON.parse(run(['propose', '--file', file, '--json']).stdout)
  }
  const sop = propose(skillProposal('weekly-update', { id: 'p-20261222-001' }))
  assert.equal(sop.risk, 'low')
  const sec = propose(skillProposal('sec-auth-check', { id: 'p-20261222-002' }))
  assert.equal(sec.risk, 'high')
  assert.ok(sec.escalate.includes('replay-required-by-policy'))

  const shownJson = JSON.parse(run(['proposal', 'show', 'p-20261222-002', '--json']).stdout)
  assert.deepEqual(shownJson.verificationRequired, { required: 'replay', ruleIndex: 1 })
  const shownText = run(['proposal', 'show', 'p-20261222-002']).stdout
  assert.match(shownText, /verification required: replay \(rule #1\)/)

  const explained = JSON.parse(run(['explain', 'replay-required-by-policy', '--json', '--locale', 'en']).stdout)
  assert.equal(explained.code, 'replay-required-by-policy')
  assert.equal(explained.category, 'evidence')
  assert.match(explained.advice, /replay run/)
  const zh = JSON.parse(run(['explain', 'replay-required-by-policy', '--json', '--locale', 'zh']).stdout)
  assert.match(zh.advice, /replay run|回放/)
})
