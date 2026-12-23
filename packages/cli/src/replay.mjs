import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { dockerExtraArgError, isBaselineUnscored } from './risk.mjs'
import { sha256Bytes } from './util.mjs'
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
  if (!['exit', 'number'].includes(type)) {
    throw new ReplayError(`unknown score type: ${type}`)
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
    if (type !== 'number') {
      throw new ReplayError('task.min_effect only applies to a number card: a pass/fail card has no effect size')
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
    if (!['local', 'docker'].includes(exec.type)) {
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
      if (exec.network !== undefined && !['none', 'bridge', 'host'].includes(exec.network)) {
        throw new ReplayError('task.executor.network must be none, bridge or host')
      }
      if (exec.mount !== undefined && !['ro', 'snapshot', 'rw'].includes(exec.mount)) {
        throw new ReplayError('task.executor.mount must be ro, snapshot or rw')
      }
      if (exec.args !== undefined) {
        const argErr = dockerExtraArgError(exec.args)
        if (argErr) throw new ReplayError(argErr)
      }
      normalizeSnapshotSpec(exec.snapshot)
    }
  }
  return { ...task, score: { ...(task.score ?? {}), type } }
}

function snapshotPatternList(value, label) {
  if (value === undefined) return []
  if (!Array.isArray(value) || value.length > 64) {
    throw new ReplayError(`${label} must be an array of at most 64 patterns`)
  }
  return value.map((raw) => {
    if (typeof raw !== 'string' || raw.trim() === '' || raw.length > 256) {
      throw new ReplayError(`${label} must contain non-empty path/glob strings`)
    }
    const pattern = raw.replace(/\\/g, '/').replace(/^\.\//, '')
    if (/[\0\r\n]/.test(pattern)) throw new ReplayError(`${label} contains control characters`)
    if (pattern.startsWith('/') || /^[A-Za-z]:\//.test(pattern) || pattern.split('/').includes('..')) {
      throw new ReplayError(`${label} must stay inside the workspace: ${JSON.stringify(raw)}`)
    }
    return pattern
  })
}

function normalizeSnapshotSpec(value) {
  if (value === undefined) return { include: [], exclude: [] }
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new ReplayError('task.executor.snapshot must be an object with optional include/exclude arrays')
  }
  for (const key of Object.keys(value)) {
    if (!['include', 'exclude'].includes(key)) {
      throw new ReplayError(`task.executor.snapshot has unknown key ${JSON.stringify(key)}`)
    }
  }
  return {
    include: snapshotPatternList(value.include, 'task.executor.snapshot.include'),
    exclude: snapshotPatternList(value.exclude, 'task.executor.snapshot.exclude'),
  }
}

/**
 * A container image reference.
 *
 * Deliberately narrow: this string reaches `docker run` as an argument (never
 * through a shell), and a reference with whitespace or a leading `-` is either a
 * mistake or an attempt to smuggle an option where the image belongs.
 */
const DOCKER_IMAGE = /^[a-z0-9][a-z0-9._\/-]*(:[\w.-]+)?(@sha256:[a-f0-9]{64})?$/i

/**
 * Extra `docker run` flags are allowlisted in `risk.mjs` (`dockerExtraArgError`)
 * so both task validation and gate isolation checks enforce the exact same set.
 */

/**
 * Which executor a run uses.
 *
 * The card decides; the config sets the default for cards that do not. A team
 * can therefore require isolation in `config.json` (`REPLAY_EXECUTOR: "docker"`,
 * `REPLAY_IMAGE`) without editing every card, and a single card can opt into a
 * toolchain image without changing the store's policy.
 */
