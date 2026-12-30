/**
 * Local store backup and restore (ops group).
 *
 * A backup is a plain directory with `manifest.json` and a `store/` mirror.
 * Snapshots are verified by SHA-256, exclude volatile lock/temp files, and
 * never overwrite an existing backup target. Restore is preview-first, writes
 * atomically under the store lock, and leaves files that are absent from the
 * backup untouched so newer data is not silently deleted.
 */
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

import { exists, sha256Bytes } from './util.js'
import { JSONL_TAIL_STATES, inspectJsonlTail, reconcileLedgerWithStore, verifyLedgerIntegrity } from './ledger.js'
import type { ReconcileMemoryRef, ReconcileProposalRef } from './ledger.js'
import {
  LEGACY_KEYS_DIR,
  QUEUE_AUTH_ORIGIN_FILE,
  collectAuthKeyFingerprints,
  readLegacyAuthKey,
  writeRestoreAuthOrigin,
  type AuthKeyFingerprints,
} from './queue-auth.js'
import { canonicalJson } from './replay-contract.js'

export const BACKUP_FORMAT = 'nebis.backup'
export const BACKUP_SCHEMA = 1
export const BACKUP_MANIFEST = 'manifest.json'
export const BACKUP_STORE_DIR = 'store'
export const RESTORE_JOURNAL_DIR = '.restore-journal'
export const RESTORE_JOURNAL_FILE = 'active.json'

export const BACKUP_EXCLUDED = Object.freeze([
  '.lock',
  '.lock.steal',
  '.tx/active.json',
  '.tx/ledger-append.lock',
  '.restore-journal/',
  '.restore-auth-origin.json',
  '.queue-hmac.key',
  '.host-keys/',
  '.legacy-keys/',
  'publish/locks/',
  '*.tmp-*',
  '*.tmp',
])

export interface RestoreJournalRecord {
  schema: 1
  txId: string
  phase: 'preparing' | 'applying' | 'committed'
  startedAt: string
  backupDir: string
  mode: 'exact' | 'safe'
  quarantineDir: string | null
  preimageDir: string
  updatedFiles: Array<{ path: string; mode: number; sha256: string }>
  createdFiles: string[]
  quarantinedFiles: string[]
  consistencyOk?: boolean
}

export interface RestoreJournalRecoveryResult {
  recovered: boolean
  action: 'none' | 'rolled-back' | 'cleaned-preparing' | 'cleaned-committed'
  txId: string | null
  phase: RestoreJournalRecord['phase'] | null
  restoredFiles: string[]
  removedCreatedFiles: string[]
  unquarantinedFiles: string[]
  consistency: ReturnType<typeof verifyRestoredStoreConsistency> | null
}

export interface BackupEntry {
  path: string
  size: number
  sha256: string
  mode: number
}

export interface BackupSkippedEntry {
  path: string
  reason: string
}

export interface BackupCollected {
  entries: BackupEntry[]
  skipped: BackupSkippedEntry[]
  count: number
  bytes: number
}

export interface BackupManifest {
  format: string
  schema: number
  scope: string
  entries: BackupEntry[]
  createdAt?: string
  sourceRoot?: string
  kernelVersion?: string | null
  count?: number
  bytes?: number
  excludedPatterns?: string[]
  skipped?: BackupSkippedEntry[]
  authKeyFingerprints?: AuthKeyFingerprints
  [key: string]: unknown
}

export interface BackupPlan extends BackupCollected {
  dryRun: true
  scope: string
  root: string
  backupDir: string
  createdAt: string
  format: string
  schema: number
  targetExists: boolean
}

export interface BackupWriteResult extends BackupCollected {
  dryRun: false
  scope: string
  root: string
  backupDir: string
  createdAt: string
  format: string
  schema: number
  manifestFile: string
  manifest: BackupManifest
}

export interface BackupReadResult {
  backupDir: string
  storeDir: string
  manifestFile: string
  manifest: BackupManifest
}

export interface RestoreChange {
  path: string
  action: 'create' | 'update' | 'unchanged'
  size: number
  sha256: string
  mode: number
  currentSize?: number
  currentSha256?: string
}

export interface RestoreExtra {
  path: string
  size: number
  sha256: string
}

export interface RestoreManifestSummary {
  format: string
  schema: number
  createdAt: string | null
  scope: string
  sourceRoot: string | null
  kernelVersion: string | null
  count: number
  bytes: number
}

export interface RestorePlan {
  dryRun: true
  mode: 'exact' | 'safe'
  scope: string
  root: string
  backupDir: string
  manifest: RestoreManifestSummary
  manifestFile: string
  pendingTransaction: boolean
  pendingRestoreJournal?: boolean
  counts: { create: number; update: number; unchanged: number; extra: number }
  changes: RestoreChange[]
  extra: RestoreExtra[]
  verified: true
  /**
   * Present only on an applied restore; a dry-run plan leaves it unset at
   * runtime. Declared because `ops restore` reports both results as one shape.
   */
  restored: number
}

export type RestoreApplyResult = Omit<RestorePlan, 'dryRun'> & {
  dryRun: false
  written: true
  mode: 'exact' | 'safe'
  restored: number
  quarantinedExtra: string[]
  quarantineDir: string | null
  consistency: ReturnType<typeof verifyRestoredStoreConsistency>
  authKeyStatus?: 'matched' | 'foreign-keys-missing' | 'none'
  missingAuthKeyIds?: string[]
}

