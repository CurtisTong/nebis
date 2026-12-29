/**
 * Pluggable remote knowledge provider seam.
 *
 * Keeps the core CLI independent of any single hosted backend. When
 * `NEBIS_REMOTE_PROVIDER` (env) or `REMOTE_PROVIDER` (config) points to an
 * executable wrapper, `nebis` invokes it via stdin/stdout JSON:
 *
 *   stdin:  { "schema": 1, "action": "detect"|"doctor"|"query"|"listPages"|"verify"|"publish"|"withdraw", "payload": { ... } }
 *   stdout: JSON object matching the action's return shape
 *
 * With neither setting there is no remote provider: `resolveRemoteProvider()`
 * returns `null` and the commands that need one say so. There is no built-in
 * fallback — the former built-in adapter now lives in its own external package
 * and speaks this same protocol, configured like any other provider.
 *
 * Zero network calls live in this module.
 */

import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'

/** The remote page identity recorded by a provider write or read-back. */
export interface RemoteRecord {
  slug?: string | null
  dedupedInto?: unknown
  title?: string | null
  bodyHash?: string | null
  verifiedAt?: string | null
  via?: string | null
  updatedAt?: string | null
  [key: string]: unknown
}

/** The result of a provider write. */
export interface PublishResult {
  rc?: number | null
  timedOut?: boolean
  durationMs?: number
  detail?: string | null
  stderrTail?: string | null
  terminalRefusal?: string | null
  reason?: string | null
  [key: string]: unknown
}

/** The answer of a provider read-back query. */
export interface VerifyResult {
  state: string
  detail?: string | null
  consulted?: boolean
  remote?: RemoteRecord | null
  durationMs?: number
  [key: string]: unknown
}

export interface ProviderCheck {
  id?: unknown
  status?: unknown
  detail?: string | null
  fix?: string | null
  [key: string]: unknown
}

export interface ProviderDoctorReport {
  provider?: unknown
  contract?: unknown
  ok?: unknown
  preflight?: unknown
  checks?: ProviderCheck[]
  [key: string]: unknown
}

export const EXTERNAL_PROVIDER_ID = 'custom'
export const REMOTE_PROVIDER_SCHEMA = 1

export interface RemoteProviderQueryResult {
  ok?: boolean
  teamSeen?: boolean
  failure?: string
  detail?: string
  durationMs?: number
  full?: boolean
  hits?: unknown[]
  pages?: unknown[]
  [key: string]: unknown
}

export interface RemoteProviderCallResult {
  ok?: boolean
  teamSeen?: boolean
  rc?: number | null
  timedOut?: boolean
  detail?: string
  durationMs: number
  [key: string]: unknown
}

export interface RemoteProviderDetectResult {
  id?: string
  label?: string
  available?: boolean
  wrappers?: { publish?: string; query?: string; configured?: { publish?: string; query?: string } } | null
  routing?: { file?: string | null; present?: boolean; enabled?: boolean; credentials?: string } | null
  credentials?: { file?: string | null; present?: boolean; userBound?: boolean; expired?: boolean } | null
  [key: string]: unknown
}

export interface RemoteProviderVerifyPayload {
  proposalId?: unknown
  bodyHash?: unknown
  slug?: unknown
  home?: string
  env?: NodeJS.ProcessEnv
  writtenAfter?: string | null
  timeoutMs?: number
}

export interface RemoteProviderPublishPayload {
  body?: unknown
  slug?: unknown
  type?: unknown
  home?: string
  env?: NodeJS.ProcessEnv
  timeoutMs?: number
}

export interface RemoteProviderWithdrawPayload {
  proposalId?: unknown
  slug?: unknown
  home?: string
  env?: NodeJS.ProcessEnv
  timeoutMs?: number
}

export interface RemoteProviderWithdrawResult {
  supported: boolean
  detail?: string | null
  remoteCapability?: {
    tool?: string
    kind?: string
    restorableForHours?: number
    restoreTool?: string
  } | null
  [key: string]: unknown
}

export interface RemoteProviderOptions {
  env?: NodeJS.ProcessEnv
  timeoutMs?: number
}

export interface RemoteProviderQueryOptions extends RemoteProviderOptions {
  text?: string
  term?: string
  limit?: number
  home?: string
}

export interface ExternalProvider {
  PROVIDER_ID: string
  LABEL: string
  CAPABILITIES: { publish: boolean; query: boolean; verify: boolean; list: boolean; withdraw: boolean }
  command: string
  external: true
  detect(opts?: RemoteProviderOptions): RemoteProviderDetectResult
  doctor(opts?: { probe?: boolean } & RemoteProviderOptions): ProviderDoctorReport
  query(opts?: RemoteProviderQueryOptions): RemoteProviderQueryResult
  listPages(opts?: RemoteProviderQueryOptions): RemoteProviderQueryResult
  verify(payload: RemoteProviderVerifyPayload): VerifyResult
  publish(payload: RemoteProviderPublishPayload): PublishResult
  withdraw(payload?: RemoteProviderWithdrawPayload): RemoteProviderWithdrawResult
}

