/**
 * Replay verification contract hashing, environment allowlisting, and
 * deterministic task/environment fingerprinting.
 */
import fs from 'node:fs'
import path from 'node:path'

import { sha256Bytes } from './util.js'
import { ReplayError } from './replay-error.js'
import { resolveReplayPath } from './replay-path.js'
import type { SnapshotSpec } from './replay-snapshot.js'

export const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/

export interface ReplayTaskSide {
  cmd?: string | null
  cwd?: string
  artifact?: string
  [key: string]: unknown
}

export interface ReplayScoreSpec {
  type?: string | null
  mode?: string
  expect?: unknown
  allow_nonzero_exit?: unknown
  must_match?: unknown
  must_not_match?: unknown
  json_fields?: unknown
  min_length?: unknown
  max_length?: unknown
  [key: string]: unknown
}

export interface ReplayExecutorDeclaration {
  type?: unknown
  image?: unknown
  network?: unknown
  mount?: unknown
  args?: unknown
  snapshot?: unknown
  [key: string]: unknown
}

export interface ReplayContractSpec {
  fixturePaths?: unknown
  evaluatorPath?: unknown
  evaluatorVersion?: unknown
  [key: string]: unknown
}

export interface ReplayTask {
  id?: string
  target?: string
  baseline?: ReplayTaskSide
  candidate?: ReplayTaskSide | null
  runs?: number
  score?: ReplayScoreSpec
  min_effect?: number
  timeout_ms?: number
  cwd?: string
  env?: Record<string, unknown>
  env_allow?: unknown[]
  executor?: ReplayExecutorDeclaration
  contract?: ReplayContractSpec
  input?: string
  [key: string]: unknown
}

/** A task that has passed `validateReplayTask`. */
export interface NormalizedReplayTask extends ReplayTask {
  id: string
  target: string
  baseline: ReplayTaskSide & { cmd: string }
  score: ReplayScoreSpec
}

export interface ReplayContractHashes {
  evaluatorVersion?: unknown
  fixturePaths?: unknown[]
  evaluatorPath?: unknown
  fixtureHash: string | null
  evaluatorHash: string | null
  effectivePolicyHash?: string
}

export interface ReplayRecordedSample {
  inputHash?: string
  semantic?: unknown
  exit?: number | null
  signal?: string | null
  timedOut?: boolean
  durationMs?: number
  score?: number
  parseError?: boolean
  runError?: string | null
  error?: string | null
  [key: string]: unknown
}

export interface ReplayRunSide {
  cmd?: string | null
  cwd?: string
  mean?: number
  n?: number
  sigma?: number
  results?: ReplayRecordedSample[]
  passes?: number
  [key: string]: unknown
}

export interface ReplayRunEvidence {
  level?: string
  isolated?: boolean
  digestPinned?: boolean
  environmentHash?: string
  effectivePolicyHash?: string
  policyHash?: unknown
  replayPolicyHash?: unknown
  [key: string]: unknown
}

export interface ReplayExecutorRecord {
  type?: string
  image?: string | null
  network?: string | null
  mount?: string | null
  args?: string[]
  securityBaseline?: unknown
  snapshot?: SnapshotSpec
  mountSource?: string
  [key: string]: unknown
}

export interface ReplayCommandResult {
  exit: number | null
  signal: string | null
  timedOut: boolean
  spawnError: string | null
  error: string | null
  durationMs: number
  stdout: string
}

export interface ReplayScoreOutcome {
  score: number
  parseError: boolean
  runError?: string
  inputHash?: string
  semantic?: unknown
}

export type ReplaySampleResult = ReplayCommandResult & ReplayScoreOutcome

export interface EnvironmentFingerprint {
  node: string
  platform: string
  arch: string
  executor: 'docker' | 'local'
  image?: unknown
  pathHash: string
  lockfile?: string
  lockfileHash?: string
  envKeysHash?: string
}

export interface ReplayRunRecord {
  id?: string
  task?: string | null
  taskHash?: string | null
  target?: string | null
  targetHash?: string | null
  candidateHash?: string | null
  baselineHash?: string | null
  cwd?: string
  input?: string
  runs?: number
  runsRequested?: number
  runsOverridden?: boolean
  runsExecuted?: number
  runsSucceeded?: number
  runsFailed?: number
  runsTimedOut?: number
  runsSkipped?: number
  score?: unknown
  scoreSpec?: ReplayScoreSpec
  contract?: unknown
  effectivePolicy?: unknown
  effectivePolicyHash?: string
  minEffect?: unknown
  finished?: string
  started?: string
  environment?: EnvironmentFingerprint
  environmentHash?: string
  env?: { passed: string[]; explicit: string[]; inherited: boolean }
  executor?: ReplayExecutorRecord | null
  executorType?: string | null
  evidence?: ReplayRunEvidence
  passes?: { baseline: number; candidate: number }
  baseline?: ReplayRunSide | null
  candidate?: ReplayRunSide | null
  sigma?: number
  sigmaBaseline?: number
  sigmaCandidate?: number
  se?: number
  ci?: { low: number; high: number }
  runOrder?: string[]
  warnings?: unknown[]
  parseErrors?: number
  delta?: number
  verdict?: string | null
  baselineUnscored?: boolean
  [key: string]: unknown
}

