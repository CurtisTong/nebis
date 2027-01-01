/**
 * SPEC-32: atomic local skill quarantine, host export cleanup, revoked-token
 * files for external sandboxes/MCP gateways and explicit unquarantine.
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { hostCopyMatchesEntry, readHostManifest, removeHostExport, selectTargets, targetRoot } from './export-links.js'
import type { HostManifest, HostManifestEntry } from './export-links.js'
import { isLink, linkTarget, lstat, realOrSelf, sameTarget } from './export-primitives.js'
import { appendLedger, layout, withStoreLock, writeMode, type StoreScopeOptions } from './store-lock.js'
import { sha256, writeJsonAtomic } from './util.js'
import { SKILL_NAME, ValidationError, assertSkillName } from './validate.js'

export const SKILL_QUARANTINE_FORMAT = 'nebis-skill-quarantine/v1'
export const REVOKED_TOKENS_FORMAT = 'nebis-revoked-tokens/v1'

export interface QuarantineRecord {
  format: typeof SKILL_QUARANTINE_FORMAT
  schema: 1
  skill: string
  scope: string
  reason: string
  quarantinedAt: string
  evidenceDigest: string | null
  severity: string | null
  triggeredBy: string | null
  [key: string]: unknown
}

export interface RevokedToken {
  tokenId: string
  skill: string
  quarantinedAt: string
  reason: string
  evidenceDigest: string | null
  triggeredBy: string | null
}

export interface RevokedTokensFile {
  format: typeof REVOKED_TOKENS_FORMAT
  schema: 1
  tokens: RevokedToken[]
}

export interface PlannedExportRemoval {
  target: string
  dest: string
  kind: 'symlink' | 'host-copy'
  managed: true
  resolved?: string
  [key: string]: unknown
}

export interface QuarantineSkillOptions {
  cwd?: string
  home?: string
  reason: string
  evidenceDigest?: string | null
  severity?: string | null
  triggeredBy?: string | null
  write?: boolean
  now?: number
}

export interface UnquarantineSkillOptions {
  cwd?: string
  home?: string
  reason: string
  write?: boolean
  now?: number
}

export interface QuarantineSkillResult {
  ok: boolean
  dryRun: boolean
  written: boolean
  scope: string
  skill: string
  reason: string
  quarantinePath: string
  revokedTokensPath: string
  record: QuarantineRecord
  plannedExports: PlannedExportRemoval[]
  removedExports: PlannedExportRemoval[]
  skippedUnmanaged: Array<{ target: string; dest: string; reason: string }>
  ledgerEvent?: Record<string, unknown>
}

export interface UnquarantineSkillResult {
  ok: boolean
  dryRun: boolean
  written: boolean
  removed: boolean
  scope: string
  skill: string
  reason: string
  quarantinePath: string
  revokedTokensPath: string
  previous: QuarantineRecord | null
  ledgerEvent?: Record<string, unknown>
}

function plainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

function requireReason(reason: unknown): string {
  const text = typeof reason === 'string' ? reason.trim() : ''
  if (text === '') throw new ValidationError('quarantine reason is required (pass --reason <text>)')
  return text
}

export function quarantineDir(storeRoot: string): string {
  return path.join(storeRoot, 'quarantine')
}

export function quarantinePathFor(scope: string, name: string, opts: StoreScopeOptions = {}): string {
  assertSkillName(name)
  return path.join(quarantineDir(layout(scope, opts).root), `${name}.json`)
}

export function revokedTokensPathFor(scope: string, opts: StoreScopeOptions = {}): string {
  return path.join(layout(scope, opts).root, 'policies', 'revoked-tokens.json')
}

function normalizeQuarantineRecord(raw: unknown, fallbackSkill: string, fallbackScope: string): QuarantineRecord | null {
  if (!plainObject(raw)) return null
  if (raw.format !== undefined && raw.format !== SKILL_QUARANTINE_FORMAT) return null
  const skill = typeof raw.skill === 'string' && raw.skill.trim() !== '' ? raw.skill.trim() : fallbackSkill
  if (!/^[a-z0-9][a-z0-9-]{0,63}$/.test(skill)) return null
  const reason = typeof raw.reason === 'string' ? raw.reason : ''
  return {
    ...raw,
    format: SKILL_QUARANTINE_FORMAT,
    schema: 1,
    skill,
    scope: typeof raw.scope === 'string' && raw.scope !== '' ? raw.scope : fallbackScope,
    reason,
    quarantinedAt: typeof raw.quarantinedAt === 'string' ? raw.quarantinedAt : '',
    evidenceDigest: typeof raw.evidenceDigest === 'string' ? raw.evidenceDigest : null,
    severity: typeof raw.severity === 'string' ? raw.severity : null,
    triggeredBy: typeof raw.triggeredBy === 'string' ? raw.triggeredBy : null,
  }
}

/** Read every quarantine record in the store; an absent or corrupt dir yields {}. */
export function readQuarantinedSkills(
  scope: string,
  opts: StoreScopeOptions = {},
): Record<string, QuarantineRecord> {
  const dir = quarantineDir(layout(scope, opts).root)
  const records: Record<string, QuarantineRecord> = {}
  let entries: fs.Dirent[]
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true })
  } catch {
    return records
  }
  entries = entries
    .filter((entry) => entry.isFile() && entry.name.endsWith('.json') && !entry.name.startsWith('.'))
    .sort((a, b) => a.name.localeCompare(b.name))
  for (const entry of entries) {
    const file = path.join(dir, entry.name)
    const fallbackName = entry.name.replace(/\.json$/, '')
    let parsed: unknown
    let parsedOk = true
    try {
      parsed = JSON.parse(fs.readFileSync(file, 'utf8'))
    } catch {
      parsedOk = false
    }
    const record = parsedOk
      ? normalizeQuarantineRecord(parsed, fallbackName, scope)
      : null
    if (record) {
      records[record.skill] = record
      continue
    }
    // Fail closed: a corrupt/invalid quarantine record for a valid skill name
    // must not silently drop the quarantine. Treat that skill as quarantined.
    if (SKILL_NAME.test(fallbackName)) {
      records[fallbackName] = {
        format: SKILL_QUARANTINE_FORMAT,
        schema: 1,
        skill: fallbackName,
        scope,
        reason: 'corrupt quarantine record (fail-closed)',
        quarantinedAt: '',
        evidenceDigest: null,
        severity: null,
        triggeredBy: 'corrupt-record',
      }
    }
  }
  return records
}

