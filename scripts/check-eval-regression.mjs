#!/usr/bin/env node
/**
 * Offline evaluation regression gate for CI.
 *
 * Runs `benchmarks/run-all.mjs --json` and enforces the regression floors
 * defined in SPEC-12 §3.5 (corrections, recall/alias slices, E2E mock, and
 * multi-project datasets). When `--baseline <report.json>` is supplied, the
 * report is also diffed against that baseline with `--fail-on-regression`.
 *
 * Usage:
 *   node scripts/check-eval-regression.mjs [--baseline <report.json>]
 */

import { spawnSync } from 'node:child_process'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(__dirname, '..')
const RUN_ALL = path.join(ROOT, 'benchmarks', 'run-all.mjs')

// SPEC-12 §3.5 floors.
const FLOORS = {
  corrections: {
    precision: 95,
    recall: 90,
    f1: 92,
  },
  recall: {
    recallAt3: 60,
    lexicalRecallAt3: 95,
    lexicalPrecision: 60,
    falseRecallMax: 10,
  },
  recallAliases: {
    recallAt3: 95,
    synonymRecallAt3: 95,
    bilingualRecallAt3: 95,
    falseRecallMax: 10,
  },
  e2e: {
    expectedRuleRecallRate: 85,
    passRateOn: 85,
    recurrenceRateMax: 15,
    knowledgeFixRate: 80,
    regressionRate: 0,
  },
  project: {
    knowledgeFixRate: 60,
    regressionRate: 0,
    falseRecallMax: 20,
  },
}

function parseBaseline(argv) {
  let baseline = null
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--baseline') {
      const value = argv[i + 1]
      if (value === undefined || value.startsWith('--')) {
        process.stderr.write('nebis eval gate: --baseline needs a report path\n')
        process.exit(2)
      }
      baseline = path.resolve(value)
      i += 1
    } else if (arg.startsWith('--baseline=')) {
      baseline = path.resolve(arg.slice('--baseline='.length))
    } else {
      process.stderr.write(`nebis eval gate: unknown argument: ${arg}\n`)
      process.exit(2)
    }
  }
  return baseline
}

