/**
 * Replay verification contract hashing, environment allowlisting, and
 * deterministic task/environment fingerprinting.
 */
import fs from 'node:fs'
import path from 'node:path'

import { sha256Bytes } from './util.js'
import { ReplayError } from './replay-error.js'
import { resolveReplayPath } from './replay-path.js'

export const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/

function hashSafeRelativeFile(baseDir: any, relPath: any, label: any) {
  const root = fs.realpathSync(path.resolve(baseDir))
  const resolved = resolveReplayPath(root, relPath, label)
  const rel = path.relative(root, resolved)
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new ReplayError(`${label} escapes task cwd: ${JSON.stringify(relPath)}`)
  }
  let stat: any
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
export function evaluatorScoreSpec(score: any) {
  if (!score || typeof score !== 'object' || Array.isArray(score)) return { type: 'exit' }
  return {
    ...score,
    type: score.type ?? 'exit',
  }
}

export function computeContractHashes(contract: any, taskCwd: any, task: any = {}) {
  if (!contract || typeof contract !== 'object') return null
  let fixtureHash = null
  const fixturePaths = Array.isArray(contract.fixturePaths) ? [...new Set(contract.fixturePaths)].sort() : []
  if (fixturePaths.length > 0) {
    const chunks: any[] = []
    for (const rel of fixturePaths) {
      const bytes = hashSafeRelativeFile(taskCwd, rel, 'task.contract.fixturePaths')
      chunks.push(Buffer.from(`${rel}\0`, 'utf8'), bytes, Buffer.from('\n', 'utf8'))
    }
    fixtureHash = sha256Bytes(Buffer.concat(chunks)).slice(0, 16)
  }
  let evaluatorHash = null
  if (typeof contract.evaluatorPath === 'string' && contract.evaluatorPath.trim()) {
    const bytes = hashSafeRelativeFile(taskCwd, contract.evaluatorPath, 'task.contract.evaluatorPath')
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
    ...(contract.evaluatorVersion ? { evaluatorVersion: contract.evaluatorVersion } : {}),
    ...(fixturePaths.length > 0 ? { fixturePaths } : {}),
    ...(contract.evaluatorPath ? { evaluatorPath: contract.evaluatorPath } : {}),
    fixtureHash,
    evaluatorHash,
  }
}

/** Re-verify a recorded replay run's contract digests against current files on disk. */
export function verifyReplayContract(run: any, task: any = null, fallbackCwd: any = process.cwd(), { config = null, expectedEffectivePolicyHash = null }: any = {}) {
  if (expectedEffectivePolicyHash) {
    const recordedHash = run?.contract?.effectivePolicyHash ?? run?.effectivePolicyHash ?? run?.evidence?.effectivePolicyHash ?? null
    if (!recordedHash || recordedHash !== expectedEffectivePolicyHash) {
      return { ok: false, reason: 'replay-policy-changed' }
    }
  }
  const currentReplayPolicyHash =
    typeof config?.__teamState?.replayPolicyHash === 'string' ? config.__teamState.replayPolicyHash : null
  const runReplayPolicyHash =
    typeof run?.evidence?.replayPolicyHash === 'string' ? run.evidence.replayPolicyHash : null
  if (currentReplayPolicyHash && runReplayPolicyHash && currentReplayPolicyHash !== runReplayPolicyHash) {
    return { ok: false, reason: 'replay-policy-changed' }
  }
  if (!run?.contract || typeof run.contract !== 'object') return { ok: true, reason: null }
  const baseCwd = typeof run.cwd === 'string' && run.cwd ? run.cwd : fallbackCwd
  let current: any
  try {
    current = computeContractHashes(run.contract, baseCwd, task ?? {
      baseline: { cmd: run.baseline?.cmd },
      candidate: { cmd: run.candidate?.cmd },
      score: run.scoreSpec ?? { type: run.score },
      minEffect: run.minEffect,
    })
  } catch (err: any) {
    return { ok: false, reason: `replay-contract-unreadable(${err.message})` }
  }
  if (run.contract.fixtureHash && current.fixtureHash !== run.contract.fixtureHash) {
    return { ok: false, reason: 'replay-fixture-changed' }
  }
  if (run.contract.evaluatorHash && current.evaluatorHash !== run.contract.evaluatorHash) {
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

export function isSecretName(name: any) {
  return typeof name === 'string' && LOOKS_SECRET.test(name)
}

export function buildReplayEnv(task: any = {}, parent: any = process.env) {
  const env: any = {}
  const passed: any[] = []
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
  const explicit: any[] = []
  for (const [name, value] of Object.entries(task.env ?? {})) {
    env[name] = String(value)
    explicit.push(name)
  }
  passed.sort()
  explicit.sort()
  return { env, passed, explicit }
}

/** Stable JSON, so the same card always hashes the same way. */
export function canonicalJson(value: any): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map((item: any) => canonicalJson(item)).join(',')}]`
  const keys = Object.keys(value).sort()
  return `{${keys.map((key: any) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(',')}}`
}

/** The hash a run records: what `validateReplayTask` normalised, not the file text. */
export function replayTaskHash(normalized: any) {
  return sha256Bytes(Buffer.from(canonicalJson(normalized), 'utf8')).slice(0, 12)
}

const LOCKFILE_CANDIDATES = ['package-lock.json', 'pnpm-lock.yaml', 'yarn.lock', 'bun.lockb', 'bun.lock']

function detectLockfileDigest(cwd: any) {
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
export function environmentDigest(env: any = process.env, executor: any = { type: 'local' }, { cwd = null, passed = null, explicit = null }: any = {}) {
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
export function environmentHash(fingerprint: any) {
  return sha256Bytes(Buffer.from(canonicalJson(fingerprint), 'utf8')).slice(0, 12)
}
