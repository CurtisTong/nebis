/**
 * SPEC-30: local skill lockfile (`<store>/skills.lock.json`).
 *
 * Pins the whole-directory package digest, SKILL.md digest, deterministic
 * dependency graph digest and capability digest without needing a team repo.
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { getPresetDefinition, normalizeSecurityPreset, DEFAULT_SECURITY_PRESET } from './policy-presets.js'
import { parseSkillCapabilities } from './skill-capabilities.js'
import { analyzeSkillDependencies } from './skill-deps.js'
import { computeSkillPackage } from './skill-package.js'
import { appendLedger, layout, withStoreLock, writeMode, type StoreScopeOptions } from './store-lock.js'
import { listSkills } from './store.js'
import { exists, nowIso, readJson, sha256Bytes, writeJsonAtomic } from './util.js'
import { assertSkillName } from './validate.js'

export const SKILL_LOCK_FORMAT = 'nebis-skills-lock/v1'
export const SKILL_LOCK_FILE = 'skills.lock.json'

export interface LockedSkillEntry {
  name: string
  scope: string
  packageDigest: string
  skillSha256: string
  dependencyGraphDigest: string
  capabilityDigest: string
  pinnedAt: string
  source?: string
  [key: string]: unknown
}

export interface SkillLockFile {
  format: typeof SKILL_LOCK_FORMAT
  schema: 1
  skills: Record<string, LockedSkillEntry>
}

export interface ReadSkillLockResult {
  ok: boolean
  exists: boolean
  lock: SkillLockFile | null
  error?: string
  path: string
}

export interface SkillLockIssue {
  code: string
  skill: string | null
  file: string
  detail: string
  expected?: string | null
  actual?: string | null
  [key: string]: unknown
}

export interface SkillLockVerification {
  ok: boolean
  lockExists: boolean
  lockPath: string
  preset: string
  verified: string[]
  drifted: string[]
  missing: string[]
  unpinned: string[]
  issues: SkillLockIssue[]
}

export interface PinSkillsOptions {
  cwd?: string
  home?: string
  write?: boolean
}

export interface UnpinSkillOptions {
  cwd?: string
  home?: string
  write?: boolean
}

export interface VerifySkillLockOptions {
  cwd?: string
  home?: string
  preset?: string
}

function plainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

export function skillLockPath(scope: string, opts: StoreScopeOptions = {}): string {
  return path.join(layout(scope, opts).root, SKILL_LOCK_FILE)
}

export function emptySkillLock(): SkillLockFile {
  return { format: SKILL_LOCK_FORMAT, schema: 1, skills: {} }
}

/** Read and validate the local lockfile. Corrupt JSON/shape fails closed (`ok: false`). */
export function readSkillLock(scope: string, opts: StoreScopeOptions = {}): ReadSkillLockResult {
  const file = skillLockPath(scope, opts)
  if (!exists(file)) return { ok: true, exists: false, lock: null, path: file }
  let parsed: unknown
  try {
    parsed = readJson(file)
  } catch (err: unknown) {
    return { ok: false, exists: true, lock: null, error: errorMessage(err), path: file }
  }
  if (!plainObject(parsed)) {
    return { ok: false, exists: true, lock: null, error: 'skill lockfile must be a JSON object', path: file }
  }
  if (parsed.format !== undefined && parsed.format !== SKILL_LOCK_FORMAT) {
    return {
      ok: false,
      exists: true,
      lock: null,
      error: `unsupported skill lockfile format: ${JSON.stringify(parsed.format)}`,
      path: file,
    }
  }
  if (parsed.schema !== undefined && parsed.schema !== 1) {
    return {
      ok: false,
      exists: true,
      lock: null,
      error: `unsupported skill lockfile schema: ${JSON.stringify(parsed.schema)}`,
      path: file,
    }
  }
  if (!plainObject(parsed.skills)) {
    return { ok: false, exists: true, lock: null, error: 'skill lockfile is missing a skills object', path: file }
  }
  const skills: Record<string, LockedSkillEntry> = {}
  for (const [name, value] of Object.entries(parsed.skills)) {
    if (!plainObject(value)) {
      return { ok: false, exists: true, lock: null, error: `skill lockfile entry "${name}" is not an object`, path: file }
    }
    skills[name] = {
      ...(value as LockedSkillEntry),
      name: typeof value.name === 'string' ? value.name : name,
      scope: typeof value.scope === 'string' ? value.scope : scope,
      packageDigest: typeof value.packageDigest === 'string' ? value.packageDigest : '',
      skillSha256: typeof value.skillSha256 === 'string' ? value.skillSha256 : '',
      dependencyGraphDigest: typeof value.dependencyGraphDigest === 'string' ? value.dependencyGraphDigest : '',
      capabilityDigest: typeof value.capabilityDigest === 'string' ? value.capabilityDigest : '',
      pinnedAt: typeof value.pinnedAt === 'string' ? value.pinnedAt : '',
      ...(typeof value.source === 'string' ? { source: value.source } : {}),
    }
  }
  return {
    ok: true,
    exists: true,
    lock: { format: SKILL_LOCK_FORMAT, schema: 1, skills },
    path: file,
  }
}

