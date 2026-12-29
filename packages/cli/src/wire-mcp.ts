/**
 * MCP config fragment generation and validation for host wiring.
 */
import fs from 'node:fs'
import path from 'node:path'
import { isDeepStrictEqual } from 'node:util'

import { KERNEL_ROOT } from './cli-core.js'
import { wiringPathError } from './wire-hosts.js'
import type { WirePlan } from './wire-hosts.js'
import type { Adapter, AdapterMcpConfig } from './adapters-catalog.js'

type McpConfigHolder = { mcpConfig?: AdapterMcpConfig } | null | undefined

/* ---------------------------------------------------------- mcp wiring */

export function plainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function mcpPathBase(value: unknown) {
  return String(value ?? '').trim().split(/[\\/]/).filter(Boolean).pop()?.toLowerCase() ?? ''
}

/**
 * Whether an existing `mcpServers.nebis` entry is one nebis wrote or pinned.
 *
 * Both POSIX and Windows separators are accepted so a config created on one
 * platform (or by an older install) can still be updated instead of being
 * mistaken for someone else's server. Unknown content is never overwritten.
 */
export function isNebisMcpEntry(entry: unknown): boolean {
  if (!plainObject(entry) || typeof entry.command !== 'string') return false
  const command = mcpPathBase(entry.command)
  const launcher = ['nebis', 'nebis.cmd', 'nebis.exe', 'nebis-mcp', 'nebis-mcp.cmd', 'nebis-mcp.exe']
  if (!launcher.includes(command) && command !== 'node' && command !== 'node.exe') return false
  if (command === 'nebis-mcp' || command.startsWith('nebis-mcp.')) return true
  const args = Array.isArray(entry.args) ? entry.args.filter((arg: unknown) => typeof arg === 'string') : []
  const hasMcp = args.some((arg: unknown) => arg === 'mcp' || mcpPathBase(arg) === 'mcp')
  if (!hasMcp) return false
  if (command === 'node' || command === 'node.exe') {
    return args.some((arg: unknown) => /^nebis(?:-mcp)?(?:\.mjs|\.cmd|\.exe)?$/i.test(mcpPathBase(arg)))
  }
  return true
}

function mcpServersPath(adapter: McpConfigHolder): string[] {
  const declared = adapter?.mcpConfig?.serversPath
  return Array.isArray(declared) && declared.length > 0 ? declared : ['mcpServers']
}

export function mcpServerName(adapter: McpConfigHolder): string {
  return typeof adapter?.mcpConfig?.server === 'string' && adapter.mcpConfig.server
    ? adapter.mcpConfig.server
    : 'nebis'
}

function mcpConfigPath(adapter: McpConfigHolder, scope: string, scopeRoot: string): string | null {
  const mcpConfig = adapter?.mcpConfig
  if (!mcpConfig) return null
  const resolver = (mcpConfig as Record<string, ((root: string) => string) | undefined>)[scope]
  return resolver?.(scopeRoot) ?? null
}

function mcpPinnedEntry(adapter: Adapter, scope: string) {
  const host = adapter?.mcpConfig?.host ?? adapter.id
  return {
    command: process.execPath,
    args: [path.join(KERNEL_ROOT, 'bin', 'nebis.mjs'), 'mcp', '--scope', scope, '--host', host],
  }
}

function mcpEntryEqual(entry: unknown, desired: { command: string; args: string[] }) {
  const record = entry as Record<string, unknown> | null | undefined
  return isDeepStrictEqual(record?.command, desired.command) && isDeepStrictEqual(record?.args, desired.args)
}