export function resolveExecutor(task = {}, config = {}) {
  const declared = task.executor ?? null
  const type = declared?.type ?? (config.REPLAY_EXECUTOR === 'docker' ? 'docker' : 'local')
  if (type !== 'docker') {
    // The gate refuses an unisolated run as evidence, but refusing it there was
    // too late: `replay run` had already executed the command on the host. The
    // policy is a precondition of execution, so it fails before any spawn.
    if (config.REPLAY_REQUIRE_ISOLATION === true) {
      throw new ReplayError(
        'REPLAY_REQUIRE_ISOLATION is set: isolated execution is required, but the task resolved to the local shell',
      )
    }
    return { type: 'local' }
  }
  const image = declared?.image ?? (typeof config.REPLAY_IMAGE === 'string' ? config.REPLAY_IMAGE : null)
  if (!image) {
    throw new ReplayError(
      'executor docker needs an image: set task.executor.image, or REPLAY_IMAGE in config.json',
    )
  }
  if (!DOCKER_IMAGE.test(image)) throw new ReplayError(`unusable image reference: ${JSON.stringify(image)}`)
  const extraArgs = Array.isArray(declared?.args) ? declared.args : []
  const argErr = dockerExtraArgError(extraArgs)
  if (argErr) throw new ReplayError(argErr)
  const network = declared?.network ?? 'none'
  const isolated = config.REPLAY_REQUIRE_ISOLATION === true
  if (isolated && network !== 'none') {
    throw new ReplayError(
      `task.executor.network ${JSON.stringify(network)} is not allowed when REPLAY_REQUIRE_ISOLATION is set; use "none"`,
    )
  }
  if (declared?.mount !== undefined && !['ro', 'snapshot', 'rw'].includes(declared.mount)) {
    throw new ReplayError('task.executor.mount must be ro, snapshot or rw')
  }
  if (isolated && declared?.mount === 'rw') {
    throw new ReplayError(
      'task.executor.mount "rw" is not allowed when REPLAY_REQUIRE_ISOLATION is set; use "ro" or "snapshot"',
    )
  }
  const mount = declared?.mount ?? (isolated ? 'ro' : 'rw')
  if (isolated && config.REPLAY_REQUIRE_IMAGE_DIGEST === true && !/@sha256:[a-f0-9]{64}$/i.test(image)) {
    throw new ReplayError(
      'REPLAY_REQUIRE_IMAGE_DIGEST requires task.executor.image to pin an @sha256:<64 hex> digest',
    )
  }
  return {
    type: 'docker',
    image,
    network,
    mount,
    args: extraArgs,
    snapshot: normalizeSnapshotSpec(declared?.snapshot),
  }
}

/** Value of an allowlisted docker flag in `extraArgs`, or undefined when absent. */
function dockerArgValue(extraArgs, name) {
  for (let index = 0; index < extraArgs.length; index += 1) {
    const raw = extraArgs[index]
    if (raw === name) return extraArgs[index + 1]
    if (raw.startsWith(`${name}=`)) return raw.slice(name.length + 1)
  }
  return undefined
}

/** The effective container security baseline for a docker run. */
export function dockerSecurityBaseline(extraArgs = []) {
  return {
    // Dropping ALL capabilities is kernel-owned; extraArgs cannot relax it.
    capDrop: 'ALL',
    noNewPrivileges: true,
    pidsLimit: dockerArgValue(extraArgs, '--pids-limit') ?? '256',
    memory: dockerArgValue(extraArgs, '--memory') ?? '1g',
  }
}

/**
 * The `docker run` argument list for one execution.
 *
 * Exported because it is the part that can be wrong without a daemon: the
 * mounting, the working directory and the environment the container is given are
 * the whole security story of this backend, and they are worth asserting on a
 * machine that has no docker at all.
 *
 *   - the project is mounted at the same absolute path it has on the host, so a
 *     card's relative paths and the run's recorded `cwd` mean the same thing;
 *   - `--network none` by default: a measurement does not need to reach anything;
 *   - the environment is passed by *name* (`-e NAME`) and read from the docker
 *     CLI's own environment, so no value appears in the process table;
 *   - `HOME` and `TMPDIR` point at `/tmp` inside the container, because the host
 *     home is not mounted and a build that cannot write its cache fails for a
 *     reason that has nothing to do with the change under test.
 */
