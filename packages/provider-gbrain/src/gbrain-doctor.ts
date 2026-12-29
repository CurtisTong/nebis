import { spawnSync } from 'node:child_process'
import os from 'node:os'

import { oneLine } from './util.js'

export interface WrapperPaths {
  put: string | null
  query: string | null
  configured: { put: string; query: string }
}

export interface PersonalCliInfo {
  found: boolean
  path: string | null
  source: string | null
}

export interface RoutingInfo {
  file: string
  present: boolean
  enabled: boolean | null
  installState: string | null
  whoami: string | null
  url: string | null
  credentials: string | null
  secretPresent?: boolean
  error?: string
}

export interface CredentialsInfo {
  file: string
  present: boolean
  broken: boolean
  brokenHint?: string | null
  expiresAt: number | null
  expired: boolean | null
  userBound: boolean
  error: string | null
}

export interface QueryProbeResult {
  teamSeen: boolean
  hits: unknown[]
  durationMs?: number
  detail: string | null
}

interface DoctorDeps {
  PROVIDER_ID: string
  CONTRACT_BASELINE: string
  PUT_NAME: string
  QUERY_NAME: string
  resolveWrappers: (options?: { home?: string; env?: NodeJS.ProcessEnv }) => WrapperPaths
  resolvePersonalCli: (options?: { home?: string; env?: NodeJS.ProcessEnv }) => PersonalCliInfo
  readRouting: (options?: { home?: string }) => RoutingInfo
  readCredentials: (options?: { home?: string; routing?: RoutingInfo | null }) => CredentialsInfo
  query: (options?: { text?: string; home?: string; env?: NodeJS.ProcessEnv; timeoutMs?: number }) => QueryProbeResult
}

/**
 * What must be true before a write can be believed.
 *
 * Read-only: it inspects files, runs `--help` on the wrappers, and (only when
 * the rest is green) makes one throwaway team query. It never installs a
 * wrapper, never registers a member and never opens a login flow — those belong
 * to the platform's own `knowledge-cli doctor`, and two doctors that both
 * install are two doctors that disagree.
 */
