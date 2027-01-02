/**
 * Per-skill trust diagnostics shared by doctor, export and team validation.
 *
 * This module only reads files and delegates every cryptographic, manifest,
 * structural and static check to the existing primitives. It never writes,
 * calls the network, or claims runtime conformance: C4 is always `unobserved`.
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { buildAdmissionResult } from './admission-result.js'
import { loadConfig } from './cli-core.js'
import { detectEnforcementTier } from './policy-compiler.js'
import { DEFAULT_SECURITY_PRESET, getPresetDefinition, normalizeSecurityPreset, stricterPreset } from './policy-presets.js'
import { localPathIn } from './publish-gates.js'
import { evaluateRuntimeEvidence, readIngestedRuntimeEvidence } from './runtime-evidence.js'
import { hasRuleBypassText, secondControlLayer } from './risk.js'
import { findSecrets } from './secrets.js'
import { evaluateSkillCapabilities, parseSkillCapabilities } from './skill-capabilities.js'
import { analyzeSkillDependencies, verifyDependencyClosure } from './skill-deps.js'
import type { DependencyClosureNode } from './skill-deps.js'
import { readSkillLock, verifySkillLock } from './skill-lock.js'
import { computeSkillPackage } from './skill-package.js'
import { SKILL_QUARANTINE_FORMAT, readQuarantinedSkills } from './skill-quarantine.js'
import { layout, listSkills, orphanSkillDirs, skillDir } from './store.js'
import { findRevocation, loadTeamNode, manifestRevocations, readManifest, readTeamSkills, revocationTimeOf, revocationUpdatedAt, teamForConfig, teamPolicyHash } from './team.js'
import { verifyTeamNodeSignatureResult } from './team-signature.js'
import { stricterRevocationMaxAgeHours } from './team-policy.js'
import { conflictMarker, oneLine, sha256 } from './util.js'
import { ValidationError, assertSkillFrontmatter } from './validate.js'
import type { TeamManifestData, TeamNode, TeamProblem, TeamRevoked, TeamSkill } from './team.js'
import type { CanonicalTeamPolicy, TeamSkillExemption } from './team-policy.js'
import type { SignatureKeyIdStatus, SignatureProblem } from './team-signature.js'
import type { RuntimeSkillEvaluation } from './runtime-evidence.js'
import type { QuarantineRecord } from './skill-quarantine.js'

export const TRUST_SCHEMA = 1
export const ADMISSIONS = Object.freeze(['admitted', 'denied', 'excluded', 'unknown', 'not-applicable'])

/**
 * Skills the kernel should not hand to an agent.
 *
 * The proposal path caps a body at 256 KiB; a skill that predates that cap (or
 * was written by hand) can still be enormous or not even be text. Neither is a
 * skill an agent can use, and both are invisible from `skills`, which only
 * lists names.
 */
export const MAX_SKILL_BYTES = 256 * 1024

export type SkillFileProblem = 'no-skill-md' | 'oversized' | 'not-utf8' | 'bad-frontmatter'

export interface SkillFileIssue {
  scope: string
  name: string
  bytes: number
  problem: SkillFileProblem
  detail: string
}

export function skillFileIssues(cwd: string, { home }: { home?: string } = {}): SkillFileIssue[] {
  const issues: SkillFileIssue[] = []
  const opts = home === undefined ? { cwd } : { cwd, home }
  for (const scope of ['project', 'user', 'builtin']) {
    // A directory with no SKILL.md is not a skill, but leaving it unreported
    // means a hand-created one (or an interrupted write) is invisible.
    for (const name of orphanSkillDirs(scope, opts)) {
      issues.push({ scope, name, bytes: 0, problem: 'no-skill-md', detail: 'no SKILL.md in this directory' })
    }
    for (const name of listSkills(scope, opts)) {
      const file = path.join(skillDir(scope, name, opts), 'SKILL.md')
      let bytes: Buffer
      try {
        bytes = fs.readFileSync(file)
      } catch {
        continue
      }
      // `detail` is the sentence the text view prints, carried in the JSON so the
      // machine-readable view says the same thing instead of only encoding it in
      // `problem: "not-utf8"`.
      const entry = { scope, name, bytes: bytes.length }
      // One problem per skill: a 300 KiB non-UTF-8 body is reported by its size
      // and encoding, not three times over. The listing prints one line each.
      if (bytes.length > MAX_SKILL_BYTES) {
        issues.push({ ...entry, problem: 'oversized', detail: `${bytes.length} bytes (limit ${MAX_SKILL_BYTES})` })
        continue
      }
      let decoded: string | null = null
      try {
        decoded = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
      } catch {
        decoded = null
      }
      if (decoded === null) {
        issues.push({ ...entry, problem: 'not-utf8', detail: 'not valid UTF-8' })
        continue
      }
      // A conflict is one problem with a file and a line number, reported by
      // `defects.mergeConflicts`; listing the same merge here as an unusable
      // skill too would count one file twice and hide which is the cause.
      if (conflictMarker(decoded, { skipFenced: true }) > 0) continue

      // A SKILL.md that loads as text but has no usable frontmatter is just as
      // unusable to the agent as one that is not UTF-8 — and it used to pass here
      // and then be *exported*, so `.agents/skills/<name>` pointed at a skill no
      // host would load. `assertSkillFrontmatter` guards every write; this is the
      // read-side check for a file that got in another way (hand-written, copied,
      // or written before the rule existed).
      try {
        assertSkillFrontmatter(decoded, { expectedName: name, label: `${name} SKILL.md` })
      } catch (err) {
        // Only a validation refusal is a content problem. A `ReferenceError` here
        // once got recorded as `bad-frontmatter` for every skill in the store,
        // because the import was missing and the catch was wide.
        if (!(err instanceof ValidationError)) throw err
        issues.push({ ...entry, problem: 'bad-frontmatter', detail: err.message })
      }
    }
  }
  return issues
}

/** One normalized problem on a skill or its source. */
export interface SkillTrustProblem {
  code: string
  file: string
  detail: string
  [key: string]: unknown
}

/** A heuristic finding that does not identify the file it came from. */
export interface StaticFinding {
  code: string
  severity: string
  source: string
  detail: string
  file?: string
}

export interface SkillDeclarationField {
  name: string
  syntax: string
  mapping: string
}

export interface SkillDeclarations {
  status: string
  fields: SkillDeclarationField[]
  reasons: SkillTrustProblem[]
}

export interface SkillTrustChecks {
  releaseSignature: string
  digest: string
  policy: string
  frontmatter: string
  staticFindings: StaticFinding[]
  runtimeConformance: string
  [key: string]: unknown
}

export interface SkillExemptionRecord {
  code: string
  status: string
  approvedBy: string
  approvedAt: string
  expiresAt: string
  ticket?: string
  reason: string
}

export interface SkillDependencyReport {
  digest: string
  deterministicCount: number
  heuristicCount: number
  deterministic: unknown
  heuristic: unknown[]
  transitiveSkills?: string[]
}

export interface SkillCapabilityReport {
  status: string
  declared: boolean
  source: string
  digest: string
  effectiveBaseline: unknown
  manifest: unknown
}

export type SkillTrustSkill = {
  skill: string
  scope: string
  path: string
  status: string
  admission: string
  checks: SkillTrustChecks
  declarations: { status: string; fields: SkillDeclarationField[] }
  exemptions: SkillExemptionRecord[]
  skillSha256?: string | null
  packageDigest?: string | null
  packageCoverage?: string
  packageFiles?: number
  dependencies?: SkillDependencyReport
  capabilities?: SkillCapabilityReport
  lockStatus?: string
  dependencyGraphDigest?: string
  capabilitySummary?: string
  quarantined?: boolean
  quarantineReason?: string | null
  quarantine?: QuarantineRecord | null
  runtimeViolations?: unknown[]
  advisoryFindings?: unknown[]
  reasons: SkillTrustProblem[]
  [key: string]: unknown
}

export interface SkillTrustSource {
  kind: string
  root: string
  manifestId: string | null
  manifestVersion: string | null
  publishedAt?: string | null
  revocationUpdatedAt?: string | null
  revocationMaxAgeHours?: number
  policyHash: string | null
  usable: boolean
  signatureKeyId: string | null
  signatureFingerprint?: string | null
  signatureKeyIdStatus?: SignatureKeyIdStatus | null
  problems: SkillTrustProblem[]
  [key: string]: unknown
}

export interface SkillTrustSummary {
  total: number
  admitted: number
  denied: number
  excluded: number
  unknown: number
  notApplicable: number
  withStaticFindings: number
  [key: string]: unknown
}

export interface SkillTrustReport {
  schema: number
  scope: string
  ok: boolean
  source: SkillTrustSource
  summary: SkillTrustSummary
  skills: SkillTrustSkill[]
  admissionResult?: unknown
  enforcementTier?: string
  advisoryFindings?: unknown[]
  runtimeEvidenceDigest?: string | null
  [key: string]: unknown
}

export interface BlockingWarning {
  code: string
  file: string
  detail: string
}

export interface BlockingConclusion {
  ok: boolean
  deniedSkills: string[]
  unknownSkills: string[]
  revokedSkills?: string[]
  blockingReasons: string[]
  warnings: BlockingWarning[]
}

export interface SkillTrustViewLike {
  team?: SkillTrustReport | null
  local?: SkillTrustReport[]
}

interface ProblemLike {
  kind?: string
  code?: string
  file?: unknown
  detail?: unknown
}

interface TeamNodeLike {
  usable?: boolean
  effectivePolicy?: CanonicalTeamPolicy | null
  problems?: TeamProblem[]
  skills?: TeamSkill[]
  revoked?: TeamRevoked[]
}

/** The one admitted team-skill view consumed by recall, skills, trace and MCP. */
export interface AdmittedTeamSkillsView {
  configured: boolean
  report: SkillTrustReport | null
  blocking: BlockingConclusion
  /** Admitted team skills in source order (from the loaded team snapshot). */
  admitted: TeamSkill[]
  /** Names of skills the diagnosis denied/excluded/left unknown. */
  denied: string[]
  excluded: string[]
  unknown: string[]
  /** Admitted content digests keyed by skill name (for post-admission checks). */
  contentDigests: Record<string, string>
}

export interface QuarantineSimulation {
  scope?: string
  skill: string
  quarantined: boolean
  reason?: string
}

export interface DiagnoseTeamSkillsOptions {
  root?: string
  cwd?: string
  preset?: string
  revocationMaxAgeHours?: number
  simulateQuarantine?: QuarantineSimulation | readonly QuarantineSimulation[]
  /** Pre-loaded manifest; `undefined` loads it from `root`. Team-layer data, narrowed below. */
  manifest?: unknown
  effectivePolicy?: unknown
  sourceProblems?: TeamProblem[]
  loadedSkills?: TeamSkill[]
  skillProblems?: TeamProblem[]
  node?: unknown
  signature?: {
    status?: string
    problem?: SignatureProblem | null
    signerKeyId?: string | null
    signerFingerprint?: string | null
    keyIdStatus?: SignatureKeyIdStatus | null
  } | null
  home?: string
  env?: NodeJS.ProcessEnv
  now?: number
}

