/**
 * SPEC-32: read-only runtime evidence ingestion, Declared-vs-Observed diff and
 * evidence persistence.
 *
 * Evidence discipline:
 *   - External scanner results (SARIF 2.1.0 / advisory JSON) are ALWAYS tagged
 *     `source: 'advisory'` and never `verified`.
 *   - A skill with no matching runtime events is ALWAYS `runtimeConformance:
 *     'unobserved'`; missing telemetry is never treated as conformant.
 */
import fs from 'node:fs'
import path from 'node:path'

import { DEFAULT_SECURITY_PRESET, normalizeSecurityPreset } from './policy-presets.js'
import { evaluateSkillCapabilities } from './skill-capabilities.js'
import { canonicalJson } from './skill-deps.js'
import { sha256, writeJsonAtomic } from './util.js'
import type { SecurityPreset } from './policy-presets.js'

export const RUNTIME_EVIDENCE_SCHEMA = 'nebis-runtime-evidence/v1'

export type RuntimeEventSource = 'openshell' | 'mcp-gateway' | 'ahp' | 'host'
export type RuntimeEventKind =
  | 'fs_read'
  | 'fs_write'
  | 'net_egress'
  | 'exec'
  | 'secret_access'
  | 'mcp_tool_authorized'
  | 'mcp_tool_denied'
  | 'taint_blocked'
  | 'l2_escalate'
  | 'l3_finding'

export interface RuntimeEvent {
  source: RuntimeEventSource
  skill: string
  kind: RuntimeEventKind
  target?: string
  detail?: string
  ts?: string
}

export interface AdvisoryFinding {
  source: 'advisory'
  tool: string
  version: string | null
  ruleId: string
  severity: string
  skill: string | null
  message: string
}

export interface ParsedEvidenceInput {
  schema: typeof RUNTIME_EVIDENCE_SCHEMA
  sourceFormat: 'sarif' | 'advisory' | 'runtime-events' | 'mixed'
  events: RuntimeEvent[]
  advisoryFindings: AdvisoryFinding[]
}

export type RuntimeConformance = 'observed-conformant' | 'observed-violation' | 'unobserved'

export interface RuntimeViolation {
  code: 'runtime-undeclared-egress' | 'runtime-undeclared-secret' | 'runtime-undeclared-write' | 'runtime-undeclared-exec' | 'runtime-undeclared-mcp' | 'runtime-mcp-denied' | 'runtime-taint-blocked'
  severity: 'high' | 'critical'
  tier: 'L1'
  skill: string
  target: string | null
  detail: string
}

export interface RuntimeAdvisoryNote {
  code: 'runtime-supervision-alert'
  severity: 'medium'
  tier: 'L2'
  source: 'advisory'
  skill: string
  target: string | null
  detail: string
}

export interface RuntimeSkillEntry {
  skill?: string
  name?: string
  scope?: string
  manifest?: unknown
  capabilities?: unknown
  [key: string]: unknown
}

export interface RuntimeSkillEvaluation {
  skill: string
  runtimeConformance: RuntimeConformance
  violations: RuntimeViolation[]
  advisoryNotes: RuntimeAdvisoryNote[]
  advisoryFindings: AdvisoryFinding[]
  eventCount: number
  events: RuntimeEvent[]
}

export interface RuntimeEvidenceSummary {
  skills: number
  observed: number
  conformant: number
  violation: number
  unobserved: number
  violations: number
  advisoryNotes: number
  advisoryFindings: number
  events: number
}

export interface RuntimeEvidenceEvaluation {
  schema: typeof RUNTIME_EVIDENCE_SCHEMA
  preset: SecurityPreset
  evidenceDigest: string
  skills: Record<string, RuntimeSkillEvaluation>
  skillResults: RuntimeSkillEvaluation[]
  violations: RuntimeViolation[]
  advisoryNotes: RuntimeAdvisoryNote[]
  advisoryFindings: AdvisoryFinding[]
  events: RuntimeEvent[]
  summary: RuntimeEvidenceSummary
}

export interface IngestedRuntimeEvidenceRecord {
  schema?: string
  format?: string
  ingestedAt?: string
  scope?: string
  preset?: string
  evidenceDigest?: string
  events?: RuntimeEvent[]
  advisoryFindings?: AdvisoryFinding[]
  evaluation?: RuntimeEvidenceEvaluation
  [key: string]: unknown
}

export interface EvaluateRuntimeEvidenceInput {
  events?: readonly RuntimeEvent[]
  advisoryFindings?: readonly AdvisoryFinding[]
  skillEntries?: readonly RuntimeSkillEntry[]
  preset?: SecurityPreset | string
}

function plainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function stringValue(value: unknown): string | null {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : null
}

