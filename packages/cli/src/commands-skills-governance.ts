/**
 * SPEC-30/SPEC-32: `nebis skills pin|unpin|verify|quarantine|unquarantine|ingest`
 * governance commands.
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { EXIT_CODES, die, finish, loadConfig, out, resolvedScope } from './cli-core.js'
import { explainEffectivePolicy, getPresetDefinition } from './policy-presets.js'
import type { RuntimeEvent } from './runtime-evidence.js'
import {
  RUNTIME_EVIDENCE_SCHEMA,
  evaluateRuntimeEvidence,
  parseEvidenceInput,
  readIngestedRuntimeEvidence,
  writeIngestedRuntimeEvidence,
} from './runtime-evidence.js'
import { quarantineSkill, unquarantineSkill } from './skill-quarantine.js'
import { refreshPoliciesAfterQuarantineChange } from './quarantine-policy-sync.js'
import type { PolicyRefreshResult } from './quarantine-policy-sync.js'
import { diagnoseLocalSkills, diagnoseTeamSkills } from './skill-trust.js'
import {
  listSkillLkgSnapshots,
  pinMcpTools,
  pinSkills,
  rollbackSkillToLkg,
  unpinSkill,
  verifyMcpTools,
  verifySkillLock,
} from './skill-lock.js'
import { buildForensicBundle } from './forensics.js'
import { CAPABILITY_DRAFT_SCHEMA, draftSkillCapabilities, writeSkillCapabilityDraft } from './skill-cap-draft.js'
import { appendLedger, layout, listSkills, skillDir } from './store.js'
import { teamForConfig } from './team.js'
import { SKILL_NAME } from './validate.js'
import type { CliFlags } from './types.js'

function lockIssueSummary(result: { issues: Array<{ code: string; skill: string | null }> }): string {
  return result.issues
    .map((issue) => `${issue.code}${issue.skill ? `:${issue.skill}` : ''}`)
    .join(', ') || 'skill-lock-drift'
}

function draftCapLines(entry: {
  skill: string
  manifestPath: string
  capabilities: {
    fs: { read: string[]; write: string[] }
    net: { egress: string[] }
    exec: { mode: string; commands: string[] }
    secrets: { env: string[] }
    mcp: { servers: string[]; tools: string[] }
  }
  rationale: unknown[]
  warnings: string[]
  nextCommand: string
  written?: boolean
  skipped?: boolean
  reason?: string
}, write: boolean): string[] {
  const caps = entry.capabilities
  return [
    `${entry.skill}  ${write
      ? entry.written
        ? 'draft written'
        : entry.skipped
          ? `skipped (${entry.reason ?? 'manifest exists'})`
          : 'draft preview'
      : 'draft preview'}`,
    `  manifest: ${entry.manifestPath}`,
    `  capabilities: fs.read=${caps.fs.read.join(',') || '-'}  fs.write=${caps.fs.write.join(',') || '-'}  net=${caps.net.egress.join(',') || '-'}  exec=${caps.exec.mode}${caps.exec.commands.length ? `(${caps.exec.commands.join(',')})` : ''}  secrets=${caps.secrets.env.join(',') || '-'}  mcp=${caps.mcp.servers.join(',') || '-'}/${caps.mcp.tools.join(',') || '-'}`,
    `  rationale: ${entry.rationale.length} item(s)  warnings: ${entry.warnings.length}`,
    ...entry.warnings.map((warning) => `  warning: ${warning}`),
    `  next: ${entry.nextCommand}`,
  ]
}

function policyRefreshLines(refresh: PolicyRefreshResult, write: boolean): string[] {
  if (!refresh.active) return []
  const targets = refresh.compiledTargets.length > 0 ? refresh.compiledTargets.join(', ') : '(none)'
  const hosts = refresh.hostTargets.length > 0 ? refresh.hostTargets.join(', ') : '(none)'
  return [
    write
      ? `policyRefresh: ${refresh.written ? 'refreshed' : 'not written'}  compiled=${targets}  host=${hosts}`
      : `policyRefresh: plan (dry run — add --write to apply)  compiled=${targets}  host=${hosts}`,
    ...(refresh.files && refresh.files.length > 0
      ? refresh.files.map((file) => `  policy ${file.target}  ${file.path}`)
      : []),
    ...(refresh.hostPolicyWiring
      ? refresh.hostPolicyWiring.targets.map(
          (target) => `  host ${target.target}  ${target.action}  ${target.targetFile}`,
        )
      : []),
    ...(refresh.errors && refresh.errors.length > 0
      ? refresh.errors.map((error) => `  policyRefresh error: ${error}`)
      : []),
  ]
}

export function cmdSkillsGovernance(flags: CliFlags, args: string[], cwd: string): unknown {
  const [sub, ...rest] = args
  const home = os.homedir()
  const scope = resolvedScope(flags, cwd)
  if (flags.dir !== undefined) die(`--dir is not for skills ${sub ?? ''}`.trim(), 2)

  if (sub === 'draft-caps') {
    if (rest.length > 1) die('skills draft-caps takes at most one skill name', 2)
    const local = listSkills(scope, { cwd, home })
    let names: string[]
    if (rest.length === 1) {
      const name = rest[0]
      if (!SKILL_NAME.test(name)) die(`invalid skill name: ${JSON.stringify(name)}`, 2)
      if (!local.includes(name)) die(`no local skill named "${name}" in ${scope} scope`, 3)
      names = [name]
    } else {
      names = local
    }
    const storeRoot = layout(scope, { cwd, home }).root
    let runtimeEvents: RuntimeEvent[] = []
    try {
      const evidence = readIngestedRuntimeEvidence(storeRoot)
      if (Array.isArray(evidence?.events)) runtimeEvents = evidence.events
    } catch {
      runtimeEvents = []
    }
    const writeMode = Boolean(flags.write)
    const results = names.map((name) => {
      const dir = skillDir(scope, name, { cwd, home })
      const draft = draftSkillCapabilities(dir, {
        skillName: name,
        runtimeEvents,
      })
      const writeResult = writeSkillCapabilityDraft(dir, draft, { write: writeMode })
      if (writeMode && writeResult.written) {
        appendLedger(
          scope,
          {
            ts: new Date().toISOString(),
            scope,
            event: 'skill:cap-draft-written',
            skill: name,
            name,
            path: writeResult.path,
            draft: true,
            source: 'heuristic',
            capabilities: draft.capabilities,
            warningCount: draft.warnings.length,
          },
          { cwd, home },
        )
      }
      return {
        ...draft,
        dryRun: !writeMode,
        written: Boolean(writeResult.written),
        skipped: Boolean(writeResult.skipped),
        ...(writeResult.reason ? { reason: writeResult.reason } : {}),
      }
    })
    const header = writeMode
      ? `skills draft-caps written (${scope})`
      : `skills draft-caps plan (dry run — add --write to apply) (${scope})`
    const reminder = writeMode
      ? [
          'review each skill-manifest.json (draft: true) before pinning; existing manifests were not overwritten',
          'next: nebis skills pin --write',
        ]
      : ['next: add --write to create skill-manifest.json for skills that do not have one yet']
    if (rest.length === 1) {
      const single = results[0]
      const lines = [
        header,
        ...draftCapLines(single, writeMode),
        ...reminder,
      ]
      out(single, flags.json, lines.join('\n'))
      return single
    }
    const payload = {
      schema: CAPABILITY_DRAFT_SCHEMA,
      scope,
      dryRun: !writeMode,
      written: results.some((entry) => entry.written),
      skills: results,
      drafts: results,
    }
    const lines = [
      header,
      ...(results.length === 0 ? ['(no local skills in this scope)'] : results.flatMap((entry) => draftCapLines(entry, writeMode))),
      ...reminder,
    ]
    out(payload, flags.json, lines.join('\n'))
    return payload
  }

  if (sub === 'pin') {
    const snapshotArg = typeof flags.file === 'string' ? flags.file.trim() : ''
    if (snapshotArg !== '') {
      if (rest.length > 0) die('skills pin --file takes no positional arguments', 2)
      const resolvedFile = path.resolve(cwd, snapshotArg)
      let snapshotText: string
      try {
        snapshotText = fs.readFileSync(resolvedFile, 'utf8')
      } catch (err: unknown) {
        die(`cannot read MCP tools snapshot ${resolvedFile}: ${err instanceof Error ? err.message : String(err)}`, 2)
      }
      const result = pinMcpTools(scope, snapshotText, { cwd, home, write: Boolean(flags.write) })
      if (!result.ok) {
        const message = result.error ?? 'MCP tool pin failed'
        return finish(result, flags.json, `skills pin refused: ${message}`, {
          code: EXIT_CODES.REFUSED,
          error: message,
        })
      }
      const lines = [
        flags.write
          ? `pinned ${result.pinned.length} MCP tool(s) (${scope})`
          : `MCP tools pin plan (dry run — add --write to apply) (${scope})`,
        `lockfile: ${result.lockPath}`,
        ...result.pinned.map((key) => {
          const entry = result.entries?.[key]
          return `  ${key}  schema=${entry?.schemaDigest ?? ''} description=${entry?.descriptionDigest ?? ''}`
        }),
      ]
      out(result, flags.json, lines.join('\n'))
      return result
    }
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

  if (sub === 'rollback') {
    if (rest.length !== 1) die('skills rollback requires exactly one skill name', 2)
    const name = rest[0]
    if (!SKILL_NAME.test(name)) die(`invalid skill name: ${JSON.stringify(name)}`, 2)
    const reason = typeof flags.reason === 'string' ? flags.reason.trim() : ''
    if (reason === '') die('skills rollback requires --reason <text>', 2)
    const result = rollbackSkillToLkg(scope, name, {
      cwd,
      home,
      reason,
      write: Boolean(flags.write),
    })
    if (!result.ok) {
      const message = result.error ?? 'skill rollback failed'
      return finish(result, flags.json, `skills rollback refused: ${message}`, {
        code: EXIT_CODES.REFUSED,
        error: message,
      })
    }
    const lines = [
      flags.write
        ? `rolled back ${name} to LKG snapshot ${result.targetSnapshot ?? ''} (${scope})`
        : `skills rollback plan (dry run — add --write to apply) (${scope})`,
      `skill: ${name}`,
      `targetSnapshot: ${result.targetSnapshot ?? '(none)'}`,
      `currentPackageDigest: ${result.currentPackageDigest ?? '(missing/invalid)'}`,
      `targetPackageDigest: ${result.targetSnapshotDigest ?? result.packageDigest ?? ''}`,
      `reason: ${result.reason ?? reason}`,
      ...(result.wouldRestore ? ['wouldRestore: true'] : []),
      ...(result.restored ? [`restored: true  packageDigest=${result.packageDigest ?? ''}`] : []),
      ...(result.lockPath ? [`lockfile: ${result.lockPath}`] : []),
    ]
    out(result, flags.json, lines.join('\n'))
    return result
  }

  if (sub === 'forensics') {
    if (rest.length !== 1) die('skills forensics requires exactly one skill name', 2)
    const name = rest[0]
    if (!SKILL_NAME.test(name)) die(`invalid skill name: ${JSON.stringify(name)}`, 2)
    const outArg = typeof flags.out === 'string' ? flags.out.trim() : ''
    const result = buildForensicBundle(scope, name, {
      cwd,
      home,
      ...(outArg !== '' ? { outPath: outArg } : {}),
      write: Boolean(flags.write),
    })
    if (!result.ok) {
      const message = result.error ?? 'forensic bundle export failed'
      return finish(result, flags.json, `skills forensics refused: ${message}`, {
        code: EXIT_CODES.REFUSED,
        error: message,
      })
    }
    const lines = [
      flags.write
        ? `forensic bundle exported for ${name} (${scope})`
        : `skills forensics plan (dry run — add --write to write the zip) (${scope})`,
      `format: ${result.format}`,
      `out: ${result.outPath}`,
      `entries: ${result.entries.length}`,
      ...result.entries.map((entry) => `  ${entry}`),
      ...(result.written
        ? [`written: ${result.outPath} (${result.bytes ?? 0} bytes, sha256=${result.bundleSha256 ?? ''})`]
        : []),
    ]
    out(result, flags.json, lines.join('\n'))
    return result
  }

  if (sub === 'verify') {
    if (rest.length > 0) die('skills verify takes no arguments', 2)
    const config = loadConfig(cwd)
    const preset = typeof config.SECURITY_PRESET === 'string' ? config.SECURITY_PRESET : undefined
    const localResult = verifySkillLock(scope, { cwd, home, preset })
    const snapshotArg = typeof flags.file === 'string' ? flags.file.trim() : ''
    if (snapshotArg === '') {
      const lines = [
        localResult.ok
          ? `skill lock verified (${scope}, preset=${localResult.preset}): ${localResult.verified.length} pinned, ${localResult.lockExists ? 'lockfile present' : 'no lockfile'}`
          : `skill lock verification failed (${scope}, preset=${localResult.preset}): ${lockIssueSummary(localResult)}`,
        `lockfile: ${localResult.lockPath}`,
        ...localResult.verified.map((name) => `  verified  ${name}`),
        ...localResult.drifted.map((name) => `  drifted   ${name}`),
        ...localResult.missing.map((name) => `  missing   ${name}`),
        ...localResult.unpinned.map((name) => `  unpinned  ${name}`),
        ...localResult.issues.map(
          (issue) => `  issue     ${issue.code}${issue.skill ? ` ${issue.skill}` : ''}: ${issue.detail}`,
        ),
      ]
      if (!localResult.ok) {
        return finish(localResult, flags.json, lines.join('\n'), {
          code: EXIT_CODES.REFUSED,
          error: `local skill lock verification failed: ${lockIssueSummary(localResult)}`,
        })
      }
      out(localResult, flags.json, lines.join('\n'))
      return localResult
    }
    const resolvedFile = path.resolve(cwd, snapshotArg)
    let snapshotText: string
    try {
      snapshotText = fs.readFileSync(resolvedFile, 'utf8')
    } catch (err: unknown) {
      die(`cannot read MCP tools snapshot ${resolvedFile}: ${err instanceof Error ? err.message : String(err)}`, 2)
    }
    const mcpResult = verifyMcpTools(scope, snapshotText, { cwd, home, preset })
    const mcpIssuesWithSkill = mcpResult.issues.map((issue) => ({ ...issue, skill: null }))
    const allIssues = [...localResult.issues, ...mcpIssuesWithSkill]
    const ok = localResult.ok && mcpResult.ok
    const combined = {
      ...localResult,
      ok,
      local: localResult,
      mcp: mcpResult,
      mcpOk: mcpResult.ok,
      mcpIssues: mcpResult.issues,
      mcpVerified: mcpResult.verified,
      mcpDrifted: mcpResult.drifted,
      mcpUnpinned: mcpResult.unpinned,
      mcpMissing: mcpResult.missing,
      issues: allIssues,
    }
    const lines = [
      ok
        ? `skill lock verified (${scope}, preset=${localResult.preset}): ${localResult.verified.length} pinned, MCP tools verified ${mcpResult.verified.length}`
        : `skill lock verification failed (${scope}, preset=${localResult.preset}): ${lockIssueSummary({ issues: allIssues })}`,
      `lockfile: ${localResult.lockPath}`,
      ...localResult.verified.map((name) => `  verified  ${name}`),
      ...localResult.drifted.map((name) => `  drifted   ${name}`),
      ...localResult.missing.map((name) => `  missing   ${name}`),
      ...localResult.unpinned.map((name) => `  unpinned  ${name}`),
      ...mcpResult.verified.map((key) => `  mcp verified  ${key}`),
      ...mcpResult.drifted.map((key) => `  mcp drifted   ${key}`),
      ...mcpResult.missing.map((key) => `  mcp missing   ${key}`),
      ...mcpResult.unpinned.map((key) => `  mcp unpinned  ${key}`),
      ...allIssues.map(
        (issue) => `  issue     ${issue.code}${issue.skill ? ` ${issue.skill}` : ''}: ${issue.detail}`,
      ),
    ]
    if (!ok) {
      return finish(combined, flags.json, lines.join('\n'), {
        code: EXIT_CODES.REFUSED,
        error: `skill lock verification failed: ${lockIssueSummary({ issues: allIssues })}`,
      })
    }
    out(combined, flags.json, lines.join('\n'))
    return combined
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
    const policyRefresh = refreshPoliciesAfterQuarantineChange({
      scope,
      cwd,
      home,
      skills: [name],
      trigger: 'quarantine',
      write: Boolean(flags.write),
    })
    const payload = { ...result, policyRefresh }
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
      ...policyRefreshLines(policyRefresh, Boolean(flags.write)),
    ]
    out(payload, flags.json, lines.join('\n'))
    return payload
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
    const policyRefresh = refreshPoliciesAfterQuarantineChange({
      scope,
      cwd,
      home,
      skills: [name],
      trigger: 'unquarantine',
      write: Boolean(flags.write),
    })
    const payload = { ...result, policyRefresh }
    const lines = [
      flags.write
        ? `unquarantined ${name} (${scope})`
        : `skills unquarantine plan (dry run — add --write to apply) (${scope})`,
      `quarantine: ${result.quarantinePath}`,
      `revokedTokens: ${result.revokedTokensPath}`,
      ...(result.previous ? [`previousReason: ${result.previous.reason}`] : []),
      ...policyRefreshLines(policyRefresh, Boolean(flags.write)),
    ]
    out(payload, flags.json, lines.join('\n'))
    return payload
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
          ...(typeof config.REVOCATION_MAX_AGE_HOURS === 'number'
            ? { revocationMaxAgeHours: config.REVOCATION_MAX_AGE_HOURS }
            : {}),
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
    let policyRefresh: PolicyRefreshResult | null = null
    if (autoQuarantineEnabled && violating.length > 0) {
      policyRefresh = refreshPoliciesAfterQuarantineChange({
        scope,
        cwd,
        home,
        skills: violating.map((result) => result.skill),
        trigger: 'ingest-auto-quarantine',
        write: Boolean(flags.write),
      })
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
      unifiedEvents: evaluation.unifiedEvents,
      evidenceChainSummary: evaluation.evidenceChainSummary,
      plannedAutoQuarantine,
      nextCommands,
      autoQuarantined,
      ...(policyRefresh ? { policyRefresh } : {}),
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
      ...(policyRefresh ? policyRefreshLines(policyRefresh, Boolean(flags.write)) : []),
      ...(evidencePaths ? [`evidence: ${evidencePaths.latestPath}`, `snapshot: ${evidencePaths.evidencePath}`] : []),
    ]
    out(payload, flags.json, lines.join('\n'))
    return payload
  }

  return die(`unknown skills governance subcommand: ${String(sub)}`, 2)
}