function localSkillNames(scope: string, opts: StoreScopeOptions): string[] {
  return [...new Set(listSkills(scope, opts))].sort()
}

function readSkillText(dir: string): string | null {
  try {
    const file = path.join(dir, 'SKILL.md')
    const stat = fs.lstatSync(file)
    if (!stat.isFile() || stat.isSymbolicLink()) return null
    return fs.readFileSync(file, 'utf8')
  } catch {
    return null
  }
}

function computeLockedEntry(
  scope: string,
  name: string,
  opts: StoreScopeOptions,
  pinnedAt: string,
): LockedSkillEntry {
  assertSkillName(name)
  const dir = path.join(layout(scope, opts).skills, name)
  let stat: fs.Stats | null = null
  try {
    stat = fs.lstatSync(dir)
  } catch {
    stat = null
  }
  if (!stat || !stat.isDirectory() || stat.isSymbolicLink()) {
    throw new Error(`no local skill named "${name}" in ${scope} scope`)
  }
  const pkg = computeSkillPackage(dir)
  if (!pkg.ok || !pkg.digest) {
    const detail = pkg.issues.map((issue) => `${issue.code}: ${issue.detail}`).join('; ') || 'package digest unavailable'
    throw new Error(`cannot pin "${name}": skill package is invalid (${detail})`)
  }
  const skillFile = path.join(dir, 'SKILL.md')
  const skillSha256 = sha256Bytes(fs.readFileSync(skillFile))
  const deps = analyzeSkillDependencies(dir, { skillName: name })
  const caps = parseSkillCapabilities(dir, readSkillText(dir))
  return {
    name,
    scope,
    packageDigest: pkg.digest,
    skillSha256,
    dependencyGraphDigest: deps.dependencyGraphDigest,
    capabilityDigest: caps.capabilityDigest,
    pinnedAt,
    source: 'local',
  }
}

/**
 * Pin one, several or all local skills in `scope` into `<store>/skills.lock.json`.
 * Without `write` this is a preview only.
 */
export function pinSkills(
  scope: string,
  names: string | readonly string[] = [],
  { cwd = process.cwd(), home = os.homedir(), write = false }: PinSkillsOptions = {},
) {
  const opts = { cwd, home }
  const file = skillLockPath(scope, opts)
  const read = readSkillLock(scope, opts)
  if (!read.ok) {
    return {
      ok: false,
      dryRun: !write,
      written: false,
      lockPath: file,
      error: read.error ?? 'corrupt skill lockfile',
      pinned: [] as string[],
      lock: null as SkillLockFile | null,
      skills: {} as Record<string, LockedSkillEntry>,
    }
  }
  const allNames = localSkillNames(scope, opts)
  const requested = (Array.isArray(names) ? names : typeof names === 'string' ? [names] : [])
    .map((name) => String(name).trim())
    .filter(Boolean)
  const targets = requested.length > 0 ? [...new Set(requested)].sort() : allNames
  if (requested.length > 0) {
    for (const name of requested) assertSkillName(name)
    const missing = requested.filter((name) => !allNames.includes(name))
    if (missing.length > 0) {
      throw new Error(`no local skill named "${missing.join(', ')}" in ${scope} scope`)
    }
  }
  const pinnedAt = nowIso()
  const entries: Record<string, LockedSkillEntry> = {}
  for (const name of targets) {
    entries[name] = computeLockedEntry(scope, name, opts, pinnedAt)
  }
  const base = read.lock ?? emptySkillLock()
  const nextLock: SkillLockFile = {
    format: SKILL_LOCK_FORMAT,
    schema: 1,
    skills: {
      ...base.skills,
      ...entries,
    },
  }
  let written = false
  if (write) {
    withStoreLock(
      scope,
      () => {
        writeJsonAtomic(file, nextLock, writeMode(scope))
        appendLedger(
          scope,
          {
            ts: nowIso(),
            scope,
            event: 'skill:pinned',
            skills: targets,
            names: targets,
            ...(targets.length === 1 ? { skill: targets[0] } : {}),
            lock: file,
            entries: targets.map((name) => ({
              name,
              packageDigest: entries[name].packageDigest,
              dependencyGraphDigest: entries[name].dependencyGraphDigest,
              capabilityDigest: entries[name].capabilityDigest,
            })),
          },
          opts,
        )
      },
      opts,
    )
    written = true
  }
  return {
    ok: true,
    dryRun: !write,
    written,
    lockPath: file,
    format: SKILL_LOCK_FORMAT,
    schema: 1,
    pinned: targets,
    entries,
    lock: nextLock,
    skills: nextLock.skills,
  }
}

