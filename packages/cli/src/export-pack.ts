/**
 * WorkBuddy and generic adapter pack packaging (zip helpers and command).
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { INDEX_SKILL, MEMORY_SKILL, appendCleanupFailure, descriptionOf, generateMemorySkill, renderMemorySkill, selectTargets, targetRoot, tierOf, unusableSkill } from './export.js'
import { allAdapters } from './adapters.js'
import { activeMemory, lifecycleOf } from './lifecycle.js'
import { appendLedger, layout, listSkills, readMemory, readSkill, skillDir, withStoreLock } from './store.js'
import { exists, sha256, sha256Bytes } from './util.js'
import { createZip } from './zip.js'
import { EXIT_CODES, KERNEL_ROOT, VERSION, die, finish, loadConfig, out, resolvedScope } from './cli-core.js'
import { SKILL_NAME, ValidationError } from './validate.js'
import { discoverProjectRoot } from './scope.js'
import { revocationTimeOf, revocationUpdatedAt, teamForConfig, writeTeamStateCache } from './team.js'
import type { TeamRevoked } from './team.js'
import { preflightLocalSkillClosure, preflightLocalSkillLock, preflightLocalSkillQuarantine, preflightTeamHostExport, teamSkillContentDigest } from './skill-admission.js'
import { MAX_PACKAGE_BYTES, MAX_PACKAGE_FILES, computeSkillPackage, packageDigestFromFiles } from './skill-package.js'
import type { PackageFileInput } from './skill-package.js'
import type { AdapterPack } from './adapters-catalog.js'
import type { ZipEntryInput } from './zip.js'
import type { CliFlags } from './types.js'

interface PackTeamLike {
  configured?: boolean
  usable?: boolean
  root?: string | null
  roots?: string[]
  policy?: unknown
  policyHash?: string | null
  problems?: unknown
  skills?: Array<{ name: string; dir: string; text: string; packageDigest?: string | null; mandatory?: boolean; kind?: string; version?: string | null }>
  revoked?: TeamRevoked[]
  blocked?: Array<{ name: string; kind?: string; reason?: string }>
  manifest?: { id?: string | null; version?: string | null; publishedAt?: string | null; digest?: string | null; governed?: Record<string, { version?: string | null }>; tombstones?: TeamRevoked[]; revokedVersions?: TeamRevoked[] } | null
  [key: string]: unknown
}

interface PackManifestFile {
  name: string
  kind?: string
  skill?: string
  level?: string
  packageDigest?: string | null
  zipSha256?: string
  skillSha256?: string | null
  version?: string | null
  cleanupFailed?: boolean
  error?: string | null
}

interface PackManifestRevocation {
  name: string
  version?: string | null
  sha256?: string | null
  packageDigest?: string | null
  revokedAt?: string | null
  since?: string | null
  reason?: string | null
  status?: string
}

interface PackManifestLike {
  format?: string
  schema?: number
  pack?: string
  scope?: string
  teamId?: string | null
  manifestVersion?: string | null
  policyHash?: string | null
  manifestDigest?: string | null
  generatedAt?: string | null
  lastUpdated?: string | null
  revoked?: PackManifestRevocation[]
  files?: PackManifestFile[]
  [key: string]: unknown
}

interface RemovedZip {
  name: string
  kind: string
  action: string
  bytes: number
  applied: boolean
  error?: string
  cleanupFailed?: boolean
  skill?: string
}

interface ZipFileEntry {
  name: string
  kind: string
  buffer: Buffer
  skill?: string
  level?: string
  packageDigest?: string | null
  skillSha256?: string | null
  version?: string | null
}

interface PackCandidate {
  name: string
  dir: string
  level: string
  skill: { text: string; packageDigest?: string | null; version?: string | null }
}

interface StaleRemoval {
  name: string
  kind: string
  file: string
  action: string
  bytes: number
  applied: boolean
  error?: string
  cleanupFailed?: boolean
  skill?: string
}

export interface PackRevocationFinding {
  pack: string
  skill: string
  manifestPath: string
  zipFile: string
  warning: string
  [key: string]: unknown
}

export interface PackManifestSelfCheck {
  manifestPath: string
  manifest: PackManifestLike | null
  revoked: PackManifestRevocation[]
  generatedAt: string | null
  lastUpdated: string | null
  manifestDigest: string | null
  manifestDigestValid: boolean | null
  mayBeStale: boolean
  revocationState: string
  warnings: string[]
}

export interface PackLocationRecord {
  pack: string
  outDir: string
  manifestPath: string
  custom: boolean
  teamId: string | null
  generatedAt: string | null
  manifestDigest: string | null
}

function packDescriptor(pack: string, cwd: string): AdapterPack | null {
  return allAdapters({ cwd, kernelRoot: KERNEL_ROOT })
    .map((adapter) => adapter.pack)
    .find((descriptor) => descriptor?.id === pack) ?? null
}

/**
 * A pack descriptor may come from a third-party adapter manifest
 * (`NEBIS_ADAPTERS`), so its strings are input, not configuration. `id` names
 * the output directory and `instruction.name` a file inside it; both used to be
 * joined without any check, so `../../x.zip` wrote outside the export directory.
 */
const PACK_ID = /^[a-z0-9][a-z0-9._-]{0,63}$/i
const PACK_FILE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/

function packSegmentsProblem(segments: unknown, base: string): string | null {
  if (!Array.isArray(segments) || segments.length === 0) return 'must be a non-empty array of path segments'
  for (const segment of segments as unknown[]) {
    if (typeof segment !== 'string' || segment === '' || segment === '.' || segment === '..' ||
        segment.includes('/') || segment.includes('\\') || segment.includes('\0')) {
      return `contains an unusable path segment: ${JSON.stringify(segment)}`
    }
  }
  const resolved = path.resolve(base, ...(segments as string[]))
  const relative = path.relative(path.resolve(base), resolved)
  if (relative.startsWith('..') || path.isAbsolute(relative)) return 'resolves outside the builtin directory'
  return null
}

function packDescriptorProblem(descriptor: AdapterPack): string | null {
  if (typeof descriptor.id !== 'string' || !PACK_ID.test(descriptor.id)) {
    return `pack id ${JSON.stringify(descriptor.id)} is not a single safe path segment`
  }
  if (descriptor.instruction !== undefined) {
    const instruction = descriptor.instruction
    if (!instruction || typeof instruction !== 'object' || typeof instruction.name !== 'string' || !PACK_FILE.test(instruction.name)) {
      return `instruction.name ${JSON.stringify(instruction?.name)} is not a single safe file name`
    }
    const problem = packSegmentsProblem(instruction.source, path.join(KERNEL_ROOT, 'builtin'))
    if (problem) return `instruction.source ${problem}`
  }
  if (descriptor.builtinSkill !== undefined) {
    const builtin = descriptor.builtinSkill
    if (!builtin || typeof builtin !== 'object' || typeof builtin.name !== 'string' || !SKILL_NAME.test(builtin.name)) {
      return `builtinSkill.name ${JSON.stringify(builtin?.name)} is not a skill name`
    }
    const problem = packSegmentsProblem(builtin.dir, path.join(KERNEL_ROOT, 'builtin'))
    if (problem) return `builtinSkill.dir ${problem}`
  }
  return null
}

