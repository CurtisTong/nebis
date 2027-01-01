/**
 * SPEC-30: host-agnostic skill capability manifest (`nebis-skill-cap/v1`) and
 * preset-based evaluation. Pure file reads, no network, no host assumptions.
 */
import fs from 'node:fs'
import path from 'node:path'

import { getPresetDefinition, normalizeSecurityPreset, DEFAULT_SECURITY_PRESET } from './policy-presets.js'
import { canonicalJson } from './skill-deps.js'
import type { SecurityPreset } from './policy-presets.js'
import { sha256Bytes } from './util.js'

export const SKILL_CAPABILITY_SCHEMA = 'nebis-skill-cap/v1'
export const SKILL_CAPABILITY_DIGEST_PREFIX = 'nebis-skill-cap/v1\n'

export type ExecutionMode = 'none' | 'workspace' | 'shell'

export interface SkillCapabilityManifest {
  schema: 'nebis-skill-cap/v1'
  declared: boolean
  source: 'manifest' | 'frontmatter' | 'none'
  fs: { read: string[]; write: string[] }
  net: { egress: string[] }
  exec: { mode: ExecutionMode; commands: string[] }
  secrets: { env: string[] }
  mcp: { servers: string[]; tools: string[] }
}

export interface SkillCapabilityProblem {
  code: string
  file: string
  detail: string
  [key: string]: unknown
}

export interface EffectiveCapabilityBaseline {
  fs: { read: string[]; write: string[] }
  net: { egress: string[] }
  exec: { mode: ExecutionMode; commands: string[] }
  secrets: { env: string[] }
  mcp: { servers: string[]; tools: string[] }
}

export interface ParsedSkillCapabilities extends SkillCapabilityManifest {
  manifest: SkillCapabilityManifest
  capabilityDigest: string
  digest: string
}

export interface EvaluateSkillCapabilitiesOptions {
  preset?: SecurityPreset | string
  policy?: {
    preset?: unknown
    capabilityDefault?: unknown
  } | null
}

export interface SkillCapabilityEvaluation {
  status: 'allowed' | 'restricted-baseline' | 'warn' | 'denied'
  manifest: SkillCapabilityManifest
  capabilityDigest: string
  effectiveBaseline: EffectiveCapabilityBaseline
  reasons: SkillCapabilityProblem[]
}

function plainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function isRegularFile(file: string): boolean {
  try {
    const stat = fs.lstatSync(file)
    return stat.isFile() && !stat.isSymbolicLink()
  } catch {
    return false
  }
}

function readManifest(skillDir: string): Record<string, unknown> | null {
  const file = path.join(skillDir, 'skill-manifest.json')
  if (!isRegularFile(file)) return null
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'))
    return plainObject(parsed) ? parsed : null
  } catch {
    return null
  }
}

function stripQuotes(value: string): string {
  const trimmed = value.trim()
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'") && trimmed.length >= 2)
  ) {
    return trimmed.slice(1, -1)
  }
  return trimmed
}

function splitInlineList(raw: string): string[] {
  const items: string[] = []
  let current = ''
  let quote: string | null = null
  let depth = 0
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i]
    if (quote) {
      if (ch === quote) quote = null
      else current += ch
      continue
    }
    if (ch === '"' || ch === "'") {
      quote = ch
      continue
    }
    if (ch === '[' || ch === '{') depth += 1
    if (ch === ']' || ch === '}') depth -= 1
    if ((ch === ',' || ch === '，') && depth === 0) {
      if (current.trim()) items.push(current.trim())
      current = ''
      continue
    }
    current += ch
  }
  if (current.trim()) items.push(current.trim())
  return items
}

