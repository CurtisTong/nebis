/**
 * Replay run trust evaluation (blockers and baseline scoring).
 */
/**
 * The warning that makes a run unusable as a measurement, or null.
 *
 * Two kinds are distinguished because the reader has to fix different things: a
 * command that never started (missing binary, timeout, truncated output) versus
 * one that ran and failed. `passesGate` refuses by the same names, and the
 * selection guard skips these runs when it counts attempts: a re-run after a
 * broken invocation is not a second measurement of the same thing.
 */
export function runBlocker(run: any) {
  const warnings = Array.isArray(run?.warnings) ? run.warnings : []
  const dead = warnings.find((w: any) => typeof w === 'string' && w.startsWith('command-did-not-run('))
  if (dead) return { label: 'replay-command-did-not-run', warning: dead }
  const failed = warnings.find((w: any) => typeof w === 'string' && w.startsWith('command-failed('))
  if (failed) return { label: 'replay-command-failed', warning: failed }
  // A number task whose last stdout line was not a number scored it as 0.
  // That zero is not a measurement of the change: left in the mean and sigma,
  // a parse failure can manufacture the variance a low baseline needs to look
  // like an improvement. The warning is the run's own record of that failure.
  const unparsed = warnings.find((w: any) => typeof w === 'string' && w.startsWith('score-unparsed('))
  if (unparsed) return { label: 'replay-score-unparsed', warning: unparsed }
  if (Number(run?.parseErrors) > 0) {
    return { label: 'replay-score-unparsed', warning: `score-unparsed(${Number(run.parseErrors)} runs)` }
  }
  // 标准输入卡即使基线有得分也要核对。门禁、挑选检查和窗口统计使用同一判据。
  if (run?.input === 'artifact-stdin') {
    if (!validArtifactInputs(run)) {
      return { label: 'replay-baseline-unmeasured', warning: 'artifact-stdin input receipts do not match' }
    }
    if (run.targetHash !== null && run.baselineHash !== run.targetHash) {
      return { label: 'replay-baseline-unmeasured', warning: 'baseline artifact does not match targetHash' }
    }
  }
  return null
}

function validArtifactInputs(run: any) {
  const { baseline, candidate, baselineHash, candidateHash, runs } = run
  if (run.score !== 'exit' || !baseline?.cmd || baseline.cmd !== candidate?.cmd || baseline.cwd !== candidate.cwd) return false
  if (baselineHash === candidateHash) return false
  const verified = (side: any, hash: any) => {
    if (typeof hash !== 'string' || !/^[a-f0-9]{12}$/.test(hash)) return false
    if (!Array.isArray(side.results) || side.results.length !== runs) return false
    return side.results.every((sample: any) =>
      sample?.inputHash === hash && !sample.runError && !sample.timedOut && !sample.parseError &&
      (sample.exit === 0 || sample.exit === 1) && sample.score === 1 - sample.exit,
    )
  }
  return verified(baseline, baselineHash) && verified(candidate, candidateHash)
}

// 旧回放没有标记。普通卡已执行的零分仍计入尝试次数，但不能作为可比较的基线。
export function isBaselineUnscored(run: any) {
  if (run.baselineUnscored === true) return true
  if (run.input === 'artifact-stdin') return false
  const results = run.baseline?.results
  if (Array.isArray(results) && results.length > 0) {
    if (results.every((entry: any) => entry?.runError)) return false
    if (results.every((entry: any) => entry?.score === 0)) return true
  }
  return run.score === 'exit' && run.passes?.baseline === 0
}
