/**
 * Replay baseline statistics and two-standard-error verdict decisions.
 */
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
 * candidate pass on its mean alone: with `number` scoring, baseline
 * [1,2,3] (sigma 1) and candidate [100,0,0] (sigma 57.7) showed delta 31,
 * cleared 2 x 1, and were written down as `improved`. The candidate is the
 * change under test, so its variance belongs in the noise floor. Pooling the
 * two sample variances is the standard estimator for a difference of means.
 */
export function combinedSigma(baselineSigma: number, candidateSigma: number) {
  const b = Number(baselineSigma) || 0
  const c = Number(candidateSigma) || 0
  if (!(b > 0) && !(c > 0)) return 0
  return Math.sqrt((b ** 2 + c ** 2) / 2)
}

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
 * so a clean sweep measured sigma 0 and was recorded as a `tie` — the one result
 * that proves the change worked (0/3 → 3/3 was a tie). Pass counts are exact, so
 * the rule is too: the candidate sweeping every run against a baseline that did
 * not is an improvement; the mirror is a regression; anything in between stays a
 * tie, because with three runs 1/3 → 2/3 is not evidence either way.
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
 * The 2σ rule compared the difference against a *pooled standard deviation*,
 * which has no term for how many samples produced it: three runs and ten runs
 * were judged by the same threshold, so more evidence did not make the same gain
 * more convincing. The standard error divides each variance by its own sample
 * size, which is the quantity a difference of means actually has.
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
