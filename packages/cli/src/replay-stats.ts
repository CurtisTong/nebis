/**
 * Replay baseline statistics and verdict decisions.
 *
 * The original gate compared a difference of means against a fixed 2×sigma (or
 * 2×standard error) and called an exit card improved whenever the candidate
 * swept every run. Both rules overstated small-sample evidence: a flaky 1/3 →
 * 3/3 sweep happened about a quarter of the time under the null, and a 2×SE
 * rule at n=3 has a one-sided false-positive rate above the nominal 2.5%.
 *
 * This module keeps the legacy helpers (old runs and old callers still use
 * them) and adds the single decision function new runs use:
 *   - exit / binary semantic: one-sided Fisher exact test (α=0.05), or a
 *     pre-registered `minPassDelta` the card explicitly asks for;
 *   - number / ratio semantic: Welch t test with Welch–Satterthwaite df, plus
 *     robust summaries (median/MAD/trimmed mean) and outlier warnings;
 *   - deterministic (se=0) continuous cards need an explicit `min_effect`;
 *     without one the run stays a tie rather than calling zero noise a gain.
 */
import type { ReplayRecordedSample, ReplayRunRecord } from './replay-contract.js'
import { evaluatorSummaryOf } from './replay-contract.js'
import { isBaselineUnscored } from './risk-evidence.js'

export const DEFAULT_ALPHA = 0.05

export function stats(scores: readonly number[]) {
  const values = scores.filter((value) => Number.isFinite(value))
  const n = values.length
  if (n === 0) return { n: 0, mean: 0, sigma: 0 }
  const mean = values.reduce((sum, value) => sum + value, 0) / n
  if (n < 2) return { n, mean, sigma: 0 }
  const variance = values.reduce((sum, value) => sum + (value - mean) ** 2, 0) / (n - 1)
  return { n, mean, sigma: Math.sqrt(variance) }
}

/**
 * Noise floor for a two-sample comparison.
 *
 * Only the baseline sigma used to be measured, which let a wildly unstable
 * candidate pass on its mean alone. The candidate is the change under test, so
 * its variance belongs in the noise floor.
 */
export function combinedSigma(baselineSigma: number, candidateSigma: number) {
  const b = Number(baselineSigma) || 0
  const c = Number(candidateSigma) || 0
  if (!(b > 0) && !(c > 0)) return 0
  return Math.sqrt((b ** 2 + c ** 2) / 2)
}

/**
 * Legacy 2σ verdict, kept for callers and old runs. New runs use
 * `decideReplayVerdict` below; this function is not the gate's rule anymore.
 */
export function verdictOf(delta: number, sigma: number, multiplier: number = 2) {
  // A deterministic binary task has zero measured noise, so it cannot show a
  // gain: sigma=0 is a tie, never "improved".
  if (!(sigma > 0)) return 'tie'
  if (delta > multiplier * sigma) return 'improved'
  if (delta < -multiplier * sigma) return 'regressed'
  return 'tie'
}

/**
 * Verdict for a pass/fail task.
 *
 * A 2σ rule cannot judge a binary task: three passes are 100% with no variance,
 * so a clean sweep measured sigma 0 and was recorded as a `tie`. Pass counts are
 * exact, so the rule is too: the candidate sweeping every run against a baseline
 * that did not is an improvement; the mirror is a regression; anything in
 * between stays a tie.
 *
 * This is the *verdict* rule (what the run says happened). The gate additionally
 * asks whether the sweep is statistically credible; see `fisherExactOneSided`
 * and `decideReplayVerdict`.
 */
export function exitVerdict(baselinePasses: number, candidatePasses: number, runs: number) {
  const total = Number.isInteger(runs) && runs > 0 ? runs : 0
  if (total === 0) return 'tie'
  if (candidatePasses === total && baselinePasses !== total) return 'improved'
  if (baselinePasses === total && candidatePasses !== total) return 'regressed'
  return 'tie'
}

/**
 * Standard error of the difference of two means (Welch).
 *
 * `0` means "cannot be estimated" (fewer than two samples on a side), not
 * "exactly zero": the caller treats both as "no measured noise".
 */
