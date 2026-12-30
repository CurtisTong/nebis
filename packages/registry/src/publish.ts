import fs from 'node:fs'
import path from 'node:path'

import { MANIFEST, ResolutionBlockedError, bumpSkillVersion, manifestText, releaseDigest, snapshot } from './plan.js'
import { RegistryError, SKILL_NAME, packageDigestFromFiles, readSkillText, skillHash } from './store.js'
import type {
  ApplyPlanResult,
  ApplyPlanResultItem,
  PublishItem,
  PublishPlan,
  SkillGovernanceEntry,
  SkillVersionHistoryEntry,
  TeamManifest,
} from './types.js'

/**
 * Writing the published directory.
 *
 * The kernel reads `<team>/nebis-team.json` and `<team>/skills/<name>/SKILL.md`,
 * so that is all this writes. Two properties matter more than speed:
 *
 *   - **The manifest goes last.** A reader that looks at the directory while a
 *     publish is in flight must never see a manifest that lists a skill whose
 *     body is not there yet. `team-provider.md` asks providers to write it last;
 *     this one does it.
 *   - **Unchanged files are not rewritten.** Republishing the same stores then
 *     leaves git with nothing to commit, which is what makes a scheduled publish
 *     readable as "nothing changed" instead of a diff every hour.
 */

/** Write `text` to `file` unless it already says that. Returns what happened. */
export function writeIfChanged(file: string, text: string) {
  const result = preview(file, text)
  if (result.action === 'unchanged') return result
  fs.mkdirSync(path.dirname(file), { recursive: true })
  // tmp + rename: a reader must never see a half-written body.
  const tmp = `${file}.tmp-${process.pid}-${Date.now().toString(36)}`
  fs.writeFileSync(tmp, text, { flag: 'wx' })
  fs.renameSync(tmp, file)
  return result
}

/**
 * Apply a plan to a directory.
 *
 * `write: false` reports what would change and touches nothing, which is what
 * `nebis-registry plan` prints and what a CI check runs.
 */
export function applyPlan(
  plan: PublishPlan,
  manifest: TeamManifest,
  { outDir, write = false }: { outDir: string; write?: boolean },
): ApplyPlanResult {
  if (write && (plan.conflicts?.length ?? 0) > 0) {
    // A conflict is a decision the plan could not make. Applying the rest would
    // still delete the conflicting skill's published body (it is absent from
    // plan.publish), turning a refused publish into a missing page. Refuse the
    // whole write; the caller can still preview.
    throw new RegistryError('refusing to apply a plan with conflicts')
  }
  if (write && plan.resolutions) {
    // SPEC-11 §3.4: recompute the winner skill's on-disk digest right before writing
    // so any modification after planning fails closed instead of publishing stale bytes.
    for (const [name, decision] of Object.entries(plan.resolutions)) {
      if (decision?.action !== 'pick') continue
      const sourceFile = path.join(decision.winnerStore, 'skills', name, 'SKILL.md')
      let currentText: string
      try {
        currentText = readSkillText(sourceFile)
      } catch {
        throw new ResolutionBlockedError(`resolution-digest-mismatch: ${name}`)
      }
      const currentDigest = `sha256:${skillHash(currentText)}`
      if (currentDigest !== decision.winnerDigest) {
        throw new ResolutionBlockedError(`resolution-digest-mismatch: ${name}`)
      }
    }
  }
  const results: ApplyPlanResultItem[] = []
  const skillsDir = path.join(outDir, 'skills')
  const wanted = new Map<string, PublishItem>(plan.publish.map((item) => [item.name, item]))

  // 写入和清理前先核对目录，避免沿着链接读写发布目录之外的文件。
  const checkDirectory = (dir: string): void => {
    const stat = fs.lstatSync(dir, { throwIfNoEntry: false })
    if (stat && !stat.isDirectory()) throw new RegistryError(`invalid output directory: ${dir}`)
  }
  checkDirectory(skillsDir)
  for (const name of wanted.keys()) checkDirectory(path.join(skillsDir, name))

  // Bodies first, so the manifest never names a skill whose file is missing.
  // Also persist an immutable history snapshot under `.history/skills/<name>/<sha256>.md`
  // so any previously published skill version can be audited or rolled back.
  for (const item of plan.publish) {
    const file = path.join(skillsDir, item.name, 'SKILL.md')
    results.push({ kind: 'skill', name: item.name, ...(write ? writeIfChanged(file, item.text) : preview(file, item.text)) })
    if (write) {
      const snapFile = path.join(outDir, '.history', 'skills', item.name, `${skillHash(item.text)}.md`)
      writeIfChanged(snapFile, item.text)
    }
  }

  // A skill that is no longer published is removed from the directory: leaving
  // it would keep serving a body the plan decided against, and a team source's
  // whole job is to be the current answer.
  const removed: string[] = []
  const keep = new Set<string>(plan.keep ?? [])
  if (fs.existsSync(skillsDir)) {
    for (const entry of fs.readdirSync(skillsDir, { withFileTypes: true })) {
      if (!entry.isDirectory() && !entry.isSymbolicLink()) continue
      // SPEC-11 §3.4: `defer` must not delete the skill; its old body and
      // manifest entry stay exactly as they were.
      if (wanted.has(entry.name) || keep.has(entry.name)) continue
      removed.push(entry.name)
    }
  }
  for (const name of removed) {
    const dir = path.join(skillsDir, name)
    if (write) fs.rmSync(dir, { recursive: true, force: true })
    results.push({ kind: 'skill', name, action: 'remove', file: dir })
  }

  // The manifest last: it is the file that makes the directory a team source.
  const manifestFile = path.join(outDir, MANIFEST)
  const text = manifestText(manifest)
  results.push({
    kind: 'manifest',
    name: MANIFEST,
    ...(write ? writeIfChanged(manifestFile, text) : preview(manifestFile, text)),
  })

  return { outDir, write, results, changed: results.filter((r) => r.action !== 'unchanged') }
}