export interface DiagnoseLocalSkillsOptions {
  cwd?: string
  home?: string
  scopes?: string[]
  preset?: string
  simulateQuarantine?: QuarantineSimulation | readonly QuarantineSimulation[]
}

interface AdmissionInput {
  status: string
  reasons: SkillTrustProblem[]
  checks: SkillTrustChecks
  manifestKnown: boolean
  sigStatus: string
  policyUnknown: boolean
}

const KNOWN_FIELDS = new Set([
  'name', 'description', 'tier', 'tags', 'aliases', 'keywords',
  'stack', 'paths', 'taskTypes', 'os', 'languages',
])
const LIST_FIELDS = new Set(['tags', 'aliases', 'keywords', 'stack', 'paths', 'taskTypes', 'os', 'languages'])
const TIERS = new Set(['core', 'domain', 'case'])

const SKILL_PROBLEM_KINDS = new Set([
  'skill-name', 'skill-missing', 'skill-oversized', 'skill-encoding',
  'skill-frontmatter', 'skill-conflict', 'skill-digest-mismatch', 'skill-digest-missing',
  'skill-package-invalid', 'skill-package-digest-mismatch', 'skill-package-digest-missing',
])
const SIGNATURE_CODES = new Set([
  'signature-missing',
  'signature-invalid',
  'signature-untrusted',
  'signature-denied',
  'signature-key-mismatch',
  'signature-key-id-invalid',
])
const HARD_REASON_CODES = new Set([
  'skill-name', 'skill-missing', 'skill-oversized', 'skill-encoding',
  'skill-frontmatter', 'skill-conflict', 'skill-digest-mismatch', 'skill-digest-missing',
  'skill-package-invalid', 'skill-package-digest-mismatch', 'skill-package-digest-missing',
  'signature-missing', 'signature-invalid', 'signature-untrusted', 'signature-denied',
  'signature-key-mismatch', 'signature-key-id-invalid',
  'skill-not-allowed', 'skill-denylisted',
  'secret', 'local-path', 'static-finding-blocked',
  'capability-undeclared', 'capability-wildcard-denied',
  'skill-lock-unpinned', 'skill-lock-corrupt', 'skill-lock-missing',
  'skill-lock-package-drift', 'skill-lock-dependency-drift', 'skill-lock-capability-drift',
  'skill-lock-content-drift', 'skill-lock-drift',
  'skill-quarantined',
  'dependency-node-quarantined', 'dependency-node-denied',
  'dependency-node-drifted', 'dependency-node-missing', 'dependency-cycle',
  'no-skill-md', 'oversized', 'not-utf8', 'bad-frontmatter',
])

function isDirectory(value: string) {
  try {
    return fs.statSync(value).isDirectory()
  } catch {
    return false
  }
}

function relFile(root: string, file: unknown): string {
  if (typeof file !== 'string' || file === '') return file as string
  const rel = path.relative(root, file)
  return rel === '' || rel.startsWith('..') || path.isAbsolute(rel)
    ? file
    : rel.split(path.sep).join('/')
}

function problemOf(item: ProblemLike, root: string): SkillTrustProblem {
  return {
    code: (item.kind ?? item.code) as string,
    file: relFile(root, item.file) ?? (item.code as string),
    detail: item.detail as string,
  }
}

function dedupeProblems(list: SkillTrustProblem[]): SkillTrustProblem[] {
  const seen = new Set<string>()
  const out: SkillTrustProblem[] = []
  for (const item of list) {
    const key = `${item.code}\u0000${item.file ?? ''}\u0000${item.detail ?? ''}`
    if (seen.has(key)) continue
    seen.add(key)
    out.push(item)
  }
  return out
}

function skillNameFromProblem(item: ProblemLike, root: string): string | null {
  const file = typeof item?.file === 'string' ? item.file : ''
  if (!file) return null
  const rel = path.relative(root, file).split(path.sep).join('/')
  const match = /^skills\/([^/]+)\/SKILL\.md$/.exec(rel)
  return match ? match[1] : null
}

/**
 * Attribute a problem to a skill by name even when the file lives in an
 * inherited parent root (`../parent/skills/<name>/SKILL.md`). Problems that do
 * not point at a skill body stay source-level.
 */
function problemSkillName(item: ProblemLike, root: string): string | null {
  const direct = skillNameFromProblem(item, root)
  if (direct) return direct
  const file = typeof item?.file === 'string' ? item.file.replace(/\\/g, '/') : ''
  const match = /(?:^|\/)skills\/([^/]+)\/SKILL\.md$/.exec(file)
  return match ? match[1] : null
}

/**
 * Read a team skill body for diagnostics only, without following symlinks or
 * escaping the team root. Validation of size/encoding/frontmatter stays in
 * readTeamSkills; this helper only supplies text when a skill was skipped.
 */
function readTeamSkillText(root: string, name: string, rootReal: string | null = null): string | null {
  const dir = path.join(root, 'skills', name)
  const file = path.join(dir, 'SKILL.md')
  try {
    const resolvedRoot = rootReal ?? fs.realpathSync(root)
    const dirStat = fs.lstatSync(dir)
    const fileStat = fs.lstatSync(file)
    if (dirStat.isSymbolicLink() || fileStat.isSymbolicLink() || !fileStat.isFile()) return null
    const realFile = fs.realpathSync(file)
    const rel = path.relative(resolvedRoot, realFile)
    if (rel.startsWith('..') || path.isAbsolute(rel)) return null
    const bytes = fs.readFileSync(file)
    if (bytes.length > MAX_SKILL_BYTES) return null
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  } catch {
    return null
  }
}

function stripQuotes(value: unknown): string {
  const trimmed = String(value ?? '').trim()
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    return trimmed.slice(1, -1)
  }
  return trimmed
}

function listSyntaxValid(value: unknown): boolean {
  const trimmed = String(value ?? '').trim()
  if (trimmed.startsWith('[')) return trimmed.endsWith(']')
  if (trimmed.startsWith('"')) return trimmed.endsWith('"') && trimmed.length >= 2
  if (trimmed.startsWith("'")) return trimmed.endsWith("'") && trimmed.length >= 2
  return true
}

function parseDeclarations(text: unknown, file: string): SkillDeclarations {
  const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(String(text ?? ''))
  if (!match) return { status: 'unknown', fields: [], reasons: [] }
  const fields: SkillDeclarationField[] = []
  const reasons: SkillTrustProblem[] = []
  const seen = new Set<string>()
  for (const line of match[1].split(/\r?\n/)) {
    const pair = /^([A-Za-z0-9_-]+):\s*(.*)$/.exec(line)
    if (!pair) continue
    const name = pair[1]
    if (seen.has(name)) continue
    seen.add(name)
    const raw = pair[2].trim()
    if (!KNOWN_FIELDS.has(name)) {
      fields.push({ name, syntax: 'unknown', mapping: 'unmapped' })
      continue
    }
    let syntax = 'valid'
    if (name === 'name' || name === 'description') {
      syntax = stripQuotes(raw) !== '' ? 'valid' : 'invalid'
    } else if (name === 'tier') {
      syntax = TIERS.has(stripQuotes(raw)) ? 'valid' : 'invalid'
    } else if (LIST_FIELDS.has(name)) {
      syntax = listSyntaxValid(raw) ? 'valid' : 'invalid'
    }
    fields.push({ name, syntax, mapping: 'mapped' })
    if (syntax === 'invalid') {
      reasons.push({
        code: 'declaration-invalid',
        file,
        detail: `frontmatter field "${name}" has invalid syntax`,
      })
    }
  }
  const status = reasons.some((item) => item.detail.startsWith('frontmatter field'))
    ? 'invalid'
    : fields.some((field) => field.mapping === 'unmapped')
      ? 'partially-mapped'
      : 'mapped'
  return { status, fields, reasons }
}

const BLOCKABLE_STATIC_CODES = new Set([
  'bypass-phrase',
  'second-control-layer',
  'hidden-unicode-tags',
  'bidi-control-chars',
  'obfuscated-script-exec',
])

const STEGO_SCRIPT_EXTENSIONS = new Set(['.sh', '.js', '.mjs', '.ts', '.py'])

function stegoFindingsFor(text: string, file: string): StaticFinding[] {
  if (!text) return []
  const findings: StaticFinding[] = []
  if (
    /[\u{E0000}-\u{E007F}]/u.test(text) ||
    /[\u200B-\u200F\u2060-\u2064\uFEFF]{3,}/.test(text)
  ) {
    findings.push({
      code: 'hidden-unicode-tags',
      severity: 'high',
      source: 'heuristic',
      detail: 'contains Unicode tag-block or repeated zero-width hidden characters',
      file,
    })
  }
  if (/[\u202A-\u202E\u2066-\u2069]/.test(text)) {
    findings.push({
      code: 'bidi-control-chars',
      severity: 'high',
      source: 'heuristic',
      detail: 'contains bidirectional override/isolate control characters (Trojan Source)',
      file,
    })
  }
  const obfuscatedPatterns = [
    /base64\s+(?:-d|--decode)[^\n]*\|\s*(?:sh|bash|zsh)/i,
    /eval\s+\$\([^)]*base64/i,
    /Buffer\.from\([^)]+,\s*['"](?:base64|hex)['"]\)[\s\S]{0,120}\b(?:exec|execSync|spawn|eval)\b/i,
    /xxd\s+-r[^\n]*\|\s*(?:sh|bash)/i,
  ]
  if (obfuscatedPatterns.some((pattern) => pattern.test(text))) {
    findings.push({
      code: 'obfuscated-script-exec',
      severity: 'high',
      source: 'heuristic',
      detail: 'decodes base64/hex payload into shell or eval',
      file,
    })
  }
  return findings
}

function collectStaticScriptFiles(skillDir: string): { rel: string; full: string }[] {
  const files: { rel: string; full: string }[] = []
  const safeLstat = (file: string): fs.Stats | null => {
    try {
      return fs.lstatSync(file)
    } catch {
      return null
    }
  }
  // Root-level bundled scripts only (never follow symlinks).
  let rootEntries: fs.Dirent[] = []
  try {
    rootEntries = fs.readdirSync(skillDir, { withFileTypes: true })
  } catch {
    rootEntries = []
  }
  rootEntries.sort((a, b) => a.name.localeCompare(b.name))
  for (const entry of rootEntries) {
    if (!entry.isFile()) continue
    const ext = path.extname(entry.name).toLowerCase()
    if (!STEGO_SCRIPT_EXTENSIONS.has(ext)) continue
    const full = path.join(skillDir, entry.name)
    const stat = safeLstat(full)
    if (!stat || !stat.isFile() || stat.isSymbolicLink()) continue
    files.push({ rel: entry.name, full })
  }
  const scriptsDir = path.join(skillDir, 'scripts')
  const scriptsStat = safeLstat(scriptsDir)
  if (!scriptsStat || !scriptsStat.isDirectory() || scriptsStat.isSymbolicLink()) return files
  let visited = 0
  const walk = (dir: string, rel: string, depth: number) => {
    if (depth > 6 || visited > 100) return
    let entries: fs.Dirent[] = []
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    entries.sort((a, b) => a.name.localeCompare(b.name))
    for (const entry of entries) {
      if (visited > 100) return
      const full = path.join(dir, entry.name)
      const relPath = rel ? `${rel}/${entry.name}` : entry.name
      const stat = safeLstat(full)
      if (!stat || stat.isSymbolicLink()) continue
      if (stat.isDirectory()) {
        walk(full, relPath, depth + 1)
        continue
      }
      if (!stat.isFile()) continue
      const ext = path.extname(entry.name).toLowerCase()
      if (!STEGO_SCRIPT_EXTENSIONS.has(ext)) continue
      visited += 1
      files.push({ rel: `scripts/${relPath}`, full })
    }
  }
  walk(scriptsDir, '', 0)
  return files
}

function scriptStaticFindingsFor(skillDir: string | null | undefined, skillFile: string): StaticFinding[] {
  if (!skillDir) return []
  const files = collectStaticScriptFiles(skillDir)
  if (files.length === 0) return []
  const dirDisplay = skillFile.includes('/') ? skillFile.slice(0, skillFile.lastIndexOf('/')) : ''
  const findings: StaticFinding[] = []
  for (const file of files) {
    let text: string
    try {
      const stat = fs.lstatSync(file.full)
      if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 512 * 1024) continue
      text = fs.readFileSync(file.full, 'utf8')
    } catch {
      continue
    }
    const display = dirDisplay ? `${dirDisplay}/${file.rel}` : file.rel
    findings.push(...stegoFindingsFor(text, display))
  }
  return findings
}

