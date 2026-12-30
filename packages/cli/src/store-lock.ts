import fs from 'node:fs'
import path from 'node:path'
import {
  ensureDir,
  exists,
  nowIso,
  readJson,
  readJsonl,
  sha256,
  sha256Bytes,
  today,
  acquireFileLock,
  withFileLock,
  writeJson,
  writeJsonAtomic,
  writeJsonl,
  writeText,
  writeTextAtomic,
} from './util.js'
import { scopeRoot } from './scope.js'
import {
  assertProposalId,
  assertProposalSkillName,
  assertReplayRunId,
  assertReplayTaskId,
  assertSkillBody,
  assertSkillFrontmatter,
  assertSkillName,
  ValidationError,
  assertVersionHash,
} from './validate.js'
import { refusalOf } from './refusal.js'
import {
  JSONL_TAIL_STATES,
  LedgerWriteError,
  appendLedgerRecord,
  assertJsonlComplete,
  inspectJsonlTail,
  repairLedgerTail,
  verifyLedgerIntegrity,
  type FileModeOption,
  type LedgerRecordInput,
} from './ledger.js'

export { JSONL_TAIL_STATES, inspectJsonlTail, repairLedgerTail }

export interface StoreScopeOptions {
  cwd?: string
  home?: string
  [key: string]: unknown
}

export interface StaleLockInfo {
  lockPath?: string
  ownerPid?: number | null
  ownerKnown?: boolean
  ageMs?: number | null
  reason?: string
}

export interface StoreLockOptions extends StoreScopeOptions {
  timeoutMs?: number
  staleMs?: number
  onStale?: (info: StaleLockInfo) => void
}

export interface StoreLayoutPaths {
  root: string
  config: string
  memory: string
  skills: string
  queue: string
  counter: string
  proposals: string
  pending: string
  merged: string
  rejected: string
  rolledBack: string
  ledger: string
  usage: string
  batch: string
  batches: string
  replayTasks: string
  replayRuns: string
  publish: string
  publishJobs: string
  publishLocks: string
  publishLog: string
  reports: string
  versions: string
  exports: string
  stats: string
}

export type TxState = (typeof TX_STATES)[keyof typeof TX_STATES]
export type TxPhase = 'prepared' | 'committed'
export type TxOp = 'proposal.accept' | 'proposal.rollback' | 'proposal.reject'

export interface StoreTxRecord {
  txId: string
  phase: TxPhase
  op: TxOp
  startedAt?: string
  committedAt?: string
  proposalId?: string
  proposalScope?: string
  target?: string
  action?: string
  [key: string]: unknown
}

export interface StoreTxInspection {
  state: TxState
  file: string
  tx: StoreTxRecord | null
  error: string | null
}

export interface RecoverStoreTxHandlers {
  rollForward?: (tx: StoreTxRecord) => void
  rollback?: (tx: StoreTxRecord) => void
}

