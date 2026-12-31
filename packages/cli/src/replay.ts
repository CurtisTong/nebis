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
import { randomBytes } from 'node:crypto'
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
  checkEvaluatorReceipt,
  contractForInput,
  computeContractHashes,
  environmentDigest,
  environmentHash,
  evaluatorScoreSpec,
  evaluatorSummaryOf,
  isSecretName,
  parseContractSpec,
  parseEvaluatorReceipt,
  RECEIPT_SCHEMA,
  replayInputDigest,
  replayTaskDigest,
  replayTaskHash,
  verifyReplayContract,
  type NormalizedReplayTask,
  type ReceiptExpectation,
  type ReplayCommandResult,
  type ReplayEvaluatorSummary,
  type ReplayRunRecord,
  type ReplaySampleResult,
  type ReplayScoreOutcome,
  type ReplayTask,
  type ReplayTaskSide,
} from './replay-contract.js'
import { evaluateSemanticScore, validateSemanticScore } from './replay-semantic.js'
import { copySnapshot, copyWorkspaceForSample, normalizeSnapshotSpec, workspaceDigest } from './replay-snapshot.js'
import { DOCKER_IMAGE, dockerArgs, dockerSecurityBaseline, type ResolvedExecutor } from './replay-docker.js'
import { assertDockerAvailable, resolveEffectiveReplayPolicy, type DockerProbe } from './replay-policy.js'
import { decideReplayVerdict } from './replay-stats.js'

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
  // A pre-registered minimum pass-rate difference lets a card say "a sweep of
  // 1/3 -> 3/3 is enough for this measurement" instead of relying on the
  // default exact test. It is a pass/fail card property, recorded in the run.
  for (const [label, value] of [
    ['min_pass_delta', task.min_pass_delta],
    ['minPassDelta', task.minPassDelta],
  ] as const) {
    if (value === undefined) continue
    if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0 || value > 1) {
      throw new ReplayError(`task.${label} must be a number greater than 0 and at most 1`)
    }
    if (type === 'number' || (type === 'semantic' && task.score?.mode === 'ratio')) {
      throw new ReplayError(`task.${label} only applies to a pass/fail card (exit or semantic binary)`)
    }
  }
  if (task.order_seed !== undefined) {
    if (typeof task.order_seed !== 'string' && typeof task.order_seed !== 'number') {
      throw new ReplayError('task.order_seed must be a string or number')
    }
    if (String(task.order_seed).length > 128) {
      throw new ReplayError('task.order_seed must be at most 128 characters')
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
      if (
        ![
          'fixturePaths',
          'evaluatorPath',
          'evaluatorVersion',
          'evaluatorDigest',
          'inputDigest',
          'assertions',
          'minAssertions',
          'rejectEmptyAssertions',
          'receipt',
          'mode',
          'executionScope',
        ].includes(key)
      ) {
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
    parseContractSpec(c)
  }
  return { ...task, score: { ...(task.score ?? {}), type } } as NormalizedReplayTask
}

function scoreOf(task: NormalizedReplayTask, result: ReplayCommandResult, inputDigest: string | undefined): ReplayScoreOutcome {
  // A command that never really ran cannot be scored. Without this, an
  // ENOBUFS-truncated run was parsed from its partial stdout and looked like a
  // clean measurement with sigma 0.
  if (result.spawnError) return { score: 0, parseError: true, runError: result.spawnError }
  if (result.timedOut) return { score: 0, parseError: false, runError: 'ETIMEDOUT' }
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
  if (result.exit === null) {
    return {
      score: 0,
      parseError: false,
      runError: result.signal ? `terminated-by-signal(${result.signal})` : 'command-did-not-run(no-exit)',
    }
  }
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
  /** Direct argv executed by the kernel without a shell (RPL-02). */
  directArgv?: readonly string[]
}

const SHELL_META_OUTSIDE_QUOTES = new Set([';', '|', '&', '$', '`', '(', ')', '<', '>', '\n', '\r', '#', '*', '?', '~', '!', '{', '}'])
const DIRECT_INTERPRETERS = new Set(['node', 'python', 'python3', 'sh', 'bash', 'zsh', 'ruby', 'perl', 'bun', 'deno'])
const RUNTIME_INJECTION_ENV = new Set([
  'NODE_OPTIONS',
  'NODE_PATH',
  'NODE_EXTRA_CA_CERTS',
  'NODE_REDIRECT_WARNINGS',
  'NODE_REPL_EXTERNAL_MODULE',
  'NPM_CONFIG_SCRIPT_SHELL',
  'LD_PRELOAD',
  'LD_LIBRARY_PATH',
  'LD_AUDIT',
  'LD_CONFIG',
  'DYLD_INSERT_LIBRARIES',
  'DYLD_LIBRARY_PATH',
  'DYLD_FRAMEWORK_PATH',
  'DYLD_FALLBACK_LIBRARY_PATH',
  'DYLD_FALLBACK_FRAMEWORK_PATH',
  'DYLD_IMAGE_SUFFIX',
  'DYLD_FORCE_FLAT_NAMESPACE',
  'PYTHONSTARTUP',
  'PYTHONPATH',
  'PYTHONHOME',
  'PYTHONUSERBASE',
  'PYTHONINSPECT',
  'RUBYOPT',
  'RUBYLIB',
  'PERL5OPT',
  'PERL5LIB',
  'BASH_ENV',
  'ENV',
  'CDPATH',
  'GLOBIGNORE',
  'PROMPT_COMMAND',
  'ZDOTDIR',
  'FPATH',
  'SHELLOPTS',
  'PS4',
  'IFS',
  'DENO_DIR',
  'BUN_CONFIG_REGISTRY',
])

function isRuntimeInjectionEnvKey(key: string): boolean {
  const upper = key.toUpperCase()
  return RUNTIME_INJECTION_ENV.has(upper) || upper.startsWith('BASH_FUNC_')
}

/**
 * Split a command line into argv tokens without invoking a shell.
 * Returns `null` if any shell metacharacter, redirection, chaining, command
 * substitution, comment, or unbalanced quote is present.
 */
function splitCommandStrict(cmd: string): string[] | null {
  const tokens: string[] = []
  let current = ''
  let hasToken = false
  let quote: "'" | '"' | null = null
  for (let i = 0; i < cmd.length; i += 1) {
    const ch = cmd[i]
    if (quote === "'") {
      if (ch === "'") quote = null
      else current += ch
      continue
    }
    if (quote === '"') {
      if (ch === '"') {
        quote = null
      } else if (ch === '$' || ch === '`') {
        return null
      } else if (ch === '\\' && i + 1 < cmd.length && (cmd[i + 1] === '"' || cmd[i + 1] === '\\')) {
        current += cmd[i + 1]
        i += 1
      } else {
        current += ch
      }
      continue
    }
    if (ch === "'" || ch === '"') {
      quote = ch
      hasToken = true
      continue
    }
    if (ch === ' ' || ch === '\t') {
      if (hasToken) {
        tokens.push(current)
        current = ''
        hasToken = false
      }
      continue
    }
    if (SHELL_META_OUTSIDE_QUOTES.has(ch)) return null
    current += ch
    hasToken = true
  }
  if (quote !== null) return null
  if (hasToken) tokens.push(current)
  return tokens.length > 0 ? tokens : null
}

function isAllowedDirectInterpreter(token: string): boolean {
  if (!token || token.includes('=')) return false
  if (token === process.execPath) return true
  // Only bare interpreter names (no `/` or `\`) are allowed, preventing
  // workspace-local trojans like `./node` or `/tmp/evil/sh` from spoofing
  // direct evaluator execution.
  if (token.includes('/') || token.includes('\\')) return false
  const base = token.toLowerCase().replace(/\.exe$/, '')
  return DIRECT_INTERPRETERS.has(base)
}

function resolveSystemInterpreter(
  token: string,
  parentEnv: NodeJS.ProcessEnv,
  blockedRoots: readonly string[],
): string | null {
  if (token === process.execPath || token === 'node' || token === 'node.exe') return process.execPath
  const pathEnv = parentEnv.PATH ?? ''
  const dirs = pathEnv.split(path.delimiter).filter(Boolean)
  const resolvedBlocked = blockedRoots.map((root) => {
    try { return fs.realpathSync(root) } catch { return path.resolve(root) }
  })
  try {
    resolvedBlocked.push(fs.realpathSync(os.tmpdir()))
  } catch {
    resolvedBlocked.push(path.resolve(os.tmpdir()))
  }
  for (const dir of dirs) {
    // Reject relative PATH entries (e.g., `.` or `./bin`) so a workspace binary
    // can never hijack interpreter resolution.
    if (!path.isAbsolute(dir)) continue
    const candidate = path.join(dir, token)
    try {
      const stat = fs.statSync(candidate)
      if (!stat.isFile()) continue
      // Refuse world-writable interpreter binaries.
      if ((stat.mode & 0o002) !== 0) continue
      const real = fs.realpathSync(candidate)
      const insideBlocked = resolvedBlocked.some((root) => {
        const rel = path.relative(root, real)
        return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))
      })
      if (insideBlocked) continue
      return real
    } catch {
      /* continue searching PATH */
    }
  }
  return null
}

