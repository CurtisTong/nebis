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

export const ADMISSION_SOURCES = Object.freeze(['export', 'export-pack', 'auto-export'])

const EMPTY_BLOCKING = Object.freeze({
  ok: true,
  deniedSkills: [],
  unknownSkills: [],
  blockingReasons: [],
  warnings: [],
})

/** Build the append-only `skill:admission` ledger record from a TrustReport. */
export function buildAdmissionLedgerRecord({ scope, source = 'export', report, now = Date.now() }: any = {}) {
  if (!ADMISSION_SOURCES.includes(source)) {
    throw new Error(`unknown skill admission source: ${source}`)
  }
  const decisions = [...(report?.skills ?? [])]
    .map((skill: any) => {
      const decision: any = {
        skill: skill.skill,
        admission: skill.admission,
        reasons: [
          ...new Set(
            (skill.reasons ?? [])
              .map((item: any) => item.code)
              .filter((code: any) => code !== 'declaration-invalid'),
          ),
        ].sort(),
      }
      const exemptions = (skill.exemptions ?? [])
        .filter((entry: any) => entry.status === 'applied')
        .map((entry: any) => ({
          code: entry.code,
          approvedBy: entry.approvedBy,
          approvedAt: entry.approvedAt,
          expiresAt: entry.expiresAt,
          ...(entry.ticket ? { ticket: entry.ticket } : {}),
        }))
        .sort((a: any, b: any) => a.code.localeCompare(b.code))
      if (exemptions.length > 0) decision.exemptions = exemptions
      return decision
    })
    .sort((a: any, b: any) => a.skill.localeCompare(b.skill))
  return {
    ts: new Date(now).toISOString(),
    scope,
    event: 'skill:admission',
    source,
    teamId: report?.source?.manifestId ?? null,
    policyHash: report?.source?.policyHash ?? null,
    ok: report?.ok === true,
    summary: report?.summary ?? null,
    decisions,
    ...((report?.source?.problems ?? []).length > 0
      ? { sourceProblems: [...new Set(report.source.problems.map((item: any) => item.code))] }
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
}: any = {}) {
  const team =
    givenTeam ??
    (scope === 'project'
      ? teamForConfig(config, { cwd, home, env })
      : { configured: false, usable: false, root: null })
  if (scope !== 'project' || !team.configured) {
    return {
      applicable: false,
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
    applicable: true,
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
