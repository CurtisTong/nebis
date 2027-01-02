/**
 * SPEC-39: refresh compiled policies and wired Tier 1 host policies after a
 * local skill quarantine / unquarantine (including strict ingest auto-quarantine).
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { loadConfig } from './cli-core.js'
import { applyHostPolicyWiring, TIER1_HOST_TARGETS } from './host-policy-wire.js'
import type { HostPolicyWiringResult, Tier1HostTarget } from './host-policy-wire.js'
import { ALL_POLICY_TARGETS, POLICY_FILENAMES, compilePolicies, writeCompiledPolicies } from './policy-compiler.js'
import type { CompilePolicySkillEntry, CompiledPolicyFile, PolicyTarget } from './policy-compiler.js'
import { explainEffectivePolicy } from './policy-presets.js'
import { canonicalJson } from './skill-deps.js'
import { computeSkillPackage } from './skill-package.js'
import { diagnoseLocalSkills, diagnoseTeamSkills } from './skill-trust.js'
import type { QuarantineSimulation, SkillTrustSkill } from './skill-trust.js'
import { appendLedger, assertNoPendingStoreTx, layout, skillDir, withStoreLock } from './store.js'
import { teamForConfig } from './team.js'
import { sha256 } from './util.js'

export type PolicyRefreshTrigger = 'quarantine' | 'unquarantine' | 'ingest-auto-quarantine'

export interface QuarantinePolicyRefreshOptions {
  scope: string
  cwd?: string
  home?: string
  skills: readonly string[]
  trigger: PolicyRefreshTrigger
  write?: boolean
  now?: number
}

export interface PolicyRefreshResult {
  active: boolean
  dryRun?: boolean
  wouldWrite: boolean
  written: boolean
  compiledTargets: PolicyTarget[]
  hostTargets: Tier1HostTarget[]
  files?: CompiledPolicyFile[]
  hostPolicyWiring?: HostPolicyWiringResult | null
  policyHash?: string
  errors?: string[]
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

function existingCompiledTargets(storeRoot: string): PolicyTarget[] {
  const policyDir = path.join(storeRoot, 'policies')
  return ALL_POLICY_TARGETS.filter((target) => {
    try {
      const stat = fs.lstatSync(path.join(policyDir, POLICY_FILENAMES[target]))
      return stat.isFile() || stat.isSymbolicLink()
    } catch {
      return false
    }
  })
}

function wiredHostTargets(storeRoot: string): Tier1HostTarget[] {
  const file = path.join(storeRoot, 'policies', 'host-policy-state.json')
  let parsed: unknown
  try {
    parsed = JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch {
    return []
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return []
  const hosts = (parsed as { hosts?: unknown }).hosts
  if (!hosts || typeof hosts !== 'object' || Array.isArray(hosts)) return []
  const keys = Object.keys(hosts as Record<string, unknown>)
  return TIER1_HOST_TARGETS.filter((target) => keys.includes(target))
}

function collectSkillEntries(
  {
    scope,
    cwd,
    home,
    preset,
    simulations,
  }: {
    scope: string
    cwd: string
    home: string
    preset: string
    simulations: readonly QuarantineSimulation[]
  },
): CompilePolicySkillEntry[] {
  const entries: CompilePolicySkillEntry[] = []
  const pushSkill = (skill: SkillTrustSkill): void => {
    let packageDigest = typeof skill.packageDigest === 'string' ? skill.packageDigest : null
    if (!packageDigest) {
      try {
        const skillScope = typeof skill.scope === 'string' ? skill.scope : scope
        const pkg = computeSkillPackage(skillDir(skillScope, skill.skill, { cwd, home }))
        if (pkg.ok && pkg.digest) packageDigest = pkg.digest
      } catch {
        packageDigest = null
      }
    }
    const capabilities = skill.capabilities as { digest?: unknown } | undefined
    entries.push({
      ...(skill as unknown as CompilePolicySkillEntry),
      packageDigest,
      ...(typeof capabilities?.digest === 'string' ? { capabilityDigest: capabilities.digest } : {}),
    })
  }
  const localReports = diagnoseLocalSkills({
    cwd,
    home,
    scopes: [scope],
    preset,
    ...(simulations.length > 0 ? { simulateQuarantine: simulations } : {}),
  })
  for (const report of localReports) {
    for (const skill of report.skills) pushSkill(skill)
  }
  const config = loadConfig(cwd, home)
  const resolvedTeam = teamForConfig(config, { cwd, home })
  if (resolvedTeam.configured && resolvedTeam.root) {
    try {
      const teamReport = diagnoseTeamSkills({
        root: resolvedTeam.root,
        cwd,
        home,
        preset,
        sourceProblems: resolvedTeam.problems,
        node: resolvedTeam,
        ...(simulations.length > 0 ? { simulateQuarantine: simulations } : {}),
        ...(typeof config.REVOCATION_MAX_AGE_HOURS === 'number'
          ? { revocationMaxAgeHours: config.REVOCATION_MAX_AGE_HOURS }
          : {}),
        ...(resolvedTeam.usable
          ? { manifest: resolvedTeam.manifest, effectivePolicy: resolvedTeam.policy }
          : {}),
      })
      for (const skill of teamReport.skills) pushSkill(skill)
    } catch {
      /* team diagnosis is additive; local policy refresh still proceeds */
    }
  }
  return entries
}

