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
import { analyzeSkillDependencies, canonicalJson } from './skill-deps.js'
import { computeSkillPackage, packageDigestFromFiles, type PackageFileInput } from './skill-package.js'
import {
  appendLedger,
  assertNoPendingStoreTx,
  layout,
  withStoreLock,
  writeMode,
  type StoreScopeOptions,
} from './store-lock.js'
import { listSkills } from './store.js'
import { ensureDir, exists, nowIso, readJson, sha256Bytes, writeJsonAtomic } from './util.js'
import { assertSkillName } from './validate.js'

export const SKILL_LOCK_FORMAT = 'nebis-skills-lock/v1'
export const SKILL_LOCK_FILE = 'skills.lock.json'
/** SPEC-43: skill-level last-known-good snapshots live under <store>/versions/skills-lkg/<name>/. */
export const LKG_DIR_NAME = 'skills-lkg'
export const LKG_MAX_SNAPSHOTS = 5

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

/**
 * SPEC-42: pinned MCP tool definition (`tools/list` snapshot).
 * Keyed by `${server}::${tool}` in `skills.lock.json`.
 */
export interface LockedMcpToolEntry {
  server: string
  tool: string
  /** sha256 of canonicalJson({ name, description, inputSchema }). */
  schemaDigest: string
  /** sha256 of the normalized description string. */
  descriptionDigest: string
  pinnedAt: string
}

export interface SkillLockFile {
  format: typeof SKILL_LOCK_FORMAT
  schema: 1
  skills: Record<string, LockedSkillEntry>
  mcpTools?: Record<string, LockedMcpToolEntry>
}

export interface McpToolSnapshotEntry {
  server: string
  name: string
  description: string
  inputSchema: unknown
}

export interface McpToolDigests {
  schemaDigest: string
  descriptionDigest: string
}

export interface McpToolLockIssue {
  code: string
  severity: string
  server: string
  tool: string
  detail: string
  expected?: string | null
  actual?: string | null
  [key: string]: unknown
}

export interface McpToolVerification {
  ok: boolean
  lockExists: boolean
  lockPath: string
  preset: string
  verified: string[]
  drifted: string[]
  unpinned: string[]
  missing: string[]
  issues: McpToolLockIssue[]
  warnings: McpToolLockIssue[]
}

export interface PinMcpToolsOptions {
  cwd?: string
  home?: string
  write?: boolean
}

