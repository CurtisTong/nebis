import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { conflictMarker, oneLine } from './text.js'
import { sha256 } from './util.js'
import { ValidationError, assertSkillFrontmatter, assertSkillName } from './validate.js'
import { computeSkillPackage } from './skill-package.js'
import {
  TeamPolicyError,
  applyTeamPolicy,
  canonicalTeamPolicy,
  mergeStrictTeamPolicy,
  normalizePolicy,
  replayPolicyHash,
  teamPolicyHash,
  type CanonicalTeamPolicy,
} from './team-policy.js'
import { canonicalReleaseDigest, verifyTeamNodeSignature } from './team-signature.js'

export {
  TeamPolicyError,
  applyTeamPolicy,
  canonicalTeamPolicy,
  detectPolicyConflicts,
  mergeStrictTeamPolicy,
  replayPolicyHash,
  teamPolicyHash,
} from './team-policy.js'
export { canonicalReleaseDigest, verifyTeamNodeSignature } from './team-signature.js'
export type { CanonicalTeamPolicy, TeamStateInput } from './team-policy.js'

/** One manifest or skill problem, named by kind, file and human detail. */
export interface TeamProblem {
  kind: string
  file: string
  detail: string
}

/** Per-skill governance recorded in the manifest. */
export interface TeamSkillGovernance {
  status: string
  mandatory: boolean
  kind: string
  sha256: string | null
  packageDigest?: string | null
  version?: string | null
  reason: string | null
  since: string | null
  revokedAt?: string | null
}

/** A validated skill offered by a team source. */
export interface TeamSkill {
  name: string
  file: string
  dir: string
  sourceRoot: string
  text: string
  hash: string
  expectedHash: string | null
  packageDigest: string | null
  expectedPackageDigest: string | null
  packageCoverage: 'package' | 'skill-md-only'
  packageFiles: number
  bytes: number
  status: string
  mandatory: boolean
  kind: string
  version?: string | null
  reason: string | null
  inheritedFrom?: string
  [key: string]: unknown
}

/** The normalised manifest fields the kernel reads. */
export interface TeamManifestData {
  schema: number
  id: string
  name: string
  version: string | null
  publishedAt: string | null
  provider: string | null
  description: string | null
  extends: string[]
  governed: Record<string, TeamSkillGovernance>
  tombstones: TeamRevoked[]
  revokedVersions: TeamRevoked[]
  policy: CanonicalTeamPolicy
  [key: string]: unknown
}

export interface ReadManifestResult {
  file: string
  manifest: TeamManifestData | null
  problems: TeamProblem[]
}

export interface TeamRevoked {
  name: string
  reason: string | null
  since: string | null
  revokedAt?: string | null
  version?: string | null
  sha256?: string | null
  packageDigest?: string | null
  status?: 'revoked' | 'tombstone'
  sourceTeamId?: string | null
  inherited?: boolean
  [key: string]: unknown
}

/** A target artifact a revocation can apply to (name plus optional version/digests). */
export interface RevocationTarget {
  name?: string | null
  version?: string | null
  sha256?: string | null
  packageDigest?: string | null
}

/** A revocation that carries no version/digest applies to the whole skill name. */
export function isNameLevelRevocation(entry: TeamRevoked | null | undefined): boolean {
  if (!entry) return false
  if (entry.status === 'tombstone') return false
  return !entry.version && !entry.sha256 && !entry.packageDigest
}

/** The effective timestamp of a revocation entry, or null when missing/invalid. */
export function revocationTimeOf(entry: Partial<TeamRevoked> | null | undefined): string | null {
  if (!entry) return null
  for (const value of [entry.revokedAt, entry.since]) {
    if (typeof value === 'string' && value.trim() !== '') {
      const trimmed = value.trim()
      if (Number.isFinite(Date.parse(trimmed))) return trimmed
    }
  }
  return null
}

/** Latest revocation timestamp across entries, or null when none carries a time. */
export function revocationUpdatedAt(entries: readonly TeamRevoked[] | null | undefined): string | null {
  let latest: string | null = null
  let latestMs = -Infinity
  for (const entry of entries ?? []) {
    const time = revocationTimeOf(entry)
    if (!time) continue
    const ms = Date.parse(time)
    if (ms > latestMs) {
      latestMs = ms
      latest = time
    }
  }
  return latest
}

/**
 * Does a revocation entry apply to a concrete artifact? Name-level current
 * revocations apply to the whole name; versioned tombstones only apply when the
 * version, sha256 or package digest matches.
 */
export function revocationMatches(entry: TeamRevoked | null | undefined, target: RevocationTarget | null | undefined): boolean {
  if (!entry || !target || !target.name || entry.name !== target.name) return false
  if (isNameLevelRevocation(entry)) return true
  if (typeof entry.packageDigest === 'string' && entry.packageDigest && typeof target.packageDigest === 'string' && target.packageDigest === entry.packageDigest) return true
  if (typeof entry.sha256 === 'string' && entry.sha256 && typeof target.sha256 === 'string' && target.sha256 === entry.sha256) return true
  if (typeof entry.version === 'string' && entry.version && typeof target.version === 'string' && target.version === entry.version) return true
  return false
}

/** The first matching revocation entry, preferring name-level entries. */
export function findRevocation(entries: readonly TeamRevoked[] | null | undefined, target: RevocationTarget | null | undefined): TeamRevoked | null {
  if (!target?.name) return null
  let fallback: TeamRevoked | null = null
  for (const entry of entries ?? []) {
    if (!revocationMatches(entry, target)) continue
    if (isNameLevelRevocation(entry)) return entry
    if (!fallback) fallback = entry
  }
  return fallback
}

function revocationKey(entry: TeamRevoked): string {
  return [entry.name, entry.version ?? '', entry.sha256 ?? '', entry.packageDigest ?? '', entry.status ?? 'revoked'].join('|')
}

