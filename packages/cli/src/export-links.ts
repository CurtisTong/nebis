/**
 * Export target catalog, dangling-link sweep and link planning.
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { allAdapters } from './adapters.js'
import type { Adapter } from './adapters-catalog.js'
import { layout, listSkills, readSkill } from './store.js'
import { computeSkillPackage } from './skill-package.js'
import { isNameLevelRevocation, revocationMatches, revocationTimeOf } from './team.js'
import type { TeamRevoked } from './team.js'
import { ValidationError, assertSkillFrontmatter } from './validate.js'
import { conflictMarker } from './text.js'
import { sha256 } from './util.js'
import {
  DEFAULT_KERNEL_ROOT,
  INDEX_MARKER,
  INDEX_SKILL,
  MEMORY_MARKER,
  MEMORY_SKILL,
  TIERS,
  descriptionOf,
  directPath,
  isDir,
  isLink,
  linkTarget,
  linksToSource,
  lstat,
  realOrSelf,
  sameTarget,
  tierOf,
} from './export-primitives.js'

export interface ExportTarget {
  id: string
  label: string
  project: (root: string) => string
  user: (root: string) => string
  detect: (opts: { cwd?: string; home?: string }) => unknown
}

export interface ExportPlan {
  target?: string
  id?: string
  label: string
  root?: string
  skill: string
  source: string
  dest: string
  action: string
  reason?: string | null
  level?: string
  note?: string
  snapshotSource?: string | null
  packageDigest?: string
  mandatory?: boolean
  assetClass?: string
  cleanup?: boolean
  copy?: boolean
  managedCopy?: boolean
  hostCopyUnmanaged?: boolean
  code?: string
  expectedDigest?: string | null
  expectedPackageDigest?: string | null
  revocation?: TeamRevoked
  revokedPackageDigest?: string
  revokedVersion?: string
  revokedAt?: string | null
}

export interface TeamSkillLike {
  name: string
  dir: string
  text: string
  packageDigest?: string | null
  mandatory?: boolean
  kind?: string
}

export interface OwnedRoot {
  root: string
  reason: string
}

export interface DanglingLink {
  skill: string
  dest: string
  source: string
  reason: string
  [key: string]: unknown
}

export interface RevokedTeamLinkHit {
  skill: string
  dest: string
  target: string
  warning: string
  [key: string]: unknown
}

export interface RevokedCopyHit {
  skill: string
  dest: string
  managed: boolean
  code: string
  digest: string | null
  packageDigest: string | null
  warning: string
  [key: string]: unknown
}

export interface HostManifestEntry {
  target: string | null
  dest: string
  skill: string
  level: string | null
  digest: string | null
  packageDigest: string | null
  source: string | null
  exportedAt: string
  scope?: string | null
}

export interface HostManifest {
  schema: number
  entries: Record<string, HostManifestEntry>
}

export type RevocationInput = string | TeamRevoked

/** Safe snapshot directory name for a package digest (Windows forbids `:`). */
export function snapshotDirName(digest: string): string {
  const value = String(digest ?? '')
  if (/^sha256:/.test(value)) return `sha256-${value.slice('sha256:'.length)}`
  return value.replace(/[:/\\]+/g, '-')
}

/** Decode both new `sha256-<hex>` and legacy `sha256:<hex>` snapshot directories. */
export function packageDigestFromSnapshotDir(name: string): string | null {
  const safe = /^sha256-([a-f0-9]{64})$/.exec(name)
  if (safe) return `sha256:${safe[1]}`
  const legacy = /^sha256:([a-f0-9]{64})$/.exec(name)
  if (legacy) return `sha256:${legacy[1]}`
  return null
}

export function snapshotPathForSkill(snapshotsRoot: string, packageDigest: string, skill: string): string {
  const safe = path.join(snapshotsRoot, snapshotDirName(packageDigest), skill)
  const legacy = path.join(snapshotsRoot, packageDigest, skill)
  if (!fs.existsSync(safe) && fs.existsSync(legacy)) return legacy
  return safe
}

export function readSnapshotRevocationMarker(snapshotDir: string): Record<string, unknown> | null {
  for (const name of ['revoked.json', 'tombstone.json', '.revoked', '.tombstoned']) {
    const file = path.join(snapshotDir, name)
    if (!fs.existsSync(file)) continue
    if (name === 'revoked.json' || name === 'tombstone.json') {
      try {
        const parsed = JSON.parse(fs.readFileSync(file, 'utf8'))
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed as Record<string, unknown>
      } catch {
        return { status: 'revoked' }
      }
    }
    return { status: 'revoked' }
  }
  return null
}

export function markSnapshotRevoked(snapshotDir: string, info: Record<string, unknown>): boolean {
  try {
    const stat = fs.lstatSync(snapshotDir)
    if (!stat.isDirectory() || stat.isSymbolicLink()) return false
    const file = path.join(snapshotDir, 'revoked.json')
    const payload = {
      schema: 1,
      status: info.status === 'tombstone' ? 'tombstone' : 'revoked',
      name: info.name ?? path.basename(snapshotDir),
      version: info.version ?? null,
      sha256: info.sha256 ?? null,
      packageDigest: info.packageDigest ?? null,
      revokedAt: info.revokedAt ?? info.since ?? null,
      since: info.since ?? info.revokedAt ?? null,
      reason: info.reason ?? null,
      markedAt: new Date().toISOString(),
    }
    fs.writeFileSync(file, `${JSON.stringify(payload, null, 2)}\n`, 'utf8')
    return true
  } catch {
    return false
  }
}

function tombstonesFile(storeRoot: string): string {
  return path.join(storeRoot, 'exports', 'tombstones.json')
}

export function readLocalTombstones(storeRoot: string): TeamRevoked[] {
  try {
    const parsed = JSON.parse(fs.readFileSync(tombstonesFile(storeRoot), 'utf8'))
    const list = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.tombstones) ? parsed.tombstones : []
    return normalizeRevocations(list).map((entry) => ({
    ...entry,
    // A legacy name-level revocation must keep blocking the name; only
    // version/digest-pinned entries are tombstones.
    status: isNameLevelRevocation(entry) ? 'revoked' : (entry.status ?? 'tombstone'),
  }))
  } catch {
    return []
  }
}

export function recordLocalTombstones(storeRoot: string, entries: RevocationInput[] | undefined): void {
  const incoming = normalizeRevocations(entries)
  if (incoming.length === 0) return
  const merged = new Map<string, TeamRevoked>()
  for (const entry of [...readLocalTombstones(storeRoot), ...incoming]) {
    if (!entry.name) continue
    const key = [entry.name, entry.version ?? '', entry.sha256 ?? '', entry.packageDigest ?? ''].join('|')
    const tombstone: TeamRevoked = {
      ...entry,
      status: isNameLevelRevocation(entry) ? 'revoked' : 'tombstone',
      revokedAt: revocationTimeOf(entry) ?? entry.revokedAt ?? null,
    }
    if (!merged.has(key)) merged.set(key, tombstone)
  }
  try {
    const file = tombstonesFile(storeRoot)
    fs.mkdirSync(path.dirname(file), { recursive: true })
    const tmp = `${file}.tmp-${process.pid}-${Date.now().toString(36)}`
    fs.writeFileSync(tmp, `${JSON.stringify([...merged.values()], null, 2)}\n`, 'utf8')
    fs.renameSync(tmp, file)
  } catch {
    /* a read-only store must not break export cleanup */
  }
}