export interface VerifyMcpToolsOptions {
  cwd?: string
  home?: string
  preset?: string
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

export interface ListSkillLkgOptions {
  cwd?: string
  home?: string
}

export interface RollbackSkillToLkgOptions extends ListSkillLkgOptions {
  reason?: string
  write?: boolean
  now?: number | string
}

export interface SkillLkgMeta {
  schema: 1
  skill: string
  packageDigest: string
  skillSha256: string
  dependencyGraphDigest: string
  capabilityDigest: string
  pinnedAt: string
  savedAt: string
}

export interface SkillLkgSnapshot extends SkillLkgMeta {
  snapshot: string
  path: string
}

export interface RollbackSkillToLkgResult {
  ok: boolean
  dryRun: boolean
  written: boolean
  restored?: boolean
  wouldRestore?: boolean
  skill: string
  packageDigest?: string
  previousPackageDigest?: string | null
  currentPackageDigest?: string | null
  targetSnapshot?: string
  targetSnapshotPath?: string
  targetSnapshotDigest?: string
  snapshots?: string[]
  reason?: string
  lockPath?: string
  error?: string
  ledgerEvent?: Record<string, unknown>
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
  let mcpTools: Record<string, LockedMcpToolEntry> | undefined
  if (parsed.mcpTools !== undefined) {
    if (!plainObject(parsed.mcpTools)) {
      return {
        ok: false,
        exists: true,
        lock: null,
        error: 'skill lockfile mcpTools must be an object',
        path: file,
      }
    }
    mcpTools = {}
    for (const [key, value] of Object.entries(parsed.mcpTools)) {
      if (!plainObject(value)) {
        return {
          ok: false,
          exists: true,
          lock: null,
          error: `skill lockfile mcpTools entry "${key}" is not an object`,
          path: file,
        }
      }
      const fallback = key.includes('::') ? key.split('::') : [key, '']
      const server = typeof value.server === 'string' && value.server ? value.server : fallback[0]
      const tool = typeof value.tool === 'string' && value.tool ? value.tool : fallback.slice(1).join('::')
      mcpTools[key] = {
        server,
        tool,
        schemaDigest: typeof value.schemaDigest === 'string' ? value.schemaDigest : '',
        descriptionDigest: typeof value.descriptionDigest === 'string' ? value.descriptionDigest : '',
        pinnedAt: typeof value.pinnedAt === 'string' ? value.pinnedAt : '',
      }
    }
  }
  return {
    ok: true,
    exists: true,
    lock: {
      format: SKILL_LOCK_FORMAT,
      schema: 1,
      skills,
      ...(mcpTools !== undefined ? { mcpTools } : {}),
    },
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

/* ------------------------------------------------ SPEC-43 skill-level LKG */

function lkgRootFor(scope: string, name: string, opts: StoreScopeOptions): string {
  assertSkillName(name)
  return path.join(layout(scope, opts).versions, LKG_DIR_NAME, name)
}

function normalizeLkgMeta(raw: unknown, skill: string): SkillLkgMeta | null {
  if (!plainObject(raw)) return null
  if (raw.schema !== undefined && raw.schema !== 1) return null
  if (
    typeof raw.packageDigest !== 'string' ||
    raw.packageDigest === '' ||
    typeof raw.skillSha256 !== 'string' ||
    typeof raw.dependencyGraphDigest !== 'string' ||
    typeof raw.capabilityDigest !== 'string' ||
    typeof raw.pinnedAt !== 'string' ||
    typeof raw.savedAt !== 'string'
  ) {
    return null
  }
  return {
    schema: 1,
    skill: typeof raw.skill === 'string' && raw.skill !== '' ? raw.skill : skill,
    packageDigest: raw.packageDigest,
    skillSha256: raw.skillSha256,
    dependencyGraphDigest: raw.dependencyGraphDigest,
    capabilityDigest: raw.capabilityDigest,
    pinnedAt: raw.pinnedAt,
    savedAt: raw.savedAt,
  }
}

/** List valid LKG snapshots for one local skill, newest first. */
export function listSkillLkgSnapshots(
  scope: string,
  name: string,
  { cwd = process.cwd(), home = os.homedir() }: ListSkillLkgOptions = {},
): SkillLkgSnapshot[] {
  const opts = { cwd, home }
  const root = lkgRootFor(scope, name, opts)
  let entries: fs.Dirent[]
  try {
    entries = fs.readdirSync(root, { withFileTypes: true })
  } catch {
    return []
  }
  const snapshots: SkillLkgSnapshot[] = []
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    if (!entry.isDirectory() || entry.isSymbolicLink()) continue
    const snapshotPath = path.join(root, entry.name)
    try {
      const stat = fs.lstatSync(snapshotPath)
      if (!stat.isDirectory() || stat.isSymbolicLink()) continue
      const parsed: unknown = JSON.parse(fs.readFileSync(path.join(snapshotPath, 'lkg-meta.json'), 'utf8'))
      const meta = normalizeLkgMeta(parsed, name)
      if (!meta) continue
      snapshots.push({ ...meta, snapshot: entry.name, path: snapshotPath })
    } catch {
      /* corrupt or incomplete snapshot metadata is not a usable LKG */
    }
  }
  return snapshots.sort((a, b) => (a.snapshot < b.snapshot ? 1 : a.snapshot > b.snapshot ? -1 : 0))
}

function copyRegularTree(
  sourceDir: string,
  destDir: string,
  { excludeMeta = false, failOnSymlink = false }: { excludeMeta?: boolean; failOnSymlink?: boolean } = {},
): void {
  ensureDir(destDir)
  const walk = (dir: string, rel: string): void => {
    const entries = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))
    for (const entry of entries) {
      const relPath = rel ? `${rel}/${entry.name}` : entry.name
      if (excludeMeta && relPath === 'lkg-meta.json') continue
      const full = path.join(dir, entry.name)
      const stat = fs.lstatSync(full)
      if (stat.isSymbolicLink()) {
        if (failOnSymlink) throw new Error(`snapshot contains a symbolic link: ${relPath}`)
        continue
      }
      if (stat.isDirectory()) {
        ensureDir(path.join(destDir, relPath))
        walk(full, relPath)
        continue
      }
      if (!stat.isFile()) {
        if (failOnSymlink) throw new Error(`snapshot contains a non-regular file: ${relPath}`)
        continue
      }
      const out = path.join(destDir, relPath)
      ensureDir(path.dirname(out))
      fs.copyFileSync(full, out)
    }
  }
  walk(sourceDir, '')
}