function normalizeTombstoneEntry(name: string | null, value: unknown): TeamRevoked | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const raw = value as Record<string, unknown>
  const skill = typeof raw.name === 'string' && raw.name.trim() !== '' ? raw.name.trim() : name
  if (!skill) return null
  const pickString = (key: string): string | null => (typeof raw[key] === 'string' && (raw[key] as string).trim() !== '' ? (raw[key] as string) : null)
  const entry: TeamRevoked = {
    name: skill,
    reason: pickString('reason'),
    since: pickString('since'),
    revokedAt: pickString('revokedAt') ?? pickString('since'),
    version: pickString('version'),
    sha256: pickString('sha256'),
    packageDigest: pickString('packageDigest'),
    status: 'tombstone',
    sourceTeamId: pickString('sourceTeamId'),
  }
  return entry
}

function parseTombstones(value: unknown): TeamRevoked[] {
  const out: TeamRevoked[] = []
  if (Array.isArray(value)) {
    for (const item of value) {
      const entry = normalizeTombstoneEntry(null, item)
      if (entry) out.push(entry)
    }
  } else if (value && typeof value === 'object') {
    for (const [name, item] of Object.entries(value as Record<string, unknown>)) {
      if (Array.isArray(item)) {
        for (const part of item) {
          const entry = normalizeTombstoneEntry(name, part)
          if (entry) out.push(entry)
        }
      } else {
        const entry = normalizeTombstoneEntry(name, item)
        if (entry) out.push(entry)
      }
    }
  }
  const seen = new Set<string>()
  return out.filter((entry) => {
    const key = revocationKey(entry)
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })
}

/** Revocations implied by a normalized manifest: current revoked entries + tombstones. */
export function manifestRevocations(manifest: TeamManifestData | null | undefined, sourceTeamId?: string | null): TeamRevoked[] {
  if (!manifest) return []
  const own: TeamRevoked[] = Object.entries(manifest.governed ?? {})
    .filter(([, state]) => state.status === 'revoked')
    .map(([name, state]) => ({
      name,
      reason: state.reason,
      since: state.since ?? null,
      revokedAt: state.revokedAt ?? state.since ?? null,
      version: state.version ?? null,
      sha256: state.sha256 ?? null,
      packageDigest: state.packageDigest ?? null,
      status: 'revoked' as const,
      sourceTeamId: sourceTeamId ?? manifest.id ?? null,
    }))
  const tombstones = [...(manifest.tombstones ?? []), ...(manifest.revokedVersions ?? [])].map((entry) => ({
    ...entry,
    status: 'tombstone' as const,
    sourceTeamId: entry.sourceTeamId ?? sourceTeamId ?? manifest.id ?? null,
  }))
  const seen = new Set<string>()
  return [...own, ...tombstones].filter((entry) => {
    const key = revocationKey(entry)
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })
}

export interface TeamBlocked {
  name: string
  kind: string
  reason: string
}

export interface TeamNode {
  usable: boolean
  manifest: TeamManifestData | null
  skills: TeamSkill[]
  problems: TeamProblem[]
  revoked: TeamRevoked[]
  blocked: TeamBlocked[]
  effectivePolicy: CanonicalTeamPolicy | null
  chain: string[]
  roots?: string[]
}

/** The team state `resolveTeamMode` returns and `applyTeamPolicy` attaches. */
export interface TeamState {
  teamMode: boolean
  valid: boolean
  root: string | null
  manifest: TeamManifestData | null
  policy: CanonicalTeamPolicy | null
  effectivePolicy: CanonicalTeamPolicy | null
  policyHash: string | null
  replayPolicyHash?: string
  problems: TeamProblem[]
  source: string | null
  team: LoadedTeam | null
  [key: string]: unknown
}

/** The team knowledge level as `loadTeam` and `teamForConfig` return it. */
export interface LoadedTeam {
  configured: boolean
  usable: boolean
  root: string | null
  roots: string[]
  manifest: TeamManifestData | null
  policy?: CanonicalTeamPolicy | null
  policyHash?: string
  skills: TeamSkill[]
  problems: TeamProblem[]
  revoked: TeamRevoked[]
  blocked: TeamBlocked[]
  deprecated: Array<{ name: string; reason: string | null }>
  mandatory: string[]
  policies: string[]
  chain: string[]
  [key: string]: unknown
}

export interface TeamRootOptions {
  cwd?: string
  home?: string
  env?: NodeJS.ProcessEnv
  config?: Record<string, unknown>
}

export interface LoadTeamNodeOptions {
  home?: string
  env?: NodeJS.ProcessEnv
  visited?: Set<string>
  depth?: number
}

export interface TeamConfigOptions {
  cwd?: string
  home?: string
  env?: NodeJS.ProcessEnv
}

export interface CreatePolicySnapshotOptions extends TeamRootOptions {
  strict?: boolean
}

export interface PolicySnapshot {
  schema: string
  teamMode: boolean
  valid: boolean
  team: { id: string; name: string; version: string | null } | null
  policy: CanonicalTeamPolicy | null
  effectivePolicy: CanonicalTeamPolicy | null
  policyHash: string | null
  replayPolicyHash: string | null
  problems: TeamProblem[]
  loadedAt: string
}

/**
 * The external knowledge source: a directory a team already publishes.
 *
 * Nebis implements two knowledge levels itself — project (`.nebis/`) and
 * personal (`~/.nebis/`). Anything wider (a team, an organisation) is *not*
 * built in: publishing, approval and release state are a registry's job, not a
 * file store's. What the kernel reserves is the boundary: a directory that
 * follows this contract is read as a knowledge level, in between the two it
 * owns, and the kernel never writes to it.
 *
 * The contract is a directory:
 *
 *   <team dir>/
 *     nebis-team.json          <- the manifest that marks it as a source
 *     skills/<name>/SKILL.md   <- same shape as a store's skills/
 *
 * The manifest is required. Without it any directory with a `skills/` folder
 * would qualify, and "point TEAM_DIR at this random checkout" would silently
 * promote someone's scratch work to team knowledge.
 */