function hashSafeRelativeFile(baseDir: string, relPath: unknown, label: string): Buffer {
  const root = fs.realpathSync(path.resolve(baseDir))
  const resolved = resolveReplayPath(root, relPath, label)
  const rel = path.relative(root, resolved)
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new ReplayError(`${label} escapes task cwd: ${JSON.stringify(relPath)}`)
  }
  let stat: fs.Stats
  try {
    stat = fs.lstatSync(resolved)
  } catch {
    throw new ReplayError(`${label} not found: ${JSON.stringify(relPath)}`)
  }
  if (!stat.isFile()) throw new ReplayError(`${label} must be a regular file: ${JSON.stringify(relPath)}`)
  return fs.readFileSync(resolved)
}

/**
 * Compute deterministic SHA-256 digests for a task's declared Verification Contract
 * (fixtures + evaluator script/command) so post-run tampering is caught by the gate.
 */
export function evaluatorScoreSpec(score: unknown): ReplayScoreSpec {
  if (!score || typeof score !== 'object' || Array.isArray(score)) return { type: 'exit' }
  const record = score as ReplayScoreSpec
  return {
    ...record,
    type: record.type ?? 'exit',
  }
}

export function computeContractHashes(contract: unknown, taskCwd: string, task: ReplayTask = {}): ReplayContractHashes | null {
  if (!contract || typeof contract !== 'object') return null
  const spec = contract as ReplayContractSpec
  let fixtureHash: string | null = null
  const fixturePaths: unknown[] = Array.isArray(spec.fixturePaths) ? [...new Set(spec.fixturePaths)].sort() : []
  if (fixturePaths.length > 0) {
    const chunks: Buffer[] = []
    for (const rel of fixturePaths) {
      const bytes = hashSafeRelativeFile(taskCwd, rel, 'task.contract.fixturePaths')
      chunks.push(Buffer.from(`${rel}\0`, 'utf8'), bytes, Buffer.from('\n', 'utf8'))
    }
    fixtureHash = sha256Bytes(Buffer.concat(chunks)).slice(0, 16)
  }
  let evaluatorHash: string | null = null
  if (typeof spec.evaluatorPath === 'string' && spec.evaluatorPath.trim()) {
    const bytes = hashSafeRelativeFile(taskCwd, spec.evaluatorPath, 'task.contract.evaluatorPath')
    const scorePart = task.score?.type === 'semantic'
      ? Buffer.from(`\0${canonicalJson(evaluatorScoreSpec(task.score))}`, 'utf8')
      : Buffer.alloc(0)
    evaluatorHash = sha256Bytes(Buffer.concat([bytes, scorePart])).slice(0, 16)
  } else {
    evaluatorHash = sha256Bytes(
      Buffer.from(
        canonicalJson({
          baseline: task.baseline?.cmd ?? null,
          candidate: task.candidate?.cmd ?? null,
          score: evaluatorScoreSpec(task.score),
          minEffect: task.min_effect ?? task.minEffect ?? null,
        }),
        'utf8',
      ),
    ).slice(0, 16)
  }
  return {
    ...(spec.evaluatorVersion ? { evaluatorVersion: spec.evaluatorVersion } : {}),
    ...(fixturePaths.length > 0 ? { fixturePaths } : {}),
    ...(spec.evaluatorPath ? { evaluatorPath: spec.evaluatorPath } : {}),
    fixtureHash,
    evaluatorHash,
  }
}

/** Re-verify a recorded replay run's contract digests against current files on disk. */
export interface VerifyReplayContractOptions {
  config?: unknown
  expectedEffectivePolicyHash?: unknown
}

export function verifyReplayContract(
  run: unknown,
  task: ReplayTask | null = null,
  fallbackCwd: string = process.cwd(),
  { config = null, expectedEffectivePolicyHash = null }: VerifyReplayContractOptions = {},
): { ok: boolean; reason: string | null } {
  const record = (run ?? {}) as ReplayRunRecord
  if (expectedEffectivePolicyHash) {
    const recordedContract = record.contract as ReplayContractHashes | null | undefined
    const recordedHash = recordedContract?.effectivePolicyHash ?? record?.effectivePolicyHash ?? record?.evidence?.effectivePolicyHash ?? null
    if (!recordedHash || recordedHash !== expectedEffectivePolicyHash) {
      return { ok: false, reason: 'replay-policy-changed' }
    }
  }
  const cfg = config as { __teamState?: { replayPolicyHash?: unknown } } | null | undefined
  const teamState = cfg?.__teamState
  const currentReplayPolicyHash =
    typeof teamState?.replayPolicyHash === 'string' ? teamState.replayPolicyHash : null
  const runEvidence = record.evidence
  const runReplayPolicyHash =
    typeof runEvidence?.replayPolicyHash === 'string' ? runEvidence.replayPolicyHash : null
  if (currentReplayPolicyHash && runReplayPolicyHash && currentReplayPolicyHash !== runReplayPolicyHash) {
    return { ok: false, reason: 'replay-policy-changed' }
  }
  const contract = record.contract as ReplayContractHashes | null | undefined
  if (!contract || typeof contract !== 'object') return { ok: true, reason: null }
  const baseCwd = typeof record.cwd === 'string' && record.cwd ? record.cwd : fallbackCwd
  let current: ReplayContractHashes
  try {
    current = computeContractHashes(contract, baseCwd, task ?? {
      baseline: { cmd: record.baseline?.cmd },
      candidate: { cmd: record.candidate?.cmd },
      score: record.scoreSpec ?? { type: record.score as string | null },
      minEffect: record.minEffect,
    }) as ReplayContractHashes
  } catch (err) {
    const failure = err as Error
    return { ok: false, reason: `replay-contract-unreadable(${failure.message})` }
  }
  if (contract.fixtureHash && current.fixtureHash !== contract.fixtureHash) {
    return { ok: false, reason: 'replay-fixture-changed' }
  }
  if (contract.evaluatorHash && current.evaluatorHash !== contract.evaluatorHash) {
    return { ok: false, reason: 'replay-evaluator-changed' }
  }
  return { ok: true, reason: null }
}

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

