/**
 * SPEC-31: host-agnostic multi-target policy compiler.
 *
 * Compiles the unified skill admission result (admitted and denied skills with
 * their package, dependency-graph and capability digests) into deterministic
 * policy artifacts for Tier 1 host-native targets (`claude-code`, `codex`) and
 * Tier 2 sandbox/MCP-gateway backends (`openshell`, `mcp-gateway`, `ahp`).
 *
 * Pure, offline, zero-dependency module: YAML is emitted by a small deterministic
 * emitter below and secrets are always replaced by placeholders.
 */
import fs from 'node:fs'
import path from 'node:path'

import {
  DEFAULT_SECURITY_PRESET,
  getPresetDefinition,
  normalizeSecurityPreset,
} from './policy-presets.js'
import { canonicalJson } from './skill-deps.js'
import { sha256, writeTextAtomic } from './util.js'
import type { SecurityPreset } from './policy-presets.js'

export const POLICY_TARGETS = ['claude-code', 'codex', 'openshell', 'mcp-gateway', 'ahp'] as const
export const EXTENDED_POLICY_TARGETS = ['opencode', 'codex-rules', 'openshell-v1', 'mcp-cedar'] as const
export const ALL_POLICY_TARGETS = [...POLICY_TARGETS, ...EXTENDED_POLICY_TARGETS] as const
export type CorePolicyTarget = (typeof POLICY_TARGETS)[number]
export type ExtendedPolicyTarget = (typeof EXTENDED_POLICY_TARGETS)[number]
export type PolicyTarget = (typeof ALL_POLICY_TARGETS)[number]
export type EnforcementTier = 'tier1-host-native' | 'tier2-compiled-backends'
export const COMPILED_POLICY_SCHEMA = 'nebis-compiled-policy/v1'

export const POLICY_FILENAMES: Record<PolicyTarget, string> = {
  'claude-code': 'claude-code.json',
  codex: 'codex.json',
  openshell: 'openshell.yaml',
  'mcp-gateway': 'mcp-gateway.json',
  ahp: 'ahp.json',
  opencode: 'opencode.json',
  'codex-rules': 'codex.rules',
  'openshell-v1': 'openshell-v1.yaml',
  'mcp-cedar': 'mcp-gateway.cedar',
}

export const TARGET_ENFORCEMENT_TIER: Record<PolicyTarget, EnforcementTier> = {
  'claude-code': 'tier1-host-native',
  codex: 'tier1-host-native',
  openshell: 'tier2-compiled-backends',
  'mcp-gateway': 'tier2-compiled-backends',
  ahp: 'tier2-compiled-backends',
  opencode: 'tier1-host-native',
  'codex-rules': 'tier1-host-native',
  'openshell-v1': 'tier2-compiled-backends',
  'mcp-cedar': 'tier2-compiled-backends',
}

export type ActiveEnforcementTier = EnforcementTier | 'tier0-admission-only'

/**
 * Inspect `<store>/policies/` for compiled policy artifacts and report the
 * active enforcement tier: Tier 2 backends win over Tier 1 host-native files,
 * and an empty policies directory is Tier 0 (admission only).
 */
export function detectEnforcementTier(storeRoot: string): ActiveEnforcementTier {
  const policyDir = path.join(storeRoot, 'policies')
  const hasTarget = (target: PolicyTarget): boolean => {
    try {
      const stat = fs.lstatSync(path.join(policyDir, POLICY_FILENAMES[target]))
      return stat.isFile() || stat.isSymbolicLink()
    } catch {
      return false
    }
  }
  if ((['openshell', 'mcp-gateway', 'ahp', 'openshell-v1', 'mcp-cedar'] as const).some(hasTarget)) {
    return 'tier2-compiled-backends'
  }
  if ((['claude-code', 'codex', 'opencode', 'codex-rules'] as const).some(hasTarget)) return 'tier1-host-native'
  return 'tier0-admission-only'
}

/** Parse `--policy-target <targets|all|all-extended>` into a deduplicated target list. */
export function parsePolicyTargets(raw: string): PolicyTarget[] | null {
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  if (trimmed === '') return null
  const lower = trimmed.toLowerCase()
  if (lower === 'all') return [...POLICY_TARGETS]
  if (lower === 'all-extended') return [...ALL_POLICY_TARGETS]
  const out: PolicyTarget[] = []
  for (const token of trimmed.split(',')) {
    const normalized = token.trim().toLowerCase()
    if (normalized === '') return null
    if (!(ALL_POLICY_TARGETS as readonly string[]).includes(normalized)) return null
    if (!out.includes(normalized as PolicyTarget)) out.push(normalized as PolicyTarget)
  }
  return out.length > 0 ? out : null
}

export interface CompilePolicySkillEntry {
  skill?: string
  name?: string
  scope?: string
  admission?: string
  packageDigest?: string | null
  dependencyGraphDigest?: string | null
  dependencies?: { digest?: string | null; dependencyGraphDigest?: string | null } | null
  capabilityDigest?: string | null
  capabilityStatus?: string | null
  capabilities?: unknown
  capabilitySummary?: string | null
  reasons?: unknown[]
  [key: string]: unknown
}

export interface CompilePoliciesInput {
  /** Unified skill trust entries (team + local), admitted and denied. */
  skills?: readonly CompilePolicySkillEntry[]
  /** Alias for `skills`. */
  entries?: readonly CompilePolicySkillEntry[]
  preset?: string | SecurityPreset
  policyHash?: string | null
  teamId?: string | null
  generatedAt?: string
  /** Optional effective policy overrides from team/local configuration. */
  policy?: {
    runtimeViolationAction?: string
    capabilityDefault?: string
    [key: string]: unknown
  }
  effectivePolicy?: {
    runtimeViolationAction?: string
    capabilityDefault?: string
    [key: string]: unknown
  }
}