export function markSnapshotsRevokedForStore(storeRoot: string, entries: RevocationInput[] | undefined): void {
  const revocations = normalizeRevocations(entries)
  if (revocations.length === 0) return
  const snapshotsRoot = path.join(storeRoot, 'exports', 'snapshots')
  let digestDirs: fs.Dirent[]
  try {
    digestDirs = fs.readdirSync(snapshotsRoot, { withFileTypes: true })
  } catch {
    return
  }
  for (const digestDir of digestDirs) {
    if (!digestDir.isDirectory() || digestDir.name.startsWith('.')) continue
    const packageDigest = packageDigestFromSnapshotDir(digestDir.name)
    let skillDirs: fs.Dirent[]
    try {
      skillDirs = fs.readdirSync(path.join(snapshotsRoot, digestDir.name), { withFileTypes: true })
    } catch {
      continue
    }
    for (const skillDir of skillDirs) {
      if (!skillDir.isDirectory() || skillDir.name.startsWith('.')) continue
      const leaf = path.join(snapshotsRoot, digestDir.name, skillDir.name)
      const info = readSkillCopyDigests(leaf)
      const matched = revocations.find((entry) => {
        if (entry.name !== skillDir.name) return false
        if (isNameLevelRevocation(entry)) return true
        if (entry.packageDigest && packageDigest && entry.packageDigest === packageDigest) return true
        if (entry.sha256 && info.sha256 && entry.sha256 === info.sha256) return true
        return false
      })
      if (matched) {
        markSnapshotRevoked(leaf, {
          name: skillDir.name,
          version: matched.version ?? null,
          sha256: matched.sha256 ?? info.sha256,
          packageDigest: matched.packageDigest ?? packageDigest,
          revokedAt: revocationTimeOf(matched),
          since: matched.since,
          reason: matched.reason,
          status: matched.status,
        })
      }
    }
  }
}

export function normalizeRevocations(list: readonly RevocationInput[] | undefined | null): TeamRevoked[] {
  if (!Array.isArray(list)) return []
  const out: TeamRevoked[] = []
  for (const item of list) {
    if (typeof item === 'string' && item.trim() !== '') {
      out.push({ name: item.trim(), reason: null, since: null, status: 'revoked' })
    } else if (item && typeof item === 'object' && typeof (item as TeamRevoked).name === 'string' && (item as TeamRevoked).name.trim() !== '') {
      const entry = item as TeamRevoked
      out.push({
        ...entry,
        name: entry.name.trim(),
        reason: entry.reason ?? null,
        since: typeof entry.since === 'string' ? entry.since : null,
        revokedAt: entry.revokedAt ?? entry.since ?? null,
        status: entry.status === 'tombstone' ? 'tombstone' : 'revoked',
      })
    }
  }
  return out
}

function readSkillCopyDigests(pathname: string): { digest: string | null; packageDigest: string | null; sha256: string | null } {
  try {
    const stat = fs.lstatSync(pathname)
    if (stat.isSymbolicLink()) return { digest: null, packageDigest: null, sha256: null }
    if (stat.isFile()) {
      const hash = sha256(fs.readFileSync(pathname))
      return { digest: hash, packageDigest: null, sha256: hash }
    }
    if (!stat.isDirectory()) return { digest: null, packageDigest: null, sha256: null }
    let sha: string | null = null
    const skillMd = path.join(pathname, 'SKILL.md')
    if (fs.existsSync(skillMd)) {
      try {
        sha = sha256(new TextDecoder('utf-8', { fatal: true }).decode(fs.readFileSync(skillMd)))
      } catch {
        sha = null
      }
    }
    let pkgDigest: string | null = null
    try {
      const pkg = computeSkillPackage(pathname)
      if (pkg.ok) pkgDigest = pkg.digest
    } catch {
      pkgDigest = null
    }
    return { digest: sha ?? pkgDigest, packageDigest: pkgDigest, sha256: sha }
  } catch {
    return { digest: null, packageDigest: null, sha256: null }
  }
}

function hostManifestPath(storeRoot: string): string {
  return path.join(storeRoot, 'exports', 'host-manifest.json')
}

export function readHostManifest(storeRoot: string): HostManifest {
  try {
    const parsed = JSON.parse(fs.readFileSync(hostManifestPath(storeRoot), 'utf8'))
    const entries = parsed && typeof parsed === 'object' && parsed.entries && typeof parsed.entries === 'object' && !Array.isArray(parsed.entries)
      ? parsed.entries as Record<string, HostManifestEntry>
      : {}
    return { schema: 1, entries }
  } catch {
    return { schema: 1, entries: {} }
  }
}