function packYamlValue(value: unknown): string {
  const text = String(value ?? '').replace(/\s+/g, ' ').trim()
  return /^[A-Za-z0-9\u4e00-\u9fff][^:#\n]*$/.test(text) ? text : JSON.stringify(text)
}

/**
 * The uploaded archive is a derived copy: a host importer may ask for extra
 * frontmatter fields while the source skill in the store stays untouched. The
 * host's field list lives in adapter metadata (`adapter.pack.frontmatter`).
 */
function packSkillText(text: unknown, name: string, descriptor: AdapterPack): string {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n/.exec(String(text ?? ''))
  if (!match) return String(text ?? '')
  const body = String(text).slice(match[0].length)
  const lines = match[1].split(/\r?\n/)
  const hasKey = (key: string) => lines.some((line) => line.startsWith(`${key}:`))
  const description = descriptionOf(text, null) || lines.find((line) => line.startsWith('description:'))?.slice('description:'.length).trim() || name
  const fields = Array.isArray(descriptor.frontmatter) ? descriptor.frontmatter : []
  for (const [key, source] of fields) {
    if (hasKey(key)) continue
    const value =
      source === 'name'
        ? name
        : source === 'description'
          ? description
          : source === 'packageVersion'
            ? VERSION
            : source
    lines.push(`${key}: ${packYamlValue(value)}`)
  }
  return `---\n${lines.join('\n')}\n---\n${body}`
}

function collectSkillEntries(
  skillRoot: string,
  name: string,
  { transform = true, descriptor, expectedPackageDigest = null }: { transform?: boolean; descriptor: AdapterPack; expectedPackageDigest?: string | null },
): ZipEntryInput[] {
  const rootStat = fs.lstatSync(skillRoot)
  if (rootStat.isSymbolicLink()) {
    throw new Error(`symlinked skill directory is not allowed in a skill pack: ${name}`)
  }
  if (!rootStat.isDirectory()) {
    throw new Error(`skill path is not a directory: ${name}`)
  }
  const root = skillRoot
  const entries: ZipEntryInput[] = []
  const originalFiles: PackageFileInput[] = []
  let totalBytes = 0
  const walk = (dir: string, rel: string): void => {
    const names = fs.readdirSync(dir).sort()
    for (const entryName of names) {
      const full = path.join(dir, entryName)
      const relName = rel ? `${rel}/${entryName}` : entryName
      const stat = fs.lstatSync(full)
      if (stat.isSymbolicLink()) throw new Error(`symlinked file is not allowed in a skill pack: ${relName}`)
      if (stat.isDirectory()) {
        walk(full, relName)
      } else if (stat.isFile()) {
        if (entries.length >= MAX_PACKAGE_FILES) {
          throw new Error(`skill pack exceeds file limit (${MAX_PACKAGE_FILES} files)`)
        }
        totalBytes += stat.size
        if (totalBytes > MAX_PACKAGE_BYTES) {
          throw new Error(`skill pack exceeds byte limit (${MAX_PACKAGE_BYTES} bytes)`)
        }
        let data = fs.readFileSync(full)
        originalFiles.push({ path: relName, data })
        if (transform && relName === 'SKILL.md') {
          data = Buffer.from(packSkillText(data.toString('utf8'), name, descriptor), 'utf8')
        }
        entries.push({ name: relName, data })
      } else {
        throw new Error(`unsupported file type in skill pack: ${relName}`)
      }
    }
  }
  walk(root, '')
  if (!entries.some((entry) => entry.name === 'SKILL.md')) {
    throw new Error(`skill ${name} has no SKILL.md`)
  }
  if (expectedPackageDigest) {
    const actual = packageDigestFromFiles(originalFiles)
    if (actual !== expectedPackageDigest) {
      throw new Error(`skill package changed after admission (${actual} != ${expectedPackageDigest})`)
    }
  }
  return entries
}

function skillZip(name: string, skillRoot: string, descriptor: AdapterPack, expectedPackageDigest: string | null = null): Buffer {
  // One skill per archive. Verified by a real host importer: a root-level
  // SKILL.md with sibling references/ uploads and installs under its skill dir.
  return createZip(collectSkillEntries(skillRoot, name, { descriptor, expectedPackageDigest }))
}

function packPathError(target: string, base: string, { checkBase = false }: { checkBase?: boolean } = {}): string | null {
  const entry = path.resolve(base)
  const destination = path.resolve(target)
  if (checkBase) {
    const baseStat = fs.lstatSync(entry, { throwIfNoEntry: false })
    if (baseStat?.isSymbolicLink()) return `refusing symlinked output path: ${entry}`
    if (baseStat && !baseStat.isDirectory()) return `refusing non-directory output path: ${entry}`
  }
  const relative = path.relative(entry, destination)
  // This used to `return null` (meaning "no error") for an escaping path, which
  // let the write continue outside the export directory. Escaping is an error.
  if (relative.startsWith('..') || path.isAbsolute(relative)) {
    return `refusing output path outside ${entry}: ${destination}`
  }
  let cursor = entry
  for (const segment of relative.split(path.sep).filter(Boolean)) {
    cursor = path.join(cursor, segment)
    const stat = fs.lstatSync(cursor, { throwIfNoEntry: false })
    if (!stat) break
    if (stat.isSymbolicLink()) return `refusing symlinked output path: ${cursor}`
    if (stat.isDirectory()) continue
    return `refusing non-directory output path: ${cursor}`
  }
  return null
}

function packOutputFileError(file: string): string | null {
  const stat = fs.lstatSync(file, { throwIfNoEntry: false })
  if (!stat) return null
  if (stat.isSymbolicLink()) return `refusing symlinked output file: ${file}`
  if (!stat.isFile()) return `refusing non-regular output file: ${file}`
  if (stat.nlink > 1) return `refusing hard-linked output file: ${file}`
  return null
}

function canonicalJson(value: unknown): string {
  return JSON.stringify(value, (_key, v: unknown) => {
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      const record = v as Record<string, unknown>
      return Object.fromEntries(Object.keys(record).sort().map((key) => [key, record[key]]))
    }
    return v
  })
}

/** Self-describing digest of a pack manifest (excludes manifestDigest itself). */
export function packManifestDigest(manifest: Record<string, unknown>): string {
  const { manifestDigest: _ignored, ...rest } = manifest
  return sha256(canonicalJson(rest))
}

function packLocationsPath(storeRoot: string): string {
  return path.join(storeRoot, 'exports', 'pack-locations.json')
}

export function readPackLocations(storeRoot: string): PackLocationRecord[] {
  try {
    const parsed = JSON.parse(fs.readFileSync(packLocationsPath(storeRoot), 'utf8'))
    const list = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.packs) ? parsed.packs : []
    return list.filter((item: unknown): item is PackLocationRecord => Boolean(item && typeof item === 'object' && typeof (item as PackLocationRecord).outDir === 'string'))
  } catch {
    return []
  }
}

function recordPackLocation(storeRoot: string, record: PackLocationRecord): void {
  try {
    const existing = readPackLocations(storeRoot)
    const key = `${record.pack}\u0000${path.resolve(record.outDir)}`
    const merged = new Map(existing.map((item) => [`${item.pack}\u0000${path.resolve(item.outDir)}`, item]))
    merged.set(key, record)
    const file = packLocationsPath(storeRoot)
    fs.mkdirSync(path.dirname(file), { recursive: true })
    const tmp = `${file}.tmp-${process.pid}-${Date.now().toString(36)}`
    fs.writeFileSync(tmp, `${JSON.stringify({ schema: 1, packs: [...merged.values()] }, null, 2)}\n`, 'utf8')
    fs.renameSync(tmp, file)
  } catch {
    /* location registry is advisory; the pack manifest itself still carries the snapshot */
  }
}