export function readRevokedTokens(scope: string, opts: StoreScopeOptions = {}): RevokedTokensFile {
  const file = revokedTokensPathFor(scope, opts)
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(file, 'utf8'))
    if (plainObject(parsed) && Array.isArray(parsed.tokens)) {
      const tokens: RevokedToken[] = []
      for (const raw of parsed.tokens) {
        if (!plainObject(raw)) continue
        if (typeof raw.skill !== 'string' || raw.skill.trim() === '') continue
        if (typeof raw.tokenId !== 'string' || raw.tokenId.trim() === '') continue
        tokens.push({
          tokenId: raw.tokenId,
          skill: raw.skill,
          quarantinedAt: typeof raw.quarantinedAt === 'string' ? raw.quarantinedAt : '',
          reason: typeof raw.reason === 'string' ? raw.reason : '',
          evidenceDigest: typeof raw.evidenceDigest === 'string' ? raw.evidenceDigest : null,
          triggeredBy: typeof raw.triggeredBy === 'string' ? raw.triggeredBy : null,
        })
      }
      return { format: REVOKED_TOKENS_FORMAT, schema: 1, tokens }
    }
  } catch {
    /* absent or corrupt token file starts from an empty list */
  }
  return { format: REVOKED_TOKENS_FORMAT, schema: 1, tokens: [] }
}

function writeRevokedTokens(scope: string, opts: StoreScopeOptions, tokens: RevokedToken[]): string {
  const file = revokedTokensPathFor(scope, opts)
  writeJsonAtomic(
    file,
    { format: REVOKED_TOKENS_FORMAT, schema: 1, tokens } satisfies RevokedTokensFile,
    writeMode(scope),
  )
  return file
}

function insideRoot(root: string, candidate: string): boolean {
  const rootReal = realOrSelf(root)
  const candidateReal = realOrSelf(candidate)
  const rel = path.relative(rootReal, candidateReal)
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel)
}

/** Canonical comparison key for host-manifest keys across POSIX and Windows separators. */
function pathKey(value: string): string {
  const normalized = path.resolve(value).replace(/\\/g, '/')
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized
}

function findHostManifestEntry(
  manifest: HostManifest,
  dest: string,
): { key: string; entry: HostManifestEntry } | null {
  if (Object.hasOwn(manifest.entries, dest)) {
    return { key: dest, entry: manifest.entries[dest] }
  }
  const wanted = pathKey(dest)
  for (const [key, entry] of Object.entries(manifest.entries)) {
    if (pathKey(key) === wanted) return { key, entry }
  }
  return null
}

function removeLinkEntry(dest: string, stat: fs.Stats): void {
  if (stat.isSymbolicLink()) {
    fs.unlinkSync(dest)
    return
  }
  // Windows directory junctions are reparse-point directories: rmdir removes
  // the junction itself without descending into the target directory.
  try {
    fs.unlinkSync(dest)
  } catch {
    fs.rmdirSync(dest)
  }
}

