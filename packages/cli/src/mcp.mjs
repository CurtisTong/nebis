/**
 * Minimal zero-dependency MCP (Model Context Protocol) server over stdio.
 *
 * Exposes exactly 3 tools so any MCP-capable host (WorkBuddy, Claude Code,
 * Cursor, Claude Desktop, Codex, etc.) can connect to a local nebis store
 * without custom host plugins:
 *
 *   - `recall`      read-only search over active rules & skill descriptions
 *   - `capture`     preview (or write with `write: true`) a rule/playbook draft
 *                   via `nebis import --draft` (never auto-merges)
 *   - `list_assets` read-only summary and list of saved assets & pending items
 *
 * Every call delegates to the CLI binary via `spawnSync`, so all validation,
 * locking, and trust boundaries stay in one place. Zero network APIs.
 */

import { spawnSync } from 'node:child_process'
import path from 'node:path'
import readline from 'node:readline'

import { KERNEL_ROOT, VERSION, die, out } from './cli-core.mjs'

const CLI_BIN = path.join(KERNEL_ROOT, 'bin', 'nebis.mjs')
const DEFAULT_PROTOCOL = '2024-11-05'
const SUPPORTED_PROTOCOLS = new Set(['2024-11-05', '2025-03-26', '2025-06-18'])

export const MCP_TOOLS = [
  {
    name: 'recall',
    description: 'Search local nebis rules and skill descriptions relevant to a task (read-only).',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['query'],
      properties: {
        query: { type: 'string', description: 'Task keywords or question to match against saved assets.' },
        limit: { type: 'integer', minimum: 1, maximum: 50, description: 'Maximum matches to return (default 3).' },
        scope: { type: 'string', enum: ['project', 'user'], description: 'Optional store scope override.' },
      },
    },
  },
  {
    name: 'capture',
    description: 'Capture a reusable rule or playbook draft from any AI conversation. Defaults to dry-run preview; pass write=true to save a queue record and pending proposal (never auto-merges).',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['claim'],
      properties: {
        claim: { type: 'string', description: 'Concise takeaway or constraint (max 300 chars for the claim line).' },
        title: { type: 'string', description: 'Optional short human-readable title.' },
        body: { type: 'string', description: 'Optional longer body or step-by-step playbook.' },
        kind: { type: 'string', enum: ['rule', 'gotcha', 'preference', 'playbook'], description: 'Asset kind (default rule; use playbook for templates/SOPs).' },
        tool: { type: 'string', description: 'Source host name (default mcp).' },
        before: { type: 'string', description: 'Optional before example (original undesired AI output) for T2 review.' },
        after: { type: 'string', description: 'Optional after example (expected output) for T2 review.' },
        scope: { type: 'string', enum: ['project', 'user'], description: 'Optional store scope override.' },
        write: { type: 'boolean', description: 'When true, persist queue record and pending proposal. Defaults to false (preview only).' },
      },
    },
  },
  {
    name: 'list_assets',
    description: 'List saved nebis rules, playbooks, pending capture items, and summary metrics (read-only).',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        scope: { type: 'string', enum: ['project', 'user'], description: 'Optional store scope override.' },
        kind: { type: 'string', enum: ['rule', 'playbook'], description: 'Filter assets by kind.' },
        query: { type: 'string', description: 'Case-insensitive substring filter over title, summary, and body.' },
        days: { type: 'integer', minimum: 1, maximum: 365, description: 'Reuse window in days (default 30).' },
        locale: { type: 'string', enum: ['en', 'zh'], description: 'Label language.' },
        examples: { type: 'boolean', description: 'Return built-in sample dataset instead of the local store.' },
      },
    },
  },
]

function defaultRunCli(args, { cwd, input } = {}) {
  return spawnSync(process.execPath, [CLI_BIN, ...args], {
    cwd,
    input: input ?? undefined,
    encoding: 'utf8',
    timeout: 15000,
    maxBuffer: 4 * 1024 * 1024,
  })
}

function assertScope(scope) {
  if (scope === undefined || scope === null) return null
  if (scope === 'project' || scope === 'user') return scope
  throw new Error('scope must be "project" or "user"')
}