function writeHostManifest(storeRoot: string, manifest: HostManifest): void {
  try {
    const file = hostManifestPath(storeRoot)
    fs.mkdirSync(path.dirname(file), { recursive: true })
    const tmp = `${file}.tmp-${process.pid}-${Date.now().toString(36)}`
    fs.writeFileSync(tmp, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8')
    fs.renameSync(tmp, file)
  } catch {
    /* host state is advisory; export still succeeded */
  }
}

export function recordHostExport(storeRoot: string, entry: HostManifestEntry): void {
  if (!storeRoot || !entry?.dest) return
  const manifest = readHostManifest(storeRoot)
  manifest.entries[entry.dest] = entry
  writeHostManifest(storeRoot, manifest)
}

export function removeHostExport(storeRoot: string, dest: string): void {
  if (!storeRoot || !dest) return
  const manifest = readHostManifest(storeRoot)
  if (!Object.hasOwn(manifest.entries, dest)) return
  delete manifest.entries[dest]
  writeHostManifest(storeRoot, manifest)
}

export function hostCopyMatchesEntry(entry: HostManifestEntry | null | undefined, dest: string): boolean {
  if (!entry) return false
  const info = readSkillCopyDigests(dest)
  if (entry.packageDigest && info.packageDigest) return entry.packageDigest === info.packageDigest
  if (entry.digest && info.digest) return entry.digest === info.digest
  return false
}

const UNIVERSAL_TARGET: ExportTarget = {
  id: 'agents',
  label: 'Agent Skills (universal)',
  project: (cwd: string) => path.join(cwd, '.agents', 'skills'),
  user: (home: string) => path.join(home, '.agents', 'skills'),
  detect: () => true,
}

/**
 * Turn an adapter's declarative `exportTargets` into an export target.
 *
 * `project` is relative to the repository root, `user` to the home directory.
 * A host counts as installed when the parent of one of those skill directories
 * exists — the same rule each hard-coded target used before. Manifests may
 * declare the field too, so third-party adapters opt in through the one
 * metadata registry.
 */
function exportTargetOf(adapter: Adapter): ExportTarget | null {
  const declared = adapter?.exportTargets
  if (!declared || typeof declared !== 'object') return null
  // Manifests are external input: a target must stay a relative path beneath
  // the project root / home. Absolute paths, `..`, separators inside a segment
  // or NUL would let a third-party manifest point export writes elsewhere.
  const relativeParts = (parts: unknown): parts is string[] => Array.isArray(parts) && parts.length > 0 &&
    parts.every((part: unknown) => typeof part === 'string' && part !== '' && part !== '.' && part !== '..' &&
      !part.includes('/') && !part.includes('\\') && !part.includes('\0'))
  const project = relativeParts(declared.project) ? declared.project : null
  const user = relativeParts(declared.user) ? declared.user : null
  // `targetRoot` resolves either scope unconditionally; a half-declared target
  // would be a crash in `export --all` or `doctor`, so it is not offered.
  if (!project || !user) return null
  return {
    id: adapter.id,
    label: adapter.label,
    project: (cwd: string) => path.join(cwd, ...project),
    user: (home: string) => path.join(home, ...user),
    detect: ({ cwd, home }: { cwd?: string; home?: string }) =>
      (home && isDir(path.join(home, ...user.slice(0, -1)))) ||
      (cwd && isDir(path.join(cwd, ...project.slice(0, -1)))),
  }
}

/** Every export target this installation knows: universal, then each adapter. */
export function skillTargets({ cwd = process.cwd(), kernelRoot = DEFAULT_KERNEL_ROOT }: { cwd?: string; kernelRoot?: string } = {}): ExportTarget[] {
  return [UNIVERSAL_TARGET, ...allAdapters({ cwd, kernelRoot }).map(exportTargetOf).filter((target): target is ExportTarget => target !== null)]
}

export function targetRoot(target: ExportTarget, { scope, cwd = process.cwd(), home = os.homedir() }: { scope: string; cwd?: string; home?: string }): string {
  return scope === 'user' ? target.user(home) : target.project(cwd)
}

/**
 * Default is "the universal target plus tools that look installed". `--all`
 * includes every known target; `--tool` selects exactly one.
 */
export function selectTargets(
  { tool = null, all = false }: { tool?: string | null; all?: boolean } = {},
  { cwd = process.cwd(), home = os.homedir(), kernelRoot = DEFAULT_KERNEL_ROOT }: { cwd?: string; home?: string; kernelRoot?: string } = {},
): ExportTarget[] | null {
  // `--tool` and `--all` ask for different things. Silently honouring `--tool`
  // means a script that passes both gets one target and no hint that half its
  // request was ignored.
  if (tool && all) {
    throw new ValidationError('--tool and --all are mutually exclusive: name one target or ask for all')
  }
  const targets = skillTargets({ cwd, kernelRoot })
  if (tool) {
    const target = targets.find((item) => item.id === tool || item.label === tool)
    return target ? [target] : null
  }
  if (all) return targets
  return targets.filter((target) => target.detect({ cwd, home }))
}

function planOne({ target, root, skill, source, dest, uninstall }: { target: ExportTarget; root: string; skill: string; source: string; dest: string; uninstall: boolean }): ExportPlan {
  const entry: ExportPlan = {
    target: target.id,
    label: target.label,
    root,
    skill,
    source: path.resolve(source),
    dest,
    action: 'unchanged',
    reason: null,
  }
  const current = lstat(dest)

  if (uninstall) {
    if (!current) return { ...entry, action: 'missing', reason: 'not linked' }
    if (!isLink(dest, current)) return { ...entry, action: 'skip', reason: 'existing path is not a nebis symlink' }
    const link = fs.readlinkSync(dest)
    if (sameTarget(linkTarget(dest, link), path.resolve(source))) {
      return { ...entry, action: 'remove' }
    }
    return { ...entry, action: 'skip', reason: `symlink points to ${link}` }
  }

  if (!current) return { ...entry, action: 'create' }
  if (!isLink(dest, current)) {
    return { ...entry, action: 'conflict', reason: 'existing path is not a nebis symlink' }
  }
  const link = fs.readlinkSync(dest)
  const resolved = linkTarget(dest, link)
  if (sameTarget(resolved, path.resolve(source))) return entry
  return { ...entry, action: 'conflict', reason: `symlink points to ${resolved}` }
}

/**
 * Links whose target vanished from a source the kernel manages.
 *
 * `owned` lists the skill roots this export is allowed to prune, each with the
 * sentence explaining a dead link from it: the store's own `skills/`, and the
 * team source's when one is configured. A link into anything else is someone
 * else's and is left alone.
 */
function danglingLinks(owned: OwnedRoot[], root: string): DanglingLink[] {
  const found: DanglingLink[] = []
  let entries: fs.Dirent[]
  try {
    entries = fs.readdirSync(root, { withFileTypes: true })
  } catch {
    return found
  }
  for (const entry of entries) {
    if (!entry.isSymbolicLink()) continue
    const dest = path.join(root, entry.name)
    let resolved: string
    try {
      resolved = linkTarget(dest, fs.readlinkSync(dest))
    } catch {
      continue
    }
    // Compare real paths, not lexical ones: on macOS `/tmp/x` and `/private/tmp/x`
    // are one directory, and a link written with the other spelling was not
    // recognised as ours — so the sweep that exists to remove dead links skipped it.
    // `realpathSync` fails on the missing target itself, so the parent (which does
    // exist, it is the store's `skills/` or a subdirectory of it) is resolved and
    // the last segment appended.
    const owner = owned.find(({ root: skillsRoot }) => {
      const realSkills = realOrSelf(skillsRoot)
      const realResolved = realOrSelf(path.dirname(resolved))
      return (
        realResolved === realSkills ||
        realResolved.startsWith(`${realSkills}${path.sep}`) ||
        path.join(realResolved, path.basename(resolved)) === realSkills
      )
    })
    if (!owner) continue
    if (fs.existsSync(resolved)) continue
    found.push({ skill: entry.name, dest, source: resolved, reason: owner.reason })
  }
  return found
}

/**
 * Dead links into the team source, for `doctor` and for the export sweep.
 *
 * A team skill can be withdrawn between two exports. The link then points at
 * nothing, and because the name no longer appears in the source, `planExport`
 * would never plan it — so the sweep is the only thing that can clean it up.
 */
export function teamDanglingLinks(
  teamRoot: string | null | undefined,
  targetSkillsRoot: string,
  { snapshotsRoot = null, activeTeamSkills = null, teamRoots = [] }: {
    snapshotsRoot?: string | null
    activeTeamSkills?: string[] | null
    teamRoots?: string[]
  } = {},
): DanglingLink[] {
  const allTeamRoots = [...new Set([teamRoot, ...(Array.isArray(teamRoots) ? teamRoots : [])].filter((r): r is string => Boolean(r)))]
  const owned: OwnedRoot[] = allTeamRoots.map((r) => ({
    root: path.join(r, 'skills'),
    reason: 'the team source no longer has this skill, so this link points at nothing',
  }))
  if (snapshotsRoot) {
    owned.push({
      root: snapshotsRoot,
      reason: 'the team export snapshot is gone, so this link points at nothing',
    })
  }
  const found = danglingLinks(owned, targetSkillsRoot)
  if (snapshotsRoot && Array.isArray(activeTeamSkills) && fs.existsSync(targetSkillsRoot)) {
    const activeSet = new Set(activeTeamSkills)
    const seenDest = new Set(found.map((item) => item.dest))
    const realSnapshots = realOrSelf(snapshotsRoot)
    let entries: fs.Dirent[]
    try {
      entries = fs.readdirSync(targetSkillsRoot, { withFileTypes: true })
    } catch {
      entries = []
    }
    for (const entry of entries) {
      if (!entry.isSymbolicLink()) continue
      const dest = path.join(targetSkillsRoot, entry.name)
      if (seenDest.has(dest)) continue
      let resolved: string
      try {
        resolved = linkTarget(dest, fs.readlinkSync(dest))
      } catch {
        continue
      }
      const realResolved = realOrSelf(resolved)
      const rel = path.relative(realSnapshots, realResolved)
      if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) continue
      const parts = rel.split(path.sep)
      if (parts.length !== 2) continue
      const skillName = parts[1]
      if (!activeSet.has(skillName)) {
        found.push({
          skill: entry.name,
          dest,
          source: resolved,
          reason: 'the team source no longer has this skill, so this link points at nothing',
        })
      }
    }
  }
  return found
}