function planHostExportCleanup(
  scope: string,
  name: string,
  { cwd, home }: { cwd: string; home: string },
): { plannedExports: PlannedExportRemoval[]; skippedUnmanaged: Array<{ target: string; dest: string; reason: string }> } {
  const opts = { cwd, home }
  const storeRoot = layout(scope, opts).root
  const storeSkills = layout(scope, opts).skills
  const hostManifest = readHostManifest(storeRoot)
  const targets = selectTargets({ all: true }, { cwd, home }) ?? []
  const plannedByDest = new Map<string, PlannedExportRemoval>()
  const skippedUnmanaged: Array<{ target: string; dest: string; reason: string }> = []
  const seenDests = new Set<string>()

  for (const target of targets) {
    let root: string
    try {
      root = targetRoot(target, { scope, cwd, home })
    } catch {
      continue
    }
    const dest = path.join(root, name)
    const destKey = pathKey(dest)
    if (seenDests.has(destKey)) continue
    seenDests.add(destKey)
    const stat = lstat(dest)
    if (!stat) continue
    if (isLink(dest, stat)) {
      let resolved: string
      try {
        resolved = linkTarget(dest, fs.readlinkSync(dest))
      } catch {
        // Some Windows directory junctions may not expose a readable reparse
        // target through readlink; resolve the path itself so the ownership
        // check below can still recognise a store link without deleting
        // foreign links.
        resolved = realOrSelf(dest)
      }
      const pointsToStoreSkill =
        sameTarget(resolved, path.join(storeSkills, name)) ||
        (insideRoot(storeRoot, resolved) && path.basename(realOrSelf(resolved)) === name)
      if (pointsToStoreSkill) {
        plannedByDest.set(dest, {
          target: target.id,
          dest,
          kind: 'symlink',
          managed: true,
          resolved,
        })
      }
      continue
    }
    // A real directory/file is only removed when the host manifest records it
    // as a managed copy whose digest still matches. Unmanaged user files with
    // the same name are never deleted.
    const entry = findHostManifestEntry(hostManifest, dest)?.entry ?? null
    const entrySkill = entry && typeof entry.skill === 'string' ? entry.skill : null
    const entryScope = entry && typeof entry.scope === 'string' ? entry.scope : null
    const managed =
      Boolean(entry) &&
      entrySkill === name &&
      (entryScope === null || entryScope === scope) &&
      hostCopyMatchesEntry(entry, dest)
    if (managed) {
      plannedByDest.set(dest, {
        target: target.id,
        dest,
        kind: 'host-copy',
        managed: true,
      })
    } else if (entry && entrySkill === name) {
      skippedUnmanaged.push({
        target: target.id,
        dest,
        reason: 'host-copy-unmanaged',
      })
    }
  }

  return {
    plannedExports: [...plannedByDest.values()].sort((a, b) => a.dest.localeCompare(b.dest)),
    skippedUnmanaged,
  }
}

function removePlannedExports(
  storeRoot: string,
  planned: readonly PlannedExportRemoval[],
): { removedExports: PlannedExportRemoval[]; failed: Array<{ dest: string; error: string }> } {
  const removedExports: PlannedExportRemoval[] = []
  const failed: Array<{ dest: string; error: string }> = []
  const hostManifest = readHostManifest(storeRoot)
  const removeManifestRows = (dest: string): void => {
    const wanted = pathKey(dest)
    for (const key of Object.keys(hostManifest.entries)) {
      if (key === dest || pathKey(key) === wanted) removeHostExport(storeRoot, key)
    }
  }
  for (const plan of planned) {
    try {
      const stat = lstat(plan.dest)
      if (!stat) {
        removeManifestRows(plan.dest)
        continue
      }
      if (plan.kind === 'symlink') {
        if (!isLink(plan.dest, stat)) continue
        removeLinkEntry(plan.dest, stat)
      } else {
        const entry = findHostManifestEntry(hostManifest, plan.dest)?.entry ?? null
        if (isLink(plan.dest, stat) || !hostCopyMatchesEntry(entry, plan.dest)) continue
        fs.rmSync(plan.dest, { recursive: true, force: true })
      }
      removeManifestRows(plan.dest)
      removedExports.push(plan)
    } catch (err: unknown) {
      failed.push({ dest: plan.dest, error: errorMessage(err) })
    }
  }
  return { removedExports, failed }
}

/**
 * Quarantine a skill in `scope`. Without `write` this is a preview only.
 */
