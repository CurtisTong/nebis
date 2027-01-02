/**
 * SPEC-48: Three-arm task-effect evaluation engine (`nebis-task-effect/v1`).
 *
 * Evaluates paired task trials under three conditions:
 *   - no-nebis       (baseline)
 *   - knowledge-only (knowledge/skill reuse without the full control plane)
 *   - full-nebis     (knowledge reuse + policy/admission/evidence control plane)
 *
 * Pure, deterministic, zero external dependencies and zero network/model calls.
 * The legacy 2-arm evaluator in `benchmarks/eval-ab.mjs` is kept unchanged.
 */

export const TASK_EFFECT_SCHEMA = 'nebis-task-effect/v1'
export const ARMS = ['no-nebis', 'knowledge-only', 'full-nebis']
export const DEFAULT_ALPHA = 0.05
export const MIN_TRIALS_PER_ARM = 5

const COMPARISONS = [
  { name: 'knowledgeOnlyVsBaseline', baseline: 'no-nebis', treatment: 'knowledge-only' },
  { name: 'fullNebisVsBaseline', baseline: 'no-nebis', treatment: 'full-nebis' },
  { name: 'fullNebisVsKnowledgeOnly', baseline: 'knowledge-only', treatment: 'full-nebis' },
]

const CONFOUNDING_FIELDS = ['host', 'hostVersion', 'modelId', 'taskDifficulty']
const ARM_METRIC_FIELDS = [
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

function round4(value) {
  return Number.isFinite(value) ? Number(value.toFixed(4)) : 0
}

function num(value, fallback = 0) {
  const parsed = Number(value)
  return Number.isFinite(parsed) ? parsed : fallback
}

function nonNegative(value) {
  return Math.max(0, num(value, 0))
}

function mean(values) {
  if (!values.length) return 0
  return values.reduce((sum, value) => sum + value, 0) / values.length
}

function median(values) {
  const sorted = values.filter((value) => Number.isFinite(value)).sort((a, b) => a - b)
  if (!sorted.length) return 0
  const n = sorted.length
  return n % 2 === 1 ? sorted[(n - 1) / 2] : (sorted[n / 2 - 1] + sorted[n / 2]) / 2
}

/** Nearest-rank percentile, matching `benchmarks/eval-recall.mjs`. */
function percentile(values, p) {
  const sorted = values.filter((value) => Number.isFinite(value)).sort((a, b) => a - b)
  if (!sorted.length) return 0
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1))
  return sorted[index]
}

function sampleVariance(values) {
  if (values.length < 2) return 0
  const average = mean(values)
  return values.reduce((sum, value) => sum + (value - average) ** 2, 0) / (values.length - 1)
}

function choose(n, k) {
  if (!Number.isInteger(n) || !Number.isInteger(k) || k < 0 || k > n || n < 0) return 0
  const kk = Math.min(k, n - k)
  let result = 1
  for (let i = 1; i <= kk; i += 1) result = (result * (n - kk + i)) / i
  return Math.round(result)
}

/**
 * Deterministic one-sided Fisher exact p-value for
 * "treatment pass rate > baseline pass rate".
 */
export function fisherExactOneSided(baselinePasses, baselineN, treatmentPasses, treatmentN) {
  const bn = Math.max(0, Math.trunc(num(baselineN, 0)))
  const tn = Math.max(0, Math.trunc(num(treatmentN, 0)))
  if (bn === 0 || tn === 0) return 1
  const bp = Math.min(bn, Math.max(0, Math.trunc(num(baselinePasses, 0))))
  const tp = Math.min(tn, Math.max(0, Math.trunc(num(treatmentPasses, 0))))
  const totalPass = bp + tp
  const total = bn + tn
  const denominator = choose(total, tn)
  if (!denominator) return 1
  let p = 0
  const upper = Math.min(tn, totalPass)
  for (let x = tp; x <= upper; x += 1) {
    p += (choose(totalPass, x) * choose(total - totalPass, tn - x)) / denominator
  }
  return Math.min(1, p)
}

function logGamma(x) {
  const coefficients = [
    0.99999999999980993, 676.5203681218851, -1259.1392167224028,
    771.32342877765313, -176.61502916214059, 12.507343278686905,
    -0.13857109526572012, 9.9843695780195716e-6, 1.5056327351493116e-7,
  ]
  if (x < 0.5) return Math.log(Math.PI / Math.sin(Math.PI * x)) - logGamma(1 - x)
  const z = x - 1
  let sum = coefficients[0]
  for (let i = 1; i < coefficients.length; i += 1) sum += coefficients[i] / (z + i)
  const t = z + 7.5
  return 0.5 * Math.log(2 * Math.PI) + (z + 0.5) * Math.log(t) - t + Math.log(sum)
}