/**
 * RPL-03: Ensure `evaluatorPath` has no symlink in any path component relative
 * to `rootDir` and resolves strictly to a regular file inside `rootDir`.
 */
function assertNoSymlinkEvaluator(rootDir: string, evaluatorPath: string): string | null {
  let rootReal: string
  try {
    rootReal = fs.realpathSync(rootDir)
  } catch {
    return null
  }
  const normalized = evaluatorPath.replaceAll('\\', '/')
  const segments = normalized.split('/').filter((seg) => seg !== '' && seg !== '.')
  if (segments.length === 0 || segments.some((seg) => seg === '..')) return null
  let current = rootReal
  for (let i = 0; i < segments.length; i += 1) {
    current = path.join(current, segments[i])
    let st: fs.Stats
    try {
      st = fs.lstatSync(current)
    } catch {
      return null
    }
    if (st.isSymbolicLink()) return null
    if (i < segments.length - 1 && !st.isDirectory()) return null
    if (i === segments.length - 1 && !st.isFile()) return null
  }
  try {
    const real = fs.realpathSync(current)
    const rel = path.relative(rootReal, real)
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return null
    return real
  } catch {
    return null
  }
}

interface DirectEvaluatorExec {
  argv: string[]
  resolvedPath: string
  interpreter: string | null
  targetArgIndex: number
}

/**
 * RPL-02 / RPL-03: Verify that `cmd` directly invokes `evaluatorPath` with no
 * shell chaining, no env overrides, no symlink escape, and no pre-script
 * interpreter flags (such as `node -e` / `node -r` / `sh -c`), and return
 * the exact argv for the kernel to spawn directly (`shell: false`).
 */
function resolveDirectEvaluatorExec(
  cmd: string,
  evaluatorPath: string,
  sampleCwd: string,
  executorType: 'local' | 'docker',
  parentEnv: NodeJS.ProcessEnv,
  workspaceRoot: string,
): DirectEvaluatorExec | null {
  const tokens = splitCommandStrict(cmd)
  if (!tokens) return null
  const expectedReal = assertNoSymlinkEvaluator(sampleCwd, evaluatorPath)
  if (!expectedReal) return null
  try {
    // Also enforce resolveReplayPath containment checks.
    const resolved = resolveReplayPath(sampleCwd, evaluatorPath, 'task.contract.evaluatorPath')
    if (fs.realpathSync(resolved) !== expectedReal) return null
  } catch {
    return null
  }
  const matchesTarget = (token: string): boolean => {
    if (!token || token.startsWith('-')) return false
    try {
      const candidate = path.isAbsolute(token) ? token : path.resolve(sampleCwd, token)
      const st = fs.lstatSync(candidate)
      if (st.isSymbolicLink() || !st.isFile()) return false
      return fs.realpathSync(candidate) === expectedReal
    } catch {
      return false
    }
  }
  if (matchesTarget(tokens[0])) {
    const targetArg = executorType === 'docker' ? evaluatorPath : expectedReal
    return { argv: [targetArg, ...tokens.slice(1)], resolvedPath: expectedReal, interpreter: null, targetArgIndex: 0 }
  }
  if (tokens.length >= 2 && isAllowedDirectInterpreter(tokens[0]) && matchesTarget(tokens[1])) {
    if (executorType === 'local') {
      const runtime = resolveSystemInterpreter(tokens[0], parentEnv, [sampleCwd, workspaceRoot])
      if (!runtime) return null
      return {
        argv: [runtime, expectedReal, ...tokens.slice(2)],
        resolvedPath: expectedReal,
        interpreter: tokens[0].toLowerCase().replace(/\.exe$/, ''),
        targetArgIndex: 1,
      }
    }
    return {
      argv: [tokens[0], evaluatorPath, ...tokens.slice(2)],
      resolvedPath: expectedReal,
      interpreter: tokens[0].toLowerCase().replace(/\.exe$/, ''),
      targetArgIndex: 1,
    }
  }
  return null
}

