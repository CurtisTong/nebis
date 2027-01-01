/**
 * Append-only ledger tail integrity.
 *
 * A kill -9 during an append can leave a final line without its newline.
 * Readers tolerate that tail (`readJsonl`), but a writer that appends a new
 * record after it would fuse two records into one corrupted line. The helpers
 * here inspect the tail, refuse a blind append, and let an explicit recovery
 * action quarantine the damaged bytes and leave an audit record behind.
 *
 * This module is a leaf: it only knows a file path, so both the store lock
 * helpers and the doctor command can use it without an import cycle.
 */
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

import { ensureDir, exists, nowIso, sha256Bytes, withFileLock } from './util.js'

export type LedgerWriteErrorCode =
  | 'ERR_LEDGER_TORN'
  | 'ERR_LEDGER_CORRUPT'
  | 'ERR_LEDGER_LOCK'
  | 'ERR_LEDGER_CHAIN'
  | 'ERR_LEDGER_IO'

/**
 * A ledger append could not be completed.
 *
 * `code` is the stable machine-readable classification. It is deliberately a
 * different error type from `ValidationError`: a ledger failure is an
 * operational condition of the audit log, never "the skill body is invalid",
 * and callers must not settle a proposal as rejected because the ledger is
 * torn or read-only.
 */
export class LedgerWriteError extends Error {
  readonly code: LedgerWriteErrorCode
  override readonly cause?: unknown

  constructor(code: LedgerWriteErrorCode, message: string, options?: { cause?: unknown }) {
    super(message)
    this.name = 'LedgerWriteError'
    this.code = code
    if (options?.cause !== undefined) this.cause = options.cause
  }
}

function errnoCode(err: unknown): string | undefined {
  if (err && typeof err === 'object' && 'code' in err && typeof (err as { code?: unknown }).code === 'string') {
    return (err as { code: string }).code
  }
  return undefined
}

function fsyncDir(dir: string): void {
  try {
    const fd = fs.openSync(dir, 'r')
    try {
      fs.fsyncSync(fd)
    } finally {
      fs.closeSync(fd)
    }
  } catch {
    /* Directory fsync is best-effort on platforms/filesystems that refuse it. */
  }
}

export const JSONL_TAIL_STATES = Object.freeze({
  ABSENT: 'ABSENT',
  COMPLETE: 'COMPLETE',
  TORN: 'TORN',
} as const)

export type JsonlTailState = (typeof JSONL_TAIL_STATES)[keyof typeof JSONL_TAIL_STATES]

export interface JsonlTailInfo {
  state: JsonlTailState
  file: string
  size: number
  tailStart: number
  tailBytes: number
  parseable: boolean
  sha256: string | null
}

export interface FileModeOption {
  mode?: number
}

export interface RepairLedgerTailOptions {
  scope?: string
  mode?: FileModeOption
  reason?: string
  archiveDir?: string
}

export interface LedgerRecordInput {
  ts?: string
  scope?: string
  event?: string
  eventId?: string
  seq?: number
  prevHash?: string
  hash?: string
  [key: string]: unknown
}

export interface ChainedLedgerRecord extends LedgerRecordInput {
  ts: string
  seq: number
  eventId: string
  prevHash: string
  hash: string
}

export interface LedgerIntegrityIssue {
  code: string
  line: number | null
  detail: string
}

export interface LedgerIntegrityWarning {
  code: string
  detail: string
}

export interface LedgerIntegrityReport {
  file: string
  ok: boolean
  mode: 'absent' | 'empty' | 'legacy' | 'chained' | 'damaged'
  records: number
  chainedRecords: number
  anchoredLegacy: number
  headHash: string | null
  warnings: LedgerIntegrityWarning[]
  issues: LedgerIntegrityIssue[]
}

export interface LedgerCheckpoint {
  format: string
  schema: number
  scope: string | null
  mode: string | null
  seq: number
  eventId: string | null
  headHash: string | null
  recordCount: number
  createdAt: string | null
  keyId: string | null
  signature: string | null
  algorithm?: string
}

export interface ReconcileMismatch {
  code: string
  id: string
  detail: string
}

export interface ReconcileProposalRef {
  id?: string
  [key: string]: unknown
}

export interface ReconcileMemoryRef {
  id?: string
  status?: string
  proposal?: string
  [key: string]: unknown
}

