/**
 * `export` command implementation.
 *
 * Renders the memory/index skills and links them into host directories.
 *
 * Extracted from cli.mjs (batch 7b) without behaviour changes.
 */

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { INDEX_SKILL, MEMORY_SKILL, appendCleanupFailure, applyExport, descriptionOf, generateIndexSkill, tierOf, formatExportPlan, MAX_CLAIM_CHARS, generateMemorySkill, planExport, renderMemorySkill, selectTargets, targetRoot, unusableSkill } from './export.js'
import { markSnapshotsRevokedForStore, recordLocalTombstones, normalizeRevocations, readHostManifest, scanHostArtifacts } from './export-links.js'
import { allAdapters } from './adapters.js'
import { activeMemory, lifecycleOf } from './lifecycle.js'
import { discoverProjectRoot } from './scope.js'
import { revocationTimeOf, revocationUpdatedAt, teamForConfig, writeTeamStateCache } from './team.js'
import type { TeamRevoked } from './team.js'
import { preflightLocalSkillClosure, preflightLocalSkillLock, preflightLocalSkillQuarantine, preflightTeamHostExport } from './skill-admission.js'
import { diagnoseLocalSkills } from './skill-trust.js'
import { explainEffectivePolicy } from './policy-presets.js'
import { ALL_POLICY_TARGETS, compilePolicies, parsePolicyTargets, writeCompiledPolicies } from './policy-compiler.js'
import { applyHostPolicyUnwiring, applyHostPolicyWiring } from './host-policy-wire.js'
import { computeSkillPackage } from './skill-package.js'
import { canonicalJson } from './skill-deps.js'
import { SKILL_NAME, ValidationError } from './validate.js'
import { StoreRecoveryError, appendLedger, assertNoPendingStoreTx, layout, listSkills, readMemory, readSkill, skillDir, withStoreLock } from './store.js'
import { exists, sha256 } from './util.js'
import { createZip } from './zip.js'
import { EXIT_CODES, KERNEL_ROOT, VERSION, die, finish, loadConfig, out, resolvedScope } from './cli-core.js'
import { cmdExportPack } from './export-pack.js'
import type { CompilePolicySkillEntry, PolicyTarget } from './policy-compiler.js'
import type { HostPolicyWiringResult } from './host-policy-wire.js'
import type { AppliedExportPlan } from './export.js'
import type { ExportTarget } from './export-links.js'
import type { LoadedTeam } from './team.js'
import type { CliFlags } from './types.js'

export { cmdExportPack } from './export-pack.js'

/** Counts `memoryNoteSuffix` reads from a generated memory-skill result. */
interface MemoryNoteMemory {
  entries: number
  rendered?: number
  dropped?: number
  truncated?: number
}

/** The memory-skill result shapes the `export` command can hold. */
interface ExportMemoryResult {
  name?: string
  entries: number
  written?: boolean
  removed?: boolean
  unchanged?: boolean
  wouldWrite?: boolean
  wouldRemove?: boolean
  error?: string
  rendered?: number
  dropped?: number
  truncated?: number
  refused?: boolean
  retained?: boolean
  lifecycle?: Record<string, number>
}

/** The index-skill result shapes the `export` command can hold. */
interface ExportIndexResult {
  name?: string
  entries: number
  written?: boolean
  removed?: boolean
  unchanged?: boolean
  wouldWrite?: boolean
  wouldRemove?: boolean
  error?: string
  refused?: boolean
  retained?: boolean
}

/**
 * Say what the renderer left out. A skill that claims to be project memory but
 * silently omits the oldest claims is worse than one that says so.
 */
function memoryNoteSuffix(memory: MemoryNoteMemory) {
  if (!memory || typeof memory.dropped !== 'number') return ''
  const parts: string[] = []
  if (memory.dropped > 0) {
    parts.push(
      `${memory.rendered} of ${memory.entries} entries; ${memory.dropped} older entr${memory.dropped === 1 ? 'y' : 'ies'} not rendered`,
    )
  }
  if ((memory.truncated ?? 0) > 0) parts.push(`${memory.truncated} claim(s) cut at ${MAX_CLAIM_CHARS} chars`)
  return parts.length > 0 ? ` (${parts.join('; ')})` : ''
}

const TIER1_TARGET_IDS = ['claude-code', 'codex', 'codex-rules', 'opencode'] as const
type Tier1Target = (typeof TIER1_TARGET_IDS)[number]

function isTier1Target(value: string): value is Tier1Target {
  return (TIER1_TARGET_IDS as readonly string[]).includes(value)
}

function tier1TargetsFromPolicyTarget(raw: unknown): Tier1Target[] {
  const parsed = parsePolicyTargets(String(raw ?? ''))
  if (!parsed) {
    die(
      `invalid --policy-target: ${String(raw ?? '')} (known: ${ALL_POLICY_TARGETS.join(', ')}, all, all-extended)`,
      2,
    )
  }
  return parsed.filter(isTier1Target)
}

function deriveHostTargets(
  flags: CliFlags,
  { cwd, home, forUninstall }: { cwd: string; home: string; forUninstall: boolean },
): Tier1Target[] {
  if (flags.tool !== undefined) {
    let targets: ReturnType<typeof selectTargets>
    try {
      targets = selectTargets({ tool: flags.tool, all: Boolean(flags.all) }, { cwd, home })
    } catch (err) {
      if (err instanceof ValidationError) die(err.message, 2)
      throw err
    }
    if (!targets) die(`unknown --tool: ${flags.tool}`, 2)
    return [...new Set(targets.map((target) => target.id).filter(isTier1Target))]
  }
  if (flags.all) return [...TIER1_TARGET_IDS]
  if (forUninstall) return [...TIER1_TARGET_IDS]
  let detected: ReturnType<typeof selectTargets>
  try {
    detected = selectTargets({}, { cwd, home })
  } catch (err) {
    if (err instanceof ValidationError) die(err.message, 2)
    throw err
  }
  return [...new Set((detected ?? []).map((target) => target.id).filter(isTier1Target))]
}

