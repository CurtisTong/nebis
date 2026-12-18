/**
 * Pluggable remote knowledge provider seam.
 *
 * Keeps the core CLI independent of any single hosted backend. When
 * `NEBIS_REMOTE_PROVIDER` (env) or `REMOTE_PROVIDER` (config) points to an
 * executable wrapper, `nebis` invokes it via stdin/stdout JSON instead of the
 * built-in `gbrain` adapter:
 *
 *   stdin:  { "schema": 1, "action": "detect"|"doctor"|"query"|"listPages"|"verify"|"put"|"withdraw", "payload": { ... } }
 *   stdout: JSON object matching the action's return shape
 *
 * Zero network calls live in this module.
 */

import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'

import * as gbrain from './gbrain.mjs'

export const EXTERNAL_PROVIDER_ID = 'custom'
export const REMOTE_PROVIDER_SCHEMA = 1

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
    CAPABILITIES: { put: true, publish: true, query: true, verify: true, list: true, withdraw: false },
    command,
    external: true,
    detect({ env } = {}) {
      const base = {
        id,
        label,
        available: existsOnDisk,
        command,
        wrappers: { put: command, query: command, configured: { put: command, query: command } },
        routing: { file: null, present: false, enabled: existsOnDisk, credentials: 'external' },
        credentials: { file: null, present: false, userBound: false, expired: false },
      }
      if (!existsOnDisk && !path.isAbsolute(command)) {
        const probed = invokeExternal(command, 'detect', {}, { env, timeoutMs: 3000 })
        if (probed.ok === true || probed.available === true) {
          return { ...base, ...probed, id, label: probed.label ?? label, available: true }
        }
      }
      return base
    },
    doctor({ probe = true, env } = {}) {
      const res = invokeExternal(command, 'doctor', { probe }, { env })
      if (Array.isArray(res.checks)) {
        return { provider: id, contract: `remote-provider/v${REMOTE_PROVIDER_SCHEMA}`, ok: Boolean(res.ok), checks: res.checks }
      }
      return {
        provider: id,
        contract: `remote-provider/v${REMOTE_PROVIDER_SCHEMA}`,
        ok: Boolean(res.ok),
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
    put(payload) {
      return invokeExternal(command, 'put', payload, { env: payload?.env })
    },
    withdraw(payload = {}) {
      const res = invokeExternal(command, 'withdraw', payload, { env: payload?.env })
      return { supported: Boolean(res.supported), ...res }
    },
  }
}

/** Resolve the active remote knowledge provider (external if configured, else built-in gbrain). */
export function resolveRemoteProvider({ config = {}, env = process.env, id = null } = {}) {
  const extCmd = configuredRemoteProvider({ config, env })
  if (id === gbrain.PROVIDER_ID) return gbrain
  if (id === EXTERNAL_PROVIDER_ID) return extCmd ? createExternalProvider(extCmd) : null
  if (id !== null && id !== undefined) return null
  return extCmd ? createExternalProvider(extCmd) : gbrain
}