interface RestoredMemoryEntry extends ReconcileMemoryRef {
  id?: string
  status?: string
  proposal?: string
}

interface RestoredProposalEntry extends ReconcileProposalRef {
  id?: string
  scope?: string
  target?: string
  memoryId?: string
}

export class BackupError extends Error {
  exitCode: number
  constructor(message: string, exitCode: number = 3) {
    super(message)
    this.name = 'BackupError'
    this.exitCode = exitCode
  }
}

function toPosix(rel: string): string {
  return rel.split(path.sep).join('/')
}

function safeRelative(rel: unknown): rel is string {
  if (typeof rel !== 'string' || rel.length === 0 || rel.length > 1024) return false
  if (rel.includes('\0') || rel.includes('\\') || rel.startsWith('/') || /^[A-Za-z]:/.test(rel)) return false
  const segments = rel.split('/')
  return segments.every((segment) => segment !== '' && segment !== '.' && segment !== '..')
}

/** Why a store-relative path is excluded from a backup, or null to include it. */
export function backupSkipReason(rel: string): string | null {
  const posix = toPosix(rel)
  const segments = posix.split('/')
  const base = segments.at(-1) ?? ''
  if (base === '.lock' || base === '.lock.steal') return 'lock'
  if (posix === '.tx/active.json') return 'active-transaction'
  if (posix === '.tx/ledger-append.lock') return 'lock'
  if (segments[0] === RESTORE_JOURNAL_DIR) return 'active-restore-journal'
  if (posix === QUEUE_AUTH_ORIGIN_FILE) return 'machine-local-secret'
  if (posix === '.queue-hmac.key' || segments[0] === '.host-keys' || segments[0] === LEGACY_KEYS_DIR) return 'machine-local-secret'
  if (segments[0] === 'publish' && segments[1] === 'locks') return 'lock'
  if (base.includes('.tmp-') || base.endsWith('.tmp')) return 'temp'
  return null
}

function walkStore(root: string): BackupCollected {
  if (!exists(root) || !fs.statSync(root).isDirectory()) {
    throw new BackupError(`store root does not exist: ${root}`, 2)
  }
  const entries: BackupEntry[] = []
  const skipped: BackupSkippedEntry[] = []
  const walk = (dir: string, prefix: string) => {
    const names = fs.readdirSync(dir).sort()
    for (const name of names) {
      const rel = prefix ? `${prefix}/${name}` : name
      const skip = backupSkipReason(rel)
      if (skip) {
        skipped.push({ path: rel, reason: skip })
        continue
      }
      const full = path.join(dir, name)
      const stat = fs.lstatSync(full)
      if (stat.isSymbolicLink()) {
        skipped.push({ path: rel, reason: 'symlink' })
        continue
      }
      if (stat.isDirectory()) {
        walk(full, rel)
        continue
      }
      if (!stat.isFile()) {
        skipped.push({ path: rel, reason: 'special-file' })
        continue
      }
      const bytes = fs.readFileSync(full)
      entries.push({
        path: rel,
        size: bytes.length,
        sha256: sha256Bytes(bytes),
        mode: stat.mode & 0o777,
      })
    }
  }
  walk(root, '')
  entries.sort((a, b) => a.path.localeCompare(b.path))
  skipped.sort((a, b) => a.path.localeCompare(b.path))
  return {
    entries,
    skipped,
    count: entries.length,
    bytes: entries.reduce((sum, entry) => sum + entry.size, 0),
  }
}

function isInside(parent: string, child: string): boolean {
  const rel = path.relative(path.resolve(parent), path.resolve(child))
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))
}

/** Preview what a backup of `root` would contain. Writes nothing. */
export function planBackup({ root, backupDir, scope, createdAt = new Date().toISOString() }: { root: string; backupDir: string; scope: string; createdAt?: string }): BackupPlan {
  if (isInside(root, backupDir)) {
    throw new BackupError(`backup destination must be outside the store root: ${backupDir}`)
  }
  const collected = walkStore(root)
  return {
    dryRun: true as const,
    scope,
    root,
    backupDir,
    createdAt,
    format: BACKUP_FORMAT,
    schema: BACKUP_SCHEMA,
    targetExists: exists(backupDir),
    ...collected,
  }
}

