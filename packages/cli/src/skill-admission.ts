/**
 * Shared host-export preflight and admission ledger records.
 *
 * Every path that writes host-visible skills (export, export --pack and the
 * automatic export/refresh hooks) runs this preflight. It delegates all policy
 * and static checks to skill-trust.mjs so there is exactly one diagnosis and
 * one blocking conclusion.
 */
import { sign as cryptoSign, verify as cryptoVerify } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { computeSkillPackage } from './skill-package.js'
import { MAX_SKILL_BYTES, diagnoseLocalSkills, diagnoseTeamSkills, reportBlocking } from './skill-trust.js'
import { layout, listSkills } from './store.js'
import { isNameLevelRevocation, revocationUpdatedAt, teamForConfig } from './team.js'
import type { TeamRevoked } from './team.js'
import { DEFAULT_SECURITY_PRESET, getPresetDefinition, normalizeSecurityPreset, stricterPreset } from './policy-presets.js'
import { readIngestedRuntimeEvidence } from './runtime-evidence.js'
import { verifySkillLock } from './skill-lock.js'
import { readQuarantinedSkills } from './skill-quarantine.js'
import { sha256 } from './util.js'

export type AdmissionSource = 'export' | 'export-pack' | 'auto-export'

export const ADMISSION_SOURCES: readonly AdmissionSource[] = Object.freeze([
  'export',
  'export-pack',
  'auto-export',
] as const)

export interface AdmissionExemptionEntry {
  code: string
  approvedBy: string
  approvedAt: string
  expiresAt: string
  ticket?: string
}

export interface AdmissionDecisionRecord {
  skill: string
  admission: string
  reasons: string[]
  exemptions?: AdmissionExemptionEntry[]
}

export interface PolicyDecisionChain {
  schema: 1
  preset: string
  policyHash: string | null
  matchedRules: string[]
  packageDigests: Record<string, string>
  dependencyGraphDigests: Record<string, string>
  capabilitySummary: Record<string, string>
  advisoryDigests: string[]
}

export interface AdmissionLedgerRecord {
  [key: string]: unknown
  ts: string
  scope: string | undefined
  event: 'skill:admission'
  source: AdmissionSource
  teamId: string | null
  policyHash: string | null
  ok: boolean
  summary: Record<string, unknown> | null
  decisions: AdmissionDecisionRecord[]
  policyDecisionChain: PolicyDecisionChain
  sourceProblems?: string[]
  /** SHA-256 of each admitted SKILL.md, keyed by skill name (POLICY-009). */
  contentDigests?: Record<string, string>
  revocationUpdatedAt?: string | null
  revokedSkills?: string[]
}

interface TrustSkillReasonLike {
  code: string
}

interface TrustSkillExemptionLike {
  status?: string
  code: string
  approvedBy: string
  approvedAt: string
  expiresAt: string
  ticket?: string
}

interface TrustSkillEntryLike {
  skill: string
  admission: string
  skillSha256?: string | null
  packageDigest?: string | null
  dependencyGraphDigest?: string | null
  dependencies?: unknown
  capabilitySummary?: unknown
  capabilities?: unknown
  advisoryDigest?: unknown
  reasons?: readonly TrustSkillReasonLike[]
  exemptions?: readonly TrustSkillExemptionLike[]
}

interface TrustReportLike {
  ok?: boolean
  summary?: Record<string, unknown> | null
  source?: {
    manifestId?: string | null
    policyHash?: string | null
    preset?: string | null
    problems?: ReadonlyArray<{ code: string }>
    advisoryDigests?: readonly string[]
    dependencyGraphDigests?: Record<string, string>
    capabilitySummary?: Record<string, string>
  } | null
  skills?: readonly TrustSkillEntryLike[]
}

export interface BuildAdmissionLedgerRecordOptions {
  scope?: string
  source?: string
  report?: TrustReportLike | null
  now?: number
  preset?: string
  policyHash?: string | null
  cwd?: string
  home?: string
  packageDigests?: Record<string, string>
  dependencyGraphDigests?: Record<string, string>
  capabilitySummary?: Record<string, string>
  advisoryDigests?: readonly string[]
  matchedRules?: readonly string[]
}

export interface TeamResolutionLike {
  configured?: boolean
  usable?: boolean
  root?: string | null
  manifest?: unknown
  policy?: unknown
  problems?: unknown
  skills?: ReadonlyArray<{ name?: unknown; dir?: unknown; file?: unknown }>
  [key: string]: unknown
}

export interface PreflightTeamHostExportOptions {
  config?: Record<string, unknown>
  scope?: string
  cwd?: string
  home?: string
  env?: NodeJS.ProcessEnv
  source?: string
  now?: number
  team?: TeamResolutionLike | null
}

const EMPTY_BLOCKING = Object.freeze({
  ok: true,
  deniedSkills: [] as string[],
  unknownSkills: [] as string[],
  revokedSkills: [] as string[],
  blockingReasons: [] as string[],
  warnings: [] as unknown[],
})

function plainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function decisionRecords(report: TrustReportLike | null | undefined): AdmissionDecisionRecord[] {
  return [...(report?.skills ?? [])]
    .map((skill: TrustSkillEntryLike) => {
      const decision: AdmissionDecisionRecord = {
        skill: skill.skill,
        admission: skill.admission,
        reasons: [
          ...new Set(
            (skill.reasons ?? [])
              .map((item: TrustSkillReasonLike) => item.code)
              .filter((code: string) => code !== 'declaration-invalid'),
          ),
        ].sort(),
      }
      const exemptions: AdmissionExemptionEntry[] = (skill.exemptions ?? [])
        .filter((entry: TrustSkillExemptionLike) => entry.status === 'applied')
        .map((entry: TrustSkillExemptionLike) => ({
          code: entry.code,
          approvedBy: entry.approvedBy,
          approvedAt: entry.approvedAt,
          expiresAt: entry.expiresAt,
          ...(entry.ticket ? { ticket: entry.ticket } : {}),
        }))
        .sort((a: AdmissionExemptionEntry, b: AdmissionExemptionEntry) => a.code.localeCompare(b.code))
      if (exemptions.length > 0) decision.exemptions = exemptions
      return decision
    })
    .sort((a: AdmissionDecisionRecord, b: AdmissionDecisionRecord) => a.skill.localeCompare(b.skill))
}

