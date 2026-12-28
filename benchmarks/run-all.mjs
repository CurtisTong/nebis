#!/usr/bin/env node
/**
 * Run all offline Step 2/3 benchmarks (correction detection, recall, and E2E mock baseline).
 *
 * Usage:
 *   node benchmarks/run-all.mjs [--json] [--markdown] [--out <file>]
 *     [--projects <manifest.json>] [--baseline <report.json>] [--fail-on-regression]
 *
 * Produces a unified `schema: 1` report with Recall Precision by slice,
 * Knowledge Fix Rate, Regression Rate, multi-project comparison and optional
 * baseline deltas/alerts. Keeps the legacy top-level summary fields.
 */

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { evaluateCorrections, loadCorrectionDataset } from './eval-corrections.mjs'
import { evaluateE2E } from './eval-e2e.mjs'
import { evaluateRecall, loadRecallBenchmark, validateCorpus } from './eval-recall.mjs'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const ALIAS_CORPUS = path.join(__dirname, 'recall', 'corpus-aliases.json')
const EFFECTIVENESS_CORPUS = path.join(__dirname, 'recall', 'corpus-effectiveness.json')
const EFFECTIVENESS_QUERIES = path.join(__dirname, 'recall', 'queries-effectiveness.jsonl')
const DEFAULT_PROJECTS = path.join(__dirname, 'projects', 'manifest.json')
const PROJECT_ID = /^[a-z0-9][a-z0-9-]{0,63}$/
const STACK_SLUG = /^[a-z0-9][a-z0-9._-]{0,31}$/

function parseArgs(argv) {
  const options = { json: false, markdown: false, out: null, projects: DEFAULT_PROJECTS, baseline: null, failOnRegression: false }
  const take = (index, flag) => {
    const value = argv[index + 1]
    if (value === undefined || value.startsWith('--')) fail(`${flag} needs a value`)
    return value
  }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--json') options.json = true
    else if (arg === '--markdown') options.markdown = true
    else if (arg === '--fail-on-regression') options.failOnRegression = true
    else if (arg === '--out') { options.out = path.resolve(take(i, arg)); i += 1 }
    else if (arg === '--projects') { options.projects = path.resolve(take(i, arg)); i += 1 }
    else if (arg === '--baseline') { options.baseline = path.resolve(take(i, arg)); i += 1 }
    else fail(`unknown argument: ${arg}`)
  }
  return options
}

let jsonMode = false
function fail(message, code = 2) {
  process.stderr.write(`nebis-bench: ${String(message).replace(/\s+/g, ' ').trim()}\n`)
  if (jsonMode) process.stdout.write(`${JSON.stringify({ error: String(message), code }, null, 2)}\n`)
  process.exit(code)
}

function readJsonFile(file, label) {
  let stat
  try { stat = fs.lstatSync(file) } catch { fail(`${label} not found: ${file}`) }
  if (!stat.isFile()) fail(`${label} must be a regular file: ${file}`)
  try { return JSON.parse(fs.readFileSync(file, 'utf8')) } catch { fail(`${label} is not valid JSON: ${file}`) }
}

function readQueries(file) {
  let stat
  try { stat = fs.lstatSync(file) } catch { fail(`queries file not found: ${file}`) }
  if (!stat.isFile()) fail(`queries file must be a regular file: ${file}`)
  const rows = []
  const seen = new Set()
  for (const [index, line] of fs.readFileSync(file, 'utf8').split(/\r?\n/).entries()) {
    const trimmed = line.trim()
    if (!trimmed) continue
    let row
    try { row = JSON.parse(trimmed) } catch { fail(`invalid query JSON at ${file}:${index + 1}`) }
    if (!row || typeof row !== 'object' || Array.isArray(row) || typeof row.id !== 'string' || !row.id.trim() ||
        typeof row.query !== 'string' || !row.query.trim() || !Array.isArray(row.expected) ||
        !row.expected.every((item) => typeof item === 'string')) fail(`invalid query row at ${file}:${index + 1}`)
    if (seen.has(row.id)) fail(`duplicate query id ${row.id} in ${file}`)
    seen.add(row.id)
    rows.push(row)
  }
  if (!rows.length) fail(`queries file has no rows: ${file}`)
  return rows
}