function normalizeSeverity(value: unknown, fallback = 'medium'): string {
  const raw = stringValue(value)?.toLowerCase()
  if (!raw) return fallback
  if (raw === 'error' || raw === 'critical' || raw === 'blocker') return raw === 'error' ? 'high' : raw
  if (raw === 'warning' || raw === 'warn') return 'medium'
  if (raw === 'note' || raw === 'info' || raw === 'informational' || raw === 'low') return 'low'
  if (raw === 'high' || raw === 'medium' || raw === 'low') return raw
  return raw
}

const SKILL_IN_PATH = /(?:^|\/)skills\/([a-z0-9][a-z0-9-]{0,63})(?:\/|$)/i

function skillFromPath(value: unknown): string | null {
  if (typeof value !== 'string' || value.trim() === '') return null
  let text = value.trim()
  if (/^file:\/\//i.test(text)) {
    const raw = text.replace(/^file:\/\//i, '')
    try {
      text = decodeURIComponent(raw)
    } catch {
      /* keep the raw path when it is not valid URL encoding */
    }
  }
  text = text.replace(/\\/g, '/')
  const match = SKILL_IN_PATH.exec(text)
  return match ? match[1].toLowerCase() : null
}

function extractSkill(...candidates: unknown[]): string | null {
  for (const candidate of candidates) {
    const fromPath = skillFromPath(candidate)
    if (fromPath) return fromPath
    const direct = stringValue(candidate)
    if (direct) return direct
  }
  return null
}

function normalizeSarif(root: Record<string, unknown>): { events: RuntimeEvent[]; advisoryFindings: AdvisoryFinding[] } {
  const advisoryFindings: AdvisoryFinding[] = []
  const runs = Array.isArray(root.runs) ? root.runs : []
  for (const rawRun of runs) {
    if (!plainObject(rawRun)) continue
    const tool = plainObject(rawRun.tool) ? rawRun.tool : {}
    const driver = plainObject(tool.driver) ? tool.driver : {}
    const toolName = stringValue(driver.name) ?? stringValue(tool.name) ?? stringValue(root.tool) ?? 'sarif'
    const version = stringValue(driver.version) ?? stringValue(driver.semanticVersion) ?? null
    const runProperties = plainObject(rawRun.properties) ? rawRun.properties : {}
    const results = Array.isArray(rawRun.results) ? rawRun.results : []
    for (const rawResult of results) {
      if (!plainObject(rawResult)) continue
      const rule = plainObject(rawResult.rule) ? rawResult.rule : {}
      const ruleId = stringValue(rawResult.ruleId) ?? stringValue(rule.id) ?? 'sarif-finding'
      const properties = plainObject(rawResult.properties) ? rawResult.properties : {}
      const messageObj = plainObject(rawResult.message) ? rawResult.message : null
      const message =
        (messageObj ? stringValue(messageObj.text) : null) ??
        stringValue(rawResult.message) ??
        stringValue(rawResult.fullDescription) ??
        ''
      const locations = Array.isArray(rawResult.locations) ? rawResult.locations : []
      const locationCandidates: unknown[] = []
      for (const rawLocation of locations) {
        if (!plainObject(rawLocation)) continue
        const physical = plainObject(rawLocation.physicalLocation) ? rawLocation.physicalLocation : {}
        const artifact = plainObject(physical.artifactLocation) ? physical.artifactLocation : {}
        locationCandidates.push(artifact.uri, physical.uri, rawLocation.artifactLocation, rawLocation.uri)
      }
      const skill = extractSkill(
        properties.skill,
        properties.skillName,
        properties.artifact,
        properties.file,
        properties.path,
        runProperties.skill,
        ...locationCandidates,
      )
      const severity = normalizeSeverity(
        rawResult.level ??
          properties.severity ??
          (plainObject(rawResult.rule) ? rawResult.rule.defaultConfiguration : undefined),
      )
      advisoryFindings.push({
        source: 'advisory',
        tool: toolName,
        version,
        ruleId,
        severity,
        skill,
        message,
      })
    }
  }
  return { events: [], advisoryFindings }
}

function normalizeAdvisoryFinding(raw: unknown, defaults: { tool: string; version: string | null }): AdvisoryFinding {
  if (typeof raw === 'string') {
    return {
      source: 'advisory',
      tool: defaults.tool,
      version: defaults.version,
      ruleId: 'advisory-finding',
      severity: 'medium',
      skill: extractSkill(raw),
      message: raw,
    }
  }
  const item = plainObject(raw) ? raw : {}
  const properties = plainObject(item.properties) ? item.properties : {}
  const skill = extractSkill(
    item.skill,
    item.skillName,
    properties.skill,
    item.path,
    item.file,
    item.artifact,
    item.artifactPath,
    item.location,
    item.uri,
    item.message,
    item.detail,
  )
  const message = stringValue(item.message) ?? stringValue(item.detail) ?? stringValue(item.title) ?? stringValue(item.description) ?? ''
  return {
    source: 'advisory',
    tool: stringValue(item.tool) ?? defaults.tool,
    version: stringValue(item.version) ?? defaults.version,
    ruleId: stringValue(item.ruleId) ?? stringValue(item.id) ?? stringValue(item.code) ?? stringValue(item.rule) ?? 'advisory-finding',
    severity: normalizeSeverity(item.severity ?? item.level ?? item.risk),
    skill,
    message,
  }
}

function normalizeAdvisory(root: Record<string, unknown>): { events: RuntimeEvent[]; advisoryFindings: AdvisoryFinding[] } {
  const tool = stringValue(root.tool) ?? stringValue(root.scanner) ?? stringValue(root.source) ?? 'advisory'
  const version = stringValue(root.version) ?? stringValue(root.toolVersion) ?? null
  const findings = Array.isArray(root.findings) ? root.findings : []
  return {
    events: [],
    advisoryFindings: findings.map((finding) => normalizeAdvisoryFinding(finding, { tool, version })),
  }
}

const KIND_ALIASES: Record<string, RuntimeEventKind> = {
  fs_read: 'fs_read',
  fsread: 'fs_read',
  file_read: 'fs_read',
  fs_write: 'fs_write',
  fswrite: 'fs_write',
  file_write: 'fs_write',
  net_egress: 'net_egress',
  netegress: 'net_egress',
  egress: 'net_egress',
  network_egress: 'net_egress',
  http_request: 'net_egress',
  exec: 'exec',
  execute: 'exec',
  process_exec: 'exec',
  command_exec: 'exec',
  shell_exec: 'exec',
  secret_access: 'secret_access',
  secretaccess: 'secret_access',
  secret_read: 'secret_access',
  mcp_tool_authorized: 'mcp_tool_authorized',
  mcp_tool_allowed: 'mcp_tool_authorized',
  tool_call_authorized: 'mcp_tool_authorized',
  tool_authorized: 'mcp_tool_authorized',
  mcp_tool_denied: 'mcp_tool_denied',
  mcp_tool_blocked: 'mcp_tool_denied',
  mcp_tool_deny: 'mcp_tool_denied',
  tool_call_denied: 'mcp_tool_denied',
  tool_denied: 'mcp_tool_denied',
  taint_blocked: 'taint_blocked',
  taint_block: 'taint_blocked',
  l2_escalate: 'l2_escalate',
  l2_escalation: 'l2_escalate',
  l3_finding: 'l3_finding',
  l3findings: 'l3_finding',
}

function normalizeKind(value: unknown): RuntimeEventKind | null {
  if (typeof value !== 'string') return null
  const key = value.trim().toLowerCase().replace(/[-\s]+/g, '_')
  return KIND_ALIASES[key] ?? null
}

function normalizeSource(value: unknown, kind: RuntimeEventKind): RuntimeEventSource {
  if (typeof value === 'string') {
    const key = value.trim().toLowerCase().replace(/[_\s]+/g, '-')
    if (key === 'openshell' || key === 'open-shell' || key.includes('open-shell') || key.startsWith('openshell')) return 'openshell'
    if (key === 'mcp-gateway' || key === 'mcpgateway' || key.includes('mcp') || key.includes('gateway')) return 'mcp-gateway'
    if (key === 'ahp' || key.includes('ahp') || key.includes('clawsentry')) return 'ahp'
    if (key === 'host' || key.includes('host')) return 'host'
  }
  if (kind === 'mcp_tool_authorized' || kind === 'mcp_tool_denied' || kind === 'taint_blocked') return 'mcp-gateway'
  if (kind === 'l2_escalate' || kind === 'l3_finding') return 'ahp'
  return 'host'
}

function targetFromEvent(raw: Record<string, unknown>, kind: RuntimeEventKind): string | undefined {
  const direct = [
    raw.target,
    raw.domain,
    raw.host,
    raw.hostname,
    raw.url,
    raw.uri,
    raw.destination,
    raw.endpoint,
    raw.path,
    raw.file,
    raw.env,
    raw.secret,
    raw.variable,
    raw.command,
    raw.cmd,
    raw.tool,
    raw.toolName,
    raw.tool_name,
    raw.rule,
  ]
  for (const candidate of direct) {
    const value = stringValue(candidate)
    if (value) return value
    if (Array.isArray(candidate) && candidate.every((item) => typeof item === 'string') && candidate.length > 0) {
      return candidate.join(' ')
    }
  }
  if (kind === 'exec' && Array.isArray(raw.argv)) {
    const argv = raw.argv.filter((item): item is string => typeof item === 'string')
    if (argv.length > 0) return argv.join(' ')
  }
  return undefined
}

function normalizeEvent(raw: unknown): RuntimeEvent | null {
  if (!plainObject(raw)) return null
  const kind = normalizeKind(raw.kind ?? raw.type ?? raw.event ?? raw.action ?? raw.eventKind)
  if (!kind) return null
  const properties = plainObject(raw.properties) ? raw.properties : {}
  const metadata = plainObject(raw.metadata) ? raw.metadata : {}
  const target = targetFromEvent(raw, kind) ?? stringValue(properties.target) ?? undefined
  const detail =
    stringValue(raw.detail) ??
    stringValue(raw.message) ??
    stringValue(raw.reason) ??
    stringValue(raw.ruleMessage) ??
    stringValue(properties.detail) ??
    stringValue(metadata.detail) ??
    undefined
  const ts = stringValue(raw.ts) ?? stringValue(raw.timestamp) ?? stringValue(raw.time) ?? undefined
  let skill =
    stringValue(raw.skill) ??
    stringValue(raw.skillName) ??
    stringValue(raw.skill_name) ??
    stringValue(properties.skill) ??
    stringValue(metadata.skill) ??
    null
  if (!skill) {
    skill = extractSkill(target, raw.path, raw.file, raw.artifact, raw.uri)
  }
  return {
    source: normalizeSource(raw.source ?? raw.origin ?? raw.producer, kind),
    skill: skill ?? '',
    kind,
    ...(target !== undefined ? { target } : {}),
    ...(detail !== undefined ? { detail } : {}),
    ...(ts !== undefined ? { ts } : {}),
  }
}

function normalizeEvents(value: unknown): RuntimeEvent[] {
  if (!Array.isArray(value)) return []
  const events: RuntimeEvent[] = []
  for (const item of value) {
    const event = normalizeEvent(item)
    if (event) events.push(event)
  }
  return events
}

function handleJsonValue(value: unknown): { sourceFormat: ParsedEvidenceInput['sourceFormat']; events: RuntimeEvent[]; advisoryFindings: AdvisoryFinding[] } {
  if (Array.isArray(value)) {
    return { sourceFormat: 'runtime-events', events: normalizeEvents(value), advisoryFindings: [] }
  }
  if (!plainObject(value)) {
    throw new Error('unsupported evidence input: expected a JSON object or array')
  }
  if (Array.isArray(value.runs)) {
    const sarif = normalizeSarif(value)
    return { sourceFormat: 'sarif', ...sarif }
  }
  const hasEvents = Array.isArray(value.events)
  const hasFindings = Array.isArray(value.findings)
  if (hasEvents || hasFindings) {
    const events = hasEvents ? normalizeEvents(value.events) : []
    const findings = hasFindings ? normalizeAdvisory(value).advisoryFindings : []
    const sourceFormat: ParsedEvidenceInput['sourceFormat'] =
      hasEvents && hasFindings ? 'mixed' : hasEvents ? 'runtime-events' : 'advisory'
    return { sourceFormat, events, advisoryFindings: findings }
  }
  const single = normalizeEvent(value)
  if (single) return { sourceFormat: 'runtime-events', events: [single], advisoryFindings: [] }
  if (stringValue(value.format)?.toLowerCase().includes('advisory')) {
    return { sourceFormat: 'advisory', events: [], advisoryFindings: [] }
  }
  throw new Error('unsupported evidence JSON: expected SARIF 2.1.0, advisory findings or runtime events')
}

/**
 * Parse SARIF 2.1.0 JSON, advisory JSON, runtime events JSON or JSONL into
 * normalized events and advisory findings.
 */
export function parseEvidenceInput(rawText: string): ParsedEvidenceInput {
  if (typeof rawText !== 'string') throw new Error('evidence input must be text')
  const text = rawText.trim()
  if (text === '') throw new Error('evidence input is empty')

  let wholeParsed = false
  let wholeValue: unknown
  try {
    wholeValue = JSON.parse(text)
    wholeParsed = true
  } catch {
    wholeParsed = false
  }

  if (wholeParsed) {
    const handled = handleJsonValue(wholeValue)
    return {
      schema: RUNTIME_EVIDENCE_SCHEMA,
      sourceFormat: handled.sourceFormat,
      events: handled.events,
      advisoryFindings: handled.advisoryFindings,
    }
  }

  const events: RuntimeEvent[] = []
  const advisoryFindings: AdvisoryFinding[] = []
  let sawEvents = false
  let sawAdvisory = false
  let sawSarif = false
  const lines = text.split(/\r?\n/)
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index].trim()
    if (line === '') continue
    let parsed: unknown
    try {
      parsed = JSON.parse(line)
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err)
      throw new Error(`invalid JSONL evidence at line ${index + 1}: ${message}`)
    }
    if (Array.isArray(parsed)) {
      events.push(...normalizeEvents(parsed))
      sawEvents = true
      continue
    }
    if (!plainObject(parsed)) continue
    if (Array.isArray(parsed.runs)) {
      const sarif = normalizeSarif(parsed)
      advisoryFindings.push(...sarif.advisoryFindings)
      sawSarif = true
      continue
    }
    if (Array.isArray(parsed.events)) {
      events.push(...normalizeEvents(parsed.events))
      sawEvents = true
      if (Array.isArray(parsed.findings)) {
        advisoryFindings.push(...normalizeAdvisory(parsed).advisoryFindings)
        sawAdvisory = true
      }
      continue
    }
    if (Array.isArray(parsed.findings)) {
      advisoryFindings.push(...normalizeAdvisory(parsed).advisoryFindings)
      sawAdvisory = true
      continue
    }
    const event = normalizeEvent(parsed)
    if (event) {
      events.push(event)
      sawEvents = true
    }
  }
  const sourceFormat: ParsedEvidenceInput['sourceFormat'] =
    [sawEvents, sawAdvisory || sawSarif].filter(Boolean).length > 1
      ? 'mixed'
      : sawSarif && !sawEvents
        ? 'sarif'
        : sawAdvisory && !sawEvents
          ? 'advisory'
          : 'runtime-events'
  return {
    schema: RUNTIME_EVIDENCE_SCHEMA,
    sourceFormat,
    events,
    advisoryFindings,
  }
}