export interface CompiledSkillMeta {
  name: string
  scope: string
  packageDigest: string | null
  dependencyGraphDigest: string | null
  capabilityDigest: string | null
  capabilityStatus: string
}

export interface NebisMeta {
  schema: typeof COMPILED_POLICY_SCHEMA
  target: PolicyTarget
  enforcementTier: EnforcementTier
  preset: SecurityPreset
  policyHash: string
  teamId: string | null
  generatedAt: string
  skills: CompiledSkillMeta[]
  deniedSkills: string[]
}

export interface CompiledPolicyArtifact {
  target: PolicyTarget
  enforcementTier: EnforcementTier
  filename: string
  content: string
  sha256: string
}

export interface CompiledPolicyFile {
  target: PolicyTarget
  filename: string
  path: string
  sha256: string
  enforcementTier: EnforcementTier
}

export interface WriteCompiledPoliciesResult {
  ok: true
  dryRun: boolean
  wouldWrite: boolean
  written: boolean
  targetDir: string
  files: CompiledPolicyFile[]
  paths: string[]
  digests: Record<string, string>
}

interface CapabilityAccess {
  fsRead: string[]
  fsWrite: string[]
  netEgress: string[]
  execMode: 'none' | 'workspace' | 'shell'
  execCommands: string[]
  secretsEnv: string[]
  mcpServers: string[]
  mcpTools: string[]
}

interface NormalizedSkill extends CompiledSkillMeta {
  admission: string
  denied: boolean
  access: CapabilityAccess
  declaredAccess: CapabilityAccess
}

const SENSITIVE_PATHS = ['~/.ssh', '~/.aws', '.env'] as const

function plainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function stringList(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  return [...new Set(value.filter((item): item is string => typeof item === 'string' && item.trim() !== '').map((item) => item.trim()))]
}

function sortedUnique(values: readonly string[]): string[] {
  return [...new Set(values.map((value) => value.trim()).filter(Boolean))].sort()
}

/** Filesystem capability patterns are compared/compiled with POSIX separators so digests match across platforms. */
function normalizeFsPattern(value: string): string {
  return value.trim().replace(/\\/g, '/')
}

function emptyAccess(): CapabilityAccess {
  return {
    fsRead: [],
    fsWrite: [],
    netEgress: [],
    execMode: 'none',
    execCommands: [],
    secretsEnv: [],
    mcpServers: [],
    mcpTools: [],
  }
}

function readAccessFromShape(raw: unknown): CapabilityAccess {
  const out = emptyAccess()
  if (!plainObject(raw)) return out
  const fs = plainObject(raw.fs) ? raw.fs : {}
  out.fsRead = sortedUnique(stringList(fs.read).map(normalizeFsPattern))
  out.fsWrite = sortedUnique(stringList(fs.write).map(normalizeFsPattern))
  const net = plainObject(raw.net) ? raw.net : {}
  out.netEgress = sortedUnique(stringList(net.egress))
  const exec = plainObject(raw.exec) ? raw.exec : {}
  const mode = typeof exec.mode === 'string' ? exec.mode : 'none'
  out.execMode = mode === 'shell' || mode === 'workspace' ? mode : 'none'
  out.execCommands = sortedUnique(stringList(exec.commands))
  const secrets = plainObject(raw.secrets) ? raw.secrets : {}
  out.secretsEnv = sortedUnique(stringList(secrets.env))
  const mcp = plainObject(raw.mcp) ? raw.mcp : {}
  out.mcpServers = sortedUnique(stringList(mcp.servers))
  out.mcpTools = sortedUnique(stringList(mcp.tools))
  return out
}

function capabilityReportParts(raw: unknown): {
  manifest: unknown
  effectiveBaseline: unknown
  digest: string | null
  status: string | null
} {
  if (!plainObject(raw)) return { manifest: null, effectiveBaseline: null, digest: null, status: null }
  const digest =
    typeof raw.digest === 'string'
      ? raw.digest
      : typeof raw.capabilityDigest === 'string'
        ? raw.capabilityDigest
        : null
  const status = typeof raw.status === 'string' ? raw.status : null
  if (plainObject(raw.manifest) || plainObject(raw.effectiveBaseline)) {
    return {
      manifest: plainObject(raw.manifest) ? raw.manifest : null,
      effectiveBaseline: plainObject(raw.effectiveBaseline) ? raw.effectiveBaseline : null,
      digest,
      status,
    }
  }
  // A bare capability manifest (nebis-skill-cap/v1) rather than a trust report.
  return { manifest: raw, effectiveBaseline: null, digest, status }
}

function normalizeSkill(entry: CompilePolicySkillEntry): NormalizedSkill | null {
  const name = typeof entry.skill === 'string' ? entry.skill : typeof entry.name === 'string' ? entry.name : ''
  if (!name) return null
  const admission = typeof entry.admission === 'string' ? entry.admission : 'admitted'
  const denied = admission !== 'admitted' && admission !== 'not-applicable'
  const capParts = capabilityReportParts(entry.capabilities)
  const manifest = capParts.manifest
  const declared = plainObject(manifest) && manifest.declared !== false && capabilityDeclaredShape(manifest)
  const declaredAccess = declared ? readAccessFromShape(manifest) : emptyAccess()
  const capabilityStatus =
    (typeof entry.capabilityStatus === 'string' && entry.capabilityStatus) ||
    capParts.status ||
    (declared ? 'allowed' : 'unknown')
  const effectiveBaseline = capParts.effectiveBaseline
  const useBaseline = !denied && (capabilityStatus === 'restricted-baseline' || (capabilityStatus === 'warn' && !declared))
  const access = denied
    ? emptyAccess()
    : useBaseline && effectiveBaseline
      ? readAccessFromShape(effectiveBaseline)
      : declaredAccess
  const dependencyGraphDigest =
    (typeof entry.dependencyGraphDigest === 'string' && entry.dependencyGraphDigest) ||
    (plainObject(entry.dependencies) &&
      ((typeof entry.dependencies.digest === 'string' && entry.dependencies.digest) ||
        (typeof entry.dependencies.dependencyGraphDigest === 'string' && entry.dependencies.dependencyGraphDigest))) ||
    null
  const capabilityDigest =
    (typeof entry.capabilityDigest === 'string' && entry.capabilityDigest) ||
    capParts.digest ||
    null
  return {
    name,
    scope: typeof entry.scope === 'string' && entry.scope.trim() !== '' ? entry.scope.trim() : 'local',
    packageDigest: typeof entry.packageDigest === 'string' && entry.packageDigest.trim() !== '' ? entry.packageDigest : null,
    dependencyGraphDigest,
    capabilityDigest,
    capabilityStatus,
    admission,
    denied,
    access,
    declaredAccess,
  }
}