function preview(file: string, text: string) {
  const stat = fs.lstatSync(file, { throwIfNoEntry: false })
  if (!stat) return { file, action: 'create' }
  if (!stat.isFile()) throw new RegistryError(`invalid output file: ${file}`)
  return { file, action: fs.readFileSync(file).equals(Buffer.from(text)) ? 'unchanged' : 'update' }
}

function readExistingManifest(outDir: string): { file: string; manifest: TeamManifest } {
  const file = path.join(outDir, MANIFEST)
  const stat = fs.lstatSync(file, { throwIfNoEntry: false })
  if (!stat || !stat.isFile()) throw new RegistryError(`no ${MANIFEST} in ${outDir}`)
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(file, 'utf8'))
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || !('skills' in parsed) || !(parsed as TeamManifest).skills) {
      throw new RegistryError(`invalid ${MANIFEST} in ${outDir}`)
    }
    return { file, manifest: parsed as TeamManifest }
  } catch (err: unknown) {
    if (err instanceof RegistryError) throw err
    throw new RegistryError(`invalid ${MANIFEST}: ${err instanceof Error ? err.message : String(err)}`)
  }
}

/**
 * Revoke a published skill in a team directory: mark it `revoked`, remove its
 * active body under `skills/<name>` (retaining `.history/` for audit/rollback),
 * and recompute `manifest.digest`.
 */