function snapshotRevocations(team: PackTeamLike): PackManifestRevocation[] {
  const entries: TeamRevoked[] = Array.isArray(team.revoked) ? team.revoked : []
  return entries.map((entry) => ({
    name: entry.name,
    version: entry.version ?? null,
    sha256: entry.sha256 ?? null,
    packageDigest: entry.packageDigest ?? null,
    revokedAt: revocationTimeOf(entry),
    since: entry.since ?? null,
    reason: entry.reason ?? null,
    status: entry.status === 'tombstone' ? 'tombstone' : 'revoked',
  }))
}

function mergePackRevocations(primary: PackManifestRevocation[], extra: PackManifestRevocation[]): PackManifestRevocation[] {
  const out = new Map<string, PackManifestRevocation>()
  for (const entry of [...primary, ...extra]) {
    if (!entry || typeof entry.name !== 'string') continue
    const key = [entry.name, entry.version ?? '', entry.sha256 ?? '', entry.packageDigest ?? '', entry.status ?? 'revoked'].join('|')
    if (!out.has(key)) out.set(key, entry)
  }
  return [...out.values()]
}

function lastUpdatedOf(revoked: PackManifestRevocation[], fallback: string): string {
  let best: string | null = null
  let bestMs = -Infinity
  for (const entry of revoked) {
    const time = typeof entry.revokedAt === 'string' && entry.revokedAt ? entry.revokedAt : typeof entry.since === 'string' && entry.since ? entry.since : null
    if (!time) continue
    const ms = Date.parse(time)
    if (Number.isFinite(ms) && ms > bestMs) {
      bestMs = ms
      best = time
    }
  }
  return best ?? fallback
}

function buildPackManifest(fields: {
  prior?: PackManifestLike | null
  pack: string
  scope: string
  team: PackTeamLike
  files: PackManifestFile[]
  revoked?: PackManifestRevocation[]
  generatedAt?: string
  preservePolicy?: boolean
}): PackManifestLike {
  const generatedAt = fields.generatedAt ?? new Date().toISOString()
  const currentRevoked = snapshotRevocations(fields.team)
  const activeNames = new Set((fields.team.skills ?? []).map((skill) => skill?.name).filter((name): name is string => typeof name === 'string'))
  // A legacy name-level revocation from a prior manifest must not keep
  // matching a newer published version of the same skill. Version/digest
  // tombstones still match their old artifacts and are kept.
  const priorRevoked = (fields.revoked ?? []).filter((entry) => {
    if (!entry || typeof entry.name !== 'string') return false
    const nameLevel = entry.status !== 'tombstone' && !entry.version && !entry.sha256 && !entry.packageDigest
    return !(nameLevel && activeNames.has(entry.name))
  })
  const revoked = mergePackRevocations(priorRevoked, currentRevoked)
  const manifest: PackManifestLike = {
    format: 'nebis-export-pack/v1',
    schema: 1,
    pack: fields.pack,
    scope: fields.scope,
    teamId: fields.team.manifest?.id ?? fields.prior?.teamId ?? null,
    manifestVersion: fields.preservePolicy
      ? fields.prior?.manifestVersion ?? fields.team.manifest?.version ?? null
      : fields.team.manifest?.version ?? null,
    policyHash: fields.preservePolicy
      ? fields.prior?.policyHash ?? fields.team.policyHash ?? null
      : fields.team.policyHash ?? null,
    manifestDigest: null,
    generatedAt,
    lastUpdated: lastUpdatedOf(revoked, generatedAt),
    revoked,
    files: fields.files,
  }
  manifest.manifestDigest = packManifestDigest(manifest as Record<string, unknown>)
  return manifest
}

function writeBufferAtomic(file: string, buffer: Buffer): void {
  const tmp = `${file}.tmp-${process.pid}-${Math.random().toString(36).slice(2, 8)}`
  try {
    fs.writeFileSync(tmp, buffer, { mode: 0o644 })
    fs.renameSync(tmp, file)
  } catch (err) {
    try {
      fs.rmSync(tmp, { force: true })
    } catch {
      /* nothing useful to do while unwinding */
    }
    throw err
  }
}

function readPackManifest(outDir: string): PackManifestLike | null {
  const manifestPath = path.join(outDir, 'pack-manifest.json')
  if (!fs.existsSync(manifestPath)) return null
  try {
    const parsed = JSON.parse(fs.readFileSync(manifestPath, 'utf8'))
    return parsed && typeof parsed === 'object' ? parsed : null
  } catch {
    return null
  }
}

