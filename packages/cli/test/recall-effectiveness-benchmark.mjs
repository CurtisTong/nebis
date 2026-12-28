/**
 * Recall Effectiveness Benchmark gate tests.
 *
 * Verifies the expanded recall effectiveness suite (nDCG@3, distractor
 * suppression rate on `forbidden` pairs, path-scoped & notWhen slices,
 * latency percentiles, and quality regression floors).
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import { evaluateRecall, loadRecallBenchmark } from '../../../benchmarks/eval-recall.mjs'
import { EVAL_FLOORS } from '../../../benchmarks/gates.mjs'
import { findSecrets } from '../src/secrets.mjs'

const repoRoot = path.resolve(fileURLToPath(new URL('../../../', import.meta.url)))
const floors = EVAL_FLOORS.recallEffectiveness
const CORPUS = path.join(repoRoot, 'benchmarks', 'recall', 'corpus-effectiveness.json')
const QUERIES = path.join(repoRoot, 'benchmarks', 'recall', 'queries-effectiveness.jsonl')

test('Recall Effectiveness Benchmark meets nDCG, Recall@3, false-recall, and distractor suppression floors', () => {
  assert.deepEqual(findSecrets(fs.readFileSync(CORPUS, 'utf8')), [], 'secret found in effectiveness corpus')
  assert.deepEqual(findSecrets(fs.readFileSync(QUERIES, 'utf8')), [], 'secret found in effectiveness queries')
  const { corpus, queries } = loadRecallBenchmark({ corpusPath: CORPUS, queriesPath: QUERIES })
  assert.deepEqual(findSecrets(JSON.stringify(corpus)), [], 'secret found in parsed effectiveness corpus')
  assert.deepEqual(findSecrets(JSON.stringify(queries)), [], 'secret found in parsed effectiveness queries')
  assert.ok(corpus.memory.length >= 16, 'expected >= 16 memory rules in effectiveness corpus')
  assert.ok(corpus.skills.length >= 4, 'expected >= 4 skills in effectiveness corpus')
  assert.ok(queries.length >= 36, 'expected >= 36 queries in effectiveness benchmark')

  const report = evaluateRecall({ corpus, queries, limit: 3 })

  assert.ok(report.recallAt1 >= floors.recallAt1, `Recall@1 regressed: ${report.recallAt1}%`)
  assert.ok(report.recallAt3 >= floors.recallAt3, `Recall@3 regressed: ${report.recallAt3}%`)
  assert.ok(report.ndcgAt3 >= floors.ndcgAt3, `nDCG@3 regressed: ${report.ndcgAt3}`)
  assert.ok(report.mrr >= floors.mrr, `MRR regressed: ${report.mrr}`)
  assert.ok(report.precision >= floors.precision, `Precision regressed: ${report.precision}%`)
  assert.ok(report.falseRecallRate <= floors.falseRecallMax, `False-Recall Rate regressed: ${report.falseRecallRate}%`)
  assert.ok(report.forbiddenQueries >= 10, `expected >= 10 distractor-guarded queries, got ${report.forbiddenQueries}`)
  assert.ok(
    report.distractorSuppressionRate >= floors.distractorSuppressionRate,
    `Distractor Suppression Rate regressed: ${report.distractorSuppressionRate}%`,
  )
  assert.equal(typeof report.latencyMs?.p50, 'number')
  assert.equal(typeof report.latencyMs?.p95, 'number')
  assert.ok(report.latencyMs.p95 > 0)

  // Every required effectiveness slice must be populated.
  for (const slice of ['lexical', 'synonym', 'bilingual', 'path_scoped', 'not_when_guard', 'negative']) {
    assert.ok(report.slices[slice], `missing slice ${slice}`)
  }
  assert.ok(
    report.slices.path_scoped.recallAt3 >= floors.pathScopedRecallAt3,
    `path_scoped R@3 too low: ${report.slices.path_scoped.recallAt3}`,
  )
  assert.ok(
    report.slices.not_when_guard.recallAt3 >= floors.notWhenGuardRecallAt3,
    `not_when_guard R@3 too low: ${report.slices.not_when_guard.recallAt3}`,
  )
})
