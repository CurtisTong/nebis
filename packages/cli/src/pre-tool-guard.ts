/**
 * SPEC-40: Tier 1.5 offline `PreToolUse` deterministic guard.
 *
 * Pure local, zero-network, zero-daemon evaluation of a host `PreToolUse`
 * payload. The guard reads the local store's quarantine records, revoked-token
 * list and compiled Claude Code policy and returns a deterministic
 * allow/ask/deny decision. It never throws: an unexpected I/O failure fails
 * safe (allow) so a host turn is never broken, while deterministic matches
 * fail closed (deny/ask).
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import {
  UNIFIED_EVENT_SCHEMA,
  createEventId,
  normalizeUnifiedEvent,
} from './event-protocol.js'
import type { EventOutcome, UnifiedEvent } from './event-protocol.js'
import { DEFAULT_SECURITY_PRESET, normalizeSecurityPreset } from './policy-presets.js'
import type { SecurityPreset } from './policy-presets.js'
import { readQuarantinedSkills, readRevokedTokens } from './skill-quarantine.js'
import { layout } from './store-lock.js'

export const PRE_TOOL_GUARD_SCHEMA = 'nebis-pre-tool-guard/v1'

export type PreToolDecision = 'allow' | 'ask' | 'deny'

export interface PreToolGuardEvaluation {
  schema: typeof PRE_TOOL_GUARD_SCHEMA
  decision: PreToolDecision
  code: string | null
  reason: string | null
  toolName: string
  skill: string | null
  target: string | null
  preset: SecurityPreset
  hookSpecificOutput: {
    hookEventName: 'PreToolUse'
    permissionDecision: PreToolDecision
    permissionDecisionReason?: string
  } | null
}

export interface PreToolGuardOptions {
  scope: string
  cwd?: string
  home?: string
  preset?: string | SecurityPreset | null
  config?: { SECURITY_PRESET?: unknown; [key: string]: unknown } | null
}

interface CompiledPolicyView {
  preset: SecurityPreset | null
  allow: string[]
  deny: string[]
}

function plainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function stringList(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  return value
    .filter((item): item is string => typeof item === 'string' && item.trim() !== '')
    .map((item) => item.trim())
}

function readCompiledPolicy(storeRoot: string): CompiledPolicyView | null {
  try {
    const file = path.join(storeRoot, 'policies', 'claude-code.json')
    const parsed: unknown = JSON.parse(fs.readFileSync(file, 'utf8'))
    if (!plainObject(parsed)) return null
    const permissions = plainObject(parsed.permissions) ? parsed.permissions : null
    if (!permissions) return null
    const meta = plainObject(parsed.nebisMeta) ? parsed.nebisMeta : null
    return {
      preset:
        normalizeSecurityPreset(parsed.preset) ??
        normalizeSecurityPreset(meta?.preset),
      allow: stringList(permissions.allow),
      deny: stringList(permissions.deny),
    }
  } catch {
    return null
  }
}

function loadQuarantinedNames(
  scope: string,
  opts: { cwd: string; home: string },
): Map<string, string> {
  const names = new Map<string, string>()
  const add = (targetScope: string): void => {
    try {
      for (const name of Object.keys(readQuarantinedSkills(targetScope, opts))) {
        names.set(name.toLowerCase(), name)
      }
    } catch {
      /* tolerant: missing or unreadable quarantine dir */
    }
    try {
      for (const token of readRevokedTokens(targetScope, opts).tokens) {
        names.set(token.skill.toLowerCase(), token.skill)
      }
    } catch {
      /* tolerant: missing or unreadable revoked-token file */
    }
  }
  add(scope)
  if (scope === 'project') add('user')
  return names
}

function collectStoreRoots(
  scope: string,
  opts: { cwd: string; home: string },
): string[] {
  const roots = new Set<string>()
  for (const targetScope of [scope, 'project', 'user']) {
    try {
      roots.add(layout(targetScope, opts).root)
    } catch {
      /* ignore unknown scope */
    }
  }
  return [...roots]
}