export const TEAM_MANIFEST = 'nebis-team.json'
/** What a provider may say about one of its skills. */
const SKILL_STATUS = new Set(['published', 'deprecated', 'revoked'])
export const TEAM_SCHEMA = 1

/** Same ceiling as a store skill body: a team cannot ship what a store refuses. */
const MAX_SKILL_BYTES = 256 * 1024

/**
 * Where the team source lives, or null when none is configured.
 *
 * `NEBIS_TEAM_DIR` wins over `TEAM_DIR` so a machine can point a single run at a
 * different checkout without editing config. `~/` is expanded; a relative path
 * resolves against the working directory, the same as every other path the
 * kernel takes from config.
 */
export function teamRoot({
  cwd = process.cwd(),
  home = os.homedir(),
  env = process.env,
  config = {},
}: TeamRootOptions = {}): string | null {
  const configured =
    typeof env.NEBIS_TEAM_DIR === 'string' && env.NEBIS_TEAM_DIR.trim() !== ''
      ? env.NEBIS_TEAM_DIR
      : config.TEAM_DIR
  if (typeof configured === 'string' && configured.trim() !== '') {
    return resolveConfiguredPath(configured, cwd, home)
  }
  // The directory provider can share the repository root with the manifest;
  // the old `NEBIS_REMOTE_DIR=<repo>/assets` layout is recognised by looking
  // one level up. An ordinary directory without a manifest is not a team source.
  if (typeof env.NEBIS_REMOTE_DIR === 'string' && env.NEBIS_REMOTE_DIR.trim() !== '') {
    return remoteTeamRoot(env.NEBIS_REMOTE_DIR, cwd, home)
  }
  return null
}

function resolveConfiguredPath(value: string, cwd: string, home: string): string {
  const expanded = value.startsWith('~/') ? path.join(home, value.slice(2)) : value
  return path.resolve(cwd, expanded)
}

function hasManifest(dir: string): boolean {
  try {
    return fs.statSync(path.join(dir, TEAM_MANIFEST)).isFile()
  } catch {
    return false
  }
}

function remoteTeamRoot(value: string, cwd: string, home: string): string | null {
  const dir = resolveConfiguredPath(value, cwd, home)
  if (hasManifest(dir)) return dir
  if (path.basename(dir) === 'assets') {
    const parent = path.dirname(dir)
    if (hasManifest(parent)) return parent
  }
  return null
}

function isDirectory(p: string): boolean {
  try {
    return fs.statSync(p).isDirectory()
  } catch {
    return false
  }
}

function problem(kind: string, file: string, detail: string): TeamProblem {
  return { kind, file, detail }
}

