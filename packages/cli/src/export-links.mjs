/**
 * Export target catalog, dangling-link sweep and link planning.
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { allAdapters } from './adapters.mjs'
import { layout, listSkills, readSkill } from './store.mjs'
import { ValidationError, assertSkillFrontmatter } from './validate.mjs'
import { conflictMarker } from './text.mjs'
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
} from './export-primitives.mjs'

const UNIVERSAL_TARGET = {
  id: 'agents',
  label: 'Agent Skills (universal)',
  project: (cwd) => path.join(cwd, '.agents', 'skills'),
  user: (home) => path.join(home, '.agents', 'skills'),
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
function exportTargetOf(adapter) {
  const declared = adapter?.exportTargets
  if (!declared || typeof declared !== 'object') return null
  // Manifests are external input: a target must stay a relative path beneath
  // the project root / home. Absolute paths, `..`, separators inside a segment
  // or NUL would let a third-party manifest point export writes elsewhere.
  const relativeParts = (parts) => Array.isArray(parts) && parts.length > 0 &&
    parts.every((part) => typeof part === 'string' && part !== '' && part !== '.' && part !== '..' &&
      !part.includes('/') && !part.includes('\\') && !part.includes('\0'))
  const project = relativeParts(declared.project) ? declared.project : null
  const user = relativeParts(declared.user) ? declared.user : null
  // `targetRoot` resolves either scope unconditionally; a half-declared target
  // would be a crash in `export --all` or `doctor`, so it is not offered.
  if (!project || !user) return null
  return {
    id: adapter.id,
    label: adapter.label,
    project: (cwd) => path.join(cwd, ...project),
    user: (home) => path.join(home, ...user),
    detect: ({ cwd, home }) =>
      (home && isDir(path.join(home, ...user.slice(0, -1)))) ||
      (cwd && isDir(path.join(cwd, ...project.slice(0, -1)))),
  }
}

/** Every export target this installation knows: universal, then each adapter. */
export function skillTargets({ cwd = process.cwd(), kernelRoot = DEFAULT_KERNEL_ROOT } = {}) {
  return [UNIVERSAL_TARGET, ...allAdapters({ cwd, kernelRoot }).map(exportTargetOf).filter(Boolean)]
}

export function targetRoot(target, { scope, cwd = process.cwd(), home = os.homedir() }) {
  return scope === 'user' ? target.user(home) : target.project(cwd)
}

/**
 * Default is "the universal target plus tools that look installed". `--all`
 * includes every known target; `--tool` selects exactly one.
 */
export function selectTargets({ tool = null, all = false } = {}, { cwd = process.cwd(), home = os.homedir(), kernelRoot = DEFAULT_KERNEL_ROOT } = {}) {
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

function planOne({ target, root, skill, source, dest, uninstall }) {
  const entry = {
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
function danglingLinks(owned, root) {
  const found = []
  let entries
  try {
    entries = fs.readdirSync(root, { withFileTypes: true })
  } catch {
    return found
  }
  for (const entry of entries) {
    if (!entry.isSymbolicLink()) continue
    const dest = path.join(root, entry.name)
    let resolved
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
export function teamDanglingLinks(teamRoot, targetSkillsRoot) {
  return danglingLinks(
    [{ root: path.join(teamRoot, 'skills'), reason: 'the team source no longer has this skill, so this link points at nothing' }],
    targetSkillsRoot,
  )
}

const MAX_SKILL_BYTES = 256 * 1024

/**
 * Why a skill cannot be exported, or null when it is fine.
 *
 * A body over the limit, or one that is not valid UTF-8, is not a skill an
 * agent can use — linking it just moves the problem into the agent's context.
 */
export function unusableSkill(file) {
  let bytes
  try {
    bytes = fs.readFileSync(file)
  } catch {
    return 'the skill file cannot be read'
  }
  if (bytes.length > MAX_SKILL_BYTES) {
    return `${bytes.length} bytes exceeds the ${MAX_SKILL_BYTES}-byte limit`
  }
  let text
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
function shadowNote(scope, skill, { cwd, home }) {
  const has = (other) => listSkills(other, { cwd, home }).includes(skill)
  if (scope === 'user' && has('project')) {
    return { note: 'shadowed by the project copy while inside this repository' }
  }
  if (scope === 'project' && has('user')) {
    return { note: 'shadows the user-scope copy of the same name' }
  }
  return {}
}

export function planExport(
  scope,
  targets,
  {
    cwd = process.cwd(),
    home = os.homedir(),
    uninstall = false,
    teamSkills = [],
    teamRoot = null,
    tiers = {},
    revokedSkills = [],
  } = {},
) {
  const storeSkills = path.resolve(layout(scope, { cwd, home }).skills)
  // 先按名称决定来源，再看层级。普通团队技能可被项目同名技能遮蔽，
  // 但声明了 `mandatory: true` 的团队强制技能不可被项目覆盖。
  const owned = new Set(listSkills(scope, { cwd, home }))
  const teamByName = new Map(teamSkills.map((skill) => [skill.name, skill]))
  const mandatoryTeamNames = new Set(
    teamSkills.filter((skill) => skill.mandatory === true || skill.kind === 'policy').map((skill) => skill.name),
  )
  const entries = [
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
        level: 'team',
        tier: tierOf(skill.text),
        ...(skill.packageDigest ? { packageDigest: skill.packageDigest } : {}),
        ...(skill.mandatory === true || skill.kind === 'policy' ? { mandatory: true } : {}),
        ...(skill.kind === 'policy' ? { assetClass: 'policy' } : {}),
      })),
  ]
  const prunable = [{ root: storeSkills, reason: 'the store skill is gone, so this link points at nothing' }]
  if (teamRoot) {
    prunable.push({
      root: path.join(teamRoot, 'skills'),
      reason: 'the team source no longer has this skill, so this link points at nothing',
    })
  }
  // Skills the provider withdrew. A link created while the skill was published
  // still resolves — the file is on disk — so the dangling sweep cannot see it;
  // it has to be removed by name.
  const revoked = new Set(Array.isArray(revokedSkills) ? revokedSkills : [])
  const plans = []
  for (const target of targets) {
    const root = targetRoot(target, { scope, cwd, home })
    if (!uninstall) {
      for (const skill of revoked) {
        const dest = path.join(root, skill)
        const current = lstat(dest)
        if (!current) continue
        if (!isLink(dest, current)) continue
        const link = fs.readlinkSync(dest)
        if (!sameTarget(linkTarget(dest, link), path.join(teamRoot ?? '', 'skills', skill))) continue
        plans.push({
          target: target.id,
          label: target.label,
          skill,
          source: path.join(teamRoot ?? '', 'skills', skill),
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
        // 旧链接可能来自被项目遮蔽的团队副本，只清理导出器直接指向的来源。
        const teamSource = teamByName.get(skill)?.dir
        const previous = [source, teamSource].find((candidate) => candidate && linksToSource(dest, candidate))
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
      const planned = planOne({
        target,
        root,
        skill,
        source,
        dest: path.join(root, skill),
        uninstall,
      })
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
            reason: null,
            level: 'team',
            ...(entry.packageDigest ? { packageDigest: entry.packageDigest } : {}),
            mandatory: true,
            note: 'mandatory team policy overrides project copy',
          })
          continue
        }
      }
      plans.push({
        ...planned,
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
    }
  }
  return plans
}

