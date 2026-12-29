/**
 * Replay executor isolation and docker argument validation.
 */
/**
 * Safe extra `docker run` flags accepted for `task.executor.args`.
 *
 * Shared by replay task validation and gate re-verification so a recorded run
 * carrying non-allowlisted flags cannot pass `REPLAY_REQUIRE_ISOLATION`.
 */
const DOCKER_EXTRA_ARGS = new Map([
  ['--platform', 'value'],
  ['--pull', 'value'],
  ['--cpus', 'bounded'],
  ['--memory', 'bounded'],
  ['--memory-swap', 'bounded'],
  ['--pids-limit', 'bounded'],
  ['--shm-size', 'bounded'],
  ['--ulimit', 'bounded'],
  ['--label', 'value'],
  ['--hostname', 'value'],
  // `--cap-drop` is deliberately not configurable: replay always drops ALL
  // capabilities, and a card must not be able to relax that baseline.
  ['--read-only', 'flag'],
  ['--init', 'flag'],
  ['--no-healthcheck', 'flag'],
])

// Upper bounds for resource knobs a task may pass to `docker run`. A name
// allowlist alone let `--memory=999g` and `--cpus=999` through, which keeps the
// flag legal while removing the resource isolation it was meant to provide.
export const DOCKER_RESOURCE_LIMITS = {
  maxCpus: 8,
  maxMemoryBytes: 8 * 1024 ** 3,
  maxMemorySwapBytes: 16 * 1024 ** 3,
  maxPids: 1024,
  maxShmBytes: 1024 ** 3,
  maxUlimit: 65536,
}

const DOCKER_SIZE_UNITS: Record<string, number> = {
  b: 1,
  k: 1024,
  kb: 1024,
  kib: 1024,
  m: 1024 ** 2,
  mb: 1024 ** 2,
  mib: 1024 ** 2,
  g: 1024 ** 3,
  gb: 1024 ** 3,
  gib: 1024 ** 3,
  t: 1024 ** 4,
  tb: 1024 ** 4,
  tib: 1024 ** 4,
}

function parseDockerSize(value: string): number | null {
  const match = /^(\d+(?:\.\d+)?)([a-z]+)?$/i.exec(value)
  if (!match) return null
  const unit = (match[2] ?? 'b').toLowerCase()
  const multiplier = DOCKER_SIZE_UNITS[unit]
  if (multiplier === undefined) return null
  const bytes = Number(match[1]) * multiplier
  return Number.isFinite(bytes) && bytes > 0 ? bytes : null
}

function dockerResourceArgError(name: string, value: string): string | null {
  const limits = DOCKER_RESOURCE_LIMITS
  if (name === '--cpus') {
    if (!/^(?:\d+(?:\.\d+)?|\.\d+)$/.test(value)) {
      return `${name} must be a positive number of CPUs (got ${JSON.stringify(value)})`
    }
    const cpus = Number(value)
    if (!(cpus > 0) || cpus > limits.maxCpus) {
      return `${name} must be greater than 0 and at most ${limits.maxCpus} (got ${JSON.stringify(value)})`
    }
    return null
  }
  if (name === '--pids-limit') {
    if (!/^\d+$/.test(value)) {
      return `${name} must be an integer from 1 to ${limits.maxPids} (got ${JSON.stringify(value)})`
    }
    const pids = Number(value)
    if (!(pids >= 1) || pids > limits.maxPids) {
      return `${name} must be an integer from 1 to ${limits.maxPids} (got ${JSON.stringify(value)})`
    }
    return null
  }
  if (name === '--memory' || name === '--memory-swap' || name === '--shm-size') {
    if (name === '--memory-swap' && value === '-1') {
      return '--memory-swap=-1 (unlimited swap) is not allowed'
    }
    const bytes = parseDockerSize(value)
    const max = name === '--memory'
      ? limits.maxMemoryBytes
      : name === '--memory-swap' ? limits.maxMemorySwapBytes : limits.maxShmBytes
    if (bytes === null) {
      return `${name} must be a positive size such as 512m or 2g (got ${JSON.stringify(value)})`
    }
    if (bytes > max) {
      return `${name} exceeds the maximum of ${max / 1024 ** 3}g (got ${JSON.stringify(value)})`
    }
    return null
  }
  if (name === '--ulimit') {
    const match = /^(nofile|nproc)=(\d+)(?::(\d+))?$/.exec(value)
    if (!match) {
      return `--ulimit only accepts nofile=<soft>[:<hard>] or nproc=<soft>[:<hard>] (got ${JSON.stringify(value)})`
    }
    const soft = Number(match[2])
    const hard = match[3] === undefined ? soft : Number(match[3])
    if (!(soft >= 1) || !(hard >= 1) || soft > limits.maxUlimit || hard > limits.maxUlimit) {
      return `--ulimit values must be between 1 and ${limits.maxUlimit} (got ${JSON.stringify(value)})`
    }
    if (hard < soft) {
      return `--ulimit hard limit must be at least the soft limit (got ${JSON.stringify(value)})`
    }
    return null
  }
  return null
}

function dockerArgValueOf(args: readonly string[], name: string): string | undefined {
  for (let index = 0; index < args.length; index += 1) {
    const raw = args[index]
    if (raw === name) return args[index + 1]
    if (raw.startsWith(`${name}=`)) return raw.slice(name.length + 1)
  }
  return undefined
}