function errnoCode(err: unknown): string | undefined {
  if (err && typeof err === 'object' && 'code' in err && typeof (err as { code?: unknown }).code === 'string') {
    return (err as { code: string }).code
  }
  return undefined
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

/**
 * The store is plain files. No database, no daemon, no network.
 * Anything that the kernel cannot reconstruct from these files is not state.
 */

/** Private files for the user store (0700 root + 0600 files); project files keep the umask. */
export function writeMode(scope: string | null | undefined): FileModeOption {
  return scope === 'user' ? { mode: 0o600 } : {}
}

export function layout(scope: string, opts?: StoreScopeOptions): StoreLayoutPaths {
  const root = scopeRoot(scope, opts)
  return {
    root,
    config: path.join(root, 'config.json'),
    memory: path.join(root, 'memory.jsonl'),
    skills: path.join(root, 'skills'),
    queue: path.join(root, 'queue'),
    counter: path.join(root, 'counter.json'),
    proposals: path.join(root, 'proposals'),
    pending: path.join(root, 'proposals', 'pending'),
    merged: path.join(root, 'proposals', 'merged'),
    rejected: path.join(root, 'proposals', 'rejected'),
    rolledBack: path.join(root, 'proposals', 'rolled_back'),
    ledger: path.join(root, 'ledger.jsonl'),
    usage: path.join(root, 'usage.jsonl'),
    batch: path.join(root, 'batch.json'),
    batches: path.join(root, 'batches'),
    replayTasks: path.join(root, 'replay', 'tasks'),
    replayRuns: path.join(root, 'replay', 'runs'),
    // The publish queue: one job file per proposal plus an append-only
    // transition log. It is machine-local state, not a copy of the team
    // knowledge — the body is regenerated from the proposal when a retry runs.
    publish: path.join(root, 'publish'),
    publishJobs: path.join(root, 'publish', 'jobs'),
    publishLocks: path.join(root, 'publish', 'locks'),
    publishLog: path.join(root, 'publish', 'log.jsonl'),
    // `reports/` is not created by the kernel: nothing here writes it. It is
    // kept in the layout only so `gc` can prune files a human or an agent put
    // there. `adapters/` used to exist and was read by nothing at all.
    reports: path.join(root, 'reports'),
    versions: path.join(root, 'versions'),
    exports: path.join(root, 'exports'),
    // Daily counts that outlive the files they describe. `gc` is the only writer
    // (it is the only thing that knows what is about to be deleted), and the
    // report is the only reader: a funnel that covers the whole history of the
    // store needs the parts retention removed, or every window before the
    // retention horizon reads as "nothing happened".
    stats: path.join(root, 'stats'),
  }
}

// Files the store treats as machine-local. The allow-list comment in the root
// .gitignore says what is meant to be committed; this list has to match it, or
// `git add` picks up an append-only log that conflicts on every merge.
const MACHINE_LOCAL_IGNORE = `# nebis machine-local state — do not commit
batch.json
batches/
proposals/
queue/
counter.json
ledger.jsonl
reports/
replay/runs/
replay/candidates/
stats/
versions/
exports/
publish/
usage.jsonl
.lock
.lock.steal
.tx/
.ledger-quarantine/
.restore-quarantine/
.restore-journal/
.restore-auth-origin.json
.queue-hmac.key
.host-keys/
.legacy-keys/
`

/** The entries of that file, for callers that have to compare a store's list. */
export const MACHINE_LOCAL_ENTRIES = MACHINE_LOCAL_IGNORE.split('\n')
  .map((line) => line.trim())
  .filter((line) => line !== '' && !line.startsWith('#'))

/**
 * Write the machine-local ignore rules, or add the ones a store is missing.
 *
 * A store created by an older version keeps its file, so a new machine-local
 * path (candidate bodies, the latest) would have been committed. Appending only
 * the missing lines keeps the file the user's: rewording it would discard the
 * rules they added.
 */
export function ensureMachineIgnore(root: string, scope: string | null = null): void {
  const file = path.join(root, '.gitignore')
  let current = ''
  if (exists(file)) {
    try {
      current = fs.readFileSync(file, 'utf8')
    } catch {
      // An unreadable ignore file is not something init can fix; leave it.
      return
    }
  }
  if (current === '') {
    writeText(file, MACHINE_LOCAL_IGNORE, writeMode(scope))
    return
  }
  const lines = new Set(current.split('\n').map((line) => line.trim()))
  const missing = MACHINE_LOCAL_ENTRIES.filter((entry) => !lines.has(entry))
  if (missing.length === 0) return
  writeText(file, `${current}${current.endsWith('\n') ? '' : '\n'}${missing.join('\n')}\n`, writeMode(scope))
}

// sync 或 experiment 可能先于 init 写入。只在新统计目录内创建忽略规则，不覆盖项目文件。
export function protectStats(dir: string): void {
  const file = path.join(dir, '.gitignore')
  try { fs.writeFileSync(file, '*\n', { flag: 'wx', mode: 0o600 }) } catch (error: unknown) {
    if (errnoCode(error) !== 'EEXIST' || !fs.lstatSync(file).isFile()) throw error
  }
}

/**
 * Append one audit row to the scope ledger, refusing to write onto a torn tail.
 * Every ledger write goes through here; `appendJsonl` on a partial final line
 * would splice two records into a line that no later reader can parse.
 */
export function appendLedger(scope: string, record: LedgerRecordInput, opts: StoreScopeOptions = {}): string {
  const paths = layout(scope, opts)
  try {
    assertJsonlComplete(paths.ledger)
  } catch (err) {
    if (err instanceof LedgerWriteError) throw err
    const code = errnoCode(err)
    throw new LedgerWriteError(
      'ERR_LEDGER_IO',
      `ledger write failed (${code ?? 'IO'}): ${errorMessage(err)}`,
      { cause: err },
    )
  }
  appendLedgerRecord(paths.ledger, record, writeMode(scope))
  return paths.ledger
}

/**
 * Fail closed before a store artifact is mutated when the ledger could not
 * record the change. A torn tail, a complete-but-invalid JSON line, or a
 * damaged hash chain is an operational condition of the audit log: callers get
 * a `LedgerWriteError` (never a `ValidationError`), so a proposal is not
 * mistaken for an invalid body and settled as rejected.
 */
export function assertLedgerWritable(scope: string, opts: StoreScopeOptions = {}): void {
  const paths = layout(scope, opts)
  if (!exists(paths.ledger)) return
  let report: ReturnType<typeof verifyLedgerIntegrity>
  try {
    assertJsonlComplete(paths.ledger)
    report = verifyLedgerIntegrity(paths.ledger)
  } catch (err) {
    // A ledger we cannot even read (EACCES, EISDIR, …) is deferred to the
    // append itself: the write path reports the IO error, keeps the prepared
    // journal, and a retry after the store is fixed can recover. Only a
    // diagnosable torn/corrupt/damaged ledger fails before the store changes.
    if (err instanceof LedgerWriteError) throw err
    return
  }
  if (report.ok) return
  const torn = report.issues.find((issue) => issue.code === 'ledger-torn-tail')
  if (torn) {
    throw new LedgerWriteError(
      'ERR_LEDGER_TORN',
      `incomplete ledger.jsonl final line: ${torn.detail}. Inspect it, then run \`nebis doctor --repair-ledger --write\``,
    )
  }
  const invalid = report.issues.find((issue) => issue.code === 'ledger-invalid-json')
  if (invalid) {
    throw new LedgerWriteError(
      'ERR_LEDGER_CORRUPT',
      `corrupt JSONL in ${paths.ledger} at line ${invalid.line ?? '?'}: ${invalid.detail}`,
    )
  }
  throw new LedgerWriteError(
    'ERR_LEDGER_CHAIN',
    `ledger hash chain does not verify (${report.issues
      .map((issue) => `${issue.code}@${issue.line ?? '?'}: ${issue.detail}`)
      .join('; ')}); refusing to write. Keep ledger.jsonl for audit and see docs/guides/recovery.zh-CN.md#ledger-chain`,
  )
}

/** Fsync a directory after a rename/unlink so the directory entry survives power loss. */
export function fsyncDir(dir: string): void {
  try {
    const fd = fs.openSync(dir, 'r')
    try {
      fs.fsyncSync(fd)
    } finally {
      fs.closeSync(fd)
    }
  } catch {
    /* Directory fsync is best-effort where the platform refuses it. */
  }
}

/** Record a stale-lock recovery in the store ledger without ever failing the lock. */
function withStaleLockAudit(scope: string, opts: StoreLockOptions): StoreLockOptions {
  const callerOnStale = typeof opts.onStale === 'function' ? opts.onStale : null
  return {
    ...opts,
    onStale(info: StaleLockInfo) {
      try {
        appendLedger(scope, {
          ts: nowIso(),
          scope,
          event: 'lock:stale-recovered',
          lock: path.basename(info.lockPath ?? '.lock'),
          ownerPid: info.ownerPid ?? null,
          ageMs: typeof info.ageMs === 'number' && Number.isFinite(info.ageMs) ? Math.max(0, Math.round(info.ageMs)) : null,
          reason: info.reason ?? 'stale',
        }, opts)
      } catch {
        /* the ledger may itself be torn or unwritable during recovery */
      }
      if (callerOnStale) {
        try { callerOnStale(info) } catch { /* observer failure is not lock failure */ }
      }
    },
  }
}

/** Serialize read-modify-write sequences for one scope. */
export function withStoreLock<T>(scope: string, fn: () => T, opts: StoreLockOptions = {}): T {
  const paths = layout(scope, opts)
  ensureStoreRoot(scope, paths.root)
  return withFileLock(path.join(paths.root, '.lock'), fn, withStaleLockAudit(scope, opts))
}

export function acquireStoreLock(scope: string, opts: StoreLockOptions = {}) {
  const paths = layout(scope, opts)
  ensureStoreRoot(scope, paths.root)
  return acquireFileLock(path.join(paths.root, '.lock'), withStaleLockAudit(scope, opts))
}

/* ----------------------------------------------------- store tx journal */

export class StoreRecoveryError extends Error {
  txState: TxState | null
  constructor(message: string, options?: ErrorOptions & { txState?: TxState | null }) {
    super(message, options)
    this.name = 'StoreRecoveryError'
    this.txState = options?.txState ?? null
  }
}

export const TX_STATES = Object.freeze({
  ABSENT: 'ABSENT',
  VALID: 'VALID',
  CORRUPT: 'CORRUPT',
  INVALID: 'INVALID',
  UNKNOWN: 'UNKNOWN',
} as const)

const VALID_TX_PHASES = new Set<string>(['prepared', 'committed'])
const VALID_TX_OPS = new Set<string>(['proposal.accept', 'proposal.rollback', 'proposal.reject'])

export function validateStoreTx(tx: unknown): StoreTxRecord {
  if (!tx || typeof tx !== 'object' || Array.isArray(tx)) {
    throw new StoreRecoveryError('transaction journal is invalid: expected a JSON object', { txState: TX_STATES.INVALID })
  }
  const obj = tx as Record<string, unknown>
  if (typeof obj.txId !== 'string' || obj.txId.trim() === '') {
    throw new StoreRecoveryError('transaction journal is missing a valid txId', { txState: TX_STATES.INVALID })
  }
  if (typeof obj.phase !== 'string' || !VALID_TX_PHASES.has(obj.phase)) {
    throw new StoreRecoveryError(`transaction journal has unknown phase: ${JSON.stringify(obj.phase)}`, {
      txState: TX_STATES.UNKNOWN,
    })
  }
  if (typeof obj.op !== 'string' || !VALID_TX_OPS.has(obj.op)) {
    throw new StoreRecoveryError(`transaction journal has unsupported op: ${JSON.stringify(obj.op)}`, {
      txState: TX_STATES.UNKNOWN,
    })
  }
  return obj as StoreTxRecord
}

export function txJournalPath(scope: string, opts: StoreScopeOptions = {}): string {
  return path.join(layout(scope, opts).root, '.tx', 'active.json')
}

/**
 * Inspect the transaction journal without mutating it, distinguishing
 * ABSENT, VALID, CORRUPT, INVALID and UNKNOWN states explicitly.
 */
export function inspectStoreTx(scope: string, opts: StoreScopeOptions = {}): StoreTxInspection {
  const file = txJournalPath(scope, opts)
  if (!exists(file)) {
    return { state: TX_STATES.ABSENT, file, tx: null, error: null }
  }
  let parsed: unknown
  try {
    parsed = readJson(file)
  } catch (error: unknown) {
    return {
      state: TX_STATES.CORRUPT,
      file,
      tx: null,
      error: `transaction journal is corrupted (${errorMessage(error)}); inspect ${file} before retrying`,
    }
  }
  try {
    const tx = validateStoreTx(parsed)
    return { state: TX_STATES.VALID, file, tx, error: null }
  } catch (error: unknown) {
    return {
      state: error instanceof StoreRecoveryError && error.txState ? error.txState : TX_STATES.INVALID,
      file,
      tx: null,
      error: errorMessage(error),
    }
  }
}

export function readPendingStoreTx(scope: string, opts: StoreScopeOptions = {}): StoreTxRecord | null {
  const info = inspectStoreTx(scope, opts)
  if (info.state === TX_STATES.ABSENT) return null
  if (info.state === TX_STATES.VALID) return info.tx
  throw new StoreRecoveryError(info.error ?? 'transaction journal is invalid', { txState: info.state })
}

/**
 * Guard non-proposal write paths from mutating a store that still has an
 * unfinished or corrupted transaction journal left behind by a prior crash.
 */
export function assertNoPendingStoreTx(scope: string, opts: StoreScopeOptions = {}): null {
  const restoreJournal = path.join(layout(scope, opts).root, '.restore-journal', 'active.json')
  if (exists(restoreJournal)) {
    throw new StoreRecoveryError(
      `unfinished restore journal at ${restoreJournal} in ${scope} scope; ` +
        'run `nebis doctor --recover-tx --write` to roll back the interrupted restore before writing',
      { txState: TX_STATES.VALID },
    )
  }
  const tx = readPendingStoreTx(scope, opts)
  if (!tx) return null
  throw new StoreRecoveryError(
    `unfinished store transaction ${tx.txId} (${tx.phase}, proposal ${tx.proposalId ?? 'unknown'}) in ${scope} scope; ` +
      'run `nebis proposal accept` or inspect .tx/active.json before writing',
    { txState: TX_STATES.VALID },
  )
}

export function beginStoreTx(scope: string, record: Record<string, unknown>, opts: StoreScopeOptions = {}): StoreTxRecord {
  // Never overwrite an unresolved, corrupted or unknown transaction journal.
  assertNoPendingStoreTx(scope, opts)
  const file = txJournalPath(scope, opts)
  const tx = validateStoreTx({
    txId: `tx-${Date.now().toString(36)}-${process.pid}-${Math.random().toString(36).slice(2, 6)}`,
    phase: 'prepared',
    startedAt: nowIso(),
    ...record,
  })
  writeJsonAtomic(file, tx, { ...writeMode(scope), fsync: true })
  return tx
}

export function commitStoreTx(scope: string, patch: Record<string, unknown> = {}, opts: StoreScopeOptions = {}): StoreTxRecord {
  const file = txJournalPath(scope, opts)
  const current = readPendingStoreTx(scope, opts) ?? {
    txId: `tx-${Date.now().toString(36)}-${process.pid}-${Math.random().toString(36).slice(2, 6)}`,
    startedAt: nowIso(),
  }
  const updated = validateStoreTx({
    ...current,
    ...patch,
    phase: 'committed',
    committedAt: nowIso(),
  })
  writeJsonAtomic(file, updated, { ...writeMode(scope), fsync: true })
  finalizeMemoryRowsForTx(scope, updated, opts)
  return updated
}

/**
 * Publish memory rows written in the prepared phase of `tx` once the journal
 * commits. Rows are keyed by `txId`; recall/export only consume `merged`, so a
 * prepared crash never exposes an uncommitted claim, and a commit that dies
 * before this runs is repaired by `rollForward` calling this again.
 */
export function finalizeMemoryRowsForTx(scope: string, tx: StoreTxRecord, opts: StoreScopeOptions = {}): number {
  if (tx?.proposalScope !== 'memory') return 0
  const paths = layout(scope, opts)
  if (!exists(paths.memory)) return 0
  const rows = readJsonl<Record<string, unknown>>(paths.memory)
  let changed = 0
  const supersedes = new Map<string, { id: string; at: string }>()
  const next = rows.map((row) => {
    if (!row || typeof row !== 'object') return row
    if (row.txId === tx.txId) {
      if (typeof row.pendingRetireBy === 'string') {
        changed += 1
        const retired: Record<string, unknown> = {
          ...row,
          status: 'retired',
          retiredBy: row.pendingRetireBy,
          retirementHash: row.pendingRetirementHash,
          retiredAt: row.pendingRetiredAt ?? nowIso(),
        }
        if (typeof row.pendingRetiredReason === 'string') retired.retiredReason = row.pendingRetiredReason
        delete retired.pendingRetireBy
        delete retired.pendingRetirementHash
        delete retired.pendingRetiredAt
        delete retired.pendingRetiredReason
        return retired
      }
      if (row.status === 'pending') {
        changed += 1
        if (typeof row.supersedes === 'string') {
          supersedes.set(row.supersedes, { id: String(row.id), at: typeof row.ts === 'string' ? row.ts : nowIso() })
        }
        return { ...row, status: 'merged' }
      }
    }
    return row
  })
  if (supersedes.size > 0) {
    for (let index = 0; index < next.length; index += 1) {
      const row = next[index]
      if (!row || typeof row !== 'object' || typeof row.id !== 'string') continue
      const target = supersedes.get(row.id)
      if (!target) continue
      if (row.status !== 'superseded' || row.supersededBy !== target.id) {
        changed += 1
        next[index] = { ...row, status: 'superseded', supersededBy: target.id, supersededAt: target.at }
      }
    }
  }
  if (changed === 0) return 0
  writeJsonl(paths.memory, next, writeMode(scope))
  fsyncDir(path.dirname(paths.memory))
  return changed
}

export function finishStoreTx(scope: string, opts: StoreScopeOptions = {}): { cleaned: true; existed: boolean } {
  const file = txJournalPath(scope, opts)
  try {
    fs.unlinkSync(file)
    fsyncDir(path.dirname(file))
  } catch (error: unknown) {
    if (errnoCode(error) === 'ENOENT') return { cleaned: true, existed: false }
    throw new StoreRecoveryError(
      `failed to clean up transaction journal ${file} (${errnoCode(error) ?? errorMessage(error)})`,
      { cause: error },
    )
  }
  return { cleaned: true, existed: true }
}

/**
 * Explicit human-governed quarantine for a stuck, corrupted, invalid, or
 * unknown transaction journal. Preserves the original bytes under
 * `.tx/quarantine/`, writes a diagnostic sidecar, and records an audit row.
 */
export function quarantineStoreTx(scope: string, { reason = 'manual-recovery', ...opts }: StoreScopeOptions & { reason?: string } = {}) {
  const info = inspectStoreTx(scope, opts)
  if (info.state === TX_STATES.ABSENT) {
    return { quarantined: false, state: TX_STATES.ABSENT, originalFile: info.file, archivedFile: null, diagnosticFile: null }
  }
  const paths = layout(scope, opts)
  const quarantineDir = path.join(paths.root, '.tx', 'quarantine')
  ensureDir(quarantineDir)
  const stamp = `${Date.now().toString(36)}-${process.pid}-${Math.random().toString(36).slice(2, 6)}`
  const archivedFile = path.join(quarantineDir, `tx-${stamp}.json`)
  const diagnosticFile = path.join(quarantineDir, `tx-${stamp}.diag.json`)
  const rawBytes = fs.readFileSync(info.file)
  const archivedFd = fs.openSync(archivedFile, 'w')
  try {
    fs.writeSync(archivedFd, rawBytes)
    fs.fsyncSync(archivedFd)
  } finally {
    fs.closeSync(archivedFd)
  }
  fsyncDir(quarantineDir)
  const diag = {
    quarantinedAt: nowIso(),
    scope,
    state: info.state,
    originalFile: info.file,
    archivedFile,
    txId: info.tx?.txId ?? null,
    phase: info.tx?.phase ?? null,
    proposalId: info.tx?.proposalId ?? null,
    error: info.error,
    reason,
    bytes: rawBytes.length,
    sha256: sha256Bytes(rawBytes),
  }
  writeJsonAtomic(diagnosticFile, diag, { ...writeMode(scope), fsync: true })
  finishStoreTx(scope, opts)
  try {
    appendLedger(scope, {
      ts: diag.quarantinedAt,
      scope,
      event: 'tx:quarantined',
      state: info.state,
      txId: diag.txId,
      proposalId: diag.proposalId,
      archivedFile: path.relative(paths.root, archivedFile),
      reason,
    }, opts)
  } catch {
    /* ledger may itself be unwritable during recovery; diagnostic sidecar already captured */
  }
  return { quarantined: true, state: info.state, originalFile: info.file, archivedFile, diagnosticFile, diagnostic: diag }
}

/**
 * Recover a store transaction left behind by a crashed writer (SIGKILL / power
 * loss). Callers must hold the store lock before invoking this.
 *
 *   - `prepared`: main artifact write may be partial or uncommitted -> run
 *     `rollback(tx)` to restore the prior state, then clear the journal.
 *   - `committed`: main artifact landed, settle (moveProposal/ledger) may be
 *     incomplete -> run `rollForward(tx)` idempotently, then clear the journal.
 *   - `CORRUPT` / `INVALID` / `UNKNOWN`: fail-closed without deleting the journal.
 */
export function recoverStoreTx(
  scope: string,
  { cwd, home, handlers = {} }: StoreScopeOptions & { handlers?: RecoverStoreTxHandlers } = {},
) {
  const tx = readPendingStoreTx(scope, { cwd, home })
  if (!tx) return { recovered: false, action: null, txId: null }
  if (tx.phase === 'committed') {
    if (typeof handlers.rollForward === 'function') handlers.rollForward(tx)
    finishStoreTx(scope, { cwd, home })
    return {
      recovered: true,
      action: 'rolled_forward',
      txId: tx.txId ?? null,
      op: tx.op ?? null,
      proposalId: tx.proposalId ?? null,
      proposalScope: tx.proposalScope ?? null,
    }
  }
  if (tx.phase === 'prepared') {
    if (typeof handlers.rollback === 'function') handlers.rollback(tx)
    finishStoreTx(scope, { cwd, home })
    return {
      recovered: true,
      action: 'rolled_back',
      txId: tx.txId ?? null,
      op: tx.op ?? null,
      proposalId: tx.proposalId ?? null,
      proposalScope: tx.proposalScope ?? null,
    }
  }
  throw new StoreRecoveryError(`transaction journal has unknown phase: ${JSON.stringify(tx.phase)}`, {
    txState: TX_STATES.UNKNOWN,
  })
}

/**
 * The user store aggregates memory from every repository on this machine, so
 * it is not world-readable: 0700 on the root keeps other accounts out of the
 * whole tree regardless of individual file modes. `initScope` used to be the
 * only place that set it, so `record`/`import` on a fresh machine created the
 * directory 0755 via umask and the comment there was not true until someone
 * ran `init`. Every creation path goes through these two lock helpers.
 *
 * Only a directory we create is chmodded: an existing store may have been made
 * read-only on purpose, and re-granting the owner write bit would silently
 * undo that (a 0555 user store must stay a permission error).
 */
function ensureStoreRoot(scope: string, root: string): void {
  const created = !exists(root)
  ensureDir(root)
  if (!created || scope !== 'user') return
  try {
    fs.chmodSync(root, 0o700)
  } catch {
    /* an fs that cannot chmod (or a root we do not own) is not fatal */
  }
}

export function initScope(scope: string, opts: StoreScopeOptions = {}): { created: boolean; root: string } {
  const paths = layout(scope, opts)
  const created = !exists(paths.root)
  for (const dir of [
    paths.root,
    paths.skills,
    paths.queue,
    paths.pending,
    paths.merged,
    paths.rejected,
    paths.rolledBack,
    paths.batches,
    paths.replayTasks,
    paths.replayRuns,
    paths.publishJobs,
    // Not created on purpose: an empty directory nobody writes is a promise
    // the store does not keep. `reports/` appears the first time something
    // writes into it, and `gc` treats a missing one as empty.
    paths.versions,
  ]) {
    ensureDir(dir)
  }
  if (!exists(paths.ledger)) writeText(paths.ledger, '', writeMode(scope))
  if (!exists(paths.memory)) writeText(paths.memory, '', writeMode(scope))
  if (scope !== 'builtin') ensureMachineIgnore(paths.root, scope)
  // The user store aggregates memory from every repository on this machine, so
  // it is not world-readable: 0700 on the root keeps other accounts out of the
  // whole tree regardless of individual file modes. A project store is meant to
  // be committed and shared, so its mode is left alone.
  if (scope === 'user') {
    try {
      fs.chmodSync(paths.root, 0o700)
    } catch {
      /* an fs that cannot chmod (or a root we do not own) is not fatal */
    }
  }
  return { created, root: paths.root }
}