/**
 * Outer timeouts per action.
 *
 * `publish` exceeds a typical dual-write wrapper's 180s internal budget so the
 * provider can report its own timeout cleanly while the kernel still enforces
 * an upper bound; `verify` covers providers that run up to three sequential
 * 20s read attempts (proposal id, slug, recent-page listing).
 */
export const EXTERNAL_TIMEOUTS = Object.freeze({
  detect: 3000,
  doctor: 30000,
  query: 30000,
  listPages: 30000,
  verify: 65000,
  publish: 190000,
  withdraw: 15000,
})

/** What to tell a reader when a command needs a provider and none is set. */
export const NO_PROVIDER_MESSAGE =
  'no remote provider configured: set NEBIS_REMOTE_PROVIDER (environment) or REMOTE_PROVIDER (config) to a remote-provider/v1 executable; the former built-in team provider is now an external package — see the README for migration'

export function configuredRemoteProvider({ config = {}, env = process.env }: { config?: Record<string, unknown> | null; env?: NodeJS.ProcessEnv } = {}): string | null {
  const fromEnv = typeof env?.NEBIS_REMOTE_PROVIDER === 'string' ? env.NEBIS_REMOTE_PROVIDER.trim() : ''
  if (fromEnv) return fromEnv
  const fromCfg = typeof config?.REMOTE_PROVIDER === 'string' ? config.REMOTE_PROVIDER.trim() : ''
  return fromCfg || null
}

function invokeExternal(
  command: string,
  action: string,
  payload: unknown,
  { env = process.env, timeoutMs = 15000 }: RemoteProviderOptions = {},
): RemoteProviderCallResult {
  const started = Date.now()
  const res = spawnSync(command, [], {
    input: JSON.stringify({ schema: REMOTE_PROVIDER_SCHEMA, action, payload }),
    encoding: 'utf8',
    env,
    timeout: timeoutMs,
    killSignal: 'SIGKILL',
    maxBuffer: 4 * 1024 * 1024,
  })
  const durationMs = Date.now() - started
  const timedOut = (res.error as NodeJS.ErrnoException | undefined)?.code === 'ETIMEDOUT' || res.signal === 'SIGKILL'
  if (res.error) {
    return {
      ok: false,
      teamSeen: false,
      rc: null,
      timedOut,
      detail: timedOut
        ? `remote provider timed out after ${Math.round(timeoutMs / 1000)}s`
        : `remote provider failed to run: ${(res.error as NodeJS.ErrnoException).code ?? res.error.message}`,
      durationMs,
    }
  }
  const stdout = String(res.stdout ?? '').trim()
  if (stdout) {
    try {
      const parsed = JSON.parse(stdout)
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return { durationMs, timedOut, ...parsed }
      }
    } catch {
      /* fall through */
    }
  }
  return {
    ok: false,
    teamSeen: false,
    rc: typeof res.status === 'number' ? res.status : null,
    timedOut,
    detail: timedOut
      ? `remote provider timed out after ${Math.round(timeoutMs / 1000)}s`
      : String(res.stderr ?? '').trim() || `remote provider exited with code ${res.status}`,
    durationMs,
  }
}