/** Remove one skill entry from the local lockfile. Without `write` this is a preview. */
export function unpinSkill(
  scope: string,
  name: string,
  { cwd = process.cwd(), home = os.homedir(), write = false }: UnpinSkillOptions = {},
) {
  const opts = { cwd, home }
  assertSkillName(name)
  const file = skillLockPath(scope, opts)
  const read = readSkillLock(scope, opts)
  if (!read.exists) {
    return {
      ok: false,
      dryRun: !write,
      written: false,
      removed: false,
      lockPath: file,
      error: 'no skill lockfile exists for this scope',
    }
  }
  if (!read.ok || !read.lock) {
    return {
      ok: false,
      dryRun: !write,
      written: false,
      removed: false,
      lockPath: file,
      error: read.error ?? 'corrupt skill lockfile',
    }
  }
  if (!Object.prototype.hasOwnProperty.call(read.lock.skills, name)) {
    return {
      ok: false,
      dryRun: !write,
      written: false,
      removed: false,
      lockPath: file,
      error: `skill "${name}" is not pinned in ${scope} scope`,
      lock: read.lock,
      skills: read.lock.skills,
    }
  }
  const nextSkills = { ...read.lock.skills }
  delete nextSkills[name]
  const nextLock: SkillLockFile = { format: SKILL_LOCK_FORMAT, schema: 1, skills: nextSkills }
  let removed = false
  if (write) {
    withStoreLock(
      scope,
      () => {
        writeJsonAtomic(file, nextLock, writeMode(scope))
        appendLedger(
          scope,
          {
            ts: nowIso(),
            scope,
            event: 'skill:unpinned',
            skill: name,
            name,
            skills: [name],
            lock: file,
          },
          opts,
        )
      },
      opts,
    )
    removed = true
  }
  return {
    ok: true,
    dryRun: !write,
    written: write,
    removed,
    wouldRemove: !write,
    lockPath: file,
    format: SKILL_LOCK_FORMAT,
    schema: 1,
    skill: name,
    lock: nextLock,
    skills: nextLock.skills,
  }
}


/**
 * Verify every pinned local skill against the current on-disk directory.
 * Under the strict preset (`dependencyLock: require`) unpinned local skills are
 * reported as `skill-lock-unpinned` and fail verification.
 */