export function isSecretName(name: unknown): boolean {
  return typeof name === 'string' && LOOKS_SECRET.test(name)
}

export function buildReplayEnv(task: ReplayTask = {}, parent: NodeJS.ProcessEnv = process.env): { env: NodeJS.ProcessEnv; passed: string[]; explicit: string[] } {
  const env: NodeJS.ProcessEnv = {}
  const passed: string[] = []
  for (const name of SAFE_ENV) {
    if (parent[name] === undefined) continue
    if (isSecretName(name)) continue
    env[name] = parent[name]
    passed.push(name)
  }
  // An explicit opt-in is honoured even for a credential-shaped name: the
  // operator wrote it down, and a task that runs `gh` or `npm publish` may need
  // it. The run records the name, never the value.
  const allowed = (Array.isArray(task.env_allow) ? task.env_allow : []) as string[]
  for (const name of allowed) {
    if (parent[name] === undefined) continue
    env[name] = parent[name]
    if (!passed.includes(name)) passed.push(name)
  }
  const explicit: string[] = []
  for (const [name, value] of Object.entries(task.env ?? {})) {
    env[name] = String(value)
    explicit.push(name)
  }
  passed.sort()
  explicit.sort()
  return { env, passed, explicit }
}

/** Stable JSON, so the same card always hashes the same way. */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map((item) => canonicalJson(item)).join(',')}]`
  const record = value as Record<string, unknown>
  const keys = Object.keys(record).sort()
  return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`).join(',')}}`
}

/** The hash a run records: what `validateReplayTask` normalised, not the file text. */
export function replayTaskHash(normalized: unknown): string {
  return sha256Bytes(Buffer.from(canonicalJson(normalized), 'utf8')).slice(0, 12)
}

const LOCKFILE_CANDIDATES = ['package-lock.json', 'pnpm-lock.yaml', 'yarn.lock', 'bun.lockb', 'bun.lock']

function detectLockfileDigest(cwd: unknown): { lockfile: string; lockfileHash: string } | null {
  if (typeof cwd !== 'string' || !cwd) return null
  for (const name of LOCKFILE_CANDIDATES) {
    const file = path.join(cwd, name)
    try {
      const stat = fs.statSync(file)
      if (!stat.isFile()) continue
      return { lockfile: name, lockfileHash: sha256Bytes(fs.readFileSync(file)).slice(0, 16) }
    } catch {
      /* not present */
    }
  }
  return null
}

/** A fingerprint of the machine and dependency lockfile a run happened on. */
export function environmentDigest(
  env: NodeJS.ProcessEnv = process.env,
  executor: { type?: unknown; image?: unknown } = { type: 'local' },
  { cwd = null, passed = null, explicit = null }: { cwd?: unknown; passed?: unknown; explicit?: unknown } = {},
): EnvironmentFingerprint {
  const pathHash = sha256Bytes(Buffer.from(String(env.PATH ?? ''), 'utf8')).slice(0, 12)
  const lock = detectLockfileDigest(cwd)
  const envKeysHash =
    Array.isArray(passed) || Array.isArray(explicit)
      ? sha256Bytes(
          Buffer.from(
            canonicalJson({
              passed: Array.isArray(passed) ? [...passed].sort() : [],
              explicit: Array.isArray(explicit) ? [...explicit].sort() : [],
            }),
            'utf8',
          ),
        ).slice(0, 12)
      : null
  return {
    node: process.version,
    platform: process.platform,
    arch: process.arch,
    executor: executor.type === 'docker' ? 'docker' : 'local',
    ...(executor.image ? { image: executor.image } : {}),
    pathHash,
    ...(lock ?? {}),
    ...(envKeysHash ? { envKeysHash } : {}),
  }
}

/** A single value to compare: the digest of the fingerprint's own fields. */
export function environmentHash(fingerprint: unknown): string {
  return sha256Bytes(Buffer.from(canonicalJson(fingerprint), 'utf8')).slice(0, 12)
}