/** Create a verified snapshot directory. Refuses to overwrite an existing target. */
export function writeBackup({ root, backupDir, scope, kernelVersion = null, createdAt = new Date().toISOString() }: { root: string; backupDir: string; scope: string; kernelVersion?: string | null; createdAt?: string }): BackupWriteResult {
  if (isInside(root, backupDir)) {
    throw new BackupError(`backup destination must be outside the store root: ${backupDir}`)
  }
  if (exists(backupDir)) throw new BackupError(`backup target already exists: ${backupDir}`)
  const collected = walkStore(root)
  const parent = path.dirname(backupDir)
  fs.mkdirSync(parent, { recursive: true })
  const staging = fs.mkdtempSync(path.join(parent, '.nebis-backup-tmp-'))
  try {
    const storeDir = path.join(staging, BACKUP_STORE_DIR)
    fs.mkdirSync(storeDir, { recursive: true, mode: 0o700 })
    for (const entry of collected.entries) {
      const target = path.join(storeDir, ...entry.path.split('/'))
      fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 })
      let bytes: Buffer
      try {
        bytes = fs.readFileSync(path.join(root, ...entry.path.split('/')))
      } catch (err) {
        const failure = err as NodeJS.ErrnoException
        throw new BackupError(`store changed during backup (cannot read ${entry.path}: ${failure.code ?? failure.message}); retry when the store is idle`)
      }
      // walkStore hashed the file before the lock-protected copy. A concurrent
      // append (hooks can write the ledger without the store lock) would
      // otherwise publish a manifest that no longer matches store/.
      if (bytes.length !== entry.size || sha256Bytes(bytes) !== entry.sha256) {
        throw new BackupError(`store changed during backup (${entry.path} changed after it was scanned); retry when the store is idle`)
      }
      fs.writeFileSync(target, bytes, { mode: entry.mode || 0o600 })
      fs.chmodSync(target, entry.mode || 0o600)
    }
    const manifest = {
      format: BACKUP_FORMAT,
      schema: BACKUP_SCHEMA,
      createdAt,
      scope,
      sourceRoot: root,
      kernelVersion,
      excludedPatterns: [...BACKUP_EXCLUDED],
      authKeyFingerprints: collectAuthKeyFingerprints(root),
      count: collected.count,
      bytes: collected.bytes,
      entries: collected.entries,
      skipped: collected.skipped,
    }
    fs.writeFileSync(path.join(staging, BACKUP_MANIFEST), JSON.stringify(manifest, null, 2) + '\n', { mode: 0o600 })
    if (exists(backupDir)) throw new BackupError(`backup target already exists: ${backupDir}`)
    fs.renameSync(staging, backupDir)
    return {
      ...collected,
      dryRun: false as const,
      scope,
      root,
      backupDir,
      createdAt,
      format: BACKUP_FORMAT,
      schema: BACKUP_SCHEMA,
      manifestFile: path.join(backupDir, BACKUP_MANIFEST),
      manifest,
    }
  } catch (err) {
    try { fs.rmSync(staging, { recursive: true, force: true }) } catch { /* best effort */ }
    throw err
  }
}

function validateManifest(raw: unknown, backupDir: string): BackupManifest {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new BackupError(`invalid backup manifest in ${backupDir}`)
  }
  const manifest = raw as Record<string, unknown>
  if (manifest.format !== BACKUP_FORMAT) throw new BackupError(`unsupported backup format: ${JSON.stringify(manifest.format)}`)
  if (manifest.schema !== BACKUP_SCHEMA) throw new BackupError(`unsupported backup schema: ${JSON.stringify(manifest.schema)}`)
  if (!['project', 'user'].includes(manifest.scope as string)) throw new BackupError(`invalid backup scope: ${JSON.stringify(manifest.scope)}`)
  if (!Array.isArray(manifest.entries)) throw new BackupError('backup manifest is missing entries')
  const seen = new Set<string>()
  const entries: BackupEntry[] = (manifest.entries as unknown[]).map((entry) => {
    if (!entry || typeof entry !== 'object') throw new BackupError('invalid backup entry')
    const record = entry as Record<string, unknown>
    if (!safeRelative(record.path)) throw new BackupError(`unsafe backup path: ${JSON.stringify(record.path)}`)
    if (seen.has(record.path)) throw new BackupError(`duplicate backup entry: ${record.path}`)
    seen.add(record.path)
    if (typeof record.size !== 'number' || !Number.isInteger(record.size) || record.size < 0) throw new BackupError(`invalid size for backup entry ${record.path}`)
    if (typeof record.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(record.sha256)) {
      throw new BackupError(`invalid sha256 for backup entry ${record.path}`)
    }
    if (record.mode !== undefined && (typeof record.mode !== 'number' || !Number.isInteger(record.mode) || record.mode < 0 || record.mode > 0o777)) {
      throw new BackupError(`invalid mode for backup entry ${record.path}`)
    }
    return {
      path: record.path,
      size: record.size,
      sha256: record.sha256,
      mode: (record.mode as number | undefined) ?? 0o600,
    }
  })
  return { ...manifest, entries } as BackupManifest
}

/** Read and verify a backup directory: manifest, paths and every entry hash. */
export function readBackup(backupDir: string): BackupReadResult {
  const dir = path.resolve(backupDir)
  if (!exists(dir) || !fs.statSync(dir).isDirectory()) {
    throw new BackupError(`backup directory does not exist: ${dir}`)
  }
  const manifestFile = path.join(dir, BACKUP_MANIFEST)
  let raw: unknown
  try {
    raw = JSON.parse(fs.readFileSync(manifestFile, 'utf8'))
  } catch (err) {
    throw new BackupError(`cannot read backup manifest ${manifestFile}: ${(err as Error).message}`)
  }
  const manifest = validateManifest(raw, dir)
  const storeDir = path.join(dir, BACKUP_STORE_DIR)
  for (const entry of manifest.entries) {
    const file = path.join(storeDir, ...entry.path.split('/'))
    let stat: fs.Stats
    try {
      stat = fs.lstatSync(file)
    } catch {
      throw new BackupError(`backup entry is missing: ${entry.path}`)
    }
    if (stat.isSymbolicLink() || !stat.isFile()) throw new BackupError(`backup entry is not a regular file: ${entry.path}`)
    const bytes = fs.readFileSync(file)
    if (bytes.length !== entry.size || sha256Bytes(bytes) !== entry.sha256) {
      throw new BackupError(`backup entry failed integrity check: ${entry.path}`)
    }
  }
  return { backupDir: dir, storeDir, manifestFile, manifest }
}