export function standardError(baselineSigma: number, candidateSigma: number, baselineN: number, candidateN: number) {
  const b = Number(baselineSigma) || 0
  const c = Number(candidateSigma) || 0
  const nb = Number(baselineN) || 0
  const nc = Number(candidateN) || 0
  if (!(nb >= 2) || !(nc >= 2)) return 0
  return Math.sqrt((b * b) / nb + (c * c) / nc)
}

/** The interval `multiplier` standard errors either side of the difference. */
export function intervalOf(delta: number, se: number, multiplier: number = 2) {
  const spread = Math.abs(Number(multiplier) || 0) * (Number(se) || 0)
  const middle = Number(delta) || 0
  return { low: middle - spread, high: middle + spread }
}

// ---------------------------------------------------------------------------
// Exact tests
// ---------------------------------------------------------------------------

function choose(n: number, k: number): number {
  if (!Number.isInteger(n) || !Number.isInteger(k) || k < 0 || k > n || n < 0) return 0
  const kk = Math.min(k, n - k)
  let result = 1
  for (let i = 1; i <= kk; i += 1) result = (result * (n - kk + i)) / i
  return Math.round(result)
}

/**
 * One-sided Fisher exact p-value for "candidate pass rate > baseline pass rate".
 *
 * The null is that both variants share one pass rate; conditioning on the
 * observed totals makes the candidate's pass count hypergeometric. For 0/3 →
 * 3/3 the one-sided p is exactly 0.05; for 1/3 → 3/3 it is 0.2, so a flaky
 * 1/3 → 3/3 sweep is no longer admitted as L2 evidence by the default rule.
 */
export function fisherExactOneSided(
  baselinePasses: number,
  baselineN: number,
  candidatePasses: number,
  candidateN: number,
): number {
  const bn = Math.max(0, Math.trunc(Number(baselineN) || 0))
  const cn = Math.max(0, Math.trunc(Number(candidateN) || 0))
  if (bn === 0 || cn === 0) return 1
  const bp = Math.min(bn, Math.max(0, Math.trunc(Number(baselinePasses) || 0)))
  const cp = Math.min(cn, Math.max(0, Math.trunc(Number(candidatePasses) || 0)))
  const totalPass = bp + cp
  const total = bn + cn
  const denominator = choose(total, cn)
  if (!denominator) return 1
  let p = 0
  const upper = Math.min(cn, totalPass)
  for (let x = cp; x <= upper; x += 1) {
    p += (choose(totalPass, x) * choose(total - totalPass, cn - x)) / denominator
  }
  return Math.min(1, p)
}

