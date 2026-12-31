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
import { localPathIn } from './publish-gates.js'
import { hasRuleBypassText, secondControlLayer } from './risk.js'
import { findSecrets } from './secrets.js'
import { layout, listSkills, orphanSkillDirs, skillDir } from './store.js'
import { findRevocation, loadTeamNode, manifestRevocations, readManifest, readTeamSkills, revocationTimeOf, revocationUpdatedAt, teamForConfig, teamPolicyHash } from './team.js'
import { verifyTeamNodeSignatureResult } from './team-signature.js'
import { conflictMarker, oneLine, sha256 } from './util.js'
import { ValidationError, assertSkillFrontmatter } from './validate.js'
import type { TeamManifestData, TeamNode, TeamProblem, TeamRevoked, TeamSkill } from './team.js'
import type { CanonicalTeamPolicy, TeamSkillExemption } from './team-policy.js'
import type { SignatureKeyIdStatus, SignatureProblem } from './team-signature.js'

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

export interface DiagnoseTeamSkillsOptions {
  root?: string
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

function staticFindingsFor(text: unknown, file: string): StaticFinding[] {
  if (typeof text !== 'string' || text === '') return []
  const findings: StaticFinding[] = []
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
  return findings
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

export function diagnoseTeamSkills({
  root,
  manifest: givenManifest,
  effectivePolicy: givenPolicy,
  sourceProblems: givenSourceProblems,
  loadedSkills: givenLoaded,
  skillProblems: givenSkillProblems,
  node: givenNode,
  signature: givenSignature,
  home = os.homedir(),
  env = process.env,
  now = Date.now(),
}: DiagnoseTeamSkillsOptions = {}): SkillTrustReport {
  const absRoot = path.resolve(root ?? '.')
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
      const reasons = [
        ...sourceProblems.map((item) => ({
          code: item.code,
          file: item.file,
          detail: item.detail,
        })),
      ]
      skills.push({
        skill: name,
        scope: 'team',
        path: file,
        status: 'invalid',
        admission: 'unknown',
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
    const staticPolicyBlock = effectivePolicy?.skills?.staticFindings === 'block'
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
      const findings = staticFindingsFor(text, fileRel)
      for (const finding of findings) {
        if (finding.code === 'secret' || finding.code === 'local-path') {
          reasons.push({ code: finding.code, file: fileRel, detail: finding.detail })
        } else if (staticPolicyBlock && (finding.code === 'bypass-phrase' || finding.code === 'second-control-layer')) {
          if (!activeExemptionCodes.has(finding.code)) {
            reasons.push({
              code: 'static-finding-blocked',
              file: fileRel,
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
            (finding.code === 'bypass-phrase' || finding.code === 'second-control-layer') &&
            !activeExemptionCodes.has(finding.code)),
      )
      const policy = revoked || staticDenied || listDeniedReason !== null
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
      const admission = admissionFrom({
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
        packageDigest: loadedSkill?.packageDigest ?? null,
        packageCoverage: loadedSkill?.packageCoverage ?? 'unavailable',
        packageFiles: loadedSkill?.packageFiles ?? 0,
        version: (state as { version?: string | null }).version ?? null,
        revokedAt,
        since: revocationEntry?.since ?? revocationEntry?.revokedAt ?? null,
        ...(revocationEntry?.status ? { revocationStatus: revocationEntry.status } : {}),
        ...(revocationEntry?.inherited ? { inheritedRevoked: true } : {}),
        reasons: dedupeProblems(reasons.map((item) => ({ ...item, file: item.file ?? fileRel }))),
      })
    }
  }

  const summary = summarize(skills)
  const ok = usable && summary.denied === 0 && summary.unknown === 0
  const reportRevocations = allRevocations()
  const report: SkillTrustReport = {
    schema: TRUST_SCHEMA,
    scope: 'team',
    ok,
    source: {
      kind: 'team',
      root: absRoot,
      manifestId: manifest?.id ?? null,
      manifestVersion: manifest?.version ?? null,
      publishedAt: manifest?.publishedAt ?? null,
      revocationUpdatedAt: revocationUpdatedAt(reportRevocations),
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

export function diagnoseLocalSkills({
  cwd = process.cwd(),
  home = os.homedir(),
  scopes = ['project', 'user', 'builtin'],
}: DiagnoseLocalSkillsOptions = {}): SkillTrustReport[] {
  const issues = skillFileIssues(cwd, { home })
  const issuesByKey = new Map<string, (typeof issues)[number]>(issues.map((item) => [`${item.scope}/${item.name}`, item]))
  const reports: SkillTrustReport[] = []
  for (const scope of scopes) {
    const names = [...new Set([...listSkills(scope, { cwd, home }), ...orphanSkillDirs(scope, { cwd, home })])].sort()
    if (scope === 'builtin' && names.length === 0) continue
    const root = layout(scope, { cwd, home }).root
    const skills: SkillTrustSkill[] = []
    for (const name of names) {
      const issue = issuesByKey.get(`${scope}/${name}`)
      const file = path.join(skillDir(scope, name, { cwd, home }), 'SKILL.md')
      const displayPath = relFile(cwd, file)
      const reasons: SkillTrustProblem[] = []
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
      const findings = staticFindingsFor(text, displayPath)
      for (const finding of findings) {
        if (finding.code === 'secret' || finding.code === 'local-path') {
          reasons.push({ code: finding.code, file: displayPath, detail: finding.detail })
        }
      }
      const declarations = text === null
        ? { status: 'not-applicable', fields: [], reasons: [] }
        : parseDeclarations(text, displayPath)
      if (declarations.status === 'invalid') reasons.push(...declarations.reasons)
      const checks: SkillTrustChecks = {
        releaseSignature: 'not-applicable',
        digest: 'not-applicable',
        policy: 'not-applicable',
        frontmatter,
        staticFindings: findings.map(({ file: _file, ...finding }) => finding),
        runtimeConformance: 'unobserved',
      }
      const denied = frontmatter === 'invalid' ||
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
        reasons: dedupeProblems(reasons),
      })
    }
    const summary = summarize(skills)
    const report: SkillTrustReport = {
      schema: TRUST_SCHEMA,
      scope: 'store',
      ok: summary.denied === 0 && summary.unknown === 0,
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
    home,
    env,
    now,
    sourceProblems: team.problems,
    node: team,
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
      if (finding.code === 'bypass-phrase' || finding.code === 'second-control-layer') {
        if (!skill.reasons?.some((reason) => reason.code === 'static-finding-blocked')) {
          warnings.push({
            code: finding.code,
            file: skill.path,
            detail: finding.detail,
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
  const title = zh
    ? '技能信任（C1–C3；runtimeConformance=unobserved）:'
    : 'skill trust (C1–C3; runtimeConformance=unobserved):'
  const lines = [title]
  const reports = [skillTrust.team, ...(skillTrust.local ?? [])].filter((report): report is SkillTrustReport => Boolean(report))
  if (reports.length === 0) {
    lines.push(zh ? '  （无）' : '  (none)')
    return lines
  }
  for (const report of reports) {
    if (report.source?.usable === false) {
      const codes = (report.source.problems ?? []).map((item) => item.code).join(', ') || 'unknown'
      lines.push(`  ${report.source.kind}  source=unusable  reasons=${codes}`)
    }
    if ((report.skills ?? []).length === 0) {
      if (report.source?.usable !== false) lines.push(`  ${report.source.kind}  (none)`)
      continue
    }
    for (const skill of report.skills) {
      const checks = skill.checks
      const codes = (skill.reasons ?? [])
        .map((item) => item.code)
        .filter((code, index, all) => all.indexOf(code) === index)
      lines.push(
        `  ${oneLine(skill.scope, 32)}/${oneLine(skill.skill, 120)}  ${skill.admission}  ` +
        `signature=${checks.releaseSignature} digest=${checks.digest} policy=${checks.policy} ` +
        `frontmatter=${checks.frontmatter} findings=${checks.staticFindings.length} ` +
        `runtimeConformance=${checks.runtimeConformance} exemptions=${(skill.exemptions ?? []).length}` +
        (codes.length > 0 ? ` reasons=${codes.map((code) => oneLine(code, 80)).join(',')}` : ''),
      )
      for (const finding of checks.staticFindings) {
        lines.push(`    finding=${finding.code} source=${finding.source} severity=${finding.severity} ${finding.detail}`)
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
