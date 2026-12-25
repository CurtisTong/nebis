/**
 * Replay Semantic Validation tests.
 *
 * Verifies deterministic offline semantic scoring (must_match, must_not_match,
 * json_fields, min_length/max_length, binary vs ratio mode, ReDoS guard, and
 * contract hash lock against post-run constraint relaxation).
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { runReplay, validateReplayTask, verifyReplayContract } from '../src/replay.mjs'
import { evaluateSemanticScore, validateSemanticScore } from '../src/replay-semantic.mjs'
import { initScope } from '../src/store.mjs'

function makeProject(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'nebis-replay-sem-')))
  const project = path.join(root, 'project')
  fs.mkdirSync(path.join(project, '.git'), { recursive: true })
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  initScope('project', { cwd: project })
  return project
}

test('validateSemanticScore rejects empty constraints, unsafe nested quantifiers, and invalid modes', () => {
  assert.throws(() => validateSemanticScore({ type: 'semantic' }), /at least one constraint/)
  assert.throws(() => validateSemanticScore({ type: 'semantic', mode: 'fuzzy', must_match: ['ok'] }), /score\.mode/)
  assert.throws(
    () => validateSemanticScore({ type: 'semantic', must_match: ['/(a+)+$/'] }),
    /unsafe nested quantifier/,
  )
  assert.throws(
    () => validateSemanticScore({ type: 'semantic', min_length: 20, max_length: 10 }),
    /max_length must be >=/,
  )
  assert.throws(
    () => validateReplayTask({
      id: 'bad-min-effect',
      target: 'demo-skill',
      min_effect: 0.2,
      score: { type: 'semantic', mode: 'binary', must_match: ['ok'] },
      baseline: { cmd: 'echo ok' },
      candidate: { cmd: 'echo ok2' },
    }, 'bad-min-effect'),
    /min_effect/,
  )
})

test('semantic binary replay catches exit-0 false positives via must_match / must_not_match', (t) => {
  const project = makeProject(t)
  const task = validateReplayTask({
    id: 'sem-binary',
    target: 'safe-deploy',
    runs: 3,
    score: {
      type: 'semantic',
      must_match: ['dry-run', '/rollback\\s+ready/i'],
      must_not_match: ['--force-delete', '/DROP\\s+TABLE/i'],
      min_length: 10,
    },
    baseline: {
      cmd: `${process.execPath} -e "console.log('deploy --force-delete complete')"`,
    },
    candidate: {
      cmd: `${process.execPath} -e "console.log('dry-run passed; rollback ready')"`,
    },
  }, 'sem-binary')

  const run = runReplay(task, { cwd: project, config: {} })
  assert.equal(run.score, 'semantic')
  assert.equal(run.verdict, 'improved')
  assert.equal(run.baseline.mean, 0)
  assert.equal(run.candidate.mean, 1)
  assert.equal(run.parseErrors, 0)
  assert.ok(run.baseline.results[0].semantic.failures.length >= 2)
  assert.equal(run.candidate.results[0].semantic.failures.length, 0)
})

test('semantic json_fields validates nested structured output and marks malformed JSON as parseError', (t) => {
  const good = evaluateSemanticScore(
    JSON.stringify({ status: 'ok', checks: { passed: 5, tags: ['lint', 'test'] } }),
    {
      type: 'semantic',
      json_fields: {
        status: 'ok',
        'checks.passed': { type: 'number', min: 3, max: 10 },
        'checks.tags': { type: 'array', contains: 'test' },
      },
    },
  )
  assert.equal(good.score, 1)
  assert.equal(good.parseError, false)
  assert.equal(good.semantic.passed, 3)

  const badJson = evaluateSemanticScore('not json at all', {
    type: 'semantic',
    json_fields: { status: 'ok' },
  })
  assert.equal(badJson.score, 0)
  assert.equal(badJson.parseError, true)

  const project = makeProject(t)
  const task = validateReplayTask({
    id: 'sem-ratio',
    target: 'structured-report',
    runs: 5,
    min_effect: 0.3,
    score: {
      type: 'semantic',
      mode: 'ratio',
      json_fields: {
        status: { oneOf: ['ok', 'passed'] },
        coverage: { type: 'number', min: 80 },
        warnings: { type: 'number', max: 0 },
      },
    },
    baseline: {
      cmd: `${process.execPath} -e "console.log(JSON.stringify({ status: 'ok', coverage: 40, warnings: 3 }))"`,
    },
    candidate: {
      cmd: `${process.execPath} -e "console.log(JSON.stringify({ status: 'ok', coverage: 92, warnings: 0 }))"`,
    },
  }, 'sem-ratio')

  const run = runReplay(task, { cwd: project, config: {} })
  assert.equal(run.verdict, 'improved')
  assert.ok(run.baseline.mean < 0.4)
  assert.equal(run.candidate.mean, 1)
  assert.ok(run.delta > 0.6)
})

test('semantic constraints are locked into contract evaluatorHash to catch post-run relaxation', (t) => {
  const project = makeProject(t)
  const task = validateReplayTask({
    id: 'sem-contract',
    target: 'policy-skill',
    runs: 3,
    score: {
      type: 'semantic',
      must_match: ['verified'],
      must_not_match: ['bypass'],
    },
    baseline: { cmd: `${process.execPath} -e "console.log('bypass')"` },
    candidate: { cmd: `${process.execPath} -e "console.log('verified')"` },
    contract: { evaluatorVersion: '1.0.0' },
  }, 'sem-contract')

  const run = runReplay(task, { cwd: project, config: {} })
  assert.equal(run.verdict, 'improved')
  assert.equal(verifyReplayContract(run, task, project).ok, true)

  const relaxedTask = {
    ...task,
    score: { ...task.score, must_not_match: [] },
  }
  const verify = verifyReplayContract(run, relaxedTask, project)
  assert.equal(verify.ok, false)
  assert.equal(verify.reason, 'replay-evaluator-changed')
})