export function dockerArgs({
  cwd,
  image,
  network = 'none',
  envNames = [],
  extraArgs = [],
  cmd,
  stdin = false,
  mount = 'rw',
  mountSource = cwd,
}) {
  const args = ['run', '--rm']
  if (stdin) args.push('-i')
  // Root-owned files in a mounted repository are a trap: on POSIX, run as the
  // caller. Docker Desktop on macOS ignores the mapping, which is why this is
  // not a correctness requirement.
  if (process.platform !== 'win32' && typeof process.getuid === 'function') {
    args.push('--user', `${process.getuid()}:${process.getgid()}`)
  }
  const source = mount === 'snapshot' ? mountSource : cwd
  const volume = mount === 'ro' ? `${source}:${cwd}:ro` : `${source}:${cwd}`
  args.push('--network', network, '-v', volume, '-w', cwd)
  // Fixed security baseline. A card may override resource caps with allowlisted
  // extraArgs, but capability dropping and `no-new-privileges` are kernel-owned
  // and cannot be removed or relaxed. Even if a caller bypasses validation, any
  // `--cap-drop` in extraArgs is stripped so it cannot land after the baseline.
  const safeExtraArgs = []
  for (let index = 0; index < extraArgs.length; index += 1) {
    const raw = extraArgs[index]
    if (raw === '--cap-drop') {
      index += 1
      continue
    }
    if (raw.startsWith('--cap-drop=')) continue
    safeExtraArgs.push(raw)
  }
  args.push('--cap-drop', 'ALL')
  args.push('--security-opt', 'no-new-privileges')
  if (dockerArgValue(safeExtraArgs, '--pids-limit') === undefined) args.push('--pids-limit', '256')
  if (dockerArgValue(safeExtraArgs, '--memory') === undefined) args.push('--memory', '1g')
  for (const name of envNames) {
    if (name === 'HOME' || name === 'TMPDIR') continue
    args.push('-e', name)
  }
  args.push('-e', 'HOME=/tmp', '-e', 'TMPDIR=/tmp')
  args.push(...safeExtraArgs)
  args.push(image, 'sh', '-c', cmd)
  return args
}

/**
 * The environment a replay command runs in.
 *
 * `process.env` used to be handed over whole, which means a task card written by
 * anyone — or a candidate command an agent composed — could read every token,
 * key and password the operator happens to export. The default is now a short
 * allowlist of things a build or test genuinely needs; a card that needs more
 * names them, and the run records which names it was given (never the values).
 *
 * Credential-shaped names are removed even from the default list: `JAVA_HOME`
 * stays, `GITHUB_TOKEN` does not, and a `*_KEY` added to the allowlist by a
 * later edit is still dropped from the *default* set (an explicit `env_allow`
 * entry is an operator decision and is honoured).
 */
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/

const SAFE_ENV = [
  // The shell and the filesystem it works in.
  'PATH', 'HOME', 'USER', 'LOGNAME', 'SHELL', 'TERM', 'TMPDIR', 'TMP', 'TEMP',
  // Locale, so output parsing does not depend on the caller's language.
  'LANG', 'LC_ALL', 'LC_CTYPE',
  // Common toolchains: a build that cannot find its JDK is a broken replay, not
  // a secure one.
  'JAVA_HOME', 'MAVEN_OPTS', 'M2_HOME', 'MAVEN_HOME', 'GRADLE_USER_HOME', 'GRADLE_OPTS',
  'GOROOT', 'GOPATH', 'GOBIN', 'GOFLAGS', 'NODE_PATH', 'NVM_DIR', 'NVM_BIN',
  'CARGO_HOME', 'RUSTUP_HOME', 'PYTHONPATH', 'VIRTUAL_ENV', 'PIP_CACHE_DIR',
  // Windows needs these to start most programs at all.
  'SystemRoot', 'SystemDrive', 'ComSpec', 'PATHEXT', 'USERPROFILE', 'APPDATA',
  'LOCALAPPDATA', 'ProgramData', 'ProgramFiles', 'ProgramFiles(x86)', 'WINDIR',
]