/**
 * Whether `cmd` lexically references the declared `evaluatorPath`. Used for
 * cards that do not expect a receipt (e.g. `receipt.required: false` or the
 * baseline side of `candidate-only`): if the command still tries to invoke
 * the evaluator it must be bound by the kernel and never fall back to a shell.
 */
function commandReferencesEvaluator(cmd: string, evaluatorPath: string, sampleCwd: string): boolean {
  const normalize = (value: string): string => value.replaceAll('\\', '/').replace(/^\.\//, '')
  const tokens = splitCommandStrict(cmd)
  // A shell expression cannot be directly bound; if it still mentions the
  // evaluator path, fail closed instead of handing it to `/bin/sh -c`.
  if (!tokens) return normalize(cmd).includes(normalize(evaluatorPath))
  const expected = path.resolve(sampleCwd, evaluatorPath)
  let expectedReal: string | null = null
  try {
    expectedReal = fs.realpathSync(expected)
  } catch {
    /* the caller reports the missing/unreadable evaluator separately */
  }
  return tokens.some((token) => {
    if (!token || token.startsWith('-')) return false
    const candidate = path.isAbsolute(token) ? token : path.resolve(sampleCwd, token)
    if (candidate === expected || normalize(token) === normalize(evaluatorPath)) return true
    if (!expectedReal) return false
    try {
      return fs.realpathSync(candidate) === expectedReal
    } catch {
      return false
    }
  })
}

const MAX_RECEIPT_BYTES = 1024 * 1024

function readReceiptFileSafe(filePath: string): string | null {
  try {
    const stat = fs.lstatSync(filePath)
    if (stat.isSymbolicLink() || !stat.isFile() || stat.size > MAX_RECEIPT_BYTES) return null
    return fs.readFileSync(filePath, 'utf8')
  } catch {
    return null
  }
}

export function runCommand(
  cmd: string,
  { cwd, timeoutMs, env = process.env, executor = { type: 'local' }, input, directArgv }: RunCommandOptions,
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
            receiptMount: executor.receiptMount ?? null,
            containerName,
            cmd,
            directArgv,
          }),
        }
      : Array.isArray(directArgv) && directArgv.length > 0
        ? { file: directArgv[0], args: directArgv.slice(1) }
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

interface ReplaySampleInternal extends ReplaySampleResult {
  receipt?: { total: number; failed: number; assertions?: Array<{ id: string; passed: boolean }> }
  receiptOk?: boolean
  evaluatorReason?: string | null
  failedRequired?: string[]
  kernelExecuted?: boolean
  workdirBefore?: string | null
  workdirAfter?: string | null
  stateChanged?: boolean
  isolated?: boolean
}