export function planMcpWiring(
  adapter: Adapter,
  { cwd = process.cwd(), home = process.env.HOME, scope = 'user', command, explicit = true }: {
    cwd?: string
    home?: string
    scope?: string
    command?: string
    explicit?: boolean
  } = {},
): WirePlan {
  const base = { id: adapter.id, label: adapter.label, tier: adapter.tier, mechanism: 'mcp' }
  if (!explicit) {
    return { ...base, action: 'unsupported', reason: `MCP host requires explicit --tool ${adapter.id}` }
  }
  if (command !== undefined) {
    return {
      ...base,
      action: 'error',
      reason:
        `--command is for hook commands; ${adapter.label} uses MCP with the installed Node/CLI ` +
        `absolute path (${process.execPath} ${path.join(KERNEL_ROOT, 'bin', 'nebis.mjs')} mcp ...)`,
    }
  }
  const scopeRoot = (scope === 'user' ? home : cwd) as string
  const file = mcpConfigPath(adapter, scope, scopeRoot)
  if (!file) return { ...base, action: 'unsupported', reason: `no ${scope}-scope MCP config path` }
  const reason = wiringPathError(file, scopeRoot)
  if (reason) return { ...base, file, action: 'error', reason }

  const exists = fs.existsSync(file)
  let before: string | null = null
  let parsed: unknown = {}
  if (exists) {
    before = fs.readFileSync(file, 'utf8')
    if (before.trim() !== '') {
      try {
        parsed = JSON.parse(before)
      } catch (err) {
        return {
          ...base,
          file,
          action: 'error',
          reason: `existing file is not valid JSON (${(err as Error).message}); refusing to touch it`,
        }
      }
    }
    if (!plainObject(parsed)) {
      return { ...base, file, action: 'error', reason: 'existing file is not a JSON object; refusing to touch it' }
    }
  }

  const serversPath = mcpServersPath(adapter)
  const serversKey = serversPath[0]
  const server = mcpServerName(adapter)
  const desired = mcpPinnedEntry(adapter, scope)
  const cfg = structuredClone(parsed) as Record<string, unknown>
  if (serversPath.length !== 1) {
    return { ...base, file, action: 'unsupported', reason: 'nested MCP server paths are not supported' }
  }
  if (cfg[serversKey] !== undefined && !plainObject(cfg[serversKey])) {
    return {
      ...base,
      file,
      action: 'error',
      reason: `${serversPath.join('.')} in existing file is not an object; refusing to touch it`,
    }
  }
  if (!cfg[serversKey]) cfg[serversKey] = {}
  const servers = cfg[serversKey] as Record<string, unknown>
  let action = 'unchanged'
  if (!Object.prototype.hasOwnProperty.call(servers, server) || servers[server] === undefined) {
    servers[server] = desired
    action = exists ? 'update' : 'create'
  } else if (mcpEntryEqual(servers[server], desired)) {
    action = 'unchanged'
  } else if (isNebisMcpEntry(servers[server])) {
    // Preserve user fields (env, type, disabled, ...) while re-pinning paths.
    servers[server] = { ...(servers[server] as Record<string, unknown>), command: desired.command, args: desired.args }
    action = 'update'
  } else {
    return {
      ...base,
      file,
      action: 'error',
      reason:
        `existing ${serversPath.join('.')}.${server} is not recognised as a nebis MCP server; ` +
        'review or remove it manually before wiring',
    }
  }
  const after = action === 'unchanged'
    ? before ?? JSON.stringify(cfg, null, 2) + '\n'
    : JSON.stringify(cfg, null, 2) + '\n'
  return {
    ...base,
    file,
    scopeRoot,
    exists,
    action,
    server,
    serversPath,
    verified: false,
    documented: true,
    needsTrust: false,
    command: desired.command,
    args: desired.args,
    note:
      adapter.mcpConfig?.reloadNote ??
      `Reload or restart ${adapter.label} or confirm the MCP connection turns green.`,
    before,
    after,
  }
}

export function planMcpUnwiring(
  adapter: Adapter,
  { cwd = process.cwd(), home = process.env.HOME, scope = 'user', explicit = true }: {
    cwd?: string
    home?: string
    scope?: string
    explicit?: boolean
  } = {},
): WirePlan {
  const base = { id: adapter.id, label: adapter.label, tier: adapter.tier, mechanism: 'mcp' }
  if (!explicit) {
    return { ...base, action: 'unsupported', reason: `MCP host requires explicit --tool ${adapter.id}` }
  }
  const scopeRoot = (scope === 'user' ? home : cwd) as string
  const file = mcpConfigPath(adapter, scope, scopeRoot)
  if (!file) return { ...base, action: 'unsupported', reason: `no ${scope}-scope MCP config path` }
  const reason = wiringPathError(file, scopeRoot)
  if (reason) return { ...base, file, action: 'error', reason, verified: false, documented: true }
  if (!fs.existsSync(file)) {
    return { ...base, file, action: 'unchanged', reason: 'no config file', verified: false, documented: true }
  }
  let before: string
  let parsed: unknown
  try {
    before = fs.readFileSync(file, 'utf8')
    parsed = before.trim() === '' ? {} : JSON.parse(before)
  } catch (err) {
    return { ...base, file, action: 'error', reason: `not valid JSON (${(err as Error).message})`, verified: false, documented: true }
  }
  if (!plainObject(parsed)) {
    return { ...base, file, action: 'error', reason: 'existing file is not a JSON object', verified: false, documented: true }
  }
  const serversPath = mcpServersPath(adapter)
  const server = mcpServerName(adapter)
  if (serversPath.length !== 1) {
    return { ...base, file, action: 'unsupported', reason: 'nested MCP server paths are not supported' }
  }
  const serversKey = serversPath[0]
  if (parsed[serversKey] !== undefined && !plainObject(parsed[serversKey])) {
    return {
      ...base,
      file,
      action: 'error',
      reason: `${serversPath.join('.')} in existing file is not an object`,
      verified: false,
      documented: true,
    }
  }
  const servers = parsed[serversKey] as Record<string, unknown> | undefined
  if (!servers || !Object.prototype.hasOwnProperty.call(servers, server) || servers[server] === undefined) {
    return {
      ...base,
      file,
      action: 'unchanged',
      reason: `no ${serversPath.join('.')}.${server} entry found — nothing to remove`,
      verified: false,
      documented: true,
    }
  }
  if (!isNebisMcpEntry(servers[server])) {
    return {
      ...base,
      file,
      action: 'unchanged',
      reason: `existing ${serversPath.join('.')}.${server} is not recognised as a nebis MCP server; leaving it alone`,
      verified: false,
      documented: true,
    }
  }
  const cfg = structuredClone(parsed)
  const cfgServers = cfg[serversKey] as Record<string, unknown>
  delete cfgServers[server]
  if (Object.keys(cfgServers).length === 0) delete cfg[serversKey]
  const after = Object.keys(cfg).length === 0 ? '{}\n' : JSON.stringify(cfg, null, 2) + '\n'
  return {
    ...base,
    file,
    scopeRoot,
    scope,
    exists: true,
    action: 'update',
    server,
    serversPath,
    removed: 1,
    verified: false,
    documented: true,
    needsTrust: false,
    before,
    after,
  }
}