function betaContinuedFraction(a, b, x) {
  const maxIterations = 200
  const epsilon = 3e-14
  const tiny = 1e-300
  const qab = a + b
  const qap = a + 1
  const qam = a - 1
  let c = 1
  let d = 1 - (qab * x) / qap
  if (Math.abs(d) < tiny) d = tiny
  d = 1 / d
  let h = d
  for (let m = 1; m <= maxIterations; m += 1) {
    const m2 = 2 * m
    let aa = (m * (b - m) * x) / ((qam + m2) * (a + m2))
    d = 1 + aa * d
    if (Math.abs(d) < tiny) d = tiny
    c = 1 + aa / c
    if (Math.abs(c) < tiny) c = tiny
    d = 1 / d
    h *= d * c
    aa = -((a + m) * (qab + m) * x) / ((a + m2) * (qap + m2))
    d = 1 + aa * d
    if (Math.abs(d) < tiny) d = tiny
    c = 1 + aa / c
    if (Math.abs(c) < tiny) c = tiny
    d = 1 / d
    const delta = d * c
    h *= delta
    if (Math.abs(delta - 1) < epsilon) break
  }
  return h
}

function regularizedIncompleteBeta(a, b, x) {
  if (!(x > 0)) return 0
  if (x >= 1) return 1
  const front = Math.exp(logGamma(a + b) - logGamma(a) - logGamma(b) + a * Math.log(x) + b * Math.log(1 - x))
  if (x < (a + 1) / (a + b + 2)) return (front * betaContinuedFraction(a, b, x)) / a
  return 1 - (front * betaContinuedFraction(b, a, 1 - x)) / b
}

function studentTCdf(t, df) {
  if (!(df > 0) || !Number.isFinite(df)) return t >= 0 ? 1 : 0
  if (!Number.isFinite(t)) return t > 0 ? 1 : 0
  if (t === 0) return 0.5
  const x = df / (df + t * t)
  const ib = regularizedIncompleteBeta(df / 2, 0.5, x)
  return t > 0 ? 1 - 0.5 * ib : 0.5 * ib
}

function studentTOneSidedP(t, df) {
  return Math.min(1, Math.max(0, 1 - studentTCdf(t, df)))
}

/**
 * Deterministic Welch's t test for two independent samples.
 * `pValue` is one-sided in the direction of the observed delta; both
 * directions are represented through `pValueTwoSided` and the sign of `t`.
 */
export function welchTTest(baselineValues = [], treatmentValues = [], alpha = DEFAULT_ALPHA) {
  const baseline = Array.isArray(baselineValues) ? baselineValues.map((v) => num(v, 0)) : []
  const treatment = Array.isArray(treatmentValues) ? treatmentValues.map((v) => num(v, 0)) : []
  const nb = baseline.length
  const nt = treatment.length
  const baselineMean = mean(baseline)
  const treatmentMean = mean(treatment)
  const delta = treatmentMean - baselineMean
  const base = {
    baselineMean: round4(baselineMean),
    treatmentMean: round4(treatmentMean),
    delta: round4(delta),
    alpha,
  }
  if (nb < 2 || nt < 2) {
    return { ...base, t: null, df: null, pValue: 1, pValueTwoSided: 1, significant: false }
  }
  const vb = sampleVariance(baseline)
  const vt = sampleVariance(treatment)
  const se2 = vb / nb + vt / nt
  if (!(se2 > 0)) {
    const pValue = delta === 0 ? 1 : 0
    return {
      ...base,
      t: null,
      df: nb + nt - 2,
      pValue,
      pValueTwoSided: pValue,
      significant: delta !== 0 && pValue <= alpha,
    }
  }
  const se = Math.sqrt(se2)
  const t = delta / se
  const denominator = (vb / nb) ** 2 / (nb - 1) + (vt / nt) ** 2 / (nt - 1)
  const df = denominator > 0 ? se2 ** 2 / denominator : nb + nt - 2
  const pValue = t >= 0 ? studentTOneSidedP(t, df) : studentTOneSidedP(-t, df)
  const pValueTwoSided = Math.min(1, 2 * pValue)
  return {
    ...base,
    t: round4(t),
    df: round4(df),
    pValue: round4(pValue),
    pValueTwoSided: round4(pValueTwoSided),
    significant: pValue <= alpha,
  }
}

