/**
 * WorkBuddy and generic adapter pack packaging (zip helpers and command).
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { INDEX_SKILL, MEMORY_SKILL, descriptionOf, generateMemorySkill, renderMemorySkill, selectTargets, targetRoot, tierOf, unusableSkill } from './export.js'
import { allAdapters } from './adapters.js'
import { activeMemory, lifecycleOf } from './lifecycle.js'
import { appendLedger, layout, listSkills, readMemory, readSkill, skillDir, withStoreLock } from './store.js'
import { exists, sha256Bytes } from './util.js'
import { createZip } from './zip.js'
import { EXIT_CODES, KERNEL_ROOT, VERSION, die, finish, loadConfig, out, resolvedScope } from './cli-core.js'
import { SKILL_NAME, ValidationError } from './validate.js'
import { discoverProjectRoot } from './scope.js'
import { teamForConfig } from './team.js'
import { preflightTeamHostExport } from './skill-admission.js'
import { packageDigestFromFiles } from './skill-package.js'
import type { PackageFileInput } from './skill-package.js'
import type { AdapterPack } from './adapters-catalog.js'
import type { ZipEntryInput } from './zip.js'
import type { CliFlags } from './types.js'

interface PackTeamLike {
  skills?: Array<{ name: string; dir: string; text: string; packageDigest?: string | null; mandatory?: boolean; kind?: string }>
  revoked?: Array<{ name: string; reason?: string | null; since?: string | null }>
  blocked?: Array<{ name: string; kind?: string; reason?: string }>
  manifest?: { id?: string | null; version?: string | null } | null
  policyHash?: string | null
}

interface PackManifestFile {
  name: string
  kind?: string
  skill?: string
  level?: string
  packageDigest?: string | null
  zipSha256?: string
}

interface PackManifestLike {
  format?: string
  schema?: number
  pack?: string
  scope?: string
  teamId?: string | null
  manifestVersion?: string | null
  policyHash?: string | null
  files?: PackManifestFile[]
  [key: string]: unknown
}

interface RemovedZip {
  name: string
  kind: string
  action: string
  bytes: number
  applied: boolean
}

interface ZipFileEntry {
  name: string
  kind: string
  buffer: Buffer
  skill?: string
  level?: string
  packageDigest?: string | null
}

interface PackCandidate {
  name: string
  dir: string
  level: string
  skill: { text: string; packageDigest?: string | null }
}

interface StaleRemoval {
  name: string
  kind: string
  file: string
  action: string
  bytes: number
  applied: boolean
}

export interface PackRevocationFinding {
  pack: string
  skill: string
  manifestPath: string
  zipFile: string
  warning: string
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
  let root = skillRoot
  try {
    if (fs.lstatSync(skillRoot).isSymbolicLink()) root = fs.realpathSync(skillRoot)
  } catch {
    /* the read below reports the missing path */
  }
  const entries: ZipEntryInput[] = []
  const originalFiles: PackageFileInput[] = []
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
  const preflight = preflightTeamHostExport({ config, scope, cwd: base, home, source: 'export-pack' })
  const teamForPack: PackTeamLike = scope === 'project' ? teamForConfig(config, { cwd: base, home }) : { skills: [], revoked: [], blocked: [] }
  if (preflight.applicable && !preflight.blocking.ok) {
    const refusalNames = [
      ...new Set([...preflight.blocking.deniedSkills, ...preflight.blocking.unknownSkills]),
    ]
    const pruneZipNames = [
      ...new Set([
        ...refusalNames,
        ...((teamForPack.revoked ?? []).map((item) => item.name)),
        ...((teamForPack.blocked ?? []).map((item) => item.name)),
      ]),
    ]
    const removedOnRefusal: RemovedZip[] = []
    if (flags.write && fs.existsSync(outDir)) {
      for (const skillName of pruneZipNames) {
        const staleZip = path.join(outDir, `${skillName}.zip`)
        if (fs.existsSync(staleZip) && !packOutputFileError(staleZip)) {
          fs.rmSync(staleZip, { force: true })
          removedOnRefusal.push({ name: `${skillName}.zip`, kind: 'team-skill', action: 'remove', bytes: 0, applied: true })
        }
      }
    }
    // A refusal deletes denied/revoked zips. Keep the manifest in step with what
    // was actually removed from disk (never drop files that failed to delete),
    // and preserve the prior manifest's policy metadata so remaining legacy
    // packs are not misattributed to the refused policy.
    if (flags.write && priorManifest && removedOnRefusal.length > 0) {
      const removedZipNames = new Set(removedOnRefusal.map((item) => item.name))
      const remaining = priorManifestFiles.filter((item) => !removedZipNames.has(item.name))
      writePackManifestFile(outDir, {
        ...priorManifest,
        pack,
        scope,
        files: remaining,
      })
    }
    const refusalMessage =
      `team skill admission refused: ${refusalNames.join(', ') || 'team source'} ` +
      `(${preflight.blocking.blockingReasons.join(', ') || 'unknown'})`
    if (flags.write && storeExists) {
      try {
        withStoreLock(
          scope,
          () => appendLedger(scope, preflight.ledgerRecord, { cwd: base, home }),
          { cwd: base, home },
        )
      } catch (err) {
        die((err as Error).message, 3)
      }
    }
    finish(
      {
        pack,
        scope,
        dryRun: !flags.write,
        outDir,
        skillTrust: preflight.skillTrust,
        memory: { entries: 0, rendered: 0, included: false },
        files: removedOnRefusal,
        skipped: [],
        warnings: removedOnRefusal.length > 0 ? ['removed stale zip packs for denied/revoked skills; reload/re-upload in host to clear cached copies'] : [],
      },
      flags.json,
      [
        `export --pack refused — team admission gate`,
        `scope: ${scope}`,
        `outDir: ${outDir}`,
        `team trust: refused (${preflight.skillTrust.summary.admitted}/${preflight.skillTrust.summary.total} admitted)`,
        `refused: ${refusalMessage}`,
      ].join('\n'),
      { code: EXIT_CODES.REFUSED, error: refusalMessage },
    )
    return
  }

  const warnings: string[] = []
  const skipped: Array<{ skill: string; reason: string }> = []
  const zipFiles: ZipFileEntry[] = []
  let memorySummary = { entries: 0, rendered: 0, included: false }

  const addZip = (name: string, kind: string, buffer: Buffer, meta: { skill?: string; level?: string; packageDigest?: string | null } = {}) => {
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
        candidates.push({ name, skill, dir: skillDir(scope, name, { cwd: base, home }), level: scope })
      }
      for (const skill of admittedTeamSkills) {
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
          addZip(
            `${name}.zip`,
            kind,
            skillZip(name, dir, descriptor, candidate.level === 'team' ? skill.packageDigest ?? null : null),
            {
              skill: name,
              level: candidate.level,
              packageDigest: candidate.level === 'team' ? (skill.packageDigest ?? null) : null,
            },
          )
        } catch (err) {
          skipped.push({ skill: name, reason: (err as Error).message })
          warnings.push(`${name}: ${(err as Error).message}`)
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
    const source = path.join(KERNEL_ROOT, 'builtin', ...(descriptor.instruction?.source ?? []))
    let instruction: Buffer
    try {
      instruction = fs.readFileSync(source)
    } catch (err) {
      die(`cannot read pack instruction template ${source}: ${(err as Error).message}`, 2)
    }
    planned.push({ name: instructionName, kind: 'instruction', buffer: instruction })
  }

  // Stale/revoked zip cleanup plan when doing a full pack export.
  const plannedNames = new Set<string>(planned.map((entry) => entry.name))
  const staleRemovals: StaleRemoval[] = []
  if (selectedSkill === null && fs.existsSync(outDir)) {
    const priorTracked = new Set<string>()
    for (const item of priorManifestFiles) {
      if (item.name.endsWith('.zip')) priorTracked.add(item.name)
    }
    for (const r of teamForPack.revoked ?? []) {
      if (typeof r?.name === 'string') priorTracked.add(`${r.name}.zip`)
    }
    for (const staleName of priorTracked) {
      if (plannedNames.has(staleName)) continue
      const stalePath = path.join(outDir, staleName)
      if (!fs.existsSync(stalePath) || packOutputFileError(stalePath)) continue
      staleRemovals.push({
        name: staleName,
        kind: 'team-skill',
        file: stalePath,
        action: 'remove',
        bytes: 0,
        applied: false,
      })
    }
  }
  if (staleRemovals.length > 0 || (teamForPack.revoked ?? []).length > 0) {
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
  for (const stale of staleRemovals) manifestFiles.delete(stale.name)
  for (const entry of zipFiles) {
    manifestFiles.set(entry.name, {
      name: entry.name,
      kind: entry.kind,
      skill: entry.skill ?? entry.name.replace(/\.zip$/, ''),
      level: entry.level ?? scope,
      packageDigest: entry.packageDigest ?? null,
      zipSha256: sha256Bytes(entry.buffer),
    })
  }
  const packManifest = {
    format: 'nebis-export-pack/v1',
    schema: 1,
    pack,
    scope,
    teamId: teamForPack.manifest?.id ?? null,
    manifestVersion: teamForPack.manifest?.version ?? null,
    policyHash: teamForPack.policyHash ?? null,
    files: [...manifestFiles.values()],
  }

  if (flags.write) {
    if (preflight.applicable && storeExists) {
      try {
        withStoreLock(
          scope,
          () => appendLedger(scope, preflight.ledgerRecord, { cwd: base, home }),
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
      const error = packOutputFileError(stale.file)
      if (error) die(error, 5)
      fs.rmSync(stale.file, { force: true })
      stale.applied = true
    }
    writePackManifestFile(outDir, packManifest)
  }

  const allFiles = [...generated, ...staleRemovals]
  const payload = {
    pack,
    scope,
    dryRun: !flags.write,
    outDir,
    skillTrust: preflight.skillTrust,
    memory: memorySummary,
    files: allFiles.map((entry) => ({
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

/**
 * Inspect already-generated pack manifests under `<storeRoot>/exports/` for
 * skills that have since been revoked by team policy.
 */
export function inspectPackManifestRevocations(exportsDir: string, revokedNames: string[] = []): PackRevocationFinding[] {
  const revoked = new Set(Array.isArray(revokedNames) ? revokedNames : [])
  if (revoked.size === 0 || !exportsDir || !fs.existsSync(exportsDir)) return []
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
    try {
      const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'))
      for (const file of manifest?.files ?? []) {
        if (typeof file?.name !== 'string') continue
        const skill = file?.skill ?? (typeof file?.name === 'string' ? file.name.replace(/\.zip$/, '') : null)
        if (skill && revoked.has(skill)) {
          const zipFile = path.join(exportsDir, dirent.name, file.name)
          if (!fs.existsSync(zipFile)) continue
          findings.push({
            pack: manifest.pack ?? dirent.name,
            skill,
            manifestPath,
            zipFile,
            warning: 'previously exported pack includes a revoked skill; re-run `nebis export --pack <id> --write` and re-upload to clear host cache',
          })
        }
      }
    } catch {
      /* ignore unreadable manifest */
    }
  }
  return findings
}
