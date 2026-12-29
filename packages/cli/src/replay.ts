/**
 * Replay runner.
 *
 * The kernel does not think and does not call a model. It executes the two
 * commands a task card provides: baseline and candidate: three times each,
 * scores the output, and writes the readings to replay/runs/. A proposal must
 * cite that kernel-written run id; numbers typed into a proposal are ignored.
 *
 * The commands are user-owned. A card can invoke a test suite or the user's own
 * headless agent; the kernel does not inspect the command text, and it does not
 * sandbox the process. What it does do is bound what the command can read:
 *
 *   - the environment is an allowlist, not `process.env`. A card that needs one
 *     more variable names it in `env_allow`; a card that needs a fixed value sets
 *     it in `env`. Names that look like credentials are dropped from the default
 *     set, so a replay command cannot read a token it was not given.
 *   - the card itself is hashed (`taskHash`), so the run records the exact
 *     commands that produced its numbers. Editing the card afterwards makes the
 *     run stale, which `propose` reports and the gate refuses.
 *
 * `nebis replay run` prints that warning before it executes anything.
 */

import { spawnSync, type SpawnSyncReturns } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { dockerExtraArgError, evaluateReplayIsolation, isBaselineUnscored } from './risk.js'
import { sha256Bytes } from './util.js'
import { assertSkillName } from './validate.js'
import { ReplayError } from './replay-error.js'
import { resolveReplayPath } from './replay-path.js'
import {
  ENV_NAME,
  buildReplayEnv,
  canonicalJson,
  computeContractHashes,
  environmentDigest,
  environmentHash,
  evaluatorScoreSpec,
  isSecretName,
  replayTaskHash,
  verifyReplayContract,
  type NormalizedReplayTask,
  type ReplayCommandResult,
  type ReplayRunRecord,
  type ReplaySampleResult,
  type ReplayScoreOutcome,
  type ReplayTask,
  type ReplayTaskSide,
} from './replay-contract.js'
import { evaluateSemanticScore, validateSemanticScore } from './replay-semantic.js'
import { copySnapshot, normalizeSnapshotSpec } from './replay-snapshot.js'
import { DOCKER_IMAGE, dockerArgs, dockerSecurityBaseline, type ResolvedExecutor } from './replay-docker.js'
import { assertDockerAvailable, resolveEffectiveReplayPolicy, type DockerProbe } from './replay-policy.js'
import { combinedSigma, exitVerdict, intervalOf, standardError, stats, verdictOf } from './replay-stats.js'

export { ReplayError } from './replay-error.js'
export * from './replay-path.js'
export * from './replay-contract.js'
export * from './verification-contract.js'
export * from './replay-docker.js'
export * from './replay-policy.js'
export * from './replay-stats.js'