/** Small deterministic PRNG so a recorded `orderSeed` reproduces the run order. */
function seededRandom(seed: string): () => number {
  let hash = 2166136261
  for (let index = 0; index < seed.length; index += 1) {
    hash ^= seed.charCodeAt(index)
    hash = Math.imul(hash, 16777619)
  }
  let state = hash >>> 0
  return () => {
    state = (state + 0x6d2b79f5) >>> 0
    let t = state
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

/**
 * Balanced, seeded pair order. `true` means baseline then candidate; `false`
 * means candidate then baseline. Half of the pairs run each way (as evenly as
 * an odd sample count allows), so a fixed B→C order cannot bias the comparison.
 */
function balancedOrder(runs: number, seed: string): boolean[] {
  const order = Array.from({ length: runs }, (_, index) => index < Math.floor(runs / 2))
  const random = seededRandom(seed)
  for (let index = order.length - 1; index > 0; index -= 1) {
    const swap = Math.floor(random() * (index + 1))
    const value = order[index]
    order[index] = order[swap]
    order[swap] = value
  }
  return order
}

const RECEIPT_REASON_PRIORITY = [
  'replay-evaluator-unbound',
  'replay-evaluator-invalid',
  'replay-empty-assertions',
  'replay-min-assertions',
  'replay-required-assertion-failed',
  'replay-input-changed',
  'replay-evaluator-self-reported',
]

function pickReceiptReason(reasons: readonly string[]): string | null {
  for (const reason of RECEIPT_REASON_PRIORITY) {
    if (reasons.includes(reason)) return reason
  }
  return reasons[0] ?? null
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
  // Bind the exact inputs the run is about to use. The same snapshot is
  // recomputed after execution; a difference means the evaluator/fixture (or
  // another declared input) changed while samples were running.
  const rawContractBefore = task.contract ? computeContractHashes(task.contract, taskCwd, task) : null
  const contractFlags = rawContractBefore
    ? {
        assertions: rawContractBefore.assertions ?? [],
        explicitAssertions: rawContractBefore.explicitAssertions === true,
        minAssertions: rawContractBefore.minAssertions ?? 0,
        rejectEmptyAssertions: rawContractBefore.rejectEmptyAssertions !== false,
        receiptRequired: rawContractBefore.receipt?.required !== false,
        legacy: rawContractBefore.legacyEvaluator === true,
        mode: rawContractBefore.mode ?? null,
        executionScope: (rawContractBefore.executionScope ?? 'both') as 'both' | 'candidate-only',
        requiredAssertions: rawContractBefore.requiredAssertions ?? [],
        evaluatorDigest: rawContractBefore.evaluatorDigest ?? null,
        evaluatorPath:
          typeof rawContractBefore.evaluatorPath === 'string' && rawContractBefore.evaluatorPath.trim() !== ''
            ? rawContractBefore.evaluatorPath.trim()
            : null,
        hasEvaluatorPath:
          typeof rawContractBefore.evaluatorPath === 'string' && rawContractBefore.evaluatorPath.trim() !== '',
      }
    : {
        assertions: [],
        explicitAssertions: false,
        minAssertions: 0,
        rejectEmptyAssertions: true,
        receiptRequired: false,
        legacy: true,
        mode: null,
        executionScope: 'both' as const,
        requiredAssertions: [],
        evaluatorDigest: null,
        evaluatorPath: null,
        hasEvaluatorPath: false,
      }
  const receiptExpected = Boolean(
    task.contract && contractFlags.assertions.length > 0 && contractFlags.receiptRequired && !contractFlags.legacy,
  )
  // RPL-03: Capture an immutable, isolated, read-only snapshot of the evaluator
  // file BEFORE any sample runs. Executing the verified snapshot outside the
  // workspace closes the TOCTOU window between digest verification and spawn
  // AND prevents Node/Python from resolving modules out of the untrusted cwd.
  let evaluatorFileDigestBefore: string | null = null
  let evaluatorSnapshotDigest: string | null = null
  let evaluatorSnapshotRoot: string | null = null
  let evaluatorSnapshotFile: string | null = null
  let evaluatorPathClean = true
  let snapshotDigestMatchesContract = false
  if (contractFlags.evaluatorPath) {
    const verifiedEvalPath = assertNoSymlinkEvaluator(taskCwd, contractFlags.evaluatorPath)
    if (verifiedEvalPath) {
      const evalStat = fs.lstatSync(verifiedEvalPath)
      const evalBytes = fs.readFileSync(verifiedEvalPath)
      evaluatorFileDigestBefore = sha256Bytes(evalBytes)
      const scorePart = task.score?.type === 'semantic'
        ? Buffer.from(`\0${canonicalJson(evaluatorScoreSpec(task.score))}`, 'utf8')
        : Buffer.alloc(0)
      const snapshotContractDigest = sha256Bytes(Buffer.concat([evalBytes, scorePart]))
      snapshotDigestMatchesContract =
        Boolean(contractFlags.evaluatorDigest) && snapshotContractDigest === contractFlags.evaluatorDigest
      if (receiptExpected && executor.type === 'local') {
        evaluatorSnapshotRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'nebis-replay-eval-'))
        fs.chmodSync(evaluatorSnapshotRoot, 0o700)
        const baseName = path.basename(contractFlags.evaluatorPath)
        evaluatorSnapshotFile = path.join(evaluatorSnapshotRoot, baseName)
        const snapshotMode = (evalStat.mode & 0o100) !== 0 ? 0o500 : 0o400
        const fd = fs.openSync(evaluatorSnapshotFile, 'wx', snapshotMode)
        try {
          fs.writeSync(fd, evalBytes)
          fs.fsyncSync(fd)
        } finally {
          fs.closeSync(fd)
        }
        fs.chmodSync(evaluatorSnapshotFile, snapshotMode)
        fs.chmodSync(evaluatorSnapshotRoot, 0o500)
        evaluatorSnapshotDigest = sha256Bytes(fs.readFileSync(evaluatorSnapshotFile))
        if (evaluatorSnapshotDigest !== evaluatorFileDigestBefore) {
          snapshotDigestMatchesContract = false
        }
      } else {
        evaluatorSnapshotDigest = evaluatorFileDigestBefore
      }
    } else {
      evaluatorPathClean = false
      snapshotDigestMatchesContract = false
    }
  }
  const envFingerprint = environmentDigest(parentEnv, executor, {
    cwd: taskCwd,
    passed,
    explicit,
    envValues: env,
  })
  const envHash = environmentHash(envFingerprint)
  const inputBase = {
    task,
    taskCwd,
    baselineCwd,
    candidateCwd,
    baselineDigest: baseline?.digest ?? null,
    candidateDigest: candidate?.digest ?? null,
    // A contract that pins `inputDigest` must not feed that pin into the digest
    // it pins; the pin is compared against the digest of everything else.
    contract: contractForInput(rawContractBefore),
    environment: envFingerprint,
    effectivePolicyHash,
  }
  const inputDigestBefore = replayInputDigest(inputBase)
  const baselineInputDigest = paired ? baseline!.digest : inputDigestBefore
  const candidateInputDigest = paired ? candidate!.digest : inputDigestBefore
  if (rawContractBefore?.inputDigestPin && rawContractBefore.inputDigestPin !== baselineInputDigest) {
    throw new ReplayError('task.contract.inputDigest does not match the declared baseline input digest')
  }
  const orderSeedRaw = task.order_seed ?? (config as Record<string, unknown>).REPLAY_ORDER_SEED
  const orderSeed =
    orderSeedRaw !== undefined && orderSeedRaw !== null
      ? String(orderSeedRaw)
      : randomBytes(8).toString('hex')
  const orderPairs = balancedOrder(totalRuns, orderSeed)
  const sampleIsolation = executor.type === 'local' && config.REPLAY_SAMPLE_ISOLATION === true
  const isolationMode =
    executor.type === 'docker'
      ? executor.mount === 'snapshot' || executor.mount === 'ro'
        ? 'isolated'
        : 'shared'
      : sampleIsolation
        ? 'isolated'
        : 'shared'

  const runOne = (
    side: 'baseline' | 'candidate',
    cmd: string,
    runCwd: string,
    artifact: ReplayArtifact | null,
    pairIndex: number,
  ): ReplaySampleInternal => {
    let tempRoot: string | null = null
    let receiptRoot: string | null = null
    let sampleCwd = runCwd
    let effectiveExecutor: ResolvedExecutor = executor
    let isolated = isolationMode === 'isolated'
    try {
      if (executor.type === 'docker' && executor.mount === 'snapshot') {
        // Every baseline and candidate sample gets its own clean copy. Reusing
        // one snapshot across runs lets an earlier sample's writes contaminate
        // later measurements (and leaks state between the two variants).
        tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'nebis-replay-snapshot-'))
        const workspace = path.join(tempRoot, 'workspace')
        copySnapshot(runCwd, workspace, executor.snapshot)
        sampleCwd = workspace
        effectiveExecutor = { ...executor, mountSource: workspace }
        isolated = true
      } else if (sampleIsolation) {
        // Local isolation: copy the workspace for this sample, run in the copy,
        // and remove it afterwards. Writes in one sample cannot be seen by the
        // other side or by later samples.
        tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'nebis-replay-sample-'))
        const workspace = path.join(tempRoot, 'workspace')
        copyWorkspaceForSample(runCwd, workspace)
        sampleCwd = workspace
        isolated = true
      }
      const workdirBefore = workspaceDigest(sampleCwd).digest
      const sampleEnv: NodeJS.ProcessEnv = { ...env }
      let receiptFile: string | null = null
      let directExec: DirectEvaluatorExec | null = null
      const sampleReceiptExpected =
        receiptExpected && (contractFlags.executionScope === 'both' || side === 'candidate')
      const evaluatorBindingAttempted =
        Boolean(contractFlags.evaluatorPath) &&
        (sampleReceiptExpected || commandReferencesEvaluator(cmd, contractFlags.evaluatorPath!, sampleCwd))
      let evaluatorBound = true
      if (evaluatorBindingAttempted) {
        // RPL-02 / RPL-03: when evaluatorPath is declared, the kernel resolves
        // and spawns the immutable evaluator snapshot directly without a shell.
        // Commands that try to spoof binding, escape via symlinks, modify the
        // evaluator between check and spawn (TOCTOU), or hijack the runtime via
        // PATH/NODE_OPTIONS/etc. are rejected and never receive the digest.
        directExec = evaluatorPathClean && snapshotDigestMatchesContract
          ? resolveDirectEvaluatorExec(cmd, contractFlags.evaluatorPath!, sampleCwd, executor.type, parentEnv, base)
          : null
        const hasPathOverride = Object.keys(task.env ?? {}).some((key) => key.toUpperCase() === 'PATH')
        if (!directExec) {
          evaluatorBound = false
        } else if (hasPathOverride || Object.keys(sampleEnv).some((key) => isRuntimeInjectionEnvKey(key))) {
          evaluatorBound = false
          directExec = null
        } else if (evaluatorFileDigestBefore) {
          try {
            const liveDigest = sha256Bytes(fs.readFileSync(directExec.resolvedPath))
            if (liveDigest !== evaluatorFileDigestBefore) {
              evaluatorBound = false
              directExec = null
            } else if (executor.type === 'local' && evaluatorSnapshotFile) {
              const snapDigest = sha256Bytes(fs.readFileSync(evaluatorSnapshotFile))
              if (snapDigest !== evaluatorFileDigestBefore) {
                evaluatorBound = false
                directExec = null
              } else {
                // Execute the immutable isolated snapshot outside the workspace.
                const nextArgv = [...directExec.argv]
                nextArgv[directExec.targetArgIndex] = evaluatorSnapshotFile
                directExec = { ...directExec, argv: nextArgv }
                if (directExec.interpreter === 'python' || directExec.interpreter === 'python3') {
                  sampleEnv.PYTHONSAFEPATH = '1'
                  sampleEnv.PYTHONDONTWRITEBYTECODE = '1'
                }
              }
            }
          } catch {
            evaluatorBound = false
            directExec = null
          }
        }
      }
      if (sampleReceiptExpected && evaluatorBound) {
        // The evaluator learns the two digests it must echo; the receipt itself
        // goes to a per-sample file (or the last stdout line for exit cards).
        sampleEnv.NEBIS_EVALUATOR_DIGEST = contractFlags.evaluatorDigest ?? ''
        sampleEnv.NEBIS_EVALUATOR_INPUT_DIGEST = side === 'baseline' ? baselineInputDigest : candidateInputDigest
        receiptRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'nebis-replay-receipt-'))
        const receiptName = `receipt-${side}-${pairIndex}.json`
        receiptFile = path.join(receiptRoot, receiptName)
        if (executor.type !== 'docker') {
          sampleEnv.NEBIS_EVALUATOR_RECEIPT = receiptFile
        } else {
          // Mount a dedicated per-sample receipt directory so even read-only
          // workspace mounts can record receipts without touching the project.
          effectiveExecutor = {
            ...effectiveExecutor,
            type: 'docker',
            receiptMount: { hostDir: receiptRoot, containerDir: '/nebis-receipt' },
          } as ResolvedExecutor
          sampleEnv.NEBIS_EVALUATOR_RECEIPT = `/nebis-receipt/${receiptName}`
        }
      }
      // Fail closed when evaluator binding failed: never fall back to spawning
      // an untrusted or tampered command via `/bin/sh -c`. Keep `spawnError: null`
      // so the gate surfaces `replay-evaluator-unbound` as the primary reason.
      const command: ReplayCommandResult =
        evaluatorBindingAttempted && !evaluatorBound
          ? {
              exit: 1,
              signal: null,
              timedOut: false,
              spawnError: null,
              error: 'refused to execute unbound evaluator command via shell',
              durationMs: 0,
              stdout: '',
            }
          : runCommand(cmd, {
              cwd: sampleCwd,
              timeoutMs,
              env: sampleEnv,
              executor: effectiveExecutor,
              input: artifact?.bytes,
              ...(directExec && evaluatorBound ? { directArgv: directExec.argv } : {}),
            })
      if (sampleReceiptExpected && evaluatorBound && directExec && evaluatorFileDigestBefore) {
        try {
          const postLiveDigest = sha256Bytes(fs.readFileSync(directExec.resolvedPath))
          if (postLiveDigest !== evaluatorFileDigestBefore) {
            evaluatorBound = false
          }
        } catch {
          evaluatorBound = false
        }
      }
      const scored = scoreOf(task, command, artifact?.digest)
      let receipt: ReplaySampleInternal['receipt']
      let receiptOk: boolean | undefined
      let evaluatorReason: string | null = null
      let failedRequired: string[] | undefined
      let score = scored.score
      if (sampleReceiptExpected) {
        let fileText: string | null = null
        if (receiptFile) {
          fileText = readReceiptFileSafe(receiptFile)
          try { fs.rmSync(receiptFile, { force: true }) } catch { /* best-effort */ }
        }
        const parsed = parseEvaluatorReceipt(command.stdout, fileText)
        const expected: ReceiptExpectation = {
          evaluatorDigest: contractFlags.evaluatorDigest,
          inputDigest: side === 'baseline' ? baselineInputDigest : candidateInputDigest,
          minAssertions: contractFlags.minAssertions,
          rejectEmptyAssertions: contractFlags.rejectEmptyAssertions,
          requiredAssertions: contractFlags.requiredAssertions,
          declaredAssertions: contractFlags.assertions.map((assertion) => assertion.id),
          hasEvaluatorPath: contractFlags.hasEvaluatorPath,
          side,
        }
        const check = checkEvaluatorReceipt(parsed, expected)
        if (!evaluatorBound) {
          receiptOk = false
          evaluatorReason = 'replay-evaluator-unbound'
        } else {
          receiptOk = check.ok
          evaluatorReason = check.reason
        }
        if (check.failedRequired.length > 0) failedRequired = check.failedRequired
        if (check.receipt) {
          receipt = {
            total: check.receipt.total,
            failed: check.receipt.failed,
            assertions: check.receipt.assertions,
          }
        }
        // The evaluator's own assertion failures are authoritative for a
        // pass/fail card: an exit 0 that reports failed assertions is not a pass.
        const binary =
          task.score.type === 'exit' ||
          (task.score.type === 'semantic' && (task.score?.mode ?? 'binary') === 'binary')
        if (receiptOk && check.receipt) {
          const claimedPass =
            task.score.type === 'exit'
              ? command.exit === (Number.isInteger(task.score.expect) ? task.score.expect : 0)
              : binary
                ? scored.score === 1
                : // A measured number/ratio has no exit-code notion of "pass":
                  // every candidate sample is a claimed measurement, so a
                  // required assertion that failed on it invalidates the run.
                  side === 'candidate'
          const failedRequiredAssertions = contractFlags.requiredAssertions.filter((id) => {
            const entry = check.receipt!.assertions.find((assertion) => assertion.id === id)
            return Boolean(entry) && entry!.passed !== true
          })
          // A normal failing sample (exit 1) may fail a required assertion; a
          // sample that claims success while its required assertion failed is
          // an inconsistent evaluator.
          if (claimedPass && failedRequiredAssertions.length > 0) {
            receiptOk = false
            evaluatorReason = 'replay-required-assertion-failed'
            failedRequired = failedRequiredAssertions
          }
          if (check.receipt.failed > 0 && binary) score = 0
        }
      }
      const workdirAfter = workspaceDigest(sampleCwd).digest
      return {
        ...command,
        ...scored,
        score,
        ...(receipt ? { receipt } : {}),
        ...(receiptOk !== undefined ? { receiptOk } : {}),
        ...(evaluatorReason ? { evaluatorReason } : {}),
        ...(failedRequired ? { failedRequired } : {}),
        ...(directExec && evaluatorBound ? { kernelExecuted: true } : {}),
        workdirBefore,
        workdirAfter,
        stateChanged: workdirBefore !== workdirAfter,
        isolated,
      }
    } finally {
      if (receiptRoot) {
        try { fs.rmSync(receiptRoot, { recursive: true, force: true }) } catch { /* temp cleanup */ }
      }
      if (tempRoot) {
        try { fs.rmSync(tempRoot, { recursive: true, force: true }) } catch { /* temp cleanup */ }
      }
    }
  }

  // Interleaved and balanced: each pair randomly runs B→C or C→B (from the
  // recorded seed), so neither variant always gets the first (cold) slot.
  const baselineResults: ReplaySampleInternal[] = []
  const candidateResults: ReplaySampleInternal[] = []
  const order: string[] = []
  try {
    for (let i = 0; i < totalRuns; i += 1) {
      const sequence = orderPairs[i] ? ['baseline', 'candidate'] : ['candidate', 'baseline']
      for (const side of sequence) {
        if (side === 'baseline') {
          baselineResults.push(runOne('baseline', baselineCmd, baselineCwd, baseline, i))
        } else {
          candidateResults.push(runOne('candidate', candidateCmd, candidateCwd, paired ? candidate : null, i))
        }
        order.push(side)
      }
    }
  } finally {
    if (evaluatorSnapshotRoot) {
      try {
        fs.chmodSync(evaluatorSnapshotRoot, 0o700)
        if (evaluatorSnapshotFile) fs.chmodSync(evaluatorSnapshotFile, 0o600)
        fs.rmSync(evaluatorSnapshotRoot, { recursive: true, force: true })
      } catch {
        /* best-effort cleanup of isolated evaluator snapshot */
      }
    }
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
  if (parseErrors > 0) {
    warnings.push(
      task.score.type === 'number'
        ? `score-unparsed(${parseErrors}/${totalRuns * 2} runs): the last non-empty stdout line was not a number`
        : `score-unparsed(${parseErrors}/${totalRuns * 2} runs)`,
    )
  }

  const minPassDeltaRaw =
    task.min_pass_delta ??
    task.minPassDelta ??
    ((config as Record<string, unknown>).REPLAY_MIN_PASS_DELTA as number | null | undefined)
  const minPassDelta =
    typeof minPassDeltaRaw === 'number' && Number.isFinite(minPassDeltaRaw) && minPassDeltaRaw > 0
      ? minPassDeltaRaw
      : null
  const alphaRaw = (config as Record<string, unknown>).REPLAY_ALPHA
  const alpha =
    typeof alphaRaw === 'number' && Number.isFinite(alphaRaw) && alphaRaw > 0 && alphaRaw < 1 ? alphaRaw : 0.05
  const decision = decideReplayVerdict({
    scoreType: task.score.type ?? 'exit',
    mode: task.score.mode,
    baselineScores: baselineResults.map((entry) => entry.score),
    candidateScores: candidateResults.map((entry) => entry.score),
    runs: totalRuns,
    minEffect: task.min_effect ?? null,
    minPassDelta,
    alpha,
  })
  const baselineStats = decision.baselineStats
  const candidateStats = decision.candidateStats
  const sigma = decision.sigma
  const delta = decision.delta
  const se = decision.se
  const ci = decision.ci
  const isBinarySemantic = task.score.type === 'semantic' && (task.score.mode ?? 'binary') === 'binary'
  const baselinePasses = decision.baselinePasses
  const candidatePasses = decision.candidatePasses
  const verdict = decision.verdict
  warnings.push(...decision.warnings)

  const rawContract = task.contract ? computeContractHashes(task.contract, taskCwd, task) : null
  if (canonicalJson(rawContractBefore) !== canonicalJson(rawContract)) {
    warnings.push(
      'replay-input-changed-during-run: evaluator/fixture/contract bytes changed while the replay was running; the numbers may not describe the declared inputs',
    )
  }
  const inputDigestAfter = replayInputDigest({ ...inputBase, contract: contractForInput(rawContract) })
  if (inputDigestBefore !== inputDigestAfter && !warnings.some((entry) => String(entry).startsWith('replay-input-changed-during-run'))) {
    warnings.push(
      'replay-input-changed-during-run: the declared replay inputs changed while samples were running',
    )
  }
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

  // Evaluator evidence: every expected sample must be kernel-executed via a
  // verified evaluator snapshot and carry a valid receipt bound to this run's
  // evaluator/input digests. Self-reported receipts without a kernel-executed
  // evaluator remain visible for diagnostics but never satisfy the L2 gate.
  const evaluatorSamples = [
    ...baselineResults.map((entry, index) => ({
      side: 'baseline',
      index,
      receiptOk: entry.receiptOk === true,
      kernelExecuted: entry.kernelExecuted === true,
      reason: entry.evaluatorReason ?? null,
      failedRequired: entry.failedRequired ?? [],
      receipt: entry.receipt ?? null,
    })),
    ...candidateResults.map((entry, index) => ({
      side: 'candidate',
      index,
      receiptOk: entry.receiptOk === true,
      kernelExecuted: entry.kernelExecuted === true,
      reason: entry.evaluatorReason ?? null,
      failedRequired: entry.failedRequired ?? [],
      receipt: entry.receipt ?? null,
    })),
  ]
  const expectedSampleResults =
    contractFlags.executionScope === 'candidate-only' ? candidateResults : allSampleResults
  const expectedEvaluatorSamples =
    contractFlags.executionScope === 'candidate-only'
      ? evaluatorSamples.filter((entry) => entry.side === 'candidate')
      : evaluatorSamples
  const evaluator: ReplayEvaluatorSummary = (() => {
    const receipts = {
      baseline: baselineResults.filter((entry) => entry.receiptOk === true).length,
      candidate: candidateResults.filter((entry) => entry.receiptOk === true).length,
      valid: expectedEvaluatorSamples.filter((entry) => entry.receiptOk === true).length,
      expected: receiptExpected ? expectedSampleResults.length : 0,
    }
    const allKernelExecuted = Boolean(
      contractFlags.hasEvaluatorPath &&
        expectedSampleResults.length > 0 &&
        expectedSampleResults.every((entry) => entry.kernelExecuted === true),
    )
    const snapshotVerified = Boolean(
      contractFlags.hasEvaluatorPath &&
        evaluatorPathClean &&
        snapshotDigestMatchesContract,
    )
    const base = {
      contractPresent: Boolean(rawContractBefore),
      assertions: contractFlags.assertions,
      assertionCount: contractFlags.assertions.length,
      minAssertions: contractFlags.minAssertions,
      rejectEmptyAssertions: contractFlags.rejectEmptyAssertions,
      receiptRequired: contractFlags.receiptRequired,
      executionScope: contractFlags.executionScope,
      hasEvaluatorPath: contractFlags.hasEvaluatorPath,
      evaluatorDigest: contractFlags.evaluatorDigest,
      evaluatorSnapshotDigest: evaluatorSnapshotDigest ?? evaluatorFileDigestBefore,
      inputDigest: baselineInputDigest,
      requiredAssertions: contractFlags.requiredAssertions,
      kernelExecuted: allKernelExecuted,
      snapshotVerified,
      receipts,
      samples: evaluatorSamples,
    }
    const legacyAllowed = Boolean((config as Record<string, unknown>).REPLAY_ALLOW_LEGACY_EVALUATOR)
    if (!rawContractBefore) {
      return {
        ...base,
        legacy: true,
        legacyAllowed,
        evidenceLevel: 'legacy',
        mode: 'legacy',
        ok: false,
        reason: 'replay-evaluator-contract-missing',
        reasons: ['replay-evaluator-contract-missing'],
        failedRequired: [],
      }
    }
    if (
      contractFlags.assertions.length === 0 &&
      contractFlags.explicitAssertions &&
      contractFlags.rejectEmptyAssertions
    ) {
      const level = contractFlags.hasEvaluatorPath && allKernelExecuted && snapshotVerified
        ? 'independent'
        : 'self-reported'
      return {
        ...base,
        legacy: false,
        legacyAllowed: false,
        evidenceLevel: level,
        mode: level,
        ok: false,
        reason: 'replay-empty-assertions',
        reasons: ['replay-empty-assertions'],
        failedRequired: [],
      }
    }
    if (contractFlags.legacy) {
      return {
        ...base,
        legacy: true,
        legacyAllowed,
        evidenceLevel: 'legacy',
        mode: 'legacy',
        ok: false,
        reason: 'replay-evaluator-contract-missing',
        reasons: ['replay-evaluator-contract-missing'],
        failedRequired: [],
      }
    }
    const reasons = [
      ...new Set(
        expectedEvaluatorSamples
          .map((entry) => entry.reason)
          .filter((reason): reason is string => typeof reason === 'string' && reason !== ''),
      ),
    ]
    const failedRequired = [...new Set(expectedEvaluatorSamples.flatMap((entry) => entry.failedRequired))]
    const receiptsValid =
      expectedEvaluatorSamples.length > 0 && expectedEvaluatorSamples.every((entry) => entry.receiptOk === true)
    const independentEligible =
      contractFlags.hasEvaluatorPath &&
      contractFlags.mode !== 'self-reported' &&
      allKernelExecuted &&
      snapshotVerified
    const evidenceLevel = independentEligible ? 'independent' : 'self-reported'
    if (!contractFlags.hasEvaluatorPath || contractFlags.mode === 'self-reported') {
      if (!reasons.includes('replay-evaluator-self-reported')) {
        reasons.push('replay-evaluator-self-reported')
      }
    } else if (!allKernelExecuted || !snapshotVerified) {
      if (!reasons.includes('replay-evaluator-unbound')) {
        reasons.unshift('replay-evaluator-unbound')
      }
    }
    const ok =
      evidenceLevel === 'independent' &&
      contractFlags.hasEvaluatorPath &&
      allKernelExecuted &&
      snapshotVerified &&
      reasons.length === 0 &&
      receiptsValid
    return {
      ...base,
      legacy: false,
      legacyAllowed: false,
      evidenceLevel,
      mode: evidenceLevel,
      ok,
      reason: ok ? null : pickReceiptReason(reasons),
      reasons: ok ? [] : reasons,
      failedRequired,
    }
  })()
  const stateChanged = allSampleResults.some((entry) => entry.stateChanged === true)
  const stateContaminated = allSampleResults.some(
    (entry) => entry.stateChanged === true && entry.isolated !== true,
  )
  if (stateContaminated) {
    warnings.push(
      'replay-state-contaminated: a sample changed the shared workspace, so the samples are not independent; enable REPLAY_SAMPLE_ISOLATION or use a fresh workspace',
    )
  }
  const workdirDigest = {
    baseline: baselineResults.map((entry) => ({
      before: entry.workdirBefore ?? null,
      after: entry.workdirAfter ?? null,
      changed: entry.stateChanged === true,
      isolated: entry.isolated === true,
    })),
    candidate: candidateResults.map((entry) => ({
      before: entry.workdirBefore ?? null,
      after: entry.workdirAfter ?? null,
      changed: entry.stateChanged === true,
      isolated: entry.isolated === true,
    })),
  }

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
    ...(minPassDelta !== null ? { minPassDelta } : {}),
    // The legacy 2-SE threshold in force when this run was executed; the legacy
    // gate reads it back instead of a later config change (default 2).
    sigmaMultiplier:
      Number.isFinite(Number((config as Record<string, unknown>).SIGMA_MULTIPLIER)) &&
      Number((config as Record<string, unknown>).SIGMA_MULTIPLIER) > 0
        ? Number((config as Record<string, unknown>).SIGMA_MULTIPLIER)
        : 2,
    evaluator,
    test: decision.test,
    robust: decision.robust,
    outliers: decision.outliers,
    target: task.target,
    cwd: taskCwd,
    // The body the candidate command was pointed at, hashed before the runs.
    // `null` says the card named no artifact, which is a fact the gate reads.
    candidateHash: candidate?.hash ?? null,
    candidateDigest: candidate?.digest ?? null,
    ...(paired ? { baselineDigest: baseline!.digest } : {}),
    ...(paired ? { input: task.input, baselineHash: baseline!.hash } : {}),
    // The card that produced these numbers, and the environment they ran in.
    // Name lists only: a value in the record would put an operator's token into
    // a file that gets committed and read by a model.
    taskHash: replayTaskHash(task),
    taskDigest: replayTaskDigest(task),
    hashAlgo: 'sha256',
    hashLength: 64,
    inputDigestBefore,
    inputDigestAfter,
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
        ({
          exit,
          signal,
          timedOut,
          durationMs,
          score,
          parseError,
          error,
          runError,
          inputHash,
          semantic,
          receipt,
          evaluatorReason,
          kernelExecuted,
          workdirBefore,
          workdirAfter,
          stateChanged: sampleStateChanged,
          isolated,
        }: ReplaySampleInternal) => ({
          ...(inputHash ? { inputHash } : {}),
          ...(semantic ? { semantic } : {}),
          ...(receipt ? { receipt } : {}),
          ...(evaluatorReason ? { evaluatorReason } : {}),
          ...(kernelExecuted !== undefined ? { kernelExecuted } : {}),
          exit,
          signal,
          timedOut,
          durationMs,
          score,
          parseError,
          runError: runError ?? null,
          error,
          ...(workdirBefore !== undefined ? { workdirBefore } : {}),
          ...(workdirAfter !== undefined ? { workdirAfter } : {}),
          ...(sampleStateChanged !== undefined ? { stateChanged: sampleStateChanged } : {}),
          ...(isolated !== undefined ? { isolated } : {}),
        }),
      ),
    },
    candidate: {
      cmd: candidateCmd,
      cwd: candidateCwd,
      ...candidateStats,
      results: candidateResults.map(
        ({
          exit,
          signal,
          timedOut,
          durationMs,
          score,
          parseError,
          error,
          runError,
          inputHash,
          semantic,
          receipt,
          evaluatorReason,
          kernelExecuted,
          workdirBefore,
          workdirAfter,
          stateChanged: sampleStateChanged,
          isolated,
        }: ReplaySampleInternal) => ({
          ...(inputHash ? { inputHash } : {}),
          ...(semantic ? { semantic } : {}),
          ...(receipt ? { receipt } : {}),
          ...(evaluatorReason ? { evaluatorReason } : {}),
          ...(kernelExecuted !== undefined ? { kernelExecuted } : {}),
          exit,
          signal,
          timedOut,
          durationMs,
          score,
          parseError,
          runError: runError ?? null,
          error,
          ...(workdirBefore !== undefined ? { workdirBefore } : {}),
          ...(workdirAfter !== undefined ? { workdirAfter } : {}),
          ...(sampleStateChanged !== undefined ? { stateChanged: sampleStateChanged } : {}),
          ...(isolated !== undefined ? { isolated } : {}),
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
    orderSeed,
    sampleIsolation: isolationMode === 'isolated',
    stateChanged,
    stateContaminated,
    workdirDigest,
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
