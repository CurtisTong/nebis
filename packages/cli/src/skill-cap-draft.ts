/**
 * SPEC-41: offline least-privilege capability draft synthesis from SKILL.md
 * frontmatter, heuristic script scans and previously observed runtime evidence.
 *
 * Pure file reads, no network and no symlink following. A draft is never a
 * verification result: it is marked `draft: true` and `source: 'heuristic'` and
 * is written only when the caller explicitly asks for `--write`, and never over
 * an existing `skill-manifest.json`.
 */
import fs from 'node:fs'
import path from 'node:path'

import { parseSkillCapabilities, SKILL_CAPABILITY_SCHEMA } from './skill-capabilities.js'
import { analyzeSkillDependencies } from './skill-deps.js'
import { writeJsonAtomic } from './util.js'
import type { ExecutionMode } from './skill-capabilities.js'
import type { RuntimeEvent } from './runtime-evidence.js'

export const CAPABILITY_DRAFT_SCHEMA = 'nebis-skill-cap-draft/v1' as const

export type CapabilityDraftSource = 'frontmatter' | 'heuristic' | 'runtime-evidence'

export interface CapabilityDraftRationale {
  capability: string
  value: string
  source: CapabilityDraftSource
  file: string
  line?: number
  detail: string
}

export interface DraftCapabilitySet {
  fs: { read: string[]; write: string[] }
  net: { egress: string[] }
  exec: { mode: ExecutionMode; commands: string[] }
  secrets: { env: string[] }
  mcp: { servers: string[]; tools: string[] }
}

export interface SkillCapabilityDraft {
  schema: typeof CAPABILITY_DRAFT_SCHEMA
  skill: string
  draft: true
  source: 'heuristic'
  hasExistingManifest: boolean
  manifestPath: string
  capabilities: DraftCapabilitySet
  rationale: CapabilityDraftRationale[]
  warnings: string[]
  nextCommand: string
}

export interface DraftSkillCapabilitiesOptions {
  skillName?: string
  runtimeEvents?: readonly RuntimeEvent[]
}

export interface SkillCapabilityDraftManifest {
  schema: typeof SKILL_CAPABILITY_SCHEMA
  draft: true
  source: 'heuristic'
  capabilities: DraftCapabilitySet
}

export interface WriteSkillCapabilityDraftOptions {
  write?: boolean
}

export interface WriteSkillCapabilityDraftResult {
  ok: boolean
  dryRun: boolean
  written: boolean
  skipped: boolean
  reason?: string
  path: string
  manifest?: SkillCapabilityDraftManifest
}

const SCRIPT_EXTENSIONS = new Set(['.sh', '.js', '.mjs', '.py'])
const ENV_NOISE = new Set([
  'PATH', 'HOME', 'PWD', 'USER', 'TERM', 'NODE_ENV', 'CI',
  'TMP', 'TEMP', 'TMPDIR', 'LANG', 'LC_ALL', 'SHELL', 'OLDPWD',
  'LOGNAME', 'HOSTNAME', 'npm_package_name', 'npm_package_version',
])
const DANGEROUS_COMMANDS = new Set([
  'curl', 'wget', 'rm', 'sudo', 'eval', 'exec', 'chmod', 'chown',
  'mkfs', 'dd', 'nc', 'netcat', 'ssh', 'scp', 'kill', 'pkill',
  'shutdown', 'reboot', 'mv',
])
const NON_COMMAND_WORDS = new Set([
  'if', 'then', 'else', 'elif', 'fi', 'for', 'while', 'until', 'do', 'done',
  'case', 'esac', 'function', 'return', 'exit', 'true', 'false', 'in',
  'const', 'let', 'var', 'import', 'export', 'from', 'class', 'extends',
  'new', 'async', 'await', 'throw', 'try', 'catch', 'finally', 'switch',
  'break', 'continue', 'typeof', 'instanceof', 'void', 'delete', 'yield',
  'def', 'pass', 'raise', 'lambda', 'global', 'nonlocal', 'assert', 'del',
  'with', 'as', 'not', 'and', 'or', 'is', 'None', 'True', 'False',
])
const SENSITIVE_PATH_PATTERNS = [
  /(?:^|[/\\])\.ssh(?:[/\\]|$)/i,
  /(?:^|[/\\])\.aws(?:[/\\]|$)/i,
  /(?:^|[/\\])\.env(?:$|[./\\])/i,
  /(?:^|[/\\])\.gnupg(?:[/\\]|$)/i,
  /(?:^|[/\\])\.kube(?:[/\\]|$)/i,
  /(?:^|[/\\])id_rsa(?:$|[./\\])/i,
  /(?:^|[/\\])credentials(?:$|[./\\])/i,
]
const WILDCARD_VALUES = new Set(['*', '**', '0.0.0.0/0', '::/0'])