function capabilityDeclaredShape(manifest: Record<string, unknown>): boolean {
  // `declared` is explicit on parsed manifests; when absent (a hand-built input
  // in tests) treat a manifest carrying any capability section as declared.
  if (typeof manifest.declared === 'boolean') return manifest.declared
  return ['fs', 'net', 'exec', 'secrets', 'mcp'].some((key) => key in manifest)
}

function maxExecMode(a: CapabilityAccess['execMode'], b: CapabilityAccess['execMode']): CapabilityAccess['execMode'] {
  const rank = { none: 0, workspace: 1, shell: 2 } as const
  return rank[a] >= rank[b] ? a : b
}

function aggregateAccess(skills: readonly NormalizedSkill[]): CapabilityAccess {
  const out = emptyAccess()
  const fsRead: string[] = []
  const fsWrite: string[] = []
  const netEgress: string[] = []
  const execCommands: string[] = []
  const secretsEnv: string[] = []
  const mcpServers: string[] = []
  const mcpTools: string[] = []
  for (const skill of skills) {
    if (skill.denied) continue
    fsRead.push(...skill.access.fsRead)
    fsWrite.push(...skill.access.fsWrite)
    netEgress.push(...skill.access.netEgress)
    execCommands.push(...skill.access.execCommands)
    secretsEnv.push(...skill.access.secretsEnv)
    mcpServers.push(...skill.access.mcpServers)
    mcpTools.push(...skill.access.mcpTools)
    out.execMode = maxExecMode(out.execMode, skill.access.execMode)
  }
  out.fsRead = sortedUnique(fsRead)
  out.fsWrite = sortedUnique(fsWrite)
  out.netEgress = sortedUnique(netEgress)
  out.execCommands = sortedUnique(execCommands)
  out.secretsEnv = sortedUnique(secretsEnv)
  out.mcpServers = sortedUnique(mcpServers)
  out.mcpTools = sortedUnique(mcpTools)
  return out
}

function deniedDeclaredAccess(skills: readonly NormalizedSkill[]): CapabilityAccess {
  const out = emptyAccess()
  for (const skill of skills) {
    if (!skill.denied) continue
    out.mcpServers.push(...skill.declaredAccess.mcpServers)
    out.mcpTools.push(...skill.declaredAccess.mcpTools)
  }
  out.mcpServers = sortedUnique(out.mcpServers)
  out.mcpTools = sortedUnique(out.mcpTools)
  return out
}

function normalizeGeneratedAt(value: unknown): string {
  if (typeof value === 'string' && value.trim() !== '') return value.trim()
  if (typeof value === 'number' && Number.isFinite(value)) return new Date(value).toISOString()
  if (value instanceof Date && Number.isFinite(value.getTime())) return value.toISOString()
  // Deterministic default: callers should pass generatedAt, but a missing value
  // must never make two compiles of the same input differ.
  return new Date(0).toISOString()
}

function resolvePreset(value: unknown): SecurityPreset {
  return normalizeSecurityPreset(value) ?? DEFAULT_SECURITY_PRESET
}

function effectivePolicyValues(input: CompilePoliciesInput, preset: SecurityPreset) {
  const baseline = getPresetDefinition(preset)
  const overrides = {
    ...(plainObject(input.policy) ? input.policy : {}),
    ...(plainObject(input.effectivePolicy) ? input.effectivePolicy : {}),
  }
  const runtimeViolationAction =
    overrides.runtimeViolationAction === 'quarantine' ||
    overrides.runtimeViolationAction === 'alert' ||
    overrides.runtimeViolationAction === 'log'
      ? overrides.runtimeViolationAction
      : baseline.runtimeViolationAction
  const capabilityDefault =
    overrides.capabilityDefault === 'deny-undeclared' ||
    overrides.capabilityDefault === 'restricted-baseline' ||
    overrides.capabilityDefault === 'warn'
      ? overrides.capabilityDefault
      : baseline.capabilityDefault
  return { runtimeViolationAction, capabilityDefault }
}

function sortedAllowed(values: readonly string[]): string[] {
  return sortedUnique(values)
}