function normalizeRecord(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const taskId = typeof raw.taskId === 'string' ? raw.taskId.trim() : ''
  const arm = raw.arm
  if (!taskId || !ARMS.includes(arm)) return null
  const repeat = Number(raw.repeatIndex)
  const repeatIndex = Number.isFinite(repeat) ? Math.trunc(repeat) : 1
  const taskDifficulty = typeof raw.taskDifficulty === 'string' && raw.taskDifficulty.trim()
    ? raw.taskDifficulty.trim()
    : 'unknown'
  const knowledgeUsed = Array.isArray(raw.knowledgeUsed)
    ? [...new Set(raw.knowledgeUsed.filter((id) => typeof id === 'string' && id.trim()).map((id) => id.trim()))]
    : []
  const evidenceClass = typeof raw.evidenceClass === 'string' && raw.evidenceClass.trim()
    ? raw.evidenceClass.trim()
    : 'unknown'
  return {
    taskId,
    taskDifficulty,
    host: typeof raw.host === 'string' ? raw.host : raw.host === undefined ? null : String(raw.host),
    hostVersion: typeof raw.hostVersion === 'string'
      ? raw.hostVersion
      : raw.hostVersion === undefined ? null : String(raw.hostVersion),
    modelId: typeof raw.modelId === 'string' ? raw.modelId : raw.modelId === undefined ? null : String(raw.modelId),
    evidenceClass,
    repeatIndex,
    orderSeed: raw.orderSeed ?? null,
    arm,
    passed: raw.passed === true,
    repeatedErrors: nonNegative(raw.repeatedErrors),
    totalErrors: nonNegative(raw.totalErrors),
    humanInterventions: nonNegative(raw.humanInterventions),
    durationMs: nonNegative(raw.durationMs),
    tokens: nonNegative(raw.tokens),
    securityRefusals: nonNegative(raw.securityRefusals),
    expectedSecurityRefusals: nonNegative(raw.expectedSecurityRefusals),
    falsePositiveBlocks: nonNegative(raw.falsePositiveBlocks),
    knowledgeUsed,
  }
}

function pairKey(record) {
  return `${record.taskId}\u0000${record.repeatIndex}`
}

function computeArmMetrics(records) {
  const trials = records.length
  if (trials === 0) {
    return {
      trials: 0,
      passRate: 0,
      repeatedErrorRate: 0,
      meanHumanInterventions: 0,
      medianDurationMs: 0,
      p90DurationMs: 0,
      meanTokens: 0,
      securityRefusalRate: 0,
      securityPrecision: 0,
      falsePositiveBlockRate: 0,
      passCount: 0,
      repeatedErrors: 0,
      totalErrors: 0,
      humanInterventions: 0,
      securityRefusals: 0,
      expectedSecurityRefusals: 0,
      falsePositiveBlocks: 0,
    }
  }
  const passCount = records.filter((record) => record.passed).length
  const repeatedErrors = records.reduce((sum, record) => sum + record.repeatedErrors, 0)
  const totalErrors = records.reduce((sum, record) => sum + record.totalErrors, 0)
  const humanInterventions = records.reduce((sum, record) => sum + record.humanInterventions, 0)
  const durations = records.map((record) => record.durationMs)
  const tokens = records.map((record) => record.tokens)
  const securityRefusals = records.reduce((sum, record) => sum + record.securityRefusals, 0)
  const expectedSecurityRefusals = records.reduce((sum, record) => sum + record.expectedSecurityRefusals, 0)
  const falsePositiveBlocks = records.reduce((sum, record) => sum + record.falsePositiveBlocks, 0)
  const trueRefusals = Math.max(0, securityRefusals - Math.min(securityRefusals, falsePositiveBlocks))
  return {
    trials,
    passRate: round4(passCount / trials),
    repeatedErrorRate: totalErrors > 0 ? round4(repeatedErrors / totalErrors) : 0,
    meanHumanInterventions: round4(humanInterventions / trials),
    medianDurationMs: round4(median(durations)),
    p90DurationMs: round4(percentile(durations, 90)),
    meanTokens: round4(mean(tokens)),
    securityRefusalRate: expectedSecurityRefusals > 0
      ? round4(Math.min(1, trueRefusals / expectedSecurityRefusals))
      : 0,
    securityPrecision: securityRefusals > 0 ? round4(Math.min(1, trueRefusals / securityRefusals)) : 0,
    falsePositiveBlockRate: round4(falsePositiveBlocks / trials),
    passCount,
    repeatedErrors: round4(repeatedErrors),
    totalErrors: round4(totalErrors),
    humanInterventions: round4(humanInterventions),
    securityRefusals: round4(securityRefusals),
    expectedSecurityRefusals: round4(expectedSecurityRefusals),
    falsePositiveBlocks: round4(falsePositiveBlocks),
  }
}

