/**
 * Replay executor resolution, container command construction and isolation baselines.
 */
import path from 'node:path'

import { dockerExtraArgError } from './risk.js'
import { ReplayError } from './replay-error.js'
import { normalizeSnapshotSpec, type SnapshotSpec } from './replay-snapshot.js'
import type { ReplayTask } from './replay-contract.js'

export interface DockerExecutor {
  type: 'docker'
  image: string
  network: string
  mount: string
  args: string[]
  snapshot: SnapshotSpec
  mountSource?: string
  receiptMount?: { hostDir: string; containerDir: string } | null
}

export interface LocalExecutor {
  type: 'local'
}

export type ResolvedExecutor = LocalExecutor | DockerExecutor

/**
 * A container image reference.
 *
 * Deliberately narrow: this string reaches `docker run` as an argument (never
 * through a shell), and a reference with whitespace or a leading `-` is either a
 * mistake or an attempt to smuggle an option where the image belongs.
 */
export const DOCKER_IMAGE = /^[a-z0-9][a-z0-9._\/-]*(:[\w.-]+)?(@sha256:[a-f0-9]{64})?$/i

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
export function resolveExecutor(task: ReplayTask = {}, config: Record<string, unknown> = {}): ResolvedExecutor {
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
  if (!DOCKER_IMAGE.test(String(image))) throw new ReplayError(`unusable image reference: ${JSON.stringify(image)}`)
  const extraArgs: unknown[] = Array.isArray(declared?.args) ? declared.args : []
  const argErr = dockerExtraArgError(extraArgs)
  if (argErr) throw new ReplayError(argErr)
  const network = declared?.network ?? 'none'
  const isolated = config.REPLAY_REQUIRE_ISOLATION === true
  if (isolated && network !== 'none') {
    throw new ReplayError(
      `task.executor.network ${JSON.stringify(network)} is not allowed when REPLAY_REQUIRE_ISOLATION is set; use "none"`,
    )
  }
  if (declared?.mount !== undefined && (typeof declared.mount !== 'string' || !['ro', 'snapshot', 'rw'].includes(declared.mount))) {
    throw new ReplayError('task.executor.mount must be ro, snapshot or rw')
  }
  if (
    config.REPLAY_PROJECT_MOUNT !== undefined &&
    config.REPLAY_PROJECT_MOUNT !== null &&
    (typeof config.REPLAY_PROJECT_MOUNT !== 'string' || !['ro', 'snapshot', 'rw'].includes(config.REPLAY_PROJECT_MOUNT))
  ) {
    throw new ReplayError('REPLAY_PROJECT_MOUNT must be ro, snapshot, rw or null')
  }
  const effectiveMount = (declared?.mount ?? config.REPLAY_PROJECT_MOUNT ?? (isolated ? 'ro' : 'rw')) as string
  if (isolated && effectiveMount === 'rw') {
    throw new ReplayError(
      'mount "rw" is not allowed when REPLAY_REQUIRE_ISOLATION is set; use "ro" or "snapshot"',
    )
  }
  const mount = effectiveMount
  if (isolated && config.REPLAY_REQUIRE_IMAGE_DIGEST === true && !/@sha256:[a-f0-9]{64}$/i.test(String(image))) {
    throw new ReplayError(
      'REPLAY_REQUIRE_IMAGE_DIGEST requires task.executor.image to pin an @sha256:<64 hex> digest',
    )
  }
  return {
    type: 'docker',
    image: image as string,
    network: network as string,
    mount,
    args: extraArgs as string[],
    snapshot: normalizeSnapshotSpec(declared?.snapshot),
  }
}

/** Value of an allowlisted docker flag in `extraArgs`, or undefined when absent. */
function dockerArgValue(extraArgs: string[], name: string): string | undefined {
  for (let index = 0; index < extraArgs.length; index += 1) {
    const raw = extraArgs[index]
    if (raw === name) return extraArgs[index + 1]
    if (raw.startsWith(`${name}=`)) return raw.slice(name.length + 1)
  }
  return undefined
}

/** The effective container security baseline for a docker run. */
export function dockerSecurityBaseline(extraArgs: string[] = []) {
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
export interface DockerArgsOptions {
  cwd: string
  image: string
  network?: string
  envNames?: string[]
  extraArgs?: string[]
  cmd: string
  /** Optional direct argv executed by the kernel without `sh -c` (RPL-02). */
  directArgv?: readonly string[]
  stdin?: boolean
  mount?: string
  mountSource?: string
  receiptMount?: { hostDir: string; containerDir: string } | null
  containerName?: string | null
}

export function dockerArgs({
  cwd,
  image,
  network = 'none',
  envNames = [],
  extraArgs = [],
  cmd,
  directArgv,
  stdin = false,
  mount = 'rw',
  mountSource = cwd,
  receiptMount = null,
  containerName = null,
}: DockerArgsOptions): string[] {
  const args: string[] = ['run', '--rm']
  if (typeof containerName === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/.test(containerName)) {
    args.push('--name', containerName)
  }
  if (stdin) args.push('-i')
  // Root-owned files in a mounted repository are a trap: on POSIX, run as the
  // caller. Docker Desktop on macOS ignores the mapping, which is why this is
  // not a correctness requirement.
  if (process.platform !== 'win32' && typeof process.getuid === 'function') {
    args.push('--user', `${process.getuid!()}:${process.getgid!()}`)
  }
  const pushBindMount = (src: string, dst: string, mode: 'ro' | 'rw', explicitRw = false) => {
    if (/[\x00\r\n]/.test(src) || /[\x00\r\n]/.test(dst)) {
      throw new ReplayError('docker mount path must not contain control characters')
    }
    if (src.includes(':') || dst.includes(':')) {
      // `--mount` takes a CSV key=value list: a comma needs quoting and quotes
      // themselves would need escaping. Refuse those shapes rather than hand
      // Docker a mount specification that parses into a different path.
      if (/[,"=]/.test(src) || /[,"=]/.test(dst)) {
        throw new ReplayError('docker mount path containing ":", ",", "=" or quotes is not supported')
      }
      args.push('--mount', `type=bind,source=${src},target=${dst}${mode === 'ro' ? ',readonly' : ''}`)
      return
    }
    args.push('-v', `${src}:${dst}${mode === 'ro' ? ':ro' : explicitRw ? ':rw' : ''}`)
  }
  const source = mount === 'snapshot' ? mountSource : cwd
  args.push('--network', network)
  pushBindMount(source, cwd, mount === 'ro' ? 'ro' : 'rw')
  args.push('-w', cwd)
  if (receiptMount && receiptMount.hostDir && receiptMount.containerDir) {
    pushBindMount(receiptMount.hostDir, receiptMount.containerDir, 'rw', true)
  }
  // Fixed security baseline. A card may override resource caps with allowlisted
  // extraArgs, but capability dropping and `no-new-privileges` are kernel-owned
  // and cannot be removed or relaxed. Even if a caller bypasses validation, any
  // `--cap-drop` in extraArgs is stripped so it cannot land after the baseline.
  const safeExtraArgs: string[] = []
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
  if (Array.isArray(directArgv) && directArgv.length > 0) {
    args.push(image as string, ...directArgv)
  } else {
    args.push(image as string, 'sh', '-c', cmd)
  }
  return args
}
