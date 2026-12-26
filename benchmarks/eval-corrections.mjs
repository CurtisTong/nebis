#!/usr/bin/env node
/**
 * Offline evaluation for correction detection (`looksLikeCorrection`,
 * `correctionCategory`, `isTemporaryCorrection` in the pure leaf module
 * `packages/cli/src/correction.mjs`).
 *
 * Usage:
 *   node benchmarks/eval-corrections.mjs [--dataset <path>] [--json] [--show-errors <n>]
 */

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import {
  correctionCategory,
  isStrictCorrection,
  isTemporaryCorrection,
  looksLikeCorrection,
} from '../packages/cli/src/correction.mjs'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const DEFAULT_DATASET = path.join(__dirname, 'corrections', 'dataset.jsonl')

function pct(num, den) {
  return den === 0 ? 0 : Number(((num / den) * 100).toFixed(2))
}

function f1(p, r) {
  return p + r === 0 ? 0 : Number(((2 * p * r) / (p + r)).toFixed(2))
}

export function loadCorrectionDataset(file = DEFAULT_DATASET) {
  const raw = fs.readFileSync(file, 'utf8')
  return raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line, index) => {
      const row = JSON.parse(line)
      if (typeof row.id !== 'string' || typeof row.text !== 'string' || typeof row.isCorrection !== 'boolean') {
        throw new Error(`invalid dataset row at line ${index + 1}`)
      }
      return row
    })
}

export function evaluateCorrections(rows) {
  let tp = 0
  let fp = 0
  let fn = 0
  let tn = 0
  let catTotal = 0
  let catCorrect = 0
  let candidateCaptured = 0
  let strictTp = 0
  let strictFp = 0
  let tempTp = 0
  let tempFp = 0
  let tempFn = 0
  const bySlice = new Map()
  const falsePositives = []
  const falseNegatives = []

  for (const row of rows) {
    const pred = looksLikeCorrection(row.text)
    const strictPred = isStrictCorrection(row.text)
    const predCat = pred ? correctionCategory(row.text) : null
    if (row.isCorrection && strictPred) strictTp += 1
    if (!row.isCorrection && strictPred) strictFp += 1
    if (row.isCorrection && pred && predCat === 'candidate') candidateCaptured += 1
    const predTemp = pred && isTemporaryCorrection(row.text)
    const isTempCorrection = Boolean(row.isCorrection && row.temporary)
    const slice = row.slice ?? 'default'
    if (!bySlice.has(slice)) {
      bySlice.set(slice, { total: 0, tp: 0, fp: 0, fn: 0, tn: 0 })
    }
    const bucket = bySlice.get(slice)
    bucket.total += 1

    if (row.isCorrection && pred) {
      tp += 1
      bucket.tp += 1
      if (row.category) {
        catTotal += 1
        if (predCat === row.category) catCorrect += 1
      }
    } else if (!row.isCorrection && pred) {
      fp += 1
      bucket.fp += 1
      falsePositives.push({ id: row.id, slice, predCat, text: row.text })
    } else if (row.isCorrection && !pred) {
      fn += 1
      bucket.fn += 1
      falseNegatives.push({ id: row.id, slice, expectedCat: row.category ?? null, text: row.text })
    } else {
      tn += 1
      bucket.tn += 1
    }

    if (isTempCorrection && predTemp) tempTp += 1
    else if (!isTempCorrection && predTemp) tempFp += 1
    else if (isTempCorrection && !predTemp) tempFn += 1
  }

  const precision = pct(tp, tp + fp)
  const recall = pct(tp, tp + fn)
  const accuracy = pct(tp + tn, rows.length)
  const tempPrecision = pct(tempTp, tempTp + tempFp)
  const tempRecall = pct(tempTp, tempTp + tempFn)

  const slices = Object.fromEntries(
    [...bySlice.entries()].map(([name, s]) => [
      name,
      {
        total: s.total,
        tp: s.tp,
        fp: s.fp,
        fn: s.fn,
        tn: s.tn,
        precision: pct(s.tp, s.tp + s.fp),
        recall: pct(s.tp, s.tp + s.fn),
        accuracy: pct(s.tp + s.tn, s.total),
      },
    ]),
  )

  return {
    total: rows.length,
    positives: tp + fn,
    negatives: tn + fp,
    confusion: { tp, fp, fn, tn },
    precision,
    recall,
    f1: f1(precision, recall),
    accuracy,
    categoryAccuracyOnTp: {
      correct: catCorrect,
      total: catTotal,
      rate: pct(catCorrect, catTotal),
    },
    layered: {
      strictTp,
      strictFp,
      strictPrecision: pct(strictTp, strictTp + strictFp),
      strictRecall: pct(strictTp, tp + fn),
      candidateCaptured,
    },
    temporary: {
      tp: tempTp,
      fp: tempFp,
      fn: tempFn,
      precision: tempPrecision,
      recall: tempRecall,
      f1: f1(tempPrecision, tempRecall),
    },
    slices,
    falsePositives,
    falseNegatives,
  }
}