function emptyMetricsMap() {
  return Object.fromEntries(ARMS.map((arm) => [arm, computeArmMetrics([])]))
}

function detectConfounding(records) {
  const byTask = new Map()
  for (const record of records) {
    if (!byTask.has(record.taskId)) byTask.set(record.taskId, [])
    byTask.get(record.taskId).push(record)
  }
  const issues = []
  for (const taskId of [...byTask.keys()].sort()) {
    const taskRecords = byTask.get(taskId)
    for (const field of CONFOUNDING_FIELDS) {
      const values = {}
      for (const arm of ARMS) {
        const armValues = [...new Set(taskRecords
          .filter((record) => record.arm === arm)
          .map((record) => record[field]))]
        if (armValues.length > 0) values[arm] = armValues.length === 1 ? armValues[0] : armValues
      }
      const observed = Object.values(values).flatMap((value) => (Array.isArray(value) ? value : [value]))
      if (new Set(observed.map((value) => (value === undefined ? '\u0000undefined' : `${typeof value}:${value}`))).size > 1) {
        issues.push({
          taskId,
          field,
          values,
          message: `task ${taskId} has inconsistent ${field} across arms`,
        })
      }
    }
  }
  return issues
}

function buildPairIndex(records) {
  const byArm = Object.fromEntries(ARMS.map((arm) => [arm, new Map()]))
  for (const record of records) byArm[record.arm].set(pairKey(record), record)
  return byArm
}

function pairedRecords(records, baselineArm, treatmentArm) {
  // Align by taskId (the SPEC-48 key), using repeatIndex order when a task has
  // multiple repeated trials per arm.
  const byTask = new Map()
  for (const record of records) {
    if (record.arm !== baselineArm && record.arm !== treatmentArm) continue
    if (!byTask.has(record.taskId)) byTask.set(record.taskId, { baseline: [], treatment: [] })
    const bucket = byTask.get(record.taskId)
    if (record.arm === baselineArm) bucket.baseline.push(record)
    else bucket.treatment.push(record)
  }
  const pairs = []
  for (const taskId of [...byTask.keys()].sort()) {
    const bucket = byTask.get(taskId)
    bucket.baseline.sort((a, b) => a.repeatIndex - b.repeatIndex)
    bucket.treatment.sort((a, b) => a.repeatIndex - b.repeatIndex)
    const count = Math.min(bucket.baseline.length, bucket.treatment.length)
    for (let i = 0; i < count; i += 1) {
      pairs.push({ baseline: bucket.baseline[i], treatment: bucket.treatment[i] })
    }
  }
  return pairs
}