function parseCliJson(res) {
  const stdout = String(res.stdout ?? '').trim()
  const stderr = String(res.stderr ?? '').trim()
  if (stdout) {
    try {
      return { ok: res.status === 0, data: JSON.parse(stdout), stderr, status: res.status }
    } catch {
      /* fall through */
    }
  }
  return {
    ok: false,
    data: { error: stderr || res.error?.message || `nebis exited with code ${res.status}`, code: res.status ?? 1 },
    stderr,
    status: res.status ?? 1,
  }
}

/** Execute one MCP tool call and return `{ isError, payload }`. */
export function callMcpTool(name, rawArgs, { cwd = process.cwd(), defaultScope = null, runCli = defaultRunCli } = {}) {
  const args = rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs) ? rawArgs : {}
  try {
    if (name === 'recall') {
      if (typeof args.query !== 'string' || !args.query.trim()) {
        return { isError: true, payload: { error: 'recall requires a non-empty string query' } }
      }
      const scope = assertScope(args.scope) ?? defaultScope
      const cliArgs = ['recall', '--json']
      if (scope) cliArgs.push('--scope', scope)
      if (args.limit !== undefined) {
        const limit = Number(args.limit)
        if (!Number.isInteger(limit) || limit < 1 || limit > 50) {
          return { isError: true, payload: { error: 'limit must be an integer from 1 to 50' } }
        }
        cliArgs.push('--limit', String(limit))
      }
      cliArgs.push('--', args.query.trim())
      const parsed = parseCliJson(runCli(cliArgs, { cwd }))
      return { isError: !parsed.ok, payload: parsed.data }
    }

    if (name === 'capture') {
      if (typeof args.claim !== 'string' || !args.claim.trim()) {
        return { isError: true, payload: { error: 'capture requires a non-empty string claim' } }
      }
      const scope = assertScope(args.scope) ?? defaultScope
      const isPlaybook = args.kind === 'playbook'
      const entry = {
        scope: isPlaybook ? 'skill' : 'memory',
        kind: args.kind ?? 'rule',
        claim: args.claim.trim(),
        tool: typeof args.tool === 'string' && args.tool.trim() ? args.tool.trim() : 'mcp',
      }
      if (typeof args.title === 'string' && args.title.trim()) entry.title = args.title.trim()
      if (typeof args.body === 'string' && args.body.trim()) entry.body = args.body.trim()
      if (typeof args.before === 'string' && typeof args.after === 'string' && args.before.trim() && args.after.trim()) {
        entry.beforeAfter = { before: args.before.trim(), after: args.after.trim() }
        if (isPlaybook) entry.verification = 'before-after'
      }
      const cliArgs = ['import', '--draft', '--json', '--tool', entry.tool, '--source', 'agent']
      if (scope) cliArgs.push('--scope', scope)
      if (args.write === true) cliArgs.push('--write')
      const parsed = parseCliJson(runCli(cliArgs, { cwd, input: JSON.stringify(entry) }))
      return { isError: !parsed.ok, payload: parsed.data }
    }

    if (name === 'list_assets') {
      const scope = assertScope(args.scope) ?? defaultScope
      const cliArgs = ['ui', '--json']
      if (scope) cliArgs.push('--scope', scope)
      if (args.days !== undefined) {
        const days = Number(args.days)
        if (!Number.isInteger(days) || days < 1 || days > 365) {
          return { isError: true, payload: { error: 'days must be an integer from 1 to 365' } }
        }
        cliArgs.push('--days', String(days))
      }
      if (args.locale === 'en' || args.locale === 'zh') cliArgs.push('--locale', args.locale)
      if (args.examples === true) cliArgs.push('--examples')
      const parsed = parseCliJson(runCli(cliArgs, { cwd }))
      if (!parsed.ok) return { isError: true, payload: parsed.data }
      const data = parsed.data
      let assets = Array.isArray(data.assets) ? data.assets : []
      if (args.kind === 'rule' || args.kind === 'playbook') {
        assets = assets.filter((a) => a.kind === args.kind)
      }
      if (typeof args.query === 'string' && args.query.trim()) {
        const q = args.query.trim().toLowerCase()
        assets = assets.filter((a) => `${a.title ?? ''} ${a.summary ?? ''} ${a.body ?? ''}`.toLowerCase().includes(q))
      }
      return {
        isError: false,
        payload: {
          scope: data.scope,
          source: data.source,
          summary: data.summary,
          assets,
          pendingCount: Array.isArray(data.pending) ? data.pending.length : 0,
          pending: Array.isArray(data.pending)
            ? data.pending.map((p) => ({ id: p.id, sourceType: p.sourceType, kind: p.kind, title: p.title, reason: p.reason, tier: p.tier }))
            : [],
        },
      }
    }

    return { isError: true, payload: { error: `unknown tool: ${name}` } }
  } catch (err) {
    return { isError: true, payload: { error: err?.message ?? String(err) } }
  }
}