/** Return an error message if `args` is not a valid allowlisted docker args list, or null. */
export function dockerExtraArgError(args: unknown): string | null {
  if (!Array.isArray(args) || args.length > 16) {
    return 'task.executor.args must be an array of at most 16 strings'
  }
  for (const arg of args) {
    if (typeof arg !== 'string' || arg === '' || arg.length > 200 || arg.includes('\0')) {
      return `task.executor.args has an unusable entry: ${JSON.stringify(arg)}`
    }
  }
  const list = args as string[]
  for (let index = 0; index < list.length; index += 1) {
    const raw = list[index]
    const equals = raw.indexOf('=')
    const name = equals > 0 ? raw.slice(0, equals) : raw
    const kind = DOCKER_EXTRA_ARGS.get(name)
    if (!kind) {
      return `task.executor.args refuses ${JSON.stringify(raw)}: extra docker arguments may only use the safe resource/toolchain flags`
    }
    if (kind === 'flag') {
      if (equals > 0) {
        return `task.executor.args expects ${name} as a bare flag (got ${JSON.stringify(raw)})`
      }
      continue
    }
    let value: string
    if (equals > 0) {
      if (equals === raw.length - 1) return `task.executor.args needs a value for ${name}`
      value = raw.slice(equals + 1)
    } else {
      const next = list[index + 1]
      if (next === undefined || next === '' || next.startsWith('-')) {
        return `task.executor.args needs a value for ${name}`
      }
      value = next
      index += 1
    }
    if (kind === 'bounded') {
      const valueErr = dockerResourceArgError(name, value)
      if (valueErr) return `task.executor.args ${valueErr}`
    }
  }
  const memory = dockerArgValueOf(list, '--memory')
  const swap = dockerArgValueOf(list, '--memory-swap')
  if (memory !== undefined && swap !== undefined) {
    const memoryBytes = parseDockerSize(memory)
    const swapBytes = parseDockerSize(swap)
    if (memoryBytes !== null && swapBytes !== null && swapBytes < memoryBytes) {
      return 'task.executor.args --memory-swap must be at least --memory'
    }
  }
  return null
}

/**
 * Whether a recorded executor actually meets the isolation policy.
 *
 * `type: "docker"` alone is not enough: a run made while the policy was off can
 * carry `network: host` or unsafe `args`, and a proposal evaluated after the
 * policy is switched on must not treat it as isolated. Runs recorded before
 * `network`/`args` were part of the executor object cannot prove either field:
 * the old card could set `network: host` and the run did not record it, so they
 * are not isolated until re-run with a current kernel.
 */
export function isolatedExecutor(executor: unknown): boolean {
  const record = executor as { type?: unknown; network?: unknown; args?: unknown; mount?: unknown } | null | undefined
  if (record?.type !== 'docker') return false
  if (record.network !== 'none') return false
  if (!Array.isArray(record.args) || dockerExtraArgError(record.args)) return false
  if (typeof record.mount !== 'string' || !['ro', 'snapshot'].includes(record.mount)) return false
  return true
}

export function digestPinned(executor: unknown): boolean {
  const record = executor as { type?: unknown; image?: unknown } | null | undefined
  return record?.type === 'docker' &&
    typeof record.image === 'string' && /@sha256:[a-f0-9]{64}$/i.test(record.image)
}

export function isolationLabel(executor: unknown): string {
  if (!executor) return 'executor=unrecorded'
  const record = executor as { type?: unknown; network?: unknown; args?: unknown; mount?: unknown }
  if (record.type !== 'docker') return `executor=${record.type ?? 'unrecorded'}`
  if (record.network !== 'none') {
    return `executor=docker, network=${record.network ?? 'unrecorded'}`
  }
  if (!Array.isArray(record.args)) return 'executor=docker, args=unrecorded'
  if (dockerExtraArgError(record.args)) return 'executor=docker, args=unsafe'
  if (typeof record.mount !== 'string' || !['ro', 'snapshot'].includes(record.mount)) {
    return `executor=docker, mount=${record.mount ?? 'unrecorded'}`
  }
  return 'executor=docker'
}

/**
 * Classify a recorded executor's isolation evidence level from its raw fields.
 * Gates must always derive this from `executor` rather than trusting a stored label.
 */
export interface ReplayIsolationResult {
  level: 'invalid' | 'local' | 'container' | 'isolated'
  isolated: boolean
  digestPinned: boolean
  reasons: string[]
}

export function evaluateReplayIsolation(executor: unknown, config: Record<string, unknown> = {}): ReplayIsolationResult {
  if (!executor || typeof executor !== 'object') {
    return { level: 'invalid', isolated: false, digestPinned: false, reasons: ['executor-unrecorded'] }
  }
  const record = executor as { type?: unknown; network?: unknown; args?: unknown; mount?: unknown }
  if (record.type === 'local') {
    const reasons = config.REPLAY_REQUIRE_ISOLATION === true ? ['replay-not-isolated'] : []
    return { level: 'local', isolated: false, digestPinned: false, reasons }
  }
  if (record.type !== 'docker') {
    return { level: 'invalid', isolated: false, digestPinned: false, reasons: [`unknown-executor(${record.type})`] }
  }
  const reasons: string[] = []
  if (record.network !== 'none') reasons.push(`network=${record.network ?? 'unrecorded'}`)
  if (!Array.isArray(record.args) || dockerExtraArgError(record.args)) reasons.push('args-unsafe')
  if (typeof record.mount !== 'string' || !['ro', 'snapshot'].includes(record.mount)) reasons.push(`mount=${record.mount ?? 'unrecorded'}`)
  const pinned = digestPinned(record)
  if (config.REPLAY_REQUIRE_IMAGE_DIGEST === true && !pinned) reasons.push('image-digest-required')
  const strong = reasons.length === 0
  return {
    level: strong ? 'isolated' : 'container',
    isolated: strong,
    digestPinned: pinned,
    reasons,
  }
}