function staticFindingsFor(text: unknown, file: string, skillDir?: string | null): StaticFinding[] {
  const findings: StaticFinding[] = []
  if (typeof text === 'string' && text !== '') {
    if (hasRuleBypassText({ scope: 'skill', patch: { after: text } })) {
      findings.push({
        code: 'bypass-phrase',
        severity: 'high',
        source: 'heuristic',
        detail: 'matched static bypass phrase pattern',
        file,
      })
    }
    const control = secondControlLayer({ scope: 'skill', action: 'add', patch: { after: text } })
    if (control) {
      findings.push({
        code: 'second-control-layer',
        severity: 'high',
        source: 'heuristic',
        detail: `matched static ${control} pattern`,
        file,
      })
    }
    for (const kind of findSecrets(text)) {
      findings.push({
        code: 'secret',
        severity: 'high',
        source: 'heuristic',
        detail: `secret-like content: ${kind}`,
        file,
      })
    }
    if (localPathIn(text)) {
      findings.push({
        code: 'local-path',
        severity: 'high',
        source: 'heuristic',
        detail: 'contains a local path',
        file,
      })
    }
    findings.push(...stegoFindingsFor(text, file))
  }
  findings.push(...scriptStaticFindingsFor(skillDir, file))
  return findings
}

function normalizedDigestHex(value: unknown): string | null {
  if (typeof value !== 'string') return null
  let normalized = value.trim().toLowerCase()
  if (normalized.startsWith('sha256:')) normalized = normalized.slice('sha256:'.length)
  return normalized === '' ? null : normalized
}

function externalLockMismatchFor(
  name: string,
  deps: SkillDependencyReport,
  actualDigest: string | null,
): SkillTrustProblem | null {
  const deterministic = deps.deterministic as
    | { externalLock?: Array<{ name?: unknown; computedHash?: unknown }> }
    | undefined
  const entries = Array.isArray(deterministic?.externalLock) ? deterministic.externalLock : []
  const entry = entries.find((item) => item && item.name === name)
  if (!entry || typeof entry.computedHash !== 'string' || entry.computedHash.trim() === '') return null
  const expected = normalizedDigestHex(entry.computedHash)
  if (expected === null) return null
  const actual = normalizedDigestHex(actualDigest)
  if (actual !== null && expected === actual) return null
  return {
    code: 'external-lock-mismatch',
    file: 'skills-lock.json',
    detail:
      `skills/${name}: external skills-lock.json computedHash ${expected} ` +
      `does not match package digest ${actual ?? 'unavailable'}`,
  }
}

function frontmatterCheck(text: unknown, expectedName: string, label: string): { status: string; reason: string | null } {
  if (typeof text !== 'string') return { status: 'unknown', reason: null }
  try {
    assertSkillFrontmatter(text, { expectedName, label })
    return { status: 'valid', reason: null }
  } catch (err: unknown) {
    if (!(err instanceof ValidationError)) throw err
    return { status: 'invalid', reason: err.message }
  }
}

function summarize(skills: SkillTrustSkill[]): SkillTrustSummary {
  const summary: SkillTrustSummary = {
    total: skills.length,
    admitted: 0,
    denied: 0,
    excluded: 0,
    unknown: 0,
    notApplicable: 0,
    withStaticFindings: 0,
  }
  for (const skill of skills) {
    if (skill.admission === 'admitted') summary.admitted += 1
    else if (skill.admission === 'denied') summary.denied += 1
    else if (skill.admission === 'excluded') summary.excluded += 1
    else if (skill.admission === 'unknown') summary.unknown += 1
    else summary.notApplicable += 1
    if (skill.checks.staticFindings.length > 0) summary.withStaticFindings += 1
  }
  return summary
}

function emptyChecks(overrides: Partial<SkillTrustChecks> = {}): SkillTrustChecks {
  return {
    releaseSignature: 'unknown',
    digest: 'unknown',
    policy: 'unknown',
    frontmatter: 'unknown',
    staticFindings: [],
    runtimeConformance: 'unobserved',
    ...overrides,
  }
}

function dependencyReportFor(dir: string, name: string): {
  report: SkillDependencyReport
  digest: string
} {
  const graph = analyzeSkillDependencies(dir, { skillName: name })
  return {
    report: {
      digest: graph.dependencyGraphDigest,
      deterministicCount: graph.deterministicCount,
      heuristicCount: graph.heuristicCount,
      deterministic: graph.deterministic,
      heuristic: graph.heuristic,
    },
    digest: graph.dependencyGraphDigest,
  }
}

function capabilityReportFor(
  dir: string,
  text: string | null,
  preset: string,
  { teamUndeclaredExempt = false }: { teamUndeclaredExempt?: boolean } = {},
): {
  report: SkillCapabilityReport
  status: string
  reasons: SkillTrustProblem[]
  summary: string
} {
  const parsed = parseSkillCapabilities(dir, text)
  let evaluation = evaluateSkillCapabilities(parsed.manifest, { preset })
  if (
    teamUndeclaredExempt &&
    !parsed.manifest.declared &&
    evaluation.status === 'denied' &&
    evaluation.reasons.some((reason) => reason.code === 'capability-undeclared')
  ) {
    // Backward compatibility: a team manifest that opts into the strict preset
    // without capability declarations still admits existing team skills with
    // the restricted baseline instead of failing every team checkout.
    evaluation = evaluateSkillCapabilities(parsed.manifest, { preset: 'balanced' })
  }
  const status = evaluation.status
  const report: SkillCapabilityReport = {
    status,
    declared: evaluation.manifest.declared,
    source: evaluation.manifest.source,
    digest: evaluation.capabilityDigest,
    effectiveBaseline: evaluation.effectiveBaseline,
    manifest: evaluation.manifest,
  }
  return {
    report,
    status,
    reasons: evaluation.reasons.map((reason) => ({
      code: reason.code,
      file: reason.file,
      detail: reason.detail,
    })),
    summary: `${status} ${evaluation.capabilityDigest}`,
  }
}

function admissionFrom({ status, reasons, checks, manifestKnown, sigStatus, policyUnknown }: AdmissionInput): string {
  if (status === 'revoked') return 'excluded'
  if (!manifestKnown) return 'unknown'
  if (checks.frontmatter === 'invalid' || reasons.some((item) => HARD_REASON_CODES.has(item.code))) {
    return 'denied'
  }
  if (checks.digest === 'mismatched' || checks.digest === 'missing') return 'denied'
  if (sigStatus === 'failed') return 'denied'
  if (policyUnknown) return 'unknown'
  return 'admitted'
}

function quarantineReasonOf(record: QuarantineRecord | null, label: string): SkillTrustProblem | null {
  if (!record) return null
  const detail = record.reason
    ? `${label}: quarantined (${record.reason})`
    : `${label}: quarantined`
  return { code: 'skill-quarantined', file: label, detail }
}

function closureNodesOf(skills: readonly SkillTrustSkill[]): DependencyClosureNode[] {
  return skills.map((skill) => ({
    skill: skill.skill,
    scope: skill.scope,
    admission: skill.admission,
    status: skill.status,
    ...(skill.quarantined === true ? { quarantined: true } : {}),
    ...(typeof skill.lockStatus === 'string' ? { lockStatus: skill.lockStatus } : {}),
    dependencies: skill.dependencies as { deterministic?: { skills?: string[] } } | undefined,
  }))
}

function applyDependencyClosure(
  reportSkills: SkillTrustSkill[],
  knownNodes: readonly DependencyClosureNode[],
  preset: string,
): void {
  if (reportSkills.length === 0) return
  const closure = verifyDependencyClosure(knownNodes, { preset })
  // Backward compatibility: a single-skill store with only a soft, unresolved
  // `depends-on` reference (no dependency graph present) keeps the legacy
  // balanced-preset behaviour. Strict mode and any multi-skill graph enforce
  // the full closure.
  const singleNodeCompat =
    knownNodes.length <= 1 && normalizeSecurityPreset(preset) !== 'strict'
  for (const entry of reportSkills) {
    const result = closure[entry.skill]
    if (!result) continue
    if (entry.dependencies) {
      entry.dependencies = { ...entry.dependencies, transitiveSkills: result.transitiveSkills }
    }
    const blocking = singleNodeCompat
      ? result.blocking.filter((problem) => problem.code !== 'dependency-node-missing')
      : result.blocking
    if (blocking.length > 0) {
      entry.reasons = dedupeProblems([...(entry.reasons ?? []), ...blocking])
      entry.admission = 'denied'
    }
  }
}

