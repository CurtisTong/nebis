import { spawnSync } from 'node:child_process'
import path from 'node:path'

import { assertSkillName } from './validate.mjs'

/**
 * Replay runner.
 *
 * The kernel does not think and does not call a model. It executes the two
 * commands a task card provides: baseline and candidate: three times each,
 * scores the output, and writes the readings to replay/runs/. A proposal must
 * cite that kernel-written run id; numbers typed into a proposal are ignored.
 *
 * The commands are user-owned. A card can invoke a test suite or the user's own
 * headless agent; the kernel does not inspect or sandbox them. `nebis replay run`
 * prints that warning before it executes anything.
 */

export class ReplayError extends Error {}

export function validateReplayTask(task, id) {
  if (!task || typeof task !== 'object' || Array.isArray(task)) {
    throw new ReplayError('replay task must be a JSON object')
  }
  if (typeof task.id !== 'string' || task.id !== id) {
    throw new ReplayError(`task file id ${JSON.stringify(task.id)} does not match ${id}`)
  }
  if (typeof task.target !== 'string' || task.target === '') {
    throw new ReplayError('replay task needs a target skill')
  }
  try {
    assertSkillName(task.target)
  } catch (err) {
    throw new ReplayError(err.message)
  }
  if (!task.baseline || typeof task.baseline !== 'object' || typeof task.baseline.cmd !== 'string' || task.baseline.cmd.trim() === '') {
    throw new ReplayError('replay task needs baseline.cmd')
  }
  if (task.candidate != null && (typeof task.candidate !== 'object' || typeof task.candidate.cmd !== 'string' || task.candidate.cmd.trim() === '')) {
    throw new ReplayError('candidate.cmd must be a non-empty string')
  }
  if (task.runs !== undefined && (!Number.isInteger(task.runs) || task.runs < 3 || task.runs > 10)) {
    throw new ReplayError('task.runs must be an integer from 3 to 10')
  }
  if (task.score !== undefined && (typeof task.score !== 'object' || task.score === null || Array.isArray(task.score))) {
    throw new ReplayError('task.score must be an object')
  }
  for (const [label, value] of [
    ['cwd', task.cwd],
    ['baseline.cwd', task.baseline.cwd],
    ['candidate.cwd', task.candidate?.cwd],
  ]) {
    if (value !== undefined && (typeof value !== 'string' || value === '')) {
      throw new ReplayError(`${label} must be a non-empty string`)
    }
  }
  const type = task.score?.type ?? 'exit'
  if (!['exit', 'number'].includes(type)) {
    throw new ReplayError(`unknown score type: ${type}`)
  }
  if (task.timeout_ms !== undefined && (!Number.isInteger(task.timeout_ms) || task.timeout_ms < 1000 || task.timeout_ms > 3600000)) {
    throw new ReplayError('task.timeout_ms must be an integer from 1000 to 3600000')
  }
  return { ...task, score: { ...(task.score ?? {}), type } }
}