/** The manifest fields the kernel reads; anything else is the provider's. */
export function readManifest(root: string): ReadManifestResult {
  const file = path.join(root, TEAM_MANIFEST)
  let text: string
  try {
    text = fs.readFileSync(file, 'utf8')
  } catch (err) {
    const error = err as NodeJS.ErrnoException
    return {
      file,
      manifest: null,
      problems: [
        problem(
          error.code === 'ENOENT' ? 'manifest-missing' : 'manifest-unreadable',
          file,
          error.code === 'ENOENT'
            ? `the team source has no ${TEAM_MANIFEST}; a directory without one is not a team source`
            : `the team manifest cannot be read (${error.code ?? error.message})`,
        ),
      ],
    }
  }
  let parsed: Record<string, unknown>
  try {
    parsed = JSON.parse(text)
  } catch (err) {
    return { file, manifest: null, problems: [problem('manifest-invalid', file, `the team manifest is not valid JSON (${(err as Error).message})`)] }
  }
  const problems: TeamProblem[] = []
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    problems.push(problem('manifest-invalid', file, 'the team manifest is not a JSON object'))
    return { file, manifest: null, problems }
  }
  if (parsed.schema !== TEAM_SCHEMA) {
    problems.push(
      problem(
        'manifest-schema',
        file,
        `the team manifest schema is ${JSON.stringify(parsed.schema)}, and this kernel reads ${TEAM_SCHEMA}`,
      ),
    )
  }
  for (const key of ['id', 'name']) {
    if (typeof parsed[key] !== 'string' || parsed[key].trim() === '') {
      problems.push(problem('manifest-field', file, `the team manifest needs a non-empty "${key}"`))
    }
  }
  // Per-skill governance. This is the only place the kernel honours a provider's
  // decision: `revoked` means "do not load this any more", `deprecated` means
  // "still valid, but there is a better one". Anything wider (approval trails,
  // release channels, per-project assignment) stays in the registry that
  // produces the directory.
  const governed: Record<string, TeamSkillGovernance> = {}
  if (parsed.skills !== undefined) {
    if (!parsed.skills || typeof parsed.skills !== 'object' || Array.isArray(parsed.skills)) {
      problems.push(problem('manifest-field', file, 'the team manifest "skills" must be an object'))
    } else {
      for (const [name, value] of Object.entries(parsed.skills)) {
        const entry = value && typeof value === 'object' ? (value as Record<string, unknown>) : null
        const status = entry ? entry.status ?? 'published' : value
        if (!SKILL_STATUS.has(status as string)) {
          problems.push(
            problem(
              'manifest-status',
              file,
              `skills.${oneLine(name)} has status ${JSON.stringify(status)}; expected published, deprecated or revoked`,
            ),
          )
          continue
        }
        if (entry && entry.mandatory !== undefined && typeof entry.mandatory !== 'boolean') {
          problems.push(
            problem(
              'manifest-field',
              file,
              `skills.${oneLine(name)}.mandatory must be true or false`,
            ),
          )
          continue
        }
        if (
          entry &&
          entry.kind !== undefined &&
          !['policy', 'knowledge'].includes(entry.kind as string)
        ) {
          problems.push(
            problem(
              'manifest-field',
              file,
              `skills.${oneLine(name)}.kind must be "policy" or "knowledge"`,
            ),
          )
          continue
        }
        let expectedSha256: string | null = null
        let packageDigest: string | null = null
        if (entry) {
          let fromSha256: string | null = null
          let fromDigest: string | null = null
          if (entry.packageDigest !== undefined) {
            if (typeof entry.packageDigest !== 'string' || !/^sha256:[a-f0-9]{64}$/.test(entry.packageDigest)) {
              problems.push(
                problem(
                  'manifest-field',
                  file,
                  `skills.${oneLine(name)}.packageDigest must match sha256:<64 lowercase hex>`,
                ),
              )
              continue
            }
            packageDigest = entry.packageDigest
          }
          if (entry.sha256 !== undefined) {
            if (typeof entry.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(entry.sha256)) {
              problems.push(
                problem(
                  'manifest-field',
                  file,
                  `skills.${oneLine(name)}.sha256 must be 64 lowercase hex characters`,
                ),
              )
              continue
            }
            fromSha256 = entry.sha256
          }
          if (entry.digest !== undefined) {
            if (typeof entry.digest !== 'string' || !/^sha256:[a-f0-9]{64}$/.test(entry.digest)) {
              problems.push(
                problem(
                  'manifest-field',
                  file,
                  `skills.${oneLine(name)}.digest must match sha256:<64 lowercase hex>`,
                ),
              )
              continue
            }
            fromDigest = entry.digest.slice('sha256:'.length)
          }
          if (fromSha256 && fromDigest && fromSha256 !== fromDigest) {
            problems.push(
              problem(
                'manifest-field',
                file,
                `skills.${oneLine(name)}.sha256 and digest do not match`,
              ),
            )
            continue
          }
          expectedSha256 = fromSha256 ?? fromDigest
        }
        const mandatory = Boolean(entry && entry.mandatory === true)
        const kind =
          entry && typeof entry.kind === 'string'
            ? entry.kind
            : mandatory
              ? 'policy'
              : 'knowledge'
        governed[name] = {
          status: status as string,
          mandatory,
          kind,
          sha256: expectedSha256,
          packageDigest,
          version: entry && typeof entry.version === 'string' ? entry.version : null,
          reason: entry && typeof entry.reason === 'string' ? oneLine(entry.reason, 200) : null,
          since: entry && typeof entry.since === 'string' ? entry.since : null,
          revokedAt: entry && typeof entry.revokedAt === 'string' ? entry.revokedAt : null,
        }
      }
    }
  }
  const normalizedPolicy = normalizePolicy(parsed.policy, file)
  problems.push(...normalizedPolicy.problems)
  const extendsList: string[] = []
  if (parsed.extends !== undefined) {
    if (!Array.isArray(parsed.extends) || parsed.extends.length > 4) {
      problems.push(problem('manifest-field', file, 'the team manifest "extends" must be an array of at most 4 paths'))
    } else {
      for (const entry of parsed.extends) {
        if (typeof entry !== 'string' || entry.trim() === '' || entry.includes('\0')) {
          problems.push(problem('manifest-field', file, 'the team manifest "extends" entries must be non-empty paths'))
          break
        }
        extendsList.push(entry.trim())
      }
    }
  }
  if (problems.length > 0) return { file, manifest: null, problems }
  const tombstones = [
    ...parseTombstones(parsed.tombstones),
    ...parseTombstones(parsed.revokedVersions),
  ].filter((entry, index, all) => all.findIndex((other) => revocationKey(other) === revocationKey(entry)) === index)
  return {
    file,
    manifest: {
      schema: parsed.schema as number,
      id: parsed.id as string,
      name: parsed.name as string,
      version: typeof parsed.version === 'string' ? parsed.version : null,
      publishedAt: typeof parsed.publishedAt === 'string' ? parsed.publishedAt : null,
      provider: typeof parsed.provider === 'string' ? parsed.provider : null,
      description: typeof parsed.description === 'string' ? parsed.description : null,
      extends: extendsList,
      governed,
      tombstones,
      revokedVersions: tombstones,
      policy: normalizedPolicy.policy as CanonicalTeamPolicy,
    },
    problems,
  }
}

/**
 * Unified team-mode detection.
 *
 * Explicit team sources (`NEBIS_TEAM_DIR`, `config.TEAM_DIR`) that are missing
 * or malformed stay `teamMode: true, valid: false` so downstream gates fail
 * closed instead of silently falling back to local config. An ordinary
 * `NEBIS_REMOTE_DIR` without a manifest is not a team source at all.
 */
