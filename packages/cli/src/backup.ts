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

export const BACKUP_FORMAT = 'nebis.backup'
export const BACKUP_SCHEMA = 1
export const BACKUP_MANIFEST = 'manifest.json'
export const BACKUP_STORE_DIR = 'store'

export const BACKUP_EXCLUDED = Object.freeze([
  '.lock',
  '.lock.steal',
  '.tx/active.json',
  '.tx/ledger-append.lock',
  'publish/locks/',
  '*.tmp-*',
  '*.tmp',
])

export class BackupError extends Error {
  exitCode: any
  constructor(message: any, exitCode: any = 3) {
    super(message)
    this.name = 'BackupError'
    this.exitCode = exitCode
  }
}

function toPosix(rel: any) {
  return rel.split(path.sep).join('/')
}

function safeRelative(rel: any) {
  if (typeof rel !== 'string' || rel.length === 0 || rel.length > 1024) return false
  if (rel.includes('\0') || rel.includes('\\') || rel.startsWith('/') || /^[A-Za-z]:/.test(rel)) return false
  const segments = rel.split('/')
  return segments.every((segment: any) => segment !== '' && segment !== '.' && segment !== '..')
}

/** Why a store-relative path is excluded from a backup, or null to include it. */
export function backupSkipReason(rel: any) {
  const posix = toPosix(rel)
  const segments = posix.split('/')
  const base = segments.at(-1) ?? ''
  if (base === '.lock' || base === '.lock.steal') return 'lock'
  if (posix === '.tx/active.json') return 'active-transaction'
  if (posix === '.tx/ledger-append.lock') return 'lock'
  if (segments[0] === 'publish' && segments[1] === 'locks') return 'lock'
  if (base.includes('.tmp-') || base.endsWith('.tmp')) return 'temp'
  return null
}

function walkStore(root: any) {
  if (!exists(root) || !fs.statSync(root).isDirectory()) {
    throw new BackupError(`store root does not exist: ${root}`, 2)
  }
  const entries: any[] = []
  const skipped: any[] = []
  const walk = (dir: any, prefix: any) => {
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
  entries.sort((a: any, b: any) => a.path.localeCompare(b.path))
  skipped.sort((a: any, b: any) => a.path.localeCompare(b.path))
  return {
    entries,
    skipped,
    count: entries.length,
    bytes: entries.reduce((sum: any, entry: any) => sum + entry.size, 0),
  }
}

function isInside(parent: any, child: any) {
  const rel = path.relative(path.resolve(parent), path.resolve(child))
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))
}

/** Preview what a backup of `root` would contain. Writes nothing. */
export function planBackup({ root, backupDir, scope, createdAt = new Date().toISOString() }: any) {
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
export function writeBackup({ root, backupDir, scope, kernelVersion = null, createdAt = new Date().toISOString() }: any) {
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
      let bytes: any
      try {
        bytes = fs.readFileSync(path.join(root, ...entry.path.split('/')))
      } catch (err: any) {
        throw new BackupError(`store changed during backup (cannot read ${entry.path}: ${err.code ?? err.message}); retry when the store is idle`)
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
  } catch (err: any) {
    try { fs.rmSync(staging, { recursive: true, force: true }) } catch { /* best effort */ }
    throw err
  }
}

function validateManifest(raw: any, backupDir: any) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new BackupError(`invalid backup manifest in ${backupDir}`)
  }
  if (raw.format !== BACKUP_FORMAT) throw new BackupError(`unsupported backup format: ${JSON.stringify(raw.format)}`)
  if (raw.schema !== BACKUP_SCHEMA) throw new BackupError(`unsupported backup schema: ${JSON.stringify(raw.schema)}`)
  if (!['project', 'user'].includes(raw.scope)) throw new BackupError(`invalid backup scope: ${JSON.stringify(raw.scope)}`)
  if (!Array.isArray(raw.entries)) throw new BackupError('backup manifest is missing entries')
  const seen = new Set()
  const entries = raw.entries.map((entry: any) => {
    if (!entry || typeof entry !== 'object') throw new BackupError('invalid backup entry')
    if (!safeRelative(entry.path)) throw new BackupError(`unsafe backup path: ${JSON.stringify(entry.path)}`)
    if (seen.has(entry.path)) throw new BackupError(`duplicate backup entry: ${entry.path}`)
    seen.add(entry.path)
    if (!Number.isInteger(entry.size) || entry.size < 0) throw new BackupError(`invalid size for backup entry ${entry.path}`)
    if (typeof entry.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(entry.sha256)) {
      throw new BackupError(`invalid sha256 for backup entry ${entry.path}`)
    }
    if (entry.mode !== undefined && (!Number.isInteger(entry.mode) || entry.mode < 0 || entry.mode > 0o777)) {
      throw new BackupError(`invalid mode for backup entry ${entry.path}`)
    }
    return {
      path: entry.path,
      size: entry.size,
      sha256: entry.sha256,
      mode: entry.mode ?? 0o600,
    }
  })
  return { ...raw, entries }
}

