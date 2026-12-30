/**
 * Memory store reads/writes, fences, lifecycle and rollback persistence.
 */
import fs from 'node:fs'
import path from 'node:path'

import { appendJsonl, ensureDir, exists, nowIso, readJson, readJsonl, sha256, writeJson, writeJsonl } from './util.js'
import { assertProposalId, ValidationError } from './validate.js'
import { appendLedger, assertLedgerWritable, fsyncDir, layout, writeMode, type StoreScopeOptions } from './store-lock.js'
import { LedgerWriteError, type FileModeOption } from './ledger.js'

/** Append one durable JSONL row: file fsync plus directory fsync for the new entry. */
function appendJsonlDurable(file: string, value: unknown, mode: FileModeOption = {}): void {
  ensureDir(path.dirname(file))
  const fd = fs.openSync(file, 'a', mode.mode ?? 0o666)
  try {
    fs.writeSync(fd, JSON.stringify(value) + '\n')
    fs.fsyncSync(fd)
  } finally {
    fs.closeSync(fd)
  }
  if (mode.mode !== undefined) fs.chmodSync(file, mode.mode)
  fsyncDir(path.dirname(file))
}

function ledgerErrorCodeOf(err: unknown): 'ERR_LEDGER_TORN' | 'ERR_LEDGER_CORRUPT' | 'ERR_LEDGER_LOCK' | 'ERR_LEDGER_CHAIN' | 'ERR_LEDGER_IO' {
  return err instanceof LedgerWriteError ? err.code : 'ERR_LEDGER_IO'
}

export interface MemoryLifecycleFields {
  validFrom?: string | null
  validUntil?: string | null
  tags?: string[]
  when?: string | null
  notWhen?: string | null
  aliases?: string[] | null
  applicability?: Record<string, string[]> | null
  confidence?: string
  verificationTier?: string
}

export interface MemoryRecord extends MemoryLifecycleFields {
  id: string
  ts: string
  scope?: string
  hashVersion?: number
  kind?: string
  claim?: string
  project?: string | null
  evidence?: unknown[]
  status?: string
  proposal?: string
  proposalHash?: string
  txId?: string
  opSeq?: number
  supersedes?: string
  supersededBy?: string | null
  supersededAt?: string | null
  retiredBy?: string | null
  retirementHash?: string
  retiredAt?: string | null
  retiredReason?: string
  pendingRetireBy?: string
  pendingRetirementHash?: string
  pendingRetiredAt?: string
  pendingRetiredReason?: string
  rolledBackAt?: string | null
  governedBy?: string
  promotedFrom?: string[]
  [key: string]: unknown
}

export interface MemoryProposalInput extends MemoryLifecycleFields {
  id: string
  ts?: string
  scope?: string
  action?: string
  target?: string
  memoryId?: string | null
  sourceMemoryId?: string | null
  baseHash?: string | null
  claim?: string
  kind?: string
  project?: string | null
  evidence?: unknown[]
  memoryRollback?: { before?: string; after?: string } | null
  [key: string]: unknown
}

export interface MemoryStoreOptions extends StoreScopeOptions {
  txId?: string
  opSeq?: number
  reason?: string
  sinceMs?: number
  onError?: (err: { file: string; message: string }) => void
}

export interface DroppedTurnInput {
  tool?: unknown
  reason?: string
  detail?: unknown
}

export interface DroppedTurnRecord {
  ts: string
  tool: string | null
  reason: string
}

export interface DroppedTurnsOptions extends StoreScopeOptions {
  days?: number
  now?: number
}

export interface ReplayMeasurementSummary {
  task: string | null
  taskHash: string
  candidateHash: string | null
  targetHash: string | null
  runs: number
  first: string | null
  last: string | null
}

export interface ReplayLedgerSummary {
  runs: number
  unplaced: number
  measurements: ReplayMeasurementSummary[]
}