function verifyLkgSnapshotDigest(
  snapshotDir: string,
  expectedDigest: string,
): { ok: boolean; digest: string | null; error?: string } {
  const files: PackageFileInput[] = []
  try {
    const walk = (dir: string, rel: string): void => {
      const entries = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))
      for (const entry of entries) {
        const relPath = rel ? `${rel}/${entry.name}` : entry.name
        if (relPath === 'lkg-meta.json') continue
        const full = path.join(dir, entry.name)
        const stat = fs.lstatSync(full)
        if (stat.isSymbolicLink()) throw new Error(`snapshot contains a symbolic link: ${relPath}`)
        if (stat.isDirectory()) {
          walk(full, relPath)
          continue
        }
        if (!stat.isFile()) throw new Error(`snapshot contains a non-regular file: ${relPath}`)
        files.push({ path: relPath, data: fs.readFileSync(full) })
      }
    }
    walk(snapshotDir, '')
  } catch (err: unknown) {
    return { ok: false, digest: null, error: errorMessage(err) }
  }
  if (!files.some((file) => file.path === 'SKILL.md')) {
    return { ok: false, digest: null, error: 'snapshot is missing SKILL.md' }
  }
  const digest = packageDigestFromFiles(files)
  if (digest !== expectedDigest) {
    return {
      ok: false,
      digest,
      error: `LKG snapshot digest mismatch (expected ${expectedDigest}, got ${digest})`,
    }
  }
  return { ok: true, digest }
}

function saveSkillLkgSnapshot(
  scope: string,
  name: string,
  entry: LockedSkillEntry,
  pinnedAt: string,
  savedAt: string,
  opts: StoreScopeOptions,
): SkillLkgSnapshot | null {
  const skillRoot = path.join(layout(scope, opts).skills, name)
  let stat: fs.Stats
  try {
    stat = fs.lstatSync(skillRoot)
  } catch {
    return null
  }
  if (!stat.isDirectory() || stat.isSymbolicLink()) return null
  const existing = listSkillLkgSnapshots(scope, name, opts)
  const duplicate = existing.find((snapshot) => snapshot.packageDigest === entry.packageDigest)
  if (duplicate && verifyLkgSnapshotDigest(duplicate.path, duplicate.packageDigest).ok) return duplicate
  let effectiveSavedAt = savedAt
  const latestSavedMs = existing.length > 0 ? Date.parse(existing[0].savedAt) : NaN
  const candidateMs = Date.parse(effectiveSavedAt)
  if (Number.isFinite(latestSavedMs) && Number.isFinite(candidateMs) && candidateMs <= latestSavedMs) {
    effectiveSavedAt = new Date(latestSavedMs + 1).toISOString()
  }
  const root = lkgRootFor(scope, name, opts)
  const stamp = effectiveSavedAt.replace(/[^0-9A-Za-z._-]/g, '-')
  const digestHex = entry.packageDigest.replace(/^sha256:/, '')
  const baseId = `${stamp}-${digestHex.slice(0, 8)}`
  let snapshotId = baseId
  let dest = path.join(root, snapshotId)
  let suffix = 1
  while (exists(dest)) {
    snapshotId = `${baseId}-${suffix}`
    dest = path.join(root, snapshotId)
    suffix += 1
  }
  ensureDir(dest)
  copyRegularTree(skillRoot, dest)
  const meta: SkillLkgMeta = {
    schema: 1,
    skill: name,
    packageDigest: entry.packageDigest,
    skillSha256: entry.skillSha256,
    dependencyGraphDigest: entry.dependencyGraphDigest,
    capabilityDigest: entry.capabilityDigest,
    pinnedAt: entry.pinnedAt || pinnedAt,
    savedAt: effectiveSavedAt,
  }
  writeJsonAtomic(path.join(dest, 'lkg-meta.json'), meta, writeMode(scope))
  const all = listSkillLkgSnapshots(scope, name, opts)
  for (const old of all.slice(LKG_MAX_SNAPSHOTS)) {
    try {
      fs.rmSync(old.path, { recursive: true, force: true })
    } catch {
      /* pruning an older snapshot must not fail the pin */
    }
  }
  return { ...meta, snapshot: snapshotId, path: dest }
}