function evaluateComparison(records, comparison, { alpha, minTrials, confounded }) {
  const pairs = pairedRecords(records, comparison.baseline, comparison.treatment)
  const baselineRecords = pairs.map((pair) => pair.baseline)
  const treatmentRecords = pairs.map((pair) => pair.treatment)
  const baselineMetrics = computeArmMetrics(baselineRecords)
  const treatmentMetrics = computeArmMetrics(treatmentRecords)
  const trials = pairs.length
  const underpowered = trials < minTrials || baselineMetrics.trials < minTrials || treatmentMetrics.trials < minTrials

  const pValue = fisherExactOneSided(
    baselineMetrics.passCount,
    baselineMetrics.trials,
    treatmentMetrics.passCount,
    treatmentMetrics.trials,
  )
  const pValueRegression = fisherExactOneSided(
    treatmentMetrics.passCount,
    treatmentMetrics.trials,
    baselineMetrics.passCount,
    baselineMetrics.trials,
  )

  const delta = {}
  const flat = {}
  for (const field of ARM_METRIC_FIELDS) {
    const diff = round4(treatmentMetrics[field] - baselineMetrics[field])
    delta[field] = diff
    delta[`${field}Delta`] = diff
    flat[`${field}Delta`] = diff
  }
  delta.passRateLift = delta.passRate
  flat.passRateLift = delta.passRate

  const passCountDelta = treatmentMetrics.passCount - baselineMetrics.passCount
  let verdict
  if (confounded) verdict = 'confounded'
  else if (underpowered) verdict = 'inconclusive'
  else if (passCountDelta < 0 && pValueRegression <= alpha) verdict = 'regressed'
  else if (passCountDelta > 0 && pValue <= alpha) verdict = 'significant-improvement'
  else verdict = 'inconclusive'

  const significant = verdict === 'significant-improvement'
  const significantRegression = verdict === 'regressed'

  const welchTests = {
    durationMs: welchTTest(
      baselineRecords.map((record) => record.durationMs),
      treatmentRecords.map((record) => record.durationMs),
      alpha,
    ),
    humanInterventions: welchTTest(
      baselineRecords.map((record) => record.humanInterventions),
      treatmentRecords.map((record) => record.humanInterventions),
      alpha,
    ),
    repeatedErrors: welchTTest(
      baselineRecords.map((record) => record.repeatedErrors),
      treatmentRecords.map((record) => record.repeatedErrors),
      alpha,
    ),
    tokens: welchTTest(
      baselineRecords.map((record) => record.tokens),
      treatmentRecords.map((record) => record.tokens),
      alpha,
    ),
  }

  return {
    baselineArm: comparison.baseline,
    treatmentArm: comparison.treatment,
    trials,
    pairedTaskIds: [...new Set(pairs.map((pair) => pair.baseline.taskId))].sort(),
    baseline: baselineMetrics,
    treatment: treatmentMetrics,
    delta,
    ...flat,
    test: {
      kind: 'fisher-exact',
      alternative: 'one-sided',
      alpha,
      pValue,
      pValueImprovement: pValue,
      pValueRegression,
      baselinePasses: baselineMetrics.passCount,
      baselineTrials: baselineMetrics.trials,
      treatmentPasses: treatmentMetrics.passCount,
      treatmentTrials: treatmentMetrics.trials,
      significant: !confounded && !underpowered && passCountDelta > 0 && pValue <= alpha,
      significantRegression: !confounded && !underpowered && passCountDelta < 0 && pValueRegression <= alpha,
    },
    pValue,
    pValueRegression,
    alpha,
    welchTests,
    welch: welchTests,
    underpowered,
    significant,
    significantRegression,
    regressed: significantRegression,
    verdict,
  }
}

function evaluateAttribution(records) {
  const byKey = buildPairIndex(records)
  const baselineByKey = byKey['no-nebis']
  const baselineByTask = new Map()
  for (const record of records) {
    if (record.arm !== 'no-nebis') continue
    if (!baselineByTask.has(record.taskId)) baselineByTask.set(record.taskId, record)
  }

  const byKnowledge = new Map()
  for (const record of records) {
    if (!record.knowledgeUsed.length) continue
    for (const id of record.knowledgeUsed) {
      let baseline = baselineByKey.get(pairKey(record)) ?? baselineByTask.get(record.taskId) ?? null
      if (!byKnowledge.has(id)) {
        byKnowledge.set(id, {
          id,
          trials: 0,
          pairedTrials: 0,
          baselinePasses: 0,
          treatmentPasses: 0,
          repeatedErrorsSaved: 0,
          humanInterventionsSaved: 0,
          arms: new Set(),
          evidenceClasses: new Set(),
        })
      }
      const acc = byKnowledge.get(id)
      acc.trials += 1
      acc.arms.add(record.arm)
      acc.evidenceClasses.add(record.evidenceClass)
      if (!baseline) continue
      acc.pairedTrials += 1
      acc.baselinePasses += baseline.passed ? 1 : 0
      acc.treatmentPasses += record.passed ? 1 : 0
      acc.repeatedErrorsSaved += baseline.repeatedErrors - record.repeatedErrors
      acc.humanInterventionsSaved += baseline.humanInterventions - record.humanInterventions
    }
  }

  const attribution = [...byKnowledge.values()]
    .map((acc) => {
      const trials = acc.pairedTrials
      const passRateLift = trials > 0 ? round4((acc.treatmentPasses - acc.baselinePasses) / trials) : 0
      const repeatedErrorsSaved = round4(acc.repeatedErrorsSaved)
      const humanInterventionsSaved = round4(acc.humanInterventionsSaved)
      let verdict = 'neutral'
      if (
        passRateLift > 0 ||
        (passRateLift >= 0 && (repeatedErrorsSaved > 0 || humanInterventionsSaved > 0))
      ) {
        verdict = 'effective'
      } else if (passRateLift < 0 || repeatedErrorsSaved < 0 || humanInterventionsSaved < 0) {
        verdict = 'harmful'
      }
      return {
        id: acc.id,
        trials,
        uses: acc.trials,
        baselinePassRate: trials > 0 ? round4(acc.baselinePasses / trials) : 0,
        treatmentPassRate: trials > 0 ? round4(acc.treatmentPasses / trials) : 0,
        passRateLift,
        repeatedErrorsSaved,
        humanInterventionsSaved,
        arms: [...acc.arms].sort(),
        evidenceClasses: [...acc.evidenceClasses].sort(),
        verdict,
      }
    })
    .sort((a, b) =>
      b.repeatedErrorsSaved - a.repeatedErrorsSaved ||
      b.passRateLift - a.passRateLift ||
      a.id.localeCompare(b.id))

  return attribution
}