export function verifySkillLock(
  scope: string,
  { cwd = process.cwd(), home = os.homedir(), preset }: VerifySkillLockOptions = {},
): SkillLockVerification {
  const opts = { cwd, home }
  const resolvedPreset = normalizeSecurityPreset(preset) ?? DEFAULT_SECURITY_PRESET
  const dependencyLock = getPresetDefinition(resolvedPreset).dependencyLock
  const file = skillLockPath(scope, opts)
  const issues: SkillLockIssue[] = []
  const verified: string[] = []
  const drifted: string[] = []
  const missing: string[] = []
  const unpinned: string[] = []
  const read = readSkillLock(scope, opts)
  if (!read.ok || (read.exists && !read.lock)) {
    issues.push({
      code: 'skill-lock-corrupt',
      skill: null,
      file,
      detail: read.error ?? 'corrupt skill lockfile',
    })
    return {
      ok: false,
      lockExists: read.exists,
      lockPath: file,
      preset: resolvedPreset,
      verified,
      drifted,
      missing,
      unpinned,
      issues,
    }
  }
  const lock = read.lock
  if (!read.exists || !lock) {
    if (dependencyLock === 'require') {
      for (const name of localSkillNames(scope, opts)) {
        unpinned.push(name)
        issues.push({
          code: 'skill-lock-unpinned',
          skill: name,
          file: SKILL_LOCK_FILE,
          detail: `skill "${name}" is not pinned in skills.lock.json (required by ${resolvedPreset} preset)`,
        })
      }
    }
    return {
      ok: issues.length === 0,
      lockExists: false,
      lockPath: file,
      preset: resolvedPreset,
      verified,
      drifted,
      missing,
      unpinned,
      issues,
    }
  }

  const skillsRoot = layout(scope, opts).skills
  for (const name of Object.keys(lock.skills).sort()) {
    const entry = lock.skills[name]
    let validName = true
    try {
      assertSkillName(name)
    } catch {
      validName = false
    }
    if (!validName) {
      drifted.push(name)
      issues.push({
        code: 'skill-lock-corrupt',
        skill: name,
        file: SKILL_LOCK_FILE,
        detail: `skill lockfile entry has an invalid skill name: ${JSON.stringify(name)}`,
      })
      continue
    }
    const dir = path.join(skillsRoot, name)
    let stat: fs.Stats | null = null
    try {
      stat = fs.lstatSync(dir)
    } catch {
      stat = null
    }
    if (!stat || !stat.isDirectory() || stat.isSymbolicLink()) {
      missing.push(name)
      issues.push({
        code: 'skill-lock-missing',
        skill: name,
        file: `skills/${name}`,
        detail: `pinned skill "${name}" is missing from the ${scope} store`,
      })
      continue
    }
    const pkg = computeSkillPackage(dir)
    if (!pkg.ok || !pkg.digest) {
      missing.push(name)
      issues.push({
        code: 'skill-lock-missing',
        skill: name,
        file: `skills/${name}`,
        detail: `pinned skill "${name}" has no readable package: ${pkg.issues.map((issue) => issue.code).join(', ') || 'unknown'}`,
      })
      continue
    }
    const skillFile = path.join(dir, 'SKILL.md')
    let actualSha: string | null = null
    try {
      actualSha = sha256Bytes(fs.readFileSync(skillFile))
    } catch {
      actualSha = null
    }
    const deps = analyzeSkillDependencies(dir, { skillName: name })
    const caps = parseSkillCapabilities(dir, readSkillText(dir))
    const before = issues.length
    if (!entry.packageDigest || entry.packageDigest !== pkg.digest) {
      issues.push({
        code: 'skill-lock-package-drift',
        skill: name,
        file: `skills/${name}`,
        detail: `package digest for "${name}" does not match the locked digest`,
        expected: entry.packageDigest || null,
        actual: pkg.digest,
      })
    }
    if (entry.skillSha256 && actualSha !== entry.skillSha256) {
      issues.push({
        code: 'skill-lock-content-drift',
        skill: name,
        file: `skills/${name}/SKILL.md`,
        detail: `SKILL.md digest for "${name}" does not match the locked digest`,
        expected: entry.skillSha256,
        actual: actualSha,
      })
    }
    if (!entry.dependencyGraphDigest || entry.dependencyGraphDigest !== deps.dependencyGraphDigest) {
      issues.push({
        code: 'skill-lock-dependency-drift',
        skill: name,
        file: `skills/${name}`,
        detail: `dependency graph digest for "${name}" does not match the locked digest`,
        expected: entry.dependencyGraphDigest || null,
        actual: deps.dependencyGraphDigest,
      })
    }
    if (!entry.capabilityDigest || entry.capabilityDigest !== caps.capabilityDigest) {
      issues.push({
        code: 'skill-lock-capability-drift',
        skill: name,
        file: `skills/${name}`,
        detail: `capability digest for "${name}" does not match the locked digest`,
        expected: entry.capabilityDigest || null,
        actual: caps.capabilityDigest,
      })
    }
    if (issues.length > before) drifted.push(name)
    else verified.push(name)
  }

  if (dependencyLock === 'require') {
    for (const name of localSkillNames(scope, opts)) {
      if (!Object.prototype.hasOwnProperty.call(lock.skills, name)) {
        unpinned.push(name)
        issues.push({
          code: 'skill-lock-unpinned',
          skill: name,
          file: SKILL_LOCK_FILE,
          detail: `skill "${name}" is not pinned in skills.lock.json (required by ${resolvedPreset} preset)`,
        })
      }
    }
  }

  return {
    ok: issues.length === 0,
    lockExists: true,
    lockPath: file,
    preset: resolvedPreset,
    verified,
    drifted,
    missing,
    unpinned,
    issues,
  }
}
