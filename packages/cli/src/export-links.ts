/**
 * Export target catalog, dangling-link sweep and link planning.
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { allAdapters } from './adapters.js'
import type { Adapter } from './adapters-catalog.js'
import { layout, listSkills, readSkill } from './store.js'
import { ValidationError, assertSkillFrontmatter } from './validate.js'
import { conflictMarker } from './text.js'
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
  }: {
    cwd?: string
    home?: string
    uninstall?: boolean
    teamSkills?: TeamSkillLike[]
    teamRoot?: string | null
    teamRoots?: string[]
    tiers?: Record<string, string>
    revokedSkills?: string[]
  } = {},
): ExportPlan[] {
  const storeRoot = path.resolve(layout(scope, { cwd, home }).root)
  const storeSkills = path.resolve(layout(scope, { cwd, home }).skills)
  const snapshotsRoot = path.join(storeRoot, 'exports', 'snapshots')
  const allTeamRoots = [...new Set([teamRoot, ...(Array.isArray(teamRoots) ? teamRoots : [])].filter((r): r is string => Boolean(r)))]
  const isSnapshotForSkill = (targetPath: string, skill: string) => {
    const resolved = realOrSelf(targetPath)
    const rel = path.relative(realOrSelf(snapshotsRoot), resolved)
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return false
    const parts = rel.split(path.sep)
    return parts.length === 2 && parts[1] === skill
  }
  const matchesManagedTeamSource = (targetPath: string, skill: string) => {
    if (isSnapshotForSkill(targetPath, skill)) return true
    return allTeamRoots.some((r) => sameTarget(targetPath, path.join(r, 'skills', skill)))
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
        snapshotSource: skill.packageDigest ? path.join(snapshotsRoot, skill.packageDigest, skill.name) : null,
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
  // it has to be removed by name (across direct team roots, inherited extends
  // roots, and immutable export snapshots).
  const revoked = new Set(Array.isArray(revokedSkills) ? revokedSkills : [])
  const plans: ExportPlan[] = []
  for (const target of targets) {
    const root = targetRoot(target, { scope, cwd, home })
    if (!uninstall) {
      for (const skill of revoked) {
        const dest = path.join(root, skill)
        const current = lstat(dest)
        if (!current) continue
        if (!isLink(dest, current)) continue
        const link = fs.readlinkSync(dest)
        const resolvedLink = linkTarget(dest, link)
        if (!matchesManagedTeamSource(resolvedLink, skill)) continue
        plans.push({
          target: target.id,
          label: target.label,
          skill,
          source: resolvedLink,
          dest,
          action: 'remove',
          level: 'team',
          reason: 'the team source revoked this skill, so this link points at knowledge that is no longer published',
          note: 'the team source revoked this skill',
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
      if (!uninstall && fs.existsSync(root)) {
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
export function findRevokedTeamLinks(
  teamRoots: string[] = [],
  snapshotsRoot: string | null = null,
  revokedNames: string[] = [],
  targetDir: string | null = null,
): RevokedTeamLinkHit[] {
  const revoked = new Set(Array.isArray(revokedNames) ? revokedNames : [])
  if (revoked.size === 0 || !targetDir || !fs.existsSync(targetDir)) return []
  const roots = (Array.isArray(teamRoots) ? teamRoots : []).filter((r): r is string => Boolean(r))
  const hits: RevokedTeamLinkHit[] = []
  for (const skill of revoked) {
    const dest = path.join(targetDir, skill)
    const current = lstat(dest)
    if (!current || !isLink(dest, current)) continue
    const resolved = linkTarget(dest, fs.readlinkSync(dest))
    const inSnapshots = (() => {
      if (!snapshotsRoot) return false
      const rel = path.relative(path.resolve(snapshotsRoot), path.resolve(resolved))
      if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return false
      const parts = rel.split(path.sep)
      return parts.length === 2 && parts[1] === skill
    })()
    const inTeam = roots.some((r) => sameTarget(resolved, path.join(r, 'skills', skill)))
    if (inSnapshots || inTeam) {
      hits.push({
        skill,
        dest,
        target: resolved,
        warning: 'live host symlink points to a revoked team skill; run `nebis export --write` and reload host to clear cached copies',
      })
    }
  }
  return hits
}