export function revokeSkill({ outDir = '', skill = '', reason = '', write = false, now = new Date() }: {
  outDir?: string
  skill?: string
  reason?: string
  write?: boolean
  now?: Date
} = {}) {
  if (!SKILL_NAME.test(String(skill ?? ''))) throw new RegistryError(`invalid skill name: ${skill}`)
  if (typeof reason !== 'string' || !reason.trim()) throw new RegistryError('--reason is required for revoke')
  const { file: manifestFile, manifest } = readExistingManifest(outDir)
  const prior = manifest.skills?.[skill]
  if (!prior) throw new RegistryError(`skill not found in manifest: ${skill}`)

  const skillDir = path.join(outDir, 'skills', skill)
  const skillFile = path.join(skillDir, 'SKILL.md')
  const revokedAt = now.toISOString()
  const since = revokedAt
  // Archive current body to .history before removing if not already archived.
  if (write && fs.lstatSync(skillFile, { throwIfNoEntry: false })?.isFile()) {
    const body = readSkillText(skillFile)
    const hash = skillHash(body)
    writeIfChanged(path.join(outDir, '.history', 'skills', skill, `${hash}.md`), body)
  }

  // Keep the revoked version's digest/version metadata on the entry and in a
  // tombstone history so old snapshots/packs stay identifiable after a newer
  // same-name version is published (REVOCATION-003).
  const nextEntry: SkillGovernanceEntry = {
    ...prior,
    status: 'revoked',
    reason: reason.trim(),
    since,
    revokedAt,
  }
  const tombstone = {
    name: skill,
    status: 'tombstone' as const,
    version: prior.version ?? null,
    sha256: typeof prior.sha256 === 'string' ? prior.sha256 : null,
    packageDigest: typeof prior.packageDigest === 'string' ? prior.packageDigest : null,
    reason: reason.trim(),
    since,
    revokedAt,
  }
  const priorTombstones = [
    ...(Array.isArray(manifest.revokedVersions) ? manifest.revokedVersions : []),
    ...(Array.isArray(manifest.tombstones) ? manifest.tombstones : []),
  ]
  const tombstoneKey = (entry: { name?: unknown; version?: unknown; sha256?: unknown; packageDigest?: unknown }): string =>
    [entry.name, entry.version ?? '', entry.sha256 ?? '', entry.packageDigest ?? ''].join('|')
  const tombstones = new Map<string, NonNullable<TeamManifest['revokedVersions']>[number]>()
  for (const entry of [...priorTombstones, tombstone]) {
    if (!entry || typeof entry.name !== 'string') continue
    tombstones.set(tombstoneKey(entry), { ...entry, status: 'tombstone' })
  }
  const nextSkills: Record<string, SkillGovernanceEntry> = {
    ...manifest.skills,
    [skill]: nextEntry,
  }
  const updated: TeamManifest = {
    ...manifest,
    publishedAt: revokedAt,
    revokedVersions: [...tombstones.values()].sort((a, b) =>
      a.name.localeCompare(b.name) || String(a.version ?? '').localeCompare(String(b.version ?? ''))),
    skills: nextSkills,
  }
  updated.digest = releaseDigest(snapshot(updated))

  if (write) {
    if (fs.lstatSync(skillDir, { throwIfNoEntry: false })) {
      fs.rmSync(skillDir, { recursive: true, force: true })
    }
    writeIfChanged(manifestFile, manifestText(updated))
  }
  return {
    action: 'revoke',
    skill,
    reason: reason.trim(),
    since,
    revokedAt,
    previousStatus: prior.status,
    previousDigest: {
      version: prior.version ?? null,
      sha256: typeof prior.sha256 === 'string' ? prior.sha256 : null,
      packageDigest: typeof prior.packageDigest === 'string' ? prior.packageDigest : null,
    },
    digest: updated.digest,
    written: write,
    outDir,
  }
}

/**
 * Roll back a team skill to a prior historical version stored under
 * `.history/skills/<name>/<sha256>.md`, verifying SHA-256 integrity fail-closed.
 */
