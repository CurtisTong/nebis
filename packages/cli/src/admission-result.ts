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

function check(name: any, passed: any, reason: any) {
  return { name, passed: Boolean(passed), ...(reason ? { reason } : {}) }
}

function skillChecks(skill: any) {
  const name = `skill:${skill.skill}`
  const checks = skill.checks ?? {}
  const reasons = (skill.reasons ?? []).map((item: any) => item.code).filter(Boolean)
  return [
    check(`${name}:releaseSignature`, checks.releaseSignature === 'verified' || checks.releaseSignature === 'not-required', `releaseSignature=${checks.releaseSignature ?? 'unknown'}`),
    check(`${name}:digest`, checks.digest === 'matched' || checks.digest === 'not-required', `digest=${checks.digest ?? 'unknown'}`),
    check(`${name}:package`, skill.packageCoverage !== 'invalid' && !reasons.some((code: any) => code.startsWith('skill-package-')), skill.packageCoverage === 'package' ? undefined : `packageCoverage=${skill.packageCoverage ?? 'unavailable'}`),
    check(`${name}:policy`, checks.policy === 'allowed' || checks.policy === 'not-applicable', `policy=${checks.policy ?? 'unknown'}`),
    check(`${name}:frontmatter`, checks.frontmatter === 'valid' || checks.frontmatter === 'not-applicable', `frontmatter=${checks.frontmatter ?? 'unknown'}`),
    check(`${name}:staticFindings`, !reasons.includes('static-finding-blocked'), reasons.filter((code: any) => code === 'static-finding-blocked').join(',') || undefined),
    check(`${name}:runtimeConformance`, checks.runtimeConformance !== 'observed-violation', `runtimeConformance=${checks.runtimeConformance ?? 'unobserved'}`),
  ]
}

export function buildAdmissionResult(report: any, { now = Date.now() }: any = {}) {
  const skills = [...(report?.skills ?? [])].sort((a: any, b: any) => String(a.skill).localeCompare(String(b.skill)))
  const decisions = skills.map((skill: any) => ({
    skill: skill.skill,
    admission: skill.admission,
    artifactDigest: skill.packageDigest ?? skill.skillSha256 ?? null,
    reasons: [...new Set((skill.reasons ?? []).map((item: any) => item.code).filter(Boolean))].sort(),
  }))
  const artifactDigest = `sha256:${sha256(JSON.stringify(decisions.map((item: any) => [item.skill, item.artifactDigest]))) }`
  const sourceProblems = report?.source?.problems ?? []
  const hasManifestSource = report?.source?.kind !== 'team' || (report?.source?.manifestId !== null && report?.source?.manifestId !== undefined)
  const decision =
    report?.ok === true &&
    skills.every((skill: any) => skill.admission === 'admitted' || skill.admission === 'excluded' || skill.admission === 'not-applicable') &&
    sourceProblems.length === 0
      ? 'admit'
      : 'deny'
  return {
    schema: ADMISSION_RESULT_SCHEMA,
    decision,
    artifactDigest,
    policyDigest: report?.source?.policyHash ?? null,
    evidenceRefs: [],
    checks: [
      check('source:manifest', hasManifestSource && sourceProblems.length === 0, sourceProblems.map((item: any) => item.code).join(',') || undefined),
      ...skills.flatMap(skillChecks),
    ],
    decisions,
    timestamp: new Date(now).toISOString(),
  }
}