export function validateReplayTask(input: unknown, id: unknown): NormalizedReplayTask {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new ReplayError('replay task must be a JSON object')
  }
  const task = input as ReplayTask
  if (typeof task.id !== 'string' || task.id !== id) {
    throw new ReplayError(`task file id ${JSON.stringify(task.id)} does not match ${id}`)
  }
  if (typeof task.target !== 'string' || task.target === '') {
    throw new ReplayError('replay task needs a target skill')
  }
  try {
    assertSkillName(task.target)
  } catch (err) {
    const failure = err as Error
    throw new ReplayError(failure.message)
  }
  if (!task.baseline || typeof task.baseline !== 'object' || typeof task.baseline.cmd !== 'string' || task.baseline.cmd.trim() === '') {
    throw new ReplayError('replay task needs baseline.cmd')
  }
  if (task.candidate != null && (typeof task.candidate !== 'object' || typeof task.candidate.cmd !== 'string' || task.candidate.cmd.trim() === '')) {
    throw new ReplayError('candidate.cmd must be a non-empty string')
  }
  // The file holding the body the candidate command is meant to test. Optional
  // here because a run is also useful on its own, but the gate refuses a skill
  // proposal whose run did not name one: a number about "a candidate" is not
  // evidence about *this* candidate.
  if (
    task.candidate?.artifact !== undefined &&
    (typeof task.candidate.artifact !== 'string' || task.candidate.artifact.trim() === '')
  ) {
    throw new ReplayError('candidate.artifact must be a non-empty string')
  }
  if (task.runs !== undefined && (!Number.isInteger(task.runs) || task.runs < 3 || task.runs > 10)) {
    throw new ReplayError('task.runs must be an integer from 3 to 10')
  }
  if (task.score !== undefined && (typeof task.score !== 'object' || task.score === null || Array.isArray(task.score))) {
    throw new ReplayError('task.score must be an object')
  }
  if (task.score?.allow_nonzero_exit !== undefined && typeof task.score.allow_nonzero_exit !== 'boolean') {
    throw new ReplayError('score.allow_nonzero_exit must be true or false')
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
  if (!['exit', 'number', 'semantic'].includes(type)) {
    throw new ReplayError(`unknown score type: ${type}`)
  }
  if (type === 'semantic') {
    validateSemanticScore(task.score)
  }
  // 仅此模式由内核替换输入。普通卡仍不能把同一条命令重复执行当作正文对照。
  if (task.input === 'artifact-stdin') {
    if (type !== 'exit' || (task.score?.expect !== undefined && task.score.expect !== 0)) {
      throw new ReplayError('artifact-stdin requires exit scoring with expect 0')
    }
    if (typeof task.baseline.artifact !== 'string' || !task.baseline.artifact.trim()) {
      throw new ReplayError('artifact-stdin needs baseline.artifact')
    }
    if (!task.candidate?.artifact) throw new ReplayError('artifact-stdin needs candidate.artifact')
    if (task.baseline.cmd !== task.candidate.cmd) {
      throw new ReplayError('artifact-stdin requires identical baseline.cmd and candidate.cmd')
    }
  } else if (task.candidate?.artifact && task.baseline.cmd === task.candidate.cmd) {
    throw new ReplayError(
      'baseline.cmd and candidate.cmd are the same command — a card like that measures nothing about the change',
    )
  }
  // A smallest gain worth adopting is a property of the *measurement*, so it
  // lives on the card and travels into the run: a gate that read it from the
  // proposal could be talked out of it by the agent that wrote the proposal.
  if (task.min_effect !== undefined) {
    if (typeof task.min_effect !== 'number' || !Number.isFinite(task.min_effect) || task.min_effect <= 0) {
      throw new ReplayError('task.min_effect must be a positive number')
    }
    const isContinuous = type === 'number' || (type === 'semantic' && task.score?.mode === 'ratio')
    if (!isContinuous) {
      throw new ReplayError('task.min_effect only applies to a number card (or semantic ratio card): a pass/fail card has no effect size')
    }
  }
  if (task.timeout_ms !== undefined && (!Number.isInteger(task.timeout_ms) || task.timeout_ms < 1000 || task.timeout_ms > 3600000)) {
    throw new ReplayError('task.timeout_ms must be an integer from 1000 to 3600000')
  }
  // The two ways a card may widen the allowlist. Both are bounded: an
  // unbounded env block is a way to smuggle a whole environment into a run.
  if (task.env !== undefined) {
    if (!task.env || typeof task.env !== 'object' || Array.isArray(task.env)) {
      throw new ReplayError('task.env must be an object of NAME: "value" pairs')
    }
    const names = Object.keys(task.env)
    if (names.length > 32) throw new ReplayError('task.env may set at most 32 variables')
    for (const [name, value] of Object.entries(task.env)) {
      if (!ENV_NAME.test(name)) throw new ReplayError(`task.env has an invalid variable name: ${JSON.stringify(name)}`)
      if (typeof value !== 'string') throw new ReplayError(`task.env.${name} must be a string`)
      if (value.length > 4096) throw new ReplayError(`task.env.${name} is longer than 4096 characters`)
    }
  }
  if (task.env_allow !== undefined) {
    if (!Array.isArray(task.env_allow) || task.env_allow.length > 32) {
      throw new ReplayError('task.env_allow must be an array of at most 32 variable names')
    }
    for (const name of task.env_allow) {
      if (typeof name !== 'string' || !ENV_NAME.test(name)) {
        throw new ReplayError(`task.env_allow has an invalid variable name: ${JSON.stringify(name)}`)
      }
    }
  }
  // An executor is a task-level choice: this card may need a toolchain the host
  // does not have, or a team may require isolation for every measurement.
  if (task.executor !== undefined) {
    const exec = task.executor
    if (!exec || typeof exec !== 'object' || Array.isArray(exec)) {
      throw new ReplayError('task.executor must be an object')
    }
    if (typeof exec.type !== 'string' || !['local', 'docker'].includes(exec.type)) {
      throw new ReplayError(`unknown task.executor.type: ${JSON.stringify(exec.type)} (expected local or docker)`)
    }
    if (exec.type === 'docker') {
      // The image may come from `REPLAY_IMAGE` instead, so a card is allowed to
      // name only the executor; `resolveExecutor` is the place that requires one.
      if (exec.image !== undefined && (typeof exec.image !== 'string' || !DOCKER_IMAGE.test(exec.image))) {
        throw new ReplayError(
          `task.executor.image must be an image reference like node:22-alpine (got ${JSON.stringify(exec.image)})`,
        )
      }
      if (exec.network !== undefined && (typeof exec.network !== 'string' || !['none', 'bridge', 'host'].includes(exec.network))) {
        throw new ReplayError('task.executor.network must be none, bridge or host')
      }
      if (exec.mount !== undefined && (typeof exec.mount !== 'string' || !['ro', 'snapshot', 'rw'].includes(exec.mount))) {
        throw new ReplayError('task.executor.mount must be ro, snapshot or rw')
      }
      if (exec.args !== undefined) {
        const argErr = dockerExtraArgError(exec.args)
        if (argErr) throw new ReplayError(argErr)
      }
      normalizeSnapshotSpec(exec.snapshot)
    }
  }
  if (task.contract !== undefined) {
    const c = task.contract
    if (!c || typeof c !== 'object' || Array.isArray(c)) {
      throw new ReplayError('task.contract must be an object')
    }
    for (const key of Object.keys(c)) {
      if (!['fixturePaths', 'evaluatorPath', 'evaluatorVersion'].includes(key)) {
        throw new ReplayError(`task.contract has unknown key ${JSON.stringify(key)}`)
      }
    }
    if (c.fixturePaths !== undefined) {
      if (!Array.isArray(c.fixturePaths) || c.fixturePaths.length > 32) {
        throw new ReplayError('task.contract.fixturePaths must be an array of at most 32 relative paths')
      }
      for (const rel of c.fixturePaths) {
        if (typeof rel !== 'string' || !rel.trim() || path.isAbsolute(rel) || rel.split(/[\\/]/).includes('..')) {
          throw new ReplayError(`task.contract.fixturePaths contains invalid path: ${JSON.stringify(rel)}`)
        }
      }
    }
    if (c.evaluatorPath !== undefined) {
      if (
        typeof c.evaluatorPath !== 'string' ||
        !c.evaluatorPath.trim() ||
        path.isAbsolute(c.evaluatorPath) ||
        c.evaluatorPath.split(/[\\/]/).includes('..')
      ) {
        throw new ReplayError(`task.contract.evaluatorPath is invalid: ${JSON.stringify(c.evaluatorPath)}`)
      }
    }
    if (c.evaluatorVersion !== undefined) {
      if (typeof c.evaluatorVersion !== 'string' || !c.evaluatorVersion.trim() || c.evaluatorVersion.length > 64) {
        throw new ReplayError('task.contract.evaluatorVersion must be a non-empty string (<= 64 chars)')
      }
    }
  }
  return { ...task, score: { ...(task.score ?? {}), type } } as NormalizedReplayTask
}