/** Handle one parsed JSON-RPC 2.0 request. Returns a response object or null for notifications. */
export function handleMcpMessage(msg, ctx = {}) {
  if (!msg || typeof msg !== 'object' || Array.isArray(msg) || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') {
    return { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid Request' } }
  }
  const hasId = Object.prototype.hasOwnProperty.call(msg, 'id') && msg.id !== undefined
  const { id, method, params } = msg

  if (method === 'notifications/initialized' || method.startsWith('notifications/')) {
    return null
  }
  if (method === 'ping') {
    return hasId ? { jsonrpc: '2.0', id, result: {} } : null
  }
  if (method === 'initialize') {
    const requested = typeof params?.protocolVersion === 'string' ? params.protocolVersion : DEFAULT_PROTOCOL
    const protocolVersion = SUPPORTED_PROTOCOLS.has(requested) ? requested : DEFAULT_PROTOCOL
    return hasId
      ? {
          jsonrpc: '2.0',
          id,
          result: {
            protocolVersion,
            capabilities: { tools: {} },
            serverInfo: { name: 'nebis', version: VERSION },
          },
        }
      : null
  }
  if (method === 'tools/list') {
    return hasId ? { jsonrpc: '2.0', id, result: { tools: MCP_TOOLS } } : null
  }
  if (method === 'tools/call') {
    const toolName = params?.name
    if (typeof toolName !== 'string' || !toolName) {
      return hasId ? { jsonrpc: '2.0', id, error: { code: -32602, message: 'tools/call requires params.name' } } : null
    }
    const { isError, payload } = callMcpTool(toolName, params?.arguments, ctx)
    return hasId
      ? {
          jsonrpc: '2.0',
          id,
          result: {
            content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }],
            isError,
          },
        }
      : null
  }

  return hasId ? { jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } } : null
}

export function serveMcpStdio({ cwd = process.cwd(), defaultScope = null, input = process.stdin, output = process.stdout, runCli = defaultRunCli } = {}) {
  const rl = readline.createInterface({ input, crlfDelay: Infinity })
  const write = (obj) => {
    if (obj) output.write(JSON.stringify(obj) + '\n')
  }
  rl.on('line', (line) => {
    const trimmed = line.trim()
    if (!trimmed) return
    let parsed
    try {
      parsed = JSON.parse(trimmed)
    } catch {
      write({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } })
      return
    }
    write(handleMcpMessage(parsed, { cwd, defaultScope, runCli }))
  })
  return new Promise((resolve) => {
    rl.on('close', resolve)
  })
}

export function mcpManifest() {
  return {
    name: 'nebis',
    version: VERSION,
    transport: 'stdio',
    protocolVersion: DEFAULT_PROTOCOL,
    tools: MCP_TOOLS.map((t) => ({ name: t.name, description: t.description })),
    configExample: {
      mcpServers: {
        nebis: {
          command: 'nebis',
          args: ['mcp'],
        },
      },
    },
  }
}

export async function cmdMcp(flags, args, cwd) {
  if (args.length || flags.write || flags.rollback || flags.apply || flags.uninstall || flags.html) {
    die('mcp accepts [--scope project|user] [--list] [--examples] [--json]', 2)
  }
  const defaultScope = flags.scope ?? null
  if (flags.json || flags.list || flags.examples) {
    const info = mcpManifest()
    if (flags.json) return out(info, true)
    const lines = [
      `nebis MCP server (${info.version}, transport: stdio)`,
      'Tools: ' + info.tools.map((t) => t.name).join(', '),
      '',
      'Client config snippet:',
      JSON.stringify(info.configExample, null, 2),
    ]
    return out(info, false, lines.join('\n'))
  }
  await serveMcpStdio({ cwd, defaultScope })
}