export function rollbackSkill({ outDir = '', skill = '', to = null, reason = '', write = false, now = new Date() }: {
  outDir?: string
  skill?: string
  to?: string | null
  reason?: string
  write?: boolean
  now?: Date
} = {}) {
  if (!SKILL_NAME.test(String(skill ?? ''))) throw new RegistryError(`invalid skill name: ${skill}`)
  if (typeof reason !== 'string' || !reason.trim()) throw new RegistryError('--reason is required for rollback')
  const { file: manifestFile, manifest } = readExistingManifest(outDir)
  const prior = manifest.skills?.[skill]
  if (!prior) throw new RegistryError(`skill not found in manifest: ${skill}`)
  const history: SkillVersionHistoryEntry[] = Array.isArray(prior.history) ? prior.history : []
  if (history.length === 0) throw new RegistryError(`no version history recorded for skill: ${skill}`)

  let target: SkillVersionHistoryEntry | undefined
  if (to) {
    const needle = String(to).replace(/^sha256:/, '')
    target = [...history].reverse().find((h) => h.version === to || h.sha256 === needle || h.sha256.startsWith(needle))
    if (!target) throw new RegistryError(`version ${JSON.stringify(to)} not found in history for ${skill}`)
  } else {
    // Default: most recent historical snapshot differing from current active sha256 (or latest if revoked).
    target = [...history].reverse().find((h) => prior.status === 'revoked' || h.sha256 !== prior.sha256)
    if (!target) throw new RegistryError(`no prior distinct version available to roll back ${skill}`)
  }

  const snapFile = path.join(outDir, '.history', 'skills', skill, `${target.sha256}.md`)
  if (!fs.lstatSync(snapFile, { throwIfNoEntry: false })?.isFile()) {
    throw new RegistryError(`history snapshot missing for ${skill}@${target.version} (${target.sha256.slice(0, 12)})`)
  }
  const body = readSkillText(snapFile)
  const actualHash = skillHash(body)
  if (actualHash !== target.sha256) {
    throw new RegistryError(`history snapshot digest mismatch for ${skill}@${target.version} (expected ${target.sha256}, got ${actualHash})`)
  }

  const nextVersion = bumpSkillVersion(prior.version ?? target.version, 'patch')
  const nextHistory: SkillVersionHistoryEntry[] = [
    ...history,
    { version: nextVersion, sha256: target.sha256, rolledBackFrom: prior.version ?? null, rolledBackTo: target.version },
  ]
  const rolledBackAt = now.toISOString()
  const nextEntry: SkillGovernanceEntry = {
    ...prior,
    status: 'published',
    version: nextVersion,
    sha256: target.sha256,
    packageDigest: packageDigestFromFiles([{ path: 'SKILL.md', data: Buffer.from(body, 'utf8') }]),
    history: nextHistory,
    reason: reason.trim(),
  }
  delete nextEntry.since
  delete nextEntry.revokedAt

  // Preserve the revoked version as a tombstone even when rolling back to an
  // earlier body; the withdrawn digest/version must stay invalid.
  const tombstones = new Map<string, NonNullable<TeamManifest['revokedVersions']>[number]>()
  const keyOf = (entry: { name?: unknown; version?: unknown; sha256?: unknown; packageDigest?: unknown }): string =>
    [entry.name ?? '', entry.version ?? '', entry.sha256 ?? '', entry.packageDigest ?? ''].join('|')
  for (const entry of [
    ...(Array.isArray(manifest.revokedVersions) ? manifest.revokedVersions : []),
    ...(Array.isArray(manifest.tombstones) ? manifest.tombstones : []),
  ]) {
    if (!entry || typeof entry.name !== 'string') continue
    tombstones.set(keyOf(entry), { ...entry })
  }
  if (prior.status === 'revoked') {
    const tombstone = {
      name: skill,
      status: 'tombstone' as const,
      version: prior.version ?? null,
      sha256: typeof prior.sha256 === 'string' ? prior.sha256 : null,
      packageDigest: typeof prior.packageDigest === 'string' ? prior.packageDigest : null,
      reason: prior.reason ?? null,
      since: prior.since ?? null,
      revokedAt: prior.revokedAt ?? prior.since ?? rolledBackAt,
    }
    tombstones.set(keyOf(tombstone), tombstone)
  }

  const updated: TeamManifest = {
    ...manifest,
    publishedAt: rolledBackAt,
    ...(tombstones.size > 0
      ? { revokedVersions: [...tombstones.values()].sort((a, b) => a.name.localeCompare(b.name)) }
      : {}),
    skills: {
      ...manifest.skills,
      [skill]: nextEntry,
    },
  }
  updated.digest = releaseDigest(snapshot(updated))

  if (write) {
    writeIfChanged(path.join(outDir, 'skills', skill, 'SKILL.md'), body)
    writeIfChanged(manifestFile, manifestText(updated))
  }
  return {
    action: 'rollback',
    skill,
    fromVersion: prior.version ?? null,
    restoredVersion: target.version,
    newVersion: nextVersion,
    sha256: target.sha256,
    reason: reason.trim(),
    digest: updated.digest,
    written: write,
    outDir,
  }
}
