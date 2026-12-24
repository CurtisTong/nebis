#!/usr/bin/env node
/**
 * Run all offline Step 2 benchmarks (correction detection, recall, and E2E mock baseline).
 *
 * Usage:
 *   node benchmarks/run-all.mjs [--json] [--out <file>]
 */

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { evaluateCorrections, loadCorrectionDataset } from './eval-corrections.mjs'
import { evaluateE2E } from './eval-e2e.mjs'
import { evaluateRecall, loadRecallBenchmark } from './eval-recall.mjs'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const ALIAS_CORPUS = path.join(__dirname, 'recall', 'corpus-aliases.json')

const args = process.argv.slice(2)
const json = args.includes('--json')
const outIdx = args.indexOf('--out')
const outFile = outIdx >= 0 && args[outIdx + 1] ? path.resolve(args[outIdx + 1]) : null

const corrections = evaluateCorrections(loadCorrectionDataset())
const recall = evaluateRecall({ ...loadRecallBenchmark(), limit: 3 })
const recallAliases = evaluateRecall({ ...loadRecallBenchmark({ corpusPath: ALIAS_CORPUS }), limit: 3 })
const e2e = evaluateE2E({ runs: 3, driver: 'mock', limit: 3 })

const summary = {
  generatedAt: new Date().toISOString(),
  corrections: {
    total: corrections.total,
    precision: corrections.precision,
    recall: corrections.recall,
    f1: corrections.f1,
    accuracy: corrections.accuracy,
    categoryAccuracyOnTp: corrections.categoryAccuracyOnTp.rate,
    layered: corrections.layered,
    temporaryF1: corrections.temporary.f1,
    slices: corrections.slices,
  },
  recall: {
    corpus: 'corpus.json',
    totalQueries: recall.totalQueries,
    recallAt1: recall.recallAt1,
    recallAt3: recall.recallAt3,
    mrr: recall.mrr,
    precisionAtReturned: recall.precisionAtReturned,
    avgReturnedOnPos: recall.avgReturnedOnPos,
    falseRecallRate: recall.falseRecallRate,
    avgRecalledEstTokens: recall.avgRecalledEstTokens,
    slices: recall.slices,
  },
  recallAliases: {
    corpus: 'corpus-aliases.json',
    totalQueries: recallAliases.totalQueries,
    recallAt1: recallAliases.recallAt1,
    recallAt3: recallAliases.recallAt3,
    mrr: recallAliases.mrr,
    precisionAtReturned: recallAliases.precisionAtReturned,
    avgReturnedOnPos: recallAliases.avgReturnedOnPos,
    falseRecallRate: recallAliases.falseRecallRate,
    avgRecalledEstTokens: recallAliases.avgRecalledEstTokens,
    slices: recallAliases.slices,
  },
  e2e: {
    corpus: 'corpus.json',
    driver: e2e.driver,
    tasks: e2e.tasks,
    runsPerTask: e2e.runsPerTask,
    off: { passRate: e2e.off.passRate, recurrenceRate: e2e.off.recurrenceRate, avgTotalTokens: e2e.off.avgTotalTokens },
    on: {
      passRate: e2e.on.passRate,
      recurrenceRate: e2e.on.recurrenceRate,
      avgTotalTokens: e2e.on.avgTotalTokens,
      avgRecalledTokens: e2e.on.avgRecalledTokens,
      expectedRuleRecallRate: e2e.on.expectedRuleRecallRate,
      irrelevantHitRate: e2e.on.irrelevantHitRate,
    },
    delta: e2e.delta,
  },
}

if (outFile) {
  fs.mkdirSync(path.dirname(outFile), { recursive: true })
  fs.writeFileSync(outFile, `${JSON.stringify(summary, null, 2)}\n`)
}

if (json) {
  console.log(JSON.stringify(summary, null, 2))
} else {
  console.log('=== nebis Offline Evaluation Summary ===\n')
  console.log(
    `1. Corrections (${corrections.total}): P=${corrections.precision}%  R=${corrections.recall}%  F1=${corrections.f1}%  CatAcc=${corrections.categoryAccuracyOnTp.rate}%  TempF1=${corrections.temporary.f1}%`,
  )
  console.log(
    `   - layered strict P=${corrections.layered.strictPrecision}% R=${corrections.layered.strictRecall}% (TP=${corrections.layered.strictTp}, FP=${corrections.layered.strictFp})  candidateCaptured=${corrections.layered.candidateCaptured}`,
  )
  console.log(
    `2. Recall baseline [corpus.json] (${recall.totalQueries}): R@1=${recall.recallAt1}%  R@3=${recall.recallAt3}%  MRR=${recall.mrr}  FalseRecall=${recall.falseRecallRate}%  AvgTokens=${recall.avgRecalledEstTokens}`,
  )
  console.log(
    `   - lexical R@3=${recall.slices.lexical.recallAt3}%  synonym R@3=${recall.slices.synonym.recallAt3}%  bilingual R@3=${recall.slices.bilingual.recallAt3}%  negative FalseRecall=${recall.slices.negative.falseRecallRate}%`,
  )
  console.log(
    `   + alias lift [corpus-aliases.json]: R@1=${recallAliases.recallAt1}%  R@3=${recallAliases.recallAt3}%  MRR=${recallAliases.mrr}  FalseRecall=${recallAliases.falseRecallRate}%  AvgTokens=${recallAliases.avgRecalledEstTokens}`,
  )
  console.log(
    `   - lexical R@3=${recallAliases.slices.lexical.recallAt3}%  synonym R@3=${recallAliases.slices.synonym.recallAt3}%  bilingual R@3=${recallAliases.slices.bilingual.recallAt3}%  negative FalseRecall=${recallAliases.slices.negative.falseRecallRate}%`,
  )
  console.log(
    `3. E2E mock [corpus.json] (${e2e.tasks}x${e2e.runsPerTask}): Recurrence ${e2e.off.recurrenceRate}% -> ${e2e.on.recurrenceRate}% (${e2e.delta.recurrenceRatePp}pp)  Pass ${e2e.off.passRate}% -> ${e2e.on.passRate}%  RuleRecall=${e2e.on.expectedRuleRecallRate}%  TokenOverhead +${e2e.delta.avgTokenOverhead}/run`,
  )
}