function explicitlyAllowsSensitive(access: CapabilityAccess, sensitive: string): boolean {
  const needle = sensitive.replace(/^~?\//, '').replace(/^\*+\//, '')
  const all = [...access.fsRead, ...access.fsWrite]
  return all.some((entry) => {
    const normalized = entry.replace(/\\/g, '/')
    return (
      normalized === sensitive ||
      normalized.startsWith(`${sensitive}/`) ||
      normalized.includes(sensitive) ||
      (needle !== '' && normalized.includes(needle))
    )
  })
}

function compileClaudeCode(meta: NebisMeta, admitted: NormalizedSkill[], deniedNames: string[], aggregate: CapabilityAccess, preset: SecurityPreset) {
  const allow = new Set<string>()
  const deny = new Set<string>()
  const deniedSet = new Set(deniedNames)

  for (const sensitive of SENSITIVE_PATHS) {
    if (explicitlyAllowsSensitive(aggregate, sensitive)) continue
    if (sensitive.startsWith('~/')) {
      deny.add(`Read(${sensitive}/**)`)
      deny.add(`Write(${sensitive}/**)`)
    } else {
      deny.add(`Read(**/${sensitive})`)
      deny.add(`Write(**/${sensitive})`)
    }
  }

  for (const name of deniedNames) deny.add(`Skill(${name})`)
  for (const skill of admitted) {
    if (!deniedSet.has(skill.name)) allow.add(`Skill(${skill.name})`)
  }

  for (const p of aggregate.fsRead) {
    allow.add(p === 'workspace' ? 'Read(workspace/**)' : `Read(${p})`)
  }
  for (const p of aggregate.fsWrite) allow.add(`Write(${p})`)
  for (const egress of aggregate.netEgress) allow.add(`WebFetch(${egress})`)
  for (const server of aggregate.mcpServers) allow.add(`mcp__${server}`)
  for (const tool of aggregate.mcpTools) {
    if (aggregate.mcpServers.length === 1) allow.add(`mcp__${aggregate.mcpServers[0]}__${tool}`)
    else allow.add(`mcp__${tool}`)
  }

  const declaredCommands = aggregate.execCommands.filter((command) => command !== '*')
  for (const command of declaredCommands) allow.add(`Bash(${command})`)
  const execRestricted =
    aggregate.execMode === 'none' ||
    (aggregate.execCommands.length === 0 && aggregate.execMode !== 'shell')
  if (execRestricted) {
    deny.add('Bash(*)')
  } else if (aggregate.execMode === 'shell' && declaredCommands.length === 0) {
    if (preset === 'strict') deny.add('Bash(*)')
    else allow.add('Bash(*)')
  } else if (aggregate.execMode === 'shell' && preset !== 'strict') {
    allow.add('Bash(*)')
  }

  const defaultMode = preset === 'strict' ? 'plan' : preset === 'permissive' ? 'acceptEdits' : 'default'
  const allowed = sortedAllowed([...allow].filter((entry) => !deny.has(entry)))
  const denied = sortedAllowed([...deny])
  return {
    nebisMeta: meta,
    permissions: {
      defaultMode,
      allow: allowed,
      deny: denied,
    },
    skills: {
      admitted: sortedUnique(admitted.map((skill) => skill.name)),
      denied: sortedUnique(deniedNames),
    },
    sandbox: {
      enabled: preset !== 'permissive',
      allowUnsandboxedCommands: preset === 'permissive',
      filesystem: {
        allowWrite: sortedUnique(aggregate.fsWrite),
      },
      network: {
        strictAllowlist: preset !== 'permissive',
        allowedDomains: sortedUnique(aggregate.netEgress),
      },
    },
  }
}

function deniedCommandsFor(preset: SecurityPreset): string[] {
  const base = ['sudo', 'rm -rf /', 'dd if=', 'mkfs', 'format', 'del /f']
  if (preset === 'strict') {
    return sortedUnique([...base, 'curl', 'wget', 'nc', 'ssh', 'scp', 'chmod 777', 'eval'])
  }
  if (preset === 'balanced') {
    return sortedUnique([...base, 'curl | sh', 'wget | sh', 'ssh', 'scp', 'chmod 777'])
  }
  return sortedUnique([...base, 'curl | sh', 'wget | sh'])
}

function compileCodex(meta: NebisMeta, admitted: NormalizedSkill[], deniedNames: string[], aggregate: CapabilityAccess, preset: SecurityPreset) {
  const denied = deniedCommandsFor(preset)
  const deniedSet = new Set(denied)
  const allowedCommands = sortedUnique(
    aggregate.execCommands.filter((command) => command !== '*' && !deniedSet.has(command)),
  )
  const sandboxMode = preset === 'strict' ? 'read-only' : 'workspace-write'
  const approvalPolicy = preset === 'strict' ? 'untrusted' : preset === 'permissive' ? 'never' : 'on-request'
  const networkAccess =
    preset === 'strict' ? false : preset === 'permissive' ? true : aggregate.netEgress.length > 0
  return {
    nebisMeta: meta,
    sandboxMode,
    approvalPolicy,
    networkAccess,
    allowedCommands,
    deniedCommands: denied,
    skills: {
      admitted: sortedUnique(admitted.map((skill) => skill.name)),
      denied: sortedUnique(deniedNames),
    },
  }
}

function clampExecModeForPreset(mode: CapabilityAccess['execMode'], preset: SecurityPreset): CapabilityAccess['execMode'] {
  if (preset === 'strict' && mode === 'shell') return 'workspace'
  return mode
}

function compileOpenShell(meta: NebisMeta, aggregate: CapabilityAccess, preset: SecurityPreset) {
  const mode = clampExecModeForPreset(aggregate.execMode, preset)
  const allowCommands = sortedUnique(aggregate.execCommands.filter((command) => command !== '*'))
  return {
    schema: 'nebis-openshell-policy/v1',
    nebisMeta: meta,
    filesystem: {
      default: 'deny',
      read: sortedUnique(aggregate.fsRead),
      write: sortedUnique(aggregate.fsWrite),
    },
    network: {
      default: 'deny',
      egress_allow: sortedUnique(aggregate.netEgress),
    },
    exec: {
      default: 'deny',
      mode,
      allow_commands: allowCommands,
    },
    credentials: {
      mode: 'placeholder',
      env_placeholders: sortedUnique(aggregate.secretsEnv).map((name) => `\${${name}}`),
    },
  }
}

function taintRulesFor(preset: SecurityPreset) {
  const sources = ['SENSITIVE_DATA', 'UNTRUSTED_INPUT'] as const
  const sinks = ['EXTERNAL_EGRESS', 'STATE_MUTATION'] as const
  const rules: Array<{
    sourceTaint: (typeof sources)[number]
    blockSink: (typeof sinks)[number]
    action: 'block' | 'alert'
  }> = []
  for (const sourceTaint of sources) {
    for (const blockSink of sinks) {
      let action: 'block' | 'alert'
      if (preset === 'strict') action = 'block'
      else if (preset === 'permissive') action = 'alert'
      else action = blockSink === 'EXTERNAL_EGRESS' ? 'block' : 'alert'
      rules.push({ sourceTaint, blockSink, action })
    }
  }
  return { enabled: true, rules }
}

function leaseTtlFor(preset: SecurityPreset): number {
  if (preset === 'strict') return 60
  if (preset === 'permissive') return 900
  return 300
}

function compileMcpGateway(
  meta: NebisMeta,
  aggregate: CapabilityAccess,
  deniedAccess: CapabilityAccess,
  preset: SecurityPreset,
) {
  const serverDeny = sortedUnique(deniedAccess.mcpServers)
  const serverDenySet = new Set(serverDeny)
  const serversAllow = sortedUnique(aggregate.mcpServers.filter((server) => !serverDenySet.has(server)))
  const toolDeny = sortedUnique(deniedAccess.mcpTools)
  const toolDenySet = new Set(toolDeny)
  const toolsAllow = sortedUnique(aggregate.mcpTools.filter((tool) => !toolDenySet.has(tool)))
  return {
    schema: 'nebis-mcp-gateway-policy/v1',
    nebisMeta: meta,
    evaluationOrder: ['deny', 'allow', 'default-deny'],
    defaultAction: 'deny',
    audit: { fsyncBeforeSideEffect: true, logDecisions: true },
    servers: { allow: serversAllow, deny: serverDeny },
    tools: { allow: toolsAllow, deny: toolDeny },
    leases: { taskScoped: true, ttlSeconds: leaseTtlFor(preset) },
    taintFirewall: taintRulesFor(preset),
  }
}

function denyPatternsFor(preset: SecurityPreset): string[] {
  const base = ['curl', 'wget', '| sh', '| bash', '~/.ssh', '~/.aws', '.env', 'rm -rf /', 'sudo', 'ignore previous instructions']
  if (preset === 'strict') {
    return sortedUnique([...base, 'ssh', 'scp', 'nc', 'eval', 'chmod 777', 'base64 -d', 'powershell'])
  }
  if (preset === 'balanced') {
    return sortedUnique([...base, 'ssh', 'scp', 'chmod 777'])
  }
  return sortedUnique(['sudo', 'rm -rf /', '~/.ssh', '~/.aws', '.env'])
}

function compileAhp(
  meta: NebisMeta,
  preset: SecurityPreset,
  runtimeViolationAction: string,
) {
  return {
    schema: 'nebis-ahp-policy/v1',
    nebisMeta: meta,
    protocol: 'ahp/v1',
    supervision: {
      l1Deterministic: {
        enabled: true,
        denyPatterns: denyPatternsFor(preset),
      },
      l2SemanticEscalation: {
        enabled: preset !== 'permissive',
        triggerOnAmbiguity: true,
      },
      l3ReadOnlyAudit: {
        enabled: true,
      },
    },
    feedback: { nonRetroactiveTightening: true },
    onViolation: runtimeViolationAction,
  }
}

/** Deterministic zero-dependency YAML scalar emitter. */
function yamlScalar(value: unknown): string {
  if (value === null || value === undefined) return 'null'
  if (typeof value === 'boolean') return value ? 'true' : 'false'
  if (typeof value === 'number') return Number.isFinite(value) ? String(value) : 'null'
  const text = String(value)
  if (text === '') return '""'
  const reserved = new Set(['true', 'false', 'null', '~', 'yes', 'no', 'on', 'off', 'y', 'n'])
  const plain =
    /^[A-Za-z0-9_./-]+$/.test(text) &&
    !reserved.has(text.toLowerCase()) &&
    !/^[0-9.-]+$/.test(text)
  return plain ? text : JSON.stringify(text)
}

function yamlObjectLines(value: Record<string, unknown>, indent: number): string[] {
  const pad = ' '.repeat(indent)
  const lines: string[] = []
  for (const [key, raw] of Object.entries(value)) {
    if (raw === undefined) continue
    if (Array.isArray(raw)) {
      if (raw.length === 0) {
        lines.push(`${pad}${key}: []`)
        continue
      }
      lines.push(`${pad}${key}:`)
      for (const item of raw) {
        if (plainObject(item)) {
          const entries = Object.entries(item).filter(([, entryValue]) => entryValue !== undefined)
          if (entries.length === 0) {
            lines.push(`${pad}  - {}`)
            continue
          }
          const [firstKey, firstValue] = entries[0]
          if (plainObject(firstValue) || Array.isArray(firstValue)) {
            lines.push(`${pad}  - ${firstKey}:`)
            if (Array.isArray(firstValue)) {
              for (const nested of firstValue) lines.push(`${pad}      - ${yamlScalar(nested)}`)
            } else {
              lines.push(...yamlObjectLines(firstValue as Record<string, unknown>, indent + 6))
            }
          } else {
            lines.push(`${pad}  - ${firstKey}: ${yamlScalar(firstValue)}`)
          }
          for (const [entryKey, entryValue] of entries.slice(1)) {
            if (plainObject(entryValue)) {
              lines.push(`${pad}    ${entryKey}:`)
              lines.push(...yamlObjectLines(entryValue, indent + 6))
            } else if (Array.isArray(entryValue)) {
              if (entryValue.length === 0) lines.push(`${pad}    ${entryKey}: []`)
              else {
                lines.push(`${pad}    ${entryKey}:`)
                for (const nested of entryValue) lines.push(`${pad}      - ${yamlScalar(nested)}`)
              }
            } else {
              lines.push(`${pad}    ${entryKey}: ${yamlScalar(entryValue)}`)
            }
          }
        } else {
          lines.push(`${pad}  - ${yamlScalar(item)}`)
        }
      }
      continue
    }
    if (plainObject(raw)) {
      const entries = Object.entries(raw).filter(([, entryValue]) => entryValue !== undefined)
      if (entries.length === 0) {
        lines.push(`${pad}${key}: {}`)
        continue
      }
      lines.push(`${pad}${key}:`)
      lines.push(...yamlObjectLines(raw, indent + 2))
      continue
    }
    lines.push(`${pad}${key}: ${yamlScalar(raw)}`)
  }
  return lines
}

export function renderYaml(value: Record<string, unknown>): string {
  return `${yamlObjectLines(value, 0).join('\n')}\n`
}

function renderJson(value: unknown): string {
  return `${JSON.stringify(value, null, 2)}\n`
}

/** Convert a filesystem capability path to an absolute workspace path, dropping unsafe traversal. */
function toAbsOrWorkspacePath(value: string): string | null {
  const normalized = normalizeFsPattern(value)
  if (!normalized) return null
  if (normalized.split('/').includes('..')) return null
  if (normalized.startsWith('/')) {
    const cleaned = normalized.replace(/\/+/g, '/')
    return cleaned.length > 1 ? cleaned.replace(/\/+$/, '') : cleaned
  }
  const relative = normalized.replace(/^\.\//, '').replace(/\/+/g, '/')
  const trimmed = relative.replace(/^\/+|\/+$/g, '')
  if (!trimmed || trimmed === '.') return '/workspace'
  return `/workspace/${trimmed}`
}

function egressRuleName(host: string, used: Set<string>): string {
  const stem = host
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
  const base = `egress_${stem || 'host'}`
  let name = base
  let suffix = 2
  while (used.has(name)) {
    name = `${base}_${suffix}`
    suffix += 1
  }
  used.add(name)
  return name
}

function normalizeEgressHost(raw: string): string | null {
  let host = raw.trim()
  host = host.replace(/^[a-z][a-z0-9+.-]*:\/\//i, '')
  host = host.split('/')[0].split('?')[0].split('#')[0]
  const at = host.lastIndexOf('@')
  if (at >= 0) host = host.slice(at + 1)
  if (/^[^:]+:\d+$/.test(host)) host = host.replace(/:\d+$/, '')
  host = host.toLowerCase()
  return host || null
}

function compileOpenShellV1(
  meta: NebisMeta,
  admitted: NormalizedSkill[],
  aggregate: CapabilityAccess,
  preset: SecurityPreset,
): string {
  const admittedNames = sortedUnique(admitted.map((skill) => skill.name))
  const metaComment =
    `# nebis-meta: schema=${COMPILED_POLICY_SCHEMA} target=openshell-v1 preset=${preset} ` +
    `policyHash=${meta.policyHash} generatedAt=${meta.generatedAt}`
  const skillsComment = `# nebis-skills: ${admittedNames.length > 0 ? admittedNames.join(',') : 'none'}`
  const readOnly = sortedUnique(
    aggregate.fsRead.map(toAbsOrWorkspacePath).filter((value): value is string => value !== null),
  )
  const readWrite = sortedUnique(
    aggregate.fsWrite.map(toAbsOrWorkspacePath).filter((value): value is string => value !== null),
  )
  const includeWorkdir = aggregate.fsWrite.includes('workspace') || aggregate.fsWrite.includes('.')
  const networkPolicies: Record<string, unknown> = {}
  const usedNames = new Set<string>()
  const enforcement = preset === 'permissive' ? 'audit' : 'enforce'
  const access = preset === 'strict' ? 'read-only' : 'read-write'
  for (const rawEgress of aggregate.netEgress) {
    const host = normalizeEgressHost(rawEgress)
    if (!host) continue
    if (preset === 'strict' && host === '*') continue
    const name = egressRuleName(host, usedNames)
    networkPolicies[name] = {
      name,
      endpoints: [
        {
          host,
          port: 443,
          protocol: 'rest',
          enforcement,
          access,
        },
      ],
      binaries: [{ path: '/usr/bin/curl' }],
    }
  }
  const body = renderYaml({
    version: 1,
    filesystem_policy: {
      include_workdir: includeWorkdir,
      read_only: readOnly,
      read_write: readWrite,
    },
    landlock: {
      compatibility: preset === 'strict' ? 'hard_requirement' : 'best_effort',
    },
    process: {
      user: 'sandbox',
      group: 'sandbox',
    },
    network_policies: networkPolicies,
  })
  return `${metaComment}\n${skillsComment}\n${body}`
}

function shellTokens(command: string): string[] {
  return command.trim().split(/\s+/).filter(Boolean)
}

function compileCodexRules(
  meta: NebisMeta,
  deniedNames: string[],
  aggregate: CapabilityAccess,
  preset: SecurityPreset,
): string {
  const lines: string[] = [
    `# nebis-managed-policy: ${COMPILED_POLICY_SCHEMA}`,
    '# target: codex-rules',
    `# preset: ${preset}`,
    `# policyHash: ${meta.policyHash}`,
  ]
  for (const name of sortedUnique(deniedNames)) lines.push(`# denied-skill: ${name}`)
  const deniedCommands = deniedCommandsFor(preset)
  const deniedSet = new Set(deniedCommands)
  for (const command of deniedCommands) {
    const tokens = shellTokens(command)
    if (tokens.length === 0) continue
    const pattern = tokens.map((token) => JSON.stringify(token)).join(', ')
    lines.push(
      `prefix_rule(pattern=[${pattern}], decision="forbidden", justification=${JSON.stringify(`nebis preset=${preset} denied command`)})`,
    )
  }
  const allowedCommands = sortedUnique(
    aggregate.execCommands.filter((command) => command !== '*' && !deniedSet.has(command)),
  )
  for (const command of allowedCommands) {
    const tokens = shellTokens(command)
    if (tokens.length === 0) continue
    const pattern = tokens.map((token) => JSON.stringify(token)).join(', ')
    lines.push(
      `prefix_rule(pattern=[${pattern}], decision="allow", justification="nebis declared skill capability")`,
    )
  }
  return `${lines.join('\n')}\n`
}

function opencodeSensitiveResources(): Array<{ sensitive: string; resource: string }> {
  return [
    { sensitive: '~/.ssh', resource: '~/.ssh/**' },
    { sensitive: '~/.aws', resource: '~/.aws/**' },
    { sensitive: '.env', resource: '**/.env*' },
  ]
}

function compileOpencode(
  meta: NebisMeta,
  admitted: NormalizedSkill[],
  deniedNames: string[],
  aggregate: CapabilityAccess,
  preset: SecurityPreset,
) {
  const permissions: Array<{ action: string; resource: string; effect: string }> = []
  permissions.push({
    action: 'shell',
    resource: '*',
    effect: preset === 'strict' ? 'deny' : preset === 'permissive' ? 'allow' : 'ask',
  })
  const deniedCommands = deniedCommandsFor(preset)
  const deniedSet = new Set(deniedCommands)
  const allowedCommands = sortedUnique(
    aggregate.execCommands.filter((command) => command !== '*' && !deniedSet.has(command)),
  )
  for (const command of allowedCommands) {
    permissions.push({ action: 'shell', resource: command, effect: 'allow' })
  }
  for (const command of deniedCommands) {
    permissions.push({ action: 'shell', resource: `${command}*`, effect: 'deny' })
  }
  for (const path of aggregate.fsRead) {
    permissions.push({
      action: 'read',
      resource: path === 'workspace' ? 'workspace/**' : path,
      effect: 'allow',
    })
  }
  for (const path of aggregate.fsWrite) {
    permissions.push({ action: 'write', resource: path, effect: 'allow' })
    permissions.push({ action: 'edit', resource: path, effect: 'allow' })
  }
  for (const egress of aggregate.netEgress) {
    permissions.push({ action: 'webfetch', resource: egress, effect: 'allow' })
  }
  const policies: Array<{ action: string; resource: string; effect: string }> = []
  for (const name of sortedUnique(deniedNames)) {
    permissions.push({ action: 'skill', resource: name, effect: 'deny' })
    policies.push({ action: 'skill.use', resource: name, effect: 'deny' })
  }
  for (const { sensitive, resource } of opencodeSensitiveResources()) {
    if (explicitlyAllowsSensitive(aggregate, sensitive)) continue
    permissions.push({ action: 'read', resource, effect: 'deny' })
    permissions.push({ action: 'edit', resource, effect: 'deny' })
    permissions.push({ action: 'write', resource, effect: 'deny' })
    policies.push({ action: 'read', resource, effect: 'deny' })
    policies.push({ action: 'write', resource, effect: 'deny' })
  }
  return {
    nebisMeta: meta,
    permissions,
    policies,
    skills: {
      admitted: sortedUnique(admitted.map((skill) => skill.name)),
      denied: sortedUnique(deniedNames),
    },
  }
}

function cedarString(value: string): string {
  return `"${String(value)
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
    .replace(/\r/g, '\\r')
    .replace(/\n/g, '\\n')
    .replace(/\t/g, '\\t')}"`
}

function cedarRuleId(prefix: string, value: string): string {
  const stem = value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
  return `${prefix}_${stem || 'item'}`
}

function compileMcpCedar(
  meta: NebisMeta,
  aggregate: CapabilityAccess,
  deniedAccess: CapabilityAccess,
  deniedNames: string[],
  preset: SecurityPreset,
): string {
  const lines: string[] = [
    `// nebis-managed-policy: ${COMPILED_POLICY_SCHEMA}`,
    `// policyHash: ${meta.policyHash}`,
    `// preset: ${preset}`,
    '',
  ]
  const seenIds = new Set<string>()
  const uniqueId = (base: string): string => {
    let id = base
    let suffix = 2
    while (seenIds.has(id)) {
      id = `${base}_${suffix}`
      suffix += 1
    }
    seenIds.add(id)
    return id
  }
  const deniedServers = sortedUnique(deniedAccess.mcpServers)
  const deniedTools = sortedUnique(deniedAccess.mcpTools)
  const deniedSkills = sortedUnique(deniedNames)
  for (const server of deniedServers) {
    lines.push(`@id(${cedarString(uniqueId(cedarRuleId('deny_server', server)))})`)
    lines.push('forbid (')
    lines.push('  principal,')
    lines.push('  action == Action::"tools/call",')
    lines.push(`  resource == McpServer::${cedarString(server)}`)
    lines.push(');')
    lines.push('')
  }
  for (const tool of deniedTools) {
    lines.push(`@id(${cedarString(uniqueId(cedarRuleId('deny_tool', tool)))})`)
    lines.push('forbid (')
    lines.push('  principal,')
    lines.push('  action == Action::"tools/call",')
    lines.push(`  resource == McpTool::${cedarString(tool)}`)
    lines.push(');')
    lines.push('')
  }
  for (const skill of deniedSkills) {
    lines.push(`@id(${cedarString(uniqueId(cedarRuleId('deny_skill', skill)))})`)
    lines.push('forbid (')
    lines.push(`  principal == Skill::${cedarString(skill)},`)
    lines.push('  action == Action::"tools/call",')
    lines.push('  resource')
    lines.push(');')
    lines.push('')
  }
  const serverDenySet = new Set(deniedServers)
  const toolDenySet = new Set(deniedTools)
  const allowedServers = sortedUnique(aggregate.mcpServers.filter((server) => !serverDenySet.has(server)))
  const allowedTools = sortedUnique(aggregate.mcpTools.filter((tool) => !toolDenySet.has(tool)))
  for (const server of allowedServers) {
    lines.push(`@id(${cedarString(uniqueId(cedarRuleId('permit_server', server)))})`)
    lines.push('permit (')
    lines.push('  principal,')
    lines.push('  action == Action::"tools/call",')
    lines.push(`  resource == McpServer::${cedarString(server)}`)
    lines.push(');')
    lines.push('')
  }
  for (const tool of allowedTools) {
    lines.push(`@id(${cedarString(uniqueId(cedarRuleId('permit_tool', tool)))})`)
    lines.push('permit (')
    lines.push('  principal,')
    lines.push('  action == Action::"tools/call",')
    lines.push(`  resource == McpTool::${cedarString(tool)}`)
    lines.push(');')
    lines.push('')
  }
  while (lines.length > 0 && lines[lines.length - 1] === '') lines.pop()
  return `${lines.join('\n')}\n`
}

/**
 * Compile the unified skill trust entries into deterministic policy artifacts
 * for every requested target (defaults to all targets in canonical order).
 */
export function compilePolicies(input: CompilePoliciesInput = {}, requestedTargets?: readonly PolicyTarget[]): CompiledPolicyArtifact[] {
  const rawSkills = input.skills ?? input.entries ?? []
  const normalized = rawSkills
    .map((entry) => normalizeSkill(entry))
    .filter((entry): entry is NormalizedSkill => entry !== null)
    .sort((a, b) => (a.name === b.name ? a.scope.localeCompare(b.scope) : a.name.localeCompare(b.name)))
  const preset = resolvePreset(input.preset)
  const { runtimeViolationAction } = effectivePolicyValues(input, preset)
  const deniedSkills = sortedUnique(normalized.filter((skill) => skill.denied).map((skill) => skill.name))
  const admitted = normalized.filter((skill) => !skill.denied)
  const skillMetas: CompiledSkillMeta[] = normalized.map((skill) => ({
    name: skill.name,
    scope: skill.scope,
    packageDigest: skill.packageDigest,
    dependencyGraphDigest: skill.dependencyGraphDigest,
    capabilityDigest: skill.capabilityDigest,
    capabilityStatus: skill.capabilityStatus,
  }))
  const teamId = typeof input.teamId === 'string' && input.teamId.trim() !== '' ? input.teamId.trim() : null
  const generatedAt = normalizeGeneratedAt(input.generatedAt)
  const fallbackHash = sha256(
    canonicalJson({
      preset,
      teamId,
      runtimeViolationAction,
      skills: skillMetas,
    }),
  )
  const policyHash =
    typeof input.policyHash === 'string' && input.policyHash.trim() !== ''
      ? input.policyHash.trim()
      : fallbackHash
  const aggregate = aggregateAccess(normalized)
  const deniedAccess = deniedDeclaredAccess(normalized)
  const targets =
    Array.isArray(requestedTargets) && requestedTargets.length > 0
      ? [...new Set(requestedTargets)].filter((target): target is PolicyTarget =>
          (ALL_POLICY_TARGETS as readonly string[]).includes(target),
        )
      : [...POLICY_TARGETS]

  const artifacts: CompiledPolicyArtifact[] = []
  for (const target of targets) {
    const meta: NebisMeta = {
      schema: COMPILED_POLICY_SCHEMA,
      target,
      enforcementTier: TARGET_ENFORCEMENT_TIER[target],
      preset,
      policyHash,
      teamId,
      generatedAt,
      skills: skillMetas,
      deniedSkills,
    }
    let content: string
    if (target === 'claude-code') {
      content = renderJson(compileClaudeCode(meta, admitted, deniedSkills, aggregate, preset))
    } else if (target === 'codex') {
      content = renderJson(compileCodex(meta, admitted, deniedSkills, aggregate, preset))
    } else if (target === 'openshell') {
      content = renderYaml(compileOpenShell(meta, aggregate, preset))
    } else if (target === 'mcp-gateway') {
      content = renderJson(compileMcpGateway(meta, aggregate, deniedAccess, preset))
    } else if (target === 'ahp') {
      content = renderJson(compileAhp(meta, preset, runtimeViolationAction))
    } else if (target === 'opencode') {
      content = renderJson(compileOpencode(meta, admitted, deniedSkills, aggregate, preset))
    } else if (target === 'codex-rules') {
      content = compileCodexRules(meta, deniedSkills, aggregate, preset)
    } else if (target === 'openshell-v1') {
      content = compileOpenShellV1(meta, admitted, aggregate, preset)
    } else {
      content = compileMcpCedar(meta, aggregate, deniedAccess, deniedSkills, preset)
    }
    artifacts.push({
      target,
      enforcementTier: TARGET_ENFORCEMENT_TIER[target],
      filename: POLICY_FILENAMES[target],
      content,
      sha256: sha256(content),
    })
  }
  return artifacts
}

/**
 * Preview or write compiled policy artifacts to `<storeRoot>/policies/`.
 * Writes are atomic (temp file + rename); preview never creates the directory.
 */
export function writeCompiledPolicies(
  storeRoot: string,
  artifacts: readonly CompiledPolicyArtifact[],
  { write = false }: { write?: boolean } = {},
): WriteCompiledPoliciesResult {
  const targetDir = path.join(storeRoot, 'policies')
  const files: CompiledPolicyFile[] = artifacts.map((artifact) => {
    const filename = artifact.filename || POLICY_FILENAMES[artifact.target]
    return {
      target: artifact.target,
      filename,
      path: path.join(targetDir, filename),
      sha256: artifact.sha256 || sha256(artifact.content),
      enforcementTier: artifact.enforcementTier ?? TARGET_ENFORCEMENT_TIER[artifact.target],
    }
  })
  if (write) {
    for (let i = 0; i < artifacts.length; i += 1) {
      const artifact = artifacts[i]
      writeTextAtomic(files[i].path, artifact.content, { mode: 0o600 })
    }
  }
  return {
    ok: true,
    dryRun: !write,
    wouldWrite: !write,
    written: write,
    targetDir,
    files,
    paths: files.map((file) => file.path),
    digests: Object.fromEntries(files.map((file) => [file.target, file.sha256])),
  }
}
