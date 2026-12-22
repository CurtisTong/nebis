/**
 * `export` command implementation.
 *
 * Renders the memory/index skills and links them into host directories.
 *
 * Extracted from cli.mjs (batch 7b) without behaviour changes.
 */

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { INDEX_SKILL, MEMORY_SKILL, applyExport, descriptionOf, generateIndexSkill, tierOf, formatExportPlan, MAX_CLAIM_CHARS, generateMemorySkill, planExport, renderMemorySkill, selectTargets, targetRoot, unusableSkill } from './export.mjs'
import { allAdapters } from './adapters.mjs'
import { activeMemory, lifecycleOf } from './lifecycle.mjs'
import { discoverProjectRoot } from './scope.mjs'
import { loadTeam } from './team.mjs'
import { SKILL_NAME, ValidationError } from './validate.mjs'
import { layout, listSkills, readMemory, readSkill, skillDir, withStoreLock } from './store.mjs'
import { exists } from './util.mjs'
import { createZip } from './zip.mjs'
import { KERNEL_ROOT, VERSION, die, loadConfig, out, resolvedScope } from './cli-core.mjs'

/**
 * Say what the renderer left out. A skill that claims to be project memory but
 * silently omits the oldest claims is worse than one that says so.
 */
function memoryNoteSuffix(memory) {
  if (!memory || typeof memory.dropped !== 'number') return ''
  const parts = []
  if (memory.dropped > 0) {
    parts.push(
      `${memory.rendered} of ${memory.entries} entries; ${memory.dropped} older entr${memory.dropped === 1 ? 'y' : 'ies'} not rendered`,
    )
  }
  if (memory.truncated > 0) parts.push(`${memory.truncated} claim(s) cut at ${MAX_CLAIM_CHARS} chars`)
  return parts.length > 0 ? ` (${parts.join('; ')})` : ''
}