export function stats(scores) {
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
export function combinedSigma(baselineSigma, candidateSigma) {
  const b = Number(baselineSigma) || 0
  const c = Number(candidateSigma) || 0
  if (!(b > 0) && !(c > 0)) return 0
  return Math.sqrt((b ** 2 + c ** 2) / 2)
}

export function verdictOf(delta, sigma, multiplier = 2) {
  // A deterministic binary task has zero measured noise, so it cannot show a
  // gain: sigma=0 is a tie, never "improved".
  if (!(sigma > 0)) return 'tie'
  if (delta > multiplier * sigma) return 'improved'
  if (delta < -multiplier * sigma) return 'regressed'
  return 'tie'
}

function scoreOf(task, result) {
  // A command that never really ran cannot be scored. Without this, an
  // ENOBUFS-truncated run was parsed from its partial stdout and looked like a
  // clean measurement with sigma 0.
  if (result.spawnError) return { score: 0, parseError: true, runError: result.spawnError }
  // A command that exited 127 never ran: the shell reached its "command not found"
  // path. Reporting that as "the last non-empty stdout line was not a number" sends
  // the reader to their parsing when the binary is missing — the same wrong-diagnosis
  // failure as calling a pruned log empty.
  if (result.exit === 127) {
    return { score: 0, parseError: true, runError: 'command-not-found(127)' }
  }
  if (result.exit === 126) {
    return { score: 0, parseError: true, runError: 'command-not-runnable(126)' }
  }
  if (task.score.type === 'number') {
    const line = String(result.stdout ?? '')
      .split('\n')
      .filter((entry) => entry.trim() !== '')
      .pop()
    const value = Number(line)
    if (!line || !Number.isFinite(value)) return { score: 0, parseError: true }
    return { score: value, parseError: false }
  }
  const expect = Number.isInteger(task.score.expect) ? task.score.expect : 0
  return { score: result.exit === expect && !result.timedOut ? 1 : 0, parseError: false }
}

/**
 * The shell a replay task's command runs in.
 *
 * `/bin/sh` does not exist on Windows, so `replay run` there failed with ENOENT
 * before the command ever started. `cmd.exe /d /s /c` is the equivalent call;
 * task bodies written for a POSIX shell (pipes, `head -c`) still need adapting,
 * which the README says.
 */
const SHELL =
  process.platform === 'win32'
    ? { file: process.env.ComSpec || 'cmd.exe', args: ['/d', '/s', '/c'] }
    : { file: '/bin/sh', args: ['-c'] }

export function runCommand(cmd, { cwd, timeoutMs }) {
  const started = Date.now()
  let result
  try {
    result = spawnSync(SHELL.file, [...SHELL.args, cmd], {
      cwd,
      timeout: timeoutMs,
      encoding: 'utf8',
      maxBuffer: 8 * 1024 * 1024,
      env: process.env,
    })
  } catch (err) {
    return {
      exit: null,
      signal: null,
      timedOut: false,
      spawnError: err.code ?? 'EUNKNOWN',
      error: err.message,
      durationMs: Date.now() - started,
      stdout: '',
    }
  }
  return {
    exit: result.status,
    signal: result.signal ?? null,
    timedOut: result.error?.code === 'ETIMEDOUT',
    // ENOBUFS means the command produced more than maxBuffer and was killed:
    // whatever landed in stdout is a prefix, not the output.
    spawnError: result.error?.code ?? null,
    error: result.error?.message ?? null,
    durationMs: Date.now() - started,
    stdout: result.stdout ?? '',
  }
}

export function runReplay(task, { cwd, runs }) {
  const base = path.resolve(cwd)
  const taskCwd = path.resolve(base, task.cwd ?? '.')
  const baselineCwd = path.resolve(base, task.baseline.cwd ?? task.cwd ?? '.')
  const candidateCwd = path.resolve(base, task.candidate?.cwd ?? task.baseline.cwd ?? task.cwd ?? '.')
  const timeoutMs = task.timeout_ms ?? 600000
  const totalRuns = runs ?? task.runs ?? 3
  const baselineCmd = task.baseline.cmd
  const candidateCmd = task.candidate?.cmd ?? baselineCmd

  const runOne = (cmd, runCwd) => {
    const command = runCommand(cmd, { cwd: runCwd, timeoutMs })
    return { ...command, ...scoreOf(task, command) }
  }

  const baselineResults = []
  const candidateResults = []
  for (let i = 0; i < totalRuns; i += 1) baselineResults.push(runOne(baselineCmd, baselineCwd))
  for (let i = 0; i < totalRuns; i += 1) candidateResults.push(runOne(candidateCmd, candidateCwd))

  // A `number` task whose command never prints a parseable last line scores 0
  // on every run: sigma 0, verdict tie, forever. Say so instead of leaving the
  // reader to guess why the task never improves.
  // Only runs that actually executed can have a parse problem; a run that never
  // ran is already reported below, and counting it twice says nothing new.
  const failedRuns = [...baselineResults, ...candidateResults].filter((entry) => entry.runError)
  const parseErrors =
    baselineResults.filter((entry) => entry.parseError && !entry.runError).length +
    candidateResults.filter((entry) => entry.parseError && !entry.runError).length
  const warnings = []
  if (failedRuns.length > 0) {
    const codes = [...new Set(failedRuns.map((entry) => entry.runError))]
    const reasons = codes.map((code) => {
      if (code === 'ENOBUFS') return 'output exceeded the 8 MiB capture limit'
      if (code === 'ETIMEDOUT') return 'timed out'
      // Exit 127 through a shell is "no such command", not a kernel failure: say
      // which so the reader fixes the task card rather than the harness.
      if (code === 'command-not-found(127)') return 'the shell could not find the command (exit 127)'
      if (code === 'command-not-runnable(126)') return 'the command is not executable (exit 126)'
      return `could not be executed (${code})`
    })
    warnings.push(
      `command-did-not-run(${failedRuns.length}/${totalRuns * 2} runs): ${reasons.join('; ')}`,
    )
  }
  if (parseErrors > 0) {
    warnings.push(
      task.score.type === 'number'
        ? `score-unparsed(${parseErrors}/${totalRuns * 2} runs): the last non-empty stdout line was not a number`
        : `score-unparsed(${parseErrors}/${totalRuns * 2} runs)`,
    )
  }

  const baselineStats = stats(baselineResults.map((entry) => entry.score))
  const candidateStats = stats(candidateResults.map((entry) => entry.score))
  const sigma = combinedSigma(baselineStats.sigma, candidateStats.sigma)
  const delta = candidateStats.mean - baselineStats.mean
  const verdict = verdictOf(delta, sigma)

  return {
    runs: totalRuns,
    score: task.score.type,
    target: task.target,
    cwd: taskCwd,
    baseline: {
      cmd: baselineCmd,
      cwd: baselineCwd,
      ...baselineStats,
      results: baselineResults.map(
        ({ exit, signal, timedOut, durationMs, score, parseError, error, runError }) => ({
          exit,
          signal,
          timedOut,
          durationMs,
          score,
          parseError,
          runError: runError ?? null,
          error,
        }),
      ),
    },
    candidate: {
      cmd: candidateCmd,
      cwd: candidateCwd,
      ...candidateStats,
      results: candidateResults.map(
        ({ exit, signal, timedOut, durationMs, score, parseError, error, runError }) => ({
          exit,
          signal,
          timedOut,
          durationMs,
          score,
          parseError,
          runError: runError ?? null,
          error,
        }),
      ),
    },
    sigma,
    warnings,
    parseErrors,
    sigmaBaseline: baselineStats.sigma,
    sigmaCandidate: candidateStats.sigma,
    delta,
    verdict,
  }
}