function refreshEventName(trigger: PolicyRefreshTrigger): string {
  return trigger === 'unquarantine' ? 'policy:refreshed-on-unquarantine' : 'policy:refreshed-on-quarantine'
}

/**
 * Detect existing compiled policies / wired Tier 1 host policies and refresh
 * them to reflect the post-quarantine (or post-unquarantine) state.
 */
export function refreshPoliciesAfterQuarantineChange({
  scope,
  cwd = process.cwd(),
  home = os.homedir(),
  skills,
  trigger,
  write = false,
  now = Date.now(),
}: QuarantinePolicyRefreshOptions): PolicyRefreshResult {
  const storeRoot = layout(scope, { cwd, home }).root
  const compiledTargets = existingCompiledTargets(storeRoot)
  const hostTargets = wiredHostTargets(storeRoot)
  if (compiledTargets.length === 0 && hostTargets.length === 0) {
    return {
      active: false,
      compiledTargets: [],
      hostTargets: [],
      wouldWrite: false,
      written: false,
    }
  }
  const config = loadConfig(cwd, home)
  const resolvedTeam = teamForConfig(config, { cwd, home })
  const explanation = explainEffectivePolicy({
    preset: config.SECURITY_PRESET,
    teamPolicy: resolvedTeam.policy ?? null,
    localConfig: config,
  })
  const preset = explanation.preset
  const simulations: QuarantineSimulation[] = write
    ? []
    : skills.map((skill) => ({
        scope,
        skill,
        quarantined: trigger !== 'unquarantine',
        reason: trigger === 'unquarantine' ? 'unquarantine preview' : 'quarantine preview',
      }))
  const entries = collectSkillEntries({ scope, cwd, home, preset, simulations })
  const manifest = resolvedTeam.manifest as { id?: unknown } | null | undefined
  const teamId =
    (typeof manifest?.id === 'string' ? manifest.id : null) ?? null
  const teamReport = resolvedTeam.usable
    ? diagnoseTeamSkills({
        root: resolvedTeam.root ?? cwd,
        cwd,
        home,
        preset,
        sourceProblems: resolvedTeam.problems,
        node: resolvedTeam,
        manifest: resolvedTeam.manifest,
        effectivePolicy: resolvedTeam.policy,
      })
    : null
  const teamPolicyHash = teamReport?.source?.policyHash ?? null
  const policyHash =
    typeof teamPolicyHash === 'string' && teamPolicyHash !== ''
      ? teamPolicyHash
      : sha256(
          canonicalJson({
            preset,
            capabilityDefault: explanation.effective.capabilityDefault,
            runtimeViolationAction: explanation.effective.runtimeViolationAction,
          }),
        )
  const targetSet = new Set<string>([...compiledTargets, ...hostTargets])
  const targets = ALL_POLICY_TARGETS.filter((target) => targetSet.has(target))
  const generatedAt = new Date(now).toISOString()
  const artifacts = compilePolicies(
    {
      skills: entries,
      preset,
      policyHash,
      teamId,
      generatedAt,
      policy: explanation.effective,
    },
    targets,
  )
  const hostArtifacts = artifacts.filter((artifact) =>
    (hostTargets as readonly string[]).includes(artifact.target),
  )
  const errors: string[] = []
  let writeResult = writeCompiledPolicies(storeRoot, artifacts, { write: false })
  let hostPolicyWiring: HostPolicyWiringResult | null = null
  let written = false

  const runHostWiring = (mode: boolean): void => {
    if (hostTargets.length === 0) return
    try {
      const result = applyHostPolicyWiring({
        scope,
        cwd,
        home,
        compiledArtifacts: hostArtifacts,
        write: mode,
      })
      hostPolicyWiring = result
      if (!result.ok) {
        errors.push(...(result.errors.length > 0 ? result.errors : [result.error ?? 'host policy wiring refused']))
      }
    } catch (err: unknown) {
      errors.push(errorMessage(err))
    }
  }

  if (write) {
    try {
      withStoreLock(
        scope,
        () => {
          assertNoPendingStoreTx(scope, { cwd, home })
          writeResult = writeCompiledPolicies(storeRoot, artifacts, { write: true })
          written = true
          runHostWiring(true)
          const event = {
            ts: generatedAt,
            scope,
            event: refreshEventName(trigger),
            skill: skills.length === 1 ? skills[0] : skills.join(','),
            trigger,
            compiledTargets,
            hostTargets,
            policyHash,
            files: writeResult.files,
            ...(errors.length > 0 ? { errors: [...errors] } : {}),
          }
          appendLedger(scope, event, { cwd, home })
        },
        { cwd, home },
      )
    } catch (err: unknown) {
      errors.push(errorMessage(err))
    }
  } else {
    writeResult = writeCompiledPolicies(storeRoot, artifacts, { write: false })
    runHostWiring(false)
  }

  return {
    active: true,
    dryRun: !write,
    wouldWrite: !write,
    written: write ? written : false,
    compiledTargets,
    hostTargets,
    files: writeResult.files,
    hostPolicyWiring,
    policyHash,
    ...(errors.length > 0 ? { errors } : {}),
  }
}
