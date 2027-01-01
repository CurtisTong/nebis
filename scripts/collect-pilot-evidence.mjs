#!/usr/bin/env node
/**
 * Read-only pilot evidence collector.
 *
 * Runs `nebis remote team validate --dir <dir> --explain --json` and
 * `nebis doctor --skills --json` against a real team repository, removes local
 * paths, and emits a copy-pasteable Markdown row plus a structured JSON summary.
 *
 * The output is always marked `sanitized: true` and `realTeamRequired: true`.
 * It is evidence-gathering assistance, never a fabricated real-team pilot.
 */
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const DEFAULT_CLI = path.join(REPO_ROOT, 'packages', 'cli', 'bin', 'nebis.mjs')

const CLOSURE_REASON_CODES = new Set([
  'dependency-cycle',
  'dependency-node-missing',
  'dependency-node-quarantined',
  'dependency-node-denied',
  'dependency-node-drifted',
])

const GENERIC_PATH_PATTERNS = [
  /[A-Za-z]:\\[^\s"'`]+/g,
  /\/Users\/[^\s"'`]+/g,
  /\/home\/[^\s"'`]+/g,
  /\/root\/[^\s"'`]+/g,
  /\/private\/var\/folders\/[^\s"'`]+/g,
  /\/var\/folders\/[^\s"'`]+/g,
  /\/tmp\/[^\s"'`]+/g,
]

/**
 * Replace configured local roots first, then strip remaining local path shapes.
 * Replacements are `[absolutePath, placeholder]` pairs.
 */
export function sanitizeText(value, replacements = []) {
  let text = String(value ?? '')
  const ordered = replacements
    .filter(([needle]) => typeof needle === 'string' && needle.length > 1)
    .slice()
    .sort((a, b) => b[0].length - a[0].length)
  for (const [needle, placeholder] of ordered) {
    text = text.split(needle).join(placeholder)
  }
  for (const pattern of GENERIC_PATH_PATTERNS) {
    text = text.replace(pattern, '<local-path>')
  }
  return text
}

export function sanitizeDeep(value, replacements = []) {
  if (typeof value === 'string') return sanitizeText(value, replacements)
  if (Array.isArray(value)) return value.map((entry) => sanitizeDeep(entry, replacements))
  if (value && typeof value === 'object') {
    const out = {}
    for (const [key, entry] of Object.entries(value)) {
      out[sanitizeText(key, replacements)] = sanitizeDeep(entry, replacements)
    }
    return out
  }
  return value
}

function reasonCodesOf(skill) {
  return [...new Set((skill?.reasons ?? [])
    .map((reason) => (typeof reason === 'string' ? reason : reason?.code))
    .filter((code) => typeof code === 'string' && code !== ''))]
    .sort()
}

function normalizeDecision(skill) {
  return {
    admission: typeof skill?.admission === 'string' ? skill.admission : 'unknown',
    reasons: reasonCodesOf(skill),
  }
}

/**
 * Compare the decision surface shared by `remote team validate --explain` and
 * `doctor --skills` (`skillTrust`). Any difference is surfaced as drift.
 */
export function computeDrift(validate, doctor) {
  const differences = []
  const validateTrust = validate?.skillTrust ?? null
  const doctorTeam = doctor?.skillTrust?.team ?? null
  const validateHash = typeof validate?.policyHash === 'string' ? validate.policyHash : null
  const doctorHash =
    typeof doctor?.team?.policyHash === 'string'
      ? doctor.team.policyHash
      : typeof doctorTeam?.source?.policyHash === 'string'
        ? doctorTeam.source.policyHash
        : null
  if (validateHash !== doctorHash) {
    differences.push(`policyHash: validate=${JSON.stringify(validateHash)} doctor=${JSON.stringify(doctorHash)}`)
  }

  if (validateTrust && doctorTeam) {
    const validateOk = validateTrust.ok === true
    const doctorOk = doctorTeam.ok === true
    if (validateOk !== doctorOk) {
      differences.push(`team.ok: validate=${validateOk} doctor=${doctorOk}`)
    }
    const validateUsable = validateTrust.source?.usable === true
    const doctorUsable = doctorTeam.source?.usable === true
    if (validateUsable !== doctorUsable) {
      differences.push(`team.usable: validate=${validateUsable} doctor=${doctorUsable}`)
    }
    for (const field of ['total', 'admitted', 'denied', 'excluded', 'unknown']) {
      const left = Number(validateTrust.summary?.[field] ?? 0)
      const right = Number(doctorTeam.summary?.[field] ?? 0)
      if (left !== right) differences.push(`summary.${field}: validate=${left} doctor=${right}`)
    }
    const validateDecisions = new Map(
      (validateTrust.skills ?? [])
        .filter((skill) => typeof skill?.skill === 'string')
        .map((skill) => [skill.skill, normalizeDecision(skill)]),
    )
    const doctorDecisions = new Map(
      (doctorTeam.skills ?? [])
        .filter((skill) => typeof skill?.skill === 'string')
        .map((skill) => [skill.skill, normalizeDecision(skill)]),
    )
    const names = [...new Set([...validateDecisions.keys(), ...doctorDecisions.keys()])].sort()
    for (const name of names) {
      const left = validateDecisions.get(name) ?? null
      const right = doctorDecisions.get(name) ?? null
      if (JSON.stringify(left) !== JSON.stringify(right)) {
        differences.push(`skill.${name}: validate=${JSON.stringify(left)} doctor=${JSON.stringify(right)}`)
      }
    }
  } else if (Boolean(validateTrust) !== Boolean(doctorTeam)) {
    differences.push(
      `skillTrust.team presence: validate=${Boolean(validateTrust)} doctor=${Boolean(doctorTeam)}`,
    )
  }
  return { detected: differences.length > 0, differences }
}

export function summarizeDependencyClosure(doctorTeam) {
  if (!doctorTeam || !Array.isArray(doctorTeam.skills)) {
    return { ok: null, reasonCodes: [], transitiveSkills: [], note: 'team skill trust unavailable' }
  }
  const closureCodes = new Set()
  const transitive = new Set()
  for (const skill of doctorTeam.skills) {
    for (const code of reasonCodesOf(skill)) {
      if (CLOSURE_REASON_CODES.has(code)) closureCodes.add(code)
    }
    const listed = skill?.dependencies?.transitiveSkills
    if (Array.isArray(listed)) {
      for (const name of listed) {
        if (typeof name === 'string' && name !== '') transitive.add(name)
      }
    }
  }
  const reasonCodes = [...closureCodes].sort()
  return {
    ok: reasonCodes.length === 0,
    reasonCodes,
    transitiveSkills: [...transitive].sort(),
  }
}

function escapeMarkdownCell(value) {
  return String(value ?? '')
    .replace(/\r?\n/g, ' ')
    .replace(/\|/g, '\\|')
    .trim()
}

function markdownRow(cells) {
  return `| ${cells.map(escapeMarkdownCell).join(' | ')} |`
}

function parseJsonOutput(result, label, replacements) {
  const raw = String(result.stdout ?? '').trim()
  if (raw !== '') {
    try {
      return JSON.parse(raw)
    } catch {
      /* fall through to the explained error below */
    }
  }
  const detail = sanitizeText(String(result.stderr ?? result.stdout ?? '').trim(), replacements)
  throw new Error(`${label} did not return JSON (exit ${result.status ?? 'null'})${detail ? `: ${detail}` : ''}`)
}

function readGitCommit(dir) {
  try {
    const result = spawnSync('git', ['-C', dir, 'rev-parse', 'HEAD'], {
      encoding: 'utf8',
      timeout: 5000,
    })
    if (result.error || result.status !== 0) return null
    const commit = String(result.stdout ?? '').trim()
    return /^[0-9a-f]{7,64}$/i.test(commit) ? commit : null
  } catch {
    return null
  }
}

function directoryExists(dir) {
  try {
    return fs.statSync(dir).isDirectory()
  } catch {
    return false
  }
}

function buildChildEnv(baseEnv, teamDir, tempHome, tempRoot) {
  const childEnv = { ...baseEnv }
  for (const key of [
    'NEBIS_TEAM_DIR',
    'NEBIS_REMOTE_DIR',
    'NEBIS_REMOTE_PROVIDER',
    'NEBIS_TRUSTED_POLICY_HASH',
    'DSH_PROFILE_DIR',
  ]) {
    delete childEnv[key]
  }
  childEnv.HOME = tempHome
  childEnv.USERPROFILE = tempHome
  childEnv.NEBIS_TEAM_DIR = teamDir
  childEnv.NEBIS_LANG = 'en'
  childEnv.NO_COLOR = '1'
  childEnv.TERM = 'dumb'
  childEnv.TMPDIR = tempRoot
  childEnv.TEMP = tempRoot
  childEnv.TMP = tempRoot
  return childEnv
}

export function collectPilotEvidence({
  teamDir,
  projectDir = null,
  teamAlias = null,
  cliBin = DEFAULT_CLI,
  env = process.env,
  timeout = 30000,
  collectedAt = new Date().toISOString(),
} = {}) {
  if (!teamDir) throw new Error('--team-dir is required')
  const resolvedTeam = path.resolve(teamDir)
  if (!directoryExists(resolvedTeam)) throw new Error(`team directory does not exist: ${resolvedTeam}`)
  const resolvedProject = projectDir ? path.resolve(projectDir) : null
  if (resolvedProject && !directoryExists(resolvedProject)) {
    throw new Error(`project directory does not exist: ${resolvedProject}`)
  }

  const workRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'nebis-pilot-evidence-'))
  const tempHome = path.join(workRoot, 'home')
  const tempProject = path.join(workRoot, 'project')
  const collectionTime = collectedAt ?? new Date().toISOString()
  try {
    fs.mkdirSync(tempHome, { recursive: true })
    fs.mkdirSync(path.join(tempProject, '.git'), { recursive: true })
    const cwd = resolvedProject ?? tempProject
    const childEnv = buildChildEnv(env, resolvedTeam, tempHome, workRoot)
    const replacements = [
      [resolvedTeam, '<team-dir>'],
      [fs.realpathSync(resolvedTeam), '<team-dir>'],
      ...(resolvedProject
        ? [
            [resolvedProject, '<project-dir>'],
            [fs.realpathSync(resolvedProject), '<project-dir>'],
          ]
        : []),
      [tempHome, '<home>'],
      [workRoot, '<tmp-dir>'],
      [os.homedir(), '<home>'],
      [REPO_ROOT, '<nebis-repo>'],
    ].filter(([needle], index, all) =>
      typeof needle === 'string' && needle.length > 1 && all.findIndex(([other]) => other === needle) === index)

    const validateResult = spawnSync(
      process.execPath,
      [cliBin, 'remote', 'team', 'validate', '--dir', resolvedTeam, '--explain', '--json'],
      { cwd, env: childEnv, encoding: 'utf8', timeout },
    )
    if (validateResult.error) throw validateResult.error
    const validate = parseJsonOutput(validateResult, 'remote team validate', replacements)

    const doctorResult = spawnSync(
      process.execPath,
      [cliBin, 'doctor', '--skills', '--json'],
      { cwd, env: childEnv, encoding: 'utf8', timeout },
    )
    if (doctorResult.error) throw doctorResult.error
    const doctor = parseJsonOutput(doctorResult, 'doctor --skills', replacements)

    const validateStatus = typeof validateResult.status === 'number' ? validateResult.status : 1
    const doctorStatus = typeof doctorResult.status === 'number' ? doctorResult.status : 1
    const validateTrust = validate?.skillTrust ?? null
    const doctorTeam = doctor?.skillTrust?.team ?? null
    const doctorTrust = doctor?.skillTrust ?? null
    const gitCommit = readGitCommit(resolvedTeam)

    const policyHash =
      (typeof validate?.policyHash === 'string' && validate.policyHash !== '' ? validate.policyHash : null) ??
      (typeof doctor?.team?.policyHash === 'string' && doctor.team.policyHash !== '' ? doctor.team.policyHash : null) ??
      (typeof doctorTeam?.source?.policyHash === 'string' && doctorTeam.source.policyHash !== ''
        ? doctorTeam.source.policyHash
        : null)
    const preset =
      (typeof validate?.policyExplanation?.preset === 'string' && validate.policyExplanation.preset !== ''
        ? validate.policyExplanation.preset
        : null) ?? 'unknown'
    const enforcementTier =
      typeof doctorTrust?.enforcementTier === 'string' ? doctorTrust.enforcementTier : 'unknown'
    const effective = validate?.policyExplanation?.effective ?? null
    const policyFields = effective
      ? [
          ['requireSignature', effective.requireSignature],
          ['requirePackageDigest', effective.requirePackageDigest],
          ['requireDigest', effective.requireDigest],
          ['staticFindings', effective.staticFindings],
          ['dependencyLock', effective.dependencyLock],
          ['capabilityDefault', effective.capabilityDefault],
          ['runtimeViolationAction', effective.runtimeViolationAction],
          ['skillVerification', effective.skillVerification],
        ]
          .filter(([, value]) => value !== undefined)
          .map(([key, value]) => `${key}=${String(value)}`)
      : []

    const validateErrors = Array.isArray(validate?.errors) ? validate.errors : []
    const validateWarnings = Array.isArray(validate?.warnings) ? validate.warnings : []
    const reasonCodeSet = new Set(
      validateErrors
        .map((entry) => String(entry?.code ?? ''))
        .filter(Boolean),
    )
    if (validate?.ok === false) {
      for (const skill of [...(validateTrust?.skills ?? []), ...(doctorTeam?.skills ?? [])]) {
        if (typeof skill?.admission === 'string' && skill.admission !== 'admitted') {
          for (const code of reasonCodesOf(skill)) reasonCodeSet.add(code)
        }
      }
    }
    if (doctorTeam?.ok === false) {
      for (const skill of doctorTeam.skills ?? []) {
        if (typeof skill?.admission === 'string' && skill.admission !== 'admitted') {
          for (const code of reasonCodesOf(skill)) reasonCodeSet.add(code)
        }
      }
    }
    const reasonCodes = [...reasonCodeSet].sort()
    const warningCodes = [...new Set(validateWarnings.map((entry) => String(entry?.code ?? '')).filter(Boolean))].sort()
    const refusalTriggered =
      validateStatus !== 0 ||
      doctorStatus !== 0 ||
      validate?.ok === false ||
      doctorTrust?.ok === false ||
      doctorTeam?.ok === false
    const refusalExitCode = validateStatus !== 0 ? validateStatus : doctorStatus !== 0 ? doctorStatus : 0

    const drift = computeDrift(validate, doctor)
    const dependencyClosure = summarizeDependencyClosure(doctorTeam)

    const alias = sanitizeText(String(teamAlias ?? '').trim() || 'team-alias', replacements)
    const commitCell = gitCommit ?? '<commit-required>'
    const refusalCommand = validateStatus !== 0 || validate?.ok === false
      ? '`nebis remote team validate --dir . --explain --json`'
      : doctorStatus !== 0 || doctorTeam?.ok === false
        ? '`nebis doctor --skills --json`'
        : '未触发拒绝（需真实不合规提交或导出拒绝记录）'
    const refusalCell = refusalTriggered
      ? `${refusalExitCode} / 采集于 ${collectionTime} / ${reasonCodes.join(', ') || '—'}`
      : `0 / 采集于 ${collectionTime} / —`
    const closureCell = dependencyClosure.ok === null
      ? '未知（团队技能诊断不可用）'
      : dependencyClosure.ok
        ? `通过（传递依赖：${dependencyClosure.transitiveSkills.join(', ') || '无'}）`
        : `阻断：${dependencyClosure.reasonCodes.join(', ')}`
    const driftCell = drift.detected
      ? `检测到漂移：${drift.differences.join('; ')}`
      : '无（validate 与 doctor --skills 结论一致）'

    const row = markdownRow([
      alias,
      `${alias}@${commitCell}`,
      policyFields.join('; ') || '<未提供>',
      preset,
      closureCell,
      policyHash ?? '<missing>',
      refusalCommand,
      refusalCell,
      '待运行 `nebis report --skill-admissions --provenance --json` 生成 `nebis-admission-provenance/v1`（本采集器不伪造）',
      '待补充 CI 日志 / artifact（如 `admission-provenance.json`） / ledger 脱敏片段（sanitized: true; realTeamRequired: true）',
      driftCell,
      '待人工核对 / 待填写',
    ])

    const teamSummary = doctorTeam?.summary ?? null
    const summary = {
      format: 'nebis-pilot-evidence/v1',
      formatVersion: 1,
      sanitized: true,
      realTeamRequired: true,
      teamAlias: alias,
      collectedAt: collectionTime,
      repoCommit: gitCommit,
      policyHash,
      preset,
      enforcementTier,
      policyFields,
      dependencyClosure,
      refusal: {
        triggered: refusalTriggered,
        exitCode: refusalExitCode,
        reasonCodes,
        warningCodes,
      },
      refusalExitCode,
      reasonCodes,
      drift,
      driftCheck: drift,
      validate: {
        exitCode: validateStatus,
        ok: validate?.ok === true,
        policyHash: validate?.policyHash ?? null,
        preset: validate?.policyExplanation?.preset ?? null,
        errorCount: validateErrors.length,
        errors: validateErrors.map((entry) => ({
          code: typeof entry?.code === 'string' ? entry.code : 'unknown',
          file: typeof entry?.file === 'string' ? entry.file : null,
        })),
        warnings: validateWarnings.length,
        warningCodes,
        summary: validateTrust?.summary ?? null,
      },
      doctor: {
        exitCode: doctorStatus,
        ok: doctorTrust?.ok === true,
        teamOk: doctorTeam?.ok ?? null,
        enforcementTier,
        policyHash:
          (typeof doctor?.team?.policyHash === 'string' && doctor.team.policyHash !== ''
            ? doctor.team.policyHash
            : doctorTeam?.source?.policyHash ?? null),
        teamSummary,
      },
      provenance: {
        format: 'nebis-admission-provenance/v1',
        command: 'nebis report --skill-admissions --provenance --json',
        included: false,
        note: 'The read-only collector does not execute admission or fabricate provenance; run the command in an initialized project store and attach the sanitized artifact.',
      },
      evidenceBoundary:
        'Sanitized evidence draft for a real team repository. Offline checks do not prove runtime permission conformance or skill safety, and this output is not a real team adoption record until a human verifies a real repo/commit, refusal artifact and reviewer/date.',
      markdownRow: row,
    }
    return sanitizeDeep(summary, replacements)
  } finally {
    fs.rmSync(workRoot, { recursive: true, force: true })
  }
}

export function parseArgs(argv) {
  const options = { json: false, help: false, teamDir: null, projectDir: null, teamAlias: null }
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === '--json') {
      options.json = true
      continue
    }
    if (arg === '--help' || arg === '-h') {
      options.help = true
      continue
    }
    const paired = /^--(team-dir|project-dir|team-alias)(?:=(.*))?$/.exec(arg)
    if (paired) {
      const key = paired[1]
      let value = paired[2]
      if (value === undefined) {
        value = argv[index + 1]
        if (value === undefined || value.startsWith('--')) throw new Error(`--${key} requires a value`)
        index += 1
      }
      if (value === '') throw new Error(`--${key} requires a value`)
      if (key === 'team-dir') options.teamDir = value
      else if (key === 'project-dir') options.projectDir = value
      else options.teamAlias = value
      continue
    }
    throw new Error(`unknown argument: ${arg}`)
  }
  return options
}

function usage() {
  return [
    'Usage: node scripts/collect-pilot-evidence.mjs --team-dir <dir> [--project-dir <dir>] [--team-alias <label>] [--json]',
    '',
    'Read-only sanitized pilot evidence collector (runs remote team validate --explain and doctor --skills).',
    'Output is marked sanitized: true and realTeamRequired: true; it never fabricates a real team pilot.',
  ].join('\n')
}

function main(argv = process.argv.slice(2)) {
  let options
  try {
    options = parseArgs(argv)
  } catch (err) {
    process.stderr.write(`collect-pilot-evidence: ${err instanceof Error ? err.message : String(err)}\n\n${usage()}\n`)
    process.exitCode = 2
    return
  }
  if (options.help) {
    process.stdout.write(`${usage()}\n`)
    return
  }
  if (!options.teamDir) {
    process.stderr.write(`collect-pilot-evidence: --team-dir is required\n\n${usage()}\n`)
    process.exitCode = 2
    return
  }
  try {
    const summary = collectPilotEvidence({
      teamDir: options.teamDir,
      projectDir: options.projectDir,
      teamAlias: options.teamAlias,
    })
    if (options.json) process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`)
    else process.stdout.write(`${summary.markdownRow}\n`)
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    process.stderr.write(`collect-pilot-evidence: ${sanitizeText(message)}\n`)
    process.exitCode = 1
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main()
}