export function resolveTeamMode({
  cwd = process.cwd(),
  home = os.homedir(),
  env = process.env,
  config = {},
}: TeamRootOptions = {}): TeamState {
  const explicit =
    typeof env.NEBIS_TEAM_DIR === 'string' && env.NEBIS_TEAM_DIR.trim() !== ''
      ? { source: 'env', value: env.NEBIS_TEAM_DIR }
      : typeof config.TEAM_DIR === 'string' && config.TEAM_DIR.trim() !== ''
        ? { source: 'config', value: config.TEAM_DIR }
        : null
  let root: string | null = null
  let source: string | null = null
  if (explicit) {
    root = resolveConfiguredPath(explicit.value, cwd, home)
    source = explicit.source
  } else if (typeof env.NEBIS_REMOTE_DIR === 'string' && env.NEBIS_REMOTE_DIR.trim() !== '') {
    root = remoteTeamRoot(env.NEBIS_REMOTE_DIR, cwd, home)
    source = root === null ? null : 'remote'
  }
  if (root === null) {
    return {
      teamMode: false,
      valid: false,
      root: null,
      manifest: null,
      policy: null,
      effectivePolicy: null,
      policyHash: null,
      problems: [],
      source: null,
      team: null,
    }
  }
  if (!isDirectory(root)) {
    return {
      teamMode: true,
      valid: false,
      root,
      manifest: null,
      policy: null,
      effectivePolicy: null,
      policyHash: null,
      problems: [problem('root-missing', root, `the team source directory does not exist (${root})`)],
      source,
      team: null,
    }
  }
  const node = loadTeamNode(root, { home, env })
  if (!node.usable || !node.manifest) {
    return {
      teamMode: true,
      valid: false,
      root,
      manifest: null,
      policy: null,
      effectivePolicy: null,
      policyHash: null,
      problems: node.problems,
      source,
      team: null,
    }
  }
  const effectivePolicy = canonicalTeamPolicy(node.effectivePolicy ?? node.manifest.policy)
  const policyHash = teamPolicyHash(effectivePolicy)
  const rPolicyHash = replayPolicyHash(effectivePolicy)
  const team = buildLoadedTeam(root, node)
  return {
    teamMode: true,
    valid: true,
    root,
    manifest: node.manifest,
    policy: effectivePolicy,
    effectivePolicy,
    policyHash,
    replayPolicyHash: rPolicyHash,
    problems: node.problems,
    source,
    team,
  }
}

/**
 * Create a canonical, single-read policy snapshot for governance operations.
 * In strict mode, throws TeamPolicyError when team mode is configured but invalid.
 */
export function createPolicySnapshot(options: CreatePolicySnapshotOptions = {}): PolicySnapshot {
  const { strict = false, ...rest } = options
  const state = resolveTeamMode(rest)
  if (strict && state.teamMode && !state.valid) {
    throw new TeamPolicyError(
      `team policy is invalid: ${state.problems.map((p) => p.detail).join('; ') || 'unknown error'}`,
    )
  }
  return {
    schema: 'nebis-policy-snapshot/v1',
    teamMode: state.teamMode,
    valid: state.valid,
    team: state.manifest
      ? { id: state.manifest.id, name: state.manifest.name, version: state.manifest.version }
      : null,
    policy: state.policy,
    effectivePolicy: state.effectivePolicy ?? state.policy ?? null,
    policyHash: state.policyHash,
    replayPolicyHash: state.replayPolicyHash ?? null,
    problems: state.problems,
    loadedAt: new Date().toISOString(),
  }
}

/**
 * Skills the source offers, validated as strictly as a store skill.
 *
 * A team directory is read-only input from outside this machine's stores, so it
 * gets the same checks a hand-copied skill would: name, size, encoding,
 * frontmatter, and no unresolved merge. A bad skill is skipped and named; it
 * does not take the rest of the source down.
 */
export function readTeamSkills(
  root: string,
  problems: TeamProblem[],
  governed: Record<string, TeamSkillGovernance> = {},
  policy: CanonicalTeamPolicy | null = null,
): TeamSkill[] {
  const dir = path.join(root, 'skills')
  if (!isDirectory(dir)) return []
  const skills: TeamSkill[] = []
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name.startsWith('.')) continue
    const name = entry.name
    const skillDir = path.join(dir, name)
    const file = path.join(skillDir, 'SKILL.md')
    try {
      assertSkillName(name)
    } catch (err) {
      if (!(err instanceof ValidationError)) throw err
      problems.push(problem('skill-name', file, `skills/${name}: ${err.message}`))
      continue
    }
    let bytes: Buffer
    try {
      // A team checkout is untrusted input. A symlinked skill directory or
      // SKILL.md could point at any readable file on this machine (a local
      // skill, a config with a token); only a regular file that really lives
      // inside the team root is accepted.
      const rootReal = fs.realpathSync(root)
      const dirStat = fs.lstatSync(skillDir)
      const fileStat = fs.lstatSync(file)
      if (dirStat.isSymbolicLink() || fileStat.isSymbolicLink()) {
        throw Object.assign(new Error('symlinked skill'), { code: 'ELINK' })
      }
      const realFile = fs.realpathSync(file)
      const rel = path.relative(rootReal, realFile)
      if (rel.startsWith('..') || path.isAbsolute(rel)) {
        throw Object.assign(new Error('skill resolves outside the team root'), { code: 'EOUTSIDE' })
      }
      bytes = fs.readFileSync(file)
    } catch (err) {
      const error = err as NodeJS.ErrnoException
      problems.push(
        problem(
          'skill-missing',
          file,
          `skills/${name}: no readable SKILL.md (${error.code ?? error.message})`,
        ),
      )
      continue
    }
    if (bytes.length > MAX_SKILL_BYTES) {
      problems.push(
        problem('skill-oversized', file, `skills/${name}: ${bytes.length} bytes exceeds the ${MAX_SKILL_BYTES}-byte limit`),
      )
      continue
    }
    let text: string
    try {
      text = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
    } catch {
      problems.push(problem('skill-encoding', file, `skills/${name}: the body is not valid UTF-8`))
      continue
    }
    try {
      assertSkillFrontmatter(text, { expectedName: name, label: `skills/${name}/SKILL.md` })
    } catch (err) {
      if (!(err instanceof ValidationError)) throw err
      problems.push(problem('skill-frontmatter', file, `skills/${name}: ${err.message}`))
      continue
    }
    const conflict = conflictMarker(text, { skipFenced: true })
    if (conflict > 0) {
      problems.push(
        problem(
          'skill-conflict',
          file,
          `skills/${name}: a git merge conflict is left in the body (<<<<<<< at line ${conflict})`,
        ),
      )
      continue
    }
    const state = governed[name] ?? { status: 'published', mandatory: false, kind: 'knowledge', sha256: null, reason: null, since: null }
    // A revoked skill is not knowledge any more. Loading it would keep a rule
    // the team has withdrawn in front of every agent, which is the failure the
    // status exists to prevent.
    if (state.status === 'revoked') continue
    const actualHash = sha256(text)
    const digestRequired =
      policy?.skills?.requireDigest === true ||
      (state.mandatory === true && policy?.skills?.requireMandatoryDigest === true)
    if (state.sha256 && state.sha256 !== actualHash) {
      problems.push(
        problem(
          'skill-digest-mismatch',
          file,
          `skills/${name}: SHA-256 ${actualHash} does not match manifest digest ${state.sha256}`,
        ),
      )
      continue
    }
    if (!state.sha256 && digestRequired) {
      problems.push(
        problem(
          'skill-digest-missing',
          file,
          `skills/${name}: team policy requires a pinned SHA-256 digest in ${TEAM_MANIFEST}`,
        ),
      )
      continue
    }
    const pkg = computeSkillPackage(skillDir)
    if (!pkg.ok) {
      problems.push(
        problem(
          'skill-package-invalid',
          file,
          `skills/${name}: whole-package integrity failed (${pkg.issues.map((item) => `${item.code}:${item.file}`).join(', ')})`,
        ),
      )
      continue
    }
    if (state.packageDigest && pkg.digest !== state.packageDigest) {
      problems.push(
        problem(
          'skill-package-digest-mismatch',
          file,
          `skills/${name}: package digest ${pkg.digest} does not match manifest packageDigest ${state.packageDigest}`,
        ),
      )
      continue
    }
    if (!state.packageDigest && policy?.skills?.requirePackageDigest === true) {
      problems.push(
        problem(
          'skill-package-digest-missing',
          file,
          `skills/${name}: team policy requires a pinned packageDigest in ${TEAM_MANIFEST}`,
        ),
      )
      continue
    }
    skills.push({
      name,
      file,
      dir: skillDir,
      sourceRoot: root,
      text,
      hash: actualHash,
      expectedHash: state.sha256 ?? null,
      packageDigest: pkg.digest,
      expectedPackageDigest: state.packageDigest ?? null,
      packageCoverage: state.packageDigest ? 'package' : 'skill-md-only',
      packageFiles: pkg.files.length,
      bytes: bytes.length,
      status: state.status,
      mandatory: Boolean(state.mandatory),
      kind: state.kind ?? (state.mandatory ? 'policy' : 'knowledge'),
      version: state.version ?? null,
      reason: state.reason,
    })
  }
  return skills.sort((a, b) => a.name.localeCompare(b.name))
}