const LOOKS_SECRET = /(TOKEN|SECRET|PASSWORD|PASSWD|APIKEY|API_KEY|PRIVATE_KEY|CREDENTIAL|AUTH|SESSION|COOKIE)/i

export function isSecretName(name) {
  return typeof name === 'string' && LOOKS_SECRET.test(name)
}

export function buildReplayEnv(task = {}, parent = process.env) {
  const env = {}
  const passed = []
  for (const name of SAFE_ENV) {
    if (parent[name] === undefined) continue
    if (isSecretName(name)) continue
    env[name] = parent[name]
    passed.push(name)
  }
  // An explicit opt-in is honoured even for a credential-shaped name: the
  // operator wrote it down, and a task that runs `gh` or `npm publish` may need
  // it. The run records the name, never the value.
  const allowed = Array.isArray(task.env_allow) ? task.env_allow : []
  for (const name of allowed) {
    if (parent[name] === undefined) continue
    env[name] = parent[name]
    if (!passed.includes(name)) passed.push(name)
  }
  const explicit = []
  for (const [name, value] of Object.entries(task.env ?? {})) {
    env[name] = String(value)
    explicit.push(name)
  }
  passed.sort()
  explicit.sort()
  return { env, passed, explicit }
}

/** Stable JSON, so the same card always hashes the same way. */
export function canonicalJson(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map((item) => canonicalJson(item)).join(',')}]`
  const keys = Object.keys(value).sort()
  return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(',')}}`
}

/** The hash a run records: what `validateReplayTask` normalised, not the file text. */
export function replayTaskHash(normalized) {
  return sha256Bytes(Buffer.from(canonicalJson(normalized), 'utf8')).slice(0, 12)
}

/**
 * A fingerprint of the machine a run happened on.
 *
 * Numbers from two machines are only comparable if the machines agree about the
 * toolchain, and a run that does not say what it ran on cannot be checked later.
 * The table does not need to identify the host — it needs to let a reader notice
 * that the baseline and the candidate (or two runs) came from different places.
 *
 * `PATH` is hashed rather than stored: it is the strongest signal of which
 * toolchain was reachable, and it routinely contains a home directory.
 */
export function environmentDigest(env = process.env, executor = { type: 'local' }) {
  const pathHash = sha256Bytes(Buffer.from(String(env.PATH ?? ''), 'utf8')).slice(0, 12)
  return {
    node: process.version,
    platform: process.platform,
    arch: process.arch,
    executor: executor.type === 'docker' ? 'docker' : 'local',
    ...(executor.image ? { image: executor.image } : {}),
    pathHash,
  }
}