export function createExternalProvider(command: string, { id = EXTERNAL_PROVIDER_ID }: { id?: string } = {}): ExternalProvider {
  const label = `external remote provider (${path.basename(command)})`
  const existsOnDisk = (() => {
    try {
      return fs.existsSync(command)
    } catch {
      return false
    }
  })()
  return {
    PROVIDER_ID: id,
    LABEL: label,
    CAPABILITIES: { publish: true, query: true, verify: true, list: true, withdraw: false },
    command,
    external: true,
    detect({ env, timeoutMs }: RemoteProviderOptions = {}): RemoteProviderDetectResult {
      const base = {
        id,
        label,
        available: existsOnDisk,
        command,
        wrappers: { publish: command, query: command, configured: { publish: command, query: command } },
        routing: { file: null, present: false, enabled: existsOnDisk, credentials: 'external' },
        credentials: { file: null, present: false, userBound: false, expired: false },
      }
      // `available` is the provider's own readiness answer, not merely that the
      // executable file exists: ask it whenever it could run. A provider that
      // only implements the write path still gets the file-existence fallback.
      if (existsOnDisk || !path.isAbsolute(command)) {
        const probed = invokeExternal(command, 'detect', {}, { env, timeoutMs: timeoutMs ?? EXTERNAL_TIMEOUTS.detect })
        if (typeof probed.available === 'boolean' || typeof probed.ok === 'boolean') {
          return {
            ...base,
            ...probed,
            id,
            label: (probed.label ?? label) as string,
            available: typeof probed.available === 'boolean' ? probed.available : Boolean(probed.ok),
          }
        }
      }
      return base
    },
    doctor({ probe = true, env, timeoutMs }: { probe?: boolean } & RemoteProviderOptions = {}): ProviderDoctorReport {
      const res = invokeExternal(command, 'doctor', { probe }, { env, timeoutMs: timeoutMs ?? EXTERNAL_TIMEOUTS.doctor })
      if (Array.isArray(res.checks)) {
        return {
          provider: id,
          // A provider may report the contract it implements; `remote-provider/v1`
          // is the default for one that only returns checks.
          contract:
            typeof res.contract === 'string' && res.contract !== ''
              ? res.contract
              : `remote-provider/v${REMOTE_PROVIDER_SCHEMA}`,
          ok: Boolean(res.ok),
          // `preflight` is whether a write would be attempted; `ok` also covers
          // the probe. A provider that does not distinguish them gets `ok`.
          preflight: typeof res.preflight === 'boolean' ? res.preflight : Boolean(res.ok),
          checks: res.checks,
        }
      }
      return {
        provider: id,
        contract: `remote-provider/v${REMOTE_PROVIDER_SCHEMA}`,
        ok: Boolean(res.ok),
        preflight: Boolean(res.ok),
        checks: [
          {
            id: 'provider-wrapper',
            status: res.ok ? 'ok' : 'fail',
            detail: res.detail ?? (res.ok ? 'external provider responded' : 'external provider unavailable'),
            fix: res.ok ? null : 'check NEBIS_REMOTE_PROVIDER / REMOTE_PROVIDER path and executable permissions',
          },
        ],
      }
    },
    query({ text, limit, env, timeoutMs }: RemoteProviderQueryOptions = {}): RemoteProviderQueryResult {
      return invokeExternal(command, 'query', { text, limit }, { env, timeoutMs: timeoutMs ?? EXTERNAL_TIMEOUTS.query })
    },
    listPages({ term = 'recent', limit, env, timeoutMs }: RemoteProviderQueryOptions = {}): RemoteProviderQueryResult {
      return invokeExternal(command, 'listPages', { term, limit }, { env, timeoutMs: timeoutMs ?? EXTERNAL_TIMEOUTS.listPages })
    },
    verify(payload: RemoteProviderVerifyPayload): VerifyResult {
      const { env, timeoutMs, ...rest } = payload ?? {}
      return invokeExternal(command, 'verify', rest, { env, timeoutMs: timeoutMs ?? EXTERNAL_TIMEOUTS.verify }) as VerifyResult
    },
    publish(payload: RemoteProviderPublishPayload): PublishResult {
      const res = invokeExternal(
        command,
        'publish',
        { body: payload?.body, slug: payload?.slug, type: payload?.type },
        { env: payload?.env, timeoutMs: payload?.timeoutMs ?? EXTERNAL_TIMEOUTS.publish },
      )
      const timedOut = Boolean(res.timedOut)
      const rc = typeof res.rc === 'number' ? res.rc : (timedOut ? null : (res.ok ? 0 : 1))
      return {
        ...res,
        rc,
        timedOut,
        durationMs: res.durationMs ?? 0,
      }
    },
    withdraw(payload: RemoteProviderWithdrawPayload = {}): RemoteProviderWithdrawResult {
      const { env, timeoutMs, ...rest } = payload ?? {}
      const res = invokeExternal(command, 'withdraw', rest, { env, timeoutMs: timeoutMs ?? EXTERNAL_TIMEOUTS.withdraw })
      return { supported: Boolean(res.supported), ...res }
    },
  }
}

/**
 * Resolve the active remote knowledge provider.
 *
 * `id` is only for an explicit `provider doctor <id>`: the one configured
 * provider is always `EXTERNAL_PROVIDER_ID` (`custom`). With nothing configured
 * the answer is `null` — there is no built-in backend to fall back to.
 */
export function resolveRemoteProvider({ config = {}, env = process.env, id = null }: { config?: Record<string, unknown> | null; env?: NodeJS.ProcessEnv; id?: string | null } = {}): ExternalProvider | null {
  const extCmd = configuredRemoteProvider({ config, env })
  if (id !== null && id !== undefined && id !== EXTERNAL_PROVIDER_ID) return null
  return extCmd ? createExternalProvider(extCmd) : null
}