function sortedStringRecord(record: Record<string, string>): Record<string, string> {
  return Object.fromEntries(Object.entries(record).sort(([a], [b]) => a.localeCompare(b)))
}

function ingestedAdvisoryDigests(scope: string | undefined, { cwd, home }: { cwd: string; home: string }): string[] {
  if (!scope) return []
  try {
    const evidence = readIngestedRuntimeEvidence(layout(scope, { cwd, home }).root)
    return typeof evidence?.evidenceDigest === 'string' && evidence.evidenceDigest !== ''
      ? [evidence.evidenceDigest]
      : []
  } catch {
    return []
  }
}

function capabilitySummaryOf(skill: TrustSkillEntryLike): string | null {
  if (typeof skill.capabilitySummary === 'string' && skill.capabilitySummary.trim() !== '') {
    return skill.capabilitySummary.trim()
  }
  if (typeof skill.capabilities === 'string' && skill.capabilities.trim() !== '') return skill.capabilities.trim()
  if (Array.isArray(skill.capabilities)) {
    const values = skill.capabilities.filter((entry): entry is string => typeof entry === 'string')
    return values.length > 0 ? values.join(',') : null
  }
  if (plainObject(skill.capabilities)) {
    const status = typeof skill.capabilities.status === 'string' ? skill.capabilities.status : ''
    const digest = typeof skill.capabilities.digest === 'string' ? skill.capabilities.digest : ''
    if (status || digest) return [status, digest].filter(Boolean).join(' ')
    return JSON.stringify(skill.capabilities)
  }
  if (plainObject(skill.dependencies) && typeof skill.dependencies.digest === 'string') {
    return null
  }
  return null
}

function buildPolicyDecisionChain(
  report: TrustReportLike | null | undefined,
  options: BuildAdmissionLedgerRecordOptions,
  policyHash: string | null,
): PolicyDecisionChain {
  const preset =
    normalizeSecurityPreset(options.preset) ??
    normalizeSecurityPreset(report?.source?.preset) ??
    DEFAULT_SECURITY_PRESET
  const matched = new Set<string>(options.matchedRules ?? [])
  const packageDigests: Record<string, string> = { ...(options.packageDigests ?? {}) }
  const dependencyGraphDigests: Record<string, string> = {
    ...(report?.source?.dependencyGraphDigests ?? {}),
    ...(options.dependencyGraphDigests ?? {}),
  }
  const capabilitySummary: Record<string, string> = {
    ...(report?.source?.capabilitySummary ?? {}),
    ...(options.capabilitySummary ?? {}),
  }
  const advisoryDigests = new Set<string>(report?.source?.advisoryDigests ?? [])
  for (const digest of options.advisoryDigests ?? []) advisoryDigests.add(digest)
  for (const skill of report?.skills ?? []) {
    for (const reason of skill.reasons ?? []) {
      if (typeof reason.code === 'string' && reason.code !== 'declaration-invalid') matched.add(reason.code)
    }
    if (typeof skill.packageDigest === 'string' && skill.packageDigest !== '') {
      packageDigests[skill.skill] = skill.packageDigest
    }
    const dependencyDigest =
      typeof skill.dependencyGraphDigest === 'string' && skill.dependencyGraphDigest !== ''
        ? skill.dependencyGraphDigest
        : plainObject(skill.dependencies) && typeof skill.dependencies.digest === 'string'
          ? skill.dependencies.digest
          : null
    if (dependencyDigest !== null) {
      dependencyGraphDigests[skill.skill] = dependencyDigest
    }
    const capability = capabilitySummaryOf(skill)
    if (capability !== null) capabilitySummary[skill.skill] = capability
    if (typeof skill.advisoryDigest === 'string' && skill.advisoryDigest !== '') {
      advisoryDigests.add(skill.advisoryDigest)
    }
  }
  return {
    schema: 1,
    preset,
    policyHash,
    matchedRules: [...matched].sort(),
    packageDigests: sortedStringRecord(packageDigests),
    dependencyGraphDigests: sortedStringRecord(dependencyGraphDigests),
    capabilitySummary: sortedStringRecord(capabilitySummary),
    advisoryDigests: [...advisoryDigests].sort(),
  }
}