function applyRuntimeEvidenceToSkills(
  skills: SkillTrustSkill[],
  evidence: ReturnType<typeof readIngestedRuntimeEvidence>,
  preset: string,
): { advisoryFindings: unknown[]; evidenceDigest: string | null } {
  let results: Record<string, Partial<RuntimeSkillEvaluation>> | null = null
  let evidenceAdvisory: unknown[] = []
  if (evidence && typeof evidence === 'object') {
    const hasEventArrays = Array.isArray(evidence.events) || Array.isArray(evidence.advisoryFindings)
    if (hasEventArrays) {
      const evaluation = evaluateRuntimeEvidence({
        events: Array.isArray(evidence.events) ? evidence.events : [],
        advisoryFindings: Array.isArray(evidence.advisoryFindings) ? evidence.advisoryFindings : [],
        skillEntries: skills.map((skill) => ({
          skill: skill.skill,
          scope: skill.scope,
          manifest: (skill.capabilities as { manifest?: unknown } | undefined)?.manifest,
        })),
        preset,
      })
      results = evaluation.skills as Record<string, Partial<RuntimeSkillEvaluation>>
      evidenceAdvisory = evaluation.advisoryFindings
    } else if (evidence.evaluation && typeof evidence.evaluation === 'object') {
      const stored = evidence.evaluation as unknown as Record<string, unknown>
      if (stored.skills && typeof stored.skills === 'object' && !Array.isArray(stored.skills)) {
        results = stored.skills as Record<string, Partial<RuntimeSkillEvaluation>>
      } else if (Array.isArray(stored.skillResults)) {
        results = Object.fromEntries(
          (stored.skillResults as Array<Partial<RuntimeSkillEvaluation>>)
            .filter((item) => item && typeof item.skill === 'string')
            .map((item) => [item.skill as string, item]),
        )
      }
      if (Array.isArray(stored.advisoryFindings)) evidenceAdvisory = stored.advisoryFindings
    }
  }
  for (const skill of skills) {
    const result = results?.[skill.skill]
    if (result) {
      skill.checks.runtimeConformance =
        typeof result.runtimeConformance === 'string' ? result.runtimeConformance : 'unobserved'
      skill.runtimeViolations = Array.isArray(result.violations) ? result.violations : []
      skill.advisoryFindings = Array.isArray(result.advisoryFindings) ? result.advisoryFindings : []
    } else {
      skill.checks.runtimeConformance = 'unobserved'
      skill.runtimeViolations = []
      skill.advisoryFindings = []
    }
  }
  return {
    advisoryFindings: evidenceAdvisory,
    evidenceDigest: typeof evidence?.evidenceDigest === 'string' ? evidence.evidenceDigest : null,
  }
}

function quarantineSimulations(
  value: QuarantineSimulation | readonly QuarantineSimulation[] | undefined,
): QuarantineSimulation[] {
  if (!value) return []
  return (Array.isArray(value) ? value : [value]) as QuarantineSimulation[]
}

function syntheticQuarantineRecord(scope: string, skill: string, reason?: string): QuarantineRecord {
  return {
    format: SKILL_QUARANTINE_FORMAT,
    schema: 1,
    skill,
    scope,
    reason: reason ?? 'quarantine preview',
    quarantinedAt: '',
    evidenceDigest: null,
    severity: null,
    triggeredBy: 'preview',
  }
}

function applyQuarantineSimulation(
  records: Record<string, QuarantineRecord>,
  scope: string,
  simulations: readonly QuarantineSimulation[],
): void {
  for (const simulation of simulations) {
    if (!simulation || typeof simulation.skill !== 'string' || typeof simulation.quarantined !== 'boolean') continue
    if (simulation.scope !== undefined && simulation.scope !== scope) continue
    if (simulation.quarantined) {
      records[simulation.skill] = syntheticQuarantineRecord(scope, simulation.skill, simulation.reason)
    } else {
      delete records[simulation.skill]
    }
  }
}

