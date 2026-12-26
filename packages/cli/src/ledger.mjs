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

import { ensureDir, exists, nowIso, sha256Bytes, withFileLock } from './util.mjs'
import { ValidationError } from './validate.mjs'

export const JSONL_TAIL_STATES = Object.freeze({
  ABSENT: 'ABSENT',
  COMPLETE: 'COMPLETE',
  TORN: 'TORN',
})

const TAIL_SCAN_CHUNK = 64 * 1024

function lastNewlineOffset(fd, size) {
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
export function inspectJsonlTail(file) {
  const base = { file, size: 0, tailStart: 0, tailBytes: 0, parseable: false, sha256: null }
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
export function assertJsonlComplete(file, label = 'ledger.jsonl') {
  const info = inspectJsonlTail(file)
  if (info.state === JSONL_TAIL_STATES.TORN) {
    throw new ValidationError(
      `incomplete ${label} final line (${info.tailBytes} byte(s) at offset ${info.tailStart}); ` +
        'writing would fuse records. Inspect it, then run `nebis doctor --repair-ledger --write`',
    )
  }
  return info
}

function truncateFile(file, size) {
  const fd = fs.openSync(file, 'r+')
  try {
    fs.ftruncateSync(fd, size)
    fs.fsyncSync(fd)
  } finally {
    fs.closeSync(fd)
  }
}

function appendNewline(file) {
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
export function repairLedgerTail(file, { scope, mode, reason = 'manual-repair', archiveDir } = {}) {
  const info = inspectJsonlTail(file)
  if (info.state !== JSONL_TAIL_STATES.TORN) {
    return { repaired: false, state: info.state, file, ...info }
  }
  let action
  let archivedFile = null
  if (info.parseable) {
    appendNewline(file)
    action = 'terminated'
  } else {
    const dir = archiveDir ?? path.join(path.dirname(file), '.ledger-quarantine')
    ensureDir(dir)
    const stamp = `${Date.now().toString(36)}-${process.pid}-${Math.random().toString(36).slice(2, 6)}`
    const archived = path.join(dir, `ledger-tail-${stamp}.jsonl`)
    const fd = fs.openSync(file, 'r')
    let tail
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
  const event = {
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

function stableJson(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`
  return `{${Object.keys(value)
    .sort()
    .filter((key) => value[key] !== undefined)
    .map((key) => `${JSON.stringify(key)}:${stableJson(value[key])}`)
    .join(',')}}`
}

export function ledgerRecordHash(record) {
  const { hash: _hash, ...body } = record
  return sha256Bytes(Buffer.from(`${LEDGER_HASH_SCHEME}\n${stableJson(body)}`, 'utf8'))
}

function newEventId(seq) {
  return `evt-${String(seq).padStart(6, '0')}-${crypto.randomBytes(6).toString('hex')}`
}

function chainedRecord(record, { seq, prevHash, now = Date.now() } = {}) {
  const base = { ...record }
  delete base.hash
  delete base.seq
  delete base.prevHash
  if (typeof base.ts !== 'string' || base.ts === '') base.ts = new Date(now).toISOString()
  if (typeof base.eventId !== 'string' || base.eventId === '') base.eventId = newEventId(seq)
  const recordWithChain = {
    ...base,
    seq,
    eventId: base.eventId,
    prevHash,
  }
  return { ...recordWithChain, hash: ledgerRecordHash(recordWithChain) }
}

function appendTextSync(file, text, { mode } = {}) {
  ensureDir(path.dirname(file))
  const fd = fs.openSync(file, 'a')
  try {
    fs.writeSync(fd, text)
    fs.fsyncSync(fd)
  } finally {
    fs.closeSync(fd)
  }
  if (mode?.mode !== undefined) fs.chmodSync(file, mode.mode)
}

/**
 * Append one record with chain fields: seq, eventId, prevHash and hash.
 *
 * Existing unchained ledgers are never rewritten. The first chained append
 * writes a `ledger:anchor` record holding the exact legacy byte length and
 * SHA-256, so later edits to the old prefix are detectable too. Callers that
 * need idempotent event ids pass `eventId` in the record; it is preserved.
 */
export function appendLedgerRecord(file, record, { mode, now = Date.now() } = {}) {
  // Serialize chain-head read + append independently of the store `.lock`:
  // some writes (hooks, replay/run helpers, tests) append without taking the
  // store lock, and two readers of the same head would publish conflicting
  // `seq`/`prevHash` values. The lock lives under `.tx/` which is already
  // machine-local and ignored by git.
  const lockPath = path.join(path.dirname(file), '.tx', 'ledger-append.lock')
  return withFileLock(lockPath, () => appendLedgerRecordLocked(file, record, { mode, now }), { timeoutMs: 2000 })
}

function appendLedgerRecordLocked(file, record, { mode, now = Date.now() } = {}) {
  assertJsonlComplete(file)
  const previousBytes = exists(file) ? fs.readFileSync(file) : Buffer.alloc(0)
  const lines = previousBytes.toString('utf8').split('\n').filter((line) => line.trim() !== '')
  const parsed = lines.map((line, index) => {
    try {
      return JSON.parse(line)
    } catch (err) {
      throw new Error(`corrupt JSONL in ${file} at line ${index + 1}: ${err.message}`)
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
export function verifyLedgerIntegrity(file) {
  const base = {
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
  const rows = []
  for (let index = 0; index < rawLines.length; index += 1) {
    const line = rawLines[index]
    if (line.trim() === '') continue
    try {
      rows.push({ line: index + 1, raw: line, record: JSON.parse(line) })
    } catch (err) {
      base.issues.push({
        code: 'ledger-invalid-json',
        line: index + 1,
        detail: err.message,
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
  const firstChained = rows.findIndex(({ record }) => record && typeof record.hash === 'string' && typeof record.seq === 'number' && typeof record.prevHash === 'string')
  if (firstChained === -1) {
    base.mode = rows.length === 0 ? 'empty' : 'legacy'
    if (rows.length > 0) base.warnings.push({ code: 'ledger-not-chained', detail: 'ledger predates hash chaining; the next append will anchor its bytes' })
    return base
  }
  base.mode = 'chained'
  const issues = []
  const pushIssue = (code, line, detail) => {
    if (issues.length < MAX_REPORTED_CHAIN_ISSUES) issues.push({ code, line, detail })
  }
  let start = firstChained
  if (firstChained > 0) {
    const anchor = rows[firstChained].record
    const prefixLineCount = rows[firstChained].line - 1
    const prefixText = prefixLineCount > 0 ? `${rawLines.slice(0, prefixLineCount).join('\n')}\n` : ''
    const prefixBytes = Buffer.from(prefixText, 'utf8')
    if (anchor.event !== 'ledger:anchor') {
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
  } else if (rows[0].record.event === 'ledger:anchor' && rows[0].record.legacyRecords !== 0) {
    pushIssue('ledger-anchor-mismatch', rows[0].line, 'anchor expects legacy records but the ledger starts with the anchor')
  }
  let expectedSeq = 1
  let expectedPrev = LEDGER_GENESIS_HASH
  const eventIds = new Map()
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
  base.headHash = rows.at(-1).record?.hash ?? null
  if (issues.length > 0) {
    base.ok = false
    base.issues = issues
  }
  return base
}