function parseScalar(raw: string): unknown {
  const trimmed = raw.trim()
  if (!trimmed) return ''
  if (trimmed.startsWith('[') && trimmed.endsWith(']')) {
    return splitInlineList(trimmed.slice(1, -1)).map((item) => stripQuotes(item))
  }
  if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
    try {
      const parsed = JSON.parse(trimmed)
      if (plainObject(parsed)) return parsed
    } catch {
      /* fall through to a plain string */
    }
    const obj: Record<string, unknown> = {}
    for (const part of splitInlineList(trimmed.slice(1, -1))) {
      const sep = part.indexOf(':')
      if (sep <= 0) continue
      const key = stripQuotes(part.slice(0, sep))
      const value = part.slice(sep + 1).trim()
      obj[key] = value.startsWith('[') && value.endsWith(']')
        ? splitInlineList(value.slice(1, -1)).map((item) => stripQuotes(item))
        : stripQuotes(value)
    }
    return obj
  }
  if (trimmed === 'true') return true
  if (trimmed === 'false') return false
  if (trimmed === 'null' || trimmed === '~') return null
  return stripQuotes(trimmed)
}

/** Parse the small YAML subset used by SKILL.md frontmatter (maps, sequences, inline arrays). */
function parseFrontmatterObject(text: string): Record<string, unknown> {
  const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(text)
  if (!match) return {}
  const rawLines = match[1].split(/\r?\n/)
  const lines: { indent: number; content: string }[] = []
  for (const raw of rawLines) {
    if (!raw.trim() || raw.trim().startsWith('#')) continue
    const indent = raw.match(/^ */)![0].length
    lines.push({ indent, content: raw.slice(indent).trimEnd() })
  }
  let index = 0
  const parseBlock = (minIndent: number): unknown => {
    if (index >= lines.length) return null
    const first = lines[index]
    if (first.indent < minIndent) return null
    if (first.content.startsWith('- ')) {
      const arr: unknown[] = []
      const indent = first.indent
      while (index < lines.length) {
        const line = lines[index]
        if (line.indent !== indent || !line.content.startsWith('- ')) break
        const rest = line.content.slice(2).trim()
        index += 1
        if (rest === '') {
          arr.push(index < lines.length && lines[index].indent > indent ? parseBlock(lines[index].indent) : null)
        } else if (rest.includes(': ') && !rest.startsWith('http')) {
          const obj: Record<string, unknown> = {}
          const sep = rest.indexOf(':')
          obj[rest.slice(0, sep).trim()] = parseScalar(rest.slice(sep + 1))
          arr.push(obj)
        } else {
          arr.push(parseScalar(rest))
        }
      }
      return arr
    }
    const obj: Record<string, unknown> = {}
    const indent = first.indent
    while (index < lines.length) {
      const line = lines[index]
      if (line.indent !== indent) break
      const pair = /^([A-Za-z0-9_-]+):(?:\s*(.*))?$/.exec(line.content)
      if (!pair) {
        index += 1
        continue
      }
      const key = pair[1]
      const raw = (pair[2] ?? '').trim()
      index += 1
      if (raw === '') {
        if (index < lines.length && lines[index].indent > indent) {
          obj[key] = parseBlock(lines[index].indent)
        } else {
          obj[key] = null
        }
      } else if (raw === '|' || raw === '>') {
        const block: string[] = []
        while (index < lines.length && lines[index].indent > indent) {
          block.push(lines[index].content)
          index += 1
        }
        obj[key] = block.join(raw === '>' ? ' ' : '\n')
      } else {
        obj[key] = parseScalar(raw)
      }
    }
    return obj
  }
  const parsed = parseBlock(0)
  return plainObject(parsed) ? parsed : {}
}

function toStringList(value: unknown): string[] {
  if (typeof value === 'string') {
    const trimmed = value.trim()
    if (!trimmed) return []
    if (trimmed.startsWith('[') && trimmed.endsWith(']')) {
      return splitInlineList(trimmed.slice(1, -1)).map((item) => stripQuotes(item)).filter(Boolean)
    }
    if (trimmed.includes(',')) return splitInlineList(trimmed).map((item) => stripQuotes(item)).filter(Boolean)
    return [stripQuotes(trimmed)]
  }
  if (Array.isArray(value)) {
    return value
      .flatMap((item) => {
        if (typeof item === 'string') return [stripQuotes(item)]
        if (typeof item === 'number') return [String(item)]
        if (plainObject(item)) {
          if (typeof item.name === 'string') return [item.name]
          if (typeof item.server === 'string') return [item.server]
        }
        return []
      })
      .map((item) => item.trim())
      .filter(Boolean)
  }
  if (plainObject(value)) return Object.keys(value).map((key) => key.trim()).filter(Boolean)
  return []
}

