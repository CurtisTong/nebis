/**
 * Unified Effective Execution Policy for Replay (NEBIS-005 / 4.2).
 *
 * Merges system security constraints, Team Mandatory Policy, and Task Executor
 * declarations into one canonical effective policy before any child process is
 * spawned, and computes a deterministic `effectivePolicyHash` bound into both
 * Replay Contract and Replay Evidence.
 */
import { spawnSync } from 'node:child_process'

import { sha256Bytes } from './util.js'
import { ReplayError } from './replay-error.js'
import { canonicalJson } from './replay-contract.js'
import { dockerSecurityBaseline, resolveExecutor } from './replay-docker.js'

function defaultDockerProbe() {
  try {
    const res = spawnSync('docker', ['info', '--format', '{{.ServerVersion}}'], {
      timeout: 5000,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    if (res.error) {
      return { ok: false, detail: (res.error as any).code ?? res.error.message }
    }
    if (res.status !== 0) {
      const tail = String(res.stderr ?? '').trim().split('\n').slice(-1)[0] ?? `exit ${res.status}`
      return { ok: false, detail: tail }
    }
    return { ok: true, version: String(res.stdout ?? '').trim() || null }
  } catch (err: any) {
    return { ok: false, detail: err?.code ?? err?.message ?? String(err) }
  }
}

/**
 * Verify that Docker is reachable before spawning isolated replay commands.
 * Never falls back to local execution.
 */
export function assertDockerAvailable(probe: any = defaultDockerProbe) {
  const status = probe()
  if (!status?.ok) {
    throw new ReplayError(
      `docker-unavailable: isolated replay requires a running Docker daemon (${status?.detail ?? 'unavailable'}); refusing to fall back to local execution`,
    )
  }
  return status
}

/**
 * Resolve the effective replay execution policy from unified context config
 * and task card. Fails closed before any process is spawned.
 */
export function resolveEffectiveReplayPolicy(task: any = {}, config: any = {}) {
  if (config?.teamPolicyInvalid === true) {
    throw new ReplayError(
      'team-manifest-invalid: the configured team manifest is invalid; fix nebis-team.json before replay',
    )
  }
  const executor = resolveExecutor(task, config)
  const requireIsolation = config?.REPLAY_REQUIRE_ISOLATION === true
  const requireImageDigest = config?.REPLAY_REQUIRE_IMAGE_DIGEST === true
  const teamPolicyHash = typeof config?.__teamState?.policyHash === 'string' ? config.__teamState.policyHash : null
  const replayPolicyHash =
    typeof config?.__teamState?.replayPolicyHash === 'string' ? config.__teamState.replayPolicyHash : null

  const effectivePolicy = {
    executorType: executor.type,
    requireIsolation,
    requireImageDigest,
    ...(executor.type === 'docker'
      ? {
          image: executor.image,
          network: executor.network,
          mount: executor.mount,
          securityBaseline: dockerSecurityBaseline(executor.args ?? []),
        }
      : {}),
    teamPolicyHash,
    replayPolicyHash,
  }
  const effectivePolicyHash = sha256Bytes(Buffer.from(canonicalJson(effectivePolicy), 'utf8')).slice(0, 16)
  return { executor, effectivePolicy, effectivePolicyHash }
}