function assertSafeTarget(root: string, rel: string): void {
  if (!safeRelative(rel)) throw new BackupError(`unsafe restore path: ${JSON.stringify(rel)}`)
  let current = root
  const segments = rel.split('/')
  for (let i = 0; i < segments.length; i += 1) {
    current = path.join(current, segments[i])
    if (!exists(current)) break
    const stat = fs.lstatSync(current)
    if (stat.isSymbolicLink()) throw new BackupError(`refusing to restore through symlink: ${toPosix(path.relative(root, current))}`)
    if (i < segments.length - 1 && !stat.isDirectory()) {
      throw new BackupError(`restore path component is not a directory: ${toPosix(path.relative(root, current))}`)
    }
    if (i === segments.length - 1 && !stat.isFile()) {
      throw new BackupError(`restore target is not a regular file: ${rel}`)
    }
  }
}

function currentFiles(root: string): Map<string, { path: string; size: number; sha256: string }> {
  const files = new Map<string, { path: string; size: number; sha256: string }>()
  if (!exists(root)) return files
  const walk = (dir: string, prefix: string) => {
    const names = fs.readdirSync(dir).sort()
    for (const name of names) {
      const rel = prefix ? `${prefix}/${name}` : name
      const skip = backupSkipReason(rel)
      if (skip) continue
      const full = path.join(dir, name)
      const stat = fs.lstatSync(full)
      if (stat.isSymbolicLink()) continue
      if (stat.isDirectory()) {
        walk(full, rel)
        continue
      }
      if (!stat.isFile()) continue
      const bytes = fs.readFileSync(full)
      files.set(rel, { path: rel, size: bytes.length, sha256: sha256Bytes(bytes) })
    }
  }
  walk(root, '')
  return files
}

/** Compute a restore plan from a verified backup without touching the store. */
export function planRestore({ backupDir, root, exact = false }: { backupDir: string; root: string; exact?: boolean }): RestorePlan {
  const verified = readBackup(backupDir)
  const { manifest } = verified
  const targetFiles = currentFiles(root)
  const changes: RestoreChange[] = []
  for (const entry of manifest.entries) {
    assertSafeTarget(root, entry.path)
    const current = targetFiles.get(entry.path)
    let action: RestoreChange['action'] = 'create'
    if (current) action = current.size === entry.size && current.sha256 === entry.sha256 ? 'unchanged' : 'update'
    changes.push({
      path: entry.path,
      action,
      size: entry.size,
      sha256: entry.sha256,
      mode: entry.mode,
      ...(current && action === 'update' ? { currentSize: current.size, currentSha256: current.sha256 } : {}),
    })
  }
  const inBackup = new Set(manifest.entries.map((entry) => entry.path))
  const extra = [...targetFiles.values()]
    .filter(
      (entry) =>
        !inBackup.has(entry.path) &&
        !entry.path.startsWith('.restore-quarantine/') &&
        !entry.path.startsWith(`${RESTORE_JOURNAL_DIR}/`) &&
        entry.path !== QUEUE_AUTH_ORIGIN_FILE &&
        entry.path !== '.queue-hmac.key' &&
        !entry.path.startsWith('.host-keys/') &&
        !entry.path.startsWith(`${LEGACY_KEYS_DIR}/`),
    )
    .sort((a, b) => a.path.localeCompare(b.path))
  const counts = {
    create: changes.filter((entry) => entry.action === 'create').length,
    update: changes.filter((entry) => entry.action === 'update').length,
    unchanged: changes.filter((entry) => entry.action === 'unchanged').length,
    extra: extra.length,
  }
  return {
    dryRun: true,
    mode: exact ? 'exact' : 'safe',
    scope: manifest.scope,
    root,
    backupDir: verified.backupDir,
    manifest: {
      format: manifest.format,
      schema: manifest.schema,
      createdAt: manifest.createdAt ?? null,
      scope: manifest.scope,
      sourceRoot: manifest.sourceRoot ?? null,
      kernelVersion: manifest.kernelVersion ?? null,
      count: manifest.count ?? manifest.entries.length,
      bytes: manifest.bytes ?? manifest.entries.reduce((sum, entry) => sum + entry.size, 0),
    },
    manifestFile: verified.manifestFile,
    pendingTransaction: exists(path.join(root, '.tx', 'active.json')),
    pendingRestoreJournal: exists(restoreJournalPath(root)),
    counts,
    changes,
    extra,
    verified: true,
  } as RestorePlan
}

function fsyncDirBestEffort(dir: string): void {
  try {
    const fd = fs.openSync(dir, 'r')
    try {
      fs.fsyncSync(fd)
    } finally {
      fs.closeSync(fd)
    }
  } catch {
    /* best-effort on platforms that disallow directory fsync */
  }
}