function uniqueSorted(values: readonly string[]): string[] {
  return [...new Set(values.map((value) => value.trim()).filter(Boolean))].sort()
}

function normalizeExecMode(value: unknown, commands: string[]): ExecutionMode {
  if (typeof value === 'string') {
    const mode = value.trim().toLowerCase()
    if (mode === 'none' || mode === 'workspace' || mode === 'shell') return mode
  }
  if (commands.length > 0) return 'workspace'
  return 'none'
}

function emptyCapabilityShape() {
  return {
    fs: { read: [] as string[], write: [] as string[] },
    net: { egress: [] as string[] },
    exec: { mode: 'none' as ExecutionMode, commands: [] as string[] },
    secrets: { env: [] as string[] },
    mcp: { servers: [] as string[], tools: [] as string[] },
  }
}

type CapabilityShape = ReturnType<typeof emptyCapabilityShape>

function mergeCapabilityShape(target: CapabilityShape, raw: unknown): boolean {
  if (!plainObject(raw)) return false
  let touched = false
  if (raw.fs !== undefined) {
    touched = true
    if (plainObject(raw.fs)) {
      target.fs.read.push(...toStringList(raw.fs.read ?? raw.fs.reads))
      target.fs.write.push(...toStringList(raw.fs.write ?? raw.fs.writes))
    } else {
      target.fs.read.push(...toStringList(raw.fs))
    }
  }
  if (raw.fsRead !== undefined || raw.fsWrite !== undefined) {
    touched = true
    target.fs.read.push(...toStringList(raw.fsRead))
    target.fs.write.push(...toStringList(raw.fsWrite))
  }
  if (raw.net !== undefined) {
    touched = true
    if (plainObject(raw.net)) {
      target.net.egress.push(...toStringList(raw.net.egress ?? raw.net.allow ?? raw.net.hosts))
    } else {
      target.net.egress.push(...toStringList(raw.net))
    }
  }
  if (raw.network !== undefined) {
    touched = true
    const net = raw.network
    if (plainObject(net)) target.net.egress.push(...toStringList(net.egress ?? net.allow))
    else target.net.egress.push(...toStringList(net))
  }
  if (raw.exec !== undefined) {
    touched = true
    if (plainObject(raw.exec)) {
      const commands = toStringList(raw.exec.commands ?? raw.exec.cmd ?? raw.exec.allowed)
      target.exec.commands.push(...commands)
      const mode = normalizeExecMode(raw.exec.mode, target.exec.commands)
      if (mode !== 'none' || target.exec.mode === 'none') target.exec.mode = mode
    } else if (typeof raw.exec === 'string') {
      const mode = normalizeExecMode(raw.exec, target.exec.commands)
      if (mode !== 'none' || target.exec.mode === 'none') target.exec.mode = mode
    }
  }
  if (raw.secrets !== undefined) {
    touched = true
    if (plainObject(raw.secrets)) {
      target.secrets.env.push(...toStringList(raw.secrets.env ?? raw.secrets.envs))
    } else {
      target.secrets.env.push(...toStringList(raw.secrets))
    }
  }
  if (raw.mcp !== undefined) {
    touched = true
    if (plainObject(raw.mcp)) {
      target.mcp.servers.push(...toStringList(raw.mcp.servers))
      target.mcp.tools.push(...toStringList(raw.mcp.tools))
    } else {
      target.mcp.servers.push(...toStringList(raw.mcp))
    }
  }
  return touched
}