/** Read and verify a backup directory: manifest, paths and every entry hash. */
export function readBackup(backupDir: any) {
  const dir = path.resolve(backupDir)
  if (!exists(dir) || !fs.statSync(dir).isDirectory()) {
    throw new BackupError(`backup directory does not exist: ${dir}`)
  }
  const manifestFile = path.join(dir, BACKUP_MANIFEST)
  let raw: any
  try {
    raw = JSON.parse(fs.readFileSync(manifestFile, 'utf8'))
  } catch (err: any) {
    throw new BackupError(`cannot read backup manifest ${manifestFile}: ${err.message}`)
  }
  const manifest = validateManifest(raw, dir)
  const storeDir = path.join(dir, BACKUP_STORE_DIR)
  for (const entry of manifest.entries) {
    const file = path.join(storeDir, ...entry.path.split('/'))
    let stat: any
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

function assertSafeTarget(root: any, rel: any) {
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

function currentFiles(root: any) {
  const files = new Map()
  if (!exists(root)) return files
  const walk = (dir: any, prefix: any) => {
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
export function planRestore({ backupDir, root, exact = false }: any) {
  const verified = readBackup(backupDir)
  const { manifest } = verified
  const targetFiles = currentFiles(root)
  const changes: any[] = []
  for (const entry of manifest.entries) {
    assertSafeTarget(root, entry.path)
    const current = targetFiles.get(entry.path)
    let action = 'create'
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
  const inBackup = new Set(manifest.entries.map((entry: any) => entry.path))
  const extra = [...targetFiles.values()]
    .filter((entry: any) => !inBackup.has(entry.path) && !entry.path.startsWith('.restore-quarantine/'))
    .sort((a: any, b: any) => a.path.localeCompare(b.path))
  const counts = {
    create: changes.filter((entry: any) => entry.action === 'create').length,
    update: changes.filter((entry: any) => entry.action === 'update').length,
    unchanged: changes.filter((entry: any) => entry.action === 'unchanged').length,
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
      bytes: manifest.bytes ?? manifest.entries.reduce((sum: any, entry: any) => sum + entry.size, 0),
    },
    manifestFile: verified.manifestFile,
    pendingTransaction: exists(path.join(root, '.tx', 'active.json')),
    counts,
    changes,
    extra,
    verified: true,
  }
}

function writeBufferAtomic(target: any, bytes: any, mode: any) {
  fs.mkdirSync(path.dirname(target), { recursive: true })
  const tmp = `${target}.tmp-${process.pid}-${Date.now().toString(36)}-${crypto.randomBytes(2).toString('hex')}`
  try {
    fs.writeFileSync(tmp, bytes, { mode: mode ?? 0o600 })
    fs.chmodSync(tmp, mode ?? 0o600)
    fs.renameSync(tmp, target)
  } catch (err: any) {
    try { fs.rmSync(tmp, { force: true }) } catch { /* ignore */ }
    throw err
  }
}

/** Apply a previously computed restore plan. Extra current files are never deleted. */
/**
 * Check Store, Ledger, and Proposal consistency after a restore completes.
 */
export function verifyRestoredStoreConsistency({ root }: any) {
  const storeIssues: any[] = []
  const proposalIssues: any[] = []
  const ledgerFile = path.join(root, 'ledger.jsonl')
  const memoryFile = path.join(root, 'memory.jsonl')

  const memoryEntries: any[] = []
  if (exists(memoryFile)) {
    const tail = inspectJsonlTail(memoryFile)
    if (tail.state === JSONL_TAIL_STATES.TORN) {
      storeIssues.push({ code: 'memory-torn-tail', file: 'memory.jsonl', detail: `${tail.tailBytes} incomplete trailing byte(s)` })
    }
    const rawLines = fs.readFileSync(memoryFile, 'utf8').split('\n').filter((line: any) => line.trim() !== '')
    for (let i = 0; i < rawLines.length; i += 1) {
      try {
        memoryEntries.push(JSON.parse(rawLines[i]))
      } catch (err: any) {
        storeIssues.push({ code: 'memory-invalid-json', file: 'memory.jsonl', line: i + 1, detail: err.message })
      }
    }
  }

  const readProposalBucket = (bucket: any) => {
    const dir = path.join(root, 'proposals', bucket)
    if (!exists(dir)) return []
    const items: any[] = []
    for (const name of fs.readdirSync(dir)) {
      if (!name.endsWith('.json')) continue
      try {
        items.push(JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8')))
      } catch (err: any) {
        proposalIssues.push({ code: 'proposal-invalid-json', file: `proposals/${bucket}/${name}`, detail: err.message })
      }
    }
    return items
  }

  const mergedProposals = readProposalBucket('merged')
  const rolledBackProposals = readProposalBucket('rolled_back')
  const skillsDir = path.join(root, 'skills')
  const skills = exists(skillsDir)
    ? fs.readdirSync(skillsDir, { withFileTypes: true })
        .filter((d: any) => d.isDirectory() && exists(path.join(skillsDir, d.name, 'SKILL.md')))
        .map((d: any) => d.name)
    : []
  const skillSet = new Set(skills)
  const memoryIds = new Set(memoryEntries.map((m: any) => m?.id).filter(Boolean))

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

export function applyRestore({ plan, backupDir, exact = plan?.mode === 'exact' }: any) {
  const verified = readBackup(backupDir)
  const byPath = new Map<any, any>(verified.manifest.entries.map((entry: any) => [entry.path, entry]))
  let written = 0
  for (const change of plan.changes) {
    if (change.action === 'unchanged') continue
    const entry = byPath.get(change.path)
    if (!entry) throw new BackupError(`restore entry vanished from manifest: ${change.path}`)
    const bytes = fs.readFileSync(path.join(verified.storeDir, ...entry.path.split('/')))
    if (bytes.length !== entry.size || sha256Bytes(bytes) !== entry.sha256) {
      throw new BackupError(`backup entry failed integrity check during restore: ${entry.path}`)
    }
    const target = path.join(plan.root, ...entry.path.split('/'))
    assertSafeTarget(plan.root, entry.path)
    writeBufferAtomic(target, bytes, entry.mode)
    written += 1
  }
  const quarantinedExtra: any[] = []
  let quarantineDir = null
  if (exact && Array.isArray(plan.extra) && plan.extra.length > 0) {
    const stamp = `${Date.now().toString(36)}-${process.pid}-${crypto.randomBytes(2).toString('hex')}`
    quarantineDir = path.join(plan.root, '.restore-quarantine', stamp)
    for (const extra of plan.extra) {
      assertSafeTarget(plan.root, extra.path)
      const src = path.join(plan.root, ...extra.path.split('/'))
      if (!exists(src)) continue
      const dest = path.join(quarantineDir, ...extra.path.split('/'))
      fs.mkdirSync(path.dirname(dest), { recursive: true })
      fs.renameSync(src, dest)
      quarantinedExtra.push(extra.path)
    }
  }
  const consistency = verifyRestoredStoreConsistency({ root: plan.root })
  return {
    ...plan,
    dryRun: false,
    written: true,
    mode: exact ? 'exact' : 'safe',
    restored: written,
    quarantinedExtra,
    quarantineDir,
    consistency,
  }
}