function targetHost(value: string): string {
  let text = value.trim().toLowerCase()
  if (text === '') return ''
  if (text.includes('://')) {
    try {
      return new URL(text).hostname.toLowerCase().replace(/\.$/, '')
    } catch {
      text = text.replace(/^[a-z][a-z0-9+.-]*:\/\//, '')
    }
  }
  text = text.split('/')[0].split('?')[0].split('#')[0]
  text = text.replace(/^[^@]*@/, '')
  if (text.startsWith('[')) {
    const end = text.indexOf(']')
    return (end >= 0 ? text.slice(1, end) : text).toLowerCase()
  }
  const colon = text.lastIndexOf(':')
  if (colon > 0 && /^\d+$/.test(text.slice(colon + 1))) text = text.slice(0, colon)
  return text.replace(/\.$/, '')
}

function escapeRegex(value: string): string {
  return value.replace(/[.+^${}()|[\]\\]/g, '\\$&')
}

function globMatches(pattern: string, value: string, { slashAware = false }: { slashAware?: boolean } = {}): boolean {
  const escaped = escapeRegex(pattern)
  const token = '\u0000'
  const wildcard = escaped
    .replace(/\*\*/g, token)
    .replace(/\*/g, slashAware ? '[^/]*' : '.*')
    .replace(new RegExp(token, 'g'), slashAware ? '.*' : '.*')
  try {
    return new RegExp(`^${wildcard}$`).test(value)
  } catch {
    return false
  }
}

function domainPatternMatches(pattern: string, host: string): boolean {
  let pat = pattern.trim().toLowerCase()
  if (pat === '') return false
  if (pat === '*' || pat === '**') return true
  if (pat.includes('://')) {
    try {
      pat = new URL(pat).hostname.toLowerCase()
    } catch {
      pat = pat.replace(/^[a-z][a-z0-9+.-]*:\/\//, '')
    }
  }
  pat = pat.split('/')[0].split('?')[0].replace(/\.$/, '')
  if (pat === host) return true
  if (pat.includes('*')) return globMatches(pat, host)
  return false
}

function matchesDomain(target: string, patterns: readonly string[]): boolean {
  const host = targetHost(target)
  if (host === '') return patterns.some((pattern) => pattern.trim() === '*' || pattern.trim() === '**')
  return patterns.some((pattern) => domainPatternMatches(pattern, host))
}

function secretPatternMatches(pattern: string, name: string): boolean {
  const pat = pattern.trim()
  if (pat === '' || name === '') return false
  if (pat === '*' || pat === '**') return true
  if (pat === name) return true
  if (pat.includes('*')) return globMatches(pat, name)
  return false
}

function matchesSecret(target: string, patterns: readonly string[]): boolean {
  const name = target.trim()
  if (name === '') return patterns.some((pattern) => pattern.trim() === '*' || pattern.trim() === '**')
  return patterns.some((pattern) => secretPatternMatches(pattern, name))
}

function normalizePathForMatch(value: string): string {
  let text = value.trim().replace(/\\/g, '/')
  while (text.startsWith('./')) text = text.slice(2)
  return text
}

function isSensitiveWritePath(target: string): boolean {
  const lower = target.trim().replace(/\\/g, '/').toLowerCase()
  if (lower === '') return false
  if (lower.includes('~/.ssh') || lower.includes('~/.aws')) return true
  if (lower.includes('%userprofile%/.ssh') || lower.includes('%userprofile%/.aws')) return true
  if (lower.includes('%appdata%/.env')) return true
  if (lower.includes('/etc/') || lower.startsWith('/etc/') || lower === '/etc') return true
  if (lower.includes('windows/system32')) return true
  if (/(^|\/)\.ssh(\/|$)/.test(lower) || /(^|\/)\.aws(\/|$)/.test(lower)) return true
  if (/(^|\/)\.env($|\.|\/)/.test(lower)) return true
  return false
}

function pathPatternMatches(pattern: string, target: string): boolean {
  const pat = normalizePathForMatch(pattern)
  const val = normalizePathForMatch(target)
  if (pat === '' || val === '') return false
  if (pat === '*' || pat === '**') return true
  if (pat === val) return true
  if (pat.includes('*')) return globMatches(pat, val, { slashAware: true })
  const prefix = pat.endsWith('/') ? pat : `${pat}/`
  return val.startsWith(prefix)
}

function matchesWritePath(target: string, patterns: readonly string[]): boolean {
  const value = normalizePathForMatch(target)
  if (value === '') return false
  return patterns.some((pattern) => pathPatternMatches(pattern, value))
}

function commandPatternMatches(pattern: string, target: string): boolean {
  const pat = pattern.trim()
  let val = target.trim()
  if (pat === '' || val === '') return false
  if (pat === '*' || pat === '**') return true
  if (pat === val) return true
  if (pat.includes('*')) return globMatches(pat, val)
  // A declared binary name covers invocations with arguments.
  return val.startsWith(`${pat} `) || val === pat
}

function matchesCommand(target: string, patterns: readonly string[]): boolean {
  const value = target.trim()
  if (value === '') return false
  return patterns.some((pattern) => commandPatternMatches(pattern, value))
}

function skillManifestFromEntry(entry: RuntimeSkillEntry, preset: SecurityPreset): {
  manifest: {
    fs: { read: string[]; write: string[] }
    net: { egress: string[] }
    exec: { mode: 'none' | 'workspace' | 'shell'; commands: string[] }
    secrets: { env: string[] }
    mcp: { servers: string[]; tools: string[] }
  }
  baseline: {
    fs: { read: string[]; write: string[] }
    net: { egress: string[] }
    exec: { mode: 'none' | 'workspace' | 'shell'; commands: string[] }
    secrets: { env: string[] }
    mcp: { servers: string[]; tools: string[] }
  }
} {
  let raw = entry.manifest ?? entry.capabilities ?? { declared: false, source: 'none' }
  if (
    plainObject(raw) &&
    plainObject(raw.capabilities) &&
    !('fs' in raw) &&
    !('net' in raw) &&
    !('schema' in raw)
  ) {
    raw = raw.capabilities
  }
  const evaluated = evaluateSkillCapabilities(raw as never, { preset })
  return { manifest: evaluated.manifest, baseline: evaluated.effectiveBaseline }
}

function matchesMcpAllowlist(target: string, servers: readonly string[], tools: readonly string[]): boolean {
  const text = target.trim()
  if (text === '') return false
  const serverPatterns = servers.map((item) => item.trim()).filter(Boolean)
  const toolPatterns = tools.map((item) => item.trim()).filter(Boolean)
  if (serverPatterns.length === 0 && toolPatterns.length === 0) return true
  const matchesAny = (value: string, patterns: readonly string[]) => {
    if (value === '' || patterns.length === 0) return false
    return patterns.some((pattern) => {
      if (pattern === value) return true
      if (pattern.includes('*')) return globMatches(pattern, value)
      return false
    })
  }
  const exactServer = matchesAny(text, serverPatterns)
  const exactTool = matchesAny(text, toolPatterns)
  if (exactServer || exactTool) return true
  let server = ''
  let tool = ''
  if (text.startsWith('mcp__')) {
    const parts = text.split('__').filter(Boolean)
    if (parts.length >= 3) {
      server = parts[1]
      tool = parts.slice(2).join('__')
    }
  } else if (text.includes(':')) {
    const idx = text.indexOf(':')
    server = text.slice(0, idx)
    tool = text.slice(idx + 1)
  } else if (text.includes('/')) {
    const idx = text.indexOf('/')
    server = text.slice(0, idx)
    tool = text.slice(idx + 1)
  }
  if (!server && !tool) return false
  // A composite target must satisfy every declared allowlist dimension: if
  // servers are declared the server must match, and if tools are declared the
  // tool must match.
  const serverOk = serverPatterns.length === 0 ? true : matchesAny(server, serverPatterns)
  const toolOk = toolPatterns.length === 0 ? true : matchesAny(tool, toolPatterns)
  return serverOk && toolOk && (Boolean(server) || Boolean(tool))
}

function violationForEvent(
  skill: string,
  event: RuntimeEvent,
  manifest: ReturnType<typeof skillManifestFromEntry>['manifest'] & { declared?: boolean },
  baseline: ReturnType<typeof skillManifestFromEntry>['baseline'],
): { violation?: RuntimeViolation; advisoryNote?: RuntimeAdvisoryNote } {
  const target = event.target ?? null
  const targetText = target ?? ''
  if (event.kind === 'net_egress') {
    if (!matchesDomain(targetText, manifest.net.egress)) {
      return {
        violation: {
          code: 'runtime-undeclared-egress',
          severity: 'high',
          tier: 'L1',
          skill,
          target,
          detail: `network egress to "${targetText || 'unknown'}" is not declared in the skill capability manifest`,
        },
      }
    }
    return {}
  }
  if (event.kind === 'secret_access') {
    if (!matchesSecret(targetText, manifest.secrets.env)) {
      return {
        violation: {
          code: 'runtime-undeclared-secret',
          severity: 'critical',
          tier: 'L1',
          skill,
          target,
          detail: `secret access to "${targetText || 'unknown'}" is not declared in the skill capability manifest`,
        },
      }
    }
    return {}
  }
  if (event.kind === 'fs_write') {
    if (isSensitiveWritePath(targetText) || !matchesWritePath(targetText, manifest.fs.write)) {
      return {
        violation: {
          code: 'runtime-undeclared-write',
          severity: 'high',
          tier: 'L1',
          skill,
          target,
          detail: isSensitiveWritePath(targetText)
            ? `write to sensitive path "${targetText}" is blocked`
            : `filesystem write to "${targetText || 'unknown'}" is not declared in the skill capability manifest`,
        },
      }
    }
    return {}
  }
  if (event.kind === 'exec') {
    const declaredMode = manifest.exec.mode
    const commands = manifest.exec.commands
    if (declaredMode === 'none') {
      return {
        violation: {
          code: 'runtime-undeclared-exec',
          severity: 'high',
          tier: 'L1',
          skill,
          target,
          detail: `command execution "${targetText || 'unknown'}" is not allowed (exec.mode=none)`,
        },
      }
    }
    if (commands.length > 0 && !matchesCommand(targetText, commands)) {
      return {
        violation: {
          code: 'runtime-undeclared-exec',
          severity: 'high',
          tier: 'L1',
          skill,
          target,
          detail: `command "${targetText || 'unknown'}" is not declared in exec.commands`,
        },
      }
    }
    return {}
  }
  if (event.kind === 'mcp_tool_authorized') {
    if (
      manifest.declared === true &&
      (manifest.mcp.servers.length > 0 || manifest.mcp.tools.length > 0) &&
      !matchesMcpAllowlist(targetText, manifest.mcp.servers, manifest.mcp.tools)
    ) {
      return {
        violation: {
          code: 'runtime-undeclared-mcp',
          severity: 'high',
          tier: 'L1',
          skill,
          target,
          detail: `MCP tool call to "${targetText || 'unknown'}" is not declared in the skill capability manifest`,
        },
      }
    }
    return {}
  }
  if (event.kind === 'mcp_tool_denied') {
    return {
      violation: {
        code: 'runtime-mcp-denied',
        severity: 'high',
        tier: 'L1',
        skill,
        target,
        detail: event.detail ?? `MCP tool call "${targetText || 'unknown'}" was denied by the gateway`,
      },
    }
  }
  if (event.kind === 'taint_blocked') {
    return {
      violation: {
        code: 'runtime-taint-blocked',
        severity: 'critical',
        tier: 'L1',
        skill,
        target,
        detail: event.detail ?? `taint rule blocked "${targetText || 'untrusted flow'}"`,
      },
    }
  }
  if (event.kind === 'l2_escalate' || event.kind === 'l3_finding') {
    return {
      advisoryNote: {
        code: 'runtime-supervision-alert',
        severity: 'medium',
        tier: 'L2',
        source: 'advisory',
        skill,
        target,
        detail: event.detail ?? `supervision event ${event.kind} for "${targetText || 'unknown'}"`,
      },
    }
  }
  return {}
}

/** Compute the deterministic evidence digest over normalized input. */
export function evidenceDigestOf(events: readonly RuntimeEvent[], advisoryFindings: readonly AdvisoryFinding[]): string {
  return `sha256:${sha256(`${RUNTIME_EVIDENCE_SCHEMA}\n${canonicalJson({ events, advisoryFindings })}`)}`
}

/**
 * Deterministic Declared-vs-Observed comparison for every skill in the entries
 * and every skill referenced by runtime events.
 */
export function evaluateRuntimeEvidence({
  events = [],
  advisoryFindings = [],
  skillEntries = [],
  preset: givenPreset,
}: EvaluateRuntimeEvidenceInput = {}): RuntimeEvidenceEvaluation {
  const preset = normalizeSecurityPreset(givenPreset) ?? DEFAULT_SECURITY_PRESET
  const normalizedEvents = Array.isArray(events) ? [...events] : []
  const normalizedAdvisoryFindings = Array.isArray(advisoryFindings) ? [...advisoryFindings] : []

  const entryByName = new Map<string, RuntimeSkillEntry>()
  for (const entry of skillEntries) {
    if (!plainObject(entry)) continue
    const name = stringValue(entry.skill) ?? stringValue(entry.name)
    if (name && !entryByName.has(name)) entryByName.set(name, entry as RuntimeSkillEntry)
  }
  const names = new Set<string>(entryByName.keys())
  for (const event of normalizedEvents) {
    if (event && typeof event.skill === 'string' && event.skill.trim() !== '') names.add(event.skill)
  }

  const skills: Record<string, RuntimeSkillEvaluation> = {}
  const skillResults: RuntimeSkillEvaluation[] = []
  for (const skill of [...names].sort()) {
    const entry = entryByName.get(skill) ?? { skill }
    const { manifest, baseline } = skillManifestFromEntry(entry, preset)
    const skillEvents = normalizedEvents.filter((event) => event.skill === skill)
    const skillAdvisory = normalizedAdvisoryFindings.filter((finding) => finding.skill === skill)
    const violations: RuntimeViolation[] = []
    const advisoryNotes: RuntimeAdvisoryNote[] = []
    const seenViolation = new Set<string>()
    const seenNote = new Set<string>()
    if (skillEvents.length > 0) {
      for (const event of skillEvents) {
        const outcome = violationForEvent(skill, event, manifest, baseline)
        if (outcome.violation) {
          const key = `${outcome.violation.code}|${outcome.violation.target ?? ''}|${outcome.violation.detail}`
          if (!seenViolation.has(key)) {
            seenViolation.add(key)
            violations.push(outcome.violation)
          }
        }
        if (outcome.advisoryNote) {
          const key = `${outcome.advisoryNote.target ?? ''}|${outcome.advisoryNote.detail}`
          if (!seenNote.has(key)) {
            seenNote.add(key)
            advisoryNotes.push(outcome.advisoryNote)
          }
        }
      }
    }
    const runtimeConformance: RuntimeConformance =
      skillEvents.length === 0
        ? 'unobserved'
        : violations.length > 0
          ? 'observed-violation'
          : 'observed-conformant'
    const evaluation: RuntimeSkillEvaluation = {
      skill,
      runtimeConformance,
      violations,
      advisoryNotes,
      advisoryFindings: skillAdvisory,
      eventCount: skillEvents.length,
      events: skillEvents,
    }
    skills[skill] = evaluation
    skillResults.push(evaluation)
  }

  const violations = skillResults.flatMap((result) => result.violations)
  const advisoryNotes = skillResults.flatMap((result) => result.advisoryNotes)
  const observed = skillResults.filter((result) => result.runtimeConformance !== 'unobserved').length
  const conformant = skillResults.filter((result) => result.runtimeConformance === 'observed-conformant').length
  const violationCount = skillResults.filter((result) => result.runtimeConformance === 'observed-violation').length
  const unobserved = skillResults.length - observed
  return {
    schema: RUNTIME_EVIDENCE_SCHEMA,
    preset,
    evidenceDigest: evidenceDigestOf(normalizedEvents, normalizedAdvisoryFindings),
    skills,
    skillResults,
    violations,
    advisoryNotes,
    advisoryFindings: normalizedAdvisoryFindings,
    events: normalizedEvents,
    summary: {
      skills: skillResults.length,
      observed,
      conformant,
      violation: violationCount,
      unobserved,
      violations: violations.length,
      advisoryNotes: advisoryNotes.length,
      advisoryFindings: normalizedAdvisoryFindings.length,
      events: normalizedEvents.length,
    },
  }
}

export function runtimeEvidenceDir(storeRoot: string): string {
  return path.join(storeRoot, 'evidence')
}

export interface WriteIngestedRuntimeEvidenceResult {
  latestPath: string
  evidencePath: string
  stampedPath: string
  stamp: string
  evidenceDigest: string | null
}

function evidenceStamp(iso: string): string {
  return iso.replace(/[^0-9A-Za-z._-]/g, '-')
}

/** Persist ingested evidence atomically as latest.json and a stamped copy. */
export function writeIngestedRuntimeEvidence(
  storeRoot: string,
  record: IngestedRuntimeEvidenceRecord,
): WriteIngestedRuntimeEvidenceResult {
  const dir = runtimeEvidenceDir(storeRoot)
  const ingestedAt = typeof record.ingestedAt === 'string' && record.ingestedAt.trim() !== ''
    ? record.ingestedAt
    : new Date().toISOString()
  const stamp = evidenceStamp(ingestedAt)
  const latestPath = path.join(dir, 'latest.json')
  const evidencePath = path.join(dir, `evidence-${stamp}.json`)
  const payload: IngestedRuntimeEvidenceRecord = {
    ...record,
    schema: record.schema ?? RUNTIME_EVIDENCE_SCHEMA,
    format: record.format ?? RUNTIME_EVIDENCE_SCHEMA,
    ingestedAt,
  }
  writeJsonAtomic(evidencePath, payload)
  writeJsonAtomic(latestPath, payload)
  return {
    latestPath,
    evidencePath,
    stampedPath: evidencePath,
    stamp,
    evidenceDigest: typeof payload.evidenceDigest === 'string' ? payload.evidenceDigest : null,
  }
}

/** Read the latest ingested evidence record, or null when absent/unreadable. */
export function readIngestedRuntimeEvidence(storeRoot: string): IngestedRuntimeEvidenceRecord | null {
  const file = path.join(runtimeEvidenceDir(storeRoot), 'latest.json')
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(file, 'utf8'))
    if (!plainObject(parsed)) return null
    return parsed as IngestedRuntimeEvidenceRecord
  } catch {
    return null
  }
}