/** Build the append-only `skill:admission` ledger record from a TrustReport. */
export function buildAdmissionLedgerRecord({
  scope,
  source = 'export',
  report,
  now = Date.now(),
  policyHash,
  ...chainOptions
}: BuildAdmissionLedgerRecordOptions = {}): AdmissionLedgerRecord {
  if (!ADMISSION_SOURCES.includes(source as AdmissionSource)) {
    throw new Error(`unknown skill admission source: ${source}`)
  }
  const typedSource = source as AdmissionSource
  const decisions = decisionRecords(report)
  const sourceProblems = report?.source?.problems ?? []
  const contentDigests: Record<string, string> = {}
  for (const skill of report?.skills ?? []) {
    if (skill.admission === 'admitted' && typeof skill.skillSha256 === 'string') {
      contentDigests[skill.skill] = skill.skillSha256
    }
  }
  const excluded = Number((report?.summary as { excluded?: unknown } | null | undefined)?.excluded ?? 0)
  const revokedSkills = decisions.filter((decision) => decision.admission === 'excluded' || decision.reasons.includes('skill-revoked')).map((decision) => decision.skill)
  const effectivePolicyHash = policyHash ?? report?.source?.policyHash ?? null
  const ingestedAdvisory = ingestedAdvisoryDigests(scope, {
    cwd: chainOptions.cwd ?? process.cwd(),
    home: chainOptions.home ?? os.homedir(),
  })
  const advisoryDigests = [...new Set([...(chainOptions.advisoryDigests ?? []), ...ingestedAdvisory])]
  const policyDecisionChain = buildPolicyDecisionChain(
    report,
    { policyHash: effectivePolicyHash, ...chainOptions, advisoryDigests },
    effectivePolicyHash,
  )
  return {
    ts: new Date(now).toISOString(),
    scope,
    event: 'skill:admission',
    source: typedSource,
    teamId: report?.source?.manifestId ?? null,
    policyHash: effectivePolicyHash,
    // A revoked/excluded skill is not a clean admission: machine consumers use
    // `ok` and `admissionResult.decision` to decide whether an export succeeded
    // (REVOCATION-009).
    ok: report?.ok === true && excluded === 0 && revokedSkills.length === 0,
    summary: report?.summary ?? null,
    decisions,
    policyDecisionChain,
    ...(sourceProblems.length > 0
      ? { sourceProblems: [...new Set(sourceProblems.map((item) => item.code))] }
      : {}),
    ...(Object.keys(contentDigests).length > 0 ? { contentDigests } : {}),
    revocationUpdatedAt: typeof (report?.source as { revocationUpdatedAt?: unknown } | null | undefined)?.revocationUpdatedAt === 'string'
      ? ((report!.source as { revocationUpdatedAt?: string }).revocationUpdatedAt ?? null)
      : null,
    ...(revokedSkills.length > 0 ? { revokedSkills } : {}),
  }
}

export const ADMISSION_PROVENANCE_FORMAT = 'nebis-admission-provenance/v1'
export const ADMISSION_PROVENANCE_PREDICATE_TYPE = 'urn:nebis:attestation:skill-admission:v1'
export const INTOTO_STATEMENT_TYPE = 'https://in-toto.io/Statement/v1'
export const DSSE_PAYLOAD_TYPE = 'application/vnd.in-toto+json'

export interface AdmissionProvenanceSubject {
  name: string
  packageDigest: string | null
  skillSha256: string | null
  digest?: { sha256: string }
}

export interface AdmissionProvenance {
  _type: typeof INTOTO_STATEMENT_TYPE
  format: typeof ADMISSION_PROVENANCE_FORMAT
  predicateType: typeof ADMISSION_PROVENANCE_PREDICATE_TYPE
  subject: AdmissionProvenanceSubject[]
  predicate: {
    scope: string
    preset: string
    policyHash: string | null
    teamId: string | null
    decisions: AdmissionDecisionRecord[]
    generatedAt: string
  }
}

export interface DsseSignature {
  keyid: string
  sig: string
}

export interface DsseEnvelope {
  payloadType: string
  payload: string
  signatures: DsseSignature[]
}

export interface SignAdmissionProvenanceDsseOptions {
  privateKeyPem: string
  keyId?: string
}

export interface VerifyAdmissionProvenanceDsseOptions {
  publicKeyPem: string
}

export interface VerifyAdmissionProvenanceDsseResult {
  ok: boolean
  error?: string
  statement?: AdmissionProvenance | Record<string, unknown>
  keyid?: string
}

function subjectDigestSha256(packageDigest: string | null, skillSha256: string | null): string | null {
  if (typeof packageDigest === 'string' && packageDigest.trim() !== '') {
    const stripped = packageDigest.trim().replace(/^sha256:/i, '')
    if (stripped !== '') return stripped.toLowerCase()
  }
  if (typeof skillSha256 === 'string' && skillSha256.trim() !== '') {
    return skillSha256.trim().toLowerCase()
  }
  return null
}

/**
 * Build a subject carrying `digest: { sha256 }` for JSON/SD-JWT/DSSE
 * consumers. The digest property is materialized by `toJSON` so existing
 * in-process deep-equality checks of the legacy subject fields keep working
 * exactly as before SPEC-43.
 */
function provenanceSubject(name: string, packageDigest: string | null, skillSha256: string | null): AdmissionProvenanceSubject {
  const subject: AdmissionProvenanceSubject = { name, packageDigest, skillSha256 }
  const sha = subjectDigestSha256(packageDigest, skillSha256)
  const digest = sha !== null ? { sha256: sha } : undefined
  Object.defineProperty(subject, 'digest', {
    value: digest,
    enumerable: false,
    configurable: true,
    writable: true,
  })
  Object.defineProperty(subject, 'toJSON', {
    enumerable: false,
    value(this: AdmissionProvenanceSubject) {
      const out: Record<string, unknown> = {
        name: this.name,
        packageDigest: this.packageDigest,
        skillSha256: this.skillSha256,
      }
      if (this.digest && typeof this.digest.sha256 === 'string') out.digest = this.digest
      return out
    },
  })
  return subject
}

export interface BuildAdmissionProvenanceOptions {
  scope?: string
  preset?: string
  generatedAt?: string | number | Date
  policyHash?: string | null
  teamId?: string | null
}

interface AdmissionsAuditEventLike {
  ts?: string | null
  source?: string | null
  teamId?: string | null
  policyHash?: string | null
  decisions?: AdmissionDecisionRecord[]
  contentDigests?: Record<string, string>
  policyDecisionChain?: Partial<PolicyDecisionChain> | null
}

interface AdmissionsAuditReportLike {
  events?: readonly AdmissionsAuditEventLike[]
}

