/**
 * Shared host-export preflight and admission ledger records.
 *
 * Every path that writes host-visible skills (export, export --pack and the
 * automatic export/refresh hooks) runs this preflight. It delegates all policy
 * and static checks to skill-trust.mjs so there is exactly one diagnosis and
 * one blocking conclusion.
 */
import os from 'node:os'

import { diagnoseTeamSkills, reportBlocking } from './skill-trust.js'
import { teamForConfig } from './team.js'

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
  blockingReasons: [] as unknown[],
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
  return {
    ts: new Date(now).toISOString(),
    scope,
    event: 'skill:admission',
    source: typedSource,
    teamId: report?.source?.manifestId ?? null,
    policyHash: report?.source?.policyHash ?? null,
    ok: report?.ok === true,
    summary: report?.summary ?? null,
    decisions,
    ...(sourceProblems.length > 0
      ? { sourceProblems: [...new Set(sourceProblems.map((item) => item.code))] }
      : {}),
  }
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
  const team =
    givenTeam ??
    (scope === 'project'
      ? teamForConfig(config, { cwd, home, env })
      : { configured: false, usable: false, root: null })
  if (scope !== 'project' || !team.configured) {
    return {
      applicable: false as const,
      skillTrust: null,
      blocking: { ...EMPTY_BLOCKING },
      ledgerRecord: null,
      team,
    }
  }
  const report = diagnoseTeamSkills({
    root: team.root ?? cwd,
    home,
    env,
    ...(team.usable
      ? { manifest: team.manifest, effectivePolicy: team.policy, sourceProblems: [], node: team }
      : {}),
    ...(now !== undefined ? { now } : {}),
  })
  const blocking = reportBlocking(report)
  return {
    applicable: true as const,
    skillTrust: report,
    blocking,
    ledgerRecord: buildAdmissionLedgerRecord({
      scope,
      source,
      report,
      now: now ?? Date.now(),
    }),
    team,
  }
}