function applyAllowedTools(target: CapabilityShape, raw: unknown): boolean {
  const tokens = toStringList(raw).flatMap((entry) => splitInlineList(entry))
  if (tokens.length === 0) return false
  for (const tokenRaw of tokens) {
    const token = stripQuotes(tokenRaw).trim()
    if (!token) continue
    const match = /^([A-Za-z0-9_-]+)(?:\((.*)\))?$/.exec(token)
    const rawTool = match ? match[1] : token
    const tool = rawTool.toLowerCase()
    const arg = match?.[2]?.trim() ?? ''
    if (tool.startsWith('mcp__')) {
      const parts = rawTool.split('__')
      if (parts[1]) target.mcp.servers.push(parts[1])
      if (parts[2]) target.mcp.tools.push(parts[2])
      continue
    }
    if (['read', 'view', 'glob', 'grep', 'ls', 'find', 'cat'].includes(tool)) {
      target.fs.read.push(arg || 'workspace')
    } else if (['write', 'edit', 'notebookedit', 'create', 'delete'].includes(tool)) {
      target.fs.write.push(arg || 'workspace')
    } else if (['bash', 'shell', 'terminal', 'exec', 'run'].includes(tool)) {
      target.exec.mode = 'shell'
      if (arg) target.exec.commands.push(arg)
    } else if (['webfetch', 'websearch', 'fetch', 'http', 'get'].includes(tool)) {
      target.net.egress.push(arg || '*')
    } else if (['env', 'secret', 'secrets'].includes(tool)) {
      if (arg) target.secrets.env.push(arg)
    } else if (tool === 'skill') {
      // Host skill-loading permission, not a filesystem/network capability.
    } else {
      // Unknown host tool names are kept as a generic exec clue without wildcard.
      if (target.exec.mode === 'none') target.exec.mode = 'workspace'
    }
  }
  return true
}

function cleanManifest(manifest: SkillCapabilityManifest): SkillCapabilityManifest {
  return {
    schema: SKILL_CAPABILITY_SCHEMA,
    declared: Boolean(manifest.declared),
    source: manifest.source === 'manifest' || manifest.source === 'frontmatter' ? manifest.source : 'none',
    fs: {
      read: uniqueSorted(manifest.fs?.read ?? []),
      write: uniqueSorted(manifest.fs?.write ?? []),
    },
    net: { egress: uniqueSorted(manifest.net?.egress ?? []) },
    exec: {
      mode: manifest.exec?.mode === 'workspace' || manifest.exec?.mode === 'shell' ? manifest.exec.mode : 'none',
      commands: uniqueSorted(manifest.exec?.commands ?? []),
    },
    secrets: { env: uniqueSorted(manifest.secrets?.env ?? []) },
    mcp: {
      servers: uniqueSorted(manifest.mcp?.servers ?? []),
      tools: uniqueSorted(manifest.mcp?.tools ?? []),
    },
  }
}

export function computeCapabilityDigest(manifest: SkillCapabilityManifest): string {
  return `sha256:${sha256Bytes(
    Buffer.from(SKILL_CAPABILITY_DIGEST_PREFIX + canonicalJson(cleanManifest(manifest)), 'utf8'),
  )}`
}

/**
 * Parse a skill's capability declaration from `skill-manifest.json` and/or
 * `SKILL.md` frontmatter. Returns the normalized manifest and its digest.
 */