function cmdExportPolicyTargets(flags: CliFlags, { scope, cwd, home }: { scope: string; cwd: string; home: string }) {
  const applyHostPolicy = Boolean(flags['apply-host-policy'])
  if (applyHostPolicy && flags.uninstall) {
    const hostTargets =
      flags['policy-target'] !== undefined
        ? tier1TargetsFromPolicyTarget(flags['policy-target'])
        : deriveHostTargets(flags, { cwd, home, forUninstall: true })
    if (hostTargets.length === 0) {
      die(`no Tier 1 host target selected: --apply-host-policy supports ${TIER1_TARGET_IDS.join(', ')}`, 2)
    }
    let result = applyHostPolicyUnwiring({ scope, cwd, home, targets: hostTargets, write: false })
    if (!result.ok) {
      const message = result.error ?? result.errors[0] ?? 'host policy unwiring refused'
      const payload = {
        scope,
        dryRun: !flags.write,
        uninstall: true,
        compiledPolicies: null,
        hostPolicyWiring: result,
      }
      const lines = [
        'export policies unwire refused — host policy',
        `scope: ${scope}`,
        `refused: ${message}`,
      ]
      return finish(payload, flags.json, lines.join('\n'), { code: EXIT_CODES.REFUSED, error: message })
    }
    if (flags.write) {
      try {
        withStoreLock(
          scope,
          () => {
            assertNoPendingStoreTx(scope, { cwd, home })
            result = applyHostPolicyUnwiring({ scope, cwd, home, targets: hostTargets, write: true })
            if (!result.ok) {
              throw new ValidationError(result.error ?? result.errors[0] ?? 'host policy unwiring refused')
            }
            appendLedger(
              scope,
              {
                ts: new Date().toISOString(),
                scope,
                event: 'policy:host-unwired',
                targets: result.targets.map((target) => target.target),
                files: result.targets.map((target) => ({
                  target: target.target,
                  path: target.targetFile,
                  targetFile: target.targetFile,
                  action: target.action,
                  removed: target.removed,
                  backupFile: target.backupFile,
                  written: target.written,
                })),
              },
              { cwd, home },
            )
          },
          { cwd, home },
        )
      } catch (err) {
        if (err instanceof StoreRecoveryError || err instanceof ValidationError) die(err.message, 3)
        throw err
      }
    }
    const payload = {
      scope,
      dryRun: !flags.write,
      uninstall: true,
      compiledPolicies: null,
      hostPolicyWiring: result,
    }
    const lines = [
      flags.write
        ? 'export policies host unwiring (files updated)'
        : 'export policies host unwiring plan (dry run — add --write to apply)',
      `scope: ${scope}`,
      ...result.targets.map(
        (target) =>
          `  ${target.target}  ${target.action}  ${target.targetFile}` +
          `${target.backupFile ? `  backup=${target.backupFile}` : ''}` +
          `${target.removed.length > 0 ? `  removed=${target.removed.length}` : ''}`,
      ),
    ]
    return finish(payload, flags.json, lines.join('\n'))
  }

  let requested: PolicyTarget[]
  let hostTargets: Tier1Target[] = []
  if (flags['policy-target'] !== undefined) {
    const parsed = parsePolicyTargets(String(flags['policy-target'] ?? ''))
    if (!parsed) {
      die(
        `invalid --policy-target: ${String(flags['policy-target'] ?? '')} (known: ${ALL_POLICY_TARGETS.join(', ')}, all, all-extended)`,
        2,
      )
    }
    requested = parsed
    if (applyHostPolicy) {
      hostTargets = requested.filter(isTier1Target)
      if (hostTargets.length === 0) {
        die(`no Tier 1 host target selected: --apply-host-policy supports ${TIER1_TARGET_IDS.join(', ')}`, 2)
      }
    }
  } else if (applyHostPolicy) {
    hostTargets = deriveHostTargets(flags, { cwd, home, forUninstall: false })
    if (hostTargets.length === 0) {
      die(
        `no Tier 1 host target selected: --apply-host-policy supports ${TIER1_TARGET_IDS.join(', ')} ` +
          '(pass --tool, --policy-target or --all)',
        2,
      )
    }
    requested = hostTargets
  } else {
    const parsed = parsePolicyTargets(String(flags['policy-target'] ?? ''))
    if (!parsed) {
      die(
        `invalid --policy-target: ${String(flags['policy-target'] ?? '')} (known: ${ALL_POLICY_TARGETS.join(', ')}, all, all-extended)`,
        2,
      )
    }
    requested = parsed
  }
  const config = loadConfig(cwd, home)
  const resolvedTeam = teamForConfig(config, { cwd, home })
  const preflight = preflightTeamHostExport({
    config,
    scope,
    cwd,
    home,
    team: resolvedTeam,
    source: 'export',
  })
  const teamTrust = preflight.skillTrust
  const blocking = preflight.blocking
  const localLockPreflight = preflightLocalSkillLock({
    config,
    scope,
    cwd,
    home,
    source: 'export',
  })
  const localQuarantinePreflight = preflightLocalSkillQuarantine({
    config,
    scope,
    cwd,
    home,
    source: 'export',
  })
  const localClosurePreflight = preflightLocalSkillClosure({
    config,
    scope,
    cwd,
    home,
    source: 'export',
  })
  const teamAdmissionRefusal = Boolean(teamTrust && !blocking.ok)
  const localLockRefusal = Boolean(flags.write && !localLockPreflight.ok)
  const localQuarantineRefusal = Boolean(flags.write && !localQuarantinePreflight.ok)
  const localClosureRefusal = Boolean(flags.write && !localClosurePreflight.ok)
  const admissionRefusal = teamAdmissionRefusal || localLockRefusal || localQuarantineRefusal || localClosureRefusal
  const localLockIssueCodes = [...new Set(localLockPreflight.issues.map((issue) => issue.code))]
  const localLockNames = [
    ...new Set([
      ...localLockPreflight.verification.drifted,
      ...localLockPreflight.verification.missing,
      ...localLockPreflight.verification.unpinned,
    ]),
  ]
  const localClosureCodes = [
    ...new Set(localClosurePreflight.decisions.flatMap((entry) => entry.reasons)),
  ]
  const refusalNames = [
    ...new Set([
      ...blocking.deniedSkills,
      ...blocking.unknownSkills,
      ...(blocking.revokedSkills ?? []),
      ...(localLockRefusal ? localLockNames : []),
      ...(localQuarantineRefusal ? localQuarantinePreflight.quarantined : []),
      ...(localClosureRefusal ? localClosurePreflight.denied : []),
    ]),
  ]
  const refusalMessage = localQuarantineRefusal
    ? `local skill quarantine refused: ${localQuarantinePreflight.quarantined.join(', ') || 'quarantined skill'} (skill-quarantined)`
    : localClosureRefusal
      ? `local skill dependency closure refused: ${localClosurePreflight.denied.join(', ') || 'skill'} ` +
        `(${localClosureCodes.join(', ') || 'dependency-node-missing'})`
      : localLockRefusal
        ? `local skill lock refused: ${localLockNames.join(', ') || 'skills.lock.json'} ` +
          `(${localLockIssueCodes.join(', ') || 'skill-lock-drift'})`
        : teamAdmissionRefusal
          ? `team skill admission refused: ${refusalNames.join(', ') || 'team source'} ` +
            `(${blocking.blockingReasons.join(', ') || 'unknown'})`
          : null

  if (admissionRefusal) {
    const storeRoot = layout(scope, { cwd, home }).root
    if (flags.write) {
      try {
        withStoreLock(
          scope,
          () => {
            assertNoPendingStoreTx(scope, { cwd, home })
            const record = localQuarantineRefusal
              ? localQuarantinePreflight.ledgerRecord ?? localClosurePreflight.ledgerRecord ?? localLockPreflight.ledgerRecord ?? preflight.ledgerRecord
              : localClosureRefusal
                ? localClosurePreflight.ledgerRecord ?? localLockPreflight.ledgerRecord ?? preflight.ledgerRecord
                : localLockRefusal
                  ? localLockPreflight.ledgerRecord ?? preflight.ledgerRecord
                  : preflight.ledgerRecord
            if (record) appendLedger(scope, record, { cwd, home })
            if (resolvedTeam.usable) writeTeamStateCache({ cwd, home, team: resolvedTeam })
          },
          { cwd, home },
        )
      } catch (err) {
        if (err instanceof StoreRecoveryError || err instanceof ValidationError) die(err.message, 3)
        throw err
      }
    }
    const payload = {
      scope,
      dryRun: !flags.write,
      compiledPolicies: null,
      skillTrust: teamTrust,
      admissionResult: teamTrust?.admissionResult ?? null,
      ...(applyHostPolicy ? { hostPolicyWiring: null } : {}),
      ...(localLockPreflight.applicable || !localLockPreflight.ok
        ? { localSkillLock: localLockPreflight }
        : {}),
      ...(localQuarantinePreflight.applicable || !localQuarantinePreflight.ok
        ? { localSkillQuarantine: localQuarantinePreflight }
        : {}),
      ...(localClosurePreflight.applicable || !localClosurePreflight.ok
        ? { localSkillClosure: localClosurePreflight }
        : {}),
    }
    const lines = [
      localQuarantineRefusal
        ? 'export policies refused — local skill quarantine'
        : localClosureRefusal
          ? 'export policies refused — local skill dependency closure'
          : localLockRefusal
            ? 'export policies refused — local skill lock'
            : 'export policies refused — team admission gate',
      `scope: ${scope}`,
      ...(!localLockPreflight.ok
        ? [
            `local skill lock: refused (${localLockIssueCodes.join(', ') || 'skill-lock-drift'})`,
          ]
        : []),
      ...(localQuarantineRefusal
        ? [`local skill quarantine: refused (${localQuarantinePreflight.quarantined.join(', ')}) [skill-quarantined]`]
        : []),
      ...(localClosureRefusal
        ? [
            `local skill dependency closure: refused (${localClosurePreflight.denied.join(', ')}) ` +
              `[${localClosureCodes.join(', ') || 'dependency-node-missing'}]`,
          ]
        : []),
      `refused: ${refusalMessage}`,
    ]
    return finish(payload, flags.json, lines.join('\n'), {
      code: EXIT_CODES.REFUSED,
      error: refusalMessage,
    })
  }

  const explanation = explainEffectivePolicy({
    preset: config.SECURITY_PRESET,
    teamPolicy: resolvedTeam.policy ?? null,
    localConfig: config,
  })
  const preset = explanation.preset
  const localReports = diagnoseLocalSkills({ cwd, home, scopes: [scope], preset })
  const entries: CompilePolicySkillEntry[] = []
  for (const skill of teamTrust?.skills ?? []) {
    entries.push(skill as unknown as CompilePolicySkillEntry)
  }
  for (const report of localReports) {
    for (const skill of report.skills) {
      let packageDigest =
        typeof (skill as { packageDigest?: unknown }).packageDigest === 'string'
          ? ((skill as { packageDigest: string }).packageDigest)
          : null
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
  }
  const manifest = resolvedTeam.manifest as { id?: unknown } | null | undefined
  const teamId =
    teamTrust?.source?.manifestId ??
    (manifest && typeof manifest.id === 'string' ? manifest.id : null)
  const teamPolicyHash = teamTrust?.source?.policyHash ?? null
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
  const generatedAt = new Date().toISOString()
  const artifacts = compilePolicies(
    {
      skills: entries,
      preset,
      policyHash,
      teamId,
      generatedAt,
      policy: explanation.effective,
    },
    requested,
  )
  let hostPolicyWiring: HostPolicyWiringResult | null = null
  if (applyHostPolicy) {
    hostPolicyWiring = applyHostPolicyWiring({ scope, cwd, home, compiledArtifacts: artifacts, write: false })
    if (!hostPolicyWiring.ok) {
      const message = hostPolicyWiring.error ?? hostPolicyWiring.errors[0] ?? 'host policy wiring refused'
      const payload = {
        scope,
        dryRun: !flags.write,
        compiledPolicies: null,
        skillTrust: teamTrust,
        admissionResult: teamTrust?.admissionResult ?? null,
        hostPolicyWiring,
      }
      const lines = [
        'export policies refused — host policy wiring',
        `scope: ${scope}`,
        `refused: ${message}`,
      ]
      return finish(payload, flags.json, lines.join('\n'), { code: EXIT_CODES.REFUSED, error: message })
    }
  }
  const storeRoot = layout(scope, { cwd, home }).root
  let writeResult = writeCompiledPolicies(storeRoot, artifacts, { write: false })
  if (flags.write) {
    try {
      withStoreLock(
        scope,
        () => {
          assertNoPendingStoreTx(scope, { cwd, home })
          if (teamTrust && preflight.ledgerRecord) {
            appendLedger(scope, preflight.ledgerRecord, { cwd, home })
          }
          if (resolvedTeam.usable) writeTeamStateCache({ cwd, home, team: resolvedTeam })
          writeResult = writeCompiledPolicies(storeRoot, artifacts, { write: true })
          appendLedger(
            scope,
            {
              ts: generatedAt,
              scope,
              event: 'policy:compiled',
              preset,
              policyHash,
              targets: artifacts.map((artifact) => artifact.target),
              files: writeResult.files.map((file) => ({
                target: file.target,
                path: file.path,
                sha256: file.sha256,
                enforcementTier: file.enforcementTier,
              })),
            },
            { cwd, home },
          )
          if (applyHostPolicy) {
            const applied = applyHostPolicyWiring({ scope, cwd, home, compiledArtifacts: artifacts, write: true })
            hostPolicyWiring = applied
            if (!applied.ok) {
              throw new ValidationError(applied.error ?? applied.errors[0] ?? 'host policy wiring refused')
            }
            appendLedger(
              scope,
              {
                ts: new Date().toISOString(),
                scope,
                event: 'policy:host-wired',
                targets: applied.targets.map((target) => target.target),
                policyHash,
                files: applied.targets.map((target) => ({
                  target: target.target,
                  path: target.targetFile,
                  targetFile: target.targetFile,
                  action: target.action,
                  added: target.added,
                  removed: target.removed,
                  backupFile: target.backupFile,
                  written: target.written,
                })),
              },
              { cwd, home },
            )
          }
        },
        { cwd, home },
      )
    } catch (err) {
      if (err instanceof StoreRecoveryError || err instanceof ValidationError) die(err.message, 3)
      throw err
    }
  }
  // `--tool`/`--all` also name host skill-export targets. Link the admitted
  // skills for those targets after the policy artifacts and host wiring were
  // written, so one invocation can wire both the policy and the exported skill.
  if (!flags.uninstall && (flags.tool !== undefined || flags.all)) {
    let exportTargets: ReturnType<typeof selectTargets>
    try {
      exportTargets = selectTargets({ tool: flags.tool, all: Boolean(flags.all) }, { cwd, home })
    } catch (err) {
      if (err instanceof ValidationError) die(err.message, 2)
      throw err
    }
    if (exportTargets && exportTargets.length > 0) {
      const storeRoot = layout(scope, { cwd, home }).root
      const tiers: Record<string, string> = {}
      for (const name of listSkills(scope, { cwd, home })) {
        const skill = readSkill(scope, name, { cwd, home })
        if (skill) tiers[name] = tierOf(skill.text)
      }
      const admittedNames = teamTrust
        ? new Set(teamTrust.skills.filter((skill) => skill.admission === 'admitted').map((skill) => skill.skill))
        : null
      const exportTeamSkills = admittedNames
        ? (resolvedTeam.skills ?? []).filter((skill) => admittedNames.has(skill.name))
        : (resolvedTeam.skills ?? [])
      const planned = planExport(scope, exportTargets, {
        cwd,
        home,
        tiers,
        teamSkills: exportTeamSkills,
        teamRoot: resolvedTeam.root ?? null,
        teamRoots: resolvedTeam.roots ?? [],
        revokedSkills: [
          ...(resolvedTeam.revoked ?? []),
          ...((resolvedTeam.blocked ?? []).map((item) => ({
            name: item.name,
            reason: item.reason ?? null,
            since: null,
            status: 'revoked' as const,
          }))),
        ],
      })
      for (const plan of planned) applyExport(plan, { write: flags.write, storeRoot, scope })
    }
  }

  const compiledPolicies = {
    dryRun: !flags.write,
    wouldWrite: !flags.write,
    written: Boolean(flags.write),
    preset,
    policyHash,
    teamId,
    generatedAt,
    targetDir: writeResult.targetDir,
    targets: requested,
    files: writeResult.files.map((file) => ({
      target: file.target,
      filename: file.filename,
      path: file.path,
      sha256: file.sha256,
      enforcementTier: file.enforcementTier,
    })),
  }
  const payload = {
    scope,
    dryRun: !flags.write,
    compiledPolicies,
    skillTrust: teamTrust,
    admissionResult: teamTrust?.admissionResult ?? null,
    ...(applyHostPolicy ? { hostPolicyWiring } : {}),
  }
  const lines = [
    flags.write
      ? 'export policies (files written)'
      : 'export policies plan (dry run — add --write to apply)',
    `scope: ${scope}`,
    `preset: ${preset}`,
    `policyHash: ${policyHash}`,
    ...(teamId ? [`teamId: ${teamId}`] : []),
    ...writeResult.files.map(
      (file) => `  ${file.target}  ${file.enforcementTier}  ${file.path}  sha256=${file.sha256}`,
    ),
    ...(applyHostPolicy && hostPolicyWiring
      ? [
          `hostPolicyWiring: ${flags.write ? 'written' : 'dry run'} (${hostPolicyWiring.targets.length} target(s))`,
          ...hostPolicyWiring.targets.map(
            (target) =>
              `  host ${target.target}  ${target.action}  ${target.targetFile}` +
              `${target.backupFile ? `  backup=${target.backupFile}` : ''}` +
              `${target.added.length > 0 ? `  added=${target.added.length}` : ''}` +
              `${target.removed.length > 0 ? `  removed=${target.removed.length}` : ''}`,
          ),
        ]
      : []),
  ]
  return finish(payload, flags.json, lines.join('\n'))
}

export function cmdExport(flags: CliFlags, cwd: string) {
  if (flags.pack !== undefined) return cmdExportPack(flags, cwd)
  if (flags.out !== undefined) die('--out requires export --pack', 2)
  if (flags.skill !== undefined) die('--skill is only for export --pack', 2)
  const scope = resolvedScope(flags, cwd)
  const home = os.homedir()
  // Export into the project root, not the subdirectory the command ran from.
  const base = scope === 'project' ? discoverProjectRoot(cwd, { home }) : cwd
  if (!exists(layout(scope, { cwd: base, home }).root)) {
    die(`no ${scope} store at ${layout(scope, { cwd: base, home }).root} — run nebis init --scope ${scope} first`, 2)
  }
  if (flags['policy-target'] !== undefined || flags['apply-host-policy']) {
    return cmdExportPolicyTargets(flags, { scope, cwd: base, home })
  }
  let targets: ExportTarget[] | null
  try {
    targets = selectTargets({ tool: flags.tool, all: flags.all }, { cwd: base, home })
  } catch (err) {
    // A contradictory flag pair is a bad invocation, not a crash.
    if (err instanceof ValidationError) die(err.message, 2)
    throw err
  }
  if (!targets) die(`unknown --tool: ${flags.tool}`, 2)
  if (targets.length === 0) die('no export targets detected; pass --tool or --all', 2)

  // Tolerant here: the counts are for display. `generateMemorySkill` is the
  // place that refuses to write from an unreadable file, so `--write` still
  // fails loudly instead of shipping a skill with holes.
  const storeRows = readMemory(scope, { cwd: base, home, onError: () => {} })
  const merged = activeMemory(storeRows).filter(
    (entry) => typeof entry.claim === 'string' && entry.claim.trim() !== '',
  )
  // What the generated skill deliberately leaves out. A count that only names
  // the included entries says nothing about a claim that expired yesterday.
  const memoryLifecycle = (() => {
    const counts: Record<string, number> = { active: 0, scheduled: 0, expired: 0 }
    for (const row of storeRows) {
      const state = lifecycleOf(row)
      if (state in counts) counts[state] += 1
    }
    return counts
  })()

  // Team knowledge is consumed where the project is: the project store wins a
  // name clash, so the team copy of a name the repo already defines is skipped
  // rather than linked and never loaded. A user-scope export is the developer's
  // own view and leaves the team source alone. Loaded before the tiers so a team
  // skill's own `tier` can decide whether it is linked or listed.
  const config = loadConfig(base, home)
  // Team policy also gates user-scope host writes when a team source is
  // configured (POLICY-010 / SPEC-26 REVOCATION-001): a same-named local copy
  // must not silently bypass a team denial or revocation. The fallback `team`
  // below still controls which team skills are linked for user scope.
  const resolvedTeam = teamForConfig(config, { cwd: base, home })
  const team: LoadedTeam =
    scope === 'project'
      ? teamForConfig(config, { cwd: base, home })
      : {
          configured: false,
          usable: false,
          root: null,
          roots: [],
          manifest: null,
          skills: [],
          problems: [],
          revoked: [],
          blocked: [],
          deprecated: [],
          mandatory: [],
          policies: [],
          chain: [],
        }

  // Team admission runs before any generated store file or host link is
  // written. doctor, remote team validate, export and every host-write path
  // consume the same TrustReport and blocking conclusion.
  const preflight = preflightTeamHostExport({
    config,
    scope,
    cwd: base,
    home,
    team: resolvedTeam,
    source: 'export',
  })
  const teamTrust = preflight.skillTrust
  const blocking = preflight.blocking
  const localLockPreflight = preflightLocalSkillLock({
    config,
    scope,
    cwd: base,
    home,
    source: 'export',
  })
  const localQuarantinePreflight = preflightLocalSkillQuarantine({
    config,
    scope,
    cwd: base,
    home,
    source: 'export',
  })
  const localClosurePreflight = preflightLocalSkillClosure({
    config,
    scope,
    cwd: base,
    home,
    source: 'export',
  })
  const teamAdmissionRefusal = Boolean(!flags.uninstall && teamTrust && !blocking.ok)
  const localLockRefusal = Boolean(!flags.uninstall && flags.write && !localLockPreflight.ok)
  const localQuarantineRefusal = Boolean(!flags.uninstall && flags.write && !localQuarantinePreflight.ok)
  const localClosureRefusal = Boolean(!flags.uninstall && flags.write && !localClosurePreflight.ok)
  const admissionRefusal = teamAdmissionRefusal || localLockRefusal || localQuarantineRefusal || localClosureRefusal
  const localLockIssueCodes = [...new Set(localLockPreflight.issues.map((issue) => issue.code))]
  const localLockNames = [
    ...new Set([
      ...localLockPreflight.verification.drifted,
      ...localLockPreflight.verification.missing,
      ...localLockPreflight.verification.unpinned,
    ]),
  ]
  const localClosureCodes = [
    ...new Set(localClosurePreflight.decisions.flatMap((entry) => entry.reasons)),
  ]
  const refusalNames = [
    ...new Set([
      ...blocking.deniedSkills,
      ...blocking.unknownSkills,
      ...(((blocking as { revokedSkills?: string[] }).revokedSkills) ?? []),
      ...(localLockRefusal ? localLockNames : []),
      ...(localQuarantineRefusal ? localQuarantinePreflight.quarantined : []),
      ...(localClosureRefusal ? localClosurePreflight.denied : []),
    ]),
  ]
  const refusalMessage = localQuarantineRefusal
    ? `local skill quarantine refused: ${localQuarantinePreflight.quarantined.join(', ') || 'quarantined skill'} (skill-quarantined)`
    : localClosureRefusal
      ? `local skill dependency closure refused: ${localClosurePreflight.denied.join(', ') || 'skill'} ` +
        `(${localClosureCodes.join(', ') || 'dependency-node-missing'})`
      : localLockRefusal
        ? `local skill lock refused: ${localLockNames.join(', ') || 'skills.lock.json'} ` +
          `(${localLockIssueCodes.join(', ') || 'skill-lock-drift'})`
        : teamAdmissionRefusal
          ? `team skill admission refused: ${refusalNames.join(', ') || 'team source'} ` +
            `(${blocking.blockingReasons.join(', ') || 'unknown'})`
          : null
  const teamRevokedEntries = normalizeRevocations(resolvedTeam.revoked ?? [])
  const revokedUpdatedAt = revocationUpdatedAt(teamRevokedEntries)
  const revocationWarnings = teamRevokedEntries.length > 0 && teamRevokedEntries.some((entry) => !revocationTimeOf(entry))
    ? [{ code: 'revocation-time-unknown', detail: `team revocation entries without revokedAt/since: ${teamRevokedEntries.filter((entry) => !revocationTimeOf(entry)).map((entry) => entry.name).join(', ')}` }]
    : []
  const pruneEntries: TeamRevoked[] = [
    ...teamRevokedEntries,
    ...((resolvedTeam.blocked ?? []).map((item) => ({ name: item.name, reason: item.reason ?? null, since: null, status: 'revoked' as const }))),
  ]
  // Denied/unknown/collision names need name-level cleanup entries; versioned
  // tombstone entries keep matching by digest/version only.
  for (const name of [
    ...(blocking.deniedSkills ?? []),
    ...(blocking.unknownSkills ?? []),
    ...(((blocking as { revokedSkills?: string[] }).revokedSkills) ?? []),
    ...((teamTrust?.skills ?? [])
      .filter((skill) => skill.admission === 'denied' || skill.admission === 'excluded' || skill.admission === 'unknown')
      .map((skill) => skill.skill)),
  ]) {
    if (!pruneEntries.some((entry) => entry.name === name && (entry.status !== 'tombstone'))) {
      const hasNameLevel = pruneEntries.some((entry) => entry.name === name && !entry.version && !entry.sha256 && !entry.packageDigest && entry.status !== 'tombstone')
      if (!hasNameLevel) pruneEntries.push({ name, reason: null, since: null, status: 'revoked' })
    }
  }
  const admittedNames = teamTrust
    ? new Set(teamTrust.skills.filter((skill) => skill.admission === 'admitted').map((skill) => skill.skill))
    : null
  const effectiveTeamSkills = flags.uninstall || !admittedNames
    ? (team.skills ?? [])
    : (team.skills ?? []).filter((skill) => admittedNames.has(skill.name))
  const admissionLedgerRecord = () =>
    localQuarantineRefusal
      ? localQuarantinePreflight.ledgerRecord ?? localClosurePreflight.ledgerRecord ?? localLockPreflight.ledgerRecord ?? preflight.ledgerRecord
      : localClosureRefusal
        ? localClosurePreflight.ledgerRecord ?? localLockPreflight.ledgerRecord ?? preflight.ledgerRecord
        : localLockRefusal
          ? localLockPreflight.ledgerRecord ?? preflight.ledgerRecord
          : preflight.ledgerRecord
  // POLICY-009: the digest admitted for each team skill travels with the plan
  // so `applyExport` can refuse if the file changed between admission and the
  // link write.
  const admittedDigests = new Map(
    (teamTrust?.skills ?? [])
      .filter((skill) => skill.admission === 'admitted' && typeof skill.skillSha256 === 'string')
      .map((skill) => [skill.skill, skill.skillSha256 as string]),
  )

  // Which skills load every turn and which wait for a matching task. The tier
  // lives in the body's frontmatter, so it travels with the skill — including a
  // team skill, whose provider decides how much context it may cost.
  const tiers: Record<string, string> = {}
  for (const name of listSkills(scope, { cwd: base, home })) {
    const skill = readSkill(scope, name, { cwd: base, home })
    if (skill) tiers[name] = tierOf(skill.text)
  }
  for (const skill of effectiveTeamSkills) {
    if (skill.mandatory === true || tiers[skill.name] === undefined) tiers[skill.name] = tierOf(skill.text)
  }

  // A team skill the project does not shadow — or a mandatory team skill — can be on demand too.
  const ownNames = new Set(listSkills(scope, { cwd: base, home }))
  const teamSkills = effectiveTeamSkills.filter((skill) => skill.mandatory === true || !ownNames.has(skill.name))

  let index: ExportIndexResult
  let memory: ExportMemoryResult
  let results: AppliedExportPlan[] = []
  if (admissionRefusal) {
    // A refused export writes no store skill and no new host link. It may only
    // prune existing links to denied/revoked/unknown team skills so a bad link
    // cannot silently survive.
    const cleanupPlans = planExport(scope, targets, {
      cwd: base,
      home,
      teamSkills: [],
      teamRoot: resolvedTeam.root ?? null,
      teamRoots: resolvedTeam.roots ?? [],
      tiers: {},
      revokedSkills: pruneEntries,
      cleanupOnly: true,
    }).filter(
      (plan) =>
        (plan.action === 'remove' &&
          (plan.level === 'team' ||
            Boolean(plan.revocation) ||
            Boolean(plan.copy) ||
            (resolvedTeam.roots ?? (resolvedTeam.root ? [resolvedTeam.root] : [])).some(
              (r) => typeof plan.source === 'string' && plan.source.startsWith(`${path.join(r, 'skills')}${path.sep}`),
            ))) ||
        plan.hostCopyUnmanaged === true,
    )
    const storeRoot = layout(scope, { cwd: base, home }).root
    if (flags.write) {
      try {
        withStoreLock(
          scope,
          () => {
            assertNoPendingStoreTx(scope, { cwd: base, home })
            const record = admissionLedgerRecord()
            if (record) appendLedger(scope, record, { cwd: base, home })
            if (resolvedTeam.usable) writeTeamStateCache({ cwd: base, home, team: resolvedTeam })
            results = cleanupPlans.map((plan) => applyExport(plan, { write: true, storeRoot, scope }))
          },
          { cwd: base, home },
        )
      } catch (err) {
        if (err instanceof StoreRecoveryError || err instanceof ValidationError) die(err.message, 3)
        throw err
      }
      if (teamRevokedEntries.length > 0) {
        recordLocalTombstones(storeRoot, teamRevokedEntries)
        markSnapshotsRevokedForStore(storeRoot, teamRevokedEntries)
      }
    } else {
      results = cleanupPlans.map((plan) => applyExport(plan, { write: false }))
    }
    index = { name: INDEX_SKILL, entries: 0, refused: true }
    memory = {
      name: MEMORY_SKILL,
      entries: merged.length,
      refused: true,
      error: 'refused by team admission gate',
    }
  } else {
    // Read the store, check the tx journal, and regenerate both generated skills
    // under one store lock. An accept running at the same moment would otherwise
    // be baked in half-applied, and a guard outside the lock would reject a
    // healthy export merely because another writer holds the lock mid-transaction.
    const generateSkills = () => {
      if (flags.write) assertNoPendingStoreTx(scope, { cwd: base, home })
      if (flags.write && !flags.uninstall && teamTrust) {
        const record = admissionLedgerRecord()
        if (record) appendLedger(scope, record, { cwd: base, home })
      }
      if (flags.write && resolvedTeam.usable) writeTeamStateCache({ cwd: base, home, team: resolvedTeam })
      const generatedIndex = flags.uninstall
        ? { name: INDEX_SKILL, entries: 0, retained: true }
        : generateIndexSkill(scope, { cwd: base, home, tiers, teamSkills, dryRun: !flags.write })
      const generatedMemory = flags.uninstall
        ? { name: MEMORY_SKILL, entries: merged.length, retained: true, lifecycle: memoryLifecycle }
        : generateMemorySkill(scope, { cwd: base, home, dryRun: !flags.write })
      return { generatedIndex, generatedMemory }
    }
    let generated: { generatedIndex: ExportIndexResult; generatedMemory: ExportMemoryResult }
    try {
      generated = withStoreLock(scope, generateSkills, { cwd: base, home })
    } catch (err) {
      if (err instanceof StoreRecoveryError || err instanceof ValidationError) die(err.message, 3)
      throw err
    }
    index = generated.generatedIndex
    memory = generated.generatedMemory
    if (index.error) die(index.error, 3)
    if (memory.error) die(memory.error, 3)

    const storeRoot = layout(scope, { cwd: base, home }).root
    results = planExport(scope, targets, {
      cwd: base,
      home,
      uninstall: flags.uninstall,
      teamSkills: effectiveTeamSkills,
      teamRoot: resolvedTeam.root ?? null,
      teamRoots: resolvedTeam.roots ?? [],
      tiers,
      revokedSkills: pruneEntries,
    }).map((plan) => {
      const contentDigest = plan.level === 'team' && plan.action === 'create' ? admittedDigests.get(plan.skill) : undefined
      return applyExport(contentDigest ? { ...plan, contentDigest } : plan, { write: flags.write, storeRoot, scope })
    })
    if (flags.write && teamRevokedEntries.length > 0) {
      recordLocalTombstones(storeRoot, teamRevokedEntries)
      markSnapshotsRevokedForStore(storeRoot, teamRevokedEntries)
    }
  }
  const changed = results.filter((r) => r.action === 'create' || r.action === 'remove')
  const refused = results.filter((r) => r.action === 'conflict' || r.action === 'error')
  const contentChanged = results.filter(
    (r) => r.action === 'error' && typeof r.reason === 'string' && r.reason.includes('team-content-changed'),
  )
  if (flags.write) {
    for (const result of results) {
      if (result.action !== 'error') continue
      if (!result.cleanup && !result.copy && !result.revocation) continue
      appendCleanupFailure(
        scope,
        {
          event: result.copy ? 'skill:cleanup-failed' : 'host:cleanup-failed',
          target: result.target ?? null,
          skill: result.skill,
          dest: result.dest,
          reason: result.reason ?? 'cleanup failed',
          code: (result as { code?: string }).code ?? 'ERR_CLEANUP_FAILED',
          cleanupKind: result.copy ? 'host-copy' : 'host-link',
        },
        { cwd: base, home },
      )
    }
  }
  if (contentChanged.length > 0 && flags.write && teamTrust && preflight.ledgerRecord) {
    // The pre-write check already refused when content drifted; this is the
    // narrow race between plan and link write. Record the refusal so the
    // ledger's last word is not the earlier `ok: true`.
    const names = [...new Set(contentChanged.map((r) => r.skill))]
    const baseRecord = preflight.ledgerRecord
    const refusalRecord = {
      ...baseRecord,
      ok: false,
      sourceProblems: [...new Set([...(baseRecord.sourceProblems ?? []), 'team-content-changed'])],
      decisions: baseRecord.decisions.map((decision) =>
        names.includes(decision.skill)
          ? {
              ...decision,
              admission: 'unknown',
              reasons: [...new Set([...decision.reasons, 'team-content-changed'])].sort(),
            }
          : decision,
      ),
    }
    try {
      withStoreLock(scope, () => appendLedger(scope, refusalRecord, { cwd: base, home }), { cwd: base, home })
    } catch {
      /* the export refusal below is still reported; doctor surfaces ledger errors */
    }
  }
  // Store artefacts are changes too, and counting only the links made the
  // summary lie in the case that matters most: an accepted memory that has no
  // new skill to link regenerates `nebis-memory` and nothing else, so the run
  // said "nothing to change" while its own header said "would generate". A
  // reader takes the bottom line, concludes the memory never landed, and does
  // not reach for `--write` — which is the whole point of a low-risk accept.
  //
  // Direction is tracked separately because a store file that is going away is
  // not one that was written, and "1 store file(s) written" for a removal is
  // the same class of wrong as the link count reporting "written" for a prune.
  const storeWritten = (memory.written ? 1 : 0) + (index.written ? 1 : 0)
  const storeRemoved = (memory.removed ? 1 : 0) + (index.removed ? 1 : 0)
  const storeWouldWrite =
    (memory.wouldWrite === true && memory.wouldRemove !== true ? 1 : 0) +
    (index.wouldWrite === true && index.wouldRemove !== true ? 1 : 0)
  const storeWouldRemove = (memory.wouldRemove === true ? 1 : 0) + (index.wouldRemove === true ? 1 : 0)
  const storeChanged = storeWritten + storeRemoved + storeWouldWrite + storeWouldRemove
  const linkCreated = changed.filter((r) => r.action === 'create').length
  const linkRemoved = changed.filter((r) => r.action === 'remove').length
  const noun = merged.length === 1 ? 'entry' : 'entries'
  const lifecycleNote =
    memoryLifecycle.scheduled + memoryLifecycle.expired > 0
      ? `, ${memoryLifecycle.scheduled} not yet valid, ${memoryLifecycle.expired} expired (not rendered)`
      : ''
  const memoryNote = flags.uninstall
    ? `${merged.length} active ${noun} in the store (store retained)`
    : memory.error
      ? 'error'
      : memory.removed
        ? 'removed: no merged entries'
        : memory.written
          ? `generated${memoryNoteSuffix(memory)}${lifecycleNote}`
          : memory.unchanged
            ? `unchanged${memoryNoteSuffix(memory)}${lifecycleNote}`
            : memory.wouldWrite
              ? `${memory.wouldRemove ? 'would remove' : 'would generate'}${lifecycleNote}`
              : `no active ${noun}${lifecycleNote}`

  const verb = flags.uninstall ? 'unexport' : 'export'
  const lines = [
    // The header must not claim a write that did not happen: with every path
    // refused the run changes nothing, and saying "files written" reads as
    // success for a command that is about to exit 5.
    localQuarantineRefusal
      ? `${verb} refused — local skill quarantine`
      : localClosureRefusal
        ? `${verb} refused — local skill dependency closure`
      : localLockRefusal
        ? `${verb} refused — local skill lock`
        : admissionRefusal
          ? `${verb} refused — team admission gate`
          : contentChanged.length > 0
            ? `${verb} refused — team content changed after admission`
            : flags.write && changed.length === 0 && storeChanged === 0 && refused.length > 0
              ? `${verb} (nothing written — ${refused.length} path(s) refused)`
              : flags.write
                ? `${verb} (files written)`
                : `${verb} plan (dry run — add --write to apply)`,
    `scope: ${scope}`,
    ...(teamTrust
      ? [
          `team trust: ${blocking.ok ? 'ok' : 'refused'} ` +
            `(${teamTrust.summary.admitted}/${teamTrust.summary.total} admitted, ` +
            `${blocking.warnings.length} heuristic warning(s))`,
        ]
      : []),
    ...(teamRevokedEntries.length > 0
      ? [
          `revocation: ${teamRevokedEntries.length} withdrawn entr${teamRevokedEntries.length === 1 ? 'y' : 'ies'} — ` +
            `revocationUpdatedAt=${revokedUpdatedAt ?? 'unknown'} (${teamRevokedEntries.map((entry) => `${entry.name}${revocationTimeOf(entry) ? `@${revocationTimeOf(entry)}` : ''}`).join(', ')})`,
        ]
      : []),
    ...revocationWarnings.map((warning) => `warning: ${warning.code}: ${warning.detail}`),
    ...(!localLockPreflight.ok
      ? [
          `local skill lock: ${localLockRefusal ? 'refused' : 'drifted'} ` +
            `(${localLockIssueCodes.join(', ') || 'skill-lock-drift'})`,
        ]
      : []),
    ...(localQuarantineRefusal
      ? [`local skill quarantine: refused (${localQuarantinePreflight.quarantined.join(', ')}) [skill-quarantined]`]
      : []),
    ...(localClosureRefusal
      ? [
          `local skill dependency closure: refused (${localClosurePreflight.denied.join(', ')}) ` +
            `[${localClosureCodes.join(', ') || 'dependency-node-missing'}]`,
        ]
      : []),
    ...(admissionRefusal ? [`refused: ${refusalMessage}`] : []),
    ...(contentChanged.length > 0
      ? [`refused: team skill admission refused: ${[...new Set(contentChanged.map((r) => r.skill))].join(', ')} (team-content-changed)`]
      : []),
    `memory: ${MEMORY_SKILL} — ${memoryNote}`,
    ...(index.entries > 0 || index.removed
      ? [
          `index: ${INDEX_SKILL} — ${
            index.removed
              ? 'removed: nothing on demand'
              : index.written
                ? `generated, ${index.entries} on-demand skill(s)`
                : index.unchanged
                  ? `unchanged, ${index.entries} on-demand skill(s)`
                  : `would generate, ${index.entries} on-demand skill(s)`
          }`,
        ]
      : []),
    ...targets.map((target) => `target: ${target.label}  ${targetRoot(target, { scope, cwd: base, home })}`),
    '',
    ...results.map(formatExportPlan),
    '',
    changed.length === 0 && storeChanged === 0 && refused.length === 0
      ? 'nothing to change.'
      : `${
          [
            linkCreated > 0
              ? `${linkCreated} link(s) ${flags.write ? 'written' : 'would be created'}`
              : null,
            linkRemoved > 0
              ? `${linkRemoved} link(s) ${flags.write ? 'removed' : 'would be removed'}`
              : null,
            storeWritten > 0 ? `${storeWritten} store file(s) written` : null,
            storeRemoved > 0 ? `${storeRemoved} store file(s) removed` : null,
            storeWouldWrite > 0 ? `${storeWouldWrite} store file(s) would change` : null,
            storeWouldRemove > 0 ? `${storeWouldRemove} store file(s) would be removed` : null,
          ]
            .filter(Boolean)
            .join(', ')
        }${flags.write ? '.' : '. Re-run with --write to apply.'}`,
  ]
  if (refused.length > 0) {
    lines.push('', `${refused.length} path(s) refused — existing files were not overwritten.`)
  }

  // REV-01: Per-host revocation propagation confirmation across both selected
  // targets and any other known hosts that may still hold stale revoked links/copies.
  const storeRootForScan = layout(scope, { cwd: base, home }).root
  const allKnownTargets = selectTargets({ all: true }, { cwd: base, home }) ?? []
  const selectedIds = new Set(targets.map((t) => t.id))
  const hostManifestForScan = readHostManifest(storeRootForScan)
  const snapshotRootsForScan = [path.join(storeRootForScan, 'exports', 'snapshots')]
  const teamRootsForScan = resolvedTeam.roots ?? (resolvedTeam.root ? [resolvedTeam.root] : [])
  const revocationHosts = allKnownTargets.map((target) => {
    const selected = selectedIds.has(target.id)
    let root = ''
    try {
      root = targetRoot(target, { scope, cwd: base, home })
    } catch {
      return {
        host: target.id,
        selected,
        root: '',
        status: 'not-exported' as const,
        removed: [] as string[],
        pendingLinks: [] as string[],
        unmanagedCopies: [] as string[],
        failed: [] as string[],
      }
    }
    const targetPlans = results.filter((r) => r.target === target.id)
    const removed = targetPlans
      .filter((r) => r.action === 'remove' && (r.applied || !flags.write) && (r.revocation || r.cleanup || r.copy))
      .map((r) => r.skill)
    const failed = targetPlans
      .filter((r) => r.action === 'error' && (r.revocation || r.cleanup || r.copy))
      .map((r) => r.skill)
    const scan = scanHostArtifacts({
      teamRoots: teamRootsForScan,
      snapshotRoots: snapshotRootsForScan,
      revocations: pruneEntries,
      targetDir: root,
      hostManifest: hostManifestForScan,
      scope,
      targetId: target.id,
      includeCopies: true,
    })
    const pendingLinks = scan.links.map((hit) => String(hit.skill))
    const managedCopies = scan.copies.filter((hit) => hit.managed !== false).map((hit) => String(hit.skill))
    const unmanagedCopies = scan.copies.filter((hit) => hit.managed === false).map((hit) => String(hit.skill))
    const rootExists = fs.existsSync(root)
    let status: 'propagated' | 'would-propagate' | 'pending' | 'unmanaged-copy' | 'cleanup-failed' | 'clean' | 'not-exported'
    if (failed.length > 0) status = 'cleanup-failed'
    else if (pendingLinks.length > 0 || managedCopies.length > 0) {
      status = selected && !flags.write && removed.length > 0 ? 'would-propagate' : 'pending'
    } else if (unmanagedCopies.length > 0) status = 'unmanaged-copy'
    else if (teamRevokedEntries.length > 0 && (rootExists || removed.length > 0)) status = 'propagated'
    else if (!rootExists && removed.length === 0) status = 'not-exported'
    else status = 'clean'
    return {
      host: target.id,
      selected,
      root,
      status,
      removed: [...new Set(removed)],
      pendingLinks: [...new Set([...pendingLinks, ...managedCopies])],
      unmanagedCopies: [...new Set(unmanagedCopies)],
      failed: [...new Set(failed)],
    }
  })

  const payload = {
    scope,
    dryRun: !flags.write,
    uninstall: Boolean(flags.uninstall),
    memory,
    index,
    skillTrust: teamTrust,
    admissionResult: teamTrust?.admissionResult ?? null,
    ...(localLockPreflight.applicable || !localLockPreflight.ok
      ? { localSkillLock: localLockPreflight }
      : {}),
    ...(localQuarantinePreflight.applicable || !localQuarantinePreflight.ok
      ? { localSkillQuarantine: localQuarantinePreflight }
      : {}),
    ...(localClosurePreflight.applicable || !localClosurePreflight.ok
      ? { localSkillClosure: localClosurePreflight }
      : {}),
    revocationUpdatedAt: revokedUpdatedAt,
    revocation: {
      updatedAt: revokedUpdatedAt,
      warnings: revocationWarnings,
      hosts: revocationHosts,
      allHostsPropagated:
        teamRevokedEntries.length === 0 ||
        revocationHosts.every((h) => h.status === 'propagated' || h.status === 'clean' || h.status === 'not-exported'),
      entries: teamRevokedEntries.map((entry) => ({
        name: entry.name,
        version: entry.version ?? null,
        packageDigest: entry.packageDigest ?? null,
        sha256: entry.sha256 ?? null,
        revokedAt: revocationTimeOf(entry),
        since: entry.since ?? null,
        status: entry.status ?? 'revoked',
        reason: entry.reason ?? null,
      })),
    },
    targets: targets.map((target) => ({
      id: target.id,
      label: target.label,
      root: targetRoot(target, { scope, cwd: base, home }),
    })),
    plans: results.map((r) => ({
      target: r.target,
      skill: r.skill,
      // Which level the linked copy came from: the project store or the
      // external team source. A script exporting a team skill needs to know.
      level: r.level ?? scope,
      source: r.source,
      dest: r.dest,
      action: r.action,
      reason: r.reason,
      // Same lesson as the `adapters` plan: a field the text view prints and
      // the JSON projection forgets is a field that only half exists.
      note: r.note ?? null,
      applied: r.applied ?? false,
      ...(r.copy ? { copy: true } : {}),
      ...(r.hostCopyUnmanaged ? { hostCopyUnmanaged: true, code: 'host-copy-unmanaged' } : {}),
      ...(r.action === 'error' && typeof (r as { code?: unknown }).code === 'string' ? { code: (r as { code: string }).code } : {}),
    })),
  }
  // A non-zero exit still owes `--json` the documented `{error, code}` fields;
  // the payload keeps the plans so the caller can see what was refused.
  finish(
    payload,
    flags.json,
    lines.join('\n'),
    admissionRefusal
      ? { code: EXIT_CODES.REFUSED, error: refusalMessage }
      : contentChanged.length > 0
        ? {
            code: EXIT_CODES.REFUSED,
            error: `team skill admission refused: ${[...new Set(contentChanged.map((r) => r.skill))].join(', ')} (team-content-changed)`,
          }
      : refused.length > 0
        ? { code: EXIT_CODES.PARTIAL, error: `${refused.length} path(s) refused — existing files were not overwritten` }
        : {},
  )
}