export interface UsageRecord {
  ts: string
  scope?: string
  session?: string
  tool?: string | null
  source: string
  kind: string
  name: string
  version?: string
  projectHash?: string
  [key: string]: unknown
}

export type AmendMemoryResult =
  | { error: string; amended?: undefined; id?: undefined; superseded?: undefined }
  | { error?: undefined; amended: true; id: string; superseded: string }

export type RetireMemoryResult =
  | { error: string; retired?: undefined; id?: undefined }
  | { error?: undefined; retired: true; id: string }

export type MemoryFenceResult =
  | { error: string; target: MemoryRecord | null }
  | { error: null; target: MemoryRecord }

const LIFECYCLE_FIELDS = [
  'validFrom',
  'validUntil',
  'tags',
  'when',
  'notWhen',
  'aliases',
  'applicability',
  'confidence',
  'verificationTier',
] as const

function errMsg(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

/* ---------------------------------------------------------------- memory */

/**
 * A new memory id.
 *
 * Time alone is not enough: `promote --write` appends several claims in a loop
 * inside one lock, and a fast machine lands them in the same millisecond — five
 * promoted claims all received `m-mx5isquf`. Every command resolves an id to one
 * claim and then acts on the whole set, so one amend would have superseded all
 * five. The random suffix makes a collision need two machines to agree on both.
 */
function newMemoryId(): string {
  return `m-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`
}

/**
 * Record a turn the kernel was asked to take and did not.
 *
 * A `hook` that cannot get the lock skips its turn — correctly, since it must not
 * stall the host — but three skipped turns used to leave no trace at all: the
 * queue had no row, the counter had no increment, and `doctor` said the store was
 * healthy. A wedged lock would have silently discarded every turn in every
 * session.
 *
 * Written to the ledger, which is the audit trail, and deliberately *without*
 * acquiring the lock: the usual reason for a drop is that the lock is unavailable.
 * Each record is a single append of one short line, which appended-write semantics
 * keep atomic between processes.
 */
export function recordDroppedTurn(
  scope: string,
  { tool = null, reason, detail = null }: DroppedTurnInput = {},
  opts: StoreScopeOptions = {},
): boolean {
  try {
    // Including `layout`: a drop can be reported *because* the scope was
    // unusable, so resolving the path must be inside the guard too.
    if (scope !== 'project' && scope !== 'user') return false
    appendLedger(scope, {
      ts: nowIso(),
      scope,
      event: 'hook:dropped',
      tool,
      reason,
      ...(detail ? { detail: String(detail).slice(0, 200) } : {}),
    }, opts)
    return true
  } catch {
    // Never throw from the hook path: a record about a failure is not worth
    // becoming one.
    return false
  }
}

/**
 * Turns dropped in the last `days`, newest last.
 *
 * Read tolerantly: the ledger is shared with everything else and may hold a torn
 * line from an interrupted write.
 */
export function droppedTurns(
  scope: string,
  { cwd, home, days = 7, now = Date.now() }: DroppedTurnsOptions = {},
): DroppedTurnRecord[] {
  const rows: DroppedTurnRecord[] = []
  try {
    for (const entry of readJsonl<Record<string, unknown>>(layout(scope, { cwd, home }).ledger)) {
      if (!entry || entry.event !== 'hook:dropped') continue
      const ts = typeof entry.ts === 'string' ? entry.ts : ''
      const when = Date.parse(ts)
      if (!Number.isFinite(when) || when < now - days * 86400000) continue
      rows.push({
        ts,
        tool: typeof entry.tool === 'string' ? entry.tool : null,
        reason: typeof entry.reason === 'string' ? entry.reason : 'unknown',
      })
    }
  } catch {
    /* an unreadable ledger already has its own warning elsewhere */
  }
  return rows
}

// 读取报告时可以跳过残行，写入时既不能把新记录拼在残行后，也不能静默截去它。
function assertMemoryComplete(file: string): void {
  if (!exists(file)) return
  const fd = fs.openSync(file, 'r')
  try {
    const { size } = fs.fstatSync(fd)
    if (!size) return
    const last = Buffer.alloc(1)
    fs.readSync(fd, last, 0, 1, size - 1)
    if (last[0] !== 10) throw new ValidationError('incomplete memory.jsonl final line, inspect and repair it before writing')
  } finally {
    fs.closeSync(fd)
  }
}

// 项目记忆可跨副本同步，提案目录却是本机的。绑定原提案，排除审阅时重算的风险字段。
function memoryProposalHash(p: MemoryProposalInput): string {
  const fields: unknown[] = [p.id, p.ts, p.scope, p.action, p.target, p.memoryId, p.baseHash,
    p.claim, p.kind, p.project, p.evidence, p.tags, p.validFrom, p.validUntil]
  if (p.when !== undefined || p.notWhen !== undefined) fields.push(p.when, p.notWhen)
  if (p.aliases !== undefined) fields.push(p.aliases)
  if (p.applicability !== undefined) fields.push(p.applicability)
  return sha256(JSON.stringify(fields))
}

export function appendProposalMemory(
  scope: string,
  proposal: MemoryProposalInput,
  project: string | null,
  opts: MemoryStoreOptions = {},
): MemoryRecord {
  const txId = typeof opts.txId === 'string' && opts.txId ? opts.txId : null
  return appendMemory(scope, {
    claim: proposal.claim, evidence: proposal.evidence,
    // A row written inside a prepared transaction stays pending until the
    // journal commits; recall/export only consume `merged`.
    status: txId ? 'pending' : 'merged', proposal: proposal.id,
    proposalHash: memoryProposalHash(proposal), kind: proposal.kind ?? 'fact', project,
    ...(txId ? { txId } : {}),
    ...(Number.isInteger(opts.opSeq) ? { opSeq: opts.opSeq } : {}),
    ...inheritedLifecycle(proposal, {}),
  }, opts)
}

export function appendMemory(
  scope: string,
  entry: Partial<MemoryRecord>,
  opts: StoreScopeOptions = {},
): MemoryRecord {
  const paths = layout(scope, opts)
  const record: MemoryRecord = {
    id: entry.id ?? newMemoryId(),
    ts: entry.ts ?? nowIso(),
    scope,
    hashVersion: 2,
    kind: entry.kind ?? 'fact',
    claim: entry.claim,
    project: entry.project ?? null,
    evidence: entry.evidence ?? [],
    status: entry.status ?? 'proposed',
    ...entry,
  }
  assertMemoryComplete(paths.memory)
  appendJsonlDurable(paths.memory, record, writeMode(scope))
  return record
}

export function readUsage(scope: string, opts: MemoryStoreOptions = {}): UsageRecord[] {
  const file = layout(scope, opts).usage
  try {
    return readJsonl<UsageRecord>(file, { sinceMs: opts.sinceMs })
  } catch (err: unknown) {
    // The usage log is machine-local telemetry: one torn append must not take
    // down `audit`, `usage` and `gc` together. Callers get the readable rows
    // plus the reason the rest are missing.
    if (typeof opts.onError === 'function') opts.onError({ file, message: errMsg(err) })
    return []
  }
}

export function appendUsage<T extends Record<string, unknown>>(
  scope: string,
  record: T,
  opts: StoreScopeOptions = {},
): T {
  const paths = layout(scope, opts)
  appendJsonl(paths.usage, record, writeMode(scope))
  return record
}

export function readMemory(scope: string, opts: MemoryStoreOptions = {}): MemoryRecord[] {
  const file = layout(scope, opts).memory
  try {
    return readJsonl<MemoryRecord>(file)
  } catch (err: unknown) {
    // Memory is the product, so a caller that *generates* from it must refuse
    // (see generateMemorySkill); callers that only report can keep working with
    // the rows that parse, provided they pass `onError` and say so.
    if (typeof opts.onError === 'function') {
      opts.onError({ file, message: errMsg(err) })
      return []
    }
    throw err
  }
}

/** Stable 12-char hash of the fields an amend/retire is allowed to replace. */
export function memoryHash(entry: Partial<MemoryRecord>): string {
  // Lifecycle fields are part of what an amend fences, but only when they are
  // set: an entry written before they existed must keep hashing to the value a
  // pending proposal already recorded, or every in-flight amend would fail the
  // fence for a reason the reader cannot see. `aliases` entered the hash in
  // hashVersion 2; unmarked rows keep their historical hash so existing
  // governance IDs and usage records stay valid.
  const payload: Record<string, unknown> = {
    claim: entry.claim ?? '',
    kind: entry.kind ?? 'fact',
    evidence: entry.evidence ?? [],
  }
  const fields = entry.hashVersion === 2
    ? (['tags', 'validFrom', 'validUntil', 'when', 'notWhen', 'aliases', 'applicability', 'confidence', 'verificationTier'] as const)
    : (['tags', 'validFrom', 'validUntil', 'when', 'notWhen'] as const)
  for (const field of fields) {
    const val = entry[field]
    if (val !== undefined && val !== null) payload[field] = val
  }
  return sha256(JSON.stringify(payload)).slice(0, 12)
}

/**
 * What stops a memory amend or retire from being applied, and the row it names.
 *
 * The fence is the entry's hash: a proposal was written against one claim, and an
 * amend that landed on a different one would rewrite the wrong row. It is read
 * here so the two writers and the preview cannot disagree about it — `accept`
 * asks `judgeProposal`, which calls this, and gets the same sentence the write
 * path would have died with.
 *
 * `entries` is passed in rather than read here: both writers already hold the
 * parsed memory and the preview must not parse it twice for one proposal.
 * `target` is returned so a writer does not have to find the row again.
 *
 * It asks only about the row the proposal names, so it holds for any caller that
 * has one — `audit --rollback` retires an entry through the same writer without
 * building a proposal. Which proposals it applies to is the caller's question:
 * `judgeProposal` asks it for memory amends and retires only.
 */
export function memoryFence(
  proposal: Pick<MemoryProposalInput, 'memoryId' | 'baseHash'>,
  entries: readonly MemoryRecord[],
): MemoryFenceResult {
  const target = entries.find((entry) => entry && entry.id === proposal.memoryId && entry.status === 'merged')
  if (!target) {
    return { error: `memory entry not found or not merged: ${proposal.memoryId ?? 'missing'}`, target: null }
  }
  const current = memoryHash(target)
  if (!proposal.baseHash || proposal.baseHash !== current) {
    return {
      error: `memory base hash mismatch: current ${current} != proposal ${proposal.baseHash ?? 'missing'}`,
      target,
    }
  }
  return { error: null, target }
}

export function memoryWrites(entries: readonly MemoryRecord[], id: string): MemoryRecord[] {
  return entries.filter((row) => row?.proposal === id || row?.retiredBy === id)
}

// 旧库未记录 scope 时沿用所在存储的作用域，显式冲突始终拒绝。
function memoryScopeMatches(row: MemoryRecord | undefined, scope: string): row is MemoryRecord {
  return Boolean(row && (row.scope === scope || (row.scope === undefined && row.proposalHash === undefined)))
}

// 只认领本提案唯一且仍处于链尾的写入。相同正文可能来自另一条独立提案。
export function appliedMemory(
  scope: string,
  proposal: MemoryProposalInput,
  entries: readonly MemoryRecord[],
  writes: readonly MemoryRecord[],
  { allowLegacy = false }: { allowLegacy?: boolean } = {},
): string | null {
  const [row] = writes
  const unique = (id: unknown): id is string =>
    typeof id === 'string' && Boolean(id) && entries.filter((item) => item?.id === id).length === 1
  if (writes.length !== 1 || !row || !unique(row.id) || !memoryScopeMatches(row, scope) || row.governedBy || row.supersededBy) return null
  const hash = proposal.action === 'retire' ? row.retirementHash : row.proposalHash
  if (hash === undefined ? !allowLegacy : hash !== memoryProposalHash(proposal)) return null
  if (proposal.action === 'retire') {
    return row.retiredBy === proposal.id && row.status === 'retired' && row.id === proposal.memoryId &&
      memoryHash(row) === proposal.baseHash ? row.id : null
  }
  if (row.proposal !== proposal.id || row.status !== 'merged' || row.retiredBy) return null
  let previous: MemoryRecord | undefined
  if (proposal.action === 'amend') {
    if (row.supersedes !== proposal.memoryId || !unique(row.supersedes)) return null
    previous = entries.find((item) => item?.id === row.supersedes)
    if (!memoryScopeMatches(previous, scope) || previous.retiredBy || previous.status !== 'superseded' || previous.supersededBy !== row.id || previous.governedBy ||
        memoryHash(previous) !== proposal.baseHash) return null
  } else if (proposal.action !== 'add' || row.supersedes) return null
  const expected: Partial<MemoryRecord> = {
    hashVersion: 2,
    claim: proposal.claim, kind: proposal.kind ?? previous?.kind ?? 'fact', evidence: proposal.evidence,
    ...inheritedLifecycle(proposal, previous ?? {}),
  }
  if ((previous || proposal.project != null) && row.project !== (proposal.project ?? previous?.project ?? null)) return null
  return memoryHash(row) === memoryHash(expected) ? row.id : null
}

export function amendMemory(
  scope: string,
  proposal: MemoryProposalInput,
  opts: MemoryStoreOptions = {},
): AmendMemoryResult {
  const paths = layout(scope, opts)
  // Refuse a torn/invalid/damaged ledger before rewriting memory.jsonl.
  assertLedgerWritable(scope, opts)
  const entries = readMemory(scope, opts)
  const fence = memoryFence(proposal, entries)
  if (fence.error !== null) return { error: fence.error }
  const target = fence.target

  const now = nowIso()
  const txId = typeof opts.txId === 'string' && opts.txId ? opts.txId : null
  // The same generator as `appendMemory`: an amend creates a new claim in the
  // same millisecond as everything else that command writes, and a plain
  // timestamp put them back in the collision the burst fix removed.
  const newId = newMemoryId()
  const replacement: MemoryRecord = {
    id: newId,
    ts: now,
    scope,
    hashVersion: 2,
    kind: proposal.kind ?? target.kind ?? 'fact',
    claim: proposal.claim,
    project: proposal.project ?? target.project ?? null,
    evidence: proposal.evidence ?? [],
    status: txId ? 'pending' : 'merged',
    proposal: proposal.id,
    proposalHash: memoryProposalHash(proposal),
    ...(txId ? { txId } : {}),
    ...(Number.isInteger(opts.opSeq) ? { opSeq: opts.opSeq } : {}),
    supersedes: target.id,
    // A promoted claim's cross-project qualification lives in `promotedFrom`
    // (recall/export/govern read it). An amend replaces the row, so dropping
    // the field silently turned a promoted claim into an ordinary one.
    ...(Array.isArray(target.promotedFrom) ? { promotedFrom: target.promotedFrom } : {}),
    // A date the amend does not restate is inherited: "this is still the
    // JDK-8 rule, reworded" must not silently make an expiring claim permanent.
    ...inheritedLifecycle(proposal, target),
  }
  // Inside a transaction the old row stays active (`merged`) until commit:
  // recall/export must not lose the claim in a prepared window. The pending
  // replacement names it via `supersedes`; finalizeMemoryRowsForTx supersedes
  // the old row when the journal commits.
  const next = entries.map((entry) =>
    entry && entry.id === target.id
      ? (txId ? entry : { ...entry, status: 'superseded', supersededBy: newId, supersededAt: now })
      : entry,
  )
  next.push(replacement)
  assertMemoryComplete(paths.memory)
  writeJsonl(paths.memory, next, writeMode(scope))
  fsyncDir(path.dirname(paths.memory))
  try {
    appendLedger(scope, {
      ts: now,
      scope,
      event: 'memory:amend',
      proposal: proposal.id,
      superseded: target.id,
      id: newId,
      ...(txId ? { txId, eventId: `${txId}:memory.amend:${opts.opSeq ?? 1}` } : {}),
    }, opts)
  } catch (err) {
    if (txId) {
      // Inside a transaction the prepared journal owns the recovery: the row
      // stays pending/superseded, and retry recovery publishes it and appends
      // the missing memory:amend event exactly once.
      throw err
    }
    // A direct (non-transactional) amend has no journal to recover from; put
    // memory.jsonl back so the store is not changed without an audit row.
    try {
      writeJsonl(paths.memory, entries, writeMode(scope))
      fsyncDir(path.dirname(paths.memory))
    } catch (compErr) {
      throw new LedgerWriteError(
        ledgerErrorCodeOf(err),
        `${errMsg(err)}; restoring memory.jsonl also failed (${errMsg(compErr)})`,
        { cause: err },
      )
    }
    throw err
  }
  return { amended: true, id: newId, superseded: target.id }
}

export function retireMemory(
  scope: string,
  proposal: MemoryProposalInput,
  opts: MemoryStoreOptions = {},
): RetireMemoryResult {
  const paths = layout(scope, opts)
  assertLedgerWritable(scope, opts)
  const entries = readMemory(scope, opts)
  const fence = memoryFence(proposal, entries)
  if (fence.error !== null) return { error: fence.error }
  const target = fence.target
  const now = nowIso()
  const txId = typeof opts.txId === 'string' && opts.txId ? opts.txId : null
  const reason = typeof opts.reason === 'string' && opts.reason.trim() ? opts.reason.trim() : null
  const next = entries.map((entry) => {
    if (!entry || entry.id !== target.id) return entry
    const withTx = {
      ...entry,
      ...(txId ? { txId } : {}),
      ...(Number.isInteger(opts.opSeq) ? { opSeq: opts.opSeq } : {}),
    }
    if (txId) {
      // Keep the old claim active until commit; finalizeMemoryRowsForTx
      // publishes the retirement when the journal commits.
      return {
        ...withTx,
        pendingRetireBy: proposal.id,
        pendingRetirementHash: memoryProposalHash(proposal),
        pendingRetiredAt: now,
        ...(reason ? { pendingRetiredReason: reason } : {}),
      }
    }
    return {
      ...withTx,
      status: 'retired',
      retiredBy: proposal.id,
      retirementHash: memoryProposalHash(proposal),
      retiredAt: now,
      ...(reason ? { retiredReason: reason } : {}),
    }
  })
  assertMemoryComplete(paths.memory)
  writeJsonl(paths.memory, next, writeMode(scope))
  fsyncDir(path.dirname(paths.memory))
  try {
    appendLedger(scope, {
      ts: now,
      scope,
      event: 'memory:retire',
      proposal: proposal.id,
      id: target.id,
      ...(reason ? { reason } : {}),
      ...(txId ? { txId, eventId: `${txId}:memory.retire:${opts.opSeq ?? 1}` } : {}),
    }, opts)
  } catch (err) {
    if (txId) throw err
    try {
      writeJsonl(paths.memory, entries, writeMode(scope))
      fsyncDir(path.dirname(paths.memory))
    } catch (compErr) {
      throw new LedgerWriteError(
        ledgerErrorCodeOf(err),
        `${errMsg(err)}; restoring memory.jsonl also failed (${errMsg(compErr)})`,
        { cause: err },
      )
    }
    throw err
  }
  return { retired: true, id: target.id }
}

/**
 * What the ledger remembers about replay runs, grouped by measurement.
 *
 * `replay/runs/` is pruned (`REPLAY_RETENTION_DAYS`) and the ledger is not, so
 * this is the only place "how many times was this same measurement attempted"
 * can be answered for a run that has already aged out of the store. It answers
 * only that: it never says the run was good, and it never joins the result to a
 * proposal.
 *
 * A row written before the kernel recorded `taskHash`/`candidateHash` carries
 * neither, so it cannot be placed in a measurement. Those are counted in
 * `unplaced` rather than grouped under a name that pretends to be one — the
 * honest answer, and the same rule the audit trail follows everywhere else.
 *
 * The group key is the triple the gate itself uses to decide whether two runs
 * measured the same thing (card, candidate body, target body). Two runs with the
 * same triple are the same measurement however they are named.
 */
export function replayLedger(scope: string, opts: MemoryStoreOptions = {}): ReplayLedgerSummary | null {
  const paths = layout(scope, opts)
  let rows: Record<string, unknown>[]
  try {
    rows = readJsonl<Record<string, unknown>>(paths.ledger)
  } catch (err: unknown) {
    // An unreadable ledger is not "no history": say so, and let the caller
    // decide. The replay listing shows the files it could read either way.
    if (typeof opts.onError === 'function') {
      opts.onError({ file: paths.ledger, message: errMsg(err) })
      return null
    }
    throw err
  }
  const measurements = new Map<string, ReplayMeasurementSummary>()
  let runs = 0
  let unplaced = 0
  for (const row of rows) {
    if (!row || typeof row !== 'object' || row.event !== 'replay:run') continue
    runs += 1
    // A `null` on the row is an answer ("this run named no artifact"); a missing
    // key is a row written before the kernel recorded it. Only the second cannot
    // be placed, and the difference is what makes `unplaced` honest.
    const hasCandidate = Object.prototype.hasOwnProperty.call(row, 'candidateHash')
    const hasTarget = Object.prototype.hasOwnProperty.call(row, 'targetHash')
    const taskHash = typeof row.taskHash === 'string' ? row.taskHash : null
    const candidateHash = hasCandidate && typeof row.candidateHash === 'string' ? row.candidateHash : null
    const targetHash = hasTarget && typeof row.targetHash === 'string' ? row.targetHash : null
    if (taskHash === null || !hasCandidate || !hasTarget) {
      unplaced += 1
      continue
    }
    const key = `${taskHash}:${candidateHash ?? 'none'}:${targetHash ?? 'none'}`
    const entry: ReplayMeasurementSummary = measurements.get(key) ?? {
      task: typeof row.task === 'string' ? row.task : null,
      taskHash,
      candidateHash,
      targetHash,
      runs: 0,
      first: null,
      last: null,
    }
    entry.runs += 1
    const when = typeof row.ts === 'string' ? row.ts : null
    if (when !== null && (entry.first === null || when < entry.first)) entry.first = when
    if (when !== null && (entry.last === null || when > entry.last)) entry.last = when
    measurements.set(key, entry)
  }
  return {
    // Every `replay:run` line, including the ones that cannot be placed.
    runs,
    unplaced,
    measurements: [...measurements.values()].sort(
      (a, b) => b.runs - a.runs || String(a.task ?? '').localeCompare(String(b.task ?? '')),
    ),
  }
}

/**
 * Lifecycle fields an amend keeps when it does not say otherwise.
 *
 * An amend that *does* set a field wins, including setting it to null
 * (`validUntil: null` lifts an expiry). Only absent fields are inherited.
 */
function inheritedLifecycle(
  proposal: MemoryLifecycleFields,
  target: MemoryLifecycleFields,
): MemoryLifecycleFields {
  const out: Record<string, unknown> = {}
  for (const field of LIFECYCLE_FIELDS) {
    if (proposal[field] !== undefined) out[field] = proposal[field]
    else if (target[field] !== undefined) out[field] = target[field]
  }
  return out as MemoryLifecycleFields
}

/**
 * Rolling back a memory proposal marks its merged entries instead of deleting
 * history. The generated nebis-memory skill only reads status=merged, so the
 * claim disappears from consumption while memory.jsonl remains auditable.
 */
export function rollbackMemoryProposal(
  scope: string,
  { memoryRollback, ...merged }: MemoryProposalInput,
  opts: StoreScopeOptions = {},
): number {
  const { id, action, memoryId } = merged
  assertProposalId(id)
  const paths = layout(scope, opts)
  const file = path.join(paths.merged, `${id}.json`)
  if (readJson<{ id?: string } | null>(file)?.id !== id) throw new ValidationError('cannot verify merged proposal')
  // A torn/invalid/damaged ledger fails before the rollback mutates memory or
  // the merged proposal copy.
  assertLedgerWritable(scope, opts)
  assertMemoryComplete(paths.memory)
  const entries = readJsonl<MemoryRecord>(paths.memory)
  const matches = memoryWrites(entries, id)
  const unique = (key: unknown): MemoryRecord => {
    const rows = entries.filter((row) => row?.id === key)
    if (!key || rows.length !== 1 || !memoryScopeMatches(rows[0], scope)) throw new ValidationError('ambiguous memory proposal history')
    return rows[0]
  }
  const target = unique(memoryId)
  const previous = action === 'amend' ? unique(target.supersedes) : null
  const retiring = action === 'retire'
  const count = previous ? 2 : 1
  // 回滚退役会清除 retiredBy。先在本机提案保存预期结果，重试只认领目标及前驱均未再变化的写入。
  const digest = () => sha256(JSON.stringify([scope, merged, target, previous]))
  const current = digest()
  const done = memoryRollback?.after === current
  let settled = current
  if (matches.length !== (done && retiring ? 0 : 1) || (matches.length && matches[0] !== target)) {
    throw new ValidationError('ambiguous memory proposal history')
  }
  if (done) {
    // `current` is the post-rollback digest on a retry; legacy rows have no
    // content digest, so a row for this proposal id is already the settlement.
    if (readJsonl<Record<string, unknown>>(paths.ledger).some((row) => row?.event === 'memory:rollback' && row.proposal === id &&
      (row.memoryRollbackHash === current || row.memoryRollbackHash === undefined))) return count
  } else {
    // 合并时 add 才得到编号，amend 则以替代行编号覆盖原编号。旧库从双向链恢复原目标。
    const original: MemoryProposalInput = { ...merged, memoryId: retiring ? memoryId : previous ? merged.sourceMemoryId ?? previous.id : null }
    if ((memoryRollback && memoryRollback.before !== current) ||
        appliedMemory(scope, original, entries, matches, { allowLegacy: true }) !== memoryId) {
      throw new ValidationError('memory changed since merge, undo later changes first')
    }
    const now = nowIso()
    Object.assign(target, retiring ? { status: 'merged', retiredBy: null, retiredAt: null }
      : { status: 'rolled_back', rolledBackAt: now })
    if (retiring) delete target.retirementHash
    if (previous) Object.assign(previous, { status: 'merged', supersededBy: null, supersededAt: null })
    writeJson(file, { ...merged, memoryRollback: { before: current, after: digest() } }, { ...writeMode(scope), fsync: true })
    fsyncDir(paths.merged)
    writeJsonl(paths.memory, entries, writeMode(scope))
    fsyncDir(path.dirname(paths.memory))
    settled = digest()
  }
  // A ledger failure leaves memory rolled back and the merged proposal carrying
  // `memoryRollback`; the caller keeps the prepared journal so recovery can
  // append the missing memory:rollback event and a retry can finish the move.
  const txId = typeof opts.txId === 'string' && opts.txId ? opts.txId : null
  const eventId = typeof opts.eventId === 'string' && opts.eventId
    ? opts.eventId
    : txId
      ? `${txId}:memory.rollback`
      : null
  appendLedger(scope, {
    ts: nowIso(),
    scope,
    event: 'memory:rollback',
    proposal: id,
    count,
    memoryRollbackHash: settled,
    ...(txId ? { txId } : {}),
    ...(eventId ? { eventId } : {}),
  }, opts)
  return count
}
