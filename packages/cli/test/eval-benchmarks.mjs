/**
 * Sanity tests for Step 2 offline evaluation benchmarks (`benchmarks/`).
 *
 * Validates dataset integrity, ensures benchmark fixtures contain no secrets,
 * and verifies all three evaluators produce well-formed metrics.
 */

import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

import { evaluateCorrections, loadCorrectionDataset } from '../../../benchmarks/eval-corrections.mjs'
import { evaluateE2E } from '../../../benchmarks/eval-e2e.mjs'
import { evaluateRecall, loadRecallBenchmark } from '../../../benchmarks/eval-recall.mjs'
import { baselineDiff } from '../../../benchmarks/run-all.mjs'
import { findSecrets } from '../src/secrets.mjs'

const repoRoot = path.resolve(fileURLToPath(new URL('../../../', import.meta.url)))

test('eval-corrections: 240-row dataset is valid, secret-free, and produces metrics', () => {
  const rows = loadCorrectionDataset()
  assert.ok(rows.length >= 200, `expected >= 200 utterances, got ${rows.length}`)
  const ids = new Set()
  for (const row of rows) {
    assert.ok(!ids.has(row.id), `duplicate id ${row.id}`)
    ids.add(row.id)
    assert.deepEqual(findSecrets(row.text), [], `secret found in ${row.id}`)
  }
  const report = evaluateCorrections(rows)
  assert.equal(report.total, rows.length)
  assert.equal(report.confusion.tp + report.confusion.fp + report.confusion.fn + report.confusion.tn, rows.length)
  assert.ok(report.precision >= 95, `expected precision >= 95, got ${report.precision}`)
  assert.ok(report.recall >= 90, `expected recall >= 90, got ${report.recall}`)
  assert.ok(report.f1 >= 92, `expected f1 >= 92, got ${report.f1}`)
  assert.ok(report.layered && typeof report.layered.strictTp === 'number')
  assert.ok(report.layered.strictPrecision >= 95, `expected strict precision >= 95, got ${report.layered.strictPrecision}`)
  assert.ok(typeof report.layered.candidateCaptured === 'number')
  assert.ok(report.temporary.f1 >= 85, `expected temporary F1 >= 85, got ${report.temporary.f1}`)
})

test('eval-recall: bilingual + synonym + negative corpus runs cleanly', () => {
  const { corpus, queries } = loadRecallBenchmark()
  assert.ok(corpus.memory.length >= 10)
  assert.ok(corpus.skills.length >= 3)
  assert.ok(queries.length >= 40)
  for (const q of queries) {
    assert.deepEqual(findSecrets(q.query), [], `secret found in query ${q.id}`)
  }
  const baselineReport = evaluateRecall({ corpus, queries, limit: 3 })
  assert.equal(baselineReport.totalQueries, queries.length)
  assert.ok(
    baselineReport.slices.lexical &&
      baselineReport.slices.synonym &&
      baselineReport.slices.bilingual &&
      baselineReport.slices.negative,
  )
  assert.ok(baselineReport.recallAt3 >= 60, `expected baseline Recall@3 >= 60, got ${baselineReport.recallAt3}`)
  assert.ok(
    baselineReport.slices.lexical.recallAt3 >= 95,
    `expected baseline lexical Recall@3 >= 95, got ${baselineReport.slices.lexical.recallAt3}`,
  )
  assert.ok(baselineReport.falseRecallRate <= 10, `expected baseline false recall <= 10%, got ${baselineReport.falseRecallRate}`)
  assert.ok(typeof baselineReport.avgReturnedOnPos === 'number' && baselineReport.avgReturnedOnPos > 0)
  assert.equal(baselineReport.precision, baselineReport.precisionAtReturned)
  for (const slice of ['lexical', 'synonym', 'bilingual']) {
    assert.equal(typeof baselineReport.slices[slice].precision, 'number', `missing precision for ${slice}`)
    assert.ok(baselineReport.slices[slice].precision >= 0 && baselineReport.slices[slice].precision <= 100)
  }
  assert.ok(baselineReport.slices.lexical.precision >= 60, `lexical precision too low: ${baselineReport.slices.lexical.precision}`)
  assert.equal(typeof baselineReport.slices.negative.falseRecallRate, 'number')

  const aliasCorpusPath = path.join(repoRoot, 'benchmarks', 'recall', 'corpus-aliases.json')
  const { corpus: aliasCorpus } = loadRecallBenchmark({ corpusPath: aliasCorpusPath })
  assert.ok(aliasCorpus.memory.some((item) => Array.isArray(item.aliases) && item.aliases.length > 0))
  const aliasReport = evaluateRecall({ corpus: aliasCorpus, queries, limit: 3 })
  assert.ok(aliasReport.recallAt3 >= 95, `expected alias corpus Recall@3 >= 95, got ${aliasReport.recallAt3}`)
  assert.ok(aliasReport.slices.synonym.recallAt3 >= 95, `expected synonym Recall@3 >= 95, got ${aliasReport.slices.synonym.recallAt3}`)
  assert.ok(aliasReport.slices.bilingual.recallAt3 >= 95, `expected bilingual Recall@3 >= 95, got ${aliasReport.slices.bilingual.recallAt3}`)
  assert.ok(aliasReport.falseRecallRate <= 10, `expected alias false recall <= 10%, got ${aliasReport.falseRecallRate}`)
  assert.ok(baselineReport.recallAt3 < aliasReport.recallAt3, 'alias corpus should improve over baseline')
})