function formatReport(report, showErrors = 10) {
  const lines = [
    `Correction Detection Baseline (${report.total} utterances: ${report.positives} pos / ${report.negatives} neg)`,
    `  Precision: ${report.precision}%   Recall: ${report.recall}%   F1: ${report.f1}%   Accuracy: ${report.accuracy}%`,
    `  Confusion: TP=${report.confusion.tp}  FP=${report.confusion.fp}  FN=${report.confusion.fn}  TN=${report.confusion.tn}`,
    `  Category accuracy (on TP): ${report.categoryAccuracyOnTp.rate}% (${report.categoryAccuracyOnTp.correct}/${report.categoryAccuracyOnTp.total})`,
    `  Layered capture: strict P=${report.layered.strictPrecision}% R=${report.layered.strictRecall}% (TP=${report.layered.strictTp}) + candidate captured=${report.layered.candidateCaptured}`,
    `  Temporary flag (on detected corrections): P=${report.temporary.precision}%  R=${report.temporary.recall}%  F1=${report.temporary.f1}%`,
    '',
    'By slice:',
  ]
  for (const [name, s] of Object.entries(report.slices)) {
    lines.push(
      `  ${name.padEnd(20)} n=${String(s.total).padStart(3)}  TP=${String(s.tp).padStart(2)} FP=${String(s.fp).padStart(2)} FN=${String(s.fn).padStart(2)} TN=${String(s.tn).padStart(2)}  P=${String(s.precision).padStart(6)}%  R=${String(s.recall).padStart(6)}%`,
    )
  }
  if (showErrors > 0) {
    if (report.falsePositives.length > 0) {
      lines.push('', `Top false positives (${report.falsePositives.length} total):`)
      for (const item of report.falsePositives.slice(0, showErrors)) {
        lines.push(`  [${item.id}/${item.slice}] (${item.predCat}) ${item.text}`)
      }
    }
    if (report.falseNegatives.length > 0) {
      lines.push('', `Top false negatives (${report.falseNegatives.length} total):`)
      for (const item of report.falseNegatives.slice(0, showErrors)) {
        lines.push(`  [${item.id}/${item.slice}] (expected=${item.expectedCat}) ${item.text}`)
      }
    }
  }
  return lines.join('\n')
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2)
  const json = args.includes('--json')
  const dsIndex = args.indexOf('--dataset')
  const datasetPath = dsIndex >= 0 && args[dsIndex + 1] ? path.resolve(args[dsIndex + 1]) : DEFAULT_DATASET
  const errIndex = args.indexOf('--show-errors')
  const showErrors = errIndex >= 0 && args[errIndex + 1] ? Number(args[errIndex + 1]) : 10

  const rows = loadCorrectionDataset(datasetPath)
  const report = evaluateCorrections(rows)
  if (json) console.log(JSON.stringify(report, null, 2))
  else console.log(formatReport(report, showErrors))
}