const MAX_INHERIT_DEPTH = 4

export function loadTeamNode(
  root: string,
  { home = os.homedir(), env = process.env, visited = new Set<string>(), depth = 0 }: LoadTeamNodeOptions = {},
): TeamNode {
  let canonicalRoot = root
  try {
    canonicalRoot = fs.realpathSync(root)
  } catch {
    /* handled by isDirectory check below */
  }
  if (visited.has(canonicalRoot)) {
    return {
      usable: false,
      manifest: null,
      skills: [],
      problems: [problem('extends-cycle', root, `team inheritance cycle detected at ${root}`)],
      revoked: [],
      blocked: [],
      effectivePolicy: null,
      chain: [],
    }
  }
  if (depth > MAX_INHERIT_DEPTH) {
    return {
      usable: false,
      manifest: null,
      skills: [],
      problems: [problem('extends-depth', root, `team inheritance exceeds maximum depth of ${MAX_INHERIT_DEPTH}`)],
      revoked: [],
      blocked: [],
      effectivePolicy: null,
      chain: [],
    }
  }
  if (!isDirectory(root)) {
    return {
      usable: false,
      manifest: null,
      skills: [],
      problems: [problem('root-missing', root, `the team source directory does not exist (${root})`)],
      revoked: [],
      blocked: [],
      effectivePolicy: null,
      chain: [],
    }
  }
  const { manifest, problems: manifestProblems } = readManifest(root)
  if (manifest === null) {
    return {
      usable: false,
      manifest: null,
      skills: [],
      problems: manifestProblems,
      revoked: [],
      blocked: [],
      effectivePolicy: null,
      chain: [],
    }
  }

  const nextVisited = new Set(visited)
  nextVisited.add(canonicalRoot)

  const problems = [...manifestProblems]
  let effectivePolicy = manifest.policy
  const parentSkills = new Map<string, TeamSkill>()
  const parentMandatory = new Map<string, TeamSkill>()
  const parentRevokedKeys = new Set<string>()
  const parentRevoked: TeamRevoked[] = []
  const parentBlocked: TeamBlocked[] = []
  const chain = [manifest.id]
  const roots = [root]

  for (const rel of manifest.extends ?? []) {
    const parentRoot = resolveConfiguredPath(rel, root, home)
    const parent = loadTeamNode(parentRoot, { home, env, visited: nextVisited, depth: depth + 1 })
    problems.push(...parent.problems)
    if (!parent.usable) {
      // Fail closed: a broken or missing parent team must not silently drop
      // inherited security restrictions. Keep the child's own revocations too
      // so a damaged source never loses the withdrawal list it still carries.
      const ownKnown = manifestRevocations(manifest)
      return {
        usable: false,
        manifest: null,
        skills: [],
        problems,
        revoked: dedupeRevocations([...parentRevoked, ...ownKnown]),
        blocked: [...parentBlocked],
        effectivePolicy: null,
        chain,
        roots,
      }
    }
    chain.push(...parent.chain)
    for (const r of parent.roots ?? [parentRoot]) {
      if (!roots.includes(r)) roots.push(r)
    }
    if (parent.effectivePolicy) {
      effectivePolicy = mergeStrictTeamPolicy(parent.effectivePolicy, effectivePolicy)
    }
    for (const r of parent.revoked) {
      const inheritedEntry: TeamRevoked = {
        ...r,
        inherited: true,
        sourceTeamId: r.sourceTeamId ?? parent.manifest?.id ?? null,
      }
      const key = revocationKey(inheritedEntry)
      if (!parentRevokedKeys.has(key)) {
        parentRevokedKeys.add(key)
        parentRevoked.push(inheritedEntry)
      }
    }
    parentBlocked.push(...parent.blocked)
    for (const skill of parent.skills) {
      const inherited = { ...skill, inheritedFrom: skill.inheritedFrom ?? parent.manifest!.id }
      if (skill.mandatory === true || skill.kind === 'policy') {
        if (!parentMandatory.has(skill.name)) parentMandatory.set(skill.name, inherited)
      }
      if (!parentSkills.has(skill.name)) parentSkills.set(skill.name, inherited)
    }
  }

  const governed = manifest.governed ?? {}
  const ownRevocations = manifestRevocations(manifest)
  const sigProblem = verifyTeamNodeSignature(root, manifest, effectivePolicy)
  if (sigProblem) {
    problems.push(sigProblem)
    return {
      usable: false,
      manifest: null,
      skills: [],
      problems,
      revoked: dedupeRevocations([...parentRevoked, ...ownRevocations]),
      blocked: [...parentBlocked],
      effectivePolicy,
      chain,
      roots,
    }
  }

  const ownSkills = readTeamSkills(root, problems, governed, effectivePolicy)

  const allRevoked = dedupeRevocations([
    ...parentRevoked,
    ...ownRevocations.map((entry) => ({
      ...entry,
      sourceTeamId: entry.sourceTeamId ?? manifest.id ?? null,
    })),
  ])
  const skillRevoked = (skill: TeamSkill): boolean =>
    allRevoked.some((entry) =>
      revocationMatches(entry, {
        name: skill.name,
        version: skill.version ?? null,
        sha256: skill.expectedHash ?? skill.hash ?? null,
        packageDigest: skill.expectedPackageDigest ?? skill.packageDigest ?? null,
      }),
    )

  const mergedSkills = new Map<string, TeamSkill>()
  // 1. Parent mandatory policies always take precedence and cannot be shadowed by child teams.
  for (const [name, skill] of parentMandatory) {
    if (skillRevoked(skill)) continue
    mergedSkills.set(name, skill)
  }
  // 2. Child team's own skills (unless revoked by parent or shadowed by parent mandatory policy).
  for (const skill of ownSkills) {
    if (skillRevoked(skill)) continue
    if (mergedSkills.has(skill.name)) continue
    mergedSkills.set(skill.name, skill)
  }
  // 3. Inherited non-mandatory parent knowledge skills fill in remaining names.
  for (const [name, skill] of parentSkills) {
    if (skillRevoked(skill)) continue
    if (mergedSkills.has(name)) continue
    mergedSkills.set(name, skill)
  }

  const ownBlocked = problems
    .filter((item) => item.kind === 'skill-digest-mismatch' || item.kind === 'skill-digest-missing')
    .map((item) => ({
      name: path.basename(path.dirname(item.file)),
      kind: item.kind,
      reason: item.detail,
    }))
  const blockedMap = new Map<string, TeamBlocked>()
  for (const b of [...parentBlocked, ...ownBlocked]) {
    if (!blockedMap.has(b.name)) blockedMap.set(b.name, b)
  }

  return {
    usable: true,
    manifest,
    skills: [...mergedSkills.values()].sort((a, b) => a.name.localeCompare(b.name)),
    problems,
    revoked: allRevoked,
    blocked: [...blockedMap.values()],
    effectivePolicy,
    chain,
    roots,
  }
}