export function quarantineSkill(
  scope: string,
  name: string,
  {
    cwd = process.cwd(),
    home = os.homedir(),
    reason,
    evidenceDigest = null,
    severity = null,
    triggeredBy = 'manual',
    write = false,
    now = Date.now(),
  }: QuarantineSkillOptions,
): QuarantineSkillResult {
  assertSkillName(name)
  const normalizedReason = requireReason(reason)
  const opts = { cwd, home }
  const storeRoot = layout(scope, opts).root
  const quarantinePath = quarantinePathFor(scope, name, opts)
  const revokedTokensPath = revokedTokensPathFor(scope, opts)
  const quarantinedAt = new Date(now).toISOString()
  const record: QuarantineRecord = {
    format: SKILL_QUARANTINE_FORMAT,
    schema: 1,
    skill: name,
    scope,
    reason: normalizedReason,
    quarantinedAt,
    evidenceDigest: evidenceDigest ?? null,
    severity: severity ?? null,
    triggeredBy: triggeredBy ?? 'manual',
  }
  const { plannedExports, skippedUnmanaged } = planHostExportCleanup(scope, name, opts)
  let removedExports: PlannedExportRemoval[] = []
  let ledgerEvent: Record<string, unknown> | undefined

  if (write) {
    withStoreLock(
      scope,
      () => {
        writeJsonAtomic(quarantinePath, record, writeMode(scope))
        const removal = removePlannedExports(storeRoot, plannedExports)
        removedExports = removal.removedExports
        const existingTokens = readRevokedTokens(scope, opts).tokens.filter((token) => token.skill !== name)
        const tokenId = `sha256:${sha256(`${REVOKED_TOKENS_FORMAT}\n${name}\n${quarantinedAt}`)}`
        const tokens: RevokedToken[] = [
          ...existingTokens,
          {
            tokenId,
            skill: name,
            quarantinedAt,
            reason: normalizedReason,
            evidenceDigest: evidenceDigest ?? null,
            triggeredBy: triggeredBy ?? 'manual',
          },
        ].sort((a, b) => (a.skill === b.skill ? a.quarantinedAt.localeCompare(b.quarantinedAt) : a.skill.localeCompare(b.skill)))
        writeRevokedTokens(scope, opts, tokens)
        ledgerEvent = {
          ts: quarantinedAt,
          scope,
          event: 'skill:quarantined',
          skill: name,
          reason: normalizedReason,
          evidenceDigest: evidenceDigest ?? null,
          severity: severity ?? null,
          triggeredBy: triggeredBy ?? 'manual',
          removedExports,
          ...(removal.failed.length > 0 ? { failedExports: removal.failed } : {}),
        }
        appendLedger(scope, ledgerEvent, opts)
      },
      opts,
    )
  }

  return {
    ok: true,
    dryRun: !write,
    written: write,
    scope,
    skill: name,
    reason: normalizedReason,
    quarantinePath,
    revokedTokensPath,
    record,
    plannedExports,
    removedExports,
    skippedUnmanaged,
    ...(ledgerEvent ? { ledgerEvent } : {}),
  }
}

/**
 * Explicitly lift a quarantine. Requires a non-empty reason and appends a
 * `skill:unquarantined` ledger event.
 */
export function unquarantineSkill(
  scope: string,
  name: string,
  {
    cwd = process.cwd(),
    home = os.homedir(),
    reason,
    write = false,
    now = Date.now(),
  }: UnquarantineSkillOptions,
): UnquarantineSkillResult {
  assertSkillName(name)
  const normalizedReason = requireReason(reason)
  const opts = { cwd, home }
  const quarantinePath = quarantinePathFor(scope, name, opts)
  const revokedTokensPath = revokedTokensPathFor(scope, opts)
  const previous = readQuarantinedSkills(scope, opts)[name] ?? null
  let existed = previous !== null
  try {
    existed = existed || fs.existsSync(quarantinePath)
  } catch {
    /* keep the parsed-record answer */
  }
  let ledgerEvent: Record<string, unknown> | undefined
  if (write) {
    const ts = new Date(now).toISOString()
    withStoreLock(
      scope,
      () => {
        try {
          fs.rmSync(quarantinePath, { force: true })
        } catch {
          /* already absent */
        }
        const current = readRevokedTokens(scope, opts)
        if (fs.existsSync(revokedTokensPath) || current.tokens.some((token) => token.skill === name)) {
          const tokens = current.tokens.filter((token) => token.skill !== name)
          writeRevokedTokens(scope, opts, tokens)
        }
        ledgerEvent = {
          ts,
          scope,
          event: 'skill:unquarantined',
          skill: name,
          reason: normalizedReason,
        }
        appendLedger(scope, ledgerEvent, opts)
      },
      opts,
    )
  }
  return {
    ok: true,
    dryRun: !write,
    written: write,
    removed: existed,
    scope,
    skill: name,
    reason: normalizedReason,
    quarantinePath,
    revokedTokensPath,
    previous,
    ...(ledgerEvent ? { ledgerEvent } : {}),
  }
}