export function parseSkillCapabilities(skillDir: string, skillMdText?: string | null): ParsedSkillCapabilities {
  const manifestRaw = readManifest(skillDir)
  let text = typeof skillMdText === 'string' ? skillMdText : ''
  if (!text) {
    const file = path.join(skillDir, 'SKILL.md')
    if (isRegularFile(file)) {
      try {
        text = fs.readFileSync(file, 'utf8')
      } catch {
        text = ''
      }
    }
  }
  const frontmatter = parseFrontmatterObject(text)
  const shape = emptyCapabilityShape()
  let frontmatterDeclared = false
  if (Object.prototype.hasOwnProperty.call(frontmatter, 'capabilities')) {
    frontmatterDeclared = mergeCapabilityShape(shape, frontmatter.capabilities) || true
  }
  if (Object.prototype.hasOwnProperty.call(frontmatter, 'allowed-tools')) {
    if (applyAllowedTools(shape, frontmatter['allowed-tools'])) frontmatterDeclared = true
  }
  if (Object.prototype.hasOwnProperty.call(frontmatter, 'mcp-servers')) {
    shape.mcp.servers.push(...toStringList(frontmatter['mcp-servers']))
    frontmatterDeclared = true
  }
  if (Object.prototype.hasOwnProperty.call(frontmatter, 'mcpServers')) {
    shape.mcp.servers.push(...toStringList(frontmatter.mcpServers))
    frontmatterDeclared = true
  }

  let manifestDeclared = false
  if (manifestRaw && Object.prototype.hasOwnProperty.call(manifestRaw, 'capabilities')) {
    manifestDeclared = mergeCapabilityShape(shape, manifestRaw.capabilities) || true
  }
  const declared = manifestDeclared || frontmatterDeclared
  const source: SkillCapabilityManifest['source'] = manifestDeclared
    ? 'manifest'
    : frontmatterDeclared
      ? 'frontmatter'
      : 'none'
  const manifest = cleanManifest({
    schema: SKILL_CAPABILITY_SCHEMA,
    declared,
    source,
    fs: shape.fs,
    net: shape.net,
    exec: shape.exec,
    secrets: shape.secrets,
    mcp: shape.mcp,
  })
  const capabilityDigest = computeCapabilityDigest(manifest)
  const parsed: ParsedSkillCapabilities = {
    ...manifest,
    manifest,
    capabilityDigest,
    digest: capabilityDigest,
  }
  return parsed
}

function normalizeManifestInput(input: unknown): SkillCapabilityManifest {
  if (plainObject(input) && 'schema' in input && input.schema === SKILL_CAPABILITY_SCHEMA) {
    return cleanManifest(input as unknown as SkillCapabilityManifest)
  }
  if (plainObject(input) && plainObject(input.manifest)) {
    return cleanManifest(input.manifest as unknown as SkillCapabilityManifest)
  }
  if (plainObject(input)) {
    return cleanManifest({
      schema: SKILL_CAPABILITY_SCHEMA,
      declared: Boolean(input.declared),
      source: (input.source as SkillCapabilityManifest['source']) ?? 'none',
      fs: plainObject(input.fs) ? (input.fs as { read?: string[]; write?: string[] }) as never : { read: [], write: [] },
      net: plainObject(input.net) ? (input.net as { egress?: string[] }) as never : { egress: [] },
      exec: plainObject(input.exec) ? (input.exec as { mode?: ExecutionMode; commands?: string[] }) as never : { mode: 'none', commands: [] },
      secrets: plainObject(input.secrets) ? (input.secrets as { env?: string[] }) as never : { env: [] },
      mcp: plainObject(input.mcp) ? (input.mcp as { servers?: string[]; tools?: string[] }) as never : { servers: [], tools: [] },
    })
  }
  return cleanManifest({
    schema: SKILL_CAPABILITY_SCHEMA,
    declared: false,
    source: 'none',
    ...emptyCapabilityShape(),
  })
}

function wildcardViolations(manifest: SkillCapabilityManifest): { field: string; value: string; detail: string }[] {
  const out: { field: string; value: string; detail: string }[] = []
  for (const value of manifest.net.egress) {
    if (value === '*' || value === '0.0.0.0/0' || value === '::/0') {
      out.push({ field: 'net.egress', value, detail: `wildcard network egress "${value}" is high-risk` })
    }
  }
  for (const value of manifest.secrets.env) {
    if (value === '*') {
      out.push({ field: 'secrets.env', value, detail: 'wildcard secret access is high-risk' })
    }
  }
  for (const value of manifest.fs.write) {
    if (
      value === '/' ||
      value === '~' ||
      value === '*' ||
      value === '**' ||
      value.startsWith('/') ||
      value.startsWith('~') ||
      value.includes('*')
    ) {
      out.push({ field: 'fs.write', value, detail: `broad filesystem write "${value}" is high-risk` })
    }
  }
  if (manifest.exec.mode === 'shell') {
    const wildcard = manifest.exec.commands.find((command) => command === '*' || command.includes('*'))
    if (wildcard) {
      out.push({ field: 'exec.commands', value: wildcard, detail: `wildcard shell command "${wildcard}" is high-risk` })
    }
  }
  return out
}