const MAX_SKILL_BYTES = 256 * 1024

/**
 * Why a skill cannot be exported, or null when it is fine.
 *
 * A body over the limit, or one that is not valid UTF-8, is not a skill an
 * agent can use — linking it just moves the problem into the agent's context.
 */
export function unusableSkill(file: string): string | null {
  let bytes: Buffer
  try {
    bytes = fs.readFileSync(file)
  } catch {
    return 'the skill file cannot be read'
  }
  if (bytes.length > MAX_SKILL_BYTES) {
    return `${bytes.length} bytes exceeds the ${MAX_SKILL_BYTES}-byte limit`
  }
  let text: string
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  } catch {
    return 'the body is not valid UTF-8'
  }
  // An unresolved merge leaves two bodies with a marker between them. The file
  // decodes, and the frontmatter check below may pass on the first copy, so the
  // link used to be created and the agent read both sides as rules.
  const conflict = conflictMarker(text, { skipFenced: true })
  if (conflict) return `a git merge conflict is left in the body (<<<<<<< at line ${conflict})`
  // A body with no usable frontmatter is as unloadable as one that is not UTF-8.
  // `writeSkill` refuses to write such a body, but a hand-written or copied skill
  // can still be here — and this function used to pass it, so `export` linked a
  // skill no host would load while `doctor` said nothing.
  try {
    assertSkillFrontmatter(text, { expectedName: path.basename(path.dirname(file)), label: 'the skill body' })
  } catch (err) {
    if (!(err instanceof ValidationError)) throw err
    return `the skill body has no usable frontmatter (${err.message})`
  }
  return null
}

/**
 * Whether the copy being exported will actually be loaded.
 *
 * A skill exported from user scope is shadowed by the project copy of the same
 * name while the agent works in that repository — linking a file nothing reads
 * is the same trap `nebis skills` warns about.
 */
function shadowNote(scope: string, skill: string, { cwd, home }: { cwd: string; home: string }): { note?: string } {
  const has = (other: string) => listSkills(other, { cwd, home }).includes(skill)
  if (scope === 'user' && has('project')) {
    return { note: 'shadowed by the project copy while inside this repository' }
  }
  if (scope === 'project' && has('user')) {
    return { note: 'shadows the user-scope copy of the same name' }
  }
  return {}
}