function provenanceGeneratedAt(value: BuildAdmissionProvenanceOptions['generatedAt']): string {
  if (typeof value === 'string' && Number.isFinite(Date.parse(value))) return value
  if (value instanceof Date) return value.toISOString()
  const ms = typeof value === 'number' && Number.isFinite(value) ? value : Date.now()
  return new Date(ms).toISOString()
}

/**
 * Build an in-toto/SLSA-inspired offline attestation for skill admission.
 * Accepts either a live TrustReport (`skills[]`) or the ledger-derived
 * SkillAdmissionsReport (`events[]`) so `report --provenance` never re-runs
 * admission.
 */
export function buildAdmissionProvenance(
  report: unknown,
  { scope = 'project', preset, generatedAt, policyHash, teamId }: BuildAdmissionProvenanceOptions = {},
): AdmissionProvenance {
  let subject: AdmissionProvenanceSubject[] = []
  let decisions: AdmissionDecisionRecord[] = []
  let resolvedPolicyHash: string | null = policyHash ?? null
  let resolvedTeamId: string | null = teamId ?? null
  let resolvedPreset: string | null = normalizeSecurityPreset(preset)
  let reportPreset: string | null = null

  const candidate = report !== null && typeof report === 'object' ? report : null
  if (candidate && Array.isArray((candidate as TrustReportLike).skills)) {
    const trust = candidate as TrustReportLike
    decisions = decisionRecords(trust)
    subject = [...(trust.skills ?? [])]
      .map((skill) => provenanceSubject(
        skill.skill,
        typeof skill.packageDigest === 'string' ? skill.packageDigest : null,
        typeof skill.skillSha256 === 'string' ? skill.skillSha256 : null,
      ))
      .sort((a, b) => a.name.localeCompare(b.name))
    resolvedPolicyHash = resolvedPolicyHash ?? trust.source?.policyHash ?? null
    resolvedTeamId = resolvedTeamId ?? trust.source?.manifestId ?? null
    reportPreset = normalizeSecurityPreset(trust.source?.preset)
  } else if (candidate && Array.isArray((candidate as AdmissionsAuditReportLike).events)) {
    const audit = candidate as AdmissionsAuditReportLike
    const latest = new Map<string, {
      decision: AdmissionDecisionRecord
      packageDigest: string | null
      skillSha256: string | null
    }>()
    let latestPolicyHash: string | null = null
    let latestTeamId: string | null = null
    let latestPreset: string | null = null
    for (const event of audit.events ?? []) {
      if (typeof event.policyHash === 'string') latestPolicyHash = event.policyHash
      if (typeof event.teamId === 'string') latestTeamId = event.teamId
      const eventPreset = normalizeSecurityPreset(event.policyDecisionChain?.preset)
      if (eventPreset !== null) latestPreset = eventPreset
      for (const decision of event.decisions ?? []) {
        if (!decision || typeof decision.skill !== 'string') continue
        const existing = latest.get(decision.skill)
        latest.set(decision.skill, {
          decision: {
            skill: decision.skill,
            admission: decision.admission,
            reasons: [...new Set(decision.reasons ?? [])].sort(),
            ...(Array.isArray(decision.exemptions) && decision.exemptions.length > 0
              ? { exemptions: decision.exemptions }
              : {}),
          },
          packageDigest: typeof event.policyDecisionChain?.packageDigests?.[decision.skill] === 'string'
            ? event.policyDecisionChain.packageDigests[decision.skill]
            : existing?.packageDigest ?? null,
          skillSha256: typeof event.contentDigests?.[decision.skill] === 'string'
            ? event.contentDigests[decision.skill]
            : existing?.skillSha256 ?? null,
        })
      }
    }
    subject = [...latest.entries()]
      .map(([name, entry]) => provenanceSubject(name, entry.packageDigest, entry.skillSha256))
      .sort((a, b) => a.name.localeCompare(b.name))
    decisions = [...latest.entries()]
      .map(([, entry]) => entry.decision)
      .sort((a, b) => a.skill.localeCompare(b.skill))
    resolvedPolicyHash = resolvedPolicyHash ?? latestPolicyHash
    resolvedTeamId = resolvedTeamId ?? latestTeamId
    reportPreset = latestPreset === null ? null : normalizeSecurityPreset(latestPreset)
  }
  const finalPreset = resolvedPreset ?? reportPreset ?? DEFAULT_SECURITY_PRESET
  return {
    _type: INTOTO_STATEMENT_TYPE,
    format: ADMISSION_PROVENANCE_FORMAT,
    predicateType: ADMISSION_PROVENANCE_PREDICATE_TYPE,
    subject,
    predicate: {
      scope,
      preset: finalPreset,
      policyHash: resolvedPolicyHash,
      teamId: resolvedTeamId,
      decisions,
      generatedAt: provenanceGeneratedAt(generatedAt),
    },
  }
}

function dssePae(payloadType: string, payload: Buffer): Buffer {
  const typeBytes = Buffer.from(payloadType, 'utf8')
  return Buffer.concat([
    Buffer.from(`DSSEv1 ${typeBytes.length} `, 'utf8'),
    typeBytes,
    Buffer.from(` ${payload.length} `, 'utf8'),
    payload,
  ])
}

/**
 * Sign an admission provenance statement as a standard DSSE envelope with
 * Node's built-in Ed25519 support (offline; the private key is only used for
 * this call and never written to the store).
 */