function writeBufferAtomic(target: string, bytes: Buffer | string, mode?: number): void {
  const dir = path.dirname(target)
  fs.mkdirSync(dir, { recursive: true })
  const tmp = `${target}.tmp-${process.pid}-${Date.now().toString(36)}-${crypto.randomBytes(2).toString('hex')}`
  const buf = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes, 'utf8')
  try {
    const fd = fs.openSync(tmp, 'w', mode ?? 0o600)
    try {
      fs.writeSync(fd, buf)
      fs.fsyncSync(fd)
    } finally {
      fs.closeSync(fd)
    }
    fs.chmodSync(tmp, mode ?? 0o600)
    fs.renameSync(tmp, target)
    fsyncDirBestEffort(dir)
  } catch (err) {
    try { fs.rmSync(tmp, { force: true }) } catch { /* ignore */ }
    throw err
  }
}

/** Apply a previously computed restore plan. Extra current files are never deleted. */
/**
 * Check Store, Ledger, and Proposal consistency after a restore completes.
 */
export function verifyRestoredStoreConsistency({ root }: { root: string }) {
  const storeIssues: Array<Record<string, unknown>> = []
  const proposalIssues: Array<Record<string, unknown>> = []
  const ledgerFile = path.join(root, 'ledger.jsonl')
  const memoryFile = path.join(root, 'memory.jsonl')

  const memoryEntries: RestoredMemoryEntry[] = []
  if (exists(memoryFile)) {
    const tail = inspectJsonlTail(memoryFile)
    if (tail.state === JSONL_TAIL_STATES.TORN) {
      storeIssues.push({ code: 'memory-torn-tail', file: 'memory.jsonl', detail: `${tail.tailBytes} incomplete trailing byte(s)` })
    }
    const rawLines = fs.readFileSync(memoryFile, 'utf8').split('\n').filter((line) => line.trim() !== '')
    for (let i = 0; i < rawLines.length; i += 1) {
      try {
        memoryEntries.push(JSON.parse(rawLines[i]) as RestoredMemoryEntry)
      } catch (err) {
        storeIssues.push({ code: 'memory-invalid-json', file: 'memory.jsonl', line: i + 1, detail: (err as Error).message })
      }
    }
  }

  const readProposalBucket = (bucket: string): RestoredProposalEntry[] => {
    const dir = path.join(root, 'proposals', bucket)
    if (!exists(dir)) return []
    const items: RestoredProposalEntry[] = []
    for (const name of fs.readdirSync(dir)) {
      if (!name.endsWith('.json')) continue
      try {
        items.push(JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8')) as RestoredProposalEntry)
      } catch (err) {
        proposalIssues.push({ code: 'proposal-invalid-json', file: `proposals/${bucket}/${name}`, detail: (err as Error).message })
      }
    }
    return items
  }

  const mergedProposals = readProposalBucket('merged')
  const rolledBackProposals = readProposalBucket('rolled_back')
  const rejectedProposals = readProposalBucket('rejected')
  const pendingProposals = readProposalBucket('pending')
  const skillsDir = path.join(root, 'skills')
  const skills = exists(skillsDir)
    ? fs.readdirSync(skillsDir, { withFileTypes: true })
        .filter((d) => d.isDirectory() && exists(path.join(skillsDir, d.name, 'SKILL.md')))
        .map((d) => d.name)
    : []
  const skillSet = new Set<string>(skills)
  const memoryIds = new Set(memoryEntries.map((m) => m?.id).filter(Boolean))

  for (const p of mergedProposals) {
    if (p.scope === 'skill' && typeof p.target === 'string' && !skillSet.has(p.target)) {
      proposalIssues.push({
        code: 'merged-skill-missing',
        id: p.id,
        detail: `merged proposal ${p.id} references skill ${p.target}, which is absent from skills/`,
      })
    }
    if (p.scope === 'memory' && typeof p.memoryId === 'string' && !memoryIds.has(p.memoryId)) {
      proposalIssues.push({
        code: 'merged-memory-missing',
        id: p.id,
        detail: `merged proposal ${p.id} references memoryId ${p.memoryId}, which is absent from memory.jsonl`,
      })
    }
  }

  const ledgerTail = inspectJsonlTail(ledgerFile)
  const ledgerVerify = verifyLedgerIntegrity(ledgerFile)
  const reconciliation = reconcileLedgerWithStore({
    ledgerFile,
    mergedProposals,
    rolledBackProposals,
    rejectedProposals,
    pendingProposals,
    memoryEntries,
    skills,
  })

  const storeOk = storeIssues.length === 0
  const proposalsOk = proposalIssues.length === 0
  const ledgerOk = ledgerTail.state !== JSONL_TAIL_STATES.TORN && ledgerVerify.ok && reconciliation.ok

  return {
    ok: storeOk && proposalsOk && ledgerOk,
    store: { ok: storeOk, issues: storeIssues },
    proposals: { ok: proposalsOk, issues: proposalIssues },
    ledger: {
      ok: ledgerOk,
      tailState: ledgerTail.state,
      mode: ledgerVerify.mode,
      issues: ledgerVerify.issues,
      reconciliation,
    },
  }
}

export function restoreJournalPath(root: string): string {
  return path.join(root, RESTORE_JOURNAL_DIR, RESTORE_JOURNAL_FILE)
}

export function readRestoreJournal(root: string): RestoreJournalRecord | null {
  const file = restoreJournalPath(root)
  if (!exists(file)) return null
  let parsed: unknown
  try {
    parsed = JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch (err) {
    throw new BackupError(`corrupted restore journal at ${file}: ${(err as Error).message}`)
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new BackupError(`invalid restore journal at ${file}`)
  }
  const rec = parsed as Partial<RestoreJournalRecord>
  if (
    rec.schema !== 1 ||
    typeof rec.txId !== 'string' ||
    !rec.txId ||
    !['preparing', 'applying', 'committed'].includes(String(rec.phase)) ||
    typeof rec.preimageDir !== 'string' ||
    !Array.isArray(rec.updatedFiles) ||
    !Array.isArray(rec.createdFiles) ||
    !Array.isArray(rec.quarantinedFiles)
  ) {
    throw new BackupError(`invalid restore journal fields at ${file}`)
  }
  return rec as RestoreJournalRecord
}

function cleanupRestoreJournalDir(root: string): void {
  const dir = path.join(root, RESTORE_JOURNAL_DIR)
  try {
    fs.rmSync(dir, { recursive: true, force: true })
  } catch {
    /* best-effort */
  }
}

/**
 * LGR-01: Recover a store left with an active restore journal after a crash.
 *
 * - `preparing`: no store files were mutated; clean up the journal.
 * - `applying`: crash happened mid-restore; roll back every overwritten file
 *   from preimages, remove newly created files, and unquarantine any extra
 *   files moved so the store returns to its exact pre-restore legal state.
 * - `committed`: all restore writes completed; clean up the journal.
 */
function assertContainedDir(baseDir: string, candidateDir: string, label: string): string {
  const resolvedBase = path.resolve(baseDir)
  const resolvedCand = path.resolve(candidateDir)
  const rel = path.relative(resolvedBase, resolvedCand)
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new BackupError(`restore journal ${label} escapes ${resolvedBase}: ${candidateDir}`)
  }
  if (exists(resolvedCand)) {
    const stat = fs.lstatSync(resolvedCand)
    if (stat.isSymbolicLink() || !stat.isDirectory()) {
      throw new BackupError(`restore journal ${label} is a symlink or non-directory: ${candidateDir}`)
    }
  }
  return resolvedCand
}

export function recoverRestoreJournal(root: string): RestoreJournalRecoveryResult {
  const journal = readRestoreJournal(root)
  if (!journal) {
    return {
      recovered: false,
      action: 'none',
      txId: null,
      phase: null,
      restoredFiles: [],
      removedCreatedFiles: [],
      unquarantinedFiles: [],
      consistency: null,
    }
  }
  if (journal.phase === 'preparing') {
    cleanupRestoreJournalDir(root)
    return {
      recovered: true,
      action: 'cleaned-preparing',
      txId: journal.txId,
      phase: journal.phase,
      restoredFiles: [],
      removedCreatedFiles: [],
      unquarantinedFiles: [],
      consistency: verifyRestoredStoreConsistency({ root }),
    }
  }
  if (journal.phase === 'committed') {
    cleanupRestoreJournalDir(root)
    return {
      recovered: true,
      action: 'cleaned-committed',
      txId: journal.txId,
      phase: journal.phase,
      restoredFiles: [],
      removedCreatedFiles: [],
      unquarantinedFiles: [],
      consistency: verifyRestoredStoreConsistency({ root }),
    }
  }
  // phase === 'applying': roll back all partial writes to pre-restore state.
  const safePreimageDir = assertContainedDir(path.join(root, RESTORE_JOURNAL_DIR), journal.preimageDir, 'preimageDir')
  const safeQuarantineDir = journal.quarantineDir
    ? assertContainedDir(path.join(root, '.restore-quarantine'), journal.quarantineDir, 'quarantineDir')
    : null
  const restoredFiles: string[] = []
  const removedCreatedFiles: string[] = []
  const unquarantinedFiles: string[] = []
  for (const entry of journal.updatedFiles) {
    assertSafeTarget(root, entry.path)
    const preFile = path.join(safePreimageDir, ...entry.path.split('/'))
    if (!exists(preFile)) {
      throw new BackupError(`restore journal preimage missing for ${entry.path}`)
    }
    const preStat = fs.lstatSync(preFile)
    if (preStat.isSymbolicLink() || !preStat.isFile()) {
      throw new BackupError(`refusing to read symlink/non-file preimage for ${entry.path}`)
    }
    const bytes = fs.readFileSync(preFile)
    if (sha256Bytes(bytes) !== entry.sha256) {
      throw new BackupError(`restore journal preimage digest mismatch for ${entry.path}`)
    }
    writeBufferAtomic(path.join(root, ...entry.path.split('/')), bytes, entry.mode)
    restoredFiles.push(entry.path)
  }
  for (const rel of journal.createdFiles) {
    assertSafeTarget(root, rel)
    const target = path.join(root, ...rel.split('/'))
    if (exists(target)) {
      fs.rmSync(target, { force: true })
      removedCreatedFiles.push(rel)
    }
  }
  if (safeQuarantineDir) {
    for (const rel of journal.quarantinedFiles) {
      assertSafeTarget(root, rel)
      const qSrc = path.join(safeQuarantineDir, ...rel.split('/'))
      const origDest = path.join(root, ...rel.split('/'))
      if (exists(qSrc) && !exists(origDest)) {
        const qStat = fs.lstatSync(qSrc)
        if (qStat.isSymbolicLink() || !qStat.isFile()) {
          throw new BackupError(`refusing to unquarantine symlink/non-file for ${rel}`)
        }
        fs.mkdirSync(path.dirname(origDest), { recursive: true })
        fs.renameSync(qSrc, origDest)
        unquarantinedFiles.push(rel)
      }
    }
    try {
      const remaining = fs.readdirSync(safeQuarantineDir)
      if (remaining.length === 0) fs.rmSync(safeQuarantineDir, { recursive: true, force: true })
    } catch {
      /* best-effort cleanup of empty quarantine dir */
    }
  }
  cleanupRestoreJournalDir(root)
  return {
    recovered: true,
    action: 'rolled-back',
    txId: journal.txId,
    phase: journal.phase,
    restoredFiles,
    removedCreatedFiles,
    unquarantinedFiles,
    consistency: verifyRestoredStoreConsistency({ root }),
  }
}

export interface ApplyRestoreOptions {
  plan: RestorePlan
  backupDir: string
  exact?: boolean
  /** Optional fault-injection hook right after writing the `preparing` journal. */
  onAfterPreparing?: () => void
  /** Optional fault-injection hook for testing crash recovery mid-restore. */
  onBeforeWrite?: (relPath: string, index: number) => void
  /** Optional fault-injection hook for testing crash recovery mid-quarantine. */
  onBeforeQuarantine?: (relPath: string, index: number) => void
  /** Optional fault-injection hook right after writing `committed` and before journal cleanup. */
  onAfterCommitted?: () => void
}

function recordCrossMachineAuthOrigin(
  root: string,
  backupDir: string,
  manifest: BackupManifest,
): { authKeyStatus: 'matched' | 'foreign-keys-missing' | 'none'; missingAuthKeyIds: string[] } {
  const localFp = collectAuthKeyFingerprints(root)
  const localKeyIds = new Set<string>()
  if (localFp.store) localKeyIds.add(localFp.store)
  for (const kid of Object.values(localFp.hosts)) localKeyIds.add(kid)

  const expectedKeyIds = new Set<string>()
  const backupFp = manifest.authKeyFingerprints
  if (backupFp?.store) expectedKeyIds.add(backupFp.store)
  for (const kid of Object.values(backupFp?.hosts ?? {})) expectedKeyIds.add(kid)

  const restoredRecordDigests: Record<string, string> = {}
  const queueDir = path.join(root, 'queue')
  let hasSignedQueueRecords = false
  if (exists(queueDir)) {
    for (const name of fs.readdirSync(queueDir).filter((f) => f.endsWith('.jsonl')).sort()) {
      const lines = fs.readFileSync(path.join(queueDir, name), 'utf8').split('\n').filter((l) => l.trim() !== '')
      for (const line of lines) {
        try {
          const rec = JSON.parse(line) as Record<string, unknown>
          const auth = rec?.auth as Record<string, unknown> | undefined
          if (!auth || typeof auth !== 'object') continue
          hasSignedQueueRecords = true
          if (typeof auth.keyId === 'string' && /^[a-f0-9]{16}$/.test(auth.keyId)) {
            expectedKeyIds.add(auth.keyId)
          }
          if (typeof rec.id === 'string' && rec.id !== '') {
            restoredRecordDigests[rec.id] = crypto.createHash('sha256').update(canonicalJson(rec)).digest('hex')
          }
        } catch {
          /* skip unparseable lines; consistency check handles them */
        }
      }
    }
  }

  const missingKeyIds = [...expectedKeyIds]
    .filter((kid) => !localKeyIds.has(kid) && readLegacyAuthKey(root, kid) === null)
    .sort()

  const originFile = path.join(root, QUEUE_AUTH_ORIGIN_FILE)
  if (missingKeyIds.length > 0 || (hasSignedQueueRecords && localKeyIds.size === 0)) {
    writeRestoreAuthOrigin(root, {
      schema: 1,
      restoredAt: new Date().toISOString(),
      backupDir,
      foreignKeyIds: missingKeyIds,
      restoredRecordDigests,
    })
    return { authKeyStatus: 'foreign-keys-missing', missingAuthKeyIds: missingKeyIds }
  }
  if (exists(originFile)) {
    try { fs.rmSync(originFile, { force: true }) } catch { /* ignore */ }
  }
  return {
    authKeyStatus: expectedKeyIds.size > 0 || hasSignedQueueRecords ? 'matched' : 'none',
    missingAuthKeyIds: [],
  }
}

export function applyRestore({
  plan,
  backupDir,
  exact = plan?.mode === 'exact',
  onAfterPreparing,
  onBeforeWrite,
  onBeforeQuarantine,
  onAfterCommitted,
}: ApplyRestoreOptions): RestoreApplyResult {
  if (exists(restoreJournalPath(plan.root))) {
    throw new BackupError(
      `unfinished restore journal at ${restoreJournalPath(plan.root)}; ` +
        'run `nebis doctor --recover-tx --write` before restoring again',
    )
  }
  const verified = readBackup(backupDir)
  const byPath = new Map<string, BackupEntry>(verified.manifest.entries.map((entry): [string, BackupEntry] => [entry.path, entry]))

  // Stage 1: verify every backup entry in full before mutating any file.
  const stagedWrites: Array<{ change: RestoreChange; entry: BackupEntry; bytes: Buffer }> = []
  for (const change of plan.changes) {
    if (change.action === 'unchanged') continue
    const entry = byPath.get(change.path)
    if (!entry) throw new BackupError(`restore entry vanished from manifest: ${change.path}`)
    const bytes = fs.readFileSync(path.join(verified.storeDir, ...entry.path.split('/')))
    if (bytes.length !== entry.size || sha256Bytes(bytes) !== entry.sha256) {
      throw new BackupError(`backup entry failed integrity check during restore: ${entry.path}`)
    }
    assertSafeTarget(plan.root, entry.path)
    stagedWrites.push({ change, entry, bytes })
  }

  // Stage 2: write Restore Journal (`preparing`) and capture preimages of all
  // existing files that will be overwritten.
  const stamp = `${Date.now().toString(36)}-${process.pid}-${crypto.randomBytes(3).toString('hex')}`
  const txId = `restore-${stamp}`
  const preimageDir = path.join(plan.root, RESTORE_JOURNAL_DIR, txId, 'preimage')
  const extraList = exact && Array.isArray(plan.extra) ? plan.extra : []
  const quarantineDir = extraList.length > 0 ? path.join(plan.root, '.restore-quarantine', stamp) : null
  const updatedFiles: Array<{ path: string; mode: number; sha256: string }> = []
  const createdFiles: string[] = []
  const quarantinedFiles = extraList.map((extra) => extra.path)

  const journalFile = restoreJournalPath(plan.root)
  const journal: RestoreJournalRecord = {
    schema: 1,
    txId,
    phase: 'preparing',
    startedAt: new Date().toISOString(),
    backupDir: verified.backupDir,
    mode: exact ? 'exact' : 'safe',
    quarantineDir,
    preimageDir,
    updatedFiles,
    createdFiles,
    quarantinedFiles,
  }
  writeBufferAtomic(journalFile, `${JSON.stringify(journal, null, 2)}\n`, 0o600)
  onAfterPreparing?.()

  for (const { change, entry } of stagedWrites) {
    const target = path.join(plan.root, ...entry.path.split('/'))
    if (exists(target)) {
      const prevStat = fs.lstatSync(target)
      const prevBytes = fs.readFileSync(target)
      const prevSha = sha256Bytes(prevBytes)
      const preDest = path.join(preimageDir, ...entry.path.split('/'))
      writeBufferAtomic(preDest, prevBytes, prevStat.mode & 0o777)
      updatedFiles.push({ path: entry.path, mode: prevStat.mode & 0o777, sha256: prevSha })
    } else if (change.action === 'create') {
      createdFiles.push(entry.path)
    } else {
      createdFiles.push(entry.path)
    }
  }

  // Stage 3: transition journal to `applying` before touching any store file.
  journal.phase = 'applying'
  writeBufferAtomic(journalFile, `${JSON.stringify(journal, null, 2)}\n`, 0o600)

  let written = 0
  for (let i = 0; i < stagedWrites.length; i += 1) {
    const { entry, bytes } = stagedWrites[i]
    onBeforeWrite?.(entry.path, i)
    const target = path.join(plan.root, ...entry.path.split('/'))
    writeBufferAtomic(target, bytes, entry.mode)
    written += 1
  }
  const quarantinedExtra: string[] = []
  if (quarantineDir && extraList.length > 0) {
    for (let i = 0; i < extraList.length; i += 1) {
      const extra = extraList[i]
      assertSafeTarget(plan.root, extra.path)
      onBeforeQuarantine?.(extra.path, i)
      const src = path.join(plan.root, ...extra.path.split('/'))
      if (!exists(src)) continue
      const dest = path.join(quarantineDir, ...extra.path.split('/'))
      fs.mkdirSync(path.dirname(dest), { recursive: true })
      fs.renameSync(src, dest)
      fsyncDirBestEffort(path.dirname(dest))
      fsyncDirBestEffort(path.dirname(src))
      quarantinedExtra.push(extra.path)
    }
  }

  // Stage 4: record cross-machine auth origin (EVD-03) and run full store
  // consistency verification synchronously BEFORE marking journal `committed`.
  const { authKeyStatus, missingAuthKeyIds } = recordCrossMachineAuthOrigin(
    plan.root,
    verified.backupDir,
    verified.manifest,
  )
  const consistency = verifyRestoredStoreConsistency({ root: plan.root })

  journal.phase = 'committed'
  journal.consistencyOk = consistency.ok
  writeBufferAtomic(journalFile, `${JSON.stringify(journal, null, 2)}\n`, 0o600)
  onAfterCommitted?.()
  cleanupRestoreJournalDir(plan.root)

  return {
    ...plan,
    dryRun: false,
    written: true,
    mode: exact ? 'exact' : 'safe',
    restored: written,
    quarantinedExtra,
    quarantineDir,
    consistency,
    authKeyStatus,
    missingAuthKeyIds,
  }
}
