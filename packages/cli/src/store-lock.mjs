import fs from 'node:fs'
import path from 'node:path'
import {
  appendJsonl,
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
} from './util.mjs'
import { scopeRoot } from './scope.mjs'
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
} from './validate.mjs'
import { refusalOf } from './refusal.mjs'

/**
 * The store is plain files. No database, no daemon, no network.
 * Anything that the kernel cannot reconstruct from these files is not state.
 */

/** Private files for the user store (0700 root + 0600 files); project files keep the umask. */
export function writeMode(scope) {
  return scope === 'user' ? { mode: 0o600 } : {}
}

export function layout(scope, opts) {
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
function ensureMachineIgnore(root, scope = null) {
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
export function protectStats(dir) {
  const file = path.join(dir, '.gitignore')
  try { fs.writeFileSync(file, '*\n', { flag: 'wx', mode: 0o600 }) } catch (error) {
    if (error.code !== 'EEXIST' || !fs.lstatSync(file).isFile()) throw error
  }
}

/** Serialize read-modify-write sequences for one scope. */
export function withStoreLock(scope, fn, opts = {}) {
  const paths = layout(scope, opts)
  ensureStoreRoot(scope, paths.root)
  return withFileLock(path.join(paths.root, '.lock'), fn, opts)
}

export function acquireStoreLock(scope, opts = {}) {
  const paths = layout(scope, opts)
  ensureStoreRoot(scope, paths.root)
  return acquireFileLock(path.join(paths.root, '.lock'), opts)
}

/* ----------------------------------------------------- store tx journal */

export class StoreRecoveryError extends Error {
  constructor(message, options) {
    super(message, options)
    this.name = 'StoreRecoveryError'
  }
}

export function validateStoreTx(tx) {
  if (!tx || typeof tx !== 'object' || Array.isArray(tx)) {
    throw new StoreRecoveryError('transaction journal is invalid: expected a JSON object')
  }
  if (!['prepared', 'committed'].includes(tx.phase)) {
    throw new StoreRecoveryError(`transaction journal has unknown phase: ${JSON.stringify(tx.phase)}`)
  }
  if (typeof tx.txId !== 'string' || tx.txId.trim() === '') {
    throw new StoreRecoveryError('transaction journal is missing a valid txId')
  }
  if (tx.op !== 'proposal.accept') {
    throw new StoreRecoveryError(`transaction journal has unsupported op: ${JSON.stringify(tx.op)}`)
  }
  return tx
}

export function txJournalPath(scope, opts = {}) {
  return path.join(layout(scope, opts).root, '.tx', 'active.json')
}

export function readPendingStoreTx(scope, opts = {}) {
  const file = txJournalPath(scope, opts)
  if (!exists(file)) return null
  let parsed
  try {
    parsed = readJson(file)
  } catch (error) {
    throw new StoreRecoveryError(`transaction journal is corrupted (${error.message}); inspect ${file} before retrying`, {
      cause: error,
    })
  }
  return validateStoreTx(parsed)
}

/**
 * Guard non-proposal write paths from mutating a store that still has an
 * unfinished or corrupted transaction journal left behind by a prior crash.
 */
export function assertNoPendingStoreTx(scope, opts = {}) {
  const tx = readPendingStoreTx(scope, opts)
  if (!tx) return null
  throw new StoreRecoveryError(
    `unfinished store transaction ${tx.txId} (${tx.phase}, proposal ${tx.proposalId ?? 'unknown'}) in ${scope} scope; ` +
      'run `nebis proposal accept` or inspect .tx/active.json before writing',
  )
}

export function beginStoreTx(scope, record, opts = {}) {
  const file = txJournalPath(scope, opts)
  const tx = {
    txId: `tx-${Date.now().toString(36)}-${process.pid}-${Math.random().toString(36).slice(2, 6)}`,
    phase: 'prepared',
    startedAt: nowIso(),
    ...record,
  }
  validateStoreTx(tx)
  writeJsonAtomic(file, tx, writeMode(scope))
  return tx
}

export function commitStoreTx(scope, patch = {}, opts = {}) {
  const file = txJournalPath(scope, opts)
  const current = readPendingStoreTx(scope, opts) ?? {
    txId: `tx-${Date.now().toString(36)}-${process.pid}-${Math.random().toString(36).slice(2, 6)}`,
    startedAt: nowIso(),
  }
  const updated = {
    ...current,
    ...patch,
    phase: 'committed',
    committedAt: nowIso(),
  }
  validateStoreTx(updated)
  writeJsonAtomic(file, updated, writeMode(scope))
  return updated
}

export function finishStoreTx(scope, opts = {}) {
  const file = txJournalPath(scope, opts)
  try {
    if (exists(file)) fs.unlinkSync(file)
  } catch {
    /* already cleaned */
  }
}

/**
 * Recover a store transaction left behind by a crashed writer (SIGKILL / power
 * loss). Callers must hold the store lock before invoking this.
 *
 *   - `prepared`: main artifact write may be partial or uncommitted -> run
 *     `rollback(tx)` to restore the prior state, then clear the journal.
 *   - `committed`: main artifact landed, settle (moveProposal/ledger) may be
 *     incomplete -> run `rollForward(tx)` idempotently, then clear the journal.
 */
export function recoverStoreTx(scope, { cwd, home, handlers = {} } = {}) {
  const tx = readPendingStoreTx(scope, { cwd, home })
  if (!tx) return { recovered: false, action: null, txId: null }
  if (tx.phase === 'committed') {
    if (typeof handlers.rollForward === 'function') handlers.rollForward(tx)
    finishStoreTx(scope, { cwd, home })
    return { recovered: true, action: 'rolled_forward', txId: tx.txId ?? null }
  }
  if (typeof handlers.rollback === 'function') handlers.rollback(tx)
  finishStoreTx(scope, { cwd, home })
  return { recovered: true, action: 'rolled_back', txId: tx.txId ?? null }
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
function ensureStoreRoot(scope, root) {
  const created = !exists(root)
  ensureDir(root)
  if (!created || scope !== 'user') return
  try {
    fs.chmodSync(root, 0o700)
  } catch {
    /* an fs that cannot chmod (or a root we do not own) is not fatal */
  }
}

export function initScope(scope, opts = {}) {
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
