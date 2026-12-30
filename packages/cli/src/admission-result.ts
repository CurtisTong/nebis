/**
 * Shared admission result contract.
 *
 * Every entry point that admits host-visible skills (doctor, export,
 * export --pack, auto-export hooks, CI team validation) already consumes the
 * same TrustReport. This module turns that report into the stable, comparable
 * result shape those callers — and future registry transports — can record and
 * compare without re-implementing policy logic.
 */
import { sha256 } from './util.js'

export const ADMISSION_RESULT_SCHEMA = 1

export interface AdmissionCheck {
  name: string
  passed: boolean
  reason?: string
}

export interface AdmissionSkillReason {
  code?: string
  [key: string]: unknown
}

export interface AdmissionSkillReport {
  skill: string
  admission?: string
  packageCoverage?: string
  packageDigest?: string | null
  skillSha256?: string | null
  checks?: {
    releaseSignature?: string
    digest?: string
    policy?: string
    frontmatter?: string
    runtimeConformance?: string
    [key: string]: unknown
  }
  reasons?: readonly AdmissionSkillReason[]
  [key: string]: unknown
}

export interface AdmissionTrustReportInput {
  ok?: boolean
  skills?: readonly AdmissionSkillReport[]
  source?: {
    kind?: string
    manifestId?: string | null
    policyHash?: string | null
    problems?: readonly AdmissionSkillReason[]
    [key: string]: unknown
  }
  [key: string]: unknown
}

function check(name: string, passed: unknown, reason?: string): AdmissionCheck {
  return { name, passed: Boolean(passed), ...(reason ? { reason } : {}) }
}

function skillChecks(skill: AdmissionSkillReport): AdmissionCheck[] {
  const name = `skill:${skill.skill}`
  const checks = skill.checks ?? {}
  const reasons = (skill.reasons ?? []).map((item) => item.code).filter((code): code is string => Boolean(code))
  return [
    check(`${name}:releaseSignature`, checks.releaseSignature === 'verified' || checks.releaseSignature === 'not-required', `releaseSignature=${checks.releaseSignature ?? 'unknown'}`),
    check(`${name}:digest`, checks.digest === 'matched' || checks.digest === 'not-required', `digest=${checks.digest ?? 'unknown'}`),
    check(`${name}:package`, skill.packageCoverage !== 'invalid' && !reasons.some((code) => code.startsWith('skill-package-')), skill.packageCoverage === 'package' ? undefined : `packageCoverage=${skill.packageCoverage ?? 'unavailable'}`),
    check(`${name}:policy`, checks.policy === 'allowed' || checks.policy === 'not-applicable', `policy=${checks.policy ?? 'unknown'}`),
    check(`${name}:frontmatter`, checks.frontmatter === 'valid' || checks.frontmatter === 'not-applicable', `frontmatter=${checks.frontmatter ?? 'unknown'}`),
    check(`${name}:staticFindings`, !reasons.includes('static-finding-blocked'), reasons.filter((code) => code === 'static-finding-blocked').join(',') || undefined),
    check(`${name}:runtimeConformance`, checks.runtimeConformance !== 'observed-violation', `runtimeConformance=${checks.runtimeConformance ?? 'unobserved'}`),
  ]
}

export function buildAdmissionResult(
  report: AdmissionTrustReportInput | null | undefined,
  { now = Date.now() }: { now?: number } = {},
) {
  const skills = [...(report?.skills ?? [])].sort((a, b) => String(a.skill).localeCompare(String(b.skill)))
  const decisions = skills.map((skill) => ({
    skill: skill.skill,
    admission: skill.admission,
    artifactDigest: skill.packageDigest ?? skill.skillSha256 ?? null,
    reasons: [...new Set((skill.reasons ?? []).map((item) => item.code).filter((code): code is string => Boolean(code)))].sort(),
  }))
  const artifactDigest = `sha256:${sha256(JSON.stringify(decisions.map((item) => [item.skill, item.artifactDigest]))) }`
  const sourceProblems = report?.source?.problems ?? []
  const hasManifestSource = report?.source?.kind !== 'team' || (report?.source?.manifestId !== null && report?.source?.manifestId !== undefined)
  const decision: 'admit' | 'deny' =
    report?.ok === true &&
    // Excluded (revoked) skills are not an unconditional admit: an admission
    // result that says `admit` while a team revoked a skill misleads machine
    // consumers (REVOCATION-009).
    skills.every((skill) => skill.admission === 'admitted' || skill.admission === 'not-applicable') &&
    sourceProblems.length === 0
      ? 'admit'
      : 'deny'
  return {
    schema: ADMISSION_RESULT_SCHEMA,
    decision,
    artifactDigest,
    policyDigest: report?.source?.policyHash ?? null,
    evidenceRefs: [] as string[],
    checks: [
      check('source:manifest', hasManifestSource && sourceProblems.length === 0, sourceProblems.map((item) => item.code).filter(Boolean).join(',') || undefined),
      ...skills.flatMap(skillChecks),
    ],
    decisions,
    timestamp: new Date(now).toISOString(),
  }
}