function logGamma(x: number): number {
  // Lanczos approximation (g=7, n=9), enough for the df values replay sees.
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

function betaContinuedFraction(a: number, b: number, x: number): number {
  const maxIterations = 200
  const epsilon = 3e-14
  const tiny = 1e-300
  let qab = a + b
  let qap = a + 1
  let qam = a - 1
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

/** Regularised incomplete beta function I_x(a, b). */
export function regularizedIncompleteBeta(a: number, b: number, x: number): number {
  if (!(x > 0)) return 0
  if (x >= 1) return 1
  const front = Math.exp(logGamma(a + b) - logGamma(a) - logGamma(b) + a * Math.log(x) + b * Math.log(1 - x))
  if (x < (a + 1) / (a + b + 2)) return (front * betaContinuedFraction(a, b, x)) / a
  return 1 - (front * betaContinuedFraction(b, a, 1 - x)) / b
}

/** Student t CDF for `df` degrees of freedom. */
export function studentTCdf(t: number, df: number): number {
  if (!(df > 0) || !Number.isFinite(df)) return t >= 0 ? 1 : 0
  if (!Number.isFinite(t)) return t > 0 ? 1 : 0
  if (t === 0) return 0.5
  const x = df / (df + t * t)
  const ib = regularizedIncompleteBeta(df / 2, 0.5, x)
  return t > 0 ? 1 - 0.5 * ib : 0.5 * ib
}

/** One-sided p-value P(T >= t) for a Student t distribution. */
export function studentTOneSidedP(t: number, df: number): number {
  return Math.min(1, Math.max(0, 1 - studentTCdf(t, df)))
}

/** Two-sided critical value t_{1-alpha/2, df}, found by bisection on the CDF. */
export function studentTCritical(df: number, alpha: number = DEFAULT_ALPHA): number {
  if (!(df > 0) || !Number.isFinite(df)) return 0
  const target = 1 - Math.abs(alpha) / 2
  let low = 0
  let high = 100
  for (let i = 0; i < 80; i += 1) {
    const mid = (low + high) / 2
    if (studentTCdf(mid, df) < target) low = mid
    else high = mid
  }
  return (low + high) / 2
}

export interface WelchTestResult {
  t: number
  df: number
  pValue: number
}

/**
 * Welch's t test for a difference of two means.
 *
 * `pValue` is one-sided in the direction of `delta` (so a negative delta has a
 * p-value for "baseline > candidate"). Returns null when the standard error
 * cannot be estimated (fewer than two samples on a side, or zero variance).
 */
export function welchTest(
  delta: number,
  baselineSigma: number,
  candidateSigma: number,
  baselineN: number,
  candidateN: number,
): WelchTestResult | null {
  const nb = Number(baselineN) || 0
  const nc = Number(candidateN) || 0
  if (!(nb >= 2) || !(nc >= 2)) return null
  const vb = (Number(baselineSigma) || 0) ** 2
  const vc = (Number(candidateSigma) || 0) ** 2
  const se2 = vb / nb + vc / nc
  if (!(se2 > 0)) return null
  const se = Math.sqrt(se2)
  const t = Number(delta) / se
  const denominator = (vb / nb) ** 2 / (nb - 1) + (vc / nc) ** 2 / (nc - 1)
  const df = denominator > 0 ? se2 ** 2 / denominator : nb + nc - 2
  const pValue = t >= 0 ? studentTOneSidedP(t, df) : studentTOneSidedP(-t, df)
  return { t, df, pValue }
}

// ---------------------------------------------------------------------------
// Robust statistics
// ---------------------------------------------------------------------------

export interface RobustSummary {
  n: number
  median: number
  mad: number
  trimmedMean: number
  min: number
  max: number
}

export function median(values: readonly number[]): number {
  const sorted = values.filter((value) => Number.isFinite(value)).sort((a, b) => a - b)
  const n = sorted.length
  if (n === 0) return 0
  return n % 2 === 1 ? sorted[(n - 1) / 2] : (sorted[n / 2 - 1] + sorted[n / 2]) / 2
}

export function robustSummary(scores: readonly number[]): RobustSummary {
  const values = scores.filter((value) => Number.isFinite(value))
  const n = values.length
  if (n === 0) return { n: 0, median: 0, mad: 0, trimmedMean: 0, min: 0, max: 0 }
  const m = median(values)
  const mad = median(values.map((value) => Math.abs(value - m)))
  const sorted = [...values].sort((a, b) => a - b)
  // Trim at least one point from each tail once there are three samples, so a
  // single extreme value cannot dominate the trimmed mean at n=3 either.
  const trim = n >= 3 ? Math.max(1, Math.floor(n * 0.1)) : 0
  const kept = sorted.slice(trim, n - trim)
  const trimmedMean = kept.reduce((sum, value) => sum + value, 0) / kept.length
  return {
    n,
    median: m,
    mad,
    trimmedMean,
    min: sorted[0],
    max: sorted[n - 1],
  }
}

/**
 * Values that look like outliers under a median/MAD rule (modified z > 3.5).
 * With a zero MAD, every value different from the median is flagged, which is
 * what a `[10, 10, 100]` sample needs: the 100 is the only point that moved.
 */
export function detectOutliers(scores: readonly number[]): number[] {
  const values = scores.filter((value) => Number.isFinite(value))
  if (values.length < 3) return []
  const m = median(values)
  const mad = median(values.map((value) => Math.abs(value - m)))
  return values.filter((value) => {
    if (value === m) return false
    if (mad === 0) return true
    return Math.abs((0.6745 * (value - m)) / mad) > 3.5
  })
}

// ---------------------------------------------------------------------------
// Unified decision
// ---------------------------------------------------------------------------

export interface ReplayDecisionInput {
  scoreType: string
  mode?: string
  baselineScores: readonly number[]
  candidateScores: readonly number[]
  runs?: number
  minEffect?: number | null
  minPassDelta?: number | null
  alpha?: number
}

export interface ReplayTestResult {
  kind: string
  alpha: number
  pValue: number | null
  statistic?: number
  df?: number
  significant: boolean
  passRateDelta?: number
  minPassDelta?: number | null
}

export interface ReplayDecision {
  verdict: string
  baselinePasses: number
  candidatePasses: number
  baselineStats: { n: number; mean: number; sigma: number }
  candidateStats: { n: number; mean: number; sigma: number }
  sigma: number
  se: number
  delta: number
  ci: { low: number; high: number }
  test: ReplayTestResult
  robust: { baseline: RobustSummary; candidate: RobustSummary }
  outliers: { baseline: number[]; candidate: number[] }
  warnings: string[]
}

function positive(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : null
}

/**
 * The one verdict/statistics decision used by `runReplay`,
 * `recomputeReplayVerdict` and (through the recorded `test` block) the gate.
 */
export function decideReplayVerdict(input: ReplayDecisionInput): ReplayDecision {
  // The significance level may be tightened but never relaxed: a caller that
  // bypasses config validation (direct API) must not get a 0.9 gate.
  const alpha =
    typeof input.alpha === 'number' &&
    Number.isFinite(input.alpha) &&
    input.alpha > 0 &&
    input.alpha <= DEFAULT_ALPHA
      ? input.alpha
      : DEFAULT_ALPHA
  const baselineScores = input.baselineScores.filter((value) => Number.isFinite(value))
  const candidateScores = input.candidateScores.filter((value) => Number.isFinite(value))
  const baselineStats = stats(baselineScores)
  const candidateStats = stats(candidateScores)
  const sigma = combinedSigma(baselineStats.sigma, candidateStats.sigma)
  const delta = candidateStats.mean - baselineStats.mean
  const se = standardError(baselineStats.sigma, candidateStats.sigma, baselineStats.n, candidateStats.n)
  let ci = intervalOf(delta, se)
  const baselinePasses = baselineScores.filter((value) => value === 1).length
  const candidatePasses = candidateScores.filter((value) => value === 1).length
  const isBinary =
    input.scoreType === 'exit' ||
    (input.scoreType === 'semantic' && (input.mode ?? 'binary') === 'binary')
  const minEffect = positive(input.minEffect)
  const minPassDelta = positive(input.minPassDelta)
  let verdict: string
  let test: ReplayTestResult

  if (isBinary) {
    const total =
      baselineStats.n === candidateStats.n && baselineStats.n > 0
        ? baselineStats.n
        : Number.isInteger(input.runs) && (input.runs ?? 0) > 0
          ? Number(input.runs)
          : Math.max(baselineStats.n, candidateStats.n)
    verdict = exitVerdict(baselinePasses, candidatePasses, total)
    const passRateDelta =
      baselineStats.n > 0 && candidateStats.n > 0
        ? candidatePasses / candidateStats.n - baselinePasses / baselineStats.n
        : 0
    const pValue =
      baselineStats.n > 0 && candidateStats.n > 0
        ? passRateDelta >= 0
          ? fisherExactOneSided(baselinePasses, baselineStats.n, candidatePasses, candidateStats.n)
          : fisherExactOneSided(candidatePasses, candidateStats.n, baselinePasses, baselineStats.n)
        : 1
    const minDeltaRule =
      verdict === 'improved' && minPassDelta !== null && passRateDelta >= minPassDelta - 1e-12
    const significant =
      verdict === 'improved'
        ? pValue <= alpha + 1e-12 || minDeltaRule
        : verdict === 'regressed'
          ? pValue <= alpha + 1e-12
          : false
    test = {
      kind: 'fisher',
      alpha,
      pValue,
      significant,
      passRateDelta,
      ...(minPassDelta !== null ? { minPassDelta } : {}),
    }
  } else if (se === 0) {
    // Deterministic samples. Without an explicit minimum effect this is a tie:
    // zero measured noise cannot make a difference credible by itself.
    if (minEffect !== null && Math.abs(delta) >= minEffect - 1e-12) {
      verdict = delta > 0 ? 'improved' : 'regressed'
    } else {
      verdict = 'tie'
    }
    test = {
      kind: 'deterministic',
      alpha,
      pValue: null,
      significant: verdict !== 'tie',
    }
  } else {
    const welch = welchTest(delta, baselineStats.sigma, candidateStats.sigma, baselineStats.n, candidateStats.n)
    const pValue = welch?.pValue ?? 1
    const significant = pValue <= alpha + 1e-12
    verdict = significant ? (delta > 0 ? 'improved' : 'regressed') : 'tie'
    if (welch) {
      const tCrit = studentTCritical(welch.df, alpha)
      ci = { low: delta - tCrit * se, high: delta + tCrit * se }
    }
    test = {
      kind: 'welch-t',
      alpha,
      pValue,
      ...(welch ? { statistic: welch.t, df: welch.df } : {}),
      significant,
    }
  }

  const robust = {
    baseline: robustSummary(baselineScores),
    candidate: robustSummary(candidateScores),
  }
  const outliers = {
    baseline: detectOutliers(baselineScores),
    candidate: detectOutliers(candidateScores),
  }
  const warnings: string[] = []
  const isContinuous =
    input.scoreType === 'number' ||
    (input.scoreType === 'semantic' && input.mode === 'ratio')
  if (isContinuous && baselineStats.n < 5) {
    warnings.push(
      `few-samples(${baselineStats.n}/5): a standard error from ${baselineStats.n} runs is a rough estimate; more runs narrow it`,
    )
  }
  if (outliers.baseline.length > 0) {
    warnings.push(`outlier(baseline: ${outliers.baseline.join(', ')}): a single point may dominate the mean`)
  }
  if (outliers.candidate.length > 0) {
    warnings.push(`outlier(candidate: ${outliers.candidate.join(', ')}): a single point may dominate the mean`)
  }
  return {
    verdict,
    baselinePasses,
    candidatePasses,
    baselineStats,
    candidateStats,
    sigma,
    se,
    delta,
    ci,
    test,
    robust,
    outliers,
    warnings,
  }
}

export interface ReplayVerdictRecompute {
  ok: boolean
  reason?: string
  baselinePasses?: number
  candidatePasses?: number
  baselineMean?: number
  candidateMean?: number
  sigma?: number
  se?: number
  delta?: number
  ci?: { low: number; high: number }
  verdict?: string
  baselineUnscored?: boolean
  test?: ReplayTestResult
  significant?: boolean
  minPassDelta?: number | null
  mismatches: string[]
}

/**
 * Recompute a run's verdict and statistics from its recorded samples.
 *
 * New runs (with a recorded `test` block) are recomputed with the same
 * `decideReplayVerdict` that wrote them, so editing `verdict`, `passes`, `delta`
 * or `test.significant` is detectable. Legacy runs without `test` keep the old
 * rules so old evidence is not silently reinterpreted.
 */
export function recomputeReplayVerdict(run: unknown): ReplayVerdictRecompute {
  const record = (run ?? {}) as ReplayRunRecord
  const baselineResults = Array.isArray(record.baseline?.results)
    ? (record.baseline.results as ReplayRecordedSample[])
    : null
  const candidateResults = Array.isArray(record.candidate?.results)
    ? (record.candidate.results as ReplayRecordedSample[])
    : null
  if (!baselineResults || !candidateResults || baselineResults.length === 0 || candidateResults.length === 0) {
    return { ok: false, reason: 'no-results', mismatches: [] }
  }
  const scoreType = typeof record.score === 'string' ? record.score : (record.scoreSpec?.type ?? 'exit')
  const mode = record.scoreSpec?.mode ?? 'binary'
  const baselineScores = baselineResults.map((entry) => Number(entry?.score)).filter((value) => Number.isFinite(value))
  const candidateScores = candidateResults.map((entry) => Number(entry?.score)).filter((value) => Number.isFinite(value))
  const baselineStats = stats(baselineScores)
  const candidateStats = stats(candidateScores)
  const sigma = combinedSigma(baselineStats.sigma, candidateStats.sigma)
  const delta = candidateStats.mean - baselineStats.mean
  const se = standardError(baselineStats.sigma, candidateStats.sigma, baselineStats.n, candidateStats.n)
  const ci = intervalOf(delta, se)
  const baselinePasses = baselineResults.filter((entry) => entry?.score === 1).length
  const candidatePasses = candidateResults.filter((entry) => entry?.score === 1).length
  const isBinarySemantic = scoreType === 'semantic' && mode === 'binary'
  const isRatioSemantic = scoreType === 'semantic' && mode === 'ratio'
  const totalRuns = Number(record.runs ?? 0)
  const recordedTest = record.test && typeof record.test === 'object' ? record.test : null
  let verdict: string
  let test: ReplayTestResult | undefined
  let significant: boolean | undefined
  let recomputedCi = ci
  if (recordedTest) {
    const decision = decideReplayVerdict({
      scoreType,
      mode,
      baselineScores,
      candidateScores,
      runs: totalRuns,
      minEffect: record.minEffect as number | null | undefined,
      minPassDelta: (record.minPassDelta ?? recordedTest.minPassDelta ?? null) as number | null | undefined,
      alpha: recordedTest.alpha,
    })
    verdict = decision.verdict
    test = decision.test
    significant = decision.test.significant
    recomputedCi = decision.ci
  } else if (scoreType === 'exit' || isBinarySemantic) {
    verdict = exitVerdict(baselinePasses, candidatePasses, totalRuns)
  } else if (isRatioSemantic && se === 0) {
    const threshold = Number(record.minEffect ?? 0)
    if (delta > 0 && delta >= threshold) verdict = 'improved'
    else if (delta < 0 && Math.abs(delta) >= threshold) verdict = 'regressed'
    else verdict = 'tie'
  } else {
    verdict = verdictOf(delta, se)
  }
  const baselineUnscored = isBaselineUnscored(record)

  const mismatches: string[] = []
  if (typeof record.verdict === 'string' && record.verdict !== verdict) {
    mismatches.push(`verdict:${record.verdict}!=${verdict}`)
  }
  if (Number.isInteger(totalRuns) && totalRuns > 0 && baselineResults.length !== totalRuns) {
    mismatches.push(`runs:${totalRuns}!=baseline-results-${baselineResults.length}`)
  }
  if (Number.isInteger(totalRuns) && totalRuns > 0 && candidateResults.length !== totalRuns) {
    mismatches.push(`runs:${totalRuns}!=candidate-results-${candidateResults.length}`)
  }
  if (record.passes && typeof record.passes === 'object') {
    const recorded = record.passes as { baseline?: unknown; candidate?: unknown }
    if (typeof recorded.baseline === 'number' && recorded.baseline !== baselinePasses) {
      mismatches.push(`passes.baseline:${recorded.baseline}!=${baselinePasses}`)
    }
    if (typeof recorded.candidate === 'number' && recorded.candidate !== candidatePasses) {
      mismatches.push(`passes.candidate:${recorded.candidate}!=${candidatePasses}`)
    }
  }
  const close = (a: unknown, b: number): boolean =>
    typeof a === 'number' && Number.isFinite(a) && Math.abs(a - b) <= 1e-6
  if (typeof record.delta === 'number' && !close(record.delta, delta)) {
    mismatches.push(`delta:${record.delta}!=${delta.toFixed(6)}`)
  }
  if (typeof record.se === 'number' && !close(record.se, se)) {
    mismatches.push(`se:${record.se}!=${se.toFixed(6)}`)
  }
  if (typeof record.sigma === 'number' && !close(record.sigma, sigma)) {
    mismatches.push(`sigma:${record.sigma}!=${sigma.toFixed(6)}`)
  }
  if (typeof record.baselineUnscored === 'boolean' && record.baselineUnscored !== baselineUnscored) {
    mismatches.push(`baselineUnscored:${record.baselineUnscored}!=${baselineUnscored}`)
  }
  if (recordedTest && typeof recordedTest.significant === 'boolean' && test && recordedTest.significant !== test.significant) {
    mismatches.push(`test.significant:${recordedTest.significant}!=${test.significant}`)
  }
  if (recordedTest && typeof recordedTest.pValue === 'number' && test && typeof test.pValue === 'number' && !close(recordedTest.pValue, test.pValue)) {
    mismatches.push(`test.pValue:${recordedTest.pValue}!=${test.pValue.toFixed(6)}`)
  }
  return {
    ok: true,
    baselinePasses,
    candidatePasses,
    baselineMean: baselineStats.mean,
    candidateMean: candidateStats.mean,
    sigma,
    se,
    delta,
    ci: recomputedCi,
    verdict,
    baselineUnscored,
    ...(test ? { test, significant } : {}),
    ...(record.minPassDelta !== undefined ? { minPassDelta: record.minPassDelta } : {}),
    mismatches,
  }
}

/** Keep the evaluator summary available to callers of this module. */
export { evaluatorSummaryOf }