export interface ReconcileLedgerInput {
  ledgerFile?: string
  mergedProposals?: readonly (ReconcileProposalRef | null | undefined)[]
  rolledBackProposals?: readonly (ReconcileProposalRef | null | undefined)[]
  rejectedProposals?: readonly (ReconcileProposalRef | null | undefined)[]
  pendingProposals?: readonly (ReconcileProposalRef | null | undefined)[]
  memoryEntries?: readonly (ReconcileMemoryRef | null | undefined)[]
  skills?: readonly string[]
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

const TAIL_SCAN_CHUNK = 64 * 1024

function lastNewlineOffset(fd: number, size: number): number {
  let end = size
  while (end > 0) {
    const start = Math.max(0, end - TAIL_SCAN_CHUNK)
    const buffer = Buffer.alloc(end - start)
    const read = fs.readSync(fd, buffer, 0, buffer.length, start)
    if (read <= 0) break
    const index = buffer.subarray(0, read).lastIndexOf(10)
    if (index !== -1) return start + index
    end = start
  }
  return -1
}

/**
 * Inspect the final line of a JSONL file without parsing the whole file.
 *
 * COMPLETE means the file is absent, empty, or ends with a newline. TORN means
 * the last line has no terminating newline; the returned metadata locates the
 * bytes so recovery can preserve them before truncating.
 */
export function inspectJsonlTail(file: string): JsonlTailInfo {
  const base = { file, size: 0, tailStart: 0, tailBytes: 0, parseable: false, sha256: null as string | null }
  if (!exists(file)) return { state: JSONL_TAIL_STATES.ABSENT, ...base }
  const fd = fs.openSync(file, 'r')
  try {
    const { size } = fs.fstatSync(fd)
    if (size === 0) return { state: JSONL_TAIL_STATES.COMPLETE, ...base, size }
    const last = Buffer.alloc(1)
    fs.readSync(fd, last, 0, 1, size - 1)
    if (last[0] === 10) return { state: JSONL_TAIL_STATES.COMPLETE, ...base, size }
    const newline = lastNewlineOffset(fd, size)
    const tailStart = newline + 1
    const tailBytes = size - tailStart
    const tail = Buffer.alloc(tailBytes)
    fs.readSync(fd, tail, 0, tailBytes, tailStart)
    let parseable = false
    try {
      JSON.parse(tail.toString('utf8'))
      parseable = true
    } catch {
      parseable = false
    }
    return {
      state: JSONL_TAIL_STATES.TORN,
      file,
      size,
      tailStart,
      tailBytes,
      parseable,
      sha256: sha256Bytes(tail),
    }
  } finally {
    fs.closeSync(fd)
  }
}

/**
 * Fail closed before appending to an incomplete final line. Without this guard
 * the next append would turn a recoverable torn tail into a permanently corrupt
 * line in the middle of the ledger.
 */
export function assertJsonlComplete(file: string, label = 'ledger.jsonl'): JsonlTailInfo {
  const info = inspectJsonlTail(file)
  if (info.state === JSONL_TAIL_STATES.TORN) {
    throw new LedgerWriteError(
      'ERR_LEDGER_TORN',
      `incomplete ${label} final line (${info.tailBytes} byte(s) at offset ${info.tailStart}); ` +
        'writing would fuse records. Inspect it, then run `nebis doctor --repair-ledger --write`',
    )
  }
  return info
}

function truncateFile(file: string, size: number): void {
  const fd = fs.openSync(file, 'r+')
  try {
    fs.ftruncateSync(fd, size)
    fs.fsyncSync(fd)
  } finally {
    fs.closeSync(fd)
  }
}

function appendNewline(file: string): void {
  const fd = fs.openSync(file, 'a')
  try {
    fs.writeSync(fd, '\n')
    fs.fsyncSync(fd)
  } finally {
    fs.closeSync(fd)
  }
}

/** Marker left beside the quarantine archive while a tail repair is in flight. */
export interface LedgerRepairPending {
  action: 'terminated' | 'truncated'
  tailStart: number
  tailBytes: number
  parseable: boolean
  sha256: string | null
  archivedFile: string | null
  eventId: string
  scope?: string
  reason: string
  startedAt: string
}

export function ledgerRepairPendingPath(file: string): string {
  return path.join(path.dirname(file), '.ledger-quarantine', 'repair-pending.json')
}

export function readLedgerRepairPending(file: string): LedgerRepairPending | null {
  const marker = ledgerRepairPendingPath(file)
  if (!exists(marker)) return null
  try {
    const parsed = JSON.parse(fs.readFileSync(marker, 'utf8')) as Partial<LedgerRepairPending>
    if (!parsed || typeof parsed !== 'object' || typeof parsed.eventId !== 'string') return null
    if (parsed.action !== 'terminated' && parsed.action !== 'truncated') return null
    return parsed as LedgerRepairPending
  } catch {
    return null
  }
}

function writeLedgerRepairPending(file: string, pending: LedgerRepairPending): void {
  const marker = ledgerRepairPendingPath(file)
  const dir = path.dirname(marker)
  ensureDir(dir)
  const tmp = `${marker}.tmp-${process.pid}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`
  const fd = fs.openSync(tmp, 'w')
  try {
    fs.writeSync(fd, JSON.stringify(pending, null, 2) + '\n')
    fs.fsyncSync(fd)
  } finally {
    fs.closeSync(fd)
  }
  fs.renameSync(tmp, marker)
  fsyncDir(dir)
}

function removeLedgerRepairPending(file: string): void {
  const marker = ledgerRepairPendingPath(file)
  const dir = path.dirname(marker)
  try {
    fs.unlinkSync(marker)
  } catch (err: unknown) {
    if (errnoCode(err) !== 'ENOENT') throw err
  }
  fsyncDir(dir)
  // A parseable tail repair never archives anything; do not leave an empty
  // `.ledger-quarantine/` directory behind just because it carried the marker.
  try {
    fs.rmdirSync(dir)
  } catch {
    /* not empty (archives exist) or already gone */
  }
}

function repairEventFromPending(pending: LedgerRepairPending, fallbackReason: string): LedgerRecordInput {
  return {
    ts: pending.startedAt || nowIso(),
    ...(pending.scope ? { scope: pending.scope } : {}),
    event: 'ledger:tail-repaired',
    action: pending.action,
    tailBytes: pending.tailBytes,
    tailStart: pending.tailStart,
    parseable: pending.parseable,
    sha256: pending.sha256,
    ...(pending.archivedFile ? { archivedFile: pending.archivedFile } : {}),
    reason: pending.reason || fallbackReason,
    eventId: pending.eventId,
  }
}

function repairEventId(info: JsonlTailInfo): string {
  return `ledger-tail-repaired:${info.sha256 ?? 'none'}:${info.tailStart}:${info.tailBytes}`
}

/**
 * Repair a torn ledger tail explicitly.
 *
 * A parseable final line is kept and terminated (it was complete JSON that
 * merely lost its newline). An unparseable tail is preserved byte-for-byte in
 * the quarantine directory, removed from the ledger, and the repair itself is
 * written to the ledger so the audit trail records what was lost and where the
 * bytes went.
 *
 * The whole check → archive → truncate/terminate → audit-append sequence runs
 * under the ledger append lock, archives are fsynced before the ledger is cut,
 * and a durable `.ledger-quarantine/repair-pending.json` marker lets a later
 * run finish the audit row if the process died between truncation and append.
 */
export function repairLedgerTail(file: string, { scope, mode, reason = 'manual-repair', archiveDir }: RepairLedgerTailOptions = {}) {
  const lockPath = path.join(path.dirname(file), '.tx', 'ledger-append.lock')
  try {
    return withFileLock(lockPath, () => repairLedgerTailLocked(file, { scope, mode, reason, archiveDir }), { timeoutMs: 2000 })
  } catch (err: unknown) {
    if (err instanceof LedgerWriteError) throw err
    const message = errorMessage(err)
    const code = errnoCode(err)
    if (/lock (?:timeout|already held)/i.test(message) || (code && ['EACCES', 'EPERM'].includes(code) && message.includes('ledger-append.lock'))) {
      throw new LedgerWriteError('ERR_LEDGER_LOCK', `ledger append lock failed: ${message}`, { cause: err })
    }
    throw new LedgerWriteError('ERR_LEDGER_IO', `ledger write failed (${code ?? 'IO'}): ${message}`, { cause: err })
  }
}

function repairLedgerTailLocked(
  file: string,
  { scope, mode, reason = 'manual-repair', archiveDir }: RepairLedgerTailOptions = {},
) {
  const info = inspectJsonlTail(file)
  const pending = readLedgerRepairPending(file)
  if (info.state === JSONL_TAIL_STATES.ABSENT) {
    return Object.assign({ repaired: false, state: info.state, file }, info)
  }
  if (info.state === JSONL_TAIL_STATES.COMPLETE) {
    if (!pending) return Object.assign({ repaired: false, state: info.state, file }, info)
    // A previous repair truncated/terminated the tail and died before recording
    // the audit row. Finish it now (idempotent by eventId) and clear the marker.
    const event = repairEventFromPending(pending, reason)
    appendLedgerRecordLocked(file, event, { ...(mode ?? {}) })
    removeLedgerRepairPending(file)
    return {
      repaired: true,
      state: info.state,
      file,
      action: pending.action,
      tailBytes: pending.tailBytes,
      tailStart: pending.tailStart,
      parseable: pending.parseable,
      sha256: pending.sha256,
      archivedFile: pending.archivedFile,
      event,
      recoveredPending: true,
    }
  }
  // TORN
  const matchingPending =
    pending &&
    pending.tailStart === info.tailStart &&
    pending.tailBytes === info.tailBytes &&
    pending.sha256 === info.sha256 &&
    pending.action === (info.parseable ? 'terminated' : 'truncated')
      ? pending
      : null
  const action: 'terminated' | 'truncated' = info.parseable ? 'terminated' : 'truncated'
  let archivedFile: string | null = matchingPending?.archivedFile ?? null
  if (action === 'truncated') {
    const archivedPath = archivedFile
      ? path.resolve(path.dirname(file), archivedFile)
      : null
    const reusable =
      archivedPath !== null &&
      exists(archivedPath) &&
      (() => {
        try {
          return sha256Bytes(fs.readFileSync(archivedPath)) === info.sha256
        } catch {
          return false
        }
      })()
    if (!reusable) {
      const dir = archiveDir ?? path.join(path.dirname(file), '.ledger-quarantine')
      ensureDir(dir)
      const stamp = `${Date.now().toString(36)}-${process.pid}-${Math.random().toString(36).slice(2, 6)}`
      const archived = path.join(dir, `ledger-tail-${stamp}.jsonl`)
      const fd = fs.openSync(file, 'r')
      let tail: Buffer
      try {
        tail = Buffer.alloc(info.tailBytes)
        fs.readSync(fd, tail, 0, info.tailBytes, info.tailStart)
      } finally {
        fs.closeSync(fd)
      }
      // fsync the archive (and its directory) before touching the ledger: a
      // power loss must never leave truncated bytes with no archived copy.
      const out = fs.openSync(archived, 'wx', mode?.mode)
      try {
        fs.writeSync(out, tail)
        fs.fsyncSync(out)
      } finally {
        fs.closeSync(out)
      }
      if (mode?.mode !== undefined) fs.chmodSync(archived, mode.mode)
      fsyncDir(dir)
      archivedFile = path.relative(path.dirname(file), archived)
    }
  }
  const marker: LedgerRepairPending = {
    action,
    tailStart: info.tailStart,
    tailBytes: info.tailBytes,
    parseable: info.parseable,
    sha256: info.sha256,
    archivedFile,
    eventId: matchingPending?.eventId ?? repairEventId(info),
    ...(scope ? { scope } : {}),
    reason: matchingPending?.reason ?? reason,
    startedAt: matchingPending?.startedAt ?? nowIso(),
  }
  writeLedgerRepairPending(file, marker)
  if (action === 'terminated') {
    appendNewline(file)
  } else {
    truncateFile(file, info.tailStart)
  }
  fsyncDir(path.dirname(file))
  const event = repairEventFromPending(marker, reason)
  appendLedgerRecordLocked(file, event, { ...(mode ?? {}) })
  removeLedgerRepairPending(file)
  return {
    repaired: true,
    state: info.state,
    file,
    action,
    tailBytes: info.tailBytes,
    tailStart: info.tailStart,
    parseable: info.parseable,
    sha256: info.sha256,
    archivedFile,
    event,
  }
}


/* ------------------------------------------------------- hash-chained append */

export const LEDGER_HASH_SCHEME = 'nebis-ledger/v1'
export const LEDGER_GENESIS_HASH = '0'.repeat(64)
const MAX_REPORTED_CHAIN_ISSUES = 20

export function stableJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`
  const obj = value as Record<string, unknown>
  return `{${Object.keys(obj)
    .sort()
    .filter((key) => obj[key] !== undefined)
    .map((key) => `${JSON.stringify(key)}:${stableJson(obj[key])}`)
    .join(',')}}`
}

export function ledgerRecordHash(record: LedgerRecordInput): string {
  const { hash: _hash, ...body } = record
  return sha256Bytes(Buffer.from(`${LEDGER_HASH_SCHEME}\n${stableJson(body)}`, 'utf8'))
}

function newEventId(seq: number): string {
  return `evt-${String(seq).padStart(6, '0')}-${crypto.randomBytes(6).toString('hex')}`
}

function chainedRecord(
  record: LedgerRecordInput,
  { seq, prevHash, now = Date.now() }: { seq: number; prevHash: string; now?: number },
): ChainedLedgerRecord {
  const base: LedgerRecordInput = { ...record }
  delete base.hash
  delete base.seq
  delete base.prevHash
  const ts = typeof base.ts === 'string' && base.ts !== '' ? base.ts : new Date(now).toISOString()
  const eventId = typeof base.eventId === 'string' && base.eventId !== '' ? base.eventId : newEventId(seq)
  const recordWithChain = {
    ...base,
    ts,
    seq,
    eventId,
    prevHash,
  }
  return { ...recordWithChain, hash: ledgerRecordHash(recordWithChain) }
}

function appendTextSync(file: string, text: string, { mode }: { mode?: FileModeOption | number } = {}): void {
  ensureDir(path.dirname(file))
  const fd = fs.openSync(file, 'a')
  try {
    fs.writeSync(fd, text)
    fs.fsyncSync(fd)
  } finally {
    fs.closeSync(fd)
  }
  const fileMode = typeof mode === 'number' ? mode : mode?.mode
  if (fileMode !== undefined) fs.chmodSync(file, fileMode)
}

/**
 * Append one record with chain fields: seq, eventId, prevHash and hash.
 *
 * Existing unchained ledgers are never rewritten. The first chained append
 * writes a `ledger:anchor` record holding the exact legacy byte length and
 * SHA-256, so later edits to the old prefix are detectable too. Callers that
 * need idempotent event ids pass `eventId` in the record; it is preserved.
 */
export function appendLedgerRecord(
  file: string,
  record: LedgerRecordInput,
  { mode, now = Date.now() }: { mode?: FileModeOption | number; now?: number } = {},
): ChainedLedgerRecord {
  // Serialize chain-head read + append independently of the store `.lock`:
  // some writes (hooks, replay/run helpers, tests) append without taking the
  // store lock, and two readers of the same head would publish conflicting
  // `seq`/`prevHash` values. The lock lives under `.tx/` which is already
  // machine-local and ignored by git.
  const lockPath = path.join(path.dirname(file), '.tx', 'ledger-append.lock')
  try {
    return withFileLock(lockPath, () => appendLedgerRecordLocked(file, record, { mode, now }), { timeoutMs: 2000 })
  } catch (err: unknown) {
    if (err instanceof LedgerWriteError) throw err
    const message = errorMessage(err)
    const code = errnoCode(err)
    if (
      /lock (?:timeout|already held)/i.test(message) ||
      (code && ['EACCES', 'EPERM'].includes(code) && message.includes('ledger-append.lock'))
    ) {
      throw new LedgerWriteError('ERR_LEDGER_LOCK', `ledger append lock failed: ${message}`, { cause: err })
    }
    throw new LedgerWriteError('ERR_LEDGER_IO', `ledger write failed (${code ?? 'IO'}): ${message}`, { cause: err })
  }
}

/**
 * Check the existing chained history before appending.
 *
 * A torn tail is refused earlier by `assertJsonlComplete`. This catches the
 * remaining damage — a mid-chain hash edit, reordered rows, a broken prevHash,
 * duplicate event ids — so a damaged ledger never grows a valid-looking suffix.
 * The walk runs over records already parsed by the caller, so it does not read
 * or parse the file twice. Legacy (unchained) ledgers are allowed: the next
 * append writes the anchor that pins their bytes.
 */
function chainIssueForParsed(file: string, parsed: readonly LedgerRecordInput[]): string | null {
  const firstChained = parsed.findIndex(
    (record) => Boolean(record && typeof record.hash === 'string' && typeof record.seq === 'number' && typeof record.prevHash === 'string'),
  )
  if (firstChained === -1) return null
  if (firstChained > 0) {
    // The legacy prefix has to be reconstructed from raw bytes for the anchor
    // digest; this path only occurs once, on the first chained append.
    const report = verifyLedgerIntegrity(file)
    if (report.ok) return null
    return report.issues.map((item) => `${item.code}@${item.line ?? '?'}: ${item.detail}`).join('; ')
  }
  let expectedSeq = 1
  let expectedPrev = LEDGER_GENESIS_HASH
  const seen = new Map<string, number>()
  for (let index = firstChained; index < parsed.length; index += 1) {
    const issue = chainedRowIssue(parsed[index], index + 1, expectedSeq, expectedPrev, seen)
    if (issue) return issue
    const record = parsed[index] as ChainedLedgerRecord
    expectedSeq = record.seq + 1
    expectedPrev = record.hash
  }
  return null
}

function chainedRowIssue(
  record: LedgerRecordInput | undefined,
  line: number,
  expectedSeq: number,
  expectedPrev: string,
  seen: Map<string, number>,
): string | null {
  if (!record || typeof record !== 'object' || Array.isArray(record)) {
    return `ledger-record-invalid@${line}: chained record is not an object`
  }
  if (typeof record.hash !== 'string' || typeof record.seq !== 'number' || typeof record.prevHash !== 'string') {
    return `ledger-record-unchained@${line}: record after chained history is missing seq/prevHash/hash`
  }
  if (record.seq !== expectedSeq) {
    return `ledger-seq-mismatch@${line}: expected seq ${expectedSeq}, found ${record.seq}`
  }
  if (record.prevHash !== expectedPrev) {
    return `ledger-prev-hash-mismatch@${line}: prevHash does not match the previous record hash`
  }
  if (typeof record.eventId !== 'string' || record.eventId === '') {
    return `ledger-event-id-missing@${line}: chained record has no eventId`
  }
  if (seen.has(record.eventId)) {
    return `ledger-event-id-duplicate@${line}: eventId also appears at line ${seen.get(record.eventId)}`
  }
  seen.set(record.eventId, line)
  const actual = ledgerRecordHash(record)
  if (actual !== record.hash) {
    return `ledger-hash-mismatch@${line}: record hash ${record.hash.slice(0, 12)} does not match content ${actual.slice(0, 12)}`
  }
  return null
}

/* ------------------------------------------------------- chain verify cache */

interface LedgerChainCache {
  version: number
  fileSize: number
  prefixHash: string
  headSeq: number
  headHash: string
  records: number
}

const LEDGER_CHAIN_CACHE_VERSION = 1

function ledgerChainCachePath(file: string): string {
  return path.join(path.dirname(file), '.tx', 'ledger-chain-cache.json')
}

function readLedgerChainCache(file: string): LedgerChainCache | null {
  const cachePath = ledgerChainCachePath(file)
  if (!exists(cachePath)) return null
  try {
    const parsed = JSON.parse(fs.readFileSync(cachePath, 'utf8')) as Partial<LedgerChainCache>
    if (
      parsed.version !== LEDGER_CHAIN_CACHE_VERSION ||
      typeof parsed.fileSize !== 'number' || !Number.isInteger(parsed.fileSize) || parsed.fileSize < 0 ||
      typeof parsed.prefixHash !== 'string' ||
      typeof parsed.headSeq !== 'number' || !Number.isInteger(parsed.headSeq) || parsed.headSeq < 0 ||
      typeof parsed.headHash !== 'string' ||
      typeof parsed.records !== 'number' || !Number.isInteger(parsed.records) || parsed.records < 0
    ) {
      return null
    }
    return parsed as LedgerChainCache
  } catch {
    return null
  }
}

function writeLedgerChainCache(file: string, cache: LedgerChainCache): void {
  try {
    const cachePath = ledgerChainCachePath(file)
    const dir = path.dirname(cachePath)
    ensureDir(dir)
    const tmp = `${cachePath}.tmp-${process.pid}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`
    const fd = fs.openSync(tmp, 'w')
    try {
      fs.writeSync(fd, JSON.stringify(cache) + '\n')
      fs.fsyncSync(fd)
    } finally {
      fs.closeSync(fd)
    }
    fs.renameSync(tmp, cachePath)
    fsyncDir(dir)
  } catch {
    // The cache is an optimisation only: if it cannot be written, the next
    // append falls back to the full chain verifier. It must never fail an
    // append whose ledger row already landed.
  }
}

function cacheCoversPrefix(cache: LedgerChainCache | null, previousBytes: Buffer): cache is LedgerChainCache {
  // The cache always covers the whole file it was written for. A partial
  // prefix would leave newly appended rows outside the eventId-uniqueness
  // check; requiring the full-file digest keeps the fast path equivalent to
  // the full verifier (any change to any byte falls back to a full verify).
  if (!cache || cache.fileSize !== previousBytes.length) return false
  if (previousBytes.length === 0) return cache.headSeq === 0 && cache.headHash === LEDGER_GENESIS_HASH && cache.records === 0
  return sha256Bytes(previousBytes) === cache.prefixHash
}

/** Locate a record by eventId in an already-validated byte prefix without parsing every line. */
function findEventIdRow(bytes: Buffer, eventId: string): LedgerRecordInput | null {
  const needle = Buffer.from(`"eventId":${JSON.stringify(eventId)}`, 'utf8')
  let offset = 0
  while (offset < bytes.length) {
    const index = bytes.indexOf(needle, offset)
    if (index === -1) return null
    const start = bytes.lastIndexOf(10, index) + 1
    let end = bytes.indexOf(10, index)
    if (end === -1) end = bytes.length
    try {
      const parsed = JSON.parse(bytes.subarray(start, end).toString('utf8')) as LedgerRecordInput
      if (parsed && parsed.eventId === eventId) return parsed
    } catch {
      /* ignore non-matching or malformed line */
    }
    offset = end + 1
  }
  return null
}

function appendLedgerRecordLocked(
  file: string,
  record: LedgerRecordInput,
  { mode, now = Date.now() }: { mode?: FileModeOption | number; now?: number } = {},
): ChainedLedgerRecord {
  assertJsonlComplete(file)
  const previousBytes = exists(file) ? fs.readFileSync(file) : Buffer.alloc(0)
  const cache = readLedgerChainCache(file)
  const cacheUsable = cacheCoversPrefix(cache, previousBytes)
  let last: LedgerRecordInput | undefined
  let parsedCount = 0
  if (cacheUsable && cache) {
    // Fast path: the full-file digest matches the cache written after a prior
    // validated append. The whole file is covered, so eventId uniqueness and
    // chain continuity are already established; any byte change falls back to
    // the full verifier below.
    if (typeof record.eventId === 'string' && record.eventId !== '') {
      const existing = findEventIdRow(previousBytes, record.eventId)
      if (existing) return existing as ChainedLedgerRecord
    }
    parsedCount = cache.records
    last = cache.headSeq > 0 ? { seq: cache.headSeq, hash: cache.headHash, prevHash: cache.headHash } : undefined
  } else {
    const lines = previousBytes.toString('utf8').split('\n').filter((line) => line.trim() !== '')
    const parsed: LedgerRecordInput[] = lines.map((line, index) => {
      try {
        return JSON.parse(line) as LedgerRecordInput
      } catch (err: unknown) {
        throw new LedgerWriteError(
          'ERR_LEDGER_CORRUPT',
          `corrupt JSONL in ${file} at line ${index + 1}: ${errorMessage(err)}`,
          { cause: err },
        )
      }
    })
    const chainIssue = chainIssueForParsed(file, parsed)
    if (chainIssue) {
      throw new LedgerWriteError(
        'ERR_LEDGER_CHAIN',
        `ledger hash chain does not verify (${chainIssue}); refusing to append. ` +
          'Keep ledger.jsonl for audit and see docs/guides/recovery.zh-CN.md#ledger-chain',
      )
    }
    // A caller-supplied eventId is an idempotency key: a retry after a crash that
    // already landed the row must not append a duplicate event id.
    if (typeof record.eventId === 'string' && record.eventId !== '') {
      const existing = parsed.find((row) => row && row.eventId === record.eventId)
      if (existing) return existing as ChainedLedgerRecord
    }
    parsedCount = parsed.length
    last = parsed.at(-1)
  }
  let prefix = ''
  let seq = 1
  let prevHash = LEDGER_GENESIS_HASH
  if (parsedCount > 0 && typeof last?.hash === 'string' && typeof last?.seq === 'number') {
    seq = last.seq + 1
    prevHash = last.hash
  } else if (parsedCount > 0 && !cacheUsable) {
    const anchor = chainedRecord(
      {
        ts: nowIso(),
        scope: record?.scope,
        event: 'ledger:anchor',
        legacyRecords: parsedCount,
        legacyBytes: previousBytes.length,
        legacyHash: sha256Bytes(previousBytes),
      },
      { seq: 1, prevHash: LEDGER_GENESIS_HASH, now },
    )
    prefix = `${JSON.stringify(anchor)}\n`
    seq = 2
    prevHash = anchor.hash
  }
  const next = chainedRecord(record, { seq, prevHash, now })
  const appendText = `${prefix}${JSON.stringify(next)}\n`
  appendTextSync(file, appendText, { mode })
  // Maintain the whole-file cache. The new row was computed by this function
  // and its eventId was checked against the whole previous file, so the new
  // bytes are valid by construction; the cache write is best-effort (a failure
  // simply makes the next append take the full-verification path).
  const appendedBytes = Buffer.from(appendText, 'utf8')
  const totalRecords = parsedCount + (prefix ? 1 : 0) + 1
  const newBytes = Buffer.concat([previousBytes, appendedBytes])
  writeLedgerChainCache(file, {
    version: LEDGER_CHAIN_CACHE_VERSION,
    fileSize: newBytes.length,
    prefixHash: sha256Bytes(newBytes),
    headSeq: next.seq,
    headHash: next.hash,
    records: totalRecords,
  })
  return next
}

/**
 * Verify the ledger tail, legacy anchor, sequence and hash chain.
 *
 * A ledger written by an older kernel is reported as `mode: "legacy"` with a
 * warning (it has no chain yet); the first chained append anchors its bytes.
 * Any edit after that — changed field, deleted line, reordered rows, duplicated
 * event id, broken prevHash — makes `ok` false.
 */
export function verifyLedgerIntegrity(file: string): LedgerIntegrityReport {
  const base: LedgerIntegrityReport = {
    file,
    ok: true,
    mode: 'absent',
    records: 0,
    chainedRecords: 0,
    anchoredLegacy: 0,
    headHash: null,
    warnings: [],
    issues: [],
  }
  if (!exists(file)) return base
  const tail = inspectJsonlTail(file)
  if (tail.state === JSONL_TAIL_STATES.TORN) {
    base.issues.push({
      code: 'ledger-torn-tail',
      line: null,
      detail: `${tail.tailBytes} trailing byte(s) at offset ${tail.tailStart} are not a complete line`,
    })
  }
  const bytes = fs.readFileSync(file)
  const text = bytes.toString('utf8')
  const rawLines = text.split('\n')
  if (text.endsWith('\n')) rawLines.pop()
  const rows: Array<{ line: number; raw: string; record: LedgerRecordInput | null }> = []
  for (let index = 0; index < rawLines.length; index += 1) {
    const line = rawLines[index]
    if (line.trim() === '') continue
    try {
      rows.push({ line: index + 1, raw: line, record: JSON.parse(line) as LedgerRecordInput })
    } catch (err: unknown) {
      base.issues.push({
        code: 'ledger-invalid-json',
        line: index + 1,
        detail: errorMessage(err),
      })
      rows.push({ line: index + 1, raw: line, record: null })
    }
  }
  base.records = rows.length
  if (base.issues.length > 0) {
    base.mode = rows.length > 0 ? 'damaged' : 'empty'
    base.ok = false
    if (base.issues.length > MAX_REPORTED_CHAIN_ISSUES) base.issues.length = MAX_REPORTED_CHAIN_ISSUES
    return base
  }
  const firstChained = rows.findIndex(({ record }) => Boolean(record && typeof record.hash === 'string' && typeof record.seq === 'number' && typeof record.prevHash === 'string'))
  if (firstChained === -1) {
    base.mode = rows.length === 0 ? 'empty' : 'legacy'
    if (rows.length > 0) base.warnings.push({ code: 'ledger-not-chained', detail: 'ledger predates hash chaining; the next append will anchor its bytes' })
    return base
  }
  base.mode = 'chained'
  const issues: LedgerIntegrityIssue[] = []
  const pushIssue = (code: string, line: number | null, detail: string) => {
    if (issues.length < MAX_REPORTED_CHAIN_ISSUES) issues.push({ code, line, detail })
  }
  const start = firstChained
  if (firstChained > 0) {
    const anchor = rows[firstChained].record
    const prefixLineCount = rows[firstChained].line - 1
    const prefixText = prefixLineCount > 0 ? `${rawLines.slice(0, prefixLineCount).join('\n')}\n` : ''
    const prefixBytes = Buffer.from(prefixText, 'utf8')
    if (!anchor || anchor.event !== 'ledger:anchor') {
      pushIssue('ledger-missing-anchor', rows[firstChained].line, 'chained records start after legacy rows without a ledger:anchor')
    } else {
      if (anchor.legacyRecords !== firstChained) {
        pushIssue('ledger-anchor-mismatch', rows[firstChained].line, `anchor says ${anchor.legacyRecords} legacy records, found ${firstChained}`)
      }
      if (anchor.legacyBytes !== prefixBytes.length || anchor.legacyHash !== sha256Bytes(prefixBytes)) {
        pushIssue('ledger-legacy-tampered', rows[firstChained].line, 'legacy ledger prefix does not match the anchor digest')
      }
    }
    base.anchoredLegacy = firstChained
  } else if (rows[0].record?.event === 'ledger:anchor' && rows[0].record.legacyRecords !== 0) {
    pushIssue('ledger-anchor-mismatch', rows[0].line, 'anchor expects legacy records but the ledger starts with the anchor')
  }
  let expectedSeq = 1
  let expectedPrev = LEDGER_GENESIS_HASH
  const eventIds = new Map<string, number>()
  for (let index = start; index < rows.length; index += 1) {
    const { line, record } = rows[index]
    if (!record || typeof record !== 'object' || Array.isArray(record)) {
      pushIssue('ledger-record-invalid', line, 'chained record is not an object')
      continue
    }
    if (typeof record.hash !== 'string' || typeof record.seq !== 'number' || typeof record.prevHash !== 'string') {
      pushIssue('ledger-record-unchained', line, 'record after chained history is missing seq/prevHash/hash')
      continue
    }
    if (record.seq !== expectedSeq) {
      pushIssue('ledger-seq-mismatch', line, `expected seq ${expectedSeq}, found ${record.seq}`)
    }
    if (record.prevHash !== expectedPrev) {
      pushIssue('ledger-prev-hash-mismatch', line, `prevHash does not match the previous record hash`)
    }
    if (typeof record.eventId !== 'string' || record.eventId === '') {
      pushIssue('ledger-event-id-missing', line, 'chained record has no eventId')
    } else if (eventIds.has(record.eventId)) {
      pushIssue('ledger-event-id-duplicate', line, `eventId also appears at line ${eventIds.get(record.eventId)}`)
    } else {
      eventIds.set(record.eventId, line)
    }
    const actual = ledgerRecordHash(record)
    if (actual !== record.hash) {
      pushIssue('ledger-hash-mismatch', line, `record hash ${record.hash.slice(0, 12)} does not match content ${actual.slice(0, 12)}`)
    }
    expectedSeq = record.seq + 1
    expectedPrev = record.hash
  }
  base.chainedRecords = rows.length - start
  const lastRow = rows.at(-1)
  base.headHash = typeof lastRow?.record?.hash === 'string' ? lastRow.record.hash : null
  if (issues.length > 0) {
    base.ok = false
    base.issues = issues
  }
  return base
}

