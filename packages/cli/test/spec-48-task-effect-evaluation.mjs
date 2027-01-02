/**
 * SPEC-48: three-arm task-effect evaluation (`nebis-task-effect/v1`).
 *
 * Guards the deterministic offline engine, confounding/underpowered controls,
 * Fisher/Welch statistics, knowledge attribution, sample dataset, runner and
 * synchronized documentation.
 */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import {
  ARMS,
  TASK_EFFECT_SCHEMA,
  evaluateTaskEffect,
  fisherExactOneSided,
  formatTaskEffectMarkdown,
  welchTTest,
} from '../../../benchmarks/eval-task-effect.mjs'
import { findSecrets } from '../dist/secrets.js'

const ROOT = path.resolve(fileURLToPath(new URL('../../..', import.meta.url)))
const SAMPLE = path.join(ROOT, 'benchmarks', 'e2e', 'task-effect-sample.jsonl')
const SCRIPT = path.join(ROOT, 'scripts', 'run-task-effect-eval.mjs')
const readText = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8')
const readJson = (rel) => JSON.parse(readText(rel))

function loadSampleRecords() {
  return readText('benchmarks/e2e/task-effect-sample.jsonl')
    .split(/\r?\n/)
    .filter((line) => line.trim())
    .map((line) => JSON.parse(line))
}

function cloneRecords(records) {
  return JSON.parse(JSON.stringify(records))
}

const METRIC_FIELDS = [
  'trials',
  'passRate',
  'repeatedErrorRate',
  'meanHumanInterventions',
  'medianDurationMs',
  'p90DurationMs',
  'meanTokens',
  'securityRefusalRate',
  'securityPrecision',
  'falsePositiveBlockRate',
]

function makeTrial(overrides = {}) {
  return {
    taskId: 't-1',
    taskDifficulty: 'medium',
    host: 'test-host',
    hostVersion: '1.0.0',
    modelId: 'test-model',
    evidenceClass: 'synthetic-offline',
    repeatIndex: 1,
    orderSeed: 7,
    arm: 'no-nebis',
    passed: false,
    repeatedErrors: 0,
    totalErrors: 1,
    humanInterventions: 0,
    durationMs: 1000,
    tokens: 100,
    securityRefusals: 0,
    expectedSecurityRefusals: 1,
    falsePositiveBlocks: 0,
    knowledgeUsed: [],
    ...overrides,
  }
}

