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
import { ValidationError } from './validate.js'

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
    throw new ValidationError(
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

/**
 * Repair a torn ledger tail explicitly.
 *
 * A parseable final line is kept and terminated (it was complete JSON that
 * merely lost its newline). An unparseable tail is preserved byte-for-byte in
 * the quarantine directory, removed from the ledger, and the repair itself is
 * written to the ledger so the audit trail records what was lost and where the
 * bytes went.
 */
export function repairLedgerTail(file: string, { scope, mode, reason = 'manual-repair', archiveDir }: RepairLedgerTailOptions = {}) {
  const info = inspectJsonlTail(file)
  if (info.state !== JSONL_TAIL_STATES.TORN) {
    return Object.assign({ repaired: false, state: info.state, file }, info)
  }
  let action: 'terminated' | 'truncated'
  let archivedFile: string | null = null
  if (info.parseable) {
    appendNewline(file)
    action = 'terminated'
  } else {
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
    fs.writeFileSync(archived, tail, { flag: 'wx', ...(mode ?? {}) })
    truncateFile(file, info.tailStart)
    archivedFile = path.relative(path.dirname(file), archived)
    action = 'truncated'
  }
  const event: LedgerRecordInput = {
    ts: nowIso(),
    ...(scope ? { scope } : {}),
    event: 'ledger:tail-repaired',
    action,
    tailBytes: info.tailBytes,
    tailStart: info.tailStart,
    parseable: info.parseable,
    sha256: info.sha256,
    ...(archivedFile ? { archivedFile } : {}),
    reason,
  }
  appendLedgerRecord(file, event, { ...(mode ?? {}) })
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

function stableJson(value: unknown): string {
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
  return withFileLock(lockPath, () => appendLedgerRecordLocked(file, record, { mode, now }), { timeoutMs: 2000 })
}

function appendLedgerRecordLocked(
  file: string,
  record: LedgerRecordInput,
  { mode, now = Date.now() }: { mode?: FileModeOption | number; now?: number } = {},
): ChainedLedgerRecord {
  assertJsonlComplete(file)
  const previousBytes = exists(file) ? fs.readFileSync(file) : Buffer.alloc(0)
  const lines = previousBytes.toString('utf8').split('\n').filter((line) => line.trim() !== '')
  const parsed: LedgerRecordInput[] = lines.map((line, index) => {
    try {
      return JSON.parse(line) as LedgerRecordInput
    } catch (err: unknown) {
      throw new Error(`corrupt JSONL in ${file} at line ${index + 1}: ${errorMessage(err)}`)
    }
  })
  const last = parsed.at(-1)
  let prefix = ''
  let seq = 1
  let prevHash = LEDGER_GENESIS_HASH
  if (parsed.length > 0 && typeof last?.hash === 'string' && typeof last?.seq === 'number' && typeof last?.prevHash === 'string') {
    seq = last.seq + 1
    prevHash = last.hash
  } else if (parsed.length > 0) {
    const anchor = chainedRecord(
      {
        ts: nowIso(),
        scope: record?.scope,
        event: 'ledger:anchor',
        legacyRecords: parsed.length,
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
  appendTextSync(file, `${prefix}${JSON.stringify(next)}\n`, { mode })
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

/* ----------------------------------------------------- ledger checkpoints */

export const LEDGER_CHECKPOINT_FORMAT = 'nebis-ledger-checkpoint/v1'
export const LEDGER_CHECKPOINT_SCHEMA = 1

function checkpointSigningPayload(checkpoint: Partial<LedgerCheckpoint>): string {
  const canonical = {
    format: checkpoint.format,
    schema: checkpoint.schema,
    scope: checkpoint.scope ?? null,
    mode: checkpoint.mode ?? null,
    seq: checkpoint.seq ?? null,
    eventId: checkpoint.eventId ?? null,
    headHash: checkpoint.headHash ?? null,
    recordCount: checkpoint.recordCount ?? 0,
    createdAt: checkpoint.createdAt ?? null,
    keyId: checkpoint.keyId ?? null,
  }
  return `${LEDGER_CHECKPOINT_FORMAT}\n${stableJson(canonical)}`
}

/**
 * Create a verifiable checkpoint summarizing the current ledger head.
 *
 * A local hash chain alone cannot detect a full-chain rewrite by a local actor
 * with full write access; exporting and externally anchoring a signed
 * checkpoint makes full-chain rewrites and truncations detectable.
 */
export function createLedgerCheckpoint(
  file: string,
  { scope = 'project', createdAt = nowIso(), keyId = null }: { scope?: string; createdAt?: string; keyId?: string | null } = {},
): LedgerCheckpoint {
  const verified = verifyLedgerIntegrity(file)
  if (!verified.ok) {
    throw new Error(`cannot create checkpoint for damaged ledger: ${verified.issues.map((i) => i.code).join(', ')}`)
  }
  let headSeq = 0
  let headEventId: string | null = null
  if (exists(file) && verified.records > 0) {
    const lines = fs.readFileSync(file, 'utf8').split('\n').filter((line) => line.trim() !== '')
    const last = lines.length > 0 ? (JSON.parse(lines.at(-1)!) as LedgerRecordInput) : null
    if (typeof last?.seq === 'number') headSeq = last.seq
    if (typeof last?.eventId === 'string') headEventId = last.eventId
  }
  return {
    format: LEDGER_CHECKPOINT_FORMAT,
    schema: LEDGER_CHECKPOINT_SCHEMA,
    scope,
    mode: verified.mode,
    seq: headSeq,
    eventId: headEventId,
    headHash: verified.headHash,
    recordCount: verified.records,
    createdAt,
    keyId: keyId ?? null,
    signature: null,
  }
}

/**
 * Sign a ledger checkpoint using an Ed25519 private key (PEM or KeyObject).
 */
export function signLedgerCheckpoint(
  checkpoint: LedgerCheckpoint,
  privateKey: crypto.KeyLike,
  { keyId = checkpoint?.keyId ?? null }: { keyId?: string | null } = {},
): LedgerCheckpoint & { algorithm: 'ed25519'; signature: string } {
  if (!checkpoint || typeof checkpoint !== 'object') {
    throw new TypeError('checkpoint must be an object')
  }
  const unsigned: LedgerCheckpoint = { ...checkpoint, keyId: keyId ?? null, signature: null }
  const payload = checkpointSigningPayload(unsigned)
  const signature = crypto.sign(null, Buffer.from(payload, 'utf8'), privateKey).toString('base64')
  return {
    ...unsigned,
    algorithm: 'ed25519',
    signature,
  }
}

/**
 * Verify a ledger checkpoint's schema, optional Ed25519 signature, and
 * optional consistency against a local ledger file.
 *
 * When `file` is supplied, verifies that the ledger is intact AND contains
 * the checkpointed `(seq, headHash, eventId)` record without truncation or
 * chain rewrite.
 */
export function verifyLedgerCheckpoint(
  checkpoint: unknown,
  {
    publicKeys = null,
    file = null,
  }: {
    publicKeys?: string | crypto.KeyObject | Record<string, string | crypto.KeyObject> | null
    file?: string | null
  } = {},
) {
  if (!checkpoint || typeof checkpoint !== 'object' || Array.isArray(checkpoint)) {
    return { ok: false, reason: 'checkpoint-invalid', detail: 'checkpoint must be a JSON object' }
  }
  const cp = checkpoint as Partial<LedgerCheckpoint>
  if (cp.format !== LEDGER_CHECKPOINT_FORMAT || cp.schema !== LEDGER_CHECKPOINT_SCHEMA) {
    return { ok: false, reason: 'checkpoint-format-unsupported', detail: `unsupported checkpoint format/schema` }
  }
  if (typeof cp.seq !== 'number' || !Number.isInteger(cp.seq) || cp.seq < 0) {
    return { ok: false, reason: 'checkpoint-invalid', detail: 'checkpoint seq must be a non-negative integer' }
  }
  if (cp.seq > 0 && (typeof cp.headHash !== 'string' || !/^[0-9a-f]{64}$/.test(cp.headHash))) {
    return { ok: false, reason: 'checkpoint-invalid', detail: 'checkpoint headHash must be a 64-char hex sha256' }
  }

  let signatureVerified = false
  if (publicKeys !== null) {
    if (typeof cp.signature !== 'string' || cp.signature.trim() === '') {
      return { ok: false, reason: 'checkpoint-unsigned', detail: 'checkpoint has no signature' }
    }
    let key: string | crypto.KeyObject | null = null
    if (typeof publicKeys === 'string' || publicKeys instanceof crypto.KeyObject) {
      key = publicKeys
    } else if (publicKeys && typeof publicKeys === 'object') {
      if (typeof cp.keyId !== 'string' || !Object.hasOwn(publicKeys, cp.keyId)) {
        return {
          ok: false,
          reason: 'checkpoint-untrusted-key',
          detail: `keyId ${JSON.stringify(cp.keyId)} is not in trusted publicKeys`,
        }
      }
      key = publicKeys[cp.keyId]
    }
    if (!key) {
      return { ok: false, reason: 'checkpoint-untrusted-key', detail: 'no matching public key found' }
    }
    const payload = checkpointSigningPayload(cp)
    let validSig = false
    try {
      validSig = crypto.verify(null, Buffer.from(payload, 'utf8'), key, Buffer.from(cp.signature, 'base64'))
    } catch {
      validSig = false
    }
    if (!validSig) {
      return { ok: false, reason: 'checkpoint-signature-invalid', detail: 'Ed25519 signature verification failed' }
    }
    signatureVerified = true
  }

  if (file !== null) {
    const ledgerCheck = verifyLedgerIntegrity(file)
    if (!ledgerCheck.ok) {
      return {
        ok: false,
        reason: 'checkpoint-ledger-damaged',
        detail: `ledger integrity failed: ${ledgerCheck.issues.map((i) => i.code).join(', ')}`,
        signatureVerified,
      }
    }
    if (cp.seq === 0) {
      return { ok: true, reason: null, detail: null, signatureVerified, ledgerRecords: ledgerCheck.records }
    }
    if (!exists(file)) {
      return { ok: false, reason: 'checkpoint-ledger-truncated', detail: 'ledger file is absent', signatureVerified }
    }
    const lines = fs.readFileSync(file, 'utf8').split('\n').filter((line) => line.trim() !== '')
    const parsed = lines.map((line) => JSON.parse(line) as LedgerRecordInput)
    const match = parsed.find((row) => row && row.seq === cp.seq)
    if (!match) {
      return {
        ok: false,
        reason: 'checkpoint-ledger-truncated',
        detail: `ledger does not contain seq ${cp.seq} (possible truncation or reset)`,
        signatureVerified,
      }
    }
    if (match.hash !== cp.headHash || (cp.eventId && match.eventId !== cp.eventId)) {
      return {
        ok: false,
        reason: 'checkpoint-chain-diverged',
        detail: `ledger at seq ${cp.seq} has hash ${String(match.hash ?? '').slice(0, 12)}, expected ${String(cp.headHash ?? '').slice(0, 12)} (possible full-chain rewrite)`,
        signatureVerified,
      }
    }
    return { ok: true, reason: null, detail: null, signatureVerified, ledgerRecords: ledgerCheck.records }
  }

  return { ok: true, reason: null, detail: null, signatureVerified }
}

/* ----------------------------------------------------- ledger reconciliation */

const GENERATED_SKILLS = new Set(['nebis-memory', 'nebis-index'])

/**
 * Reconcile durable store state (merged/rolled-back proposals, active memory
 * entries, and live skills) against `ledger.jsonl`.
 *
 * Pure with respect to store layout: callers supply the parsed store objects
 * so this module remains a leaf with no import cycle into `store.mjs`.
 */
export function reconcileLedgerWithStore({
  ledgerFile,
  mergedProposals = [],
  rolledBackProposals = [],
  memoryEntries = [],
  skills = [],
}: ReconcileLedgerInput = {}) {
  const mismatches: ReconcileMismatch[] = []
  const ledgerRows: LedgerRecordInput[] = []
  if (ledgerFile && exists(ledgerFile)) {
    const text = fs.readFileSync(ledgerFile, 'utf8')
    for (const line of text.split('\n')) {
      if (line.trim() === '') continue
      try {
        ledgerRows.push(JSON.parse(line) as LedgerRecordInput)
      } catch {
        /* JSON parse errors are already reported by verifyLedgerIntegrity */
      }
    }
  }

  const mergedEvents = new Set<string>()
  const rolledBackEvents = new Set<string>()
  const memoryEvents = new Set<string>()
  const skillEvents = new Set<string>()
  for (const row of ledgerRows) {
    if (!row || typeof row !== 'object') continue
    if (row.event === 'proposal:merged' && typeof row.id === 'string') mergedEvents.add(row.id)
    if (row.event === 'proposal:rolled_back' && typeof row.id === 'string') rolledBackEvents.add(row.id)
    if (
      (row.event === 'memory:add' || row.event === 'memory:amend' || row.event === 'memory:promote') &&
      typeof row.id === 'string'
    ) {
      memoryEvents.add(row.id)
    }
    if (row.event === 'skill:write' && typeof row.skill === 'string') skillEvents.add(row.skill)
  }

  const knownProposalIds = new Set<string>()
  for (const proposal of mergedProposals) {
    if (!proposal?.id) continue
    knownProposalIds.add(proposal.id)
    if (!mergedEvents.has(proposal.id)) {
      mismatches.push({
        code: 'missing-merged-event',
        id: proposal.id,
        detail: `merged proposal ${proposal.id} has no proposal:merged record in ledger.jsonl`,
      })
    }
  }
  for (const proposal of rolledBackProposals) {
    if (!proposal?.id) continue
    knownProposalIds.add(proposal.id)
    if (!rolledBackEvents.has(proposal.id)) {
      mismatches.push({
        code: 'missing-rollback-event',
        id: proposal.id,
        detail: `rolled-back proposal ${proposal.id} has no proposal:rolled_back record in ledger.jsonl`,
      })
    }
  }
  for (const id of mergedEvents) {
    if (!knownProposalIds.has(id)) {
      mismatches.push({
        code: 'orphan-ledger-merge',
        id,
        detail: `ledger records proposal:merged for ${id}, but proposal is absent from merged/ and rolled_back/`,
      })
    }
  }
  for (const entry of memoryEntries) {
    if (!entry || entry.status !== 'merged' || typeof entry.id !== 'string') continue
    const backedByProposal = typeof entry.proposal === 'string' && mergedEvents.has(entry.proposal)
    if (!memoryEvents.has(entry.id) && !backedByProposal) {
      mismatches.push({
        code: 'unrecorded-memory-entry',
        id: entry.id,
        detail: `merged memory entry ${entry.id} has no corresponding memory/proposal event in ledger.jsonl`,
      })
    }
  }
  for (const skillName of skills) {
    if (typeof skillName !== 'string' || GENERATED_SKILLS.has(skillName)) continue
    if (!skillEvents.has(skillName)) {
      mismatches.push({
        code: 'unrecorded-skill',
        id: skillName,
        detail: `live skill ${skillName} has no skill:write record in ledger.jsonl`,
      })
    }
  }

  return {
    ok: mismatches.length === 0,
    checked: {
      ledgerRecords: ledgerRows.length,
      mergedProposals: mergedProposals.length,
      rolledBackProposals: rolledBackProposals.length,
      memoryEntries: memoryEntries.length,
      skills: skills.filter((s) => !GENERATED_SKILLS.has(s)).length,
    },
    mismatches,
  }
}