export function createDoctor({
  PROVIDER_ID,
  CONTRACT_BASELINE,
  PUT_NAME,
  QUERY_NAME,
  resolveWrappers,
  resolvePersonalCli,
  readRouting,
  readCredentials,
  query,
}: DoctorDeps) {
  return function doctor({ home = os.homedir(), env = process.env, probe = true, timeoutMs = 20000 }: {
    home?: string
    env?: NodeJS.ProcessEnv
    probe?: boolean
    timeoutMs?: number
  } = {}) {
    const wrappers = resolveWrappers({ home, env })
    const routing = readRouting({ home })
    const credentials = readCredentials({ home, routing })
    const checks: Array<{ id: string; status: string; detail: string; fix: string | null }> = []
    const add = (id: string, status: string, detail: string, fix: string | null = null) => checks.push({ id, status, detail, fix })

    const putPath = wrappers.configured.put
    if (!wrappers.put) {
      add(
        'put-wrapper',
        'fail',
        `no executable ${PUT_NAME} at ${putPath} or on PATH`,
        'run the platform installer (setup-team-gbrain bootstrap.sh) to deploy the wrapper; Nebis does not install it',
      )
    } else {
      const help = spawnSync(wrappers.put, ['--help'], { encoding: 'utf8', timeout: 5000, env })
      const usage = /usage:\s*gbrain-put-smart/i.test(`${help.stdout ?? ''}${help.stderr ?? ''}`)
      add(
        'put-wrapper',
        usage ? 'ok' : 'warn',
        usage
          ? `${wrappers.put} is executable and answers --help`
          : `${wrappers.put} is executable but its --help does not look like the documented wrapper`,
        usage ? null : 'confirm the installed wrapper is the one the platform ships (setup-team-gbrain)',
      )
    }

    if (!wrappers.query) {
      add(
        'query-wrapper',
        'fail',
        `no executable ${QUERY_NAME} at ${wrappers.configured.query} or on PATH`,
        'run the platform installer; verification and team reads both need the query wrapper',
      )
    } else {
      add('query-wrapper', 'ok', wrappers.query)
    }

    if (!routing.present) {
      add('routing-file', 'fail', `no ${routing.file}`, 'run setup-team-gbrain bootstrap.sh --reconfigure to create it')
    } else {
      add('routing-file', 'ok', routing.file)
      add(
        'team-routing',
        routing.enabled ? 'ok' : 'fail',
        routing.enabled ? 'team routing is enabled' : 'team routing is disabled (enabled: false)',
        routing.enabled ? null : 'run gbrain-team-toggle.sh on (the platform toggle) before publishing',
      )
      add(
        'credentials',
        routing.credentials === 'configured' ? 'ok' : 'fail',
        routing.credentials === 'configured'
          ? `team_brain is configured (url ${oneLine(routing.url ?? '?')}, client_secret ${routing.secretPresent ? 'present' : 'missing'})`
          : 'team_brain credentials are placeholders (TBD_) or incomplete',
        routing.credentials === 'configured'
          ? null
          : 'complete the platform credential flow (setup-team-gbrain --reconfigure-credentials); Nebis never handles the secret',
      )
      if (routing.installState && routing.installState !== 'complete') {
        add('install-state', 'warn', `install_state is ${routing.installState}, not complete`, 're-run the platform credential flow')
      }
    }

    if (!credentials.present) {
      add(
        'oauth-token',
        'fail',
        `no user-bound token cache at ${credentials.file} (${credentials.error})`,
        'run gbrain-oauth-helper.py ensure-login; the team server refuses writes without a user binding',
      )
    } else if (credentials.broken) {
      add(
        'oauth-token',
        'fail',
        `the token cache is marked _broken${credentials.brokenHint ? ` (${credentials.brokenHint})` : ''}`,
        'run gbrain-oauth-helper.py ensure-login to refresh it',
      )
    } else if (!credentials.userBound) {
      add(
        'oauth-token',
        'fail',
        'the token cache carries no user binding and the routing file has no whoami',
        'run gbrain-oauth-helper.py ensure-login so writes are attributed instead of rejected',
      )
    } else if (credentials.expired) {
      add('oauth-token', 'warn', 'the cached access token is expired; the wrapper will try to refresh it', 'run gbrain-oauth-helper.py ensure-login if the refresh fails')
    } else {
      add('oauth-token', 'ok', 'a user-bound token is cached and not expired')
    }

    // The wrapper writes two places and reports one exit code. The personal half
    // needs its own `gbrain` CLI on PATH; without it every put returns rc=1 and
    // queues a copy in the platform's pending captures, while the team half may
    // have been written perfectly well. Measured 2026-12-10: that is exactly what
    // happened here, and nothing in Nebis said so.
    const personal = resolvePersonalCli({ home, env })
    if (personal.found) {
      add('personal-cli', 'ok', `the personal brain CLI is at ${oneLine(personal.path)}`)
    } else {
      add(
        'personal-cli',
        'warn',
        'no gbrain CLI on PATH (and GBRAIN_BIN unset): every publish returns rc=1 and queues a copy in the platform pending captures, though the team side may still be written',
        'install the personal-brain CLI, or point GBRAIN_BIN at it; Nebis can still publish, but the wrapper will keep reporting a partial failure',
      )
    }

    const blocking = checks.some((check) => check.status === 'fail')
    if (!probe) {
      add('team-query', 'skip', 'the team probe was not requested (--no-probe)')
    } else if (blocking) {
      add('team-query', 'skip', 'not probed because an earlier check failed')
    } else {
      const result = query({ text: 'nebis provider doctor probe', home, env, timeoutMs })
      add(
        'team-query',
        result.teamSeen ? 'ok' : 'fail',
        result.teamSeen
          ? `a read-only team query answered (${result.hits.length} hit(s), ${Math.round((result.durationMs ?? 0) / 1000)}s)`
          : (result.detail ?? 'team query failed'),
        result.teamSeen ? null : 'check the team URL and the token, then re-run; a personal-only route never shows a [team] section',
      )
    }

    // What pre-flight would decide, which is not the same question as "is every
    // check green": a team probe that fails for network reasons does not stop the
    // write attempt (the wrapper may queue it), it stops the *verification*.
    const preflightOk = Boolean(
      wrappers.put &&
        wrappers.query &&
        routing.present &&
        routing.enabled &&
        routing.credentials === 'configured' &&
        credentials.present &&
        !credentials.broken &&
        credentials.userBound,
    )

    checks.push({
      id: 'withdraw',
      status: 'warn',
      detail: 'the wrapper has no withdraw path; the team MCP has delete_page (72h soft delete), so a person or a wrapper command removes it',
      fix: null,
    })

    return {
      provider: PROVIDER_ID,
      ok: !checks.some((check) => check.status === 'fail'),
      preflight: preflightOk,
      checks,
      contract: CONTRACT_BASELINE,
    }
  }
}