function lstatSafe(file: string): fs.Stats | null {
  try {
    return fs.lstatSync(file)
  } catch {
    return null
  }
}

function isRegularFile(file: string): boolean {
  const stat = lstatSafe(file)
  return Boolean(stat && stat.isFile() && !stat.isSymbolicLink())
}

function readRegularText(file: string, maxBytes = 512 * 1024): string | null {
  const stat = lstatSafe(file)
  if (!stat || !stat.isFile() || stat.isSymbolicLink()) return null
  if (stat.size > maxBytes) return null
  try {
    return fs.readFileSync(file, 'utf8')
  } catch {
    return null
  }
}

function uniqueSorted(values: readonly string[]): string[] {
  return [...new Set(values.map((value) => value.trim()).filter(Boolean))].sort()
}

function isSensitivePath(value: string): boolean {
  const normalized = value.trim().replace(/\\/g, '/')
  if (!normalized) return false
  return SENSITIVE_PATH_PATTERNS.some((pattern) => pattern.test(normalized))
}

function hostFromTarget(value: string): string | null {
  const trimmed = value.trim()
  if (!trimmed || trimmed.includes('*')) return null
  try {
    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed)) {
      return new URL(trimmed).hostname.toLowerCase() || null
    }
    const authority = trimmed.split(/[/?#]/, 1)[0].replace(/^[^@]*@/, '')
    if (!authority) return null
    if (authority.startsWith('[')) {
      const end = authority.indexOf(']')
      return end > 1 ? authority.slice(1, end).toLowerCase() : null
    }
    const colon = authority.lastIndexOf(':')
    const host = colon > 0 && /^\d+$/.test(authority.slice(colon + 1)) ? authority.slice(0, colon) : authority
    return host.toLowerCase().replace(/\.$/, '') || null
  } catch {
    return null
  }
}

function frontmatterName(text: string): string | null {
  const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(text)
  if (!match) return null
  const name = /^name:\s*["']?([^"'\r\n#]+)["']?\s*$/m.exec(match[1])
  return name ? name[1].trim() || null : null
}

function findLine(text: string, needle: string): number | undefined {
  if (!needle) return undefined
  const lines = text.split(/\r?\n/)
  const index = lines.findIndex((line) => line.includes(needle))
  return index >= 0 ? index + 1 : undefined
}

function frontmatterKeyLine(text: string, keys: readonly string[]): number | undefined {
  const lines = text.split(/\r?\n/)
  for (let i = 0; i < lines.length; i += 1) {
    if (i > 0 && /^---\s*$/.test(lines[i]) && i < 2) continue
    if (keys.some((key) => new RegExp(`^\\s*${key}\\s*:`).test(lines[i]) || lines[i].includes(key))) return i + 1
  }
  return undefined
}

interface ScriptFile {
  rel: string
  full: string
  text: string
  lines: string[]
}

function collectScriptFiles(skillDir: string): ScriptFile[] {
  const scriptsRoot = path.join(skillDir, 'scripts')
  const rootStat = lstatSafe(scriptsRoot)
  if (!rootStat || rootStat.isSymbolicLink() || !rootStat.isDirectory()) return []
  const files: ScriptFile[] = []
  const walk = (dir: string, rel: string, depth: number) => {
    if (depth > 6 || files.length > 200) return
    let entries: fs.Dirent[]
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    entries.sort((a, b) => a.name.localeCompare(b.name))
    for (const entry of entries) {
      if (entry.name === '.' || entry.name === '..') continue
      const full = path.join(dir, entry.name)
      const relPath = rel ? `${rel}/${entry.name}` : entry.name
      const stat = lstatSafe(full)
      if (!stat || stat.isSymbolicLink()) continue
      if (stat.isDirectory()) {
        walk(full, relPath, depth + 1)
      } else if (stat.isFile() && SCRIPT_EXTENSIONS.has(path.posix.extname(entry.name).toLowerCase())) {
        const text = readRegularText(full)
        if (text === null) continue
        files.push({ rel: `scripts/${relPath}`, full, text, lines: text.split(/\r?\n/) })
      }
    }
  }
  walk(scriptsRoot, '', 0)
  return files.sort((a, b) => a.rel.localeCompare(b.rel))
}

