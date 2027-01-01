/**
 * SPEC-30/SPEC-32: `nebis skills pin|unpin|verify|quarantine|unquarantine|ingest`
 * governance commands.
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { EXIT_CODES, die, finish, loadConfig, out, resolvedScope } from './cli-core.js'
import { explainEffectivePolicy, getPresetDefinition } from './policy-presets.js'
import {
  RUNTIME_EVIDENCE_SCHEMA,
  evaluateRuntimeEvidence,
  parseEvidenceInput,
  readIngestedRuntimeEvidence,
  writeIngestedRuntimeEvidence,
} from './runtime-evidence.js'
import { quarantineSkill, unquarantineSkill } from './skill-quarantine.js'
import { diagnoseLocalSkills, diagnoseTeamSkills } from './skill-trust.js'
import { pinSkills, unpinSkill, verifySkillLock } from './skill-lock.js'
import { appendLedger, layout } from './store.js'
import { teamForConfig } from './team.js'
import { SKILL_NAME } from './validate.js'
import type { CliFlags } from './types.js'

function lockIssueSummary(result: { issues: Array<{ code: string; skill: string | null }> }): string {
  return result.issues
    .map((issue) => `${issue.code}${issue.skill ? `:${issue.skill}` : ''}`)
    .join(', ') || 'skill-lock-drift'
}

export function cmdSkillsGovernance(flags: CliFlags, args: string[], cwd: string): unknown {
  const [sub, ...rest] = args
  const home = os.homedir()
  const scope = resolvedScope(flags, cwd)
  if (flags.dir !== undefined) die(`--dir is not for skills ${sub ?? ''}`.trim(), 2)

  if (sub === 'pin') {
    if (rest.length > 1) die('skills pin takes at most one skill name', 2)
    const names = rest.length === 1 ? [rest[0]] : []
    let result: ReturnType<typeof pinSkills>
    try {
      result = pinSkills(scope, names, { cwd, home, write: Boolean(flags.write) })
    } catch (err: unknown) {
      die(err instanceof Error ? err.message : String(err), 3)
    }
    if (!result.ok) {
      const message = result.error ?? 'skill pin failed'
      return finish(result, flags.json, `skills pin refused: ${message}`, {
        code: EXIT_CODES.REFUSED,
        error: message,
      })
    }
    const lines = [
      flags.write
        ? `pinned ${result.pinned.length} skill(s) (${scope})`
        : `skills pin plan (dry run — add --write to apply) (${scope})`,
      `lockfile: ${result.lockPath}`,
      ...result.pinned.map((name) => {
        const entry = result.entries?.[name]
        return `  ${name}  package=${entry?.packageDigest ?? ''} deps=${entry?.dependencyGraphDigest ?? ''} cap=${entry?.capabilityDigest ?? ''}`
      }),
    ]
    out(result, flags.json, lines.join('\n'))
    return result
  }

  if (sub === 'unpin') {
    if (rest.length !== 1) die('skills unpin requires exactly one skill name', 2)
    const name = rest[0]
    const result = unpinSkill(scope, name, { cwd, home, write: Boolean(flags.write) })
    if (!result.ok) {
      const message = result.error ?? 'skill unpin failed'
      return finish(result, flags.json, `skills unpin refused: ${message}`, {
        code: EXIT_CODES.REFUSED,
        error: message,
      })
    }
    const lines = [
      flags.write
        ? `unpinned ${name} (${scope})`
        : `skills unpin plan (dry run — add --write to apply) (${scope})`,
      `lockfile: ${result.lockPath}`,
    ]
    out(result, flags.json, lines.join('\n'))
    return result
  }

  if (sub === 'verify') {
    if (rest.length > 0) die('skills verify takes no arguments', 2)
    const config = loadConfig(cwd)
    const preset = typeof config.SECURITY_PRESET === 'string' ? config.SECURITY_PRESET : undefined
    const result = verifySkillLock(scope, { cwd, home, preset })
    const lines = [
      result.ok
        ? `skill lock verified (${scope}, preset=${result.preset}): ${result.verified.length} pinned, ${result.lockExists ? 'lockfile present' : 'no lockfile'}`
        : `skill lock verification failed (${scope}, preset=${result.preset}): ${lockIssueSummary(result)}`,
      `lockfile: ${result.lockPath}`,
      ...result.verified.map((name) => `  verified  ${name}`),
      ...result.drifted.map((name) => `  drifted   ${name}`),
      ...result.missing.map((name) => `  missing   ${name}`),
      ...result.unpinned.map((name) => `  unpinned  ${name}`),
      ...result.issues.map(
        (issue) => `  issue     ${issue.code}${issue.skill ? ` ${issue.skill}` : ''}: ${issue.detail}`,
      ),
    ]
    if (!result.ok) {
      return finish(result, flags.json, lines.join('\n'), {
        code: EXIT_CODES.REFUSED,
        error: `local skill lock verification failed: ${lockIssueSummary(result)}`,
      })
    }
    out(result, flags.json, lines.join('\n'))
    return result
  }

  if (sub === 'quarantine') {
    if (rest.length !== 1) die('skills quarantine requires exactly one skill name', 2)
    const name = rest[0]
    if (!SKILL_NAME.test(name)) die(`invalid skill name: ${JSON.stringify(name)}`, 2)
    const reason = typeof flags.reason === 'string' ? flags.reason.trim() : ''
    if (reason === '') die('skills quarantine requires --reason <text>', 2)
    let evidenceDigest: string | null = null
    try {
      const evidence = readIngestedRuntimeEvidence(layout(scope, { cwd, home }).root)
      if (typeof evidence?.evidenceDigest === 'string' && evidence.evidenceDigest !== '') evidenceDigest = evidence.evidenceDigest
    } catch {
      evidenceDigest = null
    }
    const result = quarantineSkill(scope, name, {
      cwd,
      home,
      reason,
      evidenceDigest,
      triggeredBy: 'manual',
      write: Boolean(flags.write),
    })
    const lines = [
      flags.write
        ? `quarantined ${name} (${scope})`
        : `skills quarantine plan (dry run — add --write to apply) (${scope})`,
      `quarantine: ${result.quarantinePath}`,
      `revokedTokens: ${result.revokedTokensPath}`,
      `plannedExports: ${result.plannedExports.length}`,
      ...(flags.write ? [`removedExports: ${result.removedExports.length}`] : []),
      ...(result.skippedUnmanaged.length > 0
        ? [`skippedUnmanaged: ${result.skippedUnmanaged.map((item) => item.dest).join(', ')}`]
        : []),
    ]
    out(result, flags.json, lines.join('\n'))
    return result
  }

  if (sub === 'unquarantine') {
    if (rest.length !== 1) die('skills unquarantine requires exactly one skill name', 2)
    const name = rest[0]
    if (!SKILL_NAME.test(name)) die(`invalid skill name: ${JSON.stringify(name)}`, 2)
    const reason = typeof flags.reason === 'string' ? flags.reason.trim() : ''
    if (reason === '') die('skills unquarantine requires --reason <text>', 2)
    const result = unquarantineSkill(scope, name, {
      cwd,
      home,
      reason,
      write: Boolean(flags.write),
    })
    const lines = [
      flags.write
        ? `unquarantined ${name} (${scope})`
        : `skills unquarantine plan (dry run — add --write to apply) (${scope})`,
      `quarantine: ${result.quarantinePath}`,
      `revokedTokens: ${result.revokedTokensPath}`,
      ...(result.previous ? [`previousReason: ${result.previous.reason}`] : []),
    ]
    out(result, flags.json, lines.join('\n'))
    return result
  }

  if (sub === 'ingest') {
    if (rest.length > 0) die('skills ingest takes no positional arguments', 2)
    const fileArg = typeof flags.file === 'string' ? flags.file.trim() : ''
    if (fileArg === '') die('skills ingest requires --file <path>', 2)
    const resolvedFile = path.resolve(cwd, fileArg)
    let rawText: string
    try {
      rawText = fs.readFileSync(resolvedFile, 'utf8')
    } catch (err: unknown) {
      die(`cannot read evidence file ${resolvedFile}: ${err instanceof Error ? err.message : String(err)}`, 2)
    }
    let parsed: ReturnType<typeof parseEvidenceInput>
    try {
      parsed = parseEvidenceInput(rawText)
    } catch (err: unknown) {
      die(`invalid evidence input: ${err instanceof Error ? err.message : String(err)}`, 2)
    }
    const config = loadConfig(cwd, home)
    const resolvedTeam = teamForConfig(config, { cwd, home })
    const explanation = explainEffectivePolicy({
      preset: config.SECURITY_PRESET,
      teamPolicy: resolvedTeam.policy ?? null,
      localConfig: config,
    })
    const preset = explanation.preset
    const presetDef = getPresetDefinition(preset)
    const localReports = diagnoseLocalSkills({ cwd, home, preset })
    const skillEntries: Array<{ skill: string; scope: string; manifest?: unknown }> = []
    const seenSkills = new Set<string>()
    const pushSkillEntry = (skill: {
      skill?: unknown
      scope?: unknown
      capabilities?: unknown
    }) => {
      const name = typeof skill?.skill === 'string' ? skill.skill : ''
      if (!name || seenSkills.has(name)) return
      seenSkills.add(name)
      const manifest =
        skill.capabilities && typeof skill.capabilities === 'object' && 'manifest' in skill.capabilities
          ? (skill.capabilities as { manifest?: unknown }).manifest
          : undefined
      skillEntries.push({
        skill: name,
        scope: typeof skill.scope === 'string' ? skill.scope : scope,
        ...(manifest !== undefined ? { manifest } : {}),
      })
    }
    for (const report of localReports) for (const skill of report.skills) pushSkillEntry(skill)
    if (resolvedTeam.configured && resolvedTeam.root) {
      try {
        const teamReport = diagnoseTeamSkills({
          root: resolvedTeam.root,
          cwd,
          home,
          preset,
          sourceProblems: resolvedTeam.problems,
          node: resolvedTeam,
          ...(resolvedTeam.usable ? { manifest: resolvedTeam.manifest, effectivePolicy: resolvedTeam.policy } : {}),
        })
        for (const skill of teamReport.skills) pushSkillEntry(skill)
      } catch {
        /* team diagnosis is additive; local ingestion still proceeds */
      }
    }
    const evaluation = evaluateRuntimeEvidence({
      events: parsed.events,
      advisoryFindings: parsed.advisoryFindings,
      skillEntries,
      preset,
    })
    const violating = evaluation.skillResults.filter(
      (result) => result.runtimeConformance === 'observed-violation' && result.violations.length > 0,
    )
    const autoQuarantineEnabled = presetDef.runtimeViolationAction === 'quarantine'
    const plannedAutoQuarantine = autoQuarantineEnabled ? violating.map((result) => result.skill) : []
    const nextCommands = autoQuarantineEnabled
      ? []
      : violating.map((result) => `nebis skills quarantine ${result.skill} --reason 'runtime violation' --write`)
    const ingestedAt = new Date().toISOString()
    const storeRoot = layout(scope, { cwd, home }).root
    let evidencePaths: ReturnType<typeof writeIngestedRuntimeEvidence> | null = null
    const autoQuarantined: ReturnType<typeof quarantineSkill>[] = []
    if (flags.write) {
      evidencePaths = writeIngestedRuntimeEvidence(storeRoot, {
        schema: RUNTIME_EVIDENCE_SCHEMA,
        format: RUNTIME_EVIDENCE_SCHEMA,
        ingestedAt,
        scope,
        preset,
        sourceFile: resolvedFile,
        sourceFormat: parsed.sourceFormat,
        evidenceDigest: evaluation.evidenceDigest,
        events: parsed.events,
        advisoryFindings: parsed.advisoryFindings,
        evaluation,
        summary: evaluation.summary,
      })
      appendLedger(
        scope,
        {
          ts: ingestedAt,
          scope,
          event: 'evidence:ingested',
          schema: RUNTIME_EVIDENCE_SCHEMA,
          evidenceDigest: evaluation.evidenceDigest,
          preset,
          sourceFile: resolvedFile,
          eventCount: parsed.events.length,
          advisoryFindingCount: parsed.advisoryFindings.length,
          violationCount: evaluation.violations.length,
          advisoryNoteCount: evaluation.advisoryNotes.length,
          violations: evaluation.violations.map((violation) => ({
            code: violation.code,
            skill: violation.skill,
            target: violation.target,
            severity: violation.severity,
          })),
        },
        { cwd, home },
      )
      if (autoQuarantineEnabled) {
        for (const result of violating) {
          const codes = [...new Set(result.violations.map((violation) => violation.code))].sort()
          const severity = result.violations.some((violation) => violation.severity === 'critical')
            ? 'critical'
            : 'high'
          autoQuarantined.push(
            quarantineSkill(scope, result.skill, {
              cwd,
              home,
              reason: `runtime L1 violation: ${codes.join(', ')}`,
              evidenceDigest: evaluation.evidenceDigest,
              severity,
              triggeredBy: 'runtime-evidence-l1',
              write: true,
            }),
          )
        }
      }
    }
    const runtimeConformance = Object.fromEntries(
      evaluation.skillResults.map((result) => [result.skill, result.runtimeConformance]),
    )
    const payload = {
      schema: RUNTIME_EVIDENCE_SCHEMA,
      scope,
      preset,
      dryRun: !flags.write,
      written: Boolean(flags.write),
      sourceFile: resolvedFile,
      sourceFormat: parsed.sourceFormat,
      evidenceDigest: evaluation.evidenceDigest,
      events: parsed.events.length,
      eventCount: parsed.events.length,
      advisoryFindings: parsed.advisoryFindings,
      advisoryFindingCount: parsed.advisoryFindings.length,
      advisoryNotes: evaluation.advisoryNotes,
      violations: evaluation.violations,
      skills: evaluation.skillResults,
      skillResults: evaluation.skillResults,
      runtimeConformance,
      summary: evaluation.summary,
      plannedAutoQuarantine,
      nextCommands,
      autoQuarantined,
      ...(evidencePaths
        ? {
            latestPath: evidencePaths.latestPath,
            evidencePath: evidencePaths.evidencePath,
            stampedPath: evidencePaths.stampedPath,
          }
        : {}),
    }
    const lines = [
      flags.write
        ? `runtime evidence ingested (${scope}, preset=${preset})`
        : `skills ingest plan (dry run — add --write to apply) (${scope}, preset=${preset})`,
      `evidenceDigest: ${evaluation.evidenceDigest}`,
      `events: ${parsed.events.length}  advisoryFindings: ${parsed.advisoryFindings.length}  violations: ${evaluation.violations.length}  advisoryNotes: ${evaluation.advisoryNotes.length}`,
      `skills: ${evaluation.skillResults.length}  observed-conformant: ${evaluation.summary.conformant}  observed-violation: ${evaluation.summary.violation}  unobserved: ${evaluation.summary.unobserved}`,
      ...evaluation.skillResults.map(
        (result) =>
          `  ${result.skill}  runtimeConformance=${result.runtimeConformance}  violations=${result.violations.length}  advisoryFindings=${result.advisoryFindings.length}`,
      ),
      ...evaluation.violations.map(
        (violation) =>
          `  violation ${violation.code} skill=${violation.skill} severity=${violation.severity} target=${violation.target ?? ''} ${violation.detail}`,
      ),
      ...parsed.advisoryFindings.map(
        (finding) =>
          `  advisory ${finding.ruleId} source=${finding.source} tool=${finding.tool}${finding.version ? `@${finding.version}` : ''} skill=${finding.skill ?? 'unknown'} ${finding.message}`,
      ),
      ...(autoQuarantineEnabled
        ? [
            `plannedAutoQuarantine: ${plannedAutoQuarantine.join(', ') || '(none)'}`,
            ...(flags.write
              ? [`autoQuarantined: ${autoQuarantined.map((item) => item.skill).join(', ') || '(none)'}`]
              : []),
          ]
        : [`nextCommands:\n${nextCommands.map((command) => `  ${command}`).join('\n') || '  (none)'}`]),
      ...(evidencePaths ? [`evidence: ${evidencePaths.latestPath}`, `snapshot: ${evidencePaths.evidencePath}`] : []),
    ]
    out(payload, flags.json, lines.join('\n'))
    return payload
  }

  return die(`unknown skills governance subcommand: ${String(sub)}`, 2)
}