export function loadProjects(manifestPath) {
  const raw = readJsonFile(manifestPath, 'projects manifest')
  if (!raw || typeof raw !== 'object' || Array.isArray(raw) || raw.schema !== 1 || !Array.isArray(raw.projects) || raw.projects.length === 0) {
    fail('projects manifest must be an object with schema: 1 and a non-empty projects[] array')
  }
  const base = path.dirname(manifestPath)
  const seen = new Set()
  const projects = raw.projects.map((project, index) => {
    if (!project || typeof project !== 'object' || Array.isArray(project)) fail(`projects[${index}] must be an object`)
    if (typeof project.id !== 'string' || !PROJECT_ID.test(project.id)) fail(`projects[${index}].id is invalid`)
    if (seen.has(project.id)) fail(`duplicate project id: ${project.id}`)
    seen.add(project.id)
    if (!Array.isArray(project.stack) || project.stack.length === 0 || project.stack.length > 8 ||
        !project.stack.every((tag) => typeof tag === 'string' && STACK_SLUG.test(tag))) {
      fail(`project ${project.id} stack must be 1-8 lowercase slugs`)
    }
    if (typeof project.tasks !== 'string' || typeof project.corpus !== 'string' || typeof project.queries !== 'string') {
      fail(`project ${project.id} must name tasks, corpus and queries files`)
    }
    const tasksPath = path.resolve(base, project.tasks)
    const corpusPath = path.resolve(base, project.corpus)
    const queriesPath = path.resolve(base, project.queries)
    const tasks = readJsonFile(tasksPath, `${project.id} tasks`)
    if (!Array.isArray(tasks) || tasks.length === 0) fail(`project ${project.id} tasks must be a non-empty array`)
    const taskIds = new Set()
    for (const [taskIndex, task] of tasks.entries()) {
      if (!task || typeof task !== 'object' || typeof task.id !== 'string' || typeof task.prompt !== 'string' ||
          typeof task.antiPattern !== 'string' || typeof task.requiredPattern !== 'string') {
        fail(`project ${project.id} tasks[${taskIndex}] is invalid`)
      }
      if (!task.id.trim()) fail(`project ${project.id} tasks[${taskIndex}].id must be a non-empty string`)
      if (taskIds.has(task.id)) fail(`project ${project.id} has duplicate task id: ${task.id}`)
      taskIds.add(task.id)
      for (const field of ['antiPattern', 'requiredPattern']) {
        try { new RegExp(task[field], 'i') } catch { fail(`project ${project.id} tasks[${taskIndex}].${field} is not a valid regex`) }
      }
      if (typeof task.mockOffOutput !== 'string' || typeof task.mockOnOutput !== 'string') {
        fail(`project ${project.id} tasks[${taskIndex}] must define mockOffOutput and mockOnOutput`)
      }
    }
    const corpus = readJsonFile(corpusPath, `${project.id} corpus`)
    try { validateCorpus(corpus, `project ${project.id} corpus`) } catch (error) { fail(String(error.message)) }
    const queries = readQueries(queriesPath)
    return { id: project.id, stack: [...project.stack], tasksPath, corpusPath, queriesPath, tasks, corpus, queries }
  })
  return projects
}