function inputStrings(
  input: Record<string, unknown>,
  keys: readonly string[],
): string[] {
  const out: string[] = []
  for (const key of keys) {
    const value = input[key]
    if (typeof value === 'string' && value.trim() !== '') {
      out.push(value)
    } else if (Array.isArray(value)) {
      const parts = value.filter((item): item is string => typeof item === 'string' && item.trim() !== '')
      if (parts.length > 0) out.push(parts.join(' '))
    }
  }
  return out
}

function normalizeSlash(value: string): string {
  return value.replace(/\\/g, '/')
}

function expandHomePath(value: string, home: string): string {
  const norm = normalizeSlash(value)
  const homeNorm = normalizeSlash(home).replace(/\/+$/, '')
  if (norm === '~' || norm === '$HOME' || norm === '${HOME}') return homeNorm
  for (const prefix of ['~/', '$HOME/', '${HOME}/']) {
    if (norm.startsWith(prefix)) return `${homeNorm}/${norm.slice(prefix.length)}`
  }
  return norm
}

function regexEscape(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function referencesQuarantinedSkill(
  target: string,
  skill: string,
  roots: readonly string[],
  cwd: string,
  home: string,
): boolean {
  const raw = normalizeSlash(target)
  const variants = new Set<string>([raw])
  try {
    variants.add(normalizeSlash(expandHomePath(target, home)))
  } catch {
    /* ignore */
  }
  try {
    if (!raw.startsWith('~')) {
      variants.add(normalizeSlash(path.resolve(cwd, target)))
    }
  } catch {
    /* ignore */
  }

  const escaped = regexEscape(skill)
  const boundary = String.raw`(?=$|[/\s"'\x60=;|&])`
  const hostPatterns = [
    `(?:^|/)\\.claude/skills/${escaped}${boundary}`,
    `(?:^|/)\\.codex/skills/${escaped}${boundary}`,
    `(?:^|/)\\.opencode/skill/${escaped}${boundary}`,
    `(?:^|/)\\.agents/skills/${escaped}${boundary}`,
    `(?:^|/)\\.nebis/skills/${escaped}${boundary}`,
  ].map((pattern) => new RegExp(pattern, 'i'))

  for (const variant of variants) {
    for (const pattern of hostPatterns) {
      if (pattern.test(variant)) return true
    }
  }

  for (const root of roots) {
    const rootNorm = normalizeSlash(root).replace(/\/+$/, '')
    if (rootNorm === '') continue
    const prefix = `${rootNorm}/skills/${skill}/`.toLowerCase()
    const exact = `${rootNorm}/skills/${skill}`.toLowerCase()
    for (const variant of variants) {
      const lower = variant.toLowerCase()
      if (lower.includes(prefix) || lower === exact) return true
      // Directory reference followed by a shell/quote boundary.
      if (lower.startsWith(`${exact}/`) || lower.startsWith(`${exact} `) || lower.startsWith(`${exact}"`) || lower.startsWith(`${exact}'`)) {
        return true
      }
    }
  }
  return false
}

function mcpServerOf(toolName: string): string {
  const rest = toolName.slice('mcp__'.length)
  const split = rest.indexOf('__')
  return split === -1 ? rest : rest.slice(0, split)
}

function matchesMcpPattern(entry: string, toolName: string, server: string): boolean {
  const value = entry.trim().toLowerCase()
  if (value === '') return false
  const tool = toolName.toLowerCase()
  const serverName = server.toLowerCase()
  if (value === tool) return true
  if (value === `mcp__${serverName}`) return true
  if (value === 'mcp__*') return true
  if (value === `mcp__${serverName}__*`) return true
  if (value.endsWith('*')) {
    return tool.startsWith(value.slice(0, -1))
  }
  return false
}

const SENSITIVE_MATCHERS: ReadonlyArray<{ label: string; re: RegExp }> = [
  {
    label: '~/.ssh',
    re: /(?:^|[^A-Za-z0-9_.-])(?:~|\$HOME|\$\{HOME\})\/\.ssh(?=$|[/\s"'\x60=;|&:])/i,
  },
  {
    label: '~/.aws',
    re: /(?:^|[^A-Za-z0-9_.-])(?:~|\$HOME|\$\{HOME\})\/\.aws(?=$|[/\s"'\x60=;|&:])/i,
  },
  {
    label: '/Users/*/.ssh',
    re: /\/(?:Users|home)\/[^/\s"'\x60]+\/\.ssh(?=$|[/\s"'\x60=;|&:])/i,
  },
  {
    label: '/Users/*/.aws',
    re: /\/(?:Users|home)\/[^/\s"'\x60]+\/\.aws(?=$|[/\s"'\x60=;|&:])/i,
  },
  {
    label: 'id_rsa',
    re: /(?:^|[^A-Za-z0-9_-])id_rsa(?=$|[^A-Za-z0-9_-])/i,
  },
  {
    label: 'id_ed25519',
    re: /(?:^|[^A-Za-z0-9_-])id_ed25519(?=$|[^A-Za-z0-9_-])/i,
  },
  {
    // `.env.example`, `.env.sample` and `.env.template` intentionally do not
    // match: the lookahead only accepts a path/command boundary.
    label: '.env',
    re: /(?:^|[^A-Za-z0-9_-])\.env(?:\.(?:local|production))?(?=$|[/\s"'\x60=;|&:])/i,
  },
]

function sensitiveMatch(target: string, home: string): string | null {
  const normalizedTarget = normalizeSlash(target)
  for (const matcher of SENSITIVE_MATCHERS) {
    if (matcher.re.test(normalizedTarget)) return matcher.label
  }
  const homeNorm = normalizeSlash(home).replace(/\/+$/, '')
  if (homeNorm !== '') {
    const escapedHome = regexEscape(homeNorm)
    for (const label of ['ssh', 'aws']) {
      const re = new RegExp(
        String.raw`(?:^|[^A-Za-z0-9_.-])${escapedHome}/\.${label}(?=$|[/\s"'\x60=;|&:])`,
        'i',
      )
      if (re.test(normalizedTarget)) return `~/.${label}`
    }
  }
  return null
}

function globToRegExp(pattern: string): RegExp {
  const parts = pattern.split('**').map((segment) =>
    segment
      .split('*')
      .map((piece) => piece.replace(/[.+?^${}()|[\]\\]/g, '\\$&'))
      .join('[^/]*'),
  )
  return new RegExp(`^${parts.join('.*')}$`)
}

function pathVariants(value: string, cwd: string, home: string): string[] {
  const variants = new Set<string>()
  const raw = normalizeSlash(value)
  const expanded = normalizeSlash(expandHomePath(value, home))
  variants.add(raw)
  variants.add(expanded)
  try {
    if (path.isAbsolute(expanded)) variants.add(normalizeSlash(path.normalize(expanded)))
    else variants.add(normalizeSlash(path.resolve(cwd, expanded)))
  } catch {
    /* ignore */
  }
  return [...variants]
}

function patternCoversTarget(
  pattern: string,
  target: string,
  cwd: string,
  home: string,
): boolean {
  const patternText = pattern.trim()
  if (patternText === '') return false
  const patternNorm = normalizeSlash(patternText)
  const targetNorm = normalizeSlash(target)

  if (patternNorm === targetNorm) return true
  if (patternNorm.includes('*')) {
    try {
      const re = globToRegExp(patternNorm)
      if (re.test(targetNorm)) return true
    } catch {
      /* ignore malformed pattern */
    }
  }

  const patternVariants = pathVariants(patternText, cwd, home)
  const targetVariants = pathVariants(target, cwd, home)
  for (const p of patternVariants) {
    for (const t of targetVariants) {
      if (p === t) return true
      if (patternNorm.includes('*')) {
        try {
          if (globToRegExp(normalizeSlash(p)).test(t)) return true
        } catch {
          /* ignore */
        }
      }
      // A directory-level allow only covers the sensitive root itself, never
      // a broad parent such as the workspace or home directory.
      if (/(?:^|\/)\.(?:ssh|aws)$/.test(p) && t.startsWith(`${p}/`)) return true
    }
  }
  return false
}

function policyAllowsSensitiveTarget(
  policy: CompiledPolicyView | null,
  toolName: string,
  target: string,
  cwd: string,
  home: string,
): boolean {
  if (!policy) return false
  for (const entry of policy.allow) {
    const match = /^([A-Za-z_][A-Za-z0-9_-]*)\((.*)\)$/s.exec(entry)
    const allowTool = match ? match[1] : null
    const pattern = (match ? match[2] : entry).trim()
    if (allowTool !== null && toolName !== '' && allowTool.toLowerCase() !== toolName.toLowerCase()) {
      continue
    }
    if (pattern === '') continue
    if (patternCoversTarget(pattern, target, cwd, home)) return true
  }
  return false
}

const BASE_COMMAND_PATTERNS: ReadonlyArray<{ label: string; re: RegExp }> = [
  {
    label: 'download-pipe-shell',
    re: /\b(?:curl|wget)\b[^;\n&]*\|\s*(?:sudo\s+)?(?:sh|bash|zsh)\b/i,
  },
  {
    label: 'recursive-root-delete',
    re: /\brm\s+(?:(?:-[A-Za-z]+|--[A-Za-z-]+)\s+)*\/(?:\*)?(?=$|[/\s;&|)'"\x60])/i,
  },
  { label: 'filesystem-format', re: /\bmkfs(?:\.[A-Za-z0-9]+)?\b/i },
  { label: 'raw-device-write', re: /\bdd\b[^;\n&]*\bif=/i },
  {
    label: 'world-writable-permissions',
    re: /\bchmod\s+(?:-[A-Za-z]+\s+)*0?777(?=$|[\s;&|)'"\x60])/i,
  },
]

const STRICT_COMMAND_PATTERNS: ReadonlyArray<{ label: string; re: RegExp }> = [
  {
    label: 'base64-decode-pipe-shell',
    re: /\bbase64\s+(?:-[A-Za-z]*d[A-Za-z]*|--decode)\b[^;\n&]*\|\s*(?:sudo\s+)?(?:sh|bash|zsh)\b/i,
  },
  { label: 'eval-substitution', re: /\beval\s+["']?\$\(/i },
  {
    label: 'netcat-exec',
    re: /\b(?:nc|ncat|netcat)\b[^;\n&]*(?:^|\s)-e(?:\s|$)/i,
  },
  {
    label: 'powershell-encoded',
    re: /\bpowershell(?:\.exe)?\b[^;\n&]*\s-(?:enc|encodedcommand|e)\b/i,
  },
]

function dangerousCommandMatch(
  command: string,
  preset: SecurityPreset,
): { label: string; strictOnly: boolean } | null {
  for (const pattern of BASE_COMMAND_PATTERNS) {
    if (pattern.re.test(command)) return { label: pattern.label, strictOnly: false }
  }
  if (preset === 'strict') {
    for (const pattern of STRICT_COMMAND_PATTERNS) {
      if (pattern.re.test(command)) return { label: pattern.label, strictOnly: true }
    }
  }
  return null
}

const HOME_PATH_RE = /\/(?:Users|home)\/[^/\s"'`]+/g
const WINDOWS_HOME_RE = /\b[A-Za-z]:[\\/]Users[\\/][^\\/\s"']+/gi

function redactText(
  value: string,
  { home = '', storeRoot = '' }: { home?: string; storeRoot?: string } = {},
): string {
  let text = value
  if (storeRoot && storeRoot.length > 1) {
    const rootNorm = storeRoot.replace(/\\/g, '/')
    if (text.includes(storeRoot)) text = text.split(storeRoot).join('<store>')
    if (text.includes(rootNorm)) text = text.split(rootNorm).join('<store>')
  }
  if (home && home.length > 1) {
    const homeNorm = home.replace(/\\/g, '/').replace(/\/+$/, '')
    if (text.includes(home)) text = text.split(home).join('~')
    if (text.includes(homeNorm)) text = text.split(homeNorm).join('~')
  }
  text = text.replace(/([a-z][a-z0-9+.-]*:\/\/)[^\s/@]+@/gi, '$1[redacted]@')
  text = text.replace(/\b(Bearer)\s+[^\s"']+/gi, '$1 [redacted]')
  text = text.replace(/\beyJ[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}\b/g, '[redacted]')
  text = text.replace(
    /(?<![A-Za-z0-9_])([A-Za-z0-9_]*(?:KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL))\s*[:=]\s*(?:"[^"]*"|'[^']*'|[^\s,;]+)/gi,
    '$1=[redacted]',
  )
  text = text.replace(
    /\b(?:sk-|gh[pousr]_|github_pat_|glpat-|AIza|AKIA|ASIA|xox[baprs]-|npm_)[A-Za-z0-9_-]{4,}\b/gi,
    '[redacted]',
  )
  text = text.replace(WINDOWS_HOME_RE, '~')
  text = text.replace(HOME_PATH_RE, '~')
  return text
}

function truncateText(value: string, max: number): string {
  if (value.length <= max) return value
  if (max <= 1) return value.slice(0, Math.max(0, max))
  return `${value.slice(0, max - 1)}…`
}

/**
 * Evaluate a host `PreToolUse` payload. Never throws.
 */
export function evaluatePreToolUse(
  payload: unknown,
  options: PreToolGuardOptions,
): PreToolGuardEvaluation {
  const opts = options ?? ({} as PreToolGuardOptions)
  const cwd = typeof opts.cwd === 'string' && opts.cwd.trim() !== '' ? opts.cwd : process.cwd()
  const home = typeof opts.home === 'string' && opts.home.trim() !== '' ? opts.home : os.homedir()
  const scope = typeof opts.scope === 'string' && opts.scope.trim() !== '' ? opts.scope : 'project'
  const preset =
    normalizeSecurityPreset(opts.preset ?? opts.config?.SECURITY_PRESET) ??
    DEFAULT_SECURITY_PRESET
  const obj = plainObject(payload) ? payload : {}
  const rawToolName = obj.tool_name ?? obj.toolName
  const toolName = typeof rawToolName === 'string' ? rawToolName.trim() : ''
  const rawToolInput = obj.tool_input ?? obj.toolInput
  const toolInput = plainObject(rawToolInput) ? rawToolInput : {}
  const lowerTool = toolName.toLowerCase()

  const make = (
    decision: PreToolDecision,
    code: string | null,
    reason: string | null,
    extra: { skill?: string | null; target?: string | null } = {},
  ): PreToolGuardEvaluation => ({
    schema: PRE_TOOL_GUARD_SCHEMA,
    decision,
    code,
    reason,
    toolName,
    skill: extra.skill ?? null,
    target: extra.target ?? null,
    preset,
    hookSpecificOutput:
      decision === 'allow'
        ? null
        : {
            hookEventName: 'PreToolUse',
            permissionDecision: decision,
            permissionDecisionReason: reason ?? `blocked by nebis PreToolUse guard (${code ?? decision})`,
          },
  })
  const allow = (): PreToolGuardEvaluation => make('allow', null, null)

  try {
    const stateOpts = { cwd, home }
    let storeRoot = ''
    try {
      storeRoot = layout(scope, stateOpts).root
    } catch {
      storeRoot = ''
    }
    const quarantined = loadQuarantinedNames(scope, stateOpts)
    const policy = storeRoot !== '' ? readCompiledPolicy(storeRoot) : null

    // 1. skill-quarantined: blocks in every preset, including permissive.
    if (lowerTool === 'skill') {
      const rawSkill = toolInput.skill ?? toolInput.name
      const requested = typeof rawSkill === 'string' ? rawSkill.trim() : ''
      if (requested !== '') {
        const quarantinedName = quarantined.get(requested.toLowerCase())
        if (quarantinedName) {
          return make(
            'deny',
            'skill-quarantined',
            `skill "${requested}" is quarantined; invocation is blocked by the nebis PreToolUse guard`,
            { skill: requested, target: requested },
          )
        }
      }
    }
    const pathTools = new Set([
      'read',
      'view',
      'edit',
      'write',
      'multiedit',
      'notebookedit',
      'bash',
    ])
    const pathTargets = inputStrings(toolInput, [
      'file_path',
      'filePath',
      'path',
      'command',
      'cmd',
      'notebook_path',
    ])
    if (pathTools.has(lowerTool) && quarantined.size > 0 && pathTargets.length > 0) {
      const roots = collectStoreRoots(scope, stateOpts)
      for (const target of pathTargets) {
        for (const [, quarantinedName] of quarantined) {
          if (referencesQuarantinedSkill(target, quarantinedName, roots, cwd, home)) {
            return make(
              'deny',
              'skill-quarantined',
              `path or command references quarantined skill "${quarantinedName}"; blocked by the nebis PreToolUse guard`,
              { skill: quarantinedName, target },
            )
          }
        }
      }
    }

    // 2. mcp-tool-denied: compiled policy deny list / strict allow-list.
    if (lowerTool.startsWith('mcp__') && policy) {
      const server = mcpServerOf(toolName)
      if (policy.deny.some((entry) => matchesMcpPattern(entry, toolName, server))) {
        return make(
          'deny',
          'mcp-tool-denied',
          `MCP tool "${toolName}" is denied by the compiled Claude Code policy (nebis PreToolUse guard)`,
          { target: toolName },
        )
      }
      const policyPreset = policy.preset ?? preset
      if (policyPreset === 'strict') {
        const hasMcpAllow = policy.allow.some((entry) => entry.trim().toLowerCase().startsWith('mcp__'))
        const denyHasMcp = policy.deny.some((entry) => entry.trim().toLowerCase().startsWith('mcp__'))
        const allowed = policy.allow.some((entry) => matchesMcpPattern(entry, toolName, server))
        if ((hasMcpAllow || denyHasMcp) && !allowed) {
          return make(
            'deny',
            'mcp-tool-denied',
            `MCP tool "${toolName}" is not allowed by the strict compiled Claude Code policy (nebis PreToolUse guard)`,
            { target: toolName },
          )
        }
      }
    }

    // 3. sensitive-path-denied: strict/balanced deny, permissive ask.
    const sensitiveTools = new Set([
      'read',
      'view',
      'write',
      'edit',
      'multiedit',
      'notebookedit',
      'bash',
      'shell',
      'terminal',
      'exec',
    ])
    if (sensitiveTools.has(lowerTool)) {
      const targets = inputStrings(toolInput, [
        'file_path',
        'filePath',
        'path',
        'command',
        'cmd',
        'notebook_path',
      ])
      for (const target of targets) {
        const label = sensitiveMatch(target, home)
        if (!label) continue
        if (policyAllowsSensitiveTarget(policy, toolName, target, cwd, home)) continue
        const ask = preset === 'permissive'
        const decision: PreToolDecision = ask ? 'ask' : 'deny'
        const code = ask ? 'sensitive-path-ask' : 'sensitive-path-denied'
        const reason = ask
          ? `sensitive path "${label}" requires confirmation under the permissive security preset (nebis PreToolUse guard)`
          : `sensitive path "${label}" is blocked under the ${preset} security preset (nebis PreToolUse guard)`
        return make(decision, code, reason, { target })
      }
    }

    // 4. dangerous-command-denied: base patterns strict/balanced deny and
    //    permissive ask; extra patterns strict-only.
    const commandTools = new Set(['bash', 'shell', 'terminal', 'exec'])
    if (commandTools.has(lowerTool)) {
      const commands = inputStrings(toolInput, ['command', 'cmd'])
      for (const command of commands) {
        const hit = dangerousCommandMatch(command, preset)
        if (!hit) continue
        const ask = preset === 'permissive'
        const decision: PreToolDecision = ask ? 'ask' : 'deny'
        const code = ask ? 'dangerous-command-ask' : 'dangerous-command-denied'
        const reason = ask
          ? `dangerous command (${hit.label}) requires confirmation under the permissive security preset (nebis PreToolUse guard)`
          : `dangerous command (${hit.label}) is blocked under the ${preset} security preset (nebis PreToolUse guard)`
        return make(decision, code, reason, { target: command })
      }
    }

    return allow()
  } catch {
    // Unexpected I/O or parsing failure: never break the host turn.
    return allow()
  }
}

/**
 * Best-effort append of a compact, redacted guard event to
 * `<storeRoot>/evidence/guard-events.jsonl`. Only deny/ask decisions are
 * recorded and this function never throws.
 */
export function recordGuardEvent(
  storeRoot: string,
  evaluation: PreToolGuardEvaluation,
  options: {
    session?: unknown
    home?: string
    cwd?: string
    host?: unknown
    projectId?: unknown
  } = {},
): void {
  try {
    if (!evaluation || (evaluation.decision !== 'deny' && evaluation.decision !== 'ask')) return
    if (typeof storeRoot !== 'string' || storeRoot.trim() === '') return
    const opts = options ?? {}
    const dir = path.join(storeRoot, 'evidence')
    const file = path.join(dir, 'guard-events.jsonl')
    const redactOpts = { home: opts.home, storeRoot }
    const sessionRaw =
      typeof opts.session === 'string' && opts.session.trim() !== '' ? opts.session.trim() : null
    const session = sessionRaw === null ? null : truncateText(redactText(sessionRaw, redactOpts), 128)
    const hostRaw =
      typeof opts.host === 'string' && opts.host.trim() !== '' ? opts.host.trim() : 'unknown'
    const host = truncateText(redactText(hostRaw, redactOpts), 64)
    const projectRaw =
      typeof opts.projectId === 'string' && opts.projectId.trim() !== ''
        ? opts.projectId.trim()
        : null
    const projectId =
      projectRaw === null ? null : truncateText(redactText(projectRaw, redactOpts), 128)
    const ts = new Date().toISOString()
    const reason =
      evaluation.reason === null
        ? null
        : truncateText(redactText(evaluation.reason, redactOpts), 240)
    const target =
      evaluation.target === null || evaluation.target === undefined
        ? null
        : truncateText(redactText(evaluation.target, redactOpts), 160)
    const toolName = evaluation.toolName || null
    const outcome: EventOutcome =
      evaluation.decision === 'deny' ? 'deny' : evaluation.decision === 'ask' ? 'ask' : 'allow'
    const eventId = createEventId([
      'pre-tool-guard',
      ts,
      evaluation.decision,
      evaluation.code ?? '',
      toolName ?? '',
      evaluation.skill ?? '',
      target ?? '',
      session ?? '',
    ])
    const evidence: Record<string, unknown> = {
      decision: evaluation.decision,
      code: evaluation.code,
      reason,
      preset: evaluation.preset,
      toolName,
      tool: toolName,
      skill: evaluation.skill,
      target,
      session,
    }
    const row = {
      // nebis-event/v1 core projection
      schema: UNIFIED_EVENT_SCHEMA,
      eventId,
      sessionId: session,
      host,
      projectId,
      eventType: 'guard.pre_tool_use',
      timestamp: ts,
      source: 'pre-tool-guard',
      eventTier: 'normalized',
      evidence,
      outcome,
      // Legacy guard-event fields kept for backward-compatible readers.
      ts,
      decision: evaluation.decision,
      code: evaluation.code,
      reason,
      preset: evaluation.preset,
      toolName,
      tool: toolName,
      skill: evaluation.skill,
      target,
      session,
    }
    fs.mkdirSync(dir, { recursive: true })
    fs.appendFileSync(file, `${JSON.stringify(row)}\n`, { encoding: 'utf8', mode: 0o600 })
  } catch {
    /* evidence logging must never break the host turn */
  }
}

/**
 * Read `<storeRoot>/evidence/guard-events.jsonl` as normalized `UnifiedEvent`
 * rows. Legacy guard rows without the `nebis-event/v1` fields are projected;
 * malformed lines and unreadable files are ignored.
 */
export function readGuardEvents(storeRoot: string): UnifiedEvent[] {
  try {
    if (typeof storeRoot !== 'string' || storeRoot.trim() === '') return []
    const file = path.join(storeRoot, 'evidence', 'guard-events.jsonl')
    if (!fs.existsSync(file)) return []
    const text = fs.readFileSync(file, 'utf8')
    const events: UnifiedEvent[] = []
    for (const line of text.split(/\r?\n/)) {
      const trimmed = line.trim()
      if (trimmed === '') continue
      try {
        const parsed: unknown = JSON.parse(trimmed)
        if (!plainObject(parsed)) continue
        const decision = typeof parsed.decision === 'string' ? parsed.decision : null
        const legacyOutcome =
          decision === 'deny'
            ? 'deny'
            : decision === 'ask'
              ? 'ask'
              : decision === 'allow'
                ? 'allow'
                : 'unknown'
        const legacyEvidence: Record<string, unknown> = {
          decision: parsed.decision ?? null,
          code: parsed.code ?? null,
          reason: parsed.reason ?? null,
          preset: parsed.preset ?? null,
          toolName: parsed.toolName ?? parsed.tool ?? null,
          tool: parsed.tool ?? null,
          skill: parsed.skill ?? null,
          target: parsed.target ?? null,
          session: parsed.session ?? null,
        }
        const evidence = plainObject(parsed.evidence) ? parsed.evidence : legacyEvidence
        const timestamp =
          typeof parsed.timestamp === 'string' && parsed.timestamp.trim() !== ''
            ? parsed.timestamp
            : typeof parsed.ts === 'string' && parsed.ts.trim() !== ''
              ? parsed.ts
              : new Date(0).toISOString()
        const legacyEventId = createEventId([
          'pre-tool-guard-legacy',
          timestamp,
          decision ?? '',
          typeof parsed.code === 'string' ? parsed.code : '',
          typeof parsed.toolName === 'string' ? parsed.toolName : typeof parsed.tool === 'string' ? parsed.tool : '',
          typeof parsed.skill === 'string' ? parsed.skill : '',
          typeof parsed.target === 'string' ? parsed.target : '',
          typeof parsed.session === 'string' ? parsed.session : '',
        ])
        const event = normalizeUnifiedEvent({
          schema: UNIFIED_EVENT_SCHEMA,
          eventId:
            typeof parsed.eventId === 'string' && parsed.eventId.trim() !== ''
              ? parsed.eventId
              : legacyEventId,
          sessionId:
            typeof parsed.sessionId === 'string'
              ? parsed.sessionId
              : typeof parsed.session === 'string'
                ? parsed.session
                : null,
          host: typeof parsed.host === 'string' && parsed.host.trim() !== '' ? parsed.host : 'unknown',
          projectId: typeof parsed.projectId === 'string' ? parsed.projectId : null,
          eventType:
            typeof parsed.eventType === 'string' && parsed.eventType.trim() !== ''
              ? parsed.eventType
              : 'guard.pre_tool_use',
          timestamp,
          source:
            typeof parsed.source === 'string' && parsed.source.trim() !== ''
              ? parsed.source
              : 'pre-tool-guard',
          eventTier:
            parsed.eventTier === undefined || parsed.eventTier === null
              ? 'normalized'
              : (parsed.eventTier as UnifiedEvent['eventTier']),
          evidence,
          outcome:
            parsed.outcome === undefined || parsed.outcome === null
              ? legacyOutcome
              : (parsed.outcome as UnifiedEvent['outcome']),
        })
        events.push(event)
      } catch {
        /* skip torn/foreign lines: readGuardEvents is best-effort */
      }
    }
    return events
  } catch {
    return []
  }
}