export function planExport(
  scope: string,
  targets: ExportTarget[],
  {
    cwd = process.cwd(),
    home = os.homedir(),
    uninstall = false,
    teamSkills = [],
    teamRoot = null,
    teamRoots = [],
    tiers = {},
    revokedSkills = [],
    cleanupOnly = false,
  }: {
    cwd?: string
    home?: string
    uninstall?: boolean
    teamSkills?: TeamSkillLike[]
    teamRoot?: string | null
    teamRoots?: string[]
    tiers?: Record<string, string>
    revokedSkills?: RevocationInput[]
    cleanupOnly?: boolean
  } = {},
): ExportPlan[] {
  const storeRoot = path.resolve(layout(scope, { cwd, home }).root)
  const storeSkills = path.resolve(layout(scope, { cwd, home }).skills)
  const snapshotsRoot = path.join(storeRoot, 'exports', 'snapshots')
  const allTeamRoots = [...new Set([teamRoot, ...(Array.isArray(teamRoots) ? teamRoots : [])].filter((r): r is string => Boolean(r)))]
  const revokedEntries = normalizeRevocations(revokedSkills)
  const activeTeamNames = new Set(teamSkills.map((skill) => skill.name))
  const hostManifest = readHostManifest(storeRoot)
  const isSnapshotForSkill = (targetPath: string, skill: string) => {
    const resolved = realOrSelf(targetPath)
    const rel = path.relative(realOrSelf(snapshotsRoot), resolved)
    if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) {
      const parts = rel.split(path.sep)
      if (parts.length === 2 && parts[1] === skill) return true
    }
    const segments = resolved.split(path.sep)
    if (segments[segments.length - 1] !== skill) return false
    const snapIdx = segments.lastIndexOf('snapshots')
    return snapIdx >= 1 && segments[snapIdx - 1] === 'exports' && segments.length - snapIdx === 3 && Boolean(packageDigestFromSnapshotDir(segments[snapIdx + 1]))
  }
  const snapshotDigestOf = (targetPath: string): string | null => {
    const resolved = realOrSelf(targetPath)
    const rel = path.relative(realOrSelf(snapshotsRoot), resolved)
    if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) {
      const parts = rel.split(path.sep)
      if (parts.length === 2) return packageDigestFromSnapshotDir(parts[0])
    }
    const segments = resolved.split(path.sep)
    const snapIdx = segments.lastIndexOf('snapshots')
    if (snapIdx >= 1 && segments[snapIdx - 1] === 'exports' && segments.length - snapIdx === 3) {
      return packageDigestFromSnapshotDir(segments[snapIdx + 1])
    }
    return null
  }
  const matchesManagedTeamSource = (targetPath: string, skill: string) => {
    if (isSnapshotForSkill(targetPath, skill)) return true
    return allTeamRoots.some((r) => sameTarget(targetPath, path.join(r, 'skills', skill)))
  }
  const isManagedStoreSource = (targetPath: string, skill: string) =>
    sameTarget(targetPath, path.join(storeSkills, skill))
  const snapshotMatchesRevocation = (targetPath: string, skill: string, entry: TeamRevoked): boolean => {
    const resolved = realOrSelf(targetPath)
    const marker = readSnapshotRevocationMarker(resolved)
    if (marker) {
      if (typeof marker.name === 'string' && marker.name !== skill) return false
      if (isNameLevelRevocation(entry)) return true
      if (entry.packageDigest && typeof marker.packageDigest === 'string' && entry.packageDigest === marker.packageDigest) return true
      if (entry.sha256 && typeof marker.sha256 === 'string' && entry.sha256 === marker.sha256) return true
      if (entry.version && typeof marker.version === 'string' && entry.version === marker.version) return true
    }
    if (isNameLevelRevocation(entry)) return true
    const digest = snapshotDigestOf(resolved)
    if (entry.packageDigest && digest && entry.packageDigest === digest) return true
    if (entry.sha256) {
      const info = readSkillCopyDigests(resolved)
      if (info.sha256 && info.sha256 === entry.sha256) return true
    }
    return false
  }
  const copyMatchesRevocationContent = (copyInfo: { digest: string | null; packageDigest: string | null; sha256: string | null }, entry: TeamRevoked): boolean => {
    if (isNameLevelRevocation(entry)) return true
    if (entry.packageDigest && copyInfo.packageDigest && entry.packageDigest === copyInfo.packageDigest) return true
    if (entry.sha256 && copyInfo.sha256 && entry.sha256 === copyInfo.sha256) return true
    return false
  }
  // 先按名称决定来源，再看层级。普通团队技能可被项目同名技能遮蔽，
  // 但声明了 `mandatory: true` 的团队强制技能不可被项目覆盖。
  const owned = new Set(listSkills(scope, { cwd, home }))
  const teamByName = new Map<string, TeamSkillLike>(teamSkills.map((skill) => [skill.name, skill]))
  const mandatoryTeamNames = new Set(
    teamSkills.filter((skill) => skill.mandatory === true || skill.kind === 'policy').map((skill) => skill.name),
  )
  const entries: Array<{
    skill: string
    source: string
    level: string
    tier: string
    snapshotSource?: string | null
    packageDigest?: string
    mandatory?: boolean
    assetClass?: string
  }> = [
    ...[...owned]
      .filter((skill) => !mandatoryTeamNames.has(skill))
      .map((skill) => ({
        skill, source: path.join(storeSkills, skill), level: scope,
        tier: Object.hasOwn(tiers, skill) ? tiers[skill] : tierOf(readSkill(scope, skill, { cwd, home })?.text),
      })),
    ...teamSkills
      .filter((skill) => skill.mandatory === true || skill.kind === 'policy' || !owned.has(skill.name))
      .map((skill) => ({
        skill: skill.name,
        source: skill.dir,
        snapshotSource: skill.packageDigest ? snapshotPathForSkill(snapshotsRoot, skill.packageDigest, skill.name) : null,
        level: 'team',
        tier: tierOf(skill.text),
        ...(skill.packageDigest ? { packageDigest: skill.packageDigest } : {}),
        ...(skill.mandatory === true || skill.kind === 'policy' ? { mandatory: true } : {}),
        ...(skill.kind === 'policy' ? { assetClass: 'policy' } : {}),
      })),
  ]
  const prunable: OwnedRoot[] = [
    { root: storeSkills, reason: 'the store skill is gone, so this link points at nothing' },
    { root: snapshotsRoot, reason: 'the team export snapshot is gone, so this link points at nothing' },
  ]
  for (const r of allTeamRoots) {
    prunable.push({
      root: path.join(r, 'skills'),
      reason: 'the team source no longer has this skill, so this link points at nothing',
    })
  }
  // Skills the provider withdrew. A link created while the skill was published
  // still resolves — the file is on disk — so the dangling sweep cannot see it;
  // it has to be removed by name or by version/digest tombstone (across direct
  // team roots, inherited extends roots, and immutable export snapshots).
  // Non-symlink copies are only removed when recorded as managed with a matching
  // digest; unmanaged copies are reported and left untouched.
  const plans: ExportPlan[] = []
  for (const target of targets) {
    const root = targetRoot(target, { scope, cwd, home })
    if (!uninstall) {
      const plannedRevokedDests = new Set<string>()
      for (const entry of revokedEntries) {
        const skill = entry.name
        const dest = path.join(root, skill)
        if (plannedRevokedDests.has(dest)) continue
        const current = lstat(dest)
        if (!current) continue
        if (isLink(dest, current)) {
          const link = fs.readlinkSync(dest)
          const resolvedLink = linkTarget(dest, link)
          const snapshotManaged = isSnapshotForSkill(resolvedLink, skill)
          const teamManaged = allTeamRoots.some((r) => sameTarget(resolvedLink, path.join(r, 'skills', skill)))
          const storeManaged = isManagedStoreSource(resolvedLink, skill)
          if (snapshotManaged) {
            if (!snapshotMatchesRevocation(resolvedLink, skill, entry)) continue
            // An active newer team version is updated by the normal entry loop;
            // avoid emitting a duplicate remove plan for the same destination.
            if (activeTeamNames.has(skill) && !isNameLevelRevocation(entry)) continue
          } else if (teamManaged) {
            if (activeTeamNames.has(skill) && !isNameLevelRevocation(entry)) continue
            if (isNameLevelRevocation(entry)) {
              // always revoked
            } else {
              const info = readSkillCopyDigests(resolvedLink)
              const matches = (entry.packageDigest && info.packageDigest && entry.packageDigest === info.packageDigest) ||
                (entry.sha256 && info.sha256 && entry.sha256 === info.sha256)
              if (!matches) {
                // A dead link to a withdrawn team skill is still stale.
                if (fs.existsSync(resolvedLink)) continue
              }
            }
          } else if (storeManaged) {
            // A local store copy with the same name is blocked/refused by the
            // team revocation or denial; clean its old host link too.
            if (!isNameLevelRevocation(entry)) continue
          } else {
            continue
          }
          plannedRevokedDests.add(dest)
          plans.push({
            target: target.id,
            label: target.label,
            root,
            skill,
            source: resolvedLink,
            dest,
            action: 'remove',
            level: snapshotManaged || teamManaged ? 'team' : scope,
            reason: entry.reason
              ? `the team source revoked this skill (${entry.reason})`
              : 'the team source revoked this skill, so this link points at knowledge that is no longer published',
            note: 'the team source revoked this skill',
            cleanup: true,
            revocation: entry,
            ...(entry.packageDigest ? { revokedPackageDigest: entry.packageDigest } : {}),
            ...(entry.version ? { revokedVersion: entry.version } : {}),
            ...(revocationTimeOf(entry) ? { revokedAt: revocationTimeOf(entry) } : {}),
          })
          continue
        }
        // Non-symlink path (host copy or a user file with the same name).
        const info = readSkillCopyDigests(dest)
        const contentMatches = copyMatchesRevocationContent(info, entry)
        // If a newer active team version matches this copy, a v1 tombstone does
        // not make it stale.
        if (!contentMatches && activeTeamNames.has(skill) && !isNameLevelRevocation(entry)) continue
        const hostEntry = hostManifest.entries[dest] ?? null
        const managed = Boolean(hostEntry && hostCopyMatchesEntry(hostEntry, dest))
        if (managed && contentMatches) {
          plannedRevokedDests.add(dest)
          plans.push({
            target: target.id,
            label: target.label,
            root,
            skill,
            source: hostEntry!.source ?? dest,
            dest,
            action: 'remove',
            level: hostEntry!.level ?? 'team',
            reason: 'the team source revoked this skill; removing a managed host copy whose digest matches the recorded export',
            note: 'removing managed host copy of a revoked team skill',
            cleanup: true,
            copy: true,
            managedCopy: true,
            expectedDigest: hostEntry!.digest,
            expectedPackageDigest: hostEntry!.packageDigest,
            revocation: entry,
            ...(revocationTimeOf(entry) ? { revokedAt: revocationTimeOf(entry) } : {}),
          })
          continue
        }
        if (managed && !contentMatches) {
          // A managed copy of another (e.g. newer published) version is not stale.
          const activeSkill = teamByName.get(skill)
          if (activeSkill && activeSkill.packageDigest && info.packageDigest === activeSkill.packageDigest) continue
        }
        plannedRevokedDests.add(dest)
        plans.push({
          target: target.id,
          label: target.label,
          root,
          skill,
          source: hostEntry?.source ?? dest,
          dest,
          action: 'skip',
          level: 'team',
          reason: 'host-copy-unmanaged: existing path is not a nebis symlink and does not match a managed export digest; left untouched',
          note: 'host-copy-unmanaged',
          hostCopyUnmanaged: true,
          copy: true,
          code: 'host-copy-unmanaged',
          revocation: entry,
        })
      }
    }
    for (const entry of entries) {
      const { skill, source } = entry
      if (!uninstall && entry.tier !== 'core') {
        const dest = path.join(root, skill)
        if (!isLink(dest, lstat(dest))) continue
        // 旧链接可能来自被项目遮蔽的团队副本、团队源目录或历史不可变快照；
        // 只清理导出器直接指向的来源。
        const teamSource = teamByName.get(skill)?.dir
        const resolvedLink = linkTarget(dest, fs.readlinkSync(dest))
        const previous =
          [source, teamSource].find((candidate) => candidate && linksToSource(dest, candidate)) ??
          (matchesManagedTeamSource(resolvedLink, skill) ? resolvedLink : null)
        if (!previous) continue
        const reason = `loaded on demand (${entry.tier}) via ${INDEX_SKILL}`
        plans.push({
          target: target.id, label: target.label, root, skill, source: previous, dest,
          action: 'remove', level: previous === source ? entry.level : 'team', reason, note: reason,
        })
        continue
      }
      const problem = uninstall ? null : unusableSkill(path.join(source, 'SKILL.md'))
      if (problem) {
        const dest = path.join(root, skill)
        const current = lstat(dest)
        // A link that already exists still hands the agent a skill it cannot
        // use, so this is a repair, not just a refusal.
        if (isLink(dest, current) && sameTarget(linkTarget(dest, fs.readlinkSync(dest)), source)) {
          plans.push({
            id: target.id,
            label: target.label,
            skill,
            source,
            dest,
            action: 'remove',
            reason: `not exported: ${problem}`,
          })
        } else {
          plans.push({
            id: target.id,
            label: target.label,
            skill,
            source,
            dest,
            action: 'error',
            reason: `not exported: ${problem}`,
          })
        }
        continue
      }
      const desiredLinkTarget = entry.snapshotSource ?? source
      const planned = planOne({
        target,
        root,
        skill,
        source: desiredLinkTarget,
        dest: path.join(root, skill),
        uninstall,
      })
      // When uninstalling a team skill, also remove symlinks pointing at older
      // snapshots or direct team source directories.
      if (uninstall && entry.level === 'team' && planned.action === 'conflict') {
        const dest = path.join(root, skill)
        const current = lstat(dest)
        if (current && isLink(dest, current)) {
          const resolvedLink = linkTarget(dest, fs.readlinkSync(dest))
          if (matchesManagedTeamSource(resolvedLink, skill)) {
            plans.push({
              ...planned,
              action: 'remove',
              source: resolvedLink,
              reason: null,
              level: 'team',
            })
            continue
          }
        }
      }
      // If a team skill upgrades from a mutable team symlink or older snapshot
      // to a new immutable snapshot, replace the old managed link atomically.
      if (!uninstall && entry.level === 'team' && entry.snapshotSource && planned.action === 'conflict') {
        const dest = path.join(root, skill)
        const current = lstat(dest)
        if (current && isLink(dest, current)) {
          const resolvedLink = linkTarget(dest, fs.readlinkSync(dest))
          if (matchesManagedTeamSource(resolvedLink, skill)) {
            plans.push({
              target: target.id,
              label: target.label,
              root,
              skill,
              source: resolvedLink,
              dest,
              action: 'remove',
              level: 'team',
              reason: 'updating team skill link to immutable export snapshot',
            })
            plans.push({
              ...planned,
              action: 'create',
              source,
              snapshotSource: entry.snapshotSource,
              reason: null,
              level: 'team',
              ...(entry.packageDigest ? { packageDigest: entry.packageDigest } : {}),
              ...(entry.mandatory === true ? { mandatory: true } : {}),
              ...(entry.assetClass ? { assetClass: entry.assetClass } : {}),
            })
            continue
          }
        }
      }
      // A project copy wins over an optional team copy. If the current link
      // still points at a team source or an older snapshot, replace it rather
      // than treating our previous export as a foreign conflict.
      if (!uninstall && entry.level === 'project' && planned.action === 'conflict') {
        const dest = path.join(root, skill)
        const current = lstat(dest)
        if (current && isLink(dest, current)) {
          const resolvedLink = linkTarget(dest, fs.readlinkSync(dest))
          if (matchesManagedTeamSource(resolvedLink, skill)) {
            plans.push({
              target: target.id,
              label: target.label,
              root,
              skill,
              source: resolvedLink,
              dest,
              action: 'remove',
              level: 'team',
              reason: 'project copy now shadows the team skill',
              note: 'project copy now shadows the team skill',
            })
            plans.push({
              ...planned,
              action: 'create',
              source,
              reason: null,
              level: entry.level,
              ...(entry.packageDigest ? { packageDigest: entry.packageDigest } : {}),
              note: 'shadows the team copy',
            })
            continue
          }
        }
      }
      // If a mandatory team policy replaces an existing nebis store symlink
      // (e.g. project exported a same-name skill before the team marked it
      // mandatory), remove the shadowed store link first and relink to team.
      if (!uninstall && entry.mandatory === true && planned.action === 'conflict') {
        const dest = path.join(root, skill)
        const current = lstat(dest)
        if (current && isLink(dest, current) && linksToSource(dest, path.join(storeSkills, skill))) {
          plans.push({
            target: target.id,
            label: target.label,
            root,
            skill,
            source: path.join(storeSkills, skill),
            dest,
            action: 'remove',
            level: scope,
            reason: 'replaced by mandatory team policy',
            note: 'replaced by mandatory team policy',
          })
          plans.push({
            ...planned,
            action: 'create',
            source,
            ...(entry.snapshotSource ? { snapshotSource: entry.snapshotSource } : {}),
            reason: null,
            level: 'team',
            ...(entry.packageDigest ? { packageDigest: entry.packageDigest } : {}),
            mandatory: true,
            note: 'mandatory team policy overrides project copy',
          })
          continue
        }
      }
      // Once a shadowing project copy is gone, the team copy becomes the
      // effective one again. Replace the stale link into the project store
      // (which may now resolve to nothing) with the team skill's link.
      if (!uninstall && entry.level === 'team' && planned.action === 'conflict') {
        const dest = path.join(root, skill)
        const current = lstat(dest)
        if (current && isLink(dest, current) && linksToSource(dest, path.join(storeSkills, skill))) {
          plans.push({
            target: target.id,
            label: target.label,
            root,
            skill,
            source: path.join(storeSkills, skill),
            dest,
            action: 'remove',
            level: scope,
            reason: 'team copy now takes precedence over the removed project copy',
            note: 'team copy now takes precedence',
          })
          plans.push({
            ...planned,
            action: 'create',
            source,
            ...(entry.snapshotSource ? { snapshotSource: entry.snapshotSource } : {}),
            reason: null,
            level: 'team',
            ...(entry.packageDigest ? { packageDigest: entry.packageDigest } : {}),
            ...(entry.mandatory === true ? { mandatory: true } : {}),
            ...(entry.assetClass ? { assetClass: entry.assetClass } : {}),
          })
          continue
        }
      }
      plans.push({
        ...planned,
        source: entry.snapshotSource ? source : planned.source,
        ...(entry.snapshotSource ? { snapshotSource: entry.snapshotSource } : {}),
        level: entry.level,
        ...(entry.packageDigest ? { packageDigest: entry.packageDigest } : {}),
        ...(entry.mandatory === true ? { mandatory: true } : {}),
        ...(entry.assetClass ? { assetClass: entry.assetClass } : {}),
        // Exporting a copy that the agent will not load is worth saying: the
        // same name in a more specific scope wins, which is what `nebis skills`
        // now reports. Only for a real write, and only when both copies exist.
        ...(uninstall ? {} : shadowNote(scope, skill, { cwd, home })),
        // A project skill that shares a name with a team one hides it; say so
        // where the winning plan is printed, not only in `nebis skills`.
        ...(uninstall || entry.level !== 'project' || !teamByName.has(skill)
          ? {}
          : { note: 'shadows the team copy' }),
      })
    }
    {
      // A sweep for links that already point at nothing. It used to run only when
      // exporting, so `nebis export --uninstall` — the command whose whole job is
      // "remove what nebis put there" — reported "nothing to change" while leaving
      // a link whose store skill had been deleted.
      //
      // Only links that resolve inside a root this export manages are touched,
      // so a user's own symlink in the agent's skill directory is never removed.
      for (const link of danglingLinks(prunable, root)) {
        const existing = plans.find((plan) => plan.dest === link.dest)
        if (existing) continue
        plans.push({
          id: target.id,
          label: target.label,
          skill: link.skill,
          source: link.source,
          dest: link.dest,
          action: 'remove',
          reason: link.reason,
          // The removal is silent otherwise: `formatExportPlan` prints only the
          // source for a `remove`, so a link that disappeared because its team
          // skill was withdrawn would look like an ordinary unexport.
          note: link.reason,
        })
      }
      // Also sweep live links to immutable export snapshots whose skill has
      // been withdrawn from the team source (and is not in the current export).
      // A refusal cleanup only removes revoked/denied/dangling artifacts; it
      // must not treat every active team link as withdrawn just because the
      // refused export planned no new team entries.
      if (!uninstall && !cleanupOnly && fs.existsSync(root)) {
        const activeExportNames = new Set(entries.map((e) => e.skill))
        const realSnapshots = realOrSelf(snapshotsRoot)
        let dirEntries: fs.Dirent[]
        try {
          dirEntries = fs.readdirSync(root, { withFileTypes: true })
        } catch {
          dirEntries = []
        }
        for (const dirent of dirEntries) {
          if (!dirent.isSymbolicLink()) continue
          const dest = path.join(root, dirent.name)
          if (plans.some((plan) => plan.dest === dest)) continue
          let resolved: string
          try {
            resolved = linkTarget(dest, fs.readlinkSync(dest))
          } catch {
            continue
          }
          const rel = path.relative(realSnapshots, realOrSelf(resolved))
          if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) continue
          const parts = rel.split(path.sep)
          if (parts.length !== 2) continue
          if (activeExportNames.has(parts[1])) continue
          const reason = 'the team source no longer has this skill, so this link points at nothing'
          plans.push({
            id: target.id,
            label: target.label,
            skill: dirent.name,
            source: resolved,
            dest,
            action: 'remove',
            level: 'team',
            reason,
            note: reason,
          })
        }
      }
    }
  }
  return plans
}