export function signAdmissionProvenanceDsse(
  statement: unknown,
  { privateKeyPem, keyId }: SignAdmissionProvenanceDsseOptions,
): DsseEnvelope {
  if (typeof privateKeyPem !== 'string' || privateKeyPem.trim() === '') {
    throw new Error('privateKeyPem is required to sign a DSSE envelope')
  }
  const payload = Buffer.from(JSON.stringify(statement), 'utf8')
  const signature = cryptoSign(null, dssePae(DSSE_PAYLOAD_TYPE, payload), privateKeyPem)
  return {
    payloadType: DSSE_PAYLOAD_TYPE,
    payload: payload.toString('base64'),
    signatures: [{ keyid: typeof keyId === 'string' ? keyId : '', sig: signature.toString('base64') }],
  }
}

/** Verify and decode an offline DSSE envelope for admission provenance. */
export function verifyAdmissionProvenanceDsse(
  envelope: unknown,
  { publicKeyPem }: VerifyAdmissionProvenanceDsseOptions,
): VerifyAdmissionProvenanceDsseResult {
  try {
    if (!envelope || typeof envelope !== 'object' || Array.isArray(envelope)) {
      return { ok: false, error: 'DSSE envelope must be a JSON object' }
    }
    const record = envelope as Record<string, unknown>
    if (typeof record.payloadType !== 'string' || record.payloadType === '') {
      return { ok: false, error: 'DSSE envelope is missing payloadType' }
    }
    if (record.payloadType !== DSSE_PAYLOAD_TYPE) {
      return { ok: false, error: `unsupported DSSE payloadType: ${record.payloadType}` }
    }
    if (typeof record.payload !== 'string' || record.payload === '') {
      return { ok: false, error: 'DSSE envelope is missing payload' }
    }
    if (!Array.isArray(record.signatures) || record.signatures.length === 0) {
      return { ok: false, error: 'DSSE envelope has no signatures' }
    }
    if (typeof publicKeyPem !== 'string' || publicKeyPem.trim() === '') {
      return { ok: false, error: 'publicKeyPem is required to verify a DSSE envelope' }
    }
    const payload = Buffer.from(record.payload, 'base64')
    const pae = dssePae(record.payloadType, payload)
    let verified = false
    let verifiedKeyId: string | undefined
    for (const rawSignature of record.signatures) {
      if (!rawSignature || typeof rawSignature !== 'object' || Array.isArray(rawSignature)) continue
      const signature = rawSignature as Record<string, unknown>
      if (typeof signature.sig !== 'string' || signature.sig === '') continue
      try {
        const ok = cryptoVerify(null, pae, publicKeyPem, Buffer.from(signature.sig, 'base64'))
        if (ok) {
          verified = true
          verifiedKeyId = typeof signature.keyid === 'string' ? signature.keyid : ''
          break
        }
      } catch {
        /* try any remaining signatures */
      }
    }
    if (!verified) return { ok: false, error: 'DSSE signature verification failed' }
    let statement: unknown
    try {
      statement = JSON.parse(payload.toString('utf8'))
    } catch (err: unknown) {
      return {
        ok: false,
        error: `DSSE payload is not valid JSON: ${err instanceof Error ? err.message : String(err)}`,
      }
    }
    return {
      ok: true,
      statement: statement as AdmissionProvenance | Record<string, unknown>,
      ...(verifiedKeyId !== undefined ? { keyid: verifiedKeyId } : {}),
    }
  } catch (err: unknown) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) }
  }
}

/** Alias kept for callers using the RFC-0006 envelope naming. */
export const verifyAdmissionProvenanceEnvelope = verifyAdmissionProvenanceDsse

/** One admitted team skill whose on-disk content no longer matches admission. */
export interface TeamContentDrift {
  skill: string
  kind: 'content' | 'package'
  expected: string | null
  actual: string | null
}

/** SHA-256 of the current `SKILL.md` in a team skill directory, or null. */
export function teamSkillContentDigest(dir: string): string | null {
  try {
    const bytes = fs.readFileSync(path.join(dir, 'SKILL.md'))
    if (bytes.length > MAX_SKILL_BYTES) return null
    return sha256(new TextDecoder('utf-8', { fatal: true }).decode(bytes))
  } catch {
    return null
  }
}

/**
 * Compare the content admitted in `report` with what is on disk now
 * (POLICY-009). The diagnosis runs against the loaded snapshot, so a change
 * between loading and writing is caught here instead of exporting content that
 * was never admitted.
 */
export function teamSkillContentDrift(
  report: TrustReportLike | null | undefined,
  team: TeamResolutionLike | null | undefined,
): TeamContentDrift[] {
  if (!report || !team || !Array.isArray(team.skills)) return []
  const byName = new Map((report.skills ?? []).map((skill) => [skill.skill, skill]))
  const drift: TeamContentDrift[] = []
  for (const skill of team.skills) {
    const name = typeof skill?.name === 'string' ? skill.name : null
    if (!name) continue
    const entry = byName.get(name)
    if (!entry || entry.admission !== 'admitted') continue
    const dir = typeof skill.dir === 'string'
      ? skill.dir
      : typeof skill.file === 'string'
        ? path.dirname(skill.file)
        : null
    if (!dir) continue
    if (typeof entry.skillSha256 === 'string') {
      const actual = teamSkillContentDigest(dir)
      if (actual !== entry.skillSha256) {
        drift.push({ skill: name, kind: 'content', expected: entry.skillSha256, actual })
        continue
      }
    }
    if (typeof entry.packageDigest === 'string') {
      let actual: string | null = null
      try {
        const pkg = computeSkillPackage(dir)
        if (pkg.ok) actual = pkg.digest
      } catch {
        actual = null
      }
      if (actual !== entry.packageDigest) {
        drift.push({ skill: name, kind: 'package', expected: entry.packageDigest, actual })
      }
    }
  }
  return drift
}

/**
 * Resolve team policy for a host write and return the single shared verdict.
 *
 * `applicable` is true only for project scope with a configured team source.
 * In every other mode the preflight is a no-op and existing personal/local
 * behaviour is preserved.
 */