export function diagnoseTeamSkills({
  root,
  cwd: givenCwd,
  manifest: givenManifest,
  effectivePolicy: givenPolicy,
  sourceProblems: givenSourceProblems,
  loadedSkills: givenLoaded,
  skillProblems: givenSkillProblems,
  node: givenNode,
  signature: givenSignature,
  preset: givenPreset,
  home = os.homedir(),
  env = process.env,
  now = Date.now(),
  revocationMaxAgeHours: givenRevocationMaxAgeHours,
  simulateQuarantine,
}: DiagnoseTeamSkillsOptions = {}): SkillTrustReport {
  const absRoot = path.resolve(root ?? '.')
  const diagnoseCwd = givenCwd ?? process.cwd()
  const projectStoreRoot = layout('project', { cwd: diagnoseCwd, home }).root
  const userStoreRoot = layout('user', { cwd: diagnoseCwd, home }).root
  const simulations = quarantineSimulations(simulateQuarantine)
  const userQuarantined = readQuarantinedSkills('user', { cwd: diagnoseCwd, home })
  const projectQuarantined = readQuarantinedSkills('project', { cwd: diagnoseCwd, home })
  applyQuarantineSimulation(userQuarantined, 'user', simulations)
  applyQuarantineSimulation(projectQuarantined, 'project', simulations)
  const quarantinedSkills: Record<string, QuarantineRecord> = {
    ...userQuarantined,
    ...projectQuarantined,
  }
  const runtimeEvidence =
    readIngestedRuntimeEvidence(projectStoreRoot) ?? readIngestedRuntimeEvidence(userStoreRoot)
  const enforcementTier = detectEnforcementTier(projectStoreRoot)
  let rootReal: string | null = null
  try {
    rootReal = fs.realpathSync(absRoot)
  } catch {
    /* a missing root is reported through readManifest */
  }
  let manifest = givenManifest as TeamManifestData | null | undefined
  let manifestProblems: TeamProblem[] = []
  if (manifest === undefined) {
    const read = readManifest(absRoot)
    manifest = read.manifest
    manifestProblems = read.problems
  }
  // A caller may pass inherited problems through `sourceProblems`; those that
  // point at a skill body are attributed to that skill below, while
  // manifest/source-level problems stay source-level.
  const sourceGivenSkillProblems: TeamProblem[] = []
  let sourceProblems: SkillTrustProblem[] = []
  for (const item of givenSourceProblems ?? []) {
    if (problemSkillName(item, absRoot)) sourceGivenSkillProblems.push(item)
    else sourceProblems.push(problemOf(item, absRoot))
  }
  let effectivePolicy = givenPolicy as CanonicalTeamPolicy | null | undefined
  let node = givenNode as TeamNode | TeamNodeLike | null | undefined
  let nodeSkills: TeamSkill[] = []
  let nodeRevoked: TeamRevoked[] = []
  let nodeSkillProblems: TeamProblem[] = [...sourceGivenSkillProblems]
  const allRevocations = () => {
    const seen = new Set<string>()
    const out: TeamRevoked[] = []
    const combined = [...nodeRevoked, ...manifestRevocations(manifest)]
    for (const entry of combined) {
      if (!entry || !entry.name) continue
      const key = [entry.name, entry.version ?? '', entry.sha256 ?? '', entry.packageDigest ?? '', entry.status ?? 'revoked', entry.revokedAt ?? entry.since ?? ''].join('|')
      if (seen.has(key)) continue
      seen.add(key)
      out.push(entry)
    }
    return out
  }

  if (!manifest) {
    sourceProblems = dedupeProblems([
      ...sourceProblems,
      ...sourceGivenSkillProblems.map((item) => problemOf(item, absRoot)),
      ...manifestProblems.map((item) => problemOf(item, absRoot)),
    ])
  } else {
    if (effectivePolicy === undefined) {
      node = node ?? loadTeamNode(absRoot, { home, env })
      effectivePolicy = node?.effectivePolicy ?? manifest.policy
    }
    if (node) {
      // POLICY-003/004: inherited skills and their problems belong to the same
      // diagnosis as the root's own skills. A skill-level problem is attributed
      // to its skill below; everything else makes the source untrustworthy.
      nodeSkills = Array.isArray(node.skills) ? node.skills : []
      nodeRevoked = Array.isArray(node.revoked) ? node.revoked : []
      const nonSkillProblems: TeamProblem[] = []
      for (const item of Array.isArray(node.problems) ? node.problems : []) {
        if (problemSkillName(item, absRoot)) nodeSkillProblems.push(item)
        else nonSkillProblems.push(item)
      }
      sourceProblems = dedupeProblems([
        ...sourceProblems,
        ...manifestProblems.map((item) => problemOf(item, absRoot)),
        ...nonSkillProblems.map((item) => problemOf(item, absRoot)),
      ])
    }
  }

  // SPEC-39: offline revocation freshness gate. When an effective positive
  // limit is in force, the team manifest must carry a fresh enough
  // publishedAt / revocation timestamp or admission fails closed.
  const effectiveRevocationMaxAgeHours = stricterRevocationMaxAgeHours([
    effectivePolicy?.skills?.revocationMaxAgeHours,
    givenRevocationMaxAgeHours,
  ])
  let revocationStale = false
  if (effectiveRevocationMaxAgeHours !== undefined && effectiveRevocationMaxAgeHours > 0 && manifest) {
    const freshnessAnchors: number[] = []
    const pushAnchor = (value: unknown): void => {
      if (typeof value !== 'string' || value.trim() === '') return
      const parsed = Date.parse(value)
      if (Number.isFinite(parsed)) freshnessAnchors.push(parsed)
    }
    pushAnchor(manifest.publishedAt)
    const revocationsForFreshness = allRevocations()
    for (const entry of revocationsForFreshness) {
      pushAnchor(entry.revokedAt)
      pushAnchor(entry.since)
    }
    pushAnchor(revocationUpdatedAt(revocationsForFreshness))
    if (freshnessAnchors.length === 0) {
      revocationStale = true
      sourceProblems = dedupeProblems([
        ...sourceProblems,
        {
          code: 'revocation-stale',
          file: 'nebis-team.json',
          detail:
            `team manifest has no valid publishedAt or revocation timestamp ` +
            `(revocationMaxAgeHours=${effectiveRevocationMaxAgeHours} hours limit)`,
        },
      ])
    } else {
      const newest = Math.max(...freshnessAnchors)
      const limitMs = effectiveRevocationMaxAgeHours * 3600 * 1000
      const ageMs = now - newest
      if (ageMs > limitMs) {
        revocationStale = true
        const ageHours = (ageMs / 3600000).toFixed(1)
        sourceProblems = dedupeProblems([
          ...sourceProblems,
          {
            code: 'revocation-stale',
            file: 'nebis-team.json',
            detail:
              `team revocation freshness timestamp is ${ageHours} hours old ` +
              `(limit ${effectiveRevocationMaxAgeHours} hours, revocationMaxAgeHours=${effectiveRevocationMaxAgeHours})`,
          },
        ])
      }
    }
  }

  // F-03: signer identity MUST come strictly from cryptographic signature
  // verification against trusted keys — never from unverified envelope JSON.
  let signatureKeyId: string | null = null
  let signatureFingerprint: string | null = null
  let signatureKeyIdStatus: SignatureKeyIdStatus | null = null
  const requireSignature = effectivePolicy?.skills?.requireSignature === true
  let sigStatus = 'unknown'
  let sigProblem: SignatureProblem | null = null
  // A signature problem inherited from a parent node is carried through
  // `sourceProblems`. It must still fail closed even when the current root
  // manifest does not itself require a signature (SPEC-25 POLICY-003/004).
  const inheritedSigProblem = sourceProblems.find((item) => SIGNATURE_CODES.has(item.code))
  if (givenSignature && typeof givenSignature === 'object' && typeof givenSignature.status === 'string') {
    // A caller that already verified the signature (for example
    // validateTeamRepo) passes its verdict so the digest and Ed25519 check do
    // not run twice over the same manifest.
    sigStatus = givenSignature.status
    sigProblem = givenSignature.problem ?? null
    if (sigStatus === 'verified' && !sigProblem) {
      signatureKeyId = typeof givenSignature.signerKeyId === 'string' ? givenSignature.signerKeyId : null
      signatureFingerprint = typeof givenSignature.signerFingerprint === 'string' ? givenSignature.signerFingerprint : null
      signatureKeyIdStatus = givenSignature.keyIdStatus ?? null
    }
    if (sigProblem) {
      sourceProblems = dedupeProblems([
        ...sourceProblems,
        problemOf(sigProblem, absRoot),
      ])
    }
  } else if (!manifest) {
    sigStatus = 'unknown'
  } else if (!effectivePolicy) {
    sigStatus = 'unknown'
  } else if (!requireSignature) {
    sigStatus = 'not-required'
  } else {
    const sigResult = verifyTeamNodeSignatureResult(absRoot, manifest, effectivePolicy)
    sigProblem = sigResult.problem
    if (sigProblem || !sigResult.ok) {
      sigStatus = 'failed'
      signatureKeyId = null
      signatureFingerprint = null
      signatureKeyIdStatus = null
      if (sigProblem) {
        sourceProblems = dedupeProblems([
          ...sourceProblems,
          problemOf(sigProblem, absRoot),
        ])
      }
    } else {
      sigStatus = 'verified'
      signatureKeyId = sigResult.signerKeyId
      signatureFingerprint = sigResult.signerFingerprint
      signatureKeyIdStatus = sigResult.keyIdStatus ?? null
    }
  }
  if (inheritedSigProblem && sigStatus !== 'failed') {
    sigStatus = 'failed'
    signatureKeyId = null
    signatureFingerprint = null
    signatureKeyIdStatus = null
    sigProblem = sigProblem ?? {
      kind: inheritedSigProblem.code,
      file: inheritedSigProblem.file,
      detail: inheritedSigProblem.detail,
    }
  }

  const nonSignatureSourceProblems = sourceProblems.filter((item) => !SIGNATURE_CODES.has(item.code))
  const requestedPreset = normalizeSecurityPreset(givenPreset) ?? DEFAULT_SECURITY_PRESET
  const teamPreset = normalizeSecurityPreset((effectivePolicy as { preset?: unknown } | null | undefined)?.preset)
  const capabilityPreset = stricterPreset(requestedPreset, teamPreset) ?? requestedPreset
  let usable =
    Boolean(manifest) &&
    sigStatus !== 'failed' &&
    sigStatus !== 'unknown' &&
    nonSignatureSourceProblems.length === 0

  const names = new Set<string>()
  const skillsDir = path.join(absRoot, 'skills')
  if (isDirectory(skillsDir)) {
    try {
      for (const entry of fs.readdirSync(skillsDir, { withFileTypes: true })) {
        if (entry.name.startsWith('.')) continue
        names.add(entry.name)
      }
    } catch {
      /* an unreadable skills dir leaves no enumerable skills */
    }
  }
  for (const name of Object.keys(manifest?.governed ?? {})) names.add(name)
  for (const revocation of allRevocations()) names.add(revocation.name)

  const skills: SkillTrustSkill[] = []
  if (!manifest) {
    for (const name of [...names].sort()) {
      const file = `skills/${name}/SKILL.md`
      const quarantineRecord = quarantinedSkills[name] ?? null
      const quarantineReason = quarantineReasonOf(quarantineRecord, file)
      const reasons = [
        ...(quarantineReason ? [quarantineReason] : []),
        ...sourceProblems.map((item) => ({
          code: item.code,
          file: item.file,
          detail: item.detail,
        })),
      ]
      const missingDir = path.join(absRoot, 'skills', name)
      const depsInfo = dependencyReportFor(missingDir, name)
      const capInfo = capabilityReportFor(missingDir, null, capabilityPreset, { teamUndeclaredExempt: true })
      skills.push({
        skill: name,
        scope: 'team',
        path: file,
        status: 'invalid',
        admission: quarantineRecord ? 'denied' : 'unknown',
        checks: emptyChecks({
          releaseSignature: 'unknown',
          digest: 'unknown',
          policy: 'unknown',
          frontmatter: 'unknown',
          staticFindings: [],
          runtimeConformance: 'unobserved',
        }),
        declarations: { status: 'not-applicable', fields: [] },
        exemptions: [],
        dependencies: depsInfo.report,
        capabilities: capInfo.report,
        lockStatus: 'not-applicable',
        dependencyGraphDigest: depsInfo.digest,
        capabilitySummary: capInfo.summary,
        quarantined: Boolean(quarantineRecord),
        ...(quarantineRecord
          ? { quarantineReason: quarantineRecord.reason, quarantine: quarantineRecord }
          : {}),
        reasons,
      })
    }
  } else {
    let loaded = givenLoaded
    let rawProblems = givenSkillProblems
    if (!Array.isArray(loaded)) {
      if (node && node.usable !== false && Array.isArray(node.skills)) {
        // A caller that already loaded the team snapshot (doctor, export
        // preflight, admitted view) passes `node`; diagnose the exact content
        // that was loaded instead of re-reading disk, so admission and export
        // agree on one content version (POLICY-009).
        loaded = nodeSkills
        rawProblems = givenSkillProblems ?? []
      } else {
        rawProblems = []
        try {
          loaded = readTeamSkills(absRoot, rawProblems, manifest.governed ?? {}, effectivePolicy ?? null)
        } catch (err: unknown) {
          loaded = []
          rawProblems = [{ kind: 'skill-unreadable', file: path.join(absRoot, 'skills'), detail: `the skills directory could not be validated (${(err as NodeJS.ErrnoException).code ?? (err as Error).message})` }]
          sourceProblems = dedupeProblems([...sourceProblems, problemOf(rawProblems[0], absRoot)])
          usable = false
        }
      }
    }
    loaded = Array.isArray(loaded) ? loaded : []
    for (const skill of loaded) names.add(skill.name)
    const loadedByName = new Map<string, TeamSkill>(loaded.map((skill) => [skill.name, skill]))
    const revocations = allRevocations()
    if (nodeSkills.length > 0) {
      for (const inherited of nodeSkills) {
        names.add(inherited.name)
        if (!loadedByName.has(inherited.name)) {
          loadedByName.set(inherited.name, inherited)
        }
      }
    }
    for (const rev of revocations) names.add(rev.name)
    const problemsByName = new Map<string, SkillTrustProblem[]>()
    let unmappedProblems = false
    for (const item of [...(rawProblems ?? []), ...nodeSkillProblems]) {
      const name = problemSkillName(item, absRoot)
      const normalized = problemOf(item, absRoot)
      if (!name) {
        // A directory-level or otherwise unattributable problem still makes
        // the source untrustworthy; dropping it would let doctor/export report
        // a clean report for a skills tree that could not be read.
        sourceProblems = dedupeProblems([...sourceProblems, normalized])
        unmappedProblems = true
        continue
      }
      names.add(name)
      const list = problemsByName.get(name) ?? []
      list.push(normalized)
      problemsByName.set(name, list)
    }
    if (unmappedProblems) usable = false
    const staticPolicyBlock =
      effectivePolicy?.skills?.staticFindings === 'block' || capabilityPreset === 'strict'
    const policyUnknown = sourceProblems.some((item) => !SIGNATURE_CODES.has(item.code))
    const today = new Date(now).toISOString().slice(0, 10)
    const policySkills = effectivePolicy?.skills
    const denyList = policySkills && Array.isArray(policySkills.deniedSkills) ? policySkills.deniedSkills : []
    const allowList = policySkills && Array.isArray(policySkills.allowedSkills) ? policySkills.allowedSkills : null
    const allPolicyExemptions = policySkills && Array.isArray(policySkills.exemptions) ? policySkills.exemptions : []
    for (const name of [...names].sort()) {
      const loadedSkill = loadedByName.get(name)
      // A parent's governance record travels with the inherited skill: its
      // pinned digests, mandatory flag and kind are what the parent manifest
      // declared, and the child's effective policy decides how strict to be
      // about them (POLICY-003/004/005).
      const governedState = manifest.governed?.[name]
      const inheritedState = loadedSkill
        ? {
            status: loadedSkill.status ?? 'published',
            mandatory: Boolean(loadedSkill.mandatory),
            kind: loadedSkill.kind ?? (loadedSkill.mandatory ? 'policy' : 'knowledge'),
            sha256: typeof loadedSkill.expectedHash === 'string' ? loadedSkill.expectedHash : null,
            packageDigest: typeof loadedSkill.expectedPackageDigest === 'string' ? loadedSkill.expectedPackageDigest : null,
            version: loadedSkill.version ?? null,
            reason: loadedSkill.reason ?? null,
            since: null,
            revokedAt: null,
          }
        : null
      // Parent name-level revocations always win over a child's explicit
      // `published`; parent/own versioned tombstones only match the exact
      // version/digest they withdraw (REVOCATION-003/008).
      const revocation = findRevocation(revocations, {
        name,
        version: governedState?.version ?? inheritedState?.version ?? null,
        sha256: governedState?.sha256 ?? inheritedState?.sha256 ?? loadedSkill?.hash ?? null,
        packageDigest: governedState?.packageDigest ?? inheritedState?.packageDigest ?? loadedSkill?.packageDigest ?? null,
      })
      const state = governedState ?? (revocation
        ? { status: 'revoked', mandatory: false, kind: 'knowledge', sha256: null, packageDigest: null, version: null, reason: revocation.reason ?? null, since: revocation.since ?? null, revokedAt: revocation.revokedAt ?? null }
        : inheritedState ?? { status: 'published', mandatory: false, kind: 'knowledge', sha256: null, packageDigest: null, version: null, reason: null, since: null, revokedAt: null })
      const revoked = state.status === 'revoked' || Boolean(revocation) || Boolean(governedState?.status === 'revoked')
      const revocationEntry = revocation ?? (revoked
        ? {
            name,
            reason: state.reason ?? null,
            since: state.since ?? null,
            revokedAt: (state as { revokedAt?: string | null }).revokedAt ?? state.since ?? null,
            version: (state as { version?: string | null }).version ?? null,
            sha256: state.sha256 ?? null,
            packageDigest: state.packageDigest ?? null,
            status: 'revoked' as const,
          }
        : null)
      const revokedAt = revocationTimeOf(revocationEntry)
      const fileRel = `skills/${name}/SKILL.md`
      const text = loadedSkill?.text ?? readTeamSkillText(absRoot, name, rootReal)
      const reasons: SkillTrustProblem[] = (problemsByName.get(name) ?? []).map((item) => ({ ...item }))
      const quarantineRecord = quarantinedSkills[name] ?? null
      const quarantineReason = quarantineReasonOf(quarantineRecord, fileRel)
      if (quarantineReason) reasons.push(quarantineReason)

      if (!loadedSkill && !revoked && reasons.length === 0) {
        const exists = fs.existsSync(path.join(absRoot, 'skills', name))
        if (!exists) {
          reasons.push({ code: 'skill-missing', file: fileRel, detail: `skills/${name}: no readable SKILL.md` })
        }
      }
      if (sigProblem && !revoked) {
        reasons.push({
          code: sigProblem.kind,
          file: relFile(absRoot, sigProblem.file),
          detail: sigProblem.detail,
        })
      }
      const skillPolicyExemptions = allPolicyExemptions.filter((entry) => entry?.skill === name)
      const exemptionStatusOf = (entry: TeamSkillExemption) => {
        if (today < entry.approvedAt) return 'pending'
        if (today > entry.expiresAt) return 'expired'
        return 'active'
      }
      const activeExemptionCodes = new Set<string>(
        skillPolicyExemptions
          .filter((entry) => exemptionStatusOf(entry) === 'active')
          .map((entry) => entry.code),
      )
      let listDeniedReason: string | null = null
      if (!revoked) {
        if (denyList.includes(name)) listDeniedReason = 'skill-denylisted'
        else if (allowList !== null && !allowList.includes(name)) listDeniedReason = 'skill-not-allowed'
        if (listDeniedReason) {
          reasons.push({
            code: listDeniedReason,
            file: fileRel,
            detail:
              listDeniedReason === 'skill-denylisted'
                ? `skills/${name} is denied by team policy`
                : `skills/${name} is not in the team policy allowlist`,
          })
        }
      }
      if (!revoked && effectivePolicy?.skills?.requirePackageDigest === true && !state.packageDigest) {
        if (!reasons.some((item) => item.code === 'skill-package-digest-missing')) {
          reasons.push({
            code: 'skill-package-digest-missing',
            file: fileRel,
            detail: `skills/${name}: team policy requires a pinned packageDigest in nebis-team.json`,
          })
        }
      }
      if (
        !revoked &&
        state.packageDigest &&
        loadedSkill?.packageDigest &&
        loadedSkill.packageDigest !== state.packageDigest &&
        !reasons.some((item) => item.code === 'skill-package-digest-mismatch')
      ) {
        reasons.push({
          code: 'skill-package-digest-mismatch',
          file: fileRel,
          detail: `skills/${name}: package digest ${loadedSkill.packageDigest} does not match manifest packageDigest ${state.packageDigest}`,
        })
      }
      const skillDirPath = loadedSkill?.dir ?? path.join(absRoot, 'skills', name)
      const findings = staticFindingsFor(text, fileRel, skillDirPath)
      for (const finding of findings) {
        if (finding.code === 'secret' || finding.code === 'local-path') {
          reasons.push({ code: finding.code, file: finding.file ?? fileRel, detail: finding.detail })
        } else if (staticPolicyBlock && BLOCKABLE_STATIC_CODES.has(finding.code)) {
          if (!activeExemptionCodes.has(finding.code)) {
            reasons.push({
              code: 'static-finding-blocked',
              file: finding.file ?? fileRel,
              detail: `heuristic ${finding.code} blocked by team policy`,
            })
          }
        }
      }
      const exemptionRecords: SkillExemptionRecord[] = skillPolicyExemptions.map((entry) => {
        const baseStatus = exemptionStatusOf(entry)
        const applied =
          baseStatus === 'active' &&
          staticPolicyBlock &&
          findings.some((finding) => finding.code === entry.code)
        return {
          code: entry.code,
          status: applied ? 'applied' : baseStatus,
          approvedBy: entry.approvedBy,
          approvedAt: entry.approvedAt,
          expiresAt: entry.expiresAt,
          ...(entry.ticket ? { ticket: entry.ticket } : {}),
          reason: entry.reason,
        }
      })
      const declarations = text === null
        ? { status: 'not-applicable', fields: [], reasons: [] }
        : parseDeclarations(text, fileRel)
      if (declarations.status === 'invalid') reasons.push(...declarations.reasons)

      const depsInfo = dependencyReportFor(skillDirPath, name)
      const capInfo = capabilityReportFor(skillDirPath, text, capabilityPreset, { teamUndeclaredExempt: true })
      const capabilityDenied = capInfo.status === 'denied'
      if (capabilityDenied) {
        for (const reason of capInfo.reasons) {
          reasons.push({ ...reason, file: fileRel })
        }
      }
      const actualPackageDigest = loadedSkill?.packageDigest ?? computeSkillPackage(skillDirPath).digest
      const externalLockMismatch = externalLockMismatchFor(name, depsInfo.report, actualPackageDigest)
      if (externalLockMismatch) reasons.push(externalLockMismatch)
      const externalLockDenied = capabilityPreset === 'strict' && Boolean(externalLockMismatch)

      let frontmatter: string
      if (loadedSkill) {
        frontmatter = 'valid'
      } else if (text !== null) {
        const checked = frontmatterCheck(text, name, `skills/${name}/SKILL.md`)
        frontmatter = checked.status
        if (checked.status === 'invalid' && !reasons.some((item) => item.code === 'skill-frontmatter')) {
          reasons.push({ code: 'skill-frontmatter', file: fileRel, detail: `skills/${name}: ${checked.reason}` })
        }
      } else if (reasons.some((item) => item.code === 'skill-frontmatter')) {
        frontmatter = 'invalid'
      } else {
        frontmatter = 'unknown'
      }

      let digest: string
      const actualHash = loadedSkill?.hash ?? (text !== null ? sha256(text) : null)
      if (state.sha256 && actualHash !== null) {
        digest = actualHash === state.sha256 ? 'matched' : 'mismatched'
      } else if (state.sha256) {
        digest = 'unknown'
      } else {
        const digestRequired =
          effectivePolicy?.skills?.requireDigest === true ||
          (state.mandatory === true && effectivePolicy?.skills?.requireMandatoryDigest === true)
        digest = digestRequired ? 'missing' : 'not-required'
      }
      if (reasons.some((item) => item.code === 'skill-digest-mismatch')) {
        digest = 'mismatched'
      } else if (reasons.some((item) => item.code === 'skill-digest-missing') && digest !== 'matched') {
        digest = 'missing'
      } else if (digest === 'missing' && !reasons.some((item) => item.code === 'skill-digest-missing')) {
        reasons.push({
          code: 'skill-digest-missing',
          file: fileRel,
          detail: `skills/${name}: team policy requires a pinned SHA-256 digest in nebis-team.json`,
        })
      } else if (digest === 'mismatched' && !reasons.some((item) => item.code === 'skill-digest-mismatch')) {
        reasons.push({
          code: 'skill-digest-mismatch',
          file: fileRel,
          detail: `skills/${name}: SHA-256 does not match the pinned manifest digest`,
        })
      }

      const staticDenied = findings.some(
        (finding) =>
          finding.code === 'secret' ||
          finding.code === 'local-path' ||
          (staticPolicyBlock &&
            BLOCKABLE_STATIC_CODES.has(finding.code) &&
            !activeExemptionCodes.has(finding.code)),
      )
      const policy = revoked || staticDenied || externalLockDenied || listDeniedReason !== null || capabilityDenied
        ? 'denied'
        : policyUnknown
          ? 'unknown'
          : 'allowed'
      const checks: SkillTrustChecks = {
        releaseSignature: !manifest ? 'unknown' : !effectivePolicy ? 'unknown' : sigStatus,
        digest,
        policy,
        frontmatter,
        staticFindings: findings.map(({ file: _file, ...finding }) => finding),
        runtimeConformance: 'unobserved',
      }
      if (revoked) {
        const reasonText = revocationEntry?.reason ?? state.reason
        reasons.unshift({
          code: 'skill-revoked',
          file: fileRel,
          detail: reasonText ? `skills/${name}: revoked (${reasonText})` : `skills/${name}: revoked`,
        })
      }
      const status = revoked ? 'revoked' : loadedSkill ? state.status : 'invalid'
      const admission = quarantineRecord || externalLockDenied
        ? 'denied'
        : admissionFrom({
            status,
            reasons,
            checks,
            manifestKnown: true,
            sigStatus,
            policyUnknown,
          })
      skills.push({
        skill: name,
        scope: 'team',
        path: fileRel,
        status,
        admission,
        checks,
        declarations: { status: declarations.status, fields: declarations.fields },
        exemptions: exemptionRecords,
        skillSha256: actualHash,
        packageDigest: actualPackageDigest,
        packageCoverage: loadedSkill?.packageCoverage ?? 'unavailable',
        packageFiles: loadedSkill?.packageFiles ?? 0,
        version: (state as { version?: string | null }).version ?? null,
        revokedAt,
        since: revocationEntry?.since ?? revocationEntry?.revokedAt ?? null,
        ...(revocationEntry?.status ? { revocationStatus: revocationEntry.status } : {}),
        ...(revocationEntry?.inherited ? { inheritedRevoked: true } : {}),
        dependencies: depsInfo.report,
        capabilities: capInfo.report,
        lockStatus: 'not-applicable',
        dependencyGraphDigest: depsInfo.digest,
        capabilitySummary: capInfo.summary,
        quarantined: Boolean(quarantineRecord),
        ...(quarantineRecord
          ? { quarantineReason: quarantineRecord.reason, quarantine: quarantineRecord }
          : {}),
        reasons: dedupeProblems(reasons.map((item) => ({ ...item, file: item.file ?? fileRel }))),
      })
    }
  }

  const runtime = applyRuntimeEvidenceToSkills(skills, runtimeEvidence, capabilityPreset)
  // SPEC-33: resolve transitive dependencies across team + local known nodes.
  let localKnownSkills: SkillTrustSkill[] = []
  try {
    localKnownSkills = diagnoseLocalSkillsCore({
      cwd: diagnoseCwd,
      home,
      scopes: ['project', 'user', 'builtin'],
      preset: capabilityPreset,
    }).flatMap((report) => report.skills)
  } catch {
    localKnownSkills = []
  }
  applyDependencyClosure(skills, [...closureNodesOf(skills), ...closureNodesOf(localKnownSkills)], capabilityPreset)
  const summary = summarize(skills)
  const ok = usable && summary.denied === 0 && summary.unknown === 0 && !revocationStale
  const reportRevocations = allRevocations()
  const report: SkillTrustReport = {
    schema: TRUST_SCHEMA,
    scope: 'team',
    ok,
    enforcementTier,
    advisoryFindings: runtime.advisoryFindings,
    runtimeEvidenceDigest: runtime.evidenceDigest,
    source: {
      kind: 'team',
      root: absRoot,
      manifestId: manifest?.id ?? null,
      manifestVersion: manifest?.version ?? null,
      publishedAt: manifest?.publishedAt ?? null,
      revocationUpdatedAt: revocationUpdatedAt(reportRevocations),
      ...(effectiveRevocationMaxAgeHours !== undefined && effectiveRevocationMaxAgeHours > 0
        ? { revocationMaxAgeHours: effectiveRevocationMaxAgeHours }
        : {}),
      policyHash: manifest && effectivePolicy ? teamPolicyHash(effectivePolicy) : null,
      usable,
      signatureKeyId,
      ...(signatureFingerprint ? { signatureFingerprint } : {}),
      ...(signatureKeyIdStatus ? { signatureKeyIdStatus } : {}),
      problems: dedupeProblems(sourceProblems),
    },
    summary,
    skills,
  }
  report.admissionResult = buildAdmissionResult(report, { now })
  return report
}