function extractEnvNames(line: string): string[] {
  const names = new Set<string>()
  const patterns = [
    /process\.env\.([A-Za-z_][A-Za-z0-9_]*)/g,
    /process\.env\[\s*['"]([A-Za-z_][A-Za-z0-9_]*)['"]\s*\]/g,
    /os\.environ(?:\.get)?\(\s*['"]([A-Za-z_][A-Za-z0-9_]*)['"]/g,
    /os\.environ\[\s*['"]([A-Za-z_][A-Za-z0-9_]*)['"]\s*\]/g,
    /\$\{([A-Z_][A-Z0-9_]*)\}/g,
    /\$([A-Z_][A-Z0-9_]*)\b/g,
  ]
  for (const pattern of patterns) {
    pattern.lastIndex = 0
    for (const match of line.matchAll(pattern)) {
      const name = match[1]
      if (!name) continue
      if (ENV_NOISE.has(name)) continue
      names.add(name)
    }
  }
  return [...names]
}

function extractCommands(line: string): string[] {
  const commands: string[] = []
  const pattern = /(?:^\s*|[;&|(`]\s*|\$\(\s*)(?:[A-Za-z_][A-Za-z0-9_]*=(?:"[^"]*"|'[^']*'|\S+)\s+)*([A-Za-z0-9_./-]+)/g
  for (const match of line.matchAll(pattern)) {
    const raw = match[1]
    if (!raw || raw.startsWith('-') || raw.startsWith('$')) continue
    const base = path.posix.basename(raw.replace(/\\/g, '/')).replace(/\.(?:sh|js|mjs|py)$/i, '')
    if (!base || base === '.' || base === '..') continue
    if (base === raw && raw.includes('.')) {
      // A bare filename is not a command basename; keep executable names only.
      if (!/^[A-Za-z][A-Za-z0-9_-]*$/.test(base)) continue
    }
    if (NON_COMMAND_WORDS.has(base) || NON_COMMAND_WORDS.has(raw)) continue
    if (DANGEROUS_COMMANDS.has(base.toLowerCase())) continue
    if (!/^[A-Za-z][A-Za-z0-9_-]*$/.test(base)) continue
    commands.push(base)
  }
  return commands
}

interface McpTarget {
  server?: string
  tool?: string
}

function splitMcpTarget(target: string): McpTarget {
  const text = target.trim()
  if (!text) return {}
  if (text.startsWith('mcp__')) {
    const parts = text.split('__').filter(Boolean)
    if (parts.length >= 3) return { server: parts[1], tool: parts.slice(2).join('__') }
    if (parts.length === 2) return { tool: parts[1] }
  }
  if (text.includes('::')) {
    const index = text.indexOf('::')
    const server = text.slice(0, index).trim()
    const tool = text.slice(index + 2).trim()
    return { ...(server ? { server } : {}), ...(tool ? { tool } : {}) }
  }
  for (const separator of [':', '/']) {
    if (text.includes(separator)) {
      const index = text.indexOf(separator)
      const server = text.slice(0, index).trim()
      const tool = text.slice(index + 1).trim()
      return { ...(server ? { server } : {}), ...(tool ? { tool } : {}) }
    }
  }
  return { tool: text }
}

function createAccumulator() {
  const capabilities: DraftCapabilitySet = {
    fs: { read: [], write: [] },
    net: { egress: [] },
    exec: { mode: 'none', commands: [] },
    secrets: { env: [] },
    mcp: { servers: [], tools: [] },
  }
  const rationale: CapabilityDraftRationale[] = []
  const warnings: string[] = []
  const rationaleKeys = new Set<string>()
  const warningKeys = new Set<string>()

  const addRationale = (item: CapabilityDraftRationale) => {
    const key = `${item.capability}|${item.value}|${item.source}|${item.file}|${item.line ?? ''}|${item.detail}`
    if (rationaleKeys.has(key)) return
    rationaleKeys.add(key)
    rationale.push(item)
  }
  const addWarning = (message: string) => {
    if (warningKeys.has(message)) return
    warningKeys.add(message)
    warnings.push(message)
  }
  const addValue = (
    capability: string,
    value: string,
    source: CapabilityDraftSource,
    file: string,
    detail: string,
    line?: number,
  ) => {
    const trimmed = value.trim()
    if (!trimmed) return
    if (WILDCARD_VALUES.has(trimmed) || ((capability === 'net.egress' || capability === 'secrets.env') && trimmed.includes('*'))) {
      addWarning(`ignored wildcard capability ${capability} from ${file}${line ? `:${line}` : ''}`)
      return
    }
    switch (capability) {
      case 'fs.read': capabilities.fs.read.push(trimmed); break
      case 'fs.write': capabilities.fs.write.push(trimmed); break
      case 'net.egress': capabilities.net.egress.push(trimmed); break
      case 'exec.commands': capabilities.exec.commands.push(trimmed); break
      case 'secrets.env': capabilities.secrets.env.push(trimmed); break
      case 'mcp.servers': capabilities.mcp.servers.push(trimmed); break
      case 'mcp.tools': capabilities.mcp.tools.push(trimmed); break
      default: return
    }
    addRationale({
      capability,
      value: trimmed,
      source,
      file,
      ...(line ? { line } : {}),
      detail,
    })
  }
  return { capabilities, rationale, warnings, addRationale, addWarning, addValue }
}

function normalizeCapabilities(capabilities: DraftCapabilitySet): DraftCapabilitySet {
  return {
    fs: {
      read: uniqueSorted(capabilities.fs.read),
      write: uniqueSorted(capabilities.fs.write),
    },
    net: { egress: uniqueSorted(capabilities.net.egress) },
    exec: {
      mode: capabilities.exec.mode === 'shell' || capabilities.exec.mode === 'workspace'
        ? capabilities.exec.mode
        : 'none',
      commands: uniqueSorted(capabilities.exec.commands),
    },
    secrets: { env: uniqueSorted(capabilities.secrets.env) },
    mcp: {
      servers: uniqueSorted(capabilities.mcp.servers),
      tools: uniqueSorted(capabilities.mcp.tools),
    },
  }
}

/**
 * Synthesize a least-privilege `nebis-skill-cap/v1` draft for one skill
 * directory. Deterministic, offline and read-only.
 */
export function draftSkillCapabilities(
  skillDir: string,
  opts: DraftSkillCapabilitiesOptions = {},
): SkillCapabilityDraft {
  const dir = path.resolve(skillDir)
  const skillFile = path.join(dir, 'SKILL.md')
  const skillText = readRegularText(skillFile) ?? ''
  const manifestPath = path.join(dir, 'skill-manifest.json')
  const hasExistingManifest = lstatSafe(manifestPath) !== null
  const skill = (opts.skillName ?? frontmatterName(skillText) ?? path.basename(dir)).trim() || path.basename(dir)
  const acc = createAccumulator()
  const { capabilities, addRationale, addWarning, addValue } = acc

  // 1. Existing SKILL.md frontmatter, parsed by the shared capability parser.
  const parsed = parseSkillCapabilities(path.join(dir, '__frontmatter_only__'), skillText)
  const frontmatterSource = 'frontmatter' as const
  const fmLineFor = (needle: string, keys: readonly string[]) =>
    findLine(skillText, needle) ?? frontmatterKeyLine(skillText, keys)
  for (const value of parsed.fs.read) {
    addValue('fs.read', value, frontmatterSource, 'SKILL.md', 'declared in SKILL.md frontmatter', fmLineFor(value, ['allowed-tools', 'capabilities']))
  }
  for (const value of parsed.fs.write) {
    addValue('fs.write', value, frontmatterSource, 'SKILL.md', 'declared write hint in SKILL.md frontmatter', fmLineFor(value, ['allowed-tools', 'capabilities']))
  }
  for (const value of parsed.net.egress) {
    addValue('net.egress', value, frontmatterSource, 'SKILL.md', 'declared network egress in SKILL.md frontmatter', fmLineFor(value, ['allowed-tools', 'capabilities']))
  }
  for (const value of parsed.exec.commands) {
    addValue('exec.commands', value, frontmatterSource, 'SKILL.md', 'declared command in SKILL.md frontmatter', fmLineFor(value, ['allowed-tools', 'capabilities']))
  }
  for (const value of parsed.secrets.env) {
    addValue('secrets.env', value, frontmatterSource, 'SKILL.md', 'declared secret env in SKILL.md frontmatter', fmLineFor(value, ['allowed-tools', 'capabilities']))
  }
  for (const value of parsed.mcp.servers) {
    addValue('mcp.servers', value, frontmatterSource, 'SKILL.md', 'declared MCP server in SKILL.md frontmatter', fmLineFor(value, ['mcp-servers', 'mcpServers', 'allowed-tools', 'capabilities']))
  }
  for (const value of parsed.mcp.tools) {
    addValue('mcp.tools', value, frontmatterSource, 'SKILL.md', 'declared MCP tool in SKILL.md frontmatter', fmLineFor(value, ['allowed-tools', 'capabilities']))
  }
  if (parsed.exec.mode !== 'none') {
    capabilities.exec.mode = parsed.exec.mode
    addRationale({
      capability: 'exec.mode',
      value: parsed.exec.mode,
      source: frontmatterSource,
      file: 'SKILL.md',
      ...(frontmatterKeyLine(skillText, ['allowed-tools', 'capabilities']) !== undefined
        ? { line: frontmatterKeyLine(skillText, ['allowed-tools', 'capabilities']) }
        : {}),
      detail: 'execution mode declared in SKILL.md frontmatter',
    })
  }

  // 2. Deterministic + heuristic scan: URLs, remote pipes, scripts, env vars.
  const analysis = analyzeSkillDependencies(dir, { skillName: skill })
  for (const finding of analysis.heuristic) {
    if (finding.kind === 'remote-pipe-exec') {
      addWarning(
        `remote-pipe-exec detected in ${finding.file}:${finding.line}; it is never added to allowed commands`,
      )
      continue
    }
    if (finding.kind === 'external-url') {
      let host: string | null = null
      try {
        host = new URL(finding.value).hostname.toLowerCase()
      } catch {
        host = null
      }
      if (host && host !== '*' && !host.includes('*')) {
        addValue('net.egress', host, 'heuristic', finding.file, `external URL host extracted from ${finding.value}`, finding.line)
      }
      continue
    }
  }

  const scripts = collectScriptFiles(dir)
  if (scripts.length > 0) {
    if (capabilities.exec.mode === 'none') {
      capabilities.exec.mode = 'workspace'
    }
    const firstScript = scripts[0]
    addRationale({
      capability: 'exec.mode',
      value: capabilities.exec.mode === 'shell' ? 'shell' : 'workspace',
      source: 'heuristic',
      file: firstScript.rel,
      line: 1,
      detail: `script file(s) present (${scripts.map((file) => file.rel).join(', ')}); workspace execution hint`,
    })
  }

  const scanFiles: Array<{ rel: string; lines: string[] }> = []
  if (skillText) scanFiles.push({ rel: 'SKILL.md', lines: skillText.split(/\r?\n/) })
  for (const script of scripts) scanFiles.push({ rel: script.rel, lines: script.lines })

  const urlHostsSeen = new Set<string>(capabilities.net.egress.map((value) => value.toLowerCase()))
  for (const file of scanFiles) {
    const isScript = file.rel !== 'SKILL.md'
    for (let i = 0; i < file.lines.length; i += 1) {
      const line = file.lines[i]
      if (!line) continue
      const lineNumber = i + 1
      for (const match of line.matchAll(/https?:\/\/[^\s"'`<>()[\]{}]+/g)) {
        const url = match[0].replace(/[.,;:!?)]+$/g, '')
        try {
          const host = new URL(url).hostname.toLowerCase()
          if (!host || host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '[::1]') continue
          if (urlHostsSeen.has(host)) continue
          urlHostsSeen.add(host)
          addValue('net.egress', host, 'heuristic', file.rel, `external URL host extracted from ${url}`, lineNumber)
        } catch {
          /* ignore malformed URLs */
        }
      }
      for (const name of extractEnvNames(line)) {
        addValue(
          'secrets.env',
          name,
          'heuristic',
          file.rel,
          `environment variable reference in ${file.rel}`,
          lineNumber,
        )
      }
      if (!isScript) continue
      for (const command of extractCommands(line)) {
        addValue(
          'exec.commands',
          command,
          'heuristic',
          file.rel,
          `command basename referenced by script ${file.rel}`,
          lineNumber,
        )
      }
    }
  }

  // 3. Optional runtime evidence: observed, non-sensitive targets only.
  for (const event of opts.runtimeEvents ?? []) {
    if (!event || typeof event !== 'object') continue
    if (event.skill && event.skill !== skill) continue
    const target = typeof event.target === 'string' ? event.target.trim() : ''
    if (!target) continue
    if (event.kind === 'fs_read' || event.kind === 'fs_write') {
      const capability = event.kind === 'fs_read' ? 'fs.read' : 'fs.write'
      if (isSensitivePath(target)) {
        addWarning(`ignored sensitive runtime path for ${capability}`)
        continue
      }
      addValue(
        capability,
        target,
        'runtime-evidence',
        'runtime-evidence',
        `observed ${event.kind} target${event.source ? ` from ${event.source}` : ''}`,
      )
      continue
    }
    if (event.kind === 'net_egress') {
      const host = hostFromTarget(target)
      if (!host) {
        addWarning('ignored wildcard or invalid runtime egress target')
        continue
      }
      addValue(
        'net.egress',
        host,
        'runtime-evidence',
        'runtime-evidence',
        `observed net_egress target${event.source ? ` from ${event.source}` : ''}`,
      )
      continue
    }
    if (event.kind === 'mcp_tool_authorized') {
      const { server, tool } = splitMcpTarget(target)
      if (server) {
        addValue('mcp.servers', server, 'runtime-evidence', 'runtime-evidence', `observed mcp_tool_authorized target ${target}`)
      }
      if (tool) {
        addValue('mcp.tools', tool, 'runtime-evidence', 'runtime-evidence', `observed mcp_tool_authorized target ${target}`)
      }
    }
  }

  // Default least privilege: read-only workspace access when nothing narrower
  // was declared or observed. Writes stay empty unless a write hint exists.
  if (capabilities.fs.read.length === 0) {
    capabilities.fs.read.push('workspace')
    addRationale({
      capability: 'fs.read',
      value: 'workspace',
      source: 'heuristic',
      file: 'SKILL.md',
      detail: 'default minimal workspace read scope (no narrower target found)',
    })
  }

  const normalized = normalizeCapabilities(capabilities)
  return {
    schema: CAPABILITY_DRAFT_SCHEMA,
    skill,
    draft: true,
    source: 'heuristic',
    hasExistingManifest,
    manifestPath,
    capabilities: normalized,
    rationale: acc.rationale.filter((item) => {
      if (item.capability === 'fs.read' && !normalized.fs.read.includes(item.value)) return false
      if (item.capability === 'fs.write' && !normalized.fs.write.includes(item.value)) return false
      if (item.capability === 'net.egress' && !normalized.net.egress.includes(item.value)) return false
      if (item.capability === 'exec.commands' && !normalized.exec.commands.includes(item.value)) return false
      if (item.capability === 'secrets.env' && !normalized.secrets.env.includes(item.value)) return false
      if (item.capability === 'mcp.servers' && !normalized.mcp.servers.includes(item.value)) return false
      if (item.capability === 'mcp.tools' && !normalized.mcp.tools.includes(item.value)) return false
      if (item.capability === 'exec.mode' && item.value !== normalized.exec.mode) return false
      return true
    }),
    warnings: acc.warnings,
    nextCommand: `nebis skills pin ${skill} --write`,
  }
}

/**
 * Preview or write the draft to `<skillDir>/skill-manifest.json`.
 * Refuses to overwrite an existing manifest, including a symlink.
 */
export function writeSkillCapabilityDraft(
  skillDir: string,
  draft: SkillCapabilityDraft,
  { write = false }: WriteSkillCapabilityDraftOptions = {},
): WriteSkillCapabilityDraftResult {
  const dir = path.resolve(skillDir)
  const manifestPath = path.join(dir, 'skill-manifest.json')
  const payload: SkillCapabilityDraftManifest = {
    schema: SKILL_CAPABILITY_SCHEMA,
    draft: true,
    source: 'heuristic',
    capabilities: normalizeCapabilities(draft.capabilities),
  }
  if (!write) {
    return {
      ok: true,
      dryRun: true,
      written: false,
      skipped: false,
      path: manifestPath,
      manifest: payload,
    }
  }
  if (lstatSafe(manifestPath) !== null) {
    return {
      ok: false,
      dryRun: false,
      written: false,
      skipped: true,
      reason: 'manifest-exists',
      path: manifestPath,
    }
  }
  writeJsonAtomic(manifestPath, payload)
  return {
    ok: true,
    dryRun: false,
    written: true,
    skipped: false,
    path: manifestPath,
    manifest: payload,
  }
}