export function preflightTeamHostExport({
  config = {},
  scope,
  cwd = process.cwd(),
  home = os.homedir(),
  env = process.env,
  source = 'export',
  now,
  team: givenTeam,
}: PreflightTeamHostExportOptions = {}) {
  const team = givenTeam ?? teamForConfig(config, { cwd, home, env })
  // Bath scopes (project and user) are gated when a team source is configured:
  // a user-scope export must not silently re-export a local same-name copy of
  // a team-revoked or team-denied skill (REVOCATION-001/013).
  if (!team.configured) {
    return {
      applicable: false as const,
      skillTrust: null,
      blocking: { ...EMPTY_BLOCKING },
      ledgerRecord: null,
      contentDrift: [] as TeamContentDrift[],
      team,
    }
  }
  const teamPreset = normalizeSecurityPreset(
    (team.policy as { preset?: unknown } | null | undefined)?.preset,
  )
  const localPreset = normalizeSecurityPreset(config.SECURITY_PRESET)
  const effectivePreset = stricterPreset(teamPreset, localPreset) ?? DEFAULT_SECURITY_PRESET
  const report = diagnoseTeamSkills({
    root: team.root ?? cwd,
    cwd,
    home,
    env,
    preset: effectivePreset,
    // POLICY-003/004: the preflight is the same diagnosis doctor and team
    // validation run: inherited skills and every node/source problem are
    // included, not silently dropped.
    sourceProblems: Array.isArray(team.problems) ? (team.problems as never[]) : [],
    node: team,
    ...(typeof config.REVOCATION_MAX_AGE_HOURS === 'number'
      ? { revocationMaxAgeHours: config.REVOCATION_MAX_AGE_HOURS }
      : {}),
    ...(team.usable
      ? { manifest: team.manifest, effectivePolicy: team.policy }
      : {}),
    ...(now !== undefined ? { now } : {}),
  })
  let blocking = reportBlocking(report)
  // POLICY-009: the report is built from the loaded content snapshot. If the
  // files on disk changed since then, the content that would be written is not
  // the content that was admitted: refuse with `team-content-changed`.
  const contentDrift = teamSkillContentDrift(report, team)
  let ledgerRecord = buildAdmissionLedgerRecord({
    scope,
    source,
    report,
    now: now ?? Date.now(),
    preset: effectivePreset,
    advisoryDigests: ingestedAdvisoryDigests(scope, { cwd, home }),
  })
  // Local store skills whose name collides with a team revocation (current or
  // tombstone) or team denial are refused instead of being exported/packed,
  // including from user scope and including local store shadows.
  const teamRevokedEntries: TeamRevoked[] = Array.isArray((team as { revoked?: unknown }).revoked)
    ? ((team as { revoked?: TeamRevoked[] }).revoked ?? [])
    : []
  const activeTeamNames = new Set(
    (Array.isArray((team as { skills?: unknown }).skills) ? (team as { skills?: Array<{ name?: unknown }> }).skills ?? [] : [])
      .map((skill) => skill?.name)
      .filter((name): name is string => typeof name === 'string'),
  )
  const revokedNames = new Set(
    teamRevokedEntries
      .filter((entry) => Boolean(entry?.name) && (isNameLevelRevocation(entry) || !activeTeamNames.has(entry.name)))
      .map((entry) => entry.name)
      .filter(Boolean),
  )
  const policyDenied = new Set<string>()
  const policyValue = (team.policy as { skills?: { deniedSkills?: unknown } } | null | undefined)?.skills?.deniedSkills
  if (Array.isArray(policyValue)) for (const name of policyValue) if (typeof name === 'string') policyDenied.add(name)
  for (const skill of report.skills ?? []) {
    if (skill.admission === 'denied' || skill.admission === 'excluded') {
      if (skill.admission === 'excluded' || (skill.reasons ?? []).some((reason) => reason.code === 'skill-revoked')) revokedNames.add(skill.skill)
      else policyDenied.add(skill.skill)
    }
  }
  const localNames = scope === 'project' || scope === 'user'
    ? listSkills(scope, { cwd, home })
    : []
  const revokedCollisions = localNames.filter((name) => revokedNames.has(name))
  const deniedCollisions = localNames.filter((name) => !revokedNames.has(name) && policyDenied.has(name))
  if (revokedCollisions.length > 0 || deniedCollisions.length > 0) {
    const collisionReasons = [
      ...(revokedCollisions.length > 0 ? ['skill-revoked'] : []),
      ...(deniedCollisions.length > 0 ? ['skill-denylisted'] : []),
    ]
    blocking = {
      ...blocking,
      ok: false,
      revokedSkills: [...new Set([...(blocking.revokedSkills ?? []), ...revokedCollisions])],
      deniedSkills: [...new Set([...blocking.deniedSkills, ...deniedCollisions])],
      blockingReasons: [...new Set([...blocking.blockingReasons, ...collisionReasons])],
      warnings: [
        ...blocking.warnings,
        ...revokedCollisions.map((skill) => ({
          code: 'cross-scope-revoked-collision',
          file: skill,
          detail: `local ${scope} skill "${skill}" shares a name with a team-revoked skill and is refused`,
        })),
        ...deniedCollisions.map((skill) => ({
          code: 'cross-scope-denied-collision',
          file: skill,
          detail: `local ${scope} skill "${skill}" shares a name with a team-denied skill and is refused`,
        })),
      ],
    }
    const collisionDecisions = [
      ...revokedCollisions.map((skill) => ({ skill, admission: 'excluded', reasons: ['skill-revoked'] })),
      ...deniedCollisions.map((skill) => ({ skill, admission: 'denied', reasons: ['skill-denylisted'] })),
    ]
    const byName = new Map(ledgerRecord.decisions.map((decision) => [decision.skill, decision]))
    for (const decision of collisionDecisions) {
      const existing = byName.get(decision.skill)
      byName.set(decision.skill, existing
        ? { ...existing, admission: decision.admission, reasons: [...new Set([...existing.reasons, ...decision.reasons])].sort() }
        : decision)
    }
    ledgerRecord = {
      ...ledgerRecord,
      ok: false,
      decisions: [...byName.values()].sort((a, b) => a.skill.localeCompare(b.skill)),
      sourceProblems: [...new Set([...(ledgerRecord.sourceProblems ?? []), ...collisionReasons])],
      ...(revokedCollisions.length > 0
        ? { revokedSkills: [...new Set([...(ledgerRecord.revokedSkills ?? []), ...revokedCollisions])] }
        : {}),
    }
  }
  const teamUpdatedAt = revocationUpdatedAt(teamRevokedEntries)
  if (teamUpdatedAt) ledgerRecord = { ...ledgerRecord, revocationUpdatedAt: teamUpdatedAt }
  if (contentDrift.length > 0) {
    const driftNames = contentDrift.map((item) => item.skill)
    blocking = {
      ...blocking,
      ok: false,
      unknownSkills: [...new Set([...blocking.unknownSkills, ...driftNames])],
      blockingReasons: [...new Set([...blocking.blockingReasons, 'team-content-changed'])],
    }
    ledgerRecord = {
      ...ledgerRecord,
      ok: false,
      sourceProblems: [...new Set([...(ledgerRecord.sourceProblems ?? []), 'team-content-changed'])],
      decisions: ledgerRecord.decisions.map((decision) =>
        driftNames.includes(decision.skill)
          ? {
              ...decision,
              admission: 'unknown',
              reasons: [...new Set([...decision.reasons, 'team-content-changed'])].sort(),
            }
          : decision,
      ),
    }
  }
  return {
    applicable: true as const,
    skillTrust: report,
    blocking,
    ledgerRecord,
    contentDrift,
    team,
  }
}