function writePackManifestFile(outDir: string, manifest: unknown): void {
  const manifestPath = path.join(outDir, 'pack-manifest.json')
  const manifestErr = packOutputFileError(manifestPath)
  if (manifestErr) die(manifestErr, 5)
  writeBufferAtomic(manifestPath, Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`, 'utf8'))
}

export function cmdExportPack(flags: CliFlags, cwd: string) {
  const home = os.homedir()
  const pack = String(flags.pack ?? '').trim()
  const descriptor = pack ? packDescriptor(pack, cwd) : null
  if (!descriptor) {
    const known = allAdapters({ cwd, kernelRoot: KERNEL_ROOT })
      .map((adapter) => adapter.pack?.id)
      .filter(Boolean)
    die(`unknown --pack: ${pack || '(empty)'} (known: ${known.join(', ') || 'none'})`, 2)
  }
  if (flags.tool !== undefined || flags.all || flags.uninstall) {
    die('--pack cannot be combined with --tool, --all or --uninstall', 2)
  }
  const descriptorProblem = packDescriptorProblem(descriptor)
  if (descriptorProblem) die(`refusing pack descriptor: ${descriptorProblem}`, 2)
  const selectedSkill = flags.skill === undefined ? null : String(flags.skill).trim()
  if (selectedSkill !== null && !SKILL_NAME.test(selectedSkill)) {
    die(`invalid --skill: ${flags.skill} (expected lowercase letters, digits, hyphens; max 64)`, 2)
  }
  // `--pack` has always defaulted to the user scope; an explicit --scope goes
  // through the same resolver as every other command, so project scope in the
  // home directory is refused here too (it used to point at the user store and
  // still label the result `project`).
  const scope = flags.scope === undefined ? 'user' : resolvedScope(flags, cwd)
  const base = scope === 'project' ? discoverProjectRoot(cwd, { home }) : cwd
  const storeRoot = layout(scope, { cwd: base, home }).root
  const storeExists = exists(storeRoot)
  if (selectedSkill !== null && !storeExists) {
    die(`--skill ${selectedSkill} requires an initialized ${scope} store at ${storeRoot}`, 2)
  }

  const customOut = flags.out !== undefined
  const outDir = customOut
    ? path.resolve(cwd, flags.out as string)
    : path.join(layout(scope, { cwd: base, home }).exports, descriptor.id)
  const safetyBase = customOut ? path.dirname(outDir) : storeRoot
  const dirError = packPathError(outDir, safetyBase, { checkBase: customOut })
  if (dirError) die(dirError, 5)
  const priorManifest = readPackManifest(outDir)
  const priorManifestFiles = Array.isArray(priorManifest?.files)
    ? priorManifest.files.filter((item) => item && typeof item.name === 'string')
    : []

  const config = loadConfig(base, home)
  // Resolve the team source for the preflight in every scope so a user-scope
  // pack cannot re-export a same-named local copy of a team-denied/revoked
  // skill (POLICY-010 / SPEC-26 REVOCATION-001). `teamForPack` still decides
  // which team skills are packed into a user-scope archive (none).
  const preflightTeam: PackTeamLike = teamForConfig(config, { cwd: base, home })
  const teamForPack: PackTeamLike = scope === 'project'
    ? preflightTeam
    : { ...preflightTeam, skills: [] }
  // SPEC-32/SPEC-33: pack writes are gated by the same local quarantine and
  // skill-lock preflights as host exports. There is no --force bypass.
  const localLockPreflight = preflightLocalSkillLock({
    config,
    scope,
    cwd: base,
    home,
    source: 'export-pack',
  })
  const localQuarantinePreflight = preflightLocalSkillQuarantine({
    config,
    scope,
    cwd: base,
    home,
    source: 'export-pack',
  })
  const localClosurePreflight = preflightLocalSkillClosure({
    config,
    scope,
    cwd: base,
    home,
    source: 'export-pack',
  })
  const localLockRefusal = Boolean(flags.write && !localLockPreflight.ok)
  const localQuarantineRefusal = Boolean(flags.write && !localQuarantinePreflight.ok)
  const localClosureRefusal = Boolean(flags.write && !localClosurePreflight.ok)
  if (localLockRefusal || localQuarantineRefusal || localClosureRefusal) {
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
    const refusalMessage = localQuarantineRefusal
      ? `local skill quarantine refused: ${localQuarantinePreflight.quarantined.join(', ') || 'quarantined skill'} (skill-quarantined)`
      : localClosureRefusal
        ? `local skill dependency closure refused: ${localClosurePreflight.denied.join(', ') || 'skill'} ` +
          `(${localClosureCodes.join(', ') || 'dependency-node-missing'})`
        : `local skill lock refused: ${localLockNames.join(', ') || 'skills.lock.json'} ` +
          `(${localLockIssueCodes.join(', ') || 'skill-lock-drift'})`
    if (flags.write && storeExists) {
      const record = localQuarantineRefusal
        ? localQuarantinePreflight.ledgerRecord ?? localClosurePreflight.ledgerRecord ?? localLockPreflight.ledgerRecord
        : localClosureRefusal
          ? localClosurePreflight.ledgerRecord ?? localLockPreflight.ledgerRecord
          : localLockPreflight.ledgerRecord
      if (record) {
        try {
          withStoreLock(
            scope,
            () => {
              appendLedger(scope, record, { cwd: base, home })
            },
            { cwd: base, home },
          )
        } catch (err) {
          die((err as Error).message, 3)
        }
      }
    }
    finish(
      {
        pack,
        scope,
        dryRun: !flags.write,
        outDir,
        skillTrust: null,
        admissionResult: null,
        revocationUpdatedAt: revocationUpdatedAt(
          Array.isArray(preflightTeam.revoked) ? (preflightTeam.revoked as TeamRevoked[]) : [],
        ),
        memory: { entries: 0, rendered: 0, included: false },
        files: [],
        skipped: [],
        warnings: [],
        localSkillLock: localLockPreflight,
        localSkillQuarantine: localQuarantinePreflight,
        localSkillClosure: localClosurePreflight,
      },
      flags.json,
      [
        localQuarantineRefusal
          ? 'export --pack refused — local skill quarantine'
          : localClosureRefusal
            ? 'export --pack refused — local skill dependency closure'
            : 'export --pack refused — local skill lock',
        `scope: ${scope}`,
        `outDir: ${outDir}`,
        ...(localLockRefusal ? [`local skill lock: refused (${localLockIssueCodes.join(', ') || 'skill-lock-drift'})`] : []),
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
      ].join('\n'),
      { code: EXIT_CODES.REFUSED, error: refusalMessage },
    )
    return
  }
  const preflight = preflightTeamHostExport({ config, scope, cwd: base, home, source: 'export-pack', team: preflightTeam })
  if (preflight.applicable && !preflight.blocking.ok) {
    const refusalNames = [
      ...new Set([
        ...preflight.blocking.deniedSkills,
        ...preflight.blocking.unknownSkills,
        ...(((preflight.blocking as { revokedSkills?: string[] }).revokedSkills) ?? []),
      ]),
    ]
    const teamRevokedEntries: TeamRevoked[] = Array.isArray(preflightTeam.revoked) ? preflightTeam.revoked : []
    const pruneZipNames = [
      ...new Set([
        ...refusalNames,
        ...teamRevokedEntries.map((item) => item.name),
        ...((teamForPack.blocked ?? []).map((item) => item.name)),
      ]),
    ]
    const removedOnRefusal: RemovedZip[] = []
    const failedOnRefusal: RemovedZip[] = []
    if (flags.write && fs.existsSync(outDir)) {
      for (const skillName of pruneZipNames) {
        const staleZip = path.join(outDir, `${skillName}.zip`)
        if (!fs.existsSync(staleZip)) continue
        const fileError = packOutputFileError(staleZip)
        if (fileError) {
          failedOnRefusal.push({
            name: `${skillName}.zip`,
            kind: 'team-skill',
            skill: skillName,
            action: 'error',
            bytes: 0,
            applied: false,
            error: fileError,
            cleanupFailed: true,
          })
          continue
        }
        try {
          fs.rmSync(staleZip, { force: true })
          removedOnRefusal.push({ name: `${skillName}.zip`, kind: 'team-skill', skill: skillName, action: 'remove', bytes: 0, applied: true })
        } catch (err) {
          failedOnRefusal.push({
            name: `${skillName}.zip`,
            kind: 'team-skill',
            skill: skillName,
            action: 'error',
            bytes: 0,
            applied: false,
            error: (err as Error).message,
            cleanupFailed: true,
          })
        }
      }
    }
    // A refusal deletes denied/revoked zips. Keep the manifest in step with what
    // was actually removed from disk (never drop files that failed to delete),
    // and preserve the prior manifest's policy metadata so remaining legacy
    // packs are not misattributed to the refused policy.
    if (flags.write && priorManifest && (removedOnRefusal.length > 0 || failedOnRefusal.length > 0)) {
      const removedZipNames = new Set(removedOnRefusal.map((item) => item.name))
      const failedByName = new Map(failedOnRefusal.map((item) => [item.name, item]))
      const remaining = priorManifestFiles
        .filter((item) => !removedZipNames.has(item.name))
        .map((item) => failedByName.has(item.name)
          ? { ...item, cleanupFailed: true, error: failedByName.get(item.name)?.error ?? 'cleanup failed' }
          : item)
      for (const failed of failedOnRefusal) {
        if (remaining.some((item) => item.name === failed.name)) continue
        remaining.push({
          name: failed.name,
          kind: 'team-skill',
          skill: failed.skill ?? failed.name.replace(/\.zip$/, ''),
          level: 'team',
          packageDigest: null,
          zipSha256: undefined,
          cleanupFailed: true,
          error: failed.error ?? 'cleanup failed',
        })
      }
      const updated = buildPackManifest({
        prior: priorManifest,
        pack,
        scope,
        team: preflightTeam,
        files: remaining,
        revoked: Array.isArray(priorManifest.revoked) ? priorManifest.revoked : [],
        preservePolicy: true,
      })
      writePackManifestFile(outDir, updated)
    }
    const refusalMessage =
      `team skill admission refused: ${refusalNames.join(', ') || 'team source'} ` +
      `(${preflight.blocking.blockingReasons.join(', ') || 'unknown'})`
    if (flags.write && storeExists) {
      try {
        withStoreLock(
          scope,
          () => {
            appendLedger(scope, preflight.ledgerRecord, { cwd: base, home })
            if (preflightTeam.usable) writeTeamStateCache({ cwd: base, home, team: preflightTeam })
          },
          { cwd: base, home },
        )
      } catch (err) {
        die((err as Error).message, 3)
      }
      for (const failed of failedOnRefusal) {
        appendCleanupFailure(
          scope,
          {
            event: 'skill:cleanup-failed',
            target: pack,
            skill: failed.skill ?? failed.name.replace(/\.zip$/, ''),
            dest: path.join(outDir, failed.name),
            reason: failed.error ?? 'cleanup failed',
            code: 'ERR_CLEANUP_FAILED',
            cleanupKind: 'pack-zip',
          },
          { cwd: base, home },
        )
      }
    }
    finish(
      {
        pack,
        scope,
        dryRun: !flags.write,
        outDir,
        skillTrust: preflight.skillTrust,
        admissionResult: preflight.skillTrust?.admissionResult ?? null,
        revocationUpdatedAt: revocationUpdatedAt(teamRevokedEntries),
        memory: { entries: 0, rendered: 0, included: false },
        files: [...removedOnRefusal, ...failedOnRefusal],
        skipped: [],
        warnings: [
          ...(removedOnRefusal.length > 0 ? ['removed stale zip packs for denied/revoked skills; host caches may retain previously uploaded zip packs until re-uploaded/reloaded'] : []),
          ...failedOnRefusal.map((item) => `cleanup failed for ${item.name}: ${item.error}; manifest entry retained`),
        ],
      },
      flags.json,
      [
        `export --pack refused — team admission gate`,
        `scope: ${scope}`,
        `outDir: ${outDir}`,
        `team trust: refused (${preflight.skillTrust.summary.admitted}/${preflight.skillTrust.summary.total} admitted)`,
        `refused: ${refusalMessage}`,
        ...failedOnRefusal.map((item) => `cleanup failed: ${item.name}: ${item.error}`),
      ].join('\n'),
      { code: EXIT_CODES.REFUSED, error: refusalMessage },
    )
    return
  }

  const warnings: string[] = []
  const skipped: Array<{ skill: string; reason: string }> = []
  const packContentDrift: Array<{ skill: string; expected: string | null; actual: string | null }> = []
  const zipFiles: ZipFileEntry[] = []
  let memorySummary = { entries: 0, rendered: 0, included: false }

  const addZip = (name: string, kind: string, buffer: Buffer, meta: { skill?: string; level?: string; packageDigest?: string | null; skillSha256?: string | null; version?: string | null } = {}) => {
    zipFiles.push({ name, kind, buffer, ...meta })
  }

  const builtinName = descriptor.builtinSkill?.name ?? null
  const includeBuiltin = selectedSkill === null || selectedSkill === builtinName
  const includeMemory = selectedSkill === null || selectedSkill === MEMORY_SKILL
  const includeStore =
    selectedSkill === null || (selectedSkill !== builtinName && selectedSkill !== MEMORY_SKILL)

  if (includeBuiltin && descriptor.builtinSkill?.name && Array.isArray(descriptor.builtinSkill.dir)) {
    const name = descriptor.builtinSkill.name
    const builtinDir = path.join(KERNEL_ROOT, 'builtin', ...descriptor.builtinSkill.dir)
    try {
      addZip(`${name}.zip`, 'builtin-skill', skillZip(name, builtinDir, descriptor))
    } catch (err) {
      if (selectedSkill === name) die(`cannot pack ${name}: ${(err as Error).message}`, 2)
      skipped.push({ skill: name, reason: (err as Error).message })
      warnings.push(`${name}: ${(err as Error).message}`)
    }
  }

  if (!storeExists) {
    warnings.push(`store not initialized at ${storeRoot}; packed the builtin skill only (run nebis init --scope ${scope} to include memory and store skills)`)
    skipped.push({ skill: MEMORY_SKILL, reason: 'store not initialized' })
  } else {
    if (includeMemory) {
      const rendered = renderMemorySkill(scope, { cwd: base, home })
      memorySummary = {
        entries: rendered.entries,
        rendered: rendered.rendered ?? 0,
        included: false,
      }
      if (rendered.error) {
        skipped.push({ skill: MEMORY_SKILL, reason: rendered.error })
        warnings.push(`${MEMORY_SKILL}: ${rendered.error}`)
      } else if (rendered.text) {
        memorySummary.included = true
        const entries = [
          { name: 'SKILL.md', data: Buffer.from(packSkillText(rendered.text, MEMORY_SKILL, descriptor), 'utf8') },
        ]
        addZip(`${MEMORY_SKILL}.zip`, 'memory-skill', createZip(entries))
      } else if (selectedSkill === MEMORY_SKILL) {
        skipped.push({ skill: MEMORY_SKILL, reason: 'no active memory entries' })
        warnings.push(`${MEMORY_SKILL}: no active memory entries`)
      } else {
        skipped.push({ skill: MEMORY_SKILL, reason: 'no active memory entries' })
      }
    }
    if (includeStore) {
      const owned = listSkills(scope, { cwd: base, home })
      const team = teamForPack
      const admittedNames = preflight.skillTrust
        ? new Set(preflight.skillTrust.skills.filter((s: { admission?: string }) => s.admission === 'admitted').map((s: { skill?: string }) => s.skill))
        : null
      const admittedTeamSkills = admittedNames
        ? (team.skills ?? []).filter((skill) => admittedNames.has(skill.name))
        : (team.skills ?? [])
      const mandatoryTeamNames = new Set(
        admittedTeamSkills.filter((skill) => skill.mandatory === true || skill.kind === 'policy').map((skill) => skill.name),
      )
      const candidates: PackCandidate[] = []
      const seen = new Set()
      for (const name of owned) {
        if (name === MEMORY_SKILL || name === builtinName || mandatoryTeamNames.has(name)) continue
        seen.add(name)
        const skill = readSkill(scope, name, { cwd: base, home })
        if (!skill) continue
        const dir = skillDir(scope, name, { cwd: base, home })
        let packageDigest: string | null = null
        try {
          const pkg = computeSkillPackage(dir)
          if (pkg.ok) packageDigest = pkg.digest
        } catch {
          packageDigest = null
        }
        candidates.push({ name, skill: { ...skill, packageDigest }, dir, level: scope })
      }
      for (const skill of admittedTeamSkills) {
        if (seen.has(skill.name) || skill.name === MEMORY_SKILL || skill.name === builtinName) continue
        const expected = preflight.skillTrust?.skills.find(
          (entry: { skill?: string; admission?: string }) => entry.skill === skill.name && entry.admission === 'admitted',
        )?.skillSha256 ?? null
        if (expected) {
          const actual = teamSkillContentDigest(skill.dir)
          if (actual !== expected) {
            // POLICY-009: the zip would carry content that was never admitted.
            packContentDrift.push({ skill: skill.name, expected, actual })
            continue
          }
        }
        seen.add(skill.name)
        const version = team.manifest?.governed?.[skill.name]?.version ?? (skill as { version?: string | null }).version ?? null
        candidates.push({ name: skill.name, skill: { ...skill, version }, dir: skill.dir, level: 'team' })
      }
      if (selectedSkill !== null) {
        const found = candidates.find((candidate) => candidate.name === selectedSkill)
        if (!found) {
          if (packContentDrift.length === 0) die(`skill not found in the ${scope} store: ${selectedSkill}`, 2)
          candidates.splice(0, candidates.length)
        } else {
          candidates.splice(0, candidates.length, found)
        }
      }
      for (const candidate of candidates) {
        const { name, dir, skill } = candidate
        if (selectedSkill === null && name === INDEX_SKILL) {
          // An index is useful on demand and is packed when present.
        } else if (selectedSkill === null && tierOf(skill.text) !== 'core') {
          const tier = tierOf(skill.text)
          skipped.push({ skill: name, reason: `on demand (${tier}); packaged via ${INDEX_SKILL}` })
          continue
        }
        const problem = unusableSkill(path.join(dir, 'SKILL.md'))
        if (problem) {
          skipped.push({ skill: name, reason: problem })
          warnings.push(`${name}: ${problem}`)
          continue
        }
        try {
          const kind = name === INDEX_SKILL ? 'index-skill' : candidate.level === 'team' ? 'team-skill' : 'skill'
          addZip(
            `${name}.zip`,
            kind,
            skillZip(name, dir, descriptor, candidate.level === 'team' ? skill.packageDigest ?? null : null),
            {
              skill: name,
              level: candidate.level,
              packageDigest: skill.packageDigest ?? null,
              skillSha256: sha256(skill.text),
              version: skill.version ?? null,
            },
          )
        } catch (err) {
          const message = (err as Error).message
          if (candidate.level === 'team' && /skill package changed after admission/.test(message)) {
            packContentDrift.push({ skill: name, expected: skill.packageDigest ?? null, actual: null })
            continue
          }
          skipped.push({ skill: name, reason: message })
          warnings.push(`${name}: ${message}`)
        }
      }
    }
  }

  if (packContentDrift.length > 0) {
    const names = packContentDrift.map((item) => item.skill)
    const refusalMessage =
      `team skill admission refused: ${names.join(', ')} (team-content-changed)`
    if (flags.write && preflight.applicable && preflight.ledgerRecord) {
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
        /* the refusal below still reports; doctor surfaces ledger errors */
      }
    }
    finish(
      {
        pack,
        scope,
        dryRun: !flags.write,
        outDir,
        skillTrust: preflight.skillTrust,
        memory: memorySummary,
        files: [],
        skipped,
        warnings,
      },
      flags.json,
      [
        `export --pack refused — team content changed after admission`,
        `scope: ${scope}`,
        `outDir: ${outDir}`,
        `refused: ${refusalMessage}`,
      ].join('\n'),
      { code: EXIT_CODES.REFUSED, error: refusalMessage },
    )
    return
  }

  // The instruction file is not a skill archive, but it belongs beside them so
  // the upload steps travel with the package.
  const planned = [
    ...zipFiles.map((entry) => ({ ...entry })),
  ]
  const instructionName = descriptor.instruction?.name ?? null
  if (instructionName) {
    const source = path.join(KERNEL_ROOT, 'builtin', ...(descriptor.instruction?.source ?? []))
    let instruction: Buffer
    try {
      instruction = fs.readFileSync(source)
    } catch (err) {
      die(`cannot read pack instruction template ${source}: ${(err as Error).message}`, 2)
    }
    planned.push({ name: instructionName, kind: 'instruction', buffer: instruction, skill: undefined, level: undefined, packageDigest: undefined, skillSha256: undefined, version: undefined })
  }

  // Stale/revoked zip cleanup plan when doing a full pack export. An old zip
  // that is a symlink/hardlink/non-regular file is reported as a cleanup error
  // and kept in the manifest instead of being silently dropped (REVOCATION-004).
  const plannedNames = new Set<string>(planned.map((entry) => entry.name))
  const staleRemovals: StaleRemoval[] = []
  if (selectedSkill === null && fs.existsSync(outDir)) {
    const priorTracked = new Set<string>()
    for (const item of priorManifestFiles) {
      if (item.name.endsWith('.zip')) priorTracked.add(item.name)
    }
    for (const r of [...(preflightTeam.revoked ?? []), ...(teamForPack.revoked ?? [])]) {
      if (typeof r?.name === 'string') priorTracked.add(`${r.name}.zip`)
    }
    for (const staleName of priorTracked) {
      if (plannedNames.has(staleName)) continue
      const stalePath = path.join(outDir, staleName)
      const stat = fs.lstatSync(stalePath, { throwIfNoEntry: false })
      if (!stat) continue
      const fileError = packOutputFileError(stalePath)
      if (fileError) {
        staleRemovals.push({
          name: staleName,
          kind: 'team-skill',
          skill: staleName.replace(/\.zip$/, ''),
          file: stalePath,
          action: 'error',
          bytes: 0,
          applied: false,
          error: fileError,
          cleanupFailed: true,
        })
        continue
      }
      staleRemovals.push({
        name: staleName,
        kind: 'team-skill',
        skill: staleName.replace(/\.zip$/, ''),
        file: stalePath,
        action: 'remove',
        bytes: 0,
        applied: false,
      })
    }
  }
  if (staleRemovals.length > 0 || (preflightTeam.revoked ?? []).length > 0 || (teamForPack.revoked ?? []).length > 0) {
    warnings.push('host caches may retain previously uploaded zip packs for revoked skills until re-uploaded')
  }

  const generated = planned.map((entry) => {
    const file = path.join(outDir, entry.name)
    const error = packOutputFileError(file)
    if (error) die(error, 5)
    const stat = fs.lstatSync(file, { throwIfNoEntry: false })
    const before = stat ? fs.readFileSync(file) : null
    const action = !stat ? 'create' : before!.equals(entry.buffer) ? 'unchanged' : 'update'
    return { ...entry, file, action, bytes: entry.buffer.length, applied: false }
  })

  const cleanupFailures: StaleRemoval[] = staleRemovals.filter((item) => item.action === 'error')
  if (flags.write) {
    if (preflight.applicable && storeExists) {
      try {
        withStoreLock(
          scope,
          () => {
            appendLedger(scope, preflight.ledgerRecord, { cwd: base, home })
            if (preflightTeam.usable) writeTeamStateCache({ cwd: base, home, team: preflightTeam })
          },
          { cwd: base, home },
        )
      } catch (err) {
        die((err as Error).message, 3)
      }
    }
    fs.mkdirSync(outDir, { recursive: true })
    // Re-check the directory after mkdir: a symlink can be planted between the
    // first check and the write.
    const recheck = packPathError(outDir, safetyBase, { checkBase: customOut })
    if (recheck) die(recheck, 5)
    for (const entry of generated) {
      if (entry.action === 'unchanged') continue
      const error = packOutputFileError(entry.file)
      if (error) die(error, 5)
      writeBufferAtomic(entry.file, entry.buffer)
      entry.applied = true
    }
    for (const stale of staleRemovals) {
      if (stale.action === 'error') continue
      const preError = packOutputFileError(stale.file)
      if (preError) {
        stale.action = 'error'
        stale.error = preError
        stale.cleanupFailed = true
        cleanupFailures.push(stale)
        continue
      }
      try {
        fs.rmSync(stale.file, { force: true })
        stale.applied = true
      } catch (err) {
        stale.action = 'error'
        stale.error = (err as Error).message
        stale.cleanupFailed = true
        cleanupFailures.push(stale)
      }
    }

    // Write pack-manifest.json alongside the zips so revocation/staleness of
    // already-generated packs can be audited offline by doctor/operators.
    // Full exports rebuild the tracked set; a single-skill export keeps the other
    // still-present entries so it does not truncate the audit view of the pack.
    const manifestFiles = new Map<string, PackManifestFile>()
    if (selectedSkill !== null) {
      for (const item of priorManifestFiles) {
        if (!item.name.endsWith('.zip')) continue
        if (!fs.existsSync(path.join(outDir, item.name))) continue
        manifestFiles.set(item.name, item)
      }
    }
    for (const stale of staleRemovals) {
      if (stale.action === 'remove') {
        manifestFiles.delete(stale.name)
        continue
      }
      const prior = priorManifestFiles.find((item) => item.name === stale.name)
      manifestFiles.set(stale.name, {
        ...(prior ?? {
          name: stale.name,
          kind: 'team-skill',
          skill: stale.skill ?? stale.name.replace(/\.zip$/, ''),
          level: 'team',
          packageDigest: null,
          zipSha256: undefined,
        }),
        cleanupFailed: true,
        error: stale.error ?? 'cleanup failed',
      })
    }
    for (const entry of zipFiles) {
      manifestFiles.set(entry.name, {
        name: entry.name,
        kind: entry.kind,
        skill: entry.skill ?? entry.name.replace(/\.zip$/, ''),
        level: entry.level ?? scope,
        packageDigest: entry.packageDigest ?? null,
        zipSha256: sha256Bytes(entry.buffer),
        skillSha256: entry.skillSha256 ?? null,
        version: entry.version ?? null,
      })
    }
    const packManifest = buildPackManifest({
      prior: priorManifest,
      pack,
      scope,
      team: teamForPack,
      files: [...manifestFiles.values()],
      revoked: Array.isArray(priorManifest?.revoked) ? priorManifest.revoked : [],
    })
    writePackManifestFile(outDir, packManifest)
    if (customOut) {
      recordPackLocation(storeRoot, {
        pack,
        outDir,
        manifestPath: path.join(outDir, 'pack-manifest.json'),
        custom: true,
        teamId: packManifest.teamId ?? null,
        generatedAt: packManifest.generatedAt ?? null,
        manifestDigest: packManifest.manifestDigest ?? null,
      })
    }
    for (const failed of cleanupFailures) {
      appendCleanupFailure(
        scope,
        {
          event: 'skill:cleanup-failed',
          target: pack,
          skill: failed.skill ?? failed.name.replace(/\.zip$/, ''),
          dest: failed.file,
          reason: failed.error ?? 'cleanup failed',
          code: 'ERR_CLEANUP_FAILED',
          cleanupKind: 'pack-zip',
        },
        { cwd: base, home },
      )
    }
  }

  const allFiles = [...generated, ...staleRemovals]
  const payload = {
    pack,
    scope,
    dryRun: !flags.write,
    outDir,
    skillTrust: preflight.skillTrust,
    admissionResult: preflight.skillTrust?.admissionResult ?? null,
    revocationUpdatedAt: revocationUpdatedAt(preflightTeam.revoked ?? []),
    memory: memorySummary,
    files: allFiles.map((entry) => ({
      name: entry.name,
      kind: entry.kind,
      action: entry.action,
      bytes: entry.bytes,
      applied: entry.applied,
      ...('error' in entry && entry.error ? { error: entry.error, cleanupFailed: true } : {}),
    })),
    skipped,
    warnings: [
      ...warnings,
      ...cleanupFailures.map((item) => `cleanup failed for ${item.name}: ${item.error}; manifest entry retained`),
    ],
  }
  const changed = generated.filter((entry) => entry.action === 'create' || entry.action === 'update')
  const lines = [
    `export --pack ${pack} (${flags.write ? 'files written' : 'dry run — add --write to apply'})`,
    `scope: ${scope}`,
    `outDir: ${outDir}`,
    `memory: ${memorySummary.included ? `included (${memorySummary.rendered}/${memorySummary.entries} entries)` : 'not included'}`,
    '',
    ...generated.map((entry) => `${entry.action.padEnd(10)} ${entry.name}  (${entry.kind}, ${entry.bytes} bytes)`),
    ...staleRemovals.map((entry) => `${entry.action.padEnd(10)} ${entry.name}  (${entry.kind}${entry.error ? `, ${entry.error}` : ''})`),
    ...(skipped.length > 0 ? ['', ...skipped.map((entry) => `skipped ${entry.skill}: ${entry.reason}`)] : []),
    ...(payload.warnings.length > 0 ? ['', ...payload.warnings.map((warning) => `warning: ${warning}`)] : []),
    '',
    changed.length === 0 && staleRemovals.length === 0 ? 'nothing to change.' : `${changed.length} file(s) ${flags.write ? 'written' : 'would change'}${staleRemovals.length > 0 ? `, ${staleRemovals.length} stale entr${staleRemovals.length === 1 ? 'y' : 'ies'}` : ''}.`,
  ]
  finish(
    payload,
    flags.json,
    lines.join('\n'),
    flags.write && cleanupFailures.length > 0
      ? { code: EXIT_CODES.PARTIAL, error: `${cleanupFailures.length} stale pack cleanup failure(s); manifest entries retained` }
      : {},
  )
}

function normalizePackRevocations(list: readonly unknown[] | undefined | null): PackManifestRevocation[] {
  if (!Array.isArray(list)) return []
  const out: PackManifestRevocation[] = []
  for (const item of list) {
    if (typeof item === 'string' && item.trim() !== '') {
      out.push({ name: item.trim(), status: 'revoked' })
      continue
    }
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue
    const raw = item as Record<string, unknown>
    if (typeof raw.name !== 'string' || raw.name.trim() === '') continue
    out.push({
      name: raw.name.trim(),
      version: typeof raw.version === 'string' ? raw.version : null,
      sha256: typeof raw.sha256 === 'string' ? raw.sha256 : null,
      packageDigest: typeof raw.packageDigest === 'string' ? raw.packageDigest : null,
      revokedAt: typeof raw.revokedAt === 'string' ? raw.revokedAt : typeof raw.since === 'string' ? raw.since : null,
      since: typeof raw.since === 'string' ? raw.since : null,
      reason: typeof raw.reason === 'string' ? raw.reason : null,
      status: raw.status === 'tombstone' ? 'tombstone' : 'revoked',
    })
  }
  return out
}

function packFileMatchesRevocation(file: PackManifestFile, manifest: PackManifestLike, entry: PackManifestRevocation): boolean {
  const skill = file.skill ?? (typeof file.name === 'string' ? file.name.replace(/\.zip$/, '') : null)
  if (!skill || entry.name !== skill) return false
  if (typeof file.level === 'string' && file.level !== 'team') return false
  const nameLevel = entry.status !== 'tombstone' && !entry.version && !entry.sha256 && !entry.packageDigest
  if (nameLevel) return true
  if (entry.packageDigest && file.packageDigest && entry.packageDigest === file.packageDigest) return true
  if (entry.sha256 && file.skillSha256 && entry.sha256 === file.skillSha256) return true
  if (entry.version && file.version && entry.version === file.version) return true
  // Backward compatibility: legacy manifests have no digest/level metadata.
  const legacyFile = !file.packageDigest && !file.skillSha256 && !file.version && !file.level
  if (legacyFile) return true
  return false
}

function scanPackManifestForRevocations(
  manifestPath: string,
  opts: { teamId?: string | null; revocations: PackManifestRevocation[]; outOfStore?: boolean; scope?: string },
): PackRevocationFinding[] {
  const findings: PackRevocationFinding[] = []
  let manifest: PackManifestLike
  try {
    const parsed = JSON.parse(fs.readFileSync(manifestPath, 'utf8'))
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return findings
    manifest = parsed as PackManifestLike
  } catch {
    return findings
  }
  const outDir = path.dirname(manifestPath)
  const embedded = normalizePackRevocations(manifest.revoked)
  const teamMismatch = Boolean(opts.teamId && manifest.teamId && manifest.teamId !== opts.teamId)
  const seen = new Set<string>()
  for (const file of manifest.files ?? []) {
    if (!file || typeof file.name !== 'string') continue
    const skill = file.skill ?? file.name.replace(/\.zip$/, '')
    const zipFile = path.join(outDir, file.name)
    const exists = fs.existsSync(zipFile)
    const currentMatch = teamMismatch
      ? null
      : opts.revocations.find((entry) => packFileMatchesRevocation(file, manifest, entry)) ?? null
    const embeddedMatch = embedded.find((entry) => packFileMatchesRevocation(file, manifest, entry)) ?? null
    const cleanupFailed = file.cleanupFailed === true || Boolean(file.error)
    if (!currentMatch && !embeddedMatch && !cleanupFailed) continue
    if (!exists && !cleanupFailed && !file.cleanupFailed) continue
    const source = cleanupFailed ? 'cleanup-failed' : currentMatch ? 'current' : 'embedded'
    const key = `${manifestPath}|${skill}|${source}`
    if (seen.has(key)) continue
    seen.add(key)
    const matched = currentMatch ?? embeddedMatch
    findings.push({
      pack: manifest.pack ?? path.basename(outDir),
      skill,
      manifestPath,
      zipFile,
      source,
      ...(opts.scope ? { scope: opts.scope } : {}),
      ...(opts.outOfStore ? { outOfStore: true } : {}),
      ...(matched?.revokedAt ? { revokedAt: matched.revokedAt } : {}),
      ...(matched?.version ? { version: matched.version } : {}),
      ...(matched?.packageDigest ? { packageDigest: matched.packageDigest } : {}),
      ...(file.cleanupFailed || file.error ? { cleanupFailed: true, error: file.error ?? 'cleanup failed' } : {}),
      warning: cleanupFailed
        ? `pack cleanup failed for ${skill} (${file.error ?? 'cleanup failed'}); stale zip remains and manifest entry was retained`
        : source === 'embedded'
          ? `pack manifest embeds a revoked snapshot entry for ${skill}; pack may be stale (offline) — re-export and re-upload`
          : 'previously exported pack includes a revoked skill; re-run `nebis export --pack <id> --write` and re-upload to clear host cache',
    })
  }
  return findings
}

/**
 * Inspect already-generated pack manifests under `<storeRoot>/exports/` (or
 * any directory of pack directories) for revoked skills. Matches by
 * teamId/level/packageDigest/version so local same-name or other-team packs are
 * not false positives; legacy manifests without these fields keep name matching.
 */
export function inspectPackManifestRevocations(
  exportsDir: string,
  revokedInput: Array<string | TeamRevoked | PackManifestRevocation> = [],
  options: { teamId?: string | null; offline?: boolean } = {},
): PackRevocationFinding[] {
  if (!exportsDir || !fs.existsSync(exportsDir)) return []
  const revocations = normalizePackRevocations(revokedInput as unknown[])
  const findings: PackRevocationFinding[] = []
  let entries: fs.Dirent[]
  try {
    entries = fs.readdirSync(exportsDir, { withFileTypes: true })
  } catch {
    return []
  }
  for (const dirent of entries) {
    if (!dirent.isDirectory() || dirent.name === 'snapshots') continue
    const manifestPath = path.join(exportsDir, dirent.name, 'pack-manifest.json')
    if (!fs.existsSync(manifestPath)) continue
    findings.push(...scanPackManifestForRevocations(manifestPath, { teamId: options.teamId ?? null, revocations }))
  }
  return findings
}

/** Inspect one out-of-store pack directory (custom --out) directly. */
export function inspectSinglePackRevocations(
  outDir: string,
  revokedInput: Array<string | TeamRevoked | PackManifestRevocation> = [],
  options: { teamId?: string | null; offline?: boolean } = {},
): PackRevocationFinding[] {
  if (!outDir) return []
  const manifestPath = path.join(outDir, 'pack-manifest.json')
  if (!fs.existsSync(manifestPath)) return []
  return scanPackManifestForRevocations(manifestPath, {
    teamId: options.teamId ?? null,
    revocations: normalizePackRevocations(revokedInput as unknown[]),
    outOfStore: true,
  })
}

/** Offline self-check of one pack directory/manifest: embedded snapshot + timestamps. */
export function inspectPackManifestSelf(target: string): PackManifestSelfCheck {
  let manifestPath = target
  try {
    if (fs.statSync(target).isDirectory()) manifestPath = path.join(target, 'pack-manifest.json')
  } catch {
    /* treat as manifest path */
  }
  const empty: PackManifestSelfCheck = {
    manifestPath,
    manifest: null,
    revoked: [],
    generatedAt: null,
    lastUpdated: null,
    manifestDigest: null,
    manifestDigestValid: null,
    mayBeStale: true,
    revocationState: 'unknown',
    warnings: ['pack manifest missing or unreadable'],
  }
  let manifest: PackManifestLike
  try {
    const parsed = JSON.parse(fs.readFileSync(manifestPath, 'utf8'))
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return empty
    manifest = parsed as PackManifestLike
  } catch {
    return empty
  }
  const warnings: string[] = []
  const manifestDigest = typeof manifest.manifestDigest === 'string' ? manifest.manifestDigest : null
  let manifestDigestValid: boolean | null = null
  if (manifestDigest) {
    manifestDigestValid = packManifestDigest(manifest as Record<string, unknown>) === manifestDigest
    if (!manifestDigestValid) warnings.push('manifestDigest-mismatch: pack manifest was modified after generation')
  } else {
    warnings.push('manifest-digest-missing: legacy pack manifest has no self-contained digest')
  }
  const revoked = normalizePackRevocations(manifest.revoked)
  if (revoked.length > 0) {
    warnings.push('may-be-stale: offline pack revocation snapshot may be out of date; verify against the current team manifest')
  }
  const generatedAt = typeof manifest.generatedAt === 'string' ? manifest.generatedAt : null
  const lastUpdated = typeof manifest.lastUpdated === 'string' ? manifest.lastUpdated : null
  if (!generatedAt) warnings.push('generatedAt-missing: pack manifest has no generation timestamp')
  if (revoked.length > 0 && revoked.some((entry) => !entry.revokedAt)) {
    warnings.push('revocation-time-unknown: one or more embedded revocations have no revokedAt/since')
  }
  return {
    manifestPath,
    manifest,
    revoked,
    generatedAt,
    lastUpdated,
    manifestDigest,
    manifestDigestValid,
    mayBeStale: true,
    revocationState: manifestDigest ? 'self-contained-snapshot' : 'legacy',
    warnings,
  }
}