function packDescriptor(pack, cwd) {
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

function packSegmentsProblem(segments, base) {
  if (!Array.isArray(segments) || segments.length === 0) return 'must be a non-empty array of path segments'
  for (const segment of segments) {
    if (typeof segment !== 'string' || segment === '' || segment === '.' || segment === '..' ||
        segment.includes('/') || segment.includes('\\') || segment.includes('\0')) {
      return `contains an unusable path segment: ${JSON.stringify(segment)}`
    }
  }
  const resolved = path.resolve(base, ...segments)
  const relative = path.relative(path.resolve(base), resolved)
  if (relative.startsWith('..') || path.isAbsolute(relative)) return 'resolves outside the builtin directory'
  return null
}

function packDescriptorProblem(descriptor) {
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

function packYamlValue(value) {
  const text = String(value ?? '').replace(/\s+/g, ' ').trim()
  return /^[A-Za-z0-9\u4e00-\u9fff][^:#\n]*$/.test(text) ? text : JSON.stringify(text)
}

/**
 * The uploaded archive is a derived copy: a host importer may ask for extra
 * frontmatter fields while the source skill in the store stays untouched. The
 * host's field list lives in adapter metadata (`adapter.pack.frontmatter`).
 */
function packSkillText(text, name, descriptor) {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n/.exec(String(text ?? ''))
  if (!match) return String(text ?? '')
  const body = String(text).slice(match[0].length)
  const lines = match[1].split(/\r?\n/)
  const hasKey = (key) => lines.some((line) => line.startsWith(`${key}:`))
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

function collectSkillEntries(skillRoot, name, { transform = true, descriptor } = {}) {
  let root = skillRoot
  try {
    if (fs.lstatSync(skillRoot).isSymbolicLink()) root = fs.realpathSync(skillRoot)
  } catch {
    /* the read below reports the missing path */
  }
  const entries = []
  const walk = (dir, rel) => {
    const names = fs.readdirSync(dir).sort()
    for (const entryName of names) {
      const full = path.join(dir, entryName)
      const relName = rel ? `${rel}/${entryName}` : entryName
      const stat = fs.lstatSync(full)
      if (stat.isSymbolicLink()) throw new Error(`symlinked file is not allowed in a skill pack: ${relName}`)
      if (stat.isDirectory()) {
        walk(full, relName)
      } else if (stat.isFile()) {
        let data = fs.readFileSync(full)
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
  return entries
}

function skillZip(name, skillRoot, descriptor) {
  // One skill per archive. Verified by a real host importer: a root-level
  // SKILL.md with sibling references/ uploads and installs under its skill dir.
  return createZip(collectSkillEntries(skillRoot, name, { descriptor }))
}

function packPathError(target, base, { checkBase = false } = {}) {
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

function packOutputFileError(file) {
  const stat = fs.lstatSync(file, { throwIfNoEntry: false })
  if (!stat) return null
  if (stat.isSymbolicLink()) return `refusing symlinked output file: ${file}`
  if (!stat.isFile()) return `refusing non-regular output file: ${file}`
  if (stat.nlink > 1) return `refusing hard-linked output file: ${file}`
  return null
}

function writeBufferAtomic(file, buffer) {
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

export function cmdExportPack(flags, cwd) {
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
    ? path.resolve(cwd, flags.out)
    : path.join(layout(scope, { cwd: base, home }).exports, descriptor.id)
  const safetyBase = customOut ? path.dirname(outDir) : storeRoot
  const dirError = packPathError(outDir, safetyBase, { checkBase: customOut })
  if (dirError) die(dirError, 5)

  const warnings = []
  const skipped = []
  const zipFiles = []
  let memorySummary = { entries: 0, rendered: 0, included: false }

  const addZip = (name, kind, buffer) => {
    zipFiles.push({ name, kind, buffer })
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
      if (selectedSkill === name) die(`cannot pack ${name}: ${err.message}`, 2)
      skipped.push({ skill: name, reason: err.message })
      warnings.push(`${name}: ${err.message}`)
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
      const team = scope === 'project'
        ? loadTeam({ cwd: base, home, config: loadConfig(base) })
        : { skills: [] }
      const candidates = []
      const seen = new Set()
      for (const name of owned) {
        if (name === MEMORY_SKILL || name === builtinName) continue
        seen.add(name)
        const skill = readSkill(scope, name, { cwd: base, home })
        if (!skill) continue
        candidates.push({ name, skill, dir: skillDir(scope, name, { cwd: base, home }), level: scope })
      }
      for (const skill of team.skills ?? []) {
        if (seen.has(skill.name) || skill.name === MEMORY_SKILL || skill.name === builtinName) continue
        seen.add(skill.name)
        candidates.push({ name: skill.name, skill, dir: skill.dir, level: 'team' })
      }
      if (selectedSkill !== null) {
        const found = candidates.find((candidate) => candidate.name === selectedSkill)
        if (!found) die(`skill not found in the ${scope} store: ${selectedSkill}`, 2)
        candidates.splice(0, candidates.length, found)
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
          addZip(`${name}.zip`, kind, skillZip(name, dir, descriptor))
        } catch (err) {
          skipped.push({ skill: name, reason: err.message })
          warnings.push(`${name}: ${err.message}`)
        }
      }
    }
  }

  // The instruction file is not a skill archive, but it belongs beside them so
  // the upload steps travel with the package.
  const planned = [
    ...zipFiles.map((entry) => ({ name: entry.name, kind: entry.kind, buffer: entry.buffer })),
  ]
  const instructionName = descriptor.instruction?.name ?? null
  if (instructionName) {
    const source = path.join(KERNEL_ROOT, 'builtin', ...(descriptor.instruction.source ?? []))
    let instruction
    try {
      instruction = fs.readFileSync(source)
    } catch (err) {
      die(`cannot read pack instruction template ${source}: ${err.message}`, 2)
    }
    planned.push({ name: instructionName, kind: 'instruction', buffer: instruction })
  }

  const generated = planned.map((entry) => {
    const file = path.join(outDir, entry.name)
    const error = packOutputFileError(file)
    if (error) die(error, 5)
    const stat = fs.lstatSync(file, { throwIfNoEntry: false })
    const before = stat ? fs.readFileSync(file) : null
    const action = !stat ? 'create' : before.equals(entry.buffer) ? 'unchanged' : 'update'
    return { ...entry, file, action, bytes: entry.buffer.length, applied: false }
  })

  if (flags.write) {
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
  }

  const payload = {
    pack,
    scope,
    dryRun: !flags.write,
    outDir,
    memory: memorySummary,
    files: generated.map((entry) => ({
      name: entry.name,
      kind: entry.kind,
      action: entry.action,
      bytes: entry.bytes,
      applied: entry.applied,
    })),
    skipped,
    warnings,
  }
  const changed = generated.filter((entry) => entry.action === 'create' || entry.action === 'update')
  const lines = [
    `export --pack ${pack} (${flags.write ? 'files written' : 'dry run — add --write to apply'})`,
    `scope: ${scope}`,
    `outDir: ${outDir}`,
    `memory: ${memorySummary.included ? `included (${memorySummary.rendered}/${memorySummary.entries} entries)` : 'not included'}`,
    '',
    ...generated.map((entry) => `${entry.action.padEnd(10)} ${entry.name}  (${entry.kind}, ${entry.bytes} bytes)`),
    ...(skipped.length > 0 ? ['', ...skipped.map((entry) => `skipped ${entry.skill}: ${entry.reason}`)] : []),
    ...(warnings.length > 0 ? ['', ...warnings.map((warning) => `warning: ${warning}`)] : []),
    '',
    changed.length === 0 ? 'nothing to change.' : `${changed.length} file(s) ${flags.write ? 'written' : 'would change'}.`,
  ]
  out(payload, flags.json, lines.join('\n'))
}

export function cmdExport(flags, cwd) {
  if (flags.pack !== undefined) return cmdExportPack(flags, cwd)
  if (flags.out !== undefined) die('--out requires export --pack', 2)
  if (flags.skill !== undefined) die('--skill is only for export --pack', 2)
  const scope = resolvedScope(flags, cwd)
  const home = os.homedir()
  // Export into the project root, not the subdirectory the command ran from.
  const base = scope === 'project' ? discoverProjectRoot(cwd, { home }) : cwd
  if (!exists(layout(scope, { cwd: base, home }).root)) {
    die(`no ${scope} store at ${layout(scope, { cwd: base, home }).root} — run nebis init --scope ${scope} first`, 2)
  }

  let targets
  try {
    targets = selectTargets({ tool: flags.tool, all: flags.all }, { cwd: base, home })
  } catch (err) {
    // A contradictory flag pair is a bad invocation, not a crash.
    if (err instanceof ValidationError) die(err.message, 2)
    throw err
  }
  if (!targets) die(`unknown --tool: ${flags.tool}`, 2)
  if (targets.length === 0) die('no export targets detected; pass --tool or --all', 2)

  // Tolerant here: the counts are for display. `generateMemorySkill` is the
  // place that refuses to write from an unreadable file, so `--write` still
  // fails loudly instead of shipping a skill with holes.
  const storeRows = readMemory(scope, { cwd: base, home, onError: () => {} })
  const merged = activeMemory(storeRows).filter(
    (entry) => typeof entry.claim === 'string' && entry.claim.trim() !== '',
  )
  // What the generated skill deliberately leaves out. A count that only names
  // the included entries says nothing about a claim that expired yesterday.
  const memoryLifecycle = (() => {
    const counts = { active: 0, scheduled: 0, expired: 0 }
    for (const row of storeRows) {
      const state = lifecycleOf(row)
      if (state in counts) counts[state] += 1
    }
    return counts
  })()

  // Team knowledge is consumed where the project is: the project store wins a
  // name clash, so the team copy of a name the repo already defines is skipped
  // rather than linked and never loaded. A user-scope export is the developer's
  // own view and leaves the team source alone. Loaded before the tiers so a team
  // skill's own `tier` can decide whether it is linked or listed.
  const team =
    scope === 'project'
      ? loadTeam({ cwd: base, home, config: loadConfig(base) })
      : { configured: false, skills: [], revoked: [], deprecated: [], problems: [] }

  // Which skills load every turn and which wait for a matching task. The tier
  // lives in the body's frontmatter, so it travels with the skill — including a
  // team skill, whose provider decides how much context it may cost.
  const tiers = {}
  for (const name of listSkills(scope, { cwd: base, home })) {
    const skill = readSkill(scope, name, { cwd: base, home })
    if (skill) tiers[name] = tierOf(skill.text)
  }
  for (const skill of team.skills ?? []) {
    if (tiers[skill.name] === undefined) tiers[skill.name] = tierOf(skill.text)
  }

  let index
  if (flags.uninstall) {
    index = { name: INDEX_SKILL, entries: 0, retained: true }
  } else {
    // A team skill the project does not shadow can be on demand too.
    const ownNames = new Set(listSkills(scope, { cwd: base, home }))
    index = generateIndexSkill(scope, {
      cwd: base,
      home,
      tiers,
      teamSkills: (team.skills ?? []).filter((skill) => !ownNames.has(skill.name)),
      dryRun: !flags.write,
    })
    if (index.error) die(index.error, 3)
  }

  let memory
  if (flags.uninstall) {
    memory = { name: MEMORY_SKILL, entries: merged.length, retained: true, lifecycle: memoryLifecycle }
  } else {
    // The generated skill is a read of memory.jsonl plus a write into skills/
    // and versions/. An accept running at the same moment would otherwise be
    // baked in half-applied. The dry run goes through the same path with
    // `dryRun` set, so the plan and the write agree — a plan that decided
    // "would generate" from a row count could never report "unchanged", even
    // right after the write it had already made.
    memory = withStoreLock(
      scope,
      () => generateMemorySkill(scope, { cwd: base, home, dryRun: !flags.write }),
      { cwd: base, home },
    )
    if (memory.error) die(memory.error, 3)
  }

  const results = planExport(scope, targets, {
    cwd: base,
    home,
    uninstall: flags.uninstall,
    teamSkills: team.skills,
    teamRoot: team.root ?? null,
    tiers,
    revokedSkills: (team.revoked ?? []).map((item) => item.name),
  }).map((plan) => applyExport(plan, { write: flags.write }))
  const changed = results.filter((r) => r.action === 'create' || r.action === 'remove')
  const refused = results.filter((r) => r.action === 'conflict' || r.action === 'error')
  // Store artefacts are changes too, and counting only the links made the
  // summary lie in the case that matters most: an accepted memory that has no
  // new skill to link regenerates `nebis-memory` and nothing else, so the run
  // said "nothing to change" while its own header said "would generate". A
  // reader takes the bottom line, concludes the memory never landed, and does
  // not reach for `--write` — which is the whole point of a low-risk accept.
  //
  // Direction is tracked separately because a store file that is going away is
  // not one that was written, and "1 store file(s) written" for a removal is
  // the same class of wrong as the link count reporting "written" for a prune.
  const storeWritten = (memory.written ? 1 : 0) + (index.written ? 1 : 0)
  const storeRemoved = (memory.removed ? 1 : 0) + (index.removed ? 1 : 0)
  const storeWouldWrite =
    (memory.wouldWrite === true && memory.wouldRemove !== true ? 1 : 0) +
    (index.wouldWrite === true && index.wouldRemove !== true ? 1 : 0)
  const storeWouldRemove = (memory.wouldRemove === true ? 1 : 0) + (index.wouldRemove === true ? 1 : 0)
  const storeChanged = storeWritten + storeRemoved + storeWouldWrite + storeWouldRemove
  const linkCreated = changed.filter((r) => r.action === 'create').length
  const linkRemoved = changed.filter((r) => r.action === 'remove').length
  const noun = merged.length === 1 ? 'entry' : 'entries'
  const lifecycleNote =
    memoryLifecycle.scheduled + memoryLifecycle.expired > 0
      ? `, ${memoryLifecycle.scheduled} not yet valid, ${memoryLifecycle.expired} expired (not rendered)`
      : ''
  const memoryNote = flags.uninstall
    ? `${merged.length} active ${noun} in the store (store retained)`
    : memory.error
      ? 'error'
      : memory.removed
        ? 'removed: no merged entries'
        : memory.written
          ? `generated${memoryNoteSuffix(memory)}${lifecycleNote}`
          : memory.unchanged
            ? `unchanged${memoryNoteSuffix(memory)}${lifecycleNote}`
            : memory.wouldWrite
              ? `${memory.wouldRemove ? 'would remove' : 'would generate'}${lifecycleNote}`
              : `no active ${noun}${lifecycleNote}`

  const verb = flags.uninstall ? 'unexport' : 'export'
  const lines = [
    // The header must not claim a write that did not happen: with every path
    // refused the run changes nothing, and saying "files written" reads as
    // success for a command that is about to exit 5.
    flags.write && changed.length === 0 && storeChanged === 0 && refused.length > 0
      ? `${verb} (nothing written — ${refused.length} path(s) refused)`
      : flags.write
        ? `${verb} (files written)`
        : `${verb} plan (dry run — add --write to apply)`,
    `scope: ${scope}`,
    `memory: ${MEMORY_SKILL} — ${memoryNote}`,
    ...(index.entries > 0 || index.removed
      ? [
          `index: ${INDEX_SKILL} — ${
            index.removed
              ? 'removed: nothing on demand'
              : index.written
                ? `generated, ${index.entries} on-demand skill(s)`
                : index.unchanged
                  ? `unchanged, ${index.entries} on-demand skill(s)`
                  : `would generate, ${index.entries} on-demand skill(s)`
          }`,
        ]
      : []),
    ...targets.map((target) => `target: ${target.label}  ${targetRoot(target, { scope, cwd: base, home })}`),
    '',
    ...results.map(formatExportPlan),
    '',
    changed.length === 0 && storeChanged === 0 && refused.length === 0
      ? 'nothing to change.'
      : `${
          [
            linkCreated > 0
              ? `${linkCreated} link(s) ${flags.write ? 'written' : 'would be created'}`
              : null,
            linkRemoved > 0
              ? `${linkRemoved} link(s) ${flags.write ? 'removed' : 'would be removed'}`
              : null,
            storeWritten > 0 ? `${storeWritten} store file(s) written` : null,
            storeRemoved > 0 ? `${storeRemoved} store file(s) removed` : null,
            storeWouldWrite > 0 ? `${storeWouldWrite} store file(s) would change` : null,
            storeWouldRemove > 0 ? `${storeWouldRemove} store file(s) would be removed` : null,
          ]
            .filter(Boolean)
            .join(', ')
        }${flags.write ? '.' : '. Re-run with --write to apply.'}`,
  ]
  if (refused.length > 0) {
    lines.push('', `${refused.length} path(s) refused — existing files were not overwritten.`)
  }

  const payload = {
    scope,
    dryRun: !flags.write,
    uninstall: Boolean(flags.uninstall),
    memory,
    index,
    targets: targets.map((target) => ({
      id: target.id,
      label: target.label,
      root: targetRoot(target, { scope, cwd: base, home }),
    })),
    plans: results.map((r) => ({
      target: r.target,
      skill: r.skill,
      // Which level the linked copy came from: the project store or the
      // external team source. A script exporting a team skill needs to know.
      level: r.level ?? scope,
      source: r.source,
      dest: r.dest,
      action: r.action,
      reason: r.reason,
      // Same lesson as the `adapters` plan: a field the text view prints and
      // the JSON projection forgets is a field that only half exists.
      note: r.note ?? null,
      applied: r.applied ?? false,
    })),
  }
  // A non-zero exit still owes `--json` the documented `{error, code}` fields;
  // the payload keeps the plans so the caller can see what was refused.
  if (refused.length > 0) {
    payload.error = `${refused.length} path(s) refused — existing files were not overwritten`
    payload.code = 5
  }
  out(payload, flags.json, lines.join('\n'))
  // A refused path is a failed export. Exiting 0 let `export --write && ...`
  // continue after a target had been skipped.
  if (refused.length > 0) process.exit(5)
}