export interface PreflightLocalSkillLockOptions {
  scope?: string
  cwd?: string
  home?: string
  config?: Record<string, unknown>
  source?: string
  now?: number
  preset?: string
}

/**
 * Export preflight for the local `<store>/skills.lock.json` (SPEC-30).
 *
 * A corrupt lockfile or a pinned skill whose package/dependency/capability
 * digest drifted refuses the write. Under the strict preset an absent lockfile
 * with local skills also refuses. When there is no lockfile and lock enforcement
 * is not required the check is a no-op (backward compatible default).
 */
export function preflightLocalSkillLock({
  scope = 'project',
  cwd = process.cwd(),
  home = os.homedir(),
  config = {},
  source = 'export',
  now = Date.now(),
  preset: givenPreset,
}: PreflightLocalSkillLockOptions = {}) {
  const preset =
    normalizeSecurityPreset(givenPreset) ??
    normalizeSecurityPreset(config.SECURITY_PRESET) ??
    DEFAULT_SECURITY_PRESET
  const verification = verifySkillLock(scope, { cwd, home, preset })
  const lockRequired = getPresetDefinition(preset).dependencyLock === 'require'
  const applicable = verification.lockExists || lockRequired
  if (!applicable || verification.ok) {
    return {
      ok: true,
      applicable,
      lockExists: verification.lockExists,
      preset,
      verification,
      issues: verification.issues,
      ledgerRecord: null as AdmissionLedgerRecord | null,
    }
  }
  const failedNames = [
    ...new Set([
      ...verification.drifted,
      ...verification.missing,
      ...verification.unpinned,
    ]),
  ]
  const localNames = listSkills(scope, { cwd, home })
  const decisionSkills =
    failedNames.length > 0
      ? failedNames
      : localNames.length > 0
        ? localNames
        : ['skills.lock.json']
  const decisions: AdmissionDecisionRecord[] = decisionSkills
    .map((skill) => {
      const skillIssues = verification.issues.filter((issue) => issue.skill === skill)
      const fallbackCodes =
        skill === 'skills.lock.json' || verification.issues.some((issue) => issue.skill === null)
          ? verification.issues.filter((issue) => issue.skill === null).map((issue) => issue.code)
          : []
      const reasons = [...new Set([...skillIssues.map((issue) => issue.code), ...fallbackCodes])].sort()
      return {
        skill,
        admission: 'denied',
        reasons: reasons.length > 0 ? reasons : ['skill-lock-drift'],
      }
    })
    .sort((a, b) => a.skill.localeCompare(b.skill))
  const failedCodes = [...new Set(verification.issues.map((issue) => issue.code))].sort()
  const syntheticReport: TrustReportLike = {
    ok: false,
    summary: {
      total: decisions.length,
      admitted: 0,
      denied: decisions.length,
      excluded: 0,
      unknown: 0,
      notApplicable: 0,
      withStaticFindings: 0,
    },
    source: {
      manifestId: null,
      policyHash: null,
      preset,
      problems: failedCodes.map((code) => ({ code })),
      dependencyGraphDigests: {},
      capabilitySummary: {},
    },
    skills: decisions.map((decision) => ({
      skill: decision.skill,
      admission: decision.admission,
      reasons: decision.reasons.map((code) => ({ code })),
    })),
  }
  const admissionSource = ADMISSION_SOURCES.includes(source as AdmissionSource)
    ? (source as AdmissionSource)
    : 'export'
  const ledgerRecord = buildAdmissionLedgerRecord({
    scope,
    source: admissionSource,
    report: syntheticReport,
    now,
    preset,
    advisoryDigests: ingestedAdvisoryDigests(scope, { cwd, home }),
  })
  return {
    ok: false,
    applicable: true,
    lockExists: verification.lockExists,
    preset,
    verification,
    issues: verification.issues,
    ledgerRecord,
  }
}