function dedupeRevocations(entries: TeamRevoked[]): TeamRevoked[] {
  const seen = new Set<string>()
  const out: TeamRevoked[] = []
  for (const entry of entries) {
    if (!entry || !entry.name) continue
    const key = revocationKey(entry)
    if (seen.has(key)) continue
    seen.add(key)
    out.push(entry)
  }
  return out
}

function buildLoadedTeam(root: string, node: TeamNode): LoadedTeam {
  const deprecated = node.skills
    .filter((skill) => skill.status === 'deprecated')
    .map((skill) => ({ name: skill.name, reason: skill.reason }))
  const mandatory = node.skills
    .filter((skill) => skill.mandatory === true)
    .map((skill) => skill.name)
  const policies = node.skills
    .filter((skill) => skill.kind === 'policy' || skill.mandatory === true)
    .map((skill) => skill.name)
  return {
    configured: true,
    usable: true,
    root,
    roots: node.roots ?? [root],
    manifest: node.manifest,
    policy: node.effectivePolicy,
    policyHash: teamPolicyHash(node.effectivePolicy ?? node.manifest?.policy ?? {}),
    skills: node.skills,
    problems: node.problems,
    revoked: node.revoked,
    blocked: node.blocked,
    deprecated,
    mandatory,
    policies,
    chain: node.chain,
    revocationState: 'current',
    teamUnavailable: false,
  }
}

export interface TeamStateCache {
  schema: number
  savedAt: string
  root?: string | null
  teamId: string | null
  manifestId: string | null
  version: string | null
  publishedAt: string | null
  revoked: TeamRevoked[]
}

function nearestStoreCachePath(cwd: string): string | null {
  let dir = path.resolve(cwd)
  for (let i = 0; i < 16; i += 1) {
    const store = path.join(dir, '.nebis')
    try {
      if (fs.statSync(store).isDirectory()) return path.join(store, 'exports', 'team-state.json')
    } catch {
      /* keep walking up */
    }
    const parent = path.dirname(dir)
    if (parent === dir) break
    dir = parent
  }
  return null
}

function userStoreCachePath(home: string): string | null {
  try {
    const store = path.join(home, '.nebis')
    if (fs.statSync(store).isDirectory()) return path.join(store, 'exports', 'team-state.json')
  } catch {
    /* no user store */
  }
  return null
}