test('eval-recall: --queries overrides the default query fixture', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'nebis-eval-queries-'))
  try {
    const queriesPath = path.join(tmp, 'queries.jsonl')
    fs.writeFileSync(
      queriesPath,
      `${JSON.stringify({ id: 'q-one', query: 'release checklist before npm publish', expected: ['skill:release-checklist'], slice: 'lexical' })}\n`,
    )
    const res = spawnSync(
      process.execPath,
      [path.join(repoRoot, 'benchmarks', 'eval-recall.mjs'), '--queries', queriesPath, '--json'],
      { cwd: repoRoot, encoding: 'utf8', timeout: 60000 },
    )
    assert.equal(res.status, 0, res.stderr)
    const report = JSON.parse(res.stdout)
    assert.equal(report.totalQueries, 1)
    assert.equal(report.recallAt3, 100)
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('eval-e2e: mock driver produces OFF vs ON comparison metrics', () => {
  const tasksRaw = fs.readFileSync(path.join(repoRoot, 'benchmarks', 'e2e', 'tasks.json'), 'utf8')
  assert.deepEqual(findSecrets(tasksRaw), [])
  const report = evaluateE2E({ runs: 2, driver: 'mock', limit: 3 })
  assert.equal(report.tasks, 10)
  assert.equal(report.runsPerTask, 2)
  assert.equal(report.off.totalRuns, 20)
  assert.equal(report.on.totalRuns, 20)
  // With nebis ON, recurrence rate must drop relative to OFF and meet baseline quality floors
  assert.ok(report.on.recurrenceRate < report.off.recurrenceRate)
  assert.ok(report.on.passRate > report.off.passRate)
  assert.ok(
    report.on.expectedRuleRecallRate >= 85,
    `expected E2E baseline expectedRuleRecallRate >= 85, got ${report.on.expectedRuleRecallRate}`,
  )
  assert.ok(report.on.passRate >= 85, `expected E2E baseline passRate >= 85, got ${report.on.passRate}`)
  assert.ok(report.on.recurrenceRate <= 15, `expected E2E baseline recurrenceRate <= 15, got ${report.on.recurrenceRate}`)
  assert.ok(report.knowledgeFixRate >= 80, `expected knowledgeFixRate >= 80, got ${report.knowledgeFixRate}`)
  assert.equal(report.regressionRate, 0)
  assert.deepEqual(report.counts, { offFailing: 20, fixedOn: 18, offPassing: 0, regressedOn: 0 })
})

test('eval-benchmarks: built-in project datasets are valid, secret-free, and have fix and guard tasks', () => {
  const manifestPath = path.join(repoRoot, 'benchmarks', 'projects', 'manifest.json')
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'))
  assert.equal(manifest.schema, 1)
  assert.ok(manifest.projects.length >= 2)
  const ids = new Set()
  for (const project of manifest.projects) {
    assert.ok(!ids.has(project.id))
    ids.add(project.id)
    const base = path.dirname(manifestPath)
    const tasksPath = path.join(base, project.tasks)
    const corpusPath = path.join(base, project.corpus)
    const queriesPath = path.join(base, project.queries)
    for (const file of [tasksPath, corpusPath, queriesPath]) {
      assert.ok(fs.existsSync(file), `missing ${file}`)
      assert.deepEqual(findSecrets(fs.readFileSync(file, 'utf8')), [], `secret in ${file}`)
    }
    const tasks = JSON.parse(fs.readFileSync(tasksPath, 'utf8'))
    assert.ok(tasks.length >= 4)
    assert.ok(tasks.some((task) => task.expectedRuleId), 'expected at least one fix task')
    assert.ok(tasks.some((task) => task.expectedRuleId === null), 'expected at least one regression guard task')
  }
})

function runRunAll(args) {
  return spawnSync(process.execPath, [path.join(repoRoot, 'benchmarks', 'run-all.mjs'), ...args], {
    cwd: repoRoot, encoding: 'utf8', timeout: 120000,
  })
}

test('run-all: schema 1 report includes sliced precision, fix/regression rates, and multiple projects', () => {
  const res = runRunAll(['--json'])
  assert.equal(res.status, 0, res.stderr)
  const report = JSON.parse(res.stdout)
  assert.equal(report.schema, 1)
  assert.equal(report.driver, 'mock')
  assert.ok(report.suites.recall.bySlice.lexical && report.suites.recall.bySlice.synonym &&
    report.suites.recall.bySlice.bilingual && report.suites.recall.bySlice.negative)
  assert.equal(report.suites.e2e.regressionRate, 0)
  assert.ok(report.suites.e2e.knowledgeFixRate >= 80)
  assert.ok(report.projects.length >= 2)
  assert.deepEqual([...new Set(report.projects.map((project) => project.stack.join(',')))].length, report.projects.length)
  for (const project of report.projects) {
    assert.equal(typeof project.recallPrecision, 'number')
    assert.ok(project.knowledgeFixRate >= 60, `${project.id} fix rate ${project.knowledgeFixRate}`)
    assert.equal(project.regressionRate, 0)
    assert.ok(project.falseRecallRate <= 20, `${project.id} false recall ${project.falseRecallRate}`)
    assert.ok(project.counts.offFailing > 0 && project.counts.fixedOn > 0)
  }
  assert.equal(report.baselineDiff, null)
})

test('run-all: --baseline computes deltas, alerts, markdown, and --fail-on-regression exit code', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'nebis-eval-baseline-'))
  try {
    const current = JSON.parse(runRunAll(['--json']).stdout)
    const previous = structuredClone(current)
    previous.generatedAt = '2026-12-01T00:00:00.000Z'
    previous.suites.recall.recallAt3 = current.suites.recall.recallAt3 + 5
    previous.suites.e2e.knowledgeFixRate = current.suites.e2e.knowledgeFixRate + 5
    previous.suites.e2e.regressionRate = 0
    previous.projects[0].knowledgeFixRate = current.projects[0].knowledgeFixRate + 5
    for (const project of previous.projects) project.regressionRate = 0
    const baselinePath = path.join(tmp, 'baseline.json')
    fs.writeFileSync(baselinePath, JSON.stringify(previous, null, 2))
    const outPath = path.join(tmp, 'report.json')
    const res = runRunAll(['--json', '--baseline', baselinePath, '--out', outPath, '--fail-on-regression'])
    assert.equal(res.status, 1, res.stderr)
    const report = JSON.parse(res.stdout)
    assert.equal(report.baselineDiff.baselineGeneratedAt, previous.generatedAt)
    assert.equal(report.baselineDiff.metrics['suites.recall.recallAt3'].deltaPp, -5)
    assert.ok(report.baselineDiff.alerts.some((alert) => alert.metric === 'suites.recall.recallAt3' && alert.reason === 'quality-drop'))
    assert.ok(report.baselineDiff.alerts.some((alert) => alert.metric === 'suites.e2e.knowledgeFixRate' && alert.reason === 'quality-drop'))
    assert.ok(fs.existsSync(outPath))
    assert.deepEqual(JSON.parse(fs.readFileSync(outPath, 'utf8')).schema, 1)
    const clean = runRunAll(['--json', '--baseline', baselinePath])
    assert.equal(clean.status, 0, clean.stderr)

    const regressed = structuredClone(current)
    regressed.baselineDiff = null
    regressed.suites.e2e.regressionRate = 5
    regressed.projects[0].regressionRate = 10
    const diff = baselineDiff(regressed, current)
    assert.ok(diff.alerts.some((alert) => alert.reason === 'regression-rate-nonzero'))
    assert.ok(diff.alerts.some((alert) => alert.reason === 'regression-rate-worse'))

    const markdown = runRunAll(['--markdown', '--baseline', baselinePath])
    assert.equal(markdown.status, 0, markdown.stderr)
    assert.match(markdown.stdout, /# nebis Offline Evaluation Report/)
    assert.match(markdown.stdout, /Baseline Diff/)
    assert.match(markdown.stdout, /backend-api/)

    const badBaseline = path.join(tmp, 'bad.json')
    fs.writeFileSync(badBaseline, JSON.stringify({ schema: 2 }))
    const bad = runRunAll(['--json', '--baseline', badBaseline])
    assert.equal(bad.status, 2)
    const badManifest = path.join(tmp, 'manifest.json')
    fs.writeFileSync(badManifest, JSON.stringify({ schema: 1, projects: [] }))
    assert.equal(runRunAll(['--json', '--projects', badManifest]).status, 2)
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('eval-e2e: external driver gets redacted task payload and seeded skills', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'nebis-eval-driver-'))
  try {
    const tasksPath = path.join(tmp, 'tasks.json')
    const scriptPath = path.join(tmp, 'driver.mjs')
    fs.writeFileSync(
      tasksPath,
      JSON.stringify([
        {
          id: 't-skill',
          title: 'Release checklist',
          prompt: 'release checklist before npm publish',
          expectedRuleId: 'skill:release-checklist',
          antiPattern: 'ZZZ_NEVER_MATCH',
          requiredPattern: '^ok$',
          mockOffOutput: 'bad',
          mockOnOutput: 'ok',
        },
      ]),
    )
    fs.writeFileSync(
      scriptPath,
      `import fs from 'node:fs'
const payload = JSON.parse(fs.readFileSync(0, 'utf8'))
const forbidden = ['expectedRuleId', 'antiPattern', 'requiredPattern', 'mockOffOutput', 'mockOnOutput']
for (const key of forbidden) {
  if (Object.hasOwn(payload.task, key)) {
    console.error('leaked task field: ' + key)
    process.exit(2)
  }
}
if (Object.keys(payload.task).sort().join(',') !== 'id,prompt,title') {
  console.error('unexpected task keys: ' + Object.keys(payload.task).join(','))
  process.exit(3)
}
if (payload.nebisEnabled && !payload.recalledIds.includes('skill:release-checklist')) {
  console.error('skill was not seeded or recalled: ' + payload.recalledIds.join(','))
  process.exit(4)
}
process.stdout.write(JSON.stringify({ output: 'ok', inputTokens: 1, outputTokens: 1 }))
`,
    )
    const driver = `${JSON.stringify(process.execPath)} ${JSON.stringify(scriptPath)}`
    const report = evaluateE2E({ tasksPath, runs: 1, driver, limit: 3 })
    assert.equal(report.tasks, 1)
    assert.equal(report.off.totalRuns, 1)
    assert.equal(report.on.totalRuns, 1)
    assert.equal(report.on.sampleRun1[0].hitExpected, true)
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})