function lkgTimeIso(now: number | string | undefined): string {
  if (typeof now === 'number' && Number.isFinite(now)) return new Date(now).toISOString()
  if (typeof now === 'string' && Number.isFinite(Date.parse(now))) return new Date(Date.parse(now)).toISOString()
  return nowIso()
}

/**
 * Restore a local skill from its latest verified last-known-good snapshot.
 * Without `write` this is a preview only.
 */
export function rollbackSkillToLkg(
  scope: string,
  name: string,
  {
    cwd = process.cwd(),
    home = os.homedir(),
    reason = 'manual rollback',
    write = false,
    now,
  }: RollbackSkillToLkgOptions = {},
): RollbackSkillToLkgResult {
  assertSkillName(name)
  const opts = { cwd, home }
  const lockPath = skillLockPath(scope, opts)
  const lockRead = readSkillLock(scope, opts)
  if (!lockRead.ok) {
    return {
      ok: false,
      dryRun: !write,
      written: false,
      restored: false,
      skill: name,
      lockPath,
      error: lockRead.error ?? 'corrupt skill lockfile',
    }
  }
  const skillPath = path.join(layout(scope, opts).skills, name)
  let currentPackageDigest: string | null = null
  try {
    const stat = fs.lstatSync(skillPath)
    if (stat.isDirectory() && !stat.isSymbolicLink()) {
      const pkg = computeSkillPackage(skillPath)
      if (pkg.ok && pkg.digest) currentPackageDigest = pkg.digest
    }
  } catch {
    currentPackageDigest = null
  }
  const snapshots = listSkillLkgSnapshots(scope, name, opts)
  if (snapshots.length === 0) {
    return {
      ok: false,
      dryRun: !write,
      written: false,
      restored: false,
      skill: name,
      currentPackageDigest,
      snapshots: [],
      lockPath,
      error: `no LKG snapshots exist for "${name}" in ${scope} scope`,
    }
  }
  const target =
    currentPackageDigest === null
      ? snapshots[0]
      : snapshots.find((snapshot) => snapshot.packageDigest !== currentPackageDigest)
  if (!target) {
    return {
      ok: false,
      dryRun: !write,
      written: false,
      restored: false,
      wouldRestore: false,
      skill: name,
      currentPackageDigest,
      snapshots: snapshots.map((snapshot) => snapshot.snapshot),
      lockPath,
      error: `current "${name}" already matches every LKG snapshot; nothing to restore`,
    }
  }
  const normalizedReason = typeof reason === 'string' && reason.trim() !== '' ? reason.trim() : 'manual rollback'
  const base = {
    skill: name,
    currentPackageDigest,
    targetSnapshot: target.snapshot,
    targetSnapshotPath: target.path,
    targetSnapshotDigest: target.packageDigest,
    snapshots: snapshots.map((snapshot) => snapshot.snapshot),
    reason: normalizedReason,
    lockPath,
  }
  if (!write) {
    return {
      ...base,
      ok: true,
      dryRun: true,
      written: false,
      wouldRestore: true,
      restored: false,
    }
  }
  const verification = verifyLkgSnapshotDigest(target.path, target.packageDigest)
  if (!verification.ok) {
    return {
      ...base,
      ok: false,
      dryRun: false,
      written: false,
      restored: false,
      error: `LKG snapshot verification failed (fail-closed): ${verification.error ?? 'digest mismatch'}`,
    }
  }
  const ts = lkgTimeIso(now)
  try {
    let ledgerEvent: Record<string, unknown> | undefined
    withStoreLock(
      scope,
      () => {
        assertNoPendingStoreTx(scope, opts)
        const skillsRoot = layout(scope, opts).skills
        const nonce = `${process.pid}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`
        const stageDir = path.join(skillsRoot, `.${name}.lkg-rollback-${nonce}`)
        copyRegularTree(target.path, stageDir, { excludeMeta: true, failOnSymlink: true })
        const stagedPkg = computeSkillPackage(stageDir)
        if (!stagedPkg.ok || stagedPkg.digest !== target.packageDigest) {
          try {
            fs.rmSync(stageDir, { recursive: true, force: true })
          } catch {
            /* best-effort cleanup */
          }
          throw new Error(
            `staged LKG snapshot "${target.snapshot}" failed digest check (${stagedPkg.digest ?? 'no digest'})`,
          )
        }
        let backupDir: string | null = null
        let hadExisting = false
        try {
          const stat = fs.lstatSync(skillPath)
          hadExisting = true
          backupDir = path.join(skillsRoot, `.${name}.lkg-backup-${nonce}`)
          fs.renameSync(skillPath, backupDir)
          if (stat.isSymbolicLink() || !stat.isDirectory()) {
            /* backup still holds the unexpected entry and is removed after success */
          }
        } catch (err: unknown) {
          if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') throw err
        }
        try {
          fs.renameSync(stageDir, skillPath)
        } catch (err: unknown) {
          if (backupDir && hadExisting) {
            try {
              fs.renameSync(backupDir, skillPath)
            } catch {
              /* original recovery error is more useful */
            }
          }
          try {
            fs.rmSync(stageDir, { recursive: true, force: true })
          } catch {
            /* best-effort cleanup */
          }
          throw err
        }
        const restoredPkg = computeSkillPackage(skillPath)
        if (!restoredPkg.ok || restoredPkg.digest !== target.packageDigest) {
          try {
            fs.rmSync(skillPath, { recursive: true, force: true })
          } catch {
            /* best-effort restore of previous tree */
          }
          if (backupDir && hadExisting) {
            try {
              fs.renameSync(backupDir, skillPath)
            } catch {
              /* leave stage state for inspection */
            }
          }
          throw new Error(`restored skill "${name}" package digest does not match the LKG snapshot`)
        }
        if (backupDir && hadExisting) {
          try {
            fs.rmSync(backupDir, { recursive: true, force: true })
          } catch {
            /* old copy cleanup is best-effort */
          }
        }
        const currentLockRead = readSkillLock(scope, opts)
        if (!currentLockRead.ok) throw new Error(currentLockRead.error ?? 'corrupt skill lockfile')
        const lockBase = currentLockRead.lock ?? emptySkillLock()
        const restoredEntry: LockedSkillEntry = {
          name,
          scope,
          packageDigest: target.packageDigest,
          skillSha256: target.skillSha256,
          dependencyGraphDigest: target.dependencyGraphDigest,
          capabilityDigest: target.capabilityDigest,
          pinnedAt: target.pinnedAt || ts,
          source: 'local',
        }
        const nextLock: SkillLockFile = {
          format: SKILL_LOCK_FORMAT,
          schema: 1,
          skills: { ...lockBase.skills, [name]: restoredEntry },
          ...(lockBase.mcpTools !== undefined ? { mcpTools: lockBase.mcpTools } : {}),
        }
        writeJsonAtomic(lockPath, nextLock, writeMode(scope))
        ledgerEvent = {
          ts,
          scope,
          event: 'skill:rolled-back',
          skill: name,
          name,
          reason: normalizedReason,
          targetSnapshot: target.snapshot,
          packageDigest: target.packageDigest,
          previousPackageDigest: currentPackageDigest,
          lock: lockPath,
        }
        appendLedger(scope, ledgerEvent, opts)
      },
      opts,
    )
    return {
      ...base,
      ok: true,
      dryRun: false,
      written: true,
      restored: true,
      wouldRestore: false,
      packageDigest: target.packageDigest,
      previousPackageDigest: currentPackageDigest,
      ledgerEvent,
    }
  } catch (err: unknown) {
    return {
      ...base,
      ok: false,
      dryRun: false,
      written: false,
      restored: false,
      error: errorMessage(err),
    }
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
    ...(base.mcpTools !== undefined ? { mcpTools: base.mcpTools } : {}),
  }
  let written = false
  const lkgSnapshots: Record<string, string> = {}
  if (write) {
    withStoreLock(
      scope,
      () => {
        const savedAt = nowIso()
        for (const name of targets) {
          const snapshot = saveSkillLkgSnapshot(scope, name, entries[name], pinnedAt, savedAt, opts)
          if (snapshot) lkgSnapshots[name] = snapshot.snapshot
        }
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
            ...(Object.keys(lkgSnapshots).length > 0 ? { lkgSnapshots } : {}),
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
    lkgSnapshots,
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
  const nextLock: SkillLockFile = {
    format: SKILL_LOCK_FORMAT,
    schema: 1,
    skills: nextSkills,
    ...(read.lock.mcpTools !== undefined ? { mcpTools: read.lock.mcpTools } : {}),
  }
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

/* ------------------------------------------------- SPEC-42 MCP tool pinning */

function normalizeMcpServer(value: unknown): string {
  return typeof value === 'string' ? value.trim() : ''
}

function pushSnapshotTool(
  out: Map<string, McpToolSnapshotEntry>,
  server: unknown,
  raw: unknown,
): void {
  if (!plainObject(raw)) return
  const name =
    typeof raw.name === 'string' && raw.name.trim()
      ? raw.name.trim()
      : typeof raw.tool === 'string' && raw.tool.trim()
        ? raw.tool.trim()
        : ''
  const resolvedServer = normalizeMcpServer(raw.server) || normalizeMcpServer(server)
  if (!name || !resolvedServer) return
  const inputSchema =
    raw.inputSchema !== undefined
      ? raw.inputSchema
      : raw.input_schema !== undefined
        ? raw.input_schema
        : null
  out.set(`${resolvedServer}::${name}`, {
    server: resolvedServer,
    name,
    description: typeof raw.description === 'string' ? raw.description : '',
    inputSchema,
  })
}

/**
 * Parse an MCP `tools/list` snapshot in any of the accepted offline shapes:
 *   { server, tools: [...] }
 *   { servers: { name: { tools: [...] } } } | { servers: [{ name, tools: [...] }] }
 *   [{ server, name, description, inputSchema }, ...]
 */
export function parseMcpToolsSnapshot(rawText: string): McpToolSnapshotEntry[] {
  let parsed: unknown
  try {
    parsed = JSON.parse(rawText)
  } catch (err: unknown) {
    throw new Error(`invalid MCP tools snapshot JSON: ${errorMessage(err)}`)
  }
  const tools = new Map<string, McpToolSnapshotEntry>()
  if (Array.isArray(parsed)) {
    for (const item of parsed) pushSnapshotTool(tools, plainObject(item) ? item.server : undefined, item)
  } else if (plainObject(parsed)) {
    if (Array.isArray(parsed.tools) && typeof parsed.server === 'string') {
      for (const tool of parsed.tools) pushSnapshotTool(tools, parsed.server, tool)
    } else if (plainObject(parsed.servers)) {
      for (const [server, value] of Object.entries(parsed.servers)) {
        if (!plainObject(value) || !Array.isArray(value.tools)) continue
        for (const tool of value.tools) pushSnapshotTool(tools, server, tool)
      }
    } else if (Array.isArray(parsed.servers)) {
      for (const serverEntry of parsed.servers) {
        if (!plainObject(serverEntry) || !Array.isArray(serverEntry.tools)) continue
        for (const tool of serverEntry.tools) pushSnapshotTool(tools, serverEntry.name, tool)
      }
    } else if (Array.isArray(parsed.tools)) {
      for (const tool of parsed.tools) {
        pushSnapshotTool(tools, plainObject(tool) ? tool.server : undefined, tool)
      }
    }
  }
  return [...tools.values()].sort((a, b) => {
    const left = `${a.server}::${a.name}`
    const right = `${b.server}::${b.name}`
    return left.localeCompare(right)
  })
}

/** Compute schema and normalized-description digests for one MCP tool. */
export function computeMcpToolDigests(tool: Record<string, unknown> | McpToolSnapshotEntry): McpToolDigests {
  const record = plainObject(tool) ? tool : {}
  const name = typeof record.name === 'string' ? record.name : ''
  const description = typeof record.description === 'string' ? record.description : ''
  const inputSchema =
    record.inputSchema !== undefined
      ? record.inputSchema
      : record.input_schema !== undefined
        ? record.input_schema
        : null
  const schemaDigest = sha256Bytes(
    Buffer.from(
      canonicalJson({
        name,
        description,
        inputSchema: inputSchema === undefined ? null : inputSchema,
      }),
      'utf8',
    ),
  )
  const normalizedDescription = description.replace(/\s+/g, ' ').trim()
  const descriptionDigest = sha256Bytes(Buffer.from(normalizedDescription, 'utf8'))
  return { schemaDigest, descriptionDigest }
}

/** Pin/update MCP tools in `<store>/skills.lock.json`, preserving pinned skills. */
export function pinMcpTools(
  scope: string,
  snapshotText: string,
  { cwd = process.cwd(), home = os.homedir(), write = false }: PinMcpToolsOptions = {},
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
      entries: {} as Record<string, LockedMcpToolEntry>,
      mcpTools: {} as Record<string, LockedMcpToolEntry>,
      lock: null as SkillLockFile | null,
      skills: {} as Record<string, LockedSkillEntry>,
    }
  }
  let tools: McpToolSnapshotEntry[]
  try {
    tools = parseMcpToolsSnapshot(snapshotText)
  } catch (err: unknown) {
    return {
      ok: false,
      dryRun: !write,
      written: false,
      lockPath: file,
      error: errorMessage(err),
      pinned: [] as string[],
      entries: {} as Record<string, LockedMcpToolEntry>,
      mcpTools: {} as Record<string, LockedMcpToolEntry>,
      lock: read.lock ?? null,
      skills: read.lock?.skills ?? {},
    }
  }
  const pinnedAt = nowIso()
  const entries: Record<string, LockedMcpToolEntry> = {}
  for (const tool of tools) {
    const digests = computeMcpToolDigests(tool)
    entries[`${tool.server}::${tool.name}`] = {
      server: tool.server,
      tool: tool.name,
      schemaDigest: digests.schemaDigest,
      descriptionDigest: digests.descriptionDigest,
      pinnedAt,
    }
  }
  const base = read.lock ?? emptySkillLock()
  const mcpTools = { ...(base.mcpTools ?? {}), ...entries }
  const nextLock: SkillLockFile = {
    format: SKILL_LOCK_FORMAT,
    schema: 1,
    skills: { ...base.skills },
    mcpTools,
  }
  const pinned = Object.keys(entries).sort()
  const servers = [...new Set(tools.map((tool) => tool.server))].sort()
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
            event: 'mcp:tools-pinned',
            servers,
            tools: pinned,
            names: pinned,
            count: pinned.length,
            lock: file,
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
    pinned,
    entries,
    mcpTools,
    servers,
    lock: nextLock,
    skills: nextLock.skills,
  }
}

/**
 * Verify live/imported MCP tool definitions against `lock.mcpTools`.
 * A schema/description drift is always a critical `mcp-tool-rug-pull` failure.
 */
export function verifyMcpTools(
  scope: string,
  snapshotText: string,
  { cwd = process.cwd(), home = os.homedir(), preset }: VerifyMcpToolsOptions = {},
): McpToolVerification {
  const opts = { cwd, home }
  const resolvedPreset = normalizeSecurityPreset(preset) ?? DEFAULT_SECURITY_PRESET
  const permissive = resolvedPreset === 'permissive'
  const file = skillLockPath(scope, opts)
  const verified: string[] = []
  const drifted: string[] = []
  const unpinned: string[] = []
  const missing: string[] = []
  const issues: McpToolLockIssue[] = []
  const warnings: McpToolLockIssue[] = []
  const read = readSkillLock(scope, opts)
  if (!read.ok) {
    const issue: McpToolLockIssue = {
      code: 'skill-lock-corrupt',
      severity: 'critical',
      server: '',
      tool: '',
      detail: read.error ?? 'corrupt skill lockfile',
    }
    return {
      ok: false,
      lockExists: read.exists,
      lockPath: file,
      preset: resolvedPreset,
      verified,
      drifted,
      unpinned,
      missing,
      issues: [issue],
      warnings,
    }
  }
  let tools: McpToolSnapshotEntry[]
  try {
    tools = parseMcpToolsSnapshot(snapshotText)
  } catch (err: unknown) {
    const issue: McpToolLockIssue = {
      code: 'mcp-tool-snapshot-invalid',
      severity: 'high',
      server: '',
      tool: '',
      detail: errorMessage(err),
    }
    return {
      ok: false,
      lockExists: read.exists,
      lockPath: file,
      preset: resolvedPreset,
      verified,
      drifted,
      unpinned,
      missing,
      issues: [issue],
      warnings,
    }
  }
  const lockedTools = read.lock?.mcpTools ?? {}
  const snapshotKeys = new Set<string>()
  let blocking = 0
  for (const tool of tools) {
    const key = `${tool.server}::${tool.name}`
    snapshotKeys.add(key)
    const actual = computeMcpToolDigests(tool)
    const locked = lockedTools[key]
    if (!locked) {
      unpinned.push(key)
      const issue: McpToolLockIssue = {
        code: 'mcp-tool-unpinned',
        severity: 'high',
        server: tool.server,
        tool: tool.name,
        expected: null,
        actual: actual.schemaDigest,
        detail: `MCP tool "${key}" is not pinned in skills.lock.json`,
      }
      issues.push(issue)
      if (permissive) warnings.push(issue)
      else blocking += 1
      continue
    }
    const schemaChanged = locked.schemaDigest !== actual.schemaDigest
    const descriptionChanged = locked.descriptionDigest !== actual.descriptionDigest
    if (schemaChanged || descriptionChanged) {
      drifted.push(key)
      const changed = schemaChanged ? 'schema' : 'description'
      const issue: McpToolLockIssue = {
        code: 'mcp-tool-rug-pull',
        severity: 'critical',
        server: tool.server,
        tool: tool.name,
        expected: schemaChanged ? locked.schemaDigest : locked.descriptionDigest,
        actual: schemaChanged ? actual.schemaDigest : actual.descriptionDigest,
        detail:
          `MCP tool "${key}" definition changed since pinning (${changed} digest mismatch` +
          `${schemaChanged && descriptionChanged ? '; description also changed' : ''})`,
      }
      issues.push(issue)
      blocking += 1
      continue
    }
    verified.push(key)
  }
  for (const key of Object.keys(lockedTools).sort()) {
    if (snapshotKeys.has(key)) continue
    const locked = lockedTools[key]
    missing.push(key)
    const issue: McpToolLockIssue = {
      code: 'mcp-tool-missing',
      severity: 'medium',
      server: locked.server,
      tool: locked.tool,
      expected: locked.schemaDigest,
      actual: null,
      detail: `pinned MCP tool "${key}" is missing from the snapshot`,
    }
    issues.push(issue)
    warnings.push(issue)
  }
  return {
    ok: blocking === 0,
    lockExists: read.exists,
    lockPath: file,
    preset: resolvedPreset,
    verified,
    drifted,
    unpinned,
    missing,
    issues,
    warnings,
  }
}