function main() {
  const baseline = parseBaseline(process.argv.slice(2))
  const args = [RUN_ALL, '--json']
  if (baseline) args.push('--baseline', baseline, '--fail-on-regression')
  const result = spawnSync(process.execPath, args, {
    cwd: ROOT,
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
  })
  if (result.error) throw result.error
  if (![0, 1].includes(result.status)) {
    process.stderr.write(result.stderr || result.stdout || `run-all exited ${result.status}\n`)
    process.exit(result.status || 1)
  }
  const report = JSON.parse(result.stdout)
  const failures = []
  if (result.status === 1) failures.push('benchmarks/run-all.mjs --fail-on-regression exited 1')
  const checkMin = (label, actual, min) => {
    if (typeof actual !== 'number' || !Number.isFinite(actual) || actual < min) {
      failures.push(`${label}: ${actual} < min ${min}`)
    }
  }
  const checkMax = (label, actual, max) => {
    if (typeof actual !== 'number' || !Number.isFinite(actual) || actual > max) {
      failures.push(`${label}: ${actual} > max ${max}`)
    }
  }
  const checkRange = (label, actual) => {
    if (typeof actual !== 'number' || !Number.isFinite(actual) || actual < 0 || actual > 100) {
      failures.push(`${label}: ${actual} is not a 0–100 number`)
    }
  }

  // 1. Corrections
  checkMin('corrections.precision', report.corrections?.precision, FLOORS.corrections.precision)
  checkMin('corrections.recall', report.corrections?.recall, FLOORS.corrections.recall)
  checkMin('corrections.f1', report.corrections?.f1, FLOORS.corrections.f1)

  // 2. Recall baseline + slices
  checkMin('recall.recallAt3', report.recall?.recallAt3, FLOORS.recall.recallAt3)
  checkMax('recall.falseRecallRate', report.recall?.falseRecallRate, FLOORS.recall.falseRecallMax)
  checkMin('recall.bySlice.lexical.recallAt3', report.recall?.bySlice?.lexical?.recallAt3, FLOORS.recall.lexicalRecallAt3)
  checkMin('recall.bySlice.lexical.precision', report.recall?.bySlice?.lexical?.precision, FLOORS.recall.lexicalPrecision)
  checkRange('recall.precision', report.recall?.precision)
  for (const slice of ['lexical', 'synonym', 'bilingual']) {
    checkRange(`recall.bySlice.${slice}.precision`, report.recall?.bySlice?.[slice]?.precision)
  }
  if (typeof report.recall?.bySlice?.negative?.falseRecallRate !== 'number') {
    failures.push('recall.bySlice.negative.falseRecallRate: expected a number')
  }

  // 3. Alias corpus lift
  checkMin('recallAliases.recallAt3', report.recallAliases?.recallAt3, FLOORS.recallAliases.recallAt3)
  checkMin(
    'recallAliases.bySlice.synonym.recallAt3',
    report.recallAliases?.bySlice?.synonym?.recallAt3,
    FLOORS.recallAliases.synonymRecallAt3,
  )
  checkMin(
    'recallAliases.bySlice.bilingual.recallAt3',
    report.recallAliases?.bySlice?.bilingual?.recallAt3,
    FLOORS.recallAliases.bilingualRecallAt3,
  )
  checkMax('recallAliases.falseRecallRate', report.recallAliases?.falseRecallRate, FLOORS.recallAliases.falseRecallMax)

  // 4. E2E mock
  checkMin(
    'e2e.on.expectedRuleRecallRate',
    report.e2e?.on?.expectedRuleRecallRate,
    FLOORS.e2e.expectedRuleRecallRate,
  )
  checkMin('e2e.on.passRate', report.e2e?.on?.passRate, FLOORS.e2e.passRateOn)
  checkMax('e2e.on.recurrenceRate', report.e2e?.on?.recurrenceRate, FLOORS.e2e.recurrenceRateMax)
  checkMin('e2e.knowledgeFixRate', report.e2e?.knowledgeFixRate, FLOORS.e2e.knowledgeFixRate)
  checkMax('e2e.regressionRate', report.e2e?.regressionRate, FLOORS.e2e.regressionRate)

  // 5. Projects (SPEC-12 requires at least two project benchmarks)
  if (!Array.isArray(report.projects) || report.projects.length < 2) {
    failures.push(`projects: expected at least 2 project benchmarks, got ${Array.isArray(report.projects) ? report.projects.length : 0}`)
  } else {
    for (const project of report.projects) {
      checkMin(`projects.${project.id}.knowledgeFixRate`, project.knowledgeFixRate, FLOORS.project.knowledgeFixRate)
      checkMax(`projects.${project.id}.regressionRate`, project.regressionRate, FLOORS.project.regressionRate)
      checkMax(`projects.${project.id}.falseRecallRate`, project.falseRecallRate, FLOORS.project.falseRecallMax)
    }
  }

  // 6. Baseline regression alerts when a baseline report is provided
  if (baseline) {
    const alerts = report.baselineDiff?.alerts
    if (!Array.isArray(alerts)) {
      failures.push('baselineDiff.alerts: missing alert list')
    } else {
      for (const alert of alerts) {
        failures.push(`baseline alert [${alert.reason}] ${alert.metric}: ${alert.baseline} -> ${alert.current}`)
      }
    }
  }

  if (failures.length > 0) {
    process.stderr.write(`nebis eval regression gate FAILED (${failures.length}):\n`)
    for (const failure of failures) process.stderr.write(`  - ${failure}\n`)
    process.exit(1)
  }

  process.stdout.write(
    `nebis eval regression gate PASS: recall R@3=${report.recall.recallAt3}% P=${report.recall.precision}% ` +
      `bilingual R@3=${report.recall.bySlice.bilingual.recallAt3}% FalseRecall=${report.recall.falseRecallRate}% ` +
      `FixRate=${report.e2e.knowledgeFixRate}% projects=${report.projects.map((p) => `${p.id}:${p.knowledgeFixRate}%`).join(',')}\n`,
  )
}

main()