/**
 * Detect live host symlinks pointing at team skills that are currently revoked
 * (across direct team roots, inherited `extends` roots, and immutable export
 * snapshots).
 */
export interface HostArtifactScanOptions {
  teamRoots?: string[]
  snapshotRoots?: Array<string | null | undefined>
  revocations?: RevocationInput[]
  targetDir: string | null
  hostManifest?: HostManifest | null
  scope?: string
  targetId?: string
  includeCopies?: boolean
}

function snapshotPathDigestInfo(resolved: string, snapshotRoots: string[]): { packageDigest: string | null; snapshotDir: string } | null {
  for (const root of snapshotRoots) {
    const rel = path.relative(realOrSelf(root), realOrSelf(resolved))
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) continue
    const parts = rel.split(path.sep)
    if (parts.length !== 2) continue
    return { packageDigest: packageDigestFromSnapshotDir(parts[0]), snapshotDir: resolved }
  }
  return null
}

/** Scan host roots for revoked symlinks and (optionally) managed/unmanaged copies. */
export function scanHostArtifacts({
  teamRoots = [],
  snapshotRoots = [],
  revocations = [],
  targetDir = null,
  hostManifest = null,
  scope,
  targetId,
  includeCopies = true,
}: HostArtifactScanOptions): { links: RevokedTeamLinkHit[]; copies: RevokedCopyHit[] } {
  const links: RevokedTeamLinkHit[] = []
  const copies: RevokedCopyHit[] = []
  if (!targetDir || !fs.existsSync(targetDir)) return { links, copies }
  const roots = (Array.isArray(teamRoots) ? teamRoots : []).filter((r): r is string => Boolean(r))
  const snaps = (Array.isArray(snapshotRoots) ? snapshotRoots : []).filter((r): r is string => Boolean(r))
  const entries = normalizeRevocations(revocations)
  // Snapshot directories carrying a local revoked.json marker are revocations
  // themselves, independent of whether a current team manifest is readable.
  for (const snapRoot of snaps) {
    let digestDirs: fs.Dirent[]
    try {
      digestDirs = fs.readdirSync(snapRoot, { withFileTypes: true })
    } catch {
      continue
    }
    for (const digestDir of digestDirs) {
      if (!digestDir.isDirectory() || digestDir.name.startsWith('.')) continue
      const packageDigest = packageDigestFromSnapshotDir(digestDir.name)
      let skillDirs: fs.Dirent[]
      try {
        skillDirs = fs.readdirSync(path.join(snapRoot, digestDir.name), { withFileTypes: true })
      } catch {
        continue
      }
      for (const skillDir of skillDirs) {
        if (!skillDir.isDirectory() || skillDir.name.startsWith('.')) continue
        const leaf = path.join(snapRoot, digestDir.name, skillDir.name)
        const marker = readSnapshotRevocationMarker(leaf)
        if (!marker) continue
        entries.push({
          name: typeof marker.name === 'string' ? marker.name : skillDir.name,
          reason: typeof marker.reason === 'string' ? marker.reason : null,
          since: typeof marker.since === 'string' ? marker.since : null,
          revokedAt: typeof marker.revokedAt === 'string' ? marker.revokedAt : null,
          version: typeof marker.version === 'string' ? marker.version : null,
          sha256: typeof marker.sha256 === 'string' ? marker.sha256 : null,
          packageDigest: typeof marker.packageDigest === 'string' ? marker.packageDigest : packageDigest,
          status: marker.status === 'tombstone' ? 'tombstone' : 'revoked',
        })
      }
    }
  }
  const byName = new Map<string, TeamRevoked[]>()
  for (const entry of entries) {
    const list = byName.get(entry.name) ?? []
    list.push(entry)
    byName.set(entry.name, list)
  }
  for (const [skill, skillEntries] of byName) {
    const dest = path.join(targetDir, skill)
    const current = lstat(dest)
    if (!current) continue
    if (isLink(dest, current)) {
      const resolved = linkTarget(dest, fs.readlinkSync(dest))
      const snap = snapshotPathDigestInfo(resolved, snaps)
      const marker = snap ? readSnapshotRevocationMarker(resolved) : null
      const inTeam = roots.some((r) => sameTarget(resolved, path.join(r, 'skills', skill)))
      let matched = false
      if (snap) {
        matched = Boolean(marker) || skillEntries.some((entry) => {
          if (isNameLevelRevocation(entry)) return true
          if (entry.packageDigest && snap.packageDigest && entry.packageDigest === snap.packageDigest) return true
          if (entry.sha256) {
            const info = readSkillCopyDigests(resolved)
            if (info.sha256 && info.sha256 === entry.sha256) return true
          }
          if (entry.version && typeof marker?.version === 'string' && entry.version === marker.version) return true
          return false
        })
      } else if (inTeam) {
        const exists = fs.existsSync(resolved)
        const info = exists ? readSkillCopyDigests(resolved) : null
        matched = skillEntries.some((entry) => {
          if (isNameLevelRevocation(entry)) return true
          if (!exists) return true
          if (entry.packageDigest && info?.packageDigest && entry.packageDigest === info.packageDigest) return true
          if (entry.sha256 && info?.sha256 && entry.sha256 === info.sha256) return true
          return false
        })
      }
      if (matched) {
        const matchedEntry = skillEntries.find((entry) => isNameLevelRevocation(entry) || !snap?.packageDigest || entry.packageDigest === snap.packageDigest || entry.packageDigest == null) ?? skillEntries[0]
        links.push({
          skill,
          dest,
          target: resolved,
          warning: 'live host symlink points to a revoked team skill; run `nebis export --write` and reload host to clear cached copies',
          ...(targetId ? { targetId } : {}),
          ...(scope ? { scope } : {}),
          ...(matchedEntry ? { revokedAt: revocationTimeOf(matchedEntry), reason: matchedEntry.reason ?? null, version: matchedEntry.version ?? null, packageDigest: matchedEntry.packageDigest ?? null } : {}),
        })
      }
      continue
    }
    if (!includeCopies) continue
    const copyInfo = readSkillCopyDigests(dest)
    const hostEntry = hostManifest?.entries[dest] ?? null
    const managed = Boolean(hostEntry && hostCopyMatchesEntry(hostEntry, dest))
    const contentMatches = skillEntries.some((entry) => {
      if (isNameLevelRevocation(entry)) return true
      if (entry.packageDigest && copyInfo.packageDigest && entry.packageDigest === copyInfo.packageDigest) return true
      if (entry.sha256 && copyInfo.sha256 && entry.sha256 === copyInfo.sha256) return true
      return false
    })
    if (managed && !contentMatches) continue
    const matchedEntry = skillEntries[0]
    if (managed && contentMatches) {
      copies.push({
        skill,
        dest,
        managed: true,
        code: 'host-copy-managed',
        digest: copyInfo.digest,
        packageDigest: copyInfo.packageDigest,
        warning: 'managed host copy of a revoked team skill; `nebis export --write` will remove it (reload host to clear cached copies)',
        ...(targetId ? { targetId } : {}),
        ...(scope ? { scope } : {}),
        ...(matchedEntry ? { revokedAt: revocationTimeOf(matchedEntry), reason: matchedEntry.reason ?? null } : {}),
      })
    } else {
      copies.push({
        skill,
        dest,
        managed: false,
        code: 'host-copy-unmanaged',
        digest: copyInfo.digest,
        packageDigest: copyInfo.packageDigest,
        warning: 'host-copy-unmanaged: non-symlink host copy of a revoked team skill has no matching managed digest; report only, not deleted',
        ...(targetId ? { targetId } : {}),
        ...(scope ? { scope } : {}),
        ...(matchedEntry ? { revokedAt: revocationTimeOf(matchedEntry), reason: matchedEntry.reason ?? null } : {}),
      })
    }
  }
  return { links, copies }
}

export function findRevokedTeamLinks(
  teamRoots: string[] = [],
  snapshotsRoot: string | string[] | null = null,
  revokedNames: RevocationInput[] = [],
  targetDir: string | null = null,
  options: Partial<HostArtifactScanOptions> = {},
): RevokedTeamLinkHit[] {
  const snapshotRoots = Array.isArray(snapshotsRoot) ? snapshotsRoot : snapshotsRoot ? [snapshotsRoot] : []
  return scanHostArtifacts({
    ...options,
    teamRoots,
    snapshotRoots,
    revocations: revokedNames,
    targetDir,
    includeCopies: false,
  }).links
}
