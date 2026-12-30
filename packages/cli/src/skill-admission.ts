/**
 * Shared host-export preflight and admission ledger records.
 *
 * Every path that writes host-visible skills (export, export --pack and the
 * automatic export/refresh hooks) runs this preflight. It delegates all policy
 * and static checks to skill-trust.mjs so there is exactly one diagnosis and
 * one blocking conclusion.
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { computeSkillPackage } from './skill-package.js'
import { MAX_SKILL_BYTES, diagnoseTeamSkills, reportBlocking } from './skill-trust.js'
import { listSkills } from './store.js'
import { isNameLevelRevocation, revocationUpdatedAt, teamForConfig } from './team.js'
import type { TeamRevoked } from './team.js'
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
  reasons?: readonly TrustSkillReasonLike[]
  exemptions?: readonly TrustSkillExemptionLike[]
}

interface TrustReportLike {
  ok?: boolean
  summary?: Record<string, unknown> | null
  source?: {
    manifestId?: string | null
    policyHash?: string | null
    problems?: ReadonlyArray<{ code: string }>
  } | null
  skills?: readonly TrustSkillEntryLike[]
}

export interface BuildAdmissionLedgerRecordOptions {
  scope?: string
  source?: string
  report?: TrustReportLike | null
  now?: number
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

/** Build the append-only `skill:admission` ledger record from a TrustReport. */
export function buildAdmissionLedgerRecord({
  scope,
  source = 'export',
  report,
  now = Date.now(),
}: BuildAdmissionLedgerRecordOptions = {}): AdmissionLedgerRecord {
  if (!ADMISSION_SOURCES.includes(source as AdmissionSource)) {
    throw new Error(`unknown skill admission source: ${source}`)
  }
  const typedSource = source as AdmissionSource
  const decisions: AdmissionDecisionRecord[] = [...(report?.skills ?? [])]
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
  const sourceProblems = report?.source?.problems ?? []
  const contentDigests: Record<string, string> = {}
  for (const skill of report?.skills ?? []) {
    if (skill.admission === 'admitted' && typeof skill.skillSha256 === 'string') {
      contentDigests[skill.skill] = skill.skillSha256
    }
  }
  const excluded = Number((report?.summary as { excluded?: unknown } | null | undefined)?.excluded ?? 0)
  const revokedSkills = decisions.filter((decision) => decision.admission === 'excluded' || decision.reasons.includes('skill-revoked')).map((decision) => decision.skill)
  return {
    ts: new Date(now).toISOString(),
    scope,
    event: 'skill:admission',
    source: typedSource,
    teamId: report?.source?.manifestId ?? null,
    policyHash: report?.source?.policyHash ?? null,
    // A revoked/excluded skill is not a clean admission: machine consumers use
    // `ok` and `admissionResult.decision` to decide whether an export succeeded
    // (REVOCATION-009).
    ok: report?.ok === true && excluded === 0 && revokedSkills.length === 0,
    summary: report?.summary ?? null,
    decisions,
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
  const report = diagnoseTeamSkills({
    root: team.root ?? cwd,
    home,
    env,
    // POLICY-003/004: the preflight is the same diagnosis doctor and team
    // validation run: inherited skills and every node/source problem are
    // included, not silently dropped.
    sourceProblems: Array.isArray(team.problems) ? (team.problems as never[]) : [],
    node: team,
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
