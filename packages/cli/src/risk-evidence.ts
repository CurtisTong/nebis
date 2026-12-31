/**
 * Replay run trust evaluation (blockers and baseline scoring).
 */
import type { ReplayRecordedSample, ReplayRunRecord, ReplayRunSide } from './replay-contract.js'
import { evaluatorSummaryOf } from './replay-contract.js'

export interface RunBlocker {
  label: string
  warning: string
}

/**
 * The warning that makes a run unusable as a measurement, or null.
 *
 * Two kinds are distinguished because the reader has to fix different things: a
 * command that never started (missing binary, timeout, truncated output) versus
 * one that ran and failed. `passesGate` refuses by the same names, and the
 * selection guard skips these runs when it counts attempts: a re-run after a
 * broken invocation is not a second measurement of the same thing.
 */
export function runBlocker(run: unknown): RunBlocker | null {
  const record = (run ?? {}) as ReplayRunRecord
  const warnings = Array.isArray(record.warnings) ? record.warnings : []
  const inputChanged = warnings.find(
    (w): w is string => typeof w === 'string' && w.startsWith('replay-input-changed-during-run'),
  )
  if (inputChanged) return { label: 'replay-input-changed-during-run', warning: inputChanged }
  const dead = warnings.find((w): w is string => typeof w === 'string' && w.startsWith('command-did-not-run('))
  if (dead) return { label: 'replay-command-did-not-run', warning: dead }
  const failed = warnings.find((w): w is string => typeof w === 'string' && w.startsWith('command-failed('))
  if (failed) return { label: 'replay-command-failed', warning: failed }
  // A number task whose last stdout line was not a number scored it as 0.
  // That zero is not a measurement of the change: left in the mean and sigma,
  // a parse failure can manufacture the variance a low baseline needs to look
  // like an improvement. The warning is the run's own record of that failure.
  const unparsed = warnings.find((w): w is string => typeof w === 'string' && w.startsWith('score-unparsed('))
  if (unparsed) return { label: 'replay-score-unparsed', warning: unparsed }
  if (Number(record?.parseErrors) > 0) {
    return { label: 'replay-score-unparsed', warning: `score-unparsed(${Number(record.parseErrors)} runs)` }
  }
  // 标准输入卡即使基线有得分也要核对。门禁、挑选检查和窗口统计使用同一判据。
  if (record?.input === 'artifact-stdin') {
    if (!validArtifactInputs(record)) {
      return { label: 'replay-baseline-unmeasured', warning: 'artifact-stdin input receipts do not match' }
    }
    if (record.targetHash !== null && record.baselineHash !== record.targetHash) {
      return { label: 'replay-baseline-unmeasured', warning: 'baseline artifact does not match targetHash' }
    }
  }
  return null
}

function validArtifactInputs(run: ReplayRunRecord): boolean {
  const { baseline, candidate, baselineHash, candidateHash, runs } = run
  if (run.score !== 'exit' || !baseline?.cmd || baseline.cmd !== candidate?.cmd || baseline?.cwd !== candidate?.cwd) return false
  if (baselineHash === candidateHash) return false
  const verified = (side: ReplayRunSide, hash: unknown): boolean => {
    if (typeof hash !== 'string' || !/^[a-f0-9]{12}$/.test(hash)) return false
    const results = side.results
    if (!Array.isArray(results) || results.length !== runs) return false
    return results.every((sample: ReplayRecordedSample) =>
      sample?.inputHash === hash && !sample.runError && !sample.timedOut && !sample.parseError &&
      (sample.exit === 0 || sample.exit === 1) && sample.score === 1 - sample.exit,
    )
  }
  return verified(baseline as ReplayRunSide, baselineHash) && verified(candidate as ReplayRunSide, candidateHash)
}

// 旧回放没有标记。普通卡已执行的零分仍计入尝试次数，但不能作为可比较的基线。
//
// SPEC-23: a baseline that executed every sample and produced a valid evaluator
// receipt has been *measured*, even when it scored 0/n. Only "never ran /
// timed out / no receipt" is unscored. This is what lets a genuine non-stdin
// 0/3 -> 3/3 exit card pass without weakening the hollow-card refusal: a card
// with no valid contract still has no receipt and stays unscored.
export function isBaselineUnscored(run: unknown): boolean {
  const record = run as ReplayRunRecord
  if (record.baselineUnscored === true) return true
  if (record.input === 'artifact-stdin') return false
  const results = record.baseline?.results
  const evaluator = evaluatorSummaryOf(record)
  // A valid receipt from an independent, kernel-executed evaluator on both
  // sides means the baseline executed and was measured, even when its recorded
  // samples are not present (for example the replay metadata `passesGate`
  // receives from `proposal show`). Candidate-only evaluators do not measure
  // the baseline.
  if (
    evaluator.ok === true &&
    evaluator.evidenceLevel === 'independent' &&
    evaluator.kernelExecuted === true &&
    evaluator.executionScope !== 'candidate-only'
  ) {
    return false
  }
  if (Array.isArray(results) && results.length > 0) {
    if (results.every((entry) => entry?.runError || entry?.timedOut || entry?.spawnError)) return true
    if (results.every((entry) => entry?.score === 0)) return true
  }
  return record.score === 'exit' && record.passes?.baseline === 0
}
