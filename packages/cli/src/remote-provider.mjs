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

export const EXTERNAL_PROVIDER_ID = 'custom'
export const REMOTE_PROVIDER_SCHEMA = 1

/** What to tell a reader when a command needs a provider and none is set. */
export const NO_PROVIDER_MESSAGE =
  'no remote provider configured: set NEBIS_REMOTE_PROVIDER (environment) or REMOTE_PROVIDER (config) to a remote-provider/v1 executable; the former built-in team provider is now an external package — see the README for migration'

export function configuredRemoteProvider({ config = {}, env = process.env } = {}) {
  const fromEnv = typeof env?.NEBIS_REMOTE_PROVIDER === 'string' ? env.NEBIS_REMOTE_PROVIDER.trim() : ''
  if (fromEnv) return fromEnv
  const fromCfg = typeof config?.REMOTE_PROVIDER === 'string' ? config.REMOTE_PROVIDER.trim() : ''
  return fromCfg || null
}

function invokeExternal(command, action, payload, { env = process.env, timeoutMs = 15000 } = {}) {
  const started = Date.now()
  const res = spawnSync(command, [], {
    input: JSON.stringify({ schema: REMOTE_PROVIDER_SCHEMA, action, payload }),
    encoding: 'utf8',
    env,
    timeout: timeoutMs,
    maxBuffer: 4 * 1024 * 1024,
  })
  const durationMs = Date.now() - started
  if (res.error) {
    return {
      ok: false,
      teamSeen: false,
      detail: `remote provider failed to run: ${res.error.code ?? res.error.message}`,
      durationMs,
    }
  }
  const stdout = String(res.stdout ?? '').trim()
  if (stdout) {
    try {
      const parsed = JSON.parse(stdout)
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return { durationMs, ...parsed }
      }
    } catch {
      /* fall through */
    }
  }
  return {
    ok: false,
    teamSeen: false,
    detail: String(res.stderr ?? '').trim() || `remote provider exited with code ${res.status}`,
    durationMs,
  }
}

export function createExternalProvider(command, { id = EXTERNAL_PROVIDER_ID } = {}) {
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
    detect({ env } = {}) {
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
        const probed = invokeExternal(command, 'detect', {}, { env, timeoutMs: 3000 })
        if (typeof probed.available === 'boolean' || typeof probed.ok === 'boolean') {
          return {
            ...base,
            ...probed,
            id,
            label: probed.label ?? label,
            available: typeof probed.available === 'boolean' ? probed.available : Boolean(probed.ok),
          }
        }
      }
      return base
    },
    doctor({ probe = true, env } = {}) {
      const res = invokeExternal(command, 'doctor', { probe }, { env })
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
    query({ text, limit, env } = {}) {
      return invokeExternal(command, 'query', { text, limit }, { env })
    },
    listPages({ term = 'recent', limit, env } = {}) {
      return invokeExternal(command, 'listPages', { term, limit }, { env })
    },
    verify(payload) {
      return invokeExternal(command, 'verify', payload, { env: payload?.env })
    },
    publish(payload) {
      const res = invokeExternal(command, 'publish', { body: payload?.body, slug: payload?.slug, type: payload?.type }, { env: payload?.env })
      return {
        rc: typeof res.rc === 'number' ? res.rc : (res.ok ? 0 : 1),
        timedOut: Boolean(res.timedOut),
        durationMs: res.durationMs ?? 0,
        ...res,
      }
    },
    withdraw(payload = {}) {
      const res = invokeExternal(command, 'withdraw', payload, { env: payload?.env })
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
export function resolveRemoteProvider({ config = {}, env = process.env, id = null } = {}) {
  const extCmd = configuredRemoteProvider({ config, env })
  if (id !== null && id !== undefined && id !== EXTERNAL_PROVIDER_ID) return null
  return extCmd ? createExternalProvider(extCmd) : null
}