function resolveEvidenceClass(records) {
  const classes = [...new Set(records.map((record) => record.evidenceClass))].sort()
  const evidenceClasses = classes.filter(Boolean)
  let evidenceClass
  if (evidenceClasses.length === 0) evidenceClass = 'unknown'
  else if (evidenceClasses.length === 1) evidenceClass = evidenceClasses[0]
  else evidenceClass = 'mixed'
  return { evidenceClass, evidenceClasses }
}

/**
 * Evaluate three-arm task-effect records (`nebis-task-effect/v1`).
 *
 * Options:
 *   - alpha: significance threshold (default 0.05)
 *   - minTrials: minimum paired trials per arm (default 5)
 */
export function evaluateTaskEffect(records = [], options = {}) {
  const opts = options && typeof options === 'object' ? /** @type {any} */ (options) : {}
  const alpha = Number.isFinite(Number(opts.alpha)) && Number(opts.alpha) > 0 ? Number(opts.alpha) : DEFAULT_ALPHA
  const minTrials = Number.isFinite(Number(opts.minTrials)) && Number(opts.minTrials) >= 1
    ? Math.trunc(Number(opts.minTrials))
    : MIN_TRIALS_PER_ARM

  const valid = Array.isArray(records)
    ? records.map(normalizeRecord).filter((record) => record !== null)
    : []

  const byArm = emptyMetricsMap()
  for (const arm of ARMS) {
    byArm[arm] = computeArmMetrics(valid.filter((record) => record.arm === arm))
  }

  const confoundingIssues = detectConfounding(valid)
  const confounded = confoundingIssues.length > 0
  const trialsByArm = Object.fromEntries(ARMS.map((arm) => [arm, byArm[arm].trials]))
  const minArmTrials = Math.min(...ARMS.map((arm) => byArm[arm].trials))
  const underpowered = minArmTrials < minTrials

  const difficulties = [...new Set(valid.map((record) => record.taskDifficulty))].sort()
  const byDifficulty = {}
  for (const difficulty of difficulties) {
    const subset = valid.filter((record) => record.taskDifficulty === difficulty)
    const difficultyByArm = emptyMetricsMap()
    for (const arm of ARMS) {
      difficultyByArm[arm] = computeArmMetrics(subset.filter((record) => record.arm === arm))
    }
    const difficultyDeltas = {}
    for (const comparison of COMPARISONS) {
      difficultyDeltas[comparison.name] = evaluateComparison(subset, comparison, {
        alpha,
        minTrials,
        confounded,
      })
    }
    byDifficulty[difficulty] = {
      taskDifficulty: difficulty,
      tasks: new Set(subset.map((record) => record.taskId)).size,
      trials: subset.length,
      byArm: difficultyByArm,
      ...difficultyByArm,
      deltas: difficultyDeltas,
    }
  }

  const deltas = {}
  for (const comparison of COMPARISONS) {
    deltas[comparison.name] = evaluateComparison(valid, comparison, {
      alpha,
      minTrials,
      confounded,
    })
  }

  const attribution = evaluateAttribution(valid)
  const { evidenceClass, evidenceClasses } = resolveEvidenceClass(valid)
  const primaryVerdict = deltas.fullNebisVsBaseline.verdict
  const controlsStatus = confounded
    ? 'confounded'
    : underpowered
      ? 'underpowered'
      : primaryVerdict === 'significant-improvement'
        ? 'significant'
        : primaryVerdict === 'regressed'
          ? 'regressed'
          : 'inconclusive'

  const controls = {
    alpha,
    minTrials,
    confounded,
    underpowered,
    confoundingIssues,
    trialsByArm,
    minArmTrials,
    status: controlsStatus,
    conclusion: primaryVerdict,
    verdict: primaryVerdict,
    significant: primaryVerdict === 'significant-improvement',
  }

  return {
    schema: TASK_EFFECT_SCHEMA,
    evidenceClass,
    evidenceClasses,
    arms: [...ARMS],
    tasks: new Set(valid.map((record) => record.taskId)).size,
    records: valid.length,
    byArm,
    byDifficulty,
    deltas,
    attribution,
    knowledgeAttribution: attribution,
    confoundingIssues,
    controls,
    primaryComparison: 'fullNebisVsBaseline',
    verdict: primaryVerdict,
  }
}