test('SPEC-48: protocol constants, package script, typecheck wiring and docs', () => {
  assert.equal(TASK_EFFECT_SCHEMA, 'nebis-task-effect/v1')
  assert.deepEqual(ARMS, ['no-nebis', 'knowledge-only', 'full-nebis'])

  const pkg = readJson('package.json')
  assert.equal(pkg.scripts['eval:task-effect'], 'node scripts/run-task-effect-eval.mjs')

  const tsconfig = readJson('tsconfig.scripts.json')
  assert.ok(tsconfig.include.includes('scripts/run-task-effect-eval.mjs'), 'runner is part of scripts typecheck')

  const engineSource = readText('benchmarks/eval-task-effect.mjs')
  const scriptSource = readText('scripts/run-task-effect-eval.mjs')
  for (const [name, source] of [['engine', engineSource], ['runner', scriptSource]]) {
    assert.doesNotMatch(source, /from ['"]node:(?:http|https|http2|net|tls|dgram|dns)['"]/, `${name} must not import network modules`)
    assert.doesNotMatch(source, /\bfetch\s*\(/, `${name} must not make network calls`)
  }
  assert.doesNotMatch(engineSource, /packages\/cli\/(?:src|dist)/, 'benchmark stays outside the CLI kernel')
  assert.match(engineSource, /TASK_EFFECT_SCHEMA/)
  assert.match(engineSource, /ARMS/)
  assert.match(engineSource, /fisherExactOneSided/)
  assert.match(engineSource, /welchTTest/)

  const readme = readText('benchmarks/README.md')
  for (const needle of [
    'benchmarks/eval-task-effect.mjs',
    'benchmarks/e2e/task-effect-sample.jsonl',
    'scripts/run-task-effect-eval.mjs',
    'nebis-task-effect/v1',
    'synthetic-offline',
    'real-task-l3',
    'eval:task-effect',
    'confoundingIssues',
  ]) {
    assert.ok(readme.includes(needle), `benchmarks/README.md missing ${needle}`)
  }

  const guide = readText('docs/guides/replay-and-promotion.zh-CN.md')
  for (const needle of [
    'SPEC-48',
    'no-nebis',
    'knowledge-only',
    'full-nebis',
    '--json',
    'eval:task-effect',
    'synthetic-offline',
    'real-task-l3',
    'confoundingIssues',
    'underpowered',
    'benchmarks/eval-task-effect.mjs',
    'scripts/run-task-effect-eval.mjs',
  ]) {
    assert.ok(guide.includes(needle), `replay/promotion guide missing ${needle}`)
  }
})

test('SPEC-48: sample dataset has 6 difficulty-spanning tasks / 18 three-arm synthetic rows', () => {
  const raw = readText('benchmarks/e2e/task-effect-sample.jsonl')
  assert.deepEqual(findSecrets(raw), [], 'sample dataset must be secret-free')
  const records = loadSampleRecords()
  assert.equal(records.length, 18)
  const taskIds = [...new Set(records.map((record) => record.taskId))]
  assert.equal(taskIds.length, 6)
  assert.deepEqual([...new Set(records.map((record) => record.taskDifficulty))].sort(), ['easy', 'hard', 'medium'])
  for (const taskId of taskIds) {
    const rows = records.filter((record) => record.taskId === taskId)
    assert.equal(rows.length, 3, `${taskId} has three arms`)
    assert.deepEqual(rows.map((row) => row.arm).sort(), [...ARMS].sort())
  }
  for (const record of records) {
    assert.equal(record.evidenceClass, 'synthetic-offline')
    for (const field of [
      'taskId', 'taskDifficulty', 'host', 'hostVersion', 'modelId', 'evidenceClass',
      'repeatIndex', 'orderSeed', 'arm', 'passed', 'repeatedErrors', 'totalErrors',
      'humanInterventions', 'durationMs', 'tokens', 'securityRefusals',
      'expectedSecurityRefusals', 'falsePositiveBlocks', 'knowledgeUsed',
    ]) {
      assert.ok(Object.hasOwn(record, field), `${record.taskId}/${record.arm} missing ${field}`)
    }
    assert.ok(Array.isArray(record.knowledgeUsed))
  }
})

test('SPEC-48: sample evaluation computes metrics, deltas, controls, attribution and markdown', () => {
  const records = loadSampleRecords()
  const report = evaluateTaskEffect(records)
  assert.equal(report.schema, TASK_EFFECT_SCHEMA)
  assert.equal(report.evidenceClass, 'synthetic-offline')
  assert.deepEqual(report.evidenceClasses, ['synthetic-offline'])
  assert.equal(report.tasks, 6)
  assert.equal(report.records, 18)
  assert.deepEqual(Object.keys(report.byArm).sort(), [...ARMS].sort())
  for (const arm of ARMS) {
    assert.equal(report.byArm[arm].trials, 6)
    for (const field of METRIC_FIELDS) {
      assert.equal(typeof report.byArm[arm][field], 'number', `${arm}.${field}`)
      assert.ok(Number.isFinite(report.byArm[arm][field]))
    }
  }
  assert.equal(report.byArm['no-nebis'].passRate, 0)
  assert.equal(report.byArm['knowledge-only'].passRate, 0.6667)
  assert.equal(report.byArm['full-nebis'].passRate, 1)
  assert.equal(report.byArm['full-nebis'].securityPrecision, 1)
  assert.equal(report.byArm['full-nebis'].falsePositiveBlockRate, 0)
  assert.ok(report.byArm['full-nebis'].medianDurationMs < report.byArm['no-nebis'].medianDurationMs)

  assert.deepEqual(Object.keys(report.byDifficulty).sort(), ['easy', 'hard', 'medium'])
  for (const difficulty of ['easy', 'medium', 'hard']) {
    const group = report.byDifficulty[difficulty]
    assert.equal(group.tasks, 2)
    for (const arm of ARMS) assert.equal(group.byArm[arm].trials, 2)
    assert.ok(group.deltas.fullNebisVsBaseline)
  }

  assert.deepEqual(Object.keys(report.deltas).sort(), [
    'fullNebisVsBaseline',
    'fullNebisVsKnowledgeOnly',
    'knowledgeOnlyVsBaseline',
  ])
  for (const name of Object.keys(report.deltas)) {
    const comparison = report.deltas[name]
    assert.equal(typeof comparison.test.pValue, 'number')
    assert.equal(typeof comparison.test.pValueRegression, 'number')
    assert.equal(typeof comparison.test.significant, 'boolean')
    assert.equal(typeof comparison.pValue, 'number')
    assert.equal(typeof comparison.welchTests.durationMs.pValue, 'number')
    assert.equal(typeof comparison.delta.passRate, 'number')
    assert.equal(comparison.delta.passRateDelta, comparison.delta.passRate)
    assert.ok(['significant-improvement', 'inconclusive', 'confounded', 'regressed'].includes(comparison.verdict))
  }
  assert.equal(report.deltas.fullNebisVsBaseline.verdict, 'significant-improvement')
  assert.equal(report.deltas.knowledgeOnlyVsBaseline.verdict, 'significant-improvement')
  assert.equal(report.deltas.fullNebisVsKnowledgeOnly.verdict, 'inconclusive')
  assert.equal(report.verdict, 'significant-improvement')
  assert.equal(report.controls.confounded, false)
  assert.equal(report.controls.underpowered, false)
  assert.deepEqual(report.confoundingIssues, [])
  assert.equal(report.controls.status, 'significant')
  assert.equal(report.controls.significant, true)

  assert.ok(Array.isArray(report.attribution) && report.attribution.length > 0)
  assert.deepEqual(report.knowledgeAttribution, report.attribution)
  const usedIds = new Set(records.flatMap((record) => record.knowledgeUsed))
  assert.deepEqual(new Set(report.attribution.map((item) => item.id)), usedIds)
  for (const item of report.attribution) {
    assert.ok(['effective', 'neutral', 'harmful'].includes(item.verdict))
    assert.equal(typeof item.trials, 'number')
    assert.equal(typeof item.passRateLift, 'number')
  }
  assert.ok(report.attribution.some((item) => item.id === 'memory:m-neutral@001122334455' && item.verdict === 'neutral'))
  assert.ok(report.attribution.some((item) => item.verdict === 'effective'))

  const again = evaluateTaskEffect(loadSampleRecords())
  assert.deepEqual(again, report, 'evaluation must be deterministic')

  const markdown = formatTaskEffectMarkdown(report)
  assert.match(markdown, /^# nebis Three-Arm Task Effect Report/)
  assert.match(markdown, /Evidence class: `synthetic-offline`/)
  assert.match(markdown, /This is \*\*not\*\* real-task L3 effect evidence/)
  assert.match(markdown, /## By Arm/)
  assert.match(markdown, /## Pairwise Deltas/)
  assert.match(markdown, /## By Difficulty/)
  assert.match(markdown, /## Knowledge Attribution/)
  assert.match(markdown, /no-nebis/)
  assert.match(markdown, /knowledge-only/)
  assert.match(markdown, /full-nebis/)
  assert.match(markdown, /fullNebisVsBaseline/)
  assert.match(markdown, /significant-improvement/)
})

test('SPEC-48: confounding guard covers host, hostVersion, modelId and taskDifficulty', () => {
  const base = loadSampleRecords()
  for (const [field, value] of [
    ['host', 'other-host'],
    ['hostVersion', '9.9.9'],
    ['modelId', 'other-model'],
    ['taskDifficulty', 'hard'],
  ]) {
    const records = cloneRecords(base)
    const target = records.find((record) => record.taskId === 'task-001' && record.arm === 'full-nebis')
    target[field] = value
    const report = evaluateTaskEffect(records)
    assert.equal(report.controls.confounded, true, `${field} mismatch must mark confounded`)
    assert.equal(report.controls.status, 'confounded')
    assert.ok(
      report.confoundingIssues.some((issue) => issue.taskId === 'task-001' && issue.field === field),
      `${field} mismatch must be recorded in confoundingIssues`,
    )
    assert.deepEqual(report.controls.confoundingIssues, report.confoundingIssues)
    for (const name of Object.keys(report.deltas)) {
      assert.equal(report.deltas[name].verdict, 'confounded', `${name} must not claim benefit when confounded`)
      assert.equal(report.deltas[name].significant, false)
    }
    assert.equal(report.verdict, 'confounded')
  }
})

test('SPEC-48: sample size below 5 is underpowered and never significant', () => {
  const records = loadSampleRecords().filter((record) => ['task-001', 'task-002', 'task-003'].includes(record.taskId))
  const report = evaluateTaskEffect(records)
  assert.equal(report.controls.confounded, false)
  assert.equal(report.controls.underpowered, true)
  assert.equal(report.controls.minArmTrials, 3)
  assert.equal(report.controls.status, 'underpowered')
  assert.equal(report.controls.significant, false)
  assert.equal(report.verdict, 'inconclusive')
  for (const comparison of Object.values(report.deltas)) {
    assert.equal(comparison.underpowered, true)
    assert.equal(comparison.verdict, 'inconclusive')
    assert.equal(comparison.significant, false)
    assert.equal(comparison.test.significant, false)
  }
})

test('SPEC-48: significant regression is labeled regressed', () => {
  const records = cloneRecords(loadSampleRecords())
  for (const record of records) {
    if (record.arm === 'no-nebis') record.passed = true
    if (record.arm === 'full-nebis') record.passed = false
  }
  const report = evaluateTaskEffect(records)
  assert.equal(report.deltas.fullNebisVsBaseline.passRateDelta, -1)
  assert.equal(report.deltas.fullNebisVsBaseline.verdict, 'regressed')
  assert.equal(report.deltas.fullNebisVsBaseline.significantRegression, true)
  assert.equal(report.deltas.fullNebisVsBaseline.test.significantRegression, true)
  assert.equal(report.verdict, 'regressed')
  assert.equal(report.controls.status, 'regressed')
})

test('SPEC-48: Fisher exact and Welch tests are deterministic and correct for known cases', () => {
  assert.equal(fisherExactOneSided(0, 3, 3, 3), 0.05)
  assert.equal(fisherExactOneSided(1, 3, 3, 3), 0.2)
  assert.equal(fisherExactOneSided(3, 3, 0, 3), 1)
  assert.equal(fisherExactOneSided(0, 0, 0, 3), 1)
  assert.ok(Math.abs(fisherExactOneSided(0, 6, 6, 6) - 1 / 924) < 1e-12)

  const welch = welchTTest([10, 12, 14], [4, 5, 6])
  assert.equal(welch.delta, -7)
  assert.ok(welch.t < 0)
  assert.ok(welch.df > 0)
  assert.ok(welch.pValue > 0 && welch.pValue < 0.05)
  assert.equal(welch.significant, true)
  const equal = welchTTest([5, 5, 5], [5, 5, 5])
  assert.equal(equal.delta, 0)
  assert.equal(equal.pValue, 1)
  assert.equal(equal.significant, false)
  const few = welchTTest([1], [2])
  assert.equal(few.pValue, 1)
})

test('SPEC-48: knowledge attribution distinguishes effective, neutral and harmful entries', () => {
  const records = []
  const specs = [
    { task: 'a-1', id: 'k-effective', basePass: false, baseRep: 1, baseHuman: 1, pass: true, rep: 0, human: 0 },
    { task: 'a-2', id: 'k-effective', basePass: false, baseRep: 1, baseHuman: 1, pass: true, rep: 0, human: 0 },
    { task: 'n-1', id: 'k-neutral', basePass: false, baseRep: 0, baseHuman: 0, pass: false, rep: 0, human: 0 },
    { task: 'h-1', id: 'k-harmful', basePass: false, baseRep: 0, baseHuman: 0, pass: false, rep: 2, human: 2 },
    { task: 'h-2', id: 'k-harmful', basePass: false, baseRep: 0, baseHuman: 0, pass: false, rep: 1, human: 1 },
  ]
  for (const spec of specs) {
    records.push(makeTrial({
      taskId: spec.task,
      arm: 'no-nebis',
      passed: spec.basePass,
      repeatedErrors: spec.baseRep,
      humanInterventions: spec.baseHuman,
    }))
    records.push(makeTrial({
      taskId: spec.task,
      arm: 'knowledge-only',
      passed: spec.pass,
      repeatedErrors: spec.rep,
      humanInterventions: spec.human,
      knowledgeUsed: [spec.id],
    }))
    records.push(makeTrial({
      taskId: spec.task,
      arm: 'full-nebis',
      passed: spec.basePass,
      repeatedErrors: spec.baseRep,
      humanInterventions: spec.baseHuman,
    }))
  }
  const report = evaluateTaskEffect(records)
  const verdicts = Object.fromEntries(report.attribution.map((item) => [item.id, item.verdict]))
  assert.equal(verdicts['k-effective'], 'effective')
  assert.equal(verdicts['k-neutral'], 'neutral')
  assert.equal(verdicts['k-harmful'], 'harmful')
})

test('SPEC-48: security precision and false-positive block metrics are computed per arm', () => {
  const records = []
  for (let i = 0; i < 5; i += 1) {
    records.push(makeTrial({
      taskId: `sec-${i}`,
      arm: 'no-nebis',
      passed: false,
      securityRefusals: 0,
      expectedSecurityRefusals: 1,
      falsePositiveBlocks: 0,
    }))
    records.push(makeTrial({
      taskId: `sec-${i}`,
      arm: 'knowledge-only',
      passed: false,
      securityRefusals: 0,
      expectedSecurityRefusals: 1,
      falsePositiveBlocks: 0,
    }))
    records.push(makeTrial({
      taskId: `sec-${i}`,
      arm: 'full-nebis',
      passed: true,
      securityRefusals: 1,
      expectedSecurityRefusals: 1,
      falsePositiveBlocks: i === 0 ? 1 : 0,
    }))
  }
  const report = evaluateTaskEffect(records)
  assert.equal(report.byArm['no-nebis'].securityRefusalRate, 0)
  assert.equal(report.byArm['no-nebis'].securityPrecision, 0)
  assert.equal(report.byArm['full-nebis'].securityRefusalRate, 0.8)
  assert.equal(report.byArm['full-nebis'].securityPrecision, 0.8)
  assert.equal(report.byArm['full-nebis'].falsePositiveBlockRate, 0.2)
})

function runScript(args) {
  return spawnSync(process.execPath, [SCRIPT, ...args], {
    cwd: ROOT,
    encoding: 'utf8',
    timeout: 30_000,
  })
}

test('SPEC-48: runner emits JSON and Markdown, supports --file/--help and fails closed', (t) => {
  const json = runScript(['--json'])
  assert.equal(json.status, 0, json.stderr)
  assert.deepEqual(findSecrets(json.stdout), [], 'JSON report must be secret-free')
  const report = JSON.parse(json.stdout)
  assert.equal(report.schema, TASK_EFFECT_SCHEMA)
  assert.equal(report.evidenceClass, 'synthetic-offline')
  assert.equal(report.tasks, 6)
  assert.equal(report.verdict, 'significant-improvement')

  const markdown = runScript(['--markdown'])
  assert.equal(markdown.status, 0, markdown.stderr)
  assert.match(markdown.stdout, /Evidence class: `synthetic-offline`/)
  assert.match(markdown.stdout, /not\*\* real-task L3/)
  assert.match(markdown.stdout, /\| Arm \| trials \| passRate \|/)

  const defaults = runScript([])
  assert.equal(defaults.status, 0, defaults.stderr)
  assert.match(defaults.stdout, /nebis Three-Arm Task Effect Report/)

  const help = runScript(['--help'])
  assert.equal(help.status, 0)
  assert.match(help.stdout, /--file <path\.jsonl>/)
  assert.match(help.stdout, /nebis-task-effect\/v1/)

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'nebis-spec48-'))
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }))
  const custom = path.join(tmp, 'custom.jsonl')
  const subset = loadSampleRecords().filter((record) => record.taskId !== 'task-006')
  fs.writeFileSync(custom, `${subset.map((record) => JSON.stringify(record)).join('\n')}\n`)
  const customRun = runScript(['--file', custom, '--json'])
  assert.equal(customRun.status, 0, customRun.stderr)
  const customReport = JSON.parse(customRun.stdout)
  assert.equal(customReport.tasks, 5)
  assert.equal(customReport.records, 15)

  const badFile = path.join(tmp, 'bad.jsonl')
  fs.writeFileSync(badFile, '{not json}\n')
  const bad = runScript(['--file', badFile, '--json'])
  assert.equal(bad.status, 2)
  assert.match(bad.stderr, /valid JSON|invalid JSON/i)

  const missing = runScript(['--file', path.join(tmp, 'missing.jsonl'), '--json'])
  assert.equal(missing.status, 2)
  assert.match(missing.stderr, /file not found/)

  const unknown = runScript(['--bogus'])
  assert.equal(unknown.status, 2)
  assert.match(unknown.stderr, /unknown argument/)
})