function projectMetrics(project) {
  const recall = evaluateRecall({ corpus: project.corpus, queries: project.queries, limit: 3 })
  const e2e = evaluateE2E({ tasksPath: project.tasksPath, corpusPath: project.corpusPath, runs: 3, driver: 'mock', limit: 3 })
  return {
    id: project.id,
    stack: project.stack,
    tasks: e2e.tasks,
    runsPerTask: e2e.runsPerTask,
    queries: recall.totalQueries,
    recallPrecision: recall.precision,
    falseRecallRate: recall.falseRecallRate,
    knowledgeFixRate: e2e.knowledgeFixRate,
    regressionRate: e2e.regressionRate,
    passRateOff: e2e.off.passRate,
    passRateOn: e2e.on.passRate,
    counts: e2e.counts,
    knowledgeTracking: e2e.knowledgeTracking,
  }
}

function num(value) {
  return typeof value === 'number' && Number.isFinite(value)
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function projectIds(report) {
  if (!Array.isArray(report?.projects)) return []
  return report.projects.map((project) => project?.id).filter((id) => typeof id === 'string')
}

function validateBaselineShape(baseline) {
  if (!isPlainObject(baseline) || baseline.schema !== 1) fail('baseline report must be schema: 1 JSON')
  if (baseline.suites !== undefined && !isPlainObject(baseline.suites)) fail('baseline report suites must be an object')
  if (baseline.projects !== undefined) {
    if (!Array.isArray(baseline.projects)) fail('baseline report projects must be an array')
    const ids = new Set()
    for (const [index, project] of baseline.projects.entries()) {
      if (!isPlainObject(project) || typeof project.id !== 'string' || !PROJECT_ID.test(project.id)) {
        fail(`baseline report projects[${index}] must be an object with a valid string id`)
      }
      if (ids.has(project.id)) fail(`baseline report has duplicate project id: ${project.id}`)
      ids.add(project.id)
    }
  }
}

function metricValue(report, metric) {
  const parts = metric.split('.')
  if (parts[0] === 'suites') {
    let cursor = report.suites
    for (const part of parts.slice(1)) cursor = cursor?.[part]
    return cursor
  }
  if (parts[0] === 'projects' && parts.length === 3) {
    if (!Array.isArray(report?.projects)) return undefined
    return report.projects.find((project) => project?.id === parts[1])?.[parts[2]]
  }
  return undefined
}

function availableMetrics(...reports) {
  const keys = [
    'suites.recall.recallAt3',
    'suites.recall.precision',
    'suites.recall.falseRecallRate',
    'suites.recallEffectiveness.recallAt3',
    'suites.recallEffectiveness.precision',
    'suites.recallEffectiveness.falseRecallRate',
    'suites.recallEffectiveness.distractorSuppressionRate',
    'suites.e2e.knowledgeFixRate',
    'suites.e2e.regressionRate',
    'suites.e2e.passRateOn',
  ]
  const ids = new Set()
  for (const report of reports) {
    for (const id of projectIds(report)) ids.add(id)
  }
  for (const id of ids) {
    for (const field of ['recallPrecision', 'falseRecallRate', 'knowledgeFixRate', 'regressionRate']) {
      keys.push(`projects.${id}.${field}`)
    }
  }
  return keys
}

const QUALITY_METRICS = new Set([
  'suites.recall.recallAt3',
  'suites.recall.precision',
  'suites.recallEffectiveness.recallAt3',
  'suites.recallEffectiveness.precision',
  'suites.recallEffectiveness.distractorSuppressionRate',
  'suites.e2e.knowledgeFixRate',
  'suites.e2e.passRateOn',
])

export function baselineDiff(current, baseline) {
  validateBaselineShape(baseline)
  const metrics = {}
  const missing = []
  const alerts = []
  const keys = availableMetrics(current, baseline)
  const currentProjects = new Set(projectIds(current))
  const baselineProjects = new Set(projectIds(baseline))
  const alertedMissingProjects = new Set()
  for (const key of keys) {
    const b = metricValue(baseline, key)
    const c = metricValue(current, key)
    const projectId = key.startsWith('projects.') ? key.split('.')[1] : null
    const scope = projectId ?? 'global'
    const isRegression = key.endsWith('.regressionRate') || key === 'suites.e2e.regressionRate'
    if (projectId && baselineProjects.has(projectId) && !currentProjects.has(projectId)) {
      missing.push(key)
      if (!alertedMissingProjects.has(projectId)) {
        alertedMissingProjects.add(projectId)
        alerts.push({
          metric: `projects.${projectId}`,
          scope: projectId,
          baseline: null,
          current: null,
          deltaPp: null,
          reason: 'baseline-project-missing',
        })
      }
      continue
    }
    if (!num(b) || !num(c)) {
      missing.push(key)
      if (isRegression && num(c) && c > 0) {
        alerts.push({ metric: key, scope, baseline: null, current: c, deltaPp: null, reason: 'regression-rate-nonzero' })
      }
      continue
    }
    const deltaPp = Number((c - b).toFixed(2))
    metrics[key] = { baseline: b, current: c, deltaPp }
    if (isRegression) {
      if (c > 0) alerts.push({ metric: key, scope, baseline: b, current: c, deltaPp, reason: 'regression-rate-nonzero' })
      if (deltaPp > 0) alerts.push({ metric: key, scope, baseline: b, current: c, deltaPp, reason: 'regression-rate-worse' })
    } else if (key.endsWith('.falseRecallRate') || key === 'suites.recall.falseRecallRate') {
      if (deltaPp > 2) alerts.push({ metric: key, scope, baseline: b, current: c, deltaPp, reason: 'false-recall-worse' })
    } else if (QUALITY_METRICS.has(key) || key.endsWith('.recallPrecision') || key.endsWith('.knowledgeFixRate')) {
      if (deltaPp < -2) alerts.push({ metric: key, scope, baseline: b, current: c, deltaPp, reason: 'quality-drop' })
    }
  }
  if (Object.keys(metrics).length === 0) {
    fail('baseline report has no comparable numeric metrics')
  }
  const knowledgeRegressions = []
  const baseTracking = Array.isArray(baseline?.suites?.e2e?.knowledgeTracking) ? baseline.suites.e2e.knowledgeTracking : []
  const currTracking = Array.isArray(current?.suites?.e2e?.knowledgeTracking) ? current.suites.e2e.knowledgeTracking : []
  if (baseTracking.length > 0 && currTracking.length > 0) {
    const baseById = new Map(baseTracking.map((row) => [row.id, row]))
    for (const row of currTracking) {
      const prev = baseById.get(row.id)
      if (!prev) continue
      const fixDelta = num(row.fixSuccessRate) && num(prev.fixSuccessRate) ? Number((row.fixSuccessRate - prev.fixSuccessRate).toFixed(2)) : null
      const regDelta = num(row.regressionRate) && num(prev.regressionRate) ? Number((row.regressionRate - prev.regressionRate).toFixed(2)) : null
      if ((fixDelta !== null && fixDelta < -5) || (regDelta !== null && regDelta > 0)) {
        const entry = {
          id: row.id,
          baselineFixSuccessRate: prev.fixSuccessRate,
          currentFixSuccessRate: row.fixSuccessRate,
          fixDeltaPp: fixDelta,
          baselineRegressionRate: prev.regressionRate,
          currentRegressionRate: row.regressionRate,
          regressionDeltaPp: regDelta,
        }
        knowledgeRegressions.push(entry)
        alerts.push({
          metric: `knowledge.${row.id}`,
          scope: 'knowledge',
          baseline: prev.fixSuccessRate,
          current: row.fixSuccessRate,
          deltaPp: fixDelta,
          reason: regDelta !== null && regDelta > 0 ? 'knowledge-regression-rate-worse' : 'knowledge-fix-rate-drop',
        })
      }
    }
  }
  return {
    baselineGeneratedAt: typeof baseline.generatedAt === 'string' ? baseline.generatedAt : null,
    baselineDriver: typeof baseline.driver === 'string' ? baseline.driver : null,
    metrics,
    missing,
    alerts,
    ...(knowledgeRegressions.length > 0 ? { knowledgeRegressions } : {}),
  }
}

export function buildReport(options = {}) {
  const projectInputs = loadProjects(options.projects ?? DEFAULT_PROJECTS)
  let baseline = null
  if (options.baseline) {
    baseline = readJsonFile(options.baseline, 'baseline report')
    validateBaselineShape(baseline)
    if (!availableMetrics({ projects: projectInputs }).some((key) => num(metricValue(baseline, key)))) {
      fail('baseline report has no comparable numeric metrics')
    }
  }
  const corrections = evaluateCorrections(loadCorrectionDataset())
  const recall = evaluateRecall({ ...loadRecallBenchmark(), limit: 3 })
  const recallAliases = evaluateRecall({ ...loadRecallBenchmark({ corpusPath: ALIAS_CORPUS }), limit: 3 })
  const recallEffectiveness = evaluateRecall({
    ...loadRecallBenchmark({ corpusPath: EFFECTIVENESS_CORPUS, queriesPath: EFFECTIVENESS_QUERIES }),
    limit: 3,
  })
  const e2e = evaluateE2E({ runs: 3, driver: 'mock', limit: 3 })
  const projects = projectInputs.map(projectMetrics)

  const correctionsSummary = {
    total: corrections.total,
    precision: corrections.precision,
    recall: corrections.recall,
    f1: corrections.f1,
    accuracy: corrections.accuracy,
    categoryAccuracyOnTp: corrections.categoryAccuracyOnTp.rate,
    layered: corrections.layered,
    temporaryF1: corrections.temporary.f1,
    slices: corrections.slices,
  }
  const recallSummary = {
    corpus: 'corpus.json',
    totalQueries: recall.totalQueries,
    recallAt1: recall.recallAt1,
    recallAt3: recall.recallAt3,
    hitRateAt1: recall.hitRateAt1,
    hitRateAt3: recall.hitRateAt3,
    mrr: recall.mrr,
    precision: recall.precision,
    precisionAtReturned: recall.precisionAtReturned,
    avgReturnedOnPos: recall.avgReturnedOnPos,
    falseRecallRate: recall.falseRecallRate,
    avgRecalledEstTokens: recall.avgRecalledEstTokens,
    slices: recall.slices,
    bySlice: recall.slices,
  }
  const recallAliasSummary = {
    corpus: 'corpus-aliases.json',
    totalQueries: recallAliases.totalQueries,
    recallAt1: recallAliases.recallAt1,
    recallAt3: recallAliases.recallAt3,
    mrr: recallAliases.mrr,
    precision: recallAliases.precision,
    precisionAtReturned: recallAliases.precisionAtReturned,
    avgReturnedOnPos: recallAliases.avgReturnedOnPos,
    falseRecallRate: recallAliases.falseRecallRate,
    avgRecalledEstTokens: recallAliases.avgRecalledEstTokens,
    slices: recallAliases.slices,
    bySlice: recallAliases.slices,
  }
  const recallEffectivenessSummary = {
    corpus: 'corpus-effectiveness.json',
    queries: 'queries-effectiveness.jsonl',
    totalQueries: recallEffectiveness.totalQueries,
    recallAt1: recallEffectiveness.recallAt1,
    recallAt3: recallEffectiveness.recallAt3,
    mrr: recallEffectiveness.mrr,
    ndcgAt3: recallEffectiveness.ndcgAt3,
    precision: recallEffectiveness.precision,
    precisionAtReturned: recallEffectiveness.precisionAtReturned,
    avgReturnedOnPos: recallEffectiveness.avgReturnedOnPos,
    falseRecallRate: recallEffectiveness.falseRecallRate,
    distractorSuppressionRate: recallEffectiveness.distractorSuppressionRate,
    avgRecalledEstTokens: recallEffectiveness.avgRecalledEstTokens,
    slices: recallEffectiveness.slices,
    bySlice: recallEffectiveness.slices,
  }
  const e2eSummary = {
    corpus: 'corpus.json',
    driver: e2e.driver,
    causalValidity: e2e.causalValidity ?? 'mock-non-causal',
    verification: e2e.verification,
    tasks: e2e.tasks,
    runsPerTask: e2e.runsPerTask,
    knowledgeFixRate: e2e.knowledgeFixRate,
    regressionRate: e2e.regressionRate,
    passRateOff: e2e.off.passRate,
    passRateOn: e2e.on.passRate,
    counts: e2e.counts,
    knowledgeTracking: e2e.knowledgeTracking,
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
  }

  const report = {
    schema: 1,
    generatedAt: new Date().toISOString(),
    driver: 'mock',
    verification: e2e.verification,
    suites: {
      corrections: correctionsSummary,
      recall: {
        corpus: 'corpus.json',
        totalQueries: recall.totalQueries,
        recallAt1: recall.recallAt1,
        recallAt3: recall.recallAt3,
        hitRateAt1: recall.hitRateAt1,
        hitRateAt3: recall.hitRateAt3,
        mrr: recall.mrr,
        ndcgAt3: recall.ndcgAt3,
        precision: recall.precision,
        falseRecallRate: recall.falseRecallRate,
        latencyMs: recall.latencyMs,
        bySlice: recall.slices,
      },
      recallAliases: {
        corpus: 'corpus-aliases.json',
        totalQueries: recallAliases.totalQueries,
        recallAt1: recallAliases.recallAt1,
        recallAt3: recallAliases.recallAt3,
        mrr: recallAliases.mrr,
        ndcgAt3: recallAliases.ndcgAt3,
        precision: recallAliases.precision,
        falseRecallRate: recallAliases.falseRecallRate,
        bySlice: recallAliases.slices,
      },
      recallEffectiveness: {
        corpus: 'corpus-effectiveness.json',
        queries: 'queries-effectiveness.jsonl',
        totalQueries: recallEffectiveness.totalQueries,
        recallAt1: recallEffectiveness.recallAt1,
        recallAt3: recallEffectiveness.recallAt3,
        mrr: recallEffectiveness.mrr,
        ndcgAt3: recallEffectiveness.ndcgAt3,
        precision: recallEffectiveness.precision,
        falseRecallRate: recallEffectiveness.falseRecallRate,
        distractorSuppressionRate: recallEffectiveness.distractorSuppressionRate,
        avgRecalledEstTokens: recallEffectiveness.avgRecalledEstTokens,
        latencyMs: recallEffectiveness.latencyMs,
        bySlice: recallEffectiveness.slices,
      },
      e2e: {
        knowledgeTracking: e2e.knowledgeTracking,
        abAttribution: e2e.abAttribution,
        driver: e2e.driver,
        causalValidity: e2e.causalValidity ?? 'mock-non-causal',
        verification: e2e.verification,
        knowledgeFixRate: e2e.knowledgeFixRate,
        regressionRate: e2e.regressionRate,
        passRateOff: e2e.off.passRate,
        passRateOn: e2e.on.passRate,
        counts: e2e.counts,
      },
    },
    projects,
    baselineDiff: null,
    // Legacy top-level mirrors kept for existing scripts.
    corrections: correctionsSummary,
    recall: recallSummary,
    recallAliases: recallAliasSummary,
    recallEffectiveness: recallEffectivenessSummary,
    e2e: e2eSummary,
  }
  if (baseline) report.baselineDiff = baselineDiff(report, baseline)
  return report
}

function formatMarkdown(report) {
  const lines = [
    '# nebis Offline Evaluation Report',
    '',
    `- Schema: ${report.schema}`,
    `- Generated: ${report.generatedAt}`,
    `- Driver: ${report.driver}`,
    `- Verification: ${report.verification?.level ?? 'not-claimed'}${report.verification?.reason ? ` (${report.verification.reason})` : ''}`,
    '',
    '## Global Suites',
    '',
    '| Suite | Metric | Value |',
    '| --- | --- | ---: |',
    `| corrections | Precision / Recall / F1 | ${report.suites.corrections.precision} / ${report.suites.corrections.recall} / ${report.suites.corrections.f1} |`,
    `| recall | Recall@3 / Precision / False Recall | ${report.suites.recall.recallAt3} / ${report.suites.recall.precision} / ${report.suites.recall.falseRecallRate} |`,
    `| recallEffectiveness | Recall@3 / Precision / False Recall / Distractor Suppression | ${report.suites.recallEffectiveness.recallAt3} / ${report.suites.recallEffectiveness.precision} / ${report.suites.recallEffectiveness.falseRecallRate} / ${report.suites.recallEffectiveness.distractorSuppressionRate} |`,
    `| e2e | Fix Rate / Regression Rate / Pass ON | ${report.suites.e2e.knowledgeFixRate ?? 'n/a'} / ${report.suites.e2e.regressionRate} / ${report.suites.e2e.passRateOn} |`,
    '',
    '## Projects',
    '',
    '| Project | Stack | Recall Precision | False Recall | Fix Rate | Regression Rate | Pass ON |',
    '| --- | --- | ---: | ---: | ---: | ---: | ---: |',
    ...report.projects.map((project) =>
      `| ${project.id} | ${project.stack.join(', ')} | ${project.recallPrecision} | ${project.falseRecallRate} | ${project.knowledgeFixRate ?? 'n/a'} | ${project.regressionRate} | ${project.passRateOn} |`),
  ]
  if (report.baselineDiff) {
    const { metrics, missing, alerts } = report.baselineDiff
    lines.push('', '## Baseline Diff', '')
    const metricRows = Object.entries(metrics)
    if (metricRows.length === 0) {
      lines.push('- No comparable metrics.')
    } else {
      lines.push('| Metric | Baseline | Current | Delta (pp) |', '| --- | ---: | ---: | ---: |')
      for (const [metric, row] of metricRows) {
        lines.push(`| ${metric} | ${row.baseline} | ${row.current} | ${row.deltaPp >= 0 ? '+' : ''}${row.deltaPp} |`)
      }
    }
    if (missing.length > 0) {
      lines.push('', `Missing metrics (${missing.length}):`, ...missing.map((metric) => `- ${metric}`))
    }
    lines.push('', `### Alerts (${alerts.length})`, '')
    if (alerts.length === 0) lines.push('- No regression alerts.')
    else {
      lines.push('| Metric | Scope | Baseline | Current | Delta (pp) | Alert |', '| --- | --- | ---: | ---: | ---: | --- |')
      for (const alert of alerts) {
        lines.push(`| ${alert.metric} | ${alert.scope} | ${alert.baseline} | ${alert.current} | ${alert.deltaPp} | ${alert.reason} |`)
      }
    }
  }
  return lines.join('\n')
}

function formatText(report) {
  const { corrections, recall, recallAliases, e2e } = report
  const lines = [
    '=== nebis Offline Evaluation Summary ===',
    '',
    `1. Corrections (${corrections.total}): P=${corrections.precision}%  R=${corrections.recall}%  F1=${corrections.f1}%  CatAcc=${corrections.categoryAccuracyOnTp}%  TempF1=${corrections.temporaryF1}%`,
    `   - layered strict P=${corrections.layered.strictPrecision}% R=${corrections.layered.strictRecall}% (TP=${corrections.layered.strictTp}, FP=${corrections.layered.strictFp})  candidateCaptured=${corrections.layered.candidateCaptured}`,
    `2. Recall baseline [corpus.json] (${recall.totalQueries}): R@1=${recall.recallAt1}%  R@3=${recall.recallAt3}%  MRR=${recall.mrr}  Precision=${recall.precision}%  FalseRecall=${recall.falseRecallRate}%  AvgTokens=${recall.avgRecalledEstTokens}`,
    `   - lexical R@3=${recall.bySlice.lexical.recallAt3}% P=${recall.bySlice.lexical.precision}%  synonym R@3=${recall.bySlice.synonym.recallAt3}% P=${recall.bySlice.synonym.precision}%  bilingual R@3=${recall.bySlice.bilingual.recallAt3}% P=${recall.bySlice.bilingual.precision}%  negative FalseRecall=${recall.bySlice.negative.falseRecallRate}%`,
    `   + alias lift [corpus-aliases.json]: R@1=${recallAliases.recallAt1}%  R@3=${recallAliases.recallAt3}%  MRR=${recallAliases.mrr}  Precision=${recallAliases.precision}%  FalseRecall=${recallAliases.falseRecallRate}%  AvgTokens=${recallAliases.avgRecalledEstTokens}`,
    `   + effectiveness [corpus-effectiveness.json]: R@1=${report.suites.recallEffectiveness.recallAt1}%  R@3=${report.suites.recallEffectiveness.recallAt3}%  MRR=${report.suites.recallEffectiveness.mrr}  nDCG@3=${report.suites.recallEffectiveness.ndcgAt3}  Precision=${report.suites.recallEffectiveness.precision}%  FalseRecall=${report.suites.recallEffectiveness.falseRecallRate}%  DistractorSuppression=${report.suites.recallEffectiveness.distractorSuppressionRate}%`,
    `3. E2E mock [corpus.json] (${e2e.tasks}x${e2e.runsPerTask}): FixRate=${e2e.knowledgeFixRate ?? 'n/a'}%  RegressionRate=${e2e.regressionRate}%  Pass ${e2e.off.passRate}% -> ${e2e.on.passRate}%  Recurrence ${e2e.off.recurrenceRate}% -> ${e2e.on.recurrenceRate}%  RuleRecall=${e2e.on.expectedRuleRecallRate}%  TokenOverhead +${e2e.delta.avgTokenOverhead}/run`,
    `   + verification: ${report.verification?.level ?? 'not-claimed'}${report.verification?.reason ? ` (${report.verification.reason})` : ''}`,
    '',
    `4. Projects (${report.projects.length}):`,
    ...report.projects.map((project) =>
      `   - ${project.id} [${project.stack.join(', ')}]: RecallPrecision=${project.recallPrecision}%  FalseRecall=${project.falseRecallRate}%  FixRate=${project.knowledgeFixRate ?? 'n/a'}%  RegressionRate=${project.regressionRate}%  Pass ${project.passRateOff}% -> ${project.passRateOn}%`),
  ]
  if (report.baselineDiff) {
    lines.push('', `5. Baseline diff: ${report.baselineDiff.alerts.length} alert(s), ${report.baselineDiff.missing.length} missing metric(s)`)
    for (const alert of report.baselineDiff.alerts) {
      lines.push(`   - [${alert.reason}] ${alert.metric} (${alert.scope}): ${alert.baseline} -> ${alert.current} (${alert.deltaPp >= 0 ? '+' : ''}${alert.deltaPp}pp)`)
    }
  }
  return lines.join('\n')
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const options = parseArgs(process.argv.slice(2))
  jsonMode = options.json
  const report = buildReport(options)
  if (options.out) {
    fs.mkdirSync(path.dirname(options.out), { recursive: true })
    fs.writeFileSync(options.out, `${JSON.stringify(report, null, 2)}\n`)
  }
  if (options.json) process.stdout.write(`${JSON.stringify(report, null, 2)}\n`)
  else if (options.markdown) process.stdout.write(`${formatMarkdown(report)}\n`)
  else process.stdout.write(`${formatText(report)}\n`)
  if (options.failOnRegression && report.baselineDiff?.alerts?.length) process.exitCode = 1
}