function baselineFromManifest(manifest: SkillCapabilityManifest): EffectiveCapabilityBaseline {
  return {
    fs: { read: [...manifest.fs.read], write: [...manifest.fs.write] },
    net: { egress: [...manifest.net.egress] },
    exec: { mode: manifest.exec.mode, commands: [...manifest.exec.commands] },
    secrets: { env: [...manifest.secrets.env] },
    mcp: { servers: [...manifest.mcp.servers], tools: [...manifest.mcp.tools] },
  }
}

function restrictedBaseline(): EffectiveCapabilityBaseline {
  return {
    fs: { read: ['workspace'], write: [] },
    net: { egress: [] },
    exec: { mode: 'workspace', commands: [] },
    secrets: { env: [] },
    mcp: { servers: [], tools: [] },
  }
}

/**
 * Evaluate a capability manifest under the effective preset.
 *
 * `strict` denies undeclared skills and high-risk wildcards;
 * `balanced` gives undeclared skills a workspace-read-only baseline and denies
 * high-risk wildcards; `permissive` warns for both without blocking.
 */
export function evaluateSkillCapabilities(
  input: SkillCapabilityManifest | ParsedSkillCapabilities,
  { preset, policy }: EvaluateSkillCapabilitiesOptions = {},
): SkillCapabilityEvaluation {
  const manifest = normalizeManifestInput(input)
  const capabilityDigest = computeCapabilityDigest(manifest)
  const resolvedPreset =
    normalizeSecurityPreset(preset) ??
    normalizeSecurityPreset(policy?.preset) ??
    DEFAULT_SECURITY_PRESET
  const presetDef = getPresetDefinition(resolvedPreset)
  const capabilityDefault =
    policy?.capabilityDefault === 'deny-undeclared' ||
    policy?.capabilityDefault === 'restricted-baseline' ||
    policy?.capabilityDefault === 'warn'
      ? policy.capabilityDefault
      : presetDef.capabilityDefault
  const wildcards = wildcardViolations(manifest)
  const problems: SkillCapabilityProblem[] = []
  const declaredFile = manifest.source === 'manifest' ? 'skill-manifest.json' : 'SKILL.md'

  let status: SkillCapabilityEvaluation['status']
  if (capabilityDefault === 'deny-undeclared') {
    if (!manifest.declared) {
      status = 'denied'
      problems.push({
        code: 'capability-undeclared',
        file: declaredFile,
        detail: 'strict policy denies skills without a declared capability manifest',
      })
    } else if (wildcards.length > 0) {
      status = 'denied'
      for (const violation of wildcards) {
        problems.push({
          code: 'capability-wildcard-denied',
          file: declaredFile,
          detail: violation.detail,
          field: violation.field,
          value: violation.value,
        })
      }
    } else {
      status = 'allowed'
    }
  } else if (capabilityDefault === 'restricted-baseline') {
    if (wildcards.length > 0) {
      status = 'denied'
      for (const violation of wildcards) {
        problems.push({
          code: 'capability-wildcard-denied',
          file: declaredFile,
          detail: violation.detail,
          field: violation.field,
          value: violation.value,
        })
      }
    } else if (!manifest.declared) {
      status = 'restricted-baseline'
    } else {
      status = 'allowed'
    }
  } else {
    if (wildcards.length > 0 || !manifest.declared) status = 'warn'
    else status = 'allowed'
  }

  const effectiveBaseline =
    status === 'restricted-baseline' || status === 'denied'
      ? restrictedBaseline()
      : status === 'warn' && !manifest.declared
        ? restrictedBaseline()
        : baselineFromManifest(manifest)

  return {
    status,
    manifest,
    capabilityDigest,
    effectiveBaseline,
    reasons: problems,
  }
}