function readCacheFile(file: string | null): TeamStateCache | null {
  if (!file) return null
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8')) as Partial<TeamStateCache>
    if (!parsed || parsed.schema !== 1 || !Array.isArray(parsed.revoked)) return null
    const revoked = parsed.revoked.filter((item): item is TeamRevoked => Boolean(item && typeof item === 'object' && typeof item.name === 'string'))
    return {
      schema: 1,
      savedAt: typeof parsed.savedAt === 'string' ? parsed.savedAt : '',
      root: typeof parsed.root === 'string' ? parsed.root : null,
      teamId: typeof parsed.teamId === 'string' ? parsed.teamId : null,
      manifestId: typeof parsed.manifestId === 'string' ? parsed.manifestId : null,
      version: typeof parsed.version === 'string' ? parsed.version : null,
      publishedAt: typeof parsed.publishedAt === 'string' ? parsed.publishedAt : null,
      revoked,
    }
  } catch {
    return null
  }
}

function canonicalRootForCache(root: string | null | undefined): string | null {
  if (typeof root !== 'string' || root.trim() === '') return null
  try {
    return fs.realpathSync(root)
  } catch {
    return path.resolve(root)
  }
}

/**
 * Read the last successfully loaded team revocation state for the configured
 * team root only. A cache belonging to another team/project is never merged
 * into this team's revocation state (scope isolation).
 */
export function readTeamStateCache({
  cwd = process.cwd(),
  home = os.homedir(),
  root = null,
}: { cwd?: string; home?: string; root?: string | null } = {}): TeamStateCache | null {
  const expectedRoot = canonicalRootForCache(root)
  const candidates = [readCacheFile(nearestStoreCachePath(cwd)), readCacheFile(userStoreCachePath(home))]
    .filter((item): item is TeamStateCache => Boolean(item))
    .filter((item) => {
      if (!expectedRoot) return true
      if (item.root) return canonicalRootForCache(item.root) === expectedRoot
      // Legacy cache without root cannot be attributed to a specific team.
      return false
    })
  if (candidates.length === 0) return null
  candidates.sort((a, b) => Date.parse(b.savedAt || '') - Date.parse(a.savedAt || ''))
  return candidates[0]
}

/** Persist the known revocation state for the current store only (write paths call this). */
export function writeTeamStateCache({
  cwd = process.cwd(),
  home = os.homedir(),
  team,
}: {
  cwd?: string
  home?: string
  team?: {
    configured?: boolean
    usable?: boolean
    root?: string | null
    manifest?: { id?: string | null; version?: string | null; publishedAt?: string | null } | null
    revoked?: TeamRevoked[]
  } | null
} = {}): void {
  if (!team || !team.configured || !team.usable) return
  const file = nearestStoreCachePath(cwd)
  if (!file) return
  const payload: TeamStateCache = {
    schema: 1,
    savedAt: new Date().toISOString(),
    root: canonicalRootForCache(team.root),
    teamId: team.manifest?.id ?? null,
    manifestId: team.manifest?.id ?? null,
    version: team.manifest?.version ?? null,
    publishedAt: team.manifest?.publishedAt ?? null,
    revoked: (team.revoked ?? []).map((entry) => ({ ...entry })),
  }
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true })
    const tmp = `${file}.tmp-${process.pid}-${Date.now().toString(36)}`
    fs.writeFileSync(tmp, `${JSON.stringify(payload, null, 2)}\n`, 'utf8')
    fs.renameSync(tmp, file)
  } catch {
    /* a read-only store or concurrent writer must not break writes */
  }
}

export function loadTeam({
  cwd = process.cwd(),
  home = os.homedir(),
  env = process.env,
  config = {},
}: TeamRootOptions = {}): LoadedTeam {
  const root = teamRoot({ cwd, home, env, config })
  if (root === null) {
    return { configured: false, usable: false, root: null, roots: [], manifest: null, skills: [], problems: [], revoked: [], blocked: [], deprecated: [], mandatory: [], policies: [], chain: [], revocationState: 'none', teamUnavailable: false }
  }
  const node = loadTeamNode(root, { home, env })
  if (!node.usable) {
    const cached = readTeamStateCache({ cwd, home, root })
    const revoked = dedupeRevocations([...(node.revoked ?? []), ...(cached?.revoked ?? [])])
    return {
      configured: true,
      usable: false,
      root,
      roots: node.roots ?? [root],
      manifest: null,
      skills: [],
      problems: node.problems,
      revoked,
      blocked: node.blocked ?? [],
      deprecated: [],
      mandatory: [],
      policies: [],
      chain: node.chain ?? [],
      revocationState: revoked.length > 0 ? 'cached' : 'unknown',
      teamUnavailable: true,
      cachedManifest: cached
        ? { teamId: cached.teamId, version: cached.version, publishedAt: cached.publishedAt, savedAt: cached.savedAt }
        : null,
    }
  }
  return buildLoadedTeam(root, node)
}

/**
 * Reuse the team snapshot already resolved by `loadConfig` (via
 * `resolveTeamMode`) instead of re-reading `nebis-team.json`, so every command
 * observes one policy version and one policyHash.
 */
export function teamForConfig(
  config: Record<string, unknown> = {},
  { cwd = process.cwd(), home = os.homedir(), env = process.env }: TeamConfigOptions = {},
): LoadedTeam {
  const state = config?.__teamState as TeamState | null | undefined
  if (state) {
    if (state.team) return state.team
    if (state.teamMode !== true) {
      return { configured: false, usable: false, root: null, roots: [], manifest: null, skills: [], problems: [], revoked: [], blocked: [], deprecated: [], mandatory: [], policies: [], chain: [] }
    }
    return loadTeam({ cwd, home, env, config })
  }
  return loadTeam({ cwd, home, env, config })
}