export interface PreflightLocalSkillQuarantineOptions {
  scope?: string
  cwd?: string
  home?: string
  config?: Record<string, unknown>
  source?: string
  now?: number
  preset?: string
}

const DEPENDENCY_CLOSURE_CODES = new Set([
  'dependency-node-quarantined',
  'dependency-node-denied',
  'dependency-node-drifted',
  'dependency-node-missing',
  'dependency-cycle',
])

/**
 * SPEC-33: refuse local export writes when a diagnosed local skill is denied
 * by transitive dependency closure (quarantined/denied/drifted/missing/cycle).
 */
export function preflightLocalSkillClosure({
  scope = 'project',
  cwd = process.cwd(),
  home = os.homedir(),
  config = {},
  source = 'export',
  now = Date.now(),
  preset: givenPreset,
}: PreflightLocalSkillQuarantineOptions = {}) {
  const preset =
    normalizeSecurityPreset(givenPreset) ??
    normalizeSecurityPreset(config.SECURITY_PRESET) ??
    DEFAULT_SECURITY_PRESET
  const reports = diagnoseLocalSkills({ cwd, home, scopes: [scope], preset })
  const denied: Array<{ skill: string; reasons: string[] }> = []
  for (const report of reports) {
    for (const skill of report.skills ?? []) {
      const reasons = [
        ...new Set(
          (skill.reasons ?? [])
            .map((reason) => reason.code)
            .filter((code: string) => DEPENDENCY_CLOSURE_CODES.has(code)),
        ),
      ].sort()
      if (reasons.length > 0) denied.push({ skill: skill.skill, reasons })
    }
  }
  denied.sort((a, b) => a.skill.localeCompare(b.skill))
  const advisoryDigests = ingestedAdvisoryDigests(scope, { cwd, home })
  if (denied.length === 0) {
    return {
      ok: true,
      applicable: false,
      preset,
      denied: [] as string[],
      decisions: [] as Array<{ skill: string; reasons: string[] }>,
      ledgerRecord: null as AdmissionLedgerRecord | null,
    }
  }
  const syntheticReport: TrustReportLike = {
    ok: false,
    summary: {
      total: denied.length,
      admitted: 0,
      denied: denied.length,
      excluded: 0,
      unknown: 0,
      notApplicable: 0,
      withStaticFindings: 0,
    },
    source: {
      manifestId: null,
      policyHash: null,
      preset,
      problems: [...new Set(denied.flatMap((entry) => entry.reasons))].map((code) => ({ code })),
      dependencyGraphDigests: {},
      capabilitySummary: {},
      advisoryDigests,
    },
    skills: denied.map((entry) => ({
      skill: entry.skill,
      admission: 'denied',
      reasons: entry.reasons.map((code) => ({ code })),
    })),
  }
  const admissionSource = ADMISSION_SOURCES.includes(source as AdmissionSource)
    ? (source as AdmissionSource)
    : 'export'
  const ledgerRecord = buildAdmissionLedgerRecord({
    scope,
    source: admissionSource,
    report: syntheticReport,
    now,
    preset,
    advisoryDigests,
  })
  return {
    ok: false,
    applicable: true,
    preset,
    denied: denied.map((entry) => entry.skill),
    decisions: denied,
    ledgerRecord,
  }
}

/**
 * Export preflight for local quarantine records (SPEC-32).
 *
 * A quarantined local skill fails closed: no export or policy compile may write
 * while a quarantine record exists in the active scope. There is no `--force`
 * bypass; only `nebis skills unquarantine <name> --reason <text> --write` lifts
 * it. The refusal records `skill:admission` with `ok: false` and reason
 * `skill-quarantined`.
 */
export function preflightLocalSkillQuarantine({
  scope = 'project',
  cwd = process.cwd(),
  home = os.homedir(),
  config = {},
  source = 'export',
  now = Date.now(),
  preset: givenPreset,
}: PreflightLocalSkillQuarantineOptions = {}) {
  const preset =
    normalizeSecurityPreset(givenPreset) ??
    normalizeSecurityPreset(config.SECURITY_PRESET) ??
    DEFAULT_SECURITY_PRESET
  const records = readQuarantinedSkills(scope, { cwd, home })
  const quarantined = Object.keys(records).sort()
  const advisoryDigests = ingestedAdvisoryDigests(scope, { cwd, home })
  if (quarantined.length === 0) {
    return {
      ok: true,
      applicable: false,
      preset,
      quarantined,
      records,
      advisoryDigests,
      ledgerRecord: null as AdmissionLedgerRecord | null,
    }
  }
  const syntheticReport: TrustReportLike = {
    ok: false,
    summary: {
      total: quarantined.length,
      admitted: 0,
      denied: quarantined.length,
      excluded: 0,
      unknown: 0,
      notApplicable: 0,
      withStaticFindings: 0,
    },
    source: {
      manifestId: null,
      policyHash: null,
      preset,
      problems: [{ code: 'skill-quarantined' }],
      dependencyGraphDigests: {},
      capabilitySummary: {},
      advisoryDigests,
    },
    skills: quarantined.map((skill) => ({
      skill,
      admission: 'denied',
      reasons: [{ code: 'skill-quarantined' }],
    })),
  }
  const admissionSource = ADMISSION_SOURCES.includes(source as AdmissionSource)
    ? (source as AdmissionSource)
    : 'export'
  const ledgerRecord = buildAdmissionLedgerRecord({
    scope,
    source: admissionSource,
    report: syntheticReport,
    now,
    preset,
    advisoryDigests,
  })
  return {
    ok: false,
    applicable: true,
    preset,
    quarantined,
    records,
    advisoryDigests,
    ledgerRecord,
  }
}