function diagnoseLocalSkillsCore({
  cwd = process.cwd(),
  home = os.homedir(),
  scopes = ['project', 'user', 'builtin'],
  preset: givenPreset,
  simulateQuarantine,
}: DiagnoseLocalSkillsOptions = {}): SkillTrustReport[] {
  const preset = normalizeSecurityPreset(givenPreset) ?? DEFAULT_SECURITY_PRESET
  const requireLock = getPresetDefinition(preset).dependencyLock === 'require'
  const issues = skillFileIssues(cwd, { home })
  const issuesByKey = new Map<string, (typeof issues)[number]>(issues.map((item) => [`${item.scope}/${item.name}`, item]))
  const reports: SkillTrustReport[] = []
  for (const scope of scopes) {
    const names = [...new Set([...listSkills(scope, { cwd, home }), ...orphanSkillDirs(scope, { cwd, home })])].sort()
    if (scope === 'builtin' && names.length === 0) continue
    const root = layout(scope, { cwd, home }).root
    const quarantinedSkills = readQuarantinedSkills(scope, { cwd, home })
    applyQuarantineSimulation(quarantinedSkills, scope, quarantineSimulations(simulateQuarantine))
    const runtimeEvidence = readIngestedRuntimeEvidence(root)
    const enforcementTier = detectEnforcementTier(root)
    const lockRead = readSkillLock(scope, { cwd, home })
    const lockVerification = verifySkillLock(scope, { cwd, home, preset })
    const skills: SkillTrustSkill[] = []
    for (const name of names) {
      const issue = issuesByKey.get(`${scope}/${name}`)
      const dir = skillDir(scope, name, { cwd, home })
      const file = path.join(dir, 'SKILL.md')
      const displayPath = relFile(cwd, file)
      const quarantineRecord = quarantinedSkills[name] ?? null
      const quarantineReason = quarantineReasonOf(quarantineRecord, displayPath)
      const reasons: SkillTrustProblem[] = quarantineReason ? [quarantineReason] : []
      let text: string | null = null
      try {
        const bytes = fs.readFileSync(file)
        if (bytes.length <= MAX_SKILL_BYTES) {
          text = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
        }
      } catch {
        text = null
      }
      if (issue) {
        reasons.push({ code: issue.problem, file: displayPath, detail: issue.detail })
      }
      let frontmatter: string
      if (issue?.problem === 'bad-frontmatter') {
        frontmatter = 'invalid'
      } else if (text !== null && !issue) {
        const checked = frontmatterCheck(text, name, `${name} SKILL.md`)
        frontmatter = checked.status
        if (checked.status === 'invalid' && !reasons.some((item) => item.code === 'bad-frontmatter')) {
          reasons.push({ code: 'bad-frontmatter', file: displayPath, detail: checked.reason as string })
        }
      } else if (issue?.problem === 'no-skill-md') {
        frontmatter = 'unknown'
      } else {
        frontmatter = text === null ? 'unknown' : 'valid'
      }
      const staticPolicyBlock = getPresetDefinition(preset).staticFindings === 'block'
      const findings = staticFindingsFor(text, displayPath, dir)
      for (const finding of findings) {
        if (finding.code === 'secret' || finding.code === 'local-path') {
          reasons.push({ code: finding.code, file: finding.file ?? displayPath, detail: finding.detail })
        } else if (staticPolicyBlock && BLOCKABLE_STATIC_CODES.has(finding.code)) {
          reasons.push({
            code: 'static-finding-blocked',
            file: finding.file ?? displayPath,
            detail: `heuristic ${finding.code} blocked by ${preset} preset`,
          })
        }
      }
      const declarations = text === null
        ? { status: 'not-applicable', fields: [], reasons: [] }
        : parseDeclarations(text, displayPath)
      if (declarations.status === 'invalid') reasons.push(...declarations.reasons)

      const depsInfo = dependencyReportFor(dir, name)
      const capInfo = capabilityReportFor(dir, text, preset)
      const capabilityDenied = capInfo.status === 'denied'
      if (capabilityDenied) {
        for (const reason of capInfo.reasons) {
          reasons.push({ ...reason, file: displayPath })
        }
      }
      const actualPackageDigest = computeSkillPackage(dir).digest
      const externalLockMismatch = externalLockMismatchFor(name, depsInfo.report, actualPackageDigest)
      if (externalLockMismatch) reasons.push(externalLockMismatch)
      const externalLockDenied = preset === 'strict' && Boolean(externalLockMismatch)

      let lockStatus: 'verified' | 'drifted' | 'unpinned' | 'corrupt'
      if (lockRead.exists && !lockRead.ok) {
        lockStatus = 'corrupt'
      } else if (!lockVerification.lockExists) {
        lockStatus = 'unpinned'
      } else if (lockVerification.verified.includes(name)) {
        lockStatus = 'verified'
      } else if (
        lockVerification.drifted.includes(name) ||
        lockVerification.missing.includes(name)
      ) {
        lockStatus = 'drifted'
      } else if (!Object.prototype.hasOwnProperty.call(lockRead.lock?.skills ?? {}, name)) {
        lockStatus = 'unpinned'
      } else {
        lockStatus = 'drifted'
      }
      if (lockStatus === 'corrupt') {
        reasons.push({
          code: 'skill-lock-corrupt',
          file: relFile(cwd, lockRead.path),
          detail: lockRead.error ?? 'corrupt skill lockfile',
        })
      } else if (lockStatus === 'drifted') {
        const skillIssues = lockVerification.issues.filter((entry) => entry.skill === name)
        if (skillIssues.length > 0) {
          for (const entry of skillIssues) {
            reasons.push({ code: entry.code, file: displayPath, detail: entry.detail })
          }
        } else {
          reasons.push({
            code: 'skill-lock-drift',
            file: displayPath,
            detail: `skills/${name} does not match skills.lock.json`,
          })
        }
      } else if (lockStatus === 'unpinned' && requireLock) {
        reasons.push({
          code: 'skill-lock-unpinned',
          file: displayPath,
          detail: `skills/${name} is not pinned in skills.lock.json (required by ${preset} preset)`,
        })
      }

      const lockBlocked = reasons.some((item) =>
        item.code === 'skill-lock-corrupt' ||
        item.code === 'skill-lock-unpinned' ||
        item.code === 'skill-lock-drift' ||
        item.code.startsWith('skill-lock-'),
      )
      const checks: SkillTrustChecks = {
        releaseSignature: 'not-applicable',
        digest: 'not-applicable',
        policy: capabilityDenied || lockBlocked || externalLockDenied ? 'denied' : 'not-applicable',
        frontmatter,
        staticFindings: findings.map(({ file: _file, ...finding }) => finding),
        runtimeConformance: 'unobserved',
      }
      const denied = frontmatter === 'invalid' ||
        capabilityDenied ||
        Boolean(quarantineRecord) ||
        externalLockDenied ||
        reasons.some((item) => HARD_REASON_CODES.has(item.code))
      const status = denied ? 'invalid' : 'published'
      skills.push({
        skill: name,
        scope,
        path: displayPath,
        status,
        admission: denied ? 'denied' : 'admitted',
        checks,
        declarations: { status: declarations.status, fields: declarations.fields },
        exemptions: [],
        packageDigest: actualPackageDigest,
        dependencies: depsInfo.report,
        capabilities: capInfo.report,
        lockStatus,
        dependencyGraphDigest: depsInfo.digest,
        capabilitySummary: capInfo.summary,
        quarantined: Boolean(quarantineRecord),
        ...(quarantineRecord
          ? { quarantineReason: quarantineRecord.reason, quarantine: quarantineRecord }
          : {}),
        reasons: dedupeProblems(reasons),
      })
    }
    const runtime = applyRuntimeEvidenceToSkills(skills, runtimeEvidence, preset)
    const summary = summarize(skills)
    const report: SkillTrustReport = {
      schema: TRUST_SCHEMA,
      scope: 'store',
      ok: summary.denied === 0 && summary.unknown === 0,
      enforcementTier,
      advisoryFindings: runtime.advisoryFindings,
      runtimeEvidenceDigest: runtime.evidenceDigest,
      source: {
        kind: 'store',
        root,
        manifestId: null,
        manifestVersion: null,
        policyHash: null,
        usable: true,
        signatureKeyId: null,
        problems: [],
      },
      summary,
      skills,
    }
    report.admissionResult = buildAdmissionResult(report)
    reports.push(report)
  }
  return reports
}