function scoreOf(task: NormalizedReplayTask, result: ReplayCommandResult, inputDigest: string | undefined): ReplayScoreOutcome {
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
  if (inputDigest) {
    // 只接受明确的通过或未通过。回执能核对字节，但不能证明检查器的判定依据。
    if (result.exit !== 0 && result.exit !== 1) {
      const runError = result.exit === null ? `terminated-by-signal(${result.signal})` : `checker-exit(${result.exit})`
      return { score: 0, parseError: true, runError }
    }
    if (result.stdout.trim() !== inputDigest) {
      return { score: 0, parseError: true, runError: 'artifact-digest-mismatch' }
    }
    return { score: result.exit === 0 ? 1 : 0, parseError: false, inputHash: inputDigest.slice(0, 12) }
  }
  if (task.score.type === 'number') {
    // A number printed by a command that failed is not a measurement of the
    // change. `echo 99; exit 1` used to score 99 on every run, so a candidate
    // that never succeeded could clear the gate — the exit status is part of
    // the measurement, not an implementation detail of the card. A card whose
    // metric genuinely survives a non-zero exit (a test run that prints a
    // coverage number and fails) opts in with `score.allow_nonzero_exit`.
    if (result.exit !== 0 && task.score.allow_nonzero_exit !== true) {
      return {
        score: 0,
        parseError: true,
        runError:
          result.exit === null
            ? `terminated-by-signal(${result.signal ?? 'unknown'})`
            : `non-zero-exit(${result.exit})`,
      }
    }
    const line = String(result.stdout ?? '')
      .split('\n')
      .filter((entry) => entry.trim() !== '')
      .pop()
    const value = Number(line)
    if (!line || !Number.isFinite(value)) return { score: 0, parseError: true }
    return { score: value, parseError: false }
  }
  if (task.score.type === 'semantic') {
    if (result.exit !== 0 && task.score.allow_nonzero_exit !== true) {
      return {
        score: 0,
        parseError: true,
        runError:
          result.exit === null
            ? `terminated-by-signal(${result.signal ?? 'unknown'})`
            : `non-zero-exit(${result.exit})`,
      }
    }
    if (result.timedOut) return { score: 0, parseError: true, runError: 'ETIMEDOUT' }
    return evaluateSemanticScore(result.stdout, task.score)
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

export interface RunCommandOptions {
  cwd: string
  timeoutMs: number
  env?: NodeJS.ProcessEnv
  executor?: ResolvedExecutor
  input?: string | Buffer
}

export function runCommand(
  cmd: string,
  { cwd, timeoutMs, env = process.env, executor = { type: 'local' }, input }: RunCommandOptions,
): ReplayCommandResult {
  const started = Date.now()
  let result: SpawnSyncReturns<string>
  const containerName =
    executor.type === 'docker'
      ? `nebis-replay-${process.pid}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`
      : null
  const invocation =
    executor.type === 'docker'
      ? {
          file: 'docker',
          args: dockerArgs({
            cwd,
            image: executor.image,
            network: executor.network,
            envNames: Object.keys(env),
            extraArgs: executor.args,
            stdin: input !== undefined,
            mount: executor.mount ?? 'rw',
            mountSource: executor.mountSource ?? cwd,
            containerName,
            cmd,
          }),
        }
      : { file: SHELL.file, args: [...SHELL.args, cmd] }
  try {
    result = spawnSync(invocation.file, invocation.args, {
      cwd,
      input,
      timeout: timeoutMs,
      encoding: 'utf8',
      maxBuffer: 8 * 1024 * 1024,
      // The caller decides; `runReplay` passes the allowlist from `buildReplayEnv`.
      // For docker this is the docker CLI's own environment, which is how
      // `--env NAME` finds the value without it appearing in the arguments.
      env,
    })
  } catch (err) {
    const failure = err as NodeJS.ErrnoException
    return {
      exit: null,
      signal: null,
      timedOut: false,
      spawnError: failure.code ?? 'EUNKNOWN',
      error: failure.message,
      durationMs: Date.now() - started,
      stdout: '',
    }
  }
  // `docker run` reports "the container never started" as 125, and its reason is
  // on stderr — a missing image, a stopped daemon, a bad mount. Keeping the tail
  // of stderr is what lets the run say which instead of "exit 125".
  const stderrTail =
    executor.type === 'docker' && typeof result.stderr === 'string' && result.stderr.trim() !== ''
      ? String(result.stderr).trim().split('\n').slice(-1)[0].slice(0, 300)
      : null
  const errorCode = (result.error as NodeJS.ErrnoException | undefined)?.code ?? null
  // When `docker run` times out, killing the CLI process does NOT stop the
  // detached container or background child processes inside it. Force-remove
  // the named container so no orphan process survives the replay run.
  if (executor.type === 'docker' && containerName && errorCode === 'ETIMEDOUT') {
    try {
      spawnSync('docker', ['rm', '-f', containerName], { timeout: 5000, stdio: 'ignore' })
    } catch {
      /* best-effort cleanup */
    }
  }
  const spawnError =
    (executor.type === 'docker' && errorCode === 'ENOENT' ? 'docker-missing(ENOENT)' : errorCode) ??
    (executor.type === 'docker' && result.status === 125
      ? 'docker-failed(125)'
      : executor.type === 'docker' && result.status === 137
        ? 'docker-oom(137)'
        : null)
  return {
    exit: result.status,
    signal: result.signal ?? null,
    timedOut: errorCode === 'ETIMEDOUT',
    // ENOBUFS means the command produced more than maxBuffer and was killed:
    // whatever landed in stdout is a prefix, not the output.
    spawnError,
    error: result.error?.message ?? stderrTail ?? null,
    durationMs: Date.now() - started,
    stdout: result.stdout ?? '',
  }
}


export interface RunReplayOptions {
  cwd: string
  runs?: number
  parentEnv?: NodeJS.ProcessEnv
  config?: Record<string, unknown>
  checkDocker?: boolean
  dockerProbe?: DockerProbe
}

interface ReplayArtifact {
  bytes: Buffer
  digest: string
  hash: string
}

export function runReplay(
  task: NormalizedReplayTask,
  { cwd, runs, parentEnv = process.env, config = {}, checkDocker = false, dockerProbe }: RunReplayOptions = {} as RunReplayOptions,
): ReplayRunRecord {
  const base = fs.realpathSync(path.resolve(cwd))
  const taskCwd = resolveReplayPath(base, task.cwd ?? '.', 'task.cwd')
  const baselineCwd = resolveReplayPath(base, task.baseline.cwd ?? task.cwd ?? '.', 'baseline.cwd')
  const candidateCwd = resolveReplayPath(base, task.candidate?.cwd ?? task.baseline.cwd ?? task.cwd ?? '.', 'candidate.cwd')
  const timeoutMs = task.timeout_ms ?? 600000
  const totalRuns = runs ?? task.runs ?? 3
  const baselineCmd = task.baseline.cmd
  const candidateCmd = task.candidate?.cmd ?? baselineCmd

  // 两份正文都在执行前读取，路径相对项目根目录。所有轮次使用同一份字节快照。
  const paired = task.input === 'artifact-stdin'
  if (paired && baselineCwd !== candidateCwd) throw new ReplayError('artifact-stdin requires the same cwd')
  const readArtifact = (side: 'baseline' | 'candidate'): ReplayArtifact => {
    const sideTask = task[side] as ReplayTaskSide
    const artifact = resolveReplayPath(base, sideTask.artifact, `${side}.artifact`)
    let bytes: Buffer
    try {
      if (paired && !fs.statSync(artifact).isFile()) throw new Error('not a regular file')
      bytes = fs.readFileSync(artifact)
    } catch (err) {
      const failure = err as NodeJS.ErrnoException
      throw new ReplayError(`${side} artifact could not be read: ${artifact} (${failure.code ?? failure.message})`)
    }
    if (paired && !bytes.toString('utf8').trim()) throw new ReplayError(`${side} artifact is empty: ${artifact}`)
    const digest = sha256Bytes(bytes)
    return { bytes, digest, hash: digest.slice(0, 12) }
  }
  const baseline = paired ? readArtifact('baseline') : null
  const candidate = task.candidate?.artifact ? readArtifact('candidate') : null
  if (paired && baseline!.hash === candidate!.hash) {
    throw new ReplayError('baseline and candidate artifacts must have different contents')
  }

  // What the command may read. Same for both variants on purpose: a comparison
  // whose two sides saw different environments is not a comparison.
  const { env, passed, explicit } = buildReplayEnv(task, parentEnv)
  // Resolve effective execution policy before any process is spawned.
  const { executor, effectivePolicy, effectivePolicyHash } = resolveEffectiveReplayPolicy(task, config)
  if (checkDocker && executor.type === 'docker' && effectivePolicy.requireIsolation) {
    assertDockerAvailable(dockerProbe)
  }

  const runOne = (cmd: string, runCwd: string, artifact: ReplayArtifact | null): ReplaySampleResult => {
    const run = (effectiveExecutor: ResolvedExecutor): ReplaySampleResult => {
      const command = runCommand(cmd, { cwd: runCwd, timeoutMs, env, executor: effectiveExecutor, input: artifact?.bytes })
      return { ...command, ...scoreOf(task, command, artifact?.digest) }
    }
    if (executor.type === 'docker' && executor.mount === 'snapshot') {
      // Every baseline and candidate sample gets its own clean copy. Reusing one
      // snapshot across runs lets an earlier sample's writes contaminate later
      // measurements (and leaks state between the two variants).
      const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nebis-replay-snapshot-'))
      try {
        const workspace = path.join(root, 'workspace')
        copySnapshot(runCwd, workspace, executor.snapshot)
        return run({ ...executor, mountSource: workspace })
      } finally {
        try { fs.rmSync(root, { recursive: true, force: true }) } catch { /* temp cleanup */ }
      }
    }
    return run(executor)
  }

  // Interleaved, not "all baseline then all candidate": a machine that gets
  // busier or a cache that warms between the two blocks shows up as a difference
  // between the variants. Running them in turn gives any drift to both sides.
  const baselineResults: ReplaySampleResult[] = []
  const candidateResults: ReplaySampleResult[] = []
  const order: string[] = []
  for (let i = 0; i < totalRuns; i += 1) {
    baselineResults.push(runOne(baselineCmd, baselineCwd, baseline))
    order.push('baseline')
    candidateResults.push(runOne(candidateCmd, candidateCwd, paired ? candidate : null))
    order.push('candidate')
  }

  // A `number` task whose command never prints a parseable last line scores 0
  // on every run: sigma 0, verdict tie, forever. Say so instead of leaving the
  // reader to guess why the task never improves.
  // Only runs that actually executed can have a parse problem; a run that never
  // ran is already reported below, and counting it twice says nothing new.
  const failedRuns = [...baselineResults, ...candidateResults].filter(
    (entry): entry is ReplaySampleResult & { runError: string } => Boolean(entry.runError),
  )
  const parseErrors =
    baselineResults.filter((entry) => entry.parseError && !entry.runError).length +
    candidateResults.filter((entry) => entry.parseError && !entry.runError).length
  const warnings: string[] = []
  if (failedRuns.length > 0) {
    // A failing command is not a command that never ran. Both are unusable as
    // measurements, but the reader has to fix different things: a missing binary
    // versus a command that exits non-zero and prints a number anyway. The gate
    // reads the prefix, so the two get their own warning and their own reason.
    const describe = (code: string): string => {
      if (code === 'ENOBUFS') return 'output exceeded the 8 MiB capture limit'
      if (code === 'ETIMEDOUT') return 'timed out'
      // Exit 127 through a shell is "no such command", not a kernel failure: say
      // which so the reader fixes the task card rather than the harness.
      if (code === 'command-not-found(127)') return 'the shell could not find the command (exit 127)'
      if (code === 'command-not-runnable(126)') return 'the command is not executable (exit 126)'
      if (code === 'artifact-digest-mismatch') return 'artifact-stdin expects only the SHA-256 digest of stdin on stdout'
      if (code.startsWith('checker-exit(')) return `${code}: artifact-stdin expects exit 0 or 1`
      if (code.startsWith('non-zero-exit(')) {
        return `the command exited ${code.slice('non-zero-exit('.length, -1)}, and a number printed by a failing run is not a measurement`
      }
      if (code.startsWith('terminated-by-signal(')) {
        return `the command was killed by ${code.slice('terminated-by-signal('.length, -1)}`
      }
      return `could not be executed (${code})`
    }
    const countOf = (codes: readonly string[]) => failedRuns.filter((entry) => codes.includes(entry.runError)).length
    const codes = [...new Set(failedRuns.map((entry) => entry.runError))]
    const failed = codes.filter((code) => code === 'artifact-digest-mismatch' || /^(non-zero-exit|terminated-by-signal|checker-exit)\(/.test(code))
    const dead = codes.filter((code) => !failed.includes(code))
    if (dead.length > 0) {
      warnings.push(
        `command-did-not-run(${countOf(dead)}/${totalRuns * 2} runs): ${dead.map(describe).join('; ')}`,
      )
    }
    if (failed.length > 0) {
      warnings.push(
        `command-failed(${countOf(failed)}/${totalRuns * 2} runs): ${failed.map(describe).join('; ')}`,
      )
    }
  }
  // Three runs estimate a standard deviation from two degrees of freedom. That
  // is enough for the gate to make a call, and not enough to forget it: say so
  // in the run rather than only in the documentation.
  if (task.score.type === 'number' && totalRuns < 5) {
    warnings.push(
      `few-samples(${totalRuns}/5): a standard error from ${totalRuns} runs is a rough estimate; more runs narrow it`,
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
  // What the difference is measured against for a `number` card: its own
  // standard error, which grows smaller with more samples. `sigma` stays in the
  // record for a reader comparing runs and for runs written before this.
  const se = standardError(baselineStats.sigma, candidateStats.sigma, baselineStats.n, candidateStats.n)
  const ci = intervalOf(delta, se)
  // A pass/fail card is judged on its counts, not on a variance it cannot have:
  // the same rule that calls 0/3 → 3/3 a tie is the one that made every exit
  // task unable to pass the gate. `number` cards use the standard error.
  const isBinarySemantic = task.score.type === 'semantic' && (task.score.mode ?? 'binary') === 'binary'
  const isRatioSemantic = task.score.type === 'semantic' && task.score.mode === 'ratio'
  const baselinePasses = baselineResults.filter((entry) => entry.score === 1).length
  const candidatePasses = candidateResults.filter((entry) => entry.score === 1).length
  let verdict: string
  if (task.score.type === 'exit' || isBinarySemantic) {
    verdict = exitVerdict(baselinePasses, candidatePasses, totalRuns)
  } else if (isRatioSemantic && se === 0) {
    const threshold = task.min_effect ?? 0
    if (delta > 0 && delta >= threshold) verdict = 'improved'
    else if (delta < 0 && Math.abs(delta) >= threshold) verdict = 'regressed'
    else verdict = 'tie'
  } else {
    verdict = verdictOf(delta, se)
  }

  const rawContract = task.contract ? computeContractHashes(task.contract, taskCwd, task) : null
  const contractDigest = rawContract ? { ...rawContract, effectivePolicyHash } : null

  const executorRecord = {
    type: executor.type,
    ...(executor.type === 'docker' && executor.image ? { image: executor.image } : {}),
    ...(executor.type === 'docker' ? {
      network: executor.network,
      args: executor.args ?? [],
      mount: executor.mount ?? 'rw',
      securityBaseline: dockerSecurityBaseline(executor.args ?? []),
      ...(executor.mount === 'snapshot' && executor.snapshot &&
      (executor.snapshot.include.length > 0 || executor.snapshot.exclude.length > 0)
        ? { snapshot: executor.snapshot }
        : {}),
    } : {}),
  }
  const isolation = evaluateReplayIsolation(executorRecord, config)
  const envFingerprint = environmentDigest(parentEnv, executor, { cwd: taskCwd, passed, explicit })
  const envHash = environmentHash(envFingerprint)

  // NEBIS-017: distinguish requested sample count from actual executed/succeeded/failed/timedOut/skipped counts.
  const allSampleResults = [...baselineResults, ...candidateResults]
  const runsTimedOut = allSampleResults.filter((entry) => entry.timedOut === true).length
  const runsExecuted = allSampleResults.filter((entry) => entry.timedOut === true || !entry.spawnError).length
  const runsSucceeded = allSampleResults.filter(
    (entry) => !entry.timedOut && !entry.spawnError && !entry.runError && !entry.parseError,
  ).length
  const runsFailed = allSampleResults.filter(
    (entry) => !entry.timedOut && Boolean(entry.spawnError || entry.runError || entry.parseError),
  ).length
  const runsSkipped = Math.max(0, totalRuns * 2 - runsExecuted)

  const teamState = config?.__teamState as { policyHash?: unknown; replayPolicyHash?: unknown } | null | undefined
  const run: ReplayRunRecord = {
    runs: totalRuns,
    runsRequested: task.runs ?? totalRuns,
    runsExecuted,
    runsSucceeded,
    runsFailed,
    runsTimedOut,
    runsSkipped,
    score: task.score.type,
    scoreSpec: evaluatorScoreSpec(task.score),
    ...(contractDigest ? { contract: contractDigest } : {}),
    effectivePolicy,
    effectivePolicyHash,
    // Carried into the run so the gate compares the gain against the threshold
    // the card declared, even if the card is edited afterwards: the run is the
    // record of the definition that produced the numbers.
    ...(task.min_effect !== undefined ? { minEffect: task.min_effect } : {}),
    target: task.target,
    cwd: taskCwd,
    // The body the candidate command was pointed at, hashed before the runs.
    // `null` says the card named no artifact, which is a fact the gate reads.
    candidateHash: candidate?.hash ?? null,
    ...(paired ? { input: task.input, baselineHash: baseline!.hash } : {}),
    // The card that produced these numbers, and the environment they ran in.
    // Name lists only: a value in the record would put an operator's token into
    // a file that gets committed and read by a model.
    taskHash: replayTaskHash(task),
    // Where it ran: the toolchain fingerprint, so a run that was taken on another
    // machine is visible as one rather than being compared with this one.
    environment: envFingerprint,
    environmentHash: envHash,
    env: { passed, explicit, inherited: false },
    // Which executor produced the numbers. A gate that requires isolation reads
    // this; a reader comparing two runs can tell a host measurement from a
    // sandboxed one.
    executor: executorRecord,
    evidence: {
      level: isolation.level,
      isolated: isolation.isolated,
      digestPinned: isolation.digestPinned,
      environmentHash: envHash,
      effectivePolicyHash,
      ...(typeof teamState?.policyHash === 'string' ? { policyHash: teamState.policyHash } : {}),
      ...(typeof teamState?.replayPolicyHash === 'string' ? { replayPolicyHash: teamState.replayPolicyHash } : {}),
    },
    // Only an exit card has passes; `mean` is the pass rate for those, and the
    // counts are what the verdict was actually made of.
    ...(task.score.type === 'exit' || isBinarySemantic ? { passes: { baseline: baselinePasses, candidate: candidatePasses } } : {}),
    baseline: {
      cmd: baselineCmd,
      cwd: baselineCwd,
      ...baselineStats,
      results: baselineResults.map(
        ({ exit, signal, timedOut, durationMs, score, parseError, error, runError, inputHash, semantic }: ReplaySampleResult) => ({
          ...(inputHash ? { inputHash } : {}),
          ...(semantic ? { semantic } : {}),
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
        ({ exit, signal, timedOut, durationMs, score, parseError, error, runError, inputHash, semantic }: ReplaySampleResult) => ({
          ...(inputHash ? { inputHash } : {}),
          ...(semantic ? { semantic } : {}),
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
    // The threshold a `number` card is actually judged against, and the interval
    // it implies. Both are recorded so a reader does not have to re-derive them.
    se,
    ci,
    // Which variant ran in which position: interleaving is the reason a drift in
    // the machine shows up in both sides rather than in one.
    runOrder: order,
    warnings,
    parseErrors,
    sigmaBaseline: baselineStats.sigma,
    sigmaCandidate: candidateStats.sigma,
    delta,
    verdict,
  }
  if (isBaselineUnscored(run)) run.baselineUnscored = true
  return run
}