function formatMetricValue(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? String(round4(value)) : 'n/a'
  return value === null || value === undefined ? 'n/a' : String(value)
}

function evidenceClassBanner(report) {
  const evidenceClass = report.evidenceClass ?? 'unknown'
  const classes = Array.isArray(report.evidenceClasses) && report.evidenceClasses.length > 1
    ? ` (records: ${report.evidenceClasses.join(', ')})`
    : ''
  if (evidenceClass === 'synthetic-offline') {
    return `> **Evidence class: \`synthetic-offline\`**${classes} — synthetic offline fixture data. This is **not** real-task L3 effect evidence and must not be represented as production benefit.`
  }
  if (evidenceClass === 'real-task-l3') {
    return `> **Evidence class: \`real-task-l3\`** — recorded real-task three-arm trials. Applies only to the recorded tasks, hosts, models and run counts; it is not universal correctness evidence.`
  }
  if (evidenceClass === 'mixed') {
    return `> **Evidence class: \`mixed\`**${classes} — contains mixed evidence classes (including synthetic-offline). Never present synthetic-offline records as real-task L3 evidence.`
  }
  return `> **Evidence class: \`${evidenceClass}\`**${classes} — evidence class is not a real-task L3 claim.`
}

/** Render a deterministic Markdown report for a task-effect report. */
export function formatTaskEffectMarkdown(report) {
  if (!report || typeof report !== 'object') return '# nebis Three-Arm Task Effect Report\n\nNo report data.\n'
  const lines = [
    '# nebis Three-Arm Task Effect Report',
    '',
    evidenceClassBanner(report),
    '',
    `- Schema: ${report.schema ?? TASK_EFFECT_SCHEMA}`,
    `- Tasks: ${report.tasks ?? 0} · Records: ${report.records ?? 0} · Evidence classes: ${(report.evidenceClasses ?? []).join(', ') || report.evidenceClass || 'unknown'}`,
    `- Controls: confounded=${Boolean(report.controls?.confounded)} · underpowered=${Boolean(report.controls?.underpowered)} · alpha=${report.controls?.alpha ?? DEFAULT_ALPHA} · status=${report.controls?.status ?? 'unknown'}`,
    `- Primary verdict (full-nebis vs no-nebis): ${report.verdict ?? 'inconclusive'}`,
    '',
  ]

  const issues = report.confoundingIssues ?? report.controls?.confoundingIssues ?? []
  if (issues.length > 0) {
    lines.push('## Confounding Issues', '')
    for (const issue of issues) {
      lines.push(`- \`${issue.taskId}\` · \`${issue.field}\`: ${issue.message ?? 'inconsistent values across arms'}`)
    }
    lines.push('')
  }

  lines.push(
    '## By Arm',
    '',
    '| Arm | trials | passRate | repeatedErrorRate | meanHumanInterventions | medianDurationMs | p90DurationMs | meanTokens | securityRefusalRate | securityPrecision | falsePositiveBlockRate |',
    '| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |',
  )
  for (const arm of report.arms ?? ARMS) {
    const metrics = report.byArm?.[arm] ?? computeArmMetrics([])
    lines.push(`| ${arm} | ${metrics.trials} | ${formatMetricValue(metrics.passRate)} | ${formatMetricValue(metrics.repeatedErrorRate)} | ${formatMetricValue(metrics.meanHumanInterventions)} | ${formatMetricValue(metrics.medianDurationMs)} | ${formatMetricValue(metrics.p90DurationMs)} | ${formatMetricValue(metrics.meanTokens)} | ${formatMetricValue(metrics.securityRefusalRate)} | ${formatMetricValue(metrics.securityPrecision)} | ${formatMetricValue(metrics.falsePositiveBlockRate)} |`)
  }
  lines.push('')

  lines.push(
    '## Pairwise Deltas',
    '',
    '| Comparison | trials | passRateDelta | repeatedErrorRateDelta | meanHumanInterventionsDelta | medianDurationMsDelta | p90DurationMsDelta | meanTokensDelta | securityRefusalRateDelta | falsePositiveBlockRateDelta | Fisher p | Welch duration p | verdict |',
    '| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- |',
  )
  for (const name of Object.keys(report.deltas ?? {})) {
    const comparison = report.deltas[name]
    const delta = comparison.delta ?? {}
    const pValue = comparison.test?.pValue ?? comparison.pValue
    const welchDuration = comparison.welchTests?.durationMs?.pValue
    lines.push(`| ${name} | ${comparison.trials ?? 0} | ${formatMetricValue(delta.passRate ?? delta.passRateDelta)} | ${formatMetricValue(delta.repeatedErrorRate ?? delta.repeatedErrorRateDelta)} | ${formatMetricValue(delta.meanHumanInterventions ?? delta.meanHumanInterventionsDelta)} | ${formatMetricValue(delta.medianDurationMs ?? delta.medianDurationMsDelta)} | ${formatMetricValue(delta.p90DurationMs ?? delta.p90DurationMsDelta)} | ${formatMetricValue(delta.meanTokens ?? delta.meanTokensDelta)} | ${formatMetricValue(delta.securityRefusalRate ?? delta.securityRefusalRateDelta)} | ${formatMetricValue(delta.falsePositiveBlockRate ?? delta.falsePositiveBlockRateDelta)} | ${formatMetricValue(pValue)} | ${formatMetricValue(welchDuration)} | ${comparison.verdict} |`)
  }
  lines.push('')

  const difficulties = Object.keys(report.byDifficulty ?? {}).sort()
  if (difficulties.length > 0) {
    lines.push('## By Difficulty', '', '| Difficulty | Arm | trials | passRate | repeatedErrorRate | meanHumanInterventions | medianDurationMs | p90DurationMs | meanTokens | securityRefusalRate | securityPrecision | falsePositiveBlockRate |', '| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |')
    for (const difficulty of difficulties) {
      const group = report.byDifficulty[difficulty]
      for (const arm of report.arms ?? ARMS) {
        const metrics = group.byArm?.[arm] ?? computeArmMetrics([])
        lines.push(`| ${difficulty} | ${arm} | ${metrics.trials} | ${formatMetricValue(metrics.passRate)} | ${formatMetricValue(metrics.repeatedErrorRate)} | ${formatMetricValue(metrics.meanHumanInterventions)} | ${formatMetricValue(metrics.medianDurationMs)} | ${formatMetricValue(metrics.p90DurationMs)} | ${formatMetricValue(metrics.meanTokens)} | ${formatMetricValue(metrics.securityRefusalRate)} | ${formatMetricValue(metrics.securityPrecision)} | ${formatMetricValue(metrics.falsePositiveBlockRate)} |`)
      }
    }
    lines.push('')
  }

  const attribution = Array.isArray(report.attribution) ? report.attribution : []
  lines.push('## Knowledge Attribution', '')
  if (attribution.length === 0) {
    lines.push('- No knowledgeUsed entries recorded.')
  } else {
    lines.push('| Knowledge ID | trials | passRateLift | repeatedErrorsSaved | humanInterventionsSaved | verdict |', '| --- | ---: | ---: | ---: | ---: | --- |')
    for (const item of attribution) {
      lines.push(`| ${item.id} | ${item.trials} | ${formatMetricValue(item.passRateLift)} | ${formatMetricValue(item.repeatedErrorsSaved)} | ${formatMetricValue(item.humanInterventionsSaved)} | ${item.verdict} |`)
    }
  }
  lines.push(
    '',
    '## Evidence Boundary',
    '',
    '- Synthetic offline fixtures validate the evaluation pipeline only; they are not real model/task outcomes and never constitute real-task L3 evidence.',
    '- Real-task L3 claims require recorded three-arm trials on real models/hosts with matched controls, sufficient sample size, and non-confounded statistics.',
    '',
  )
  return lines.join('\n')
}