export function diagnoseLocalSkills(options: DiagnoseLocalSkillsOptions = {}): SkillTrustReport[] {
  const cwd = options.cwd ?? process.cwd()
  const home = options.home ?? os.homedir()
  const preset = normalizeSecurityPreset(options.preset) ?? DEFAULT_SECURITY_PRESET
  const reports = diagnoseLocalSkillsCore(options)
  if (reports.length === 0) return reports
  let teamSkills: SkillTrustSkill[] = []
  try {
    const config = loadConfig(cwd, home)
    const team = teamForConfig(config, { cwd, home })
    if (team.configured && team.root) {
      const teamReport = diagnoseTeamSkills({
        root: team.root,
        cwd,
        home,
        preset,
        ...(options.simulateQuarantine !== undefined ? { simulateQuarantine: options.simulateQuarantine } : {}),
        ...(typeof config.REVOCATION_MAX_AGE_HOURS === 'number'
          ? { revocationMaxAgeHours: config.REVOCATION_MAX_AGE_HOURS }
          : {}),
        sourceProblems: team.problems,
        node: team,
        ...(team.usable ? { manifest: team.manifest, effectivePolicy: team.policy } : {}),
      })
      teamSkills = teamReport.skills
    }
  } catch {
    teamSkills = []
  }
  const knownNodes = [
    ...closureNodesOf(teamSkills),
    ...reports.flatMap((report) => closureNodesOf(report.skills)),
  ]
  for (const report of reports) {
    applyDependencyClosure(report.skills, knownNodes, preset)
    const summary = summarize(report.skills)
    report.summary = summary
    report.ok = summary.denied === 0 && summary.unknown === 0
    report.admissionResult = buildAdmissionResult(report)
  }
  return reports
}
const admittedViewCache = new WeakMap<object, AdmittedTeamSkillsView>()