/** A single value to compare: the digest of the fingerprint's own fields. */
export function environmentHash(fingerprint) {
  return sha256Bytes(Buffer.from(canonicalJson(fingerprint), 'utf8')).slice(0, 12)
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
export function exitVerdict(baselinePasses, candidatePasses, runs) {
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
export function standardError(baselineSigma, candidateSigma, baselineN, candidateN) {
  const b = Number(baselineSigma) || 0
  const c = Number(candidateSigma) || 0
  const nb = Number(baselineN) || 0
  const nc = Number(candidateN) || 0
  if (!(nb >= 2) || !(nc >= 2)) return 0
  return Math.sqrt((b * b) / nb + (c * c) / nc)
}

/** The interval `multiplier` standard errors either side of the difference. */
export function intervalOf(delta, se, multiplier = 2) {
  const spread = Math.abs(Number(multiplier) || 0) * (Number(se) || 0)
  const middle = Number(delta) || 0
  return { low: middle - spread, high: middle + spread }
}

function scoreOf(task, result, inputDigest) {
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

export function runCommand(cmd, { cwd, timeoutMs, env = process.env, executor = { type: 'local' }, input }) {
  const started = Date.now()
  let result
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
  // `docker run` reports "the container never started" as 125, and its reason is
  // on stderr — a missing image, a stopped daemon, a bad mount. Keeping the tail
  // of stderr is what lets the run say which instead of "exit 125".
  const stderrTail =
    executor.type === 'docker' && typeof result.stderr === 'string' && result.stderr.trim() !== ''
      ? String(result.stderr).trim().split('\n').slice(-1)[0].slice(0, 300)
      : null
  const errorCode = result.error?.code ?? null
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

const SNAPSHOT_SKIP_NAMES = new Set([
  '.git', '.env', '.npmrc', '.netrc', '.ssh', '.aws', '.DS_Store',
])
const SNAPSHOT_SKIP_PATTERNS = [
  /^\.env\./i,
  /\.(?:pem|key)$/i,
  /^id_(?:rsa|ed25519|ecdsa|dsa)(?:\.pub)?$/i,
]

function snapshotGlob(pattern) {
  let source = pattern.endsWith('/') ? `${pattern}**` : pattern
  let regex = '^'
  for (let index = 0; index < source.length; index += 1) {
    const char = source[index]
    if (char === '*') {
      if (source[index + 1] === '*') {
        index += 1
        if (source[index + 1] === '/') {
          index += 1
          regex += '(?:.*/)?'
        } else {
          regex += '.*'
        }
      } else {
        regex += '[^/]*'
      }
    } else if (char === '?') {
      regex += '[^/]'
    } else if ('\\^$+?.()|{}[]'.includes(char)) {
      regex += `\\${char}`
    } else {
      regex += char
    }
  }
  return new RegExp(`${regex}$`)
}

function snapshotPatternMatches(relative, pattern, cache = new Map()) {
  const normalized = relative.split(path.sep).join('/')
  let regex = cache.get(pattern)
  if (!regex) {
    regex = snapshotGlob(pattern)
    cache.set(pattern, regex)
  }
  if (regex.test(normalized)) return true
  // A bare basename pattern such as `*.local` applies at any depth.
  return !pattern.includes('/') && regex.test(path.posix.basename(normalized))
}

function snapshotSensitive(relative) {
  const normalized = relative.split(path.sep).join('/')
  return normalized.split('/').some(
    (segment) => SNAPSHOT_SKIP_NAMES.has(segment) || SNAPSHOT_SKIP_PATTERNS.some((pattern) => pattern.test(segment)),
  )
}

function walkSnapshotFiles(root, dir = root, found = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.isSymbolicLink()) continue
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      if (entry.name === '.git') continue
      walkSnapshotFiles(root, full, found)
    } else if (entry.isFile()) {
      found.push(path.relative(root, full).split(path.sep).join('/'))
    }
  }
  return found
}

function gitTrackedSnapshotFiles(root) {
  const probe = spawnSync('git', ['-C', root, 'rev-parse', '--is-inside-work-tree'], {
    encoding: 'utf8',
    timeout: 10000,
  })
  if (probe.status !== 0 || probe.stdout.trim() !== 'true') return null
  const listed = spawnSync('git', ['-C', root, 'ls-files', '-z', '--cached'], {
    encoding: 'utf8',
    timeout: 10000,
    maxBuffer: 8 * 1024 * 1024,
  })
  if (listed.status !== 0) {
    throw new ReplayError(`could not list Git-tracked files for snapshot: ${(listed.stderr || '').trim().slice(0, 200)}`)
  }
  return listed.stdout.split('\0').filter(Boolean).map((entry) => entry.split(path.sep).join('/'))
}

/**
 * Copy the controlled workspace files into a fresh snapshot directory.
 *
 * In a Git work tree the copy set is the tracked files (`git ls-files`), so an
 * untracked custom credential file cannot be pulled into a container. Outside
 * Git the caller must say which files to copy with `executor.snapshot.include`;
 * a non-Git directory with no include list fails closed. The built-in sensitive
 * names and `executor.snapshot.exclude` are applied on top in both modes.
 */
function copySnapshot(src, dest, spec = { include: [], exclude: [] }) {
  const include = Array.isArray(spec.include) ? spec.include : []
  const exclude = Array.isArray(spec.exclude) ? spec.exclude : []
  let candidates
  if (include.length > 0) {
    candidates = walkSnapshotFiles(src)
  } else {
    candidates = gitTrackedSnapshotFiles(src)
    if (candidates === null) {
      throw new ReplayError(
        'snapshot in a non-Git directory requires task.executor.snapshot.include; refusing to copy the whole workspace',
      )
    }
  }
  const cache = new Map()
  const selected = candidates.filter((relative) => {
    if (relative.split('/').some((part) => part === '' || part === '.' || part === '..')) return false
    if (snapshotSensitive(relative)) return false
    if (include.length > 0 && !include.some((pattern) => snapshotPatternMatches(relative, pattern, cache))) return false
    if (exclude.some((pattern) => snapshotPatternMatches(relative, pattern, cache))) return false
    return true
  })
  fs.mkdirSync(dest, { recursive: true })
  for (const relative of selected) {
    const parts = relative.split('/')
    let from = src
    let safe = true
    for (let index = 0; index < parts.length; index += 1) {
      from = path.join(from, parts[index])
      let stat
      try {
        stat = fs.lstatSync(from)
      } catch {
        safe = false
        break
      }
      if (stat.isSymbolicLink()) {
        safe = false
        break
      }
      if (index < parts.length - 1 && !stat.isDirectory()) {
        safe = false
        break
      }
      if (index === parts.length - 1 && !stat.isFile()) {
        safe = false
        break
      }
    }
    if (!safe) continue
    const to = path.join(dest, ...parts)
    fs.mkdirSync(path.dirname(to), { recursive: true })
    fs.copyFileSync(from, to)
    try { fs.chmodSync(to, fs.statSync(from).mode) } catch { /* best-effort mode copy */ }
  }
}

export function runReplay(task, { cwd, runs, parentEnv = process.env, config = {} }) {
  const base = path.resolve(cwd)
  const taskCwd = path.resolve(base, task.cwd ?? '.')
  const baselineCwd = path.resolve(base, task.baseline.cwd ?? task.cwd ?? '.')
  const candidateCwd = path.resolve(base, task.candidate?.cwd ?? task.baseline.cwd ?? task.cwd ?? '.')
  const timeoutMs = task.timeout_ms ?? 600000
  const totalRuns = runs ?? task.runs ?? 3
  const baselineCmd = task.baseline.cmd
  const candidateCmd = task.candidate?.cmd ?? baselineCmd

  // 两份正文都在执行前读取，路径相对项目根目录。所有轮次使用同一份字节快照。
  const paired = task.input === 'artifact-stdin'
  if (paired && baselineCwd !== candidateCwd) throw new ReplayError('artifact-stdin requires the same cwd')
  const readArtifact = (side) => {
    const artifact = path.resolve(base, task[side].artifact)
    let bytes
    try {
      if (paired && !fs.statSync(artifact).isFile()) throw new Error('not a regular file')
      bytes = fs.readFileSync(artifact)
    } catch (err) {
      throw new ReplayError(`${side} artifact could not be read: ${artifact} (${err.code ?? err.message})`)
    }
    if (paired && !bytes.toString('utf8').trim()) throw new ReplayError(`${side} artifact is empty: ${artifact}`)
    const digest = sha256Bytes(bytes)
    return { bytes, digest, hash: digest.slice(0, 12) }
  }
  const baseline = paired ? readArtifact('baseline') : null
  const candidate = task.candidate?.artifact ? readArtifact('candidate') : null
  if (paired && baseline.hash === candidate.hash) {
    throw new ReplayError('baseline and candidate artifacts must have different contents')
  }

  // What the command may read. Same for both variants on purpose: a comparison
  // whose two sides saw different environments is not a comparison.
  const { env, passed, explicit } = buildReplayEnv(task, parentEnv)
  // Where it runs. Also the same for both sides: a baseline measured on the host
  // and a candidate in a container is not a comparison either.
  const executor = resolveExecutor(task, config)

  const runOne = (cmd, runCwd, artifact) => {
    const run = (effectiveExecutor) => {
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
  const baselineResults = []
  const candidateResults = []
  const order = []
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
  const failedRuns = [...baselineResults, ...candidateResults].filter((entry) => entry.runError)
  const parseErrors =
    baselineResults.filter((entry) => entry.parseError && !entry.runError).length +
    candidateResults.filter((entry) => entry.parseError && !entry.runError).length
  const warnings = []
  if (failedRuns.length > 0) {
    // A failing command is not a command that never ran. Both are unusable as
    // measurements, but the reader has to fix different things: a missing binary
    // versus a command that exits non-zero and prints a number anyway. The gate
    // reads the prefix, so the two get their own warning and their own reason.
    const describe = (code) => {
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
    const countOf = (codes) => failedRuns.filter((entry) => codes.includes(entry.runError)).length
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
  const baselinePasses = baselineResults.filter((entry) => entry.score === 1).length
  const candidatePasses = candidateResults.filter((entry) => entry.score === 1).length
  const verdict =
    task.score.type === 'exit'
      ? exitVerdict(baselinePasses, candidatePasses, totalRuns)
      : verdictOf(delta, se)

  const run = {
    runs: totalRuns,
    score: task.score.type,
    // Carried into the run so the gate compares the gain against the threshold
    // the card declared, even if the card is edited afterwards: the run is the
    // record of the definition that produced the numbers.
    ...(task.min_effect !== undefined ? { minEffect: task.min_effect } : {}),
    target: task.target,
    cwd: taskCwd,
    // The body the candidate command was pointed at, hashed before the runs.
    // `null` says the card named no artifact, which is a fact the gate reads.
    candidateHash: candidate?.hash ?? null,
    ...(paired ? { input: task.input, baselineHash: baseline.hash } : {}),
    // The card that produced these numbers, and the environment they ran in.
    // Name lists only: a value in the record would put an operator's token into
    // a file that gets committed and read by a model.
    taskHash: replayTaskHash(task),
    // Where it ran: the toolchain fingerprint, so a run that was taken on another
    // machine is visible as one rather than being compared with this one.
    environment: environmentDigest(parentEnv, executor),
    environmentHash: environmentHash(environmentDigest(parentEnv, executor)),
    env: { passed, explicit, inherited: false },
    // Which executor produced the numbers. A gate that requires isolation reads
    // this; a reader comparing two runs can tell a host measurement from a
    // sandboxed one.
    executor: {
      type: executor.type,
      ...(executor.image ? { image: executor.image } : {}),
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
    },
    // Only an exit card has passes; `mean` is the pass rate for those, and the
    // counts are what the verdict was actually made of.
    ...(task.score.type === 'exit' ? { passes: { baseline: baselinePasses, candidate: candidatePasses } } : {}),
    baseline: {
      cmd: baselineCmd,
      cwd: baselineCwd,
      ...baselineStats,
      results: baselineResults.map(
        ({ exit, signal, timedOut, durationMs, score, parseError, error, runError, inputHash }) => ({
          ...(inputHash ? { inputHash } : {}),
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
        ({ exit, signal, timedOut, durationMs, score, parseError, error, runError, inputHash }) => ({
          ...(inputHash ? { inputHash } : {}),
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