/**
 * The one admitted team-skill view (POLICY-002).
 *
 * Recall, promptContext, MCP recall, `nebis skills`, trace and the export plan
 * all read team skills through here instead of consuming `team.skills`
 * directly. A skill is visible only when the shared diagnosis admits it;
 * denied, excluded (revoked), unknown and static-blocked skills are reported
 * separately for diagnostics but never handed to an agent.
 *
 * The view is cached on the command's `__teamState` snapshot so one command
 * diagnoses the team once and every consumer sees the same answer.
 */
export function admittedTeamSkills(
  config: Record<string, unknown> = {},
  {
    cwd = process.cwd(),
    home = os.homedir(),
    env = process.env,
    now = Date.now(),
  }: { cwd?: string; home?: string; env?: NodeJS.ProcessEnv; now?: number } = {},
): AdmittedTeamSkillsView {
  const team = teamForConfig(config, { cwd, home, env })
  const cacheKey = (config as { __teamState?: object } | null | undefined)?.__teamState ?? team
  const cached = admittedViewCache.get(cacheKey)
  if (cached) return cached
  const empty: AdmittedTeamSkillsView = {
    configured: false,
    report: null,
    blocking: { ok: true, deniedSkills: [], unknownSkills: [], revokedSkills: [], blockingReasons: [], warnings: [] },
    admitted: [],
    denied: [],
    excluded: [],
    unknown: [],
    contentDigests: {},
  }
  if (!team.configured) {
    admittedViewCache.set(cacheKey, empty)
    return empty
  }
  const report = diagnoseTeamSkills({
    root: team.root ?? cwd,
    cwd,
    home,
    env,
    now,
    sourceProblems: team.problems,
    node: team,
    ...(normalizeSecurityPreset(config.SECURITY_PRESET) ? { preset: String(config.SECURITY_PRESET) } : {}),
    ...(typeof config.REVOCATION_MAX_AGE_HOURS === 'number'
      ? { revocationMaxAgeHours: config.REVOCATION_MAX_AGE_HOURS }
      : {}),
    ...(team.usable ? { manifest: team.manifest, effectivePolicy: team.policy } : {}),
  })
  const blocking = reportBlocking(report)
  const admittedNames = new Set(
    report.skills.filter((skill) => skill.admission === 'admitted').map((skill) => skill.skill),
  )
  const contentDigests: Record<string, string> = {}
  for (const skill of report.skills) {
    if (skill.admission === 'admitted' && typeof skill.skillSha256 === 'string') {
      contentDigests[skill.skill] = skill.skillSha256
    }
  }
  const view: AdmittedTeamSkillsView = {
    configured: true,
    report,
    blocking,
    admitted: (team.skills ?? []).filter((skill) => admittedNames.has(skill.name)),
    denied: report.skills.filter((skill) => skill.admission === 'denied').map((skill) => skill.skill),
    excluded: report.skills.filter((skill) => skill.admission === 'excluded').map((skill) => skill.skill),
    unknown: report.skills.filter((skill) => skill.admission === 'unknown').map((skill) => skill.skill),
    contentDigests,
  }
  admittedViewCache.set(cacheKey, view)
  return view
}

/**
 * The one conclusion function used by doctor, export and team validation.
 */
export function reportBlocking(report: SkillTrustReport | null | undefined): BlockingConclusion {
  if (!report) return { ok: true, deniedSkills: [], unknownSkills: [], revokedSkills: [], blockingReasons: [], warnings: [] }
  const deniedSkills: string[] = []
  const unknownSkills: string[] = []
  const revokedSkills: string[] = []
  const blockingReasons = new Set<string>()
  const warnings: BlockingWarning[] = []
  for (const skill of report.skills ?? []) {
    const isRevoked = skill.status === 'revoked' || (skill.reasons ?? []).some((reason) => reason.code === 'skill-revoked')
    if (isRevoked) {
      revokedSkills.push(skill.skill)
      blockingReasons.add('skill-revoked')
    }
    if (skill.admission === 'denied' || skill.admission === 'unknown') {
      const target = skill.admission === 'denied' ? deniedSkills : unknownSkills
      target.push(skill.skill)
      for (const reason of skill.reasons ?? []) {
        if (reason.code === 'declaration-invalid' || reason.code === 'skill-revoked') continue
        blockingReasons.add(reason.code)
      }
    }
    for (const finding of skill.checks?.staticFindings ?? []) {
      if (BLOCKABLE_STATIC_CODES.has(finding.code)) {
        if (!skill.reasons?.some((reason) => reason.code === 'static-finding-blocked')) {
          warnings.push({
            code: finding.code,
            file: skill.path,
            detail: finding.detail,
          })
        }
      }
    }
    if (skill.admission !== 'denied') {
      for (const reason of skill.reasons ?? []) {
        if (reason.code === 'external-lock-mismatch') {
          warnings.push({
            code: reason.code,
            file: reason.file ?? 'skills-lock.json',
            detail: reason.detail,
          })
        }
      }
    }
  }
  for (const item of report.source?.problems ?? []) blockingReasons.add(item.code)
  return {
    ok: report.ok === true && revokedSkills.length === 0,
    deniedSkills,
    unknownSkills,
    revokedSkills,
    blockingReasons: [...blockingReasons],
    warnings,
  }
}

export function renderSkillTrustLines(skillTrust: SkillTrustViewLike | null | undefined, { zh = false }: { zh?: boolean } = {}): string[] {
  if (!skillTrust) return []
  const reports = [skillTrust.team, ...(skillTrust.local ?? [])].filter((report): report is SkillTrustReport => Boolean(report))
  const anyObserved = reports.some((report) =>
    (report.skills ?? []).some(
      (skill) => typeof skill.checks?.runtimeConformance === 'string' && skill.checks.runtimeConformance !== 'unobserved',
    ),
  )
  const tier = reports.map((report) => report.enforcementTier).find((value) => typeof value === 'string')
  const tierSuffix = tier ? ` [enforcementTier=${tier}]` : ''
  const title =
    (zh
      ? anyObserved
        ? '技能信任（C1–C3；runtimeConformance=observed|unobserved）'
        : '技能信任（C1–C3；runtimeConformance=unobserved）'
      : anyObserved
        ? 'skill trust (C1–C3; runtimeConformance=observed|unobserved)'
        : 'skill trust (C1–C3; runtimeConformance=unobserved)') +
    tierSuffix +
    ':'
  const lines = [title]
  if (reports.length === 0) {
    lines.push(zh ? '  （无）' : '  (none)')
    return lines
  }
  if (tier) lines.push(zh ? `  enforcementTier=${tier}` : `  enforcementTier=${tier}`)
  for (const report of reports) {
    const sourceCodes = (report.source?.problems ?? [])
      .map((item) => item.code)
      .filter((code, index, all) => typeof code === 'string' && all.indexOf(code) === index)
    if (report.source?.usable === false) {
      const codes = sourceCodes.join(', ') || 'unknown'
      lines.push(`  ${report.source.kind}  source=unusable  reasons=${codes}`)
    } else if (sourceCodes.length > 0) {
      lines.push(`  ${report.source?.kind ?? 'team'}  source=blocked  reasons=${sourceCodes.join(', ')}`)
    }
    if ((report.skills ?? []).length === 0) {
      if (report.source?.usable !== false && sourceCodes.length === 0) {
        lines.push(`  ${report.source.kind}  (none)`)
      }
      continue
    }
    for (const skill of report.skills) {
      const checks = skill.checks
      const codes = (skill.reasons ?? [])
        .map((item) => item.code)
        .filter((code, index, all) => all.indexOf(code) === index)
      const advisoryCount = Array.isArray(skill.advisoryFindings) ? skill.advisoryFindings.length : 0
      const lockToken =
        typeof skill.lockStatus === 'string' && skill.lockStatus !== 'not-applicable'
          ? ` lock=${skill.lockStatus}`
          : ''
      lines.push(
        `  ${oneLine(skill.scope, 32)}/${oneLine(skill.skill, 120)}  ${skill.admission}  ` +
        `signature=${checks.releaseSignature} digest=${checks.digest} policy=${checks.policy} ` +
        `frontmatter=${checks.frontmatter} findings=${checks.staticFindings.length} ` +
        `runtimeConformance=${checks.runtimeConformance} exemptions=${(skill.exemptions ?? []).length} ` +
        `deps=${skill.dependencies?.deterministicCount ?? 0}/${skill.dependencies?.heuristicCount ?? 0} ` +
        `caps=${skill.capabilities?.status ?? 'n/a'} cap=${skill.capabilities?.status ?? 'n/a'}` +
        lockToken +
        ` runtime=${checks.runtimeConformance}` +
        (skill.quarantined ? ' [quarantined]' : '') +
        (advisoryCount > 0 ? ` advisory=${advisoryCount}` : '') +
        (codes.length > 0 ? ` reasons=${codes.map((code) => oneLine(code, 80)).join(',')}` : ''),
      )
      for (const finding of checks.staticFindings) {
        lines.push(`    finding=${finding.code} source=${finding.source} severity=${finding.severity} ${finding.detail}`)
      }
      for (const violation of (skill.runtimeViolations ?? []) as Array<Record<string, unknown>>) {
        lines.push(
          `    runtimeViolation=${oneLine(violation.code, 80)} tier=${oneLine(violation.tier, 16)} ` +
          `severity=${oneLine(violation.severity, 16)} target=${oneLine(violation.target ?? '', 120)} ${oneLine(violation.detail ?? '', 160)}`,
        )
      }
      for (const finding of (skill.advisoryFindings ?? []) as Array<Record<string, unknown>>) {
        lines.push(
          `    advisory=${oneLine(finding.ruleId ?? '', 80)} source=${oneLine(finding.source ?? 'advisory', 32)} ` +
          `severity=${oneLine(finding.severity ?? '', 16)} tool=${oneLine(finding.tool ?? '', 80)} ${oneLine(finding.message ?? '', 160)}`,
        )
      }
      for (const exemption of skill.exemptions ?? []) {
        lines.push(
          `    exemption=${exemption.code} status=${exemption.status} ` +
          `approvedBy=${oneLine(exemption.approvedBy, 80)} approvedAt=${exemption.approvedAt} expiresAt=${exemption.expiresAt}` +
          (exemption.ticket ? ` ticket=${oneLine(exemption.ticket, 80)}` : ''),
        )
      }
    }
  }
  return lines
}
