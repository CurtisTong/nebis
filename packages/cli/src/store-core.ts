/**
 * The store is plain files. No database, no daemon, no network.
 *
 * Layout, locking and initialization live in store-lock.mjs; memory in
 * store-memory.mjs. This module owns skills, queue, counter, batch, replay and
 * proposal state and re-exports the rest.
 */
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
  writeJson,
  writeJsonl,
  writeJsonAtomic,
  writeTextAtomic,
} from './util.js'
import {
  assertProposalId,
  assertProposalSkillName,
  assertReplayRunId,
  assertReplayTaskId,
  assertSkillBody,
  assertSkillFrontmatter,
  assertSkillName,
  assertVersionHash,
  ValidationError,
} from './validate.js'
import { refusalOf } from './refusal.js'
import {
  StoreRecoveryError,
  TX_STATES,
  appendLedger,
  assertLedgerWritable,
  fsyncDir,
  layout,
  writeMode,
  type StoreLayoutPaths,
  type StoreScopeOptions,
} from './store-lock.js'
import { LedgerWriteError, type FileModeOption } from './ledger.js'
import { replayDefinitionKey, replayRunDigest } from './replay-contract.js'
import { evidenceDigestOf, evidenceStatusOf, proposalDigestOf, snapshotEvidence } from './evidence-chain.js'
import { signQueueRecord } from './queue-auth.js'
import type { EvidenceUsageLike } from './evidence-chain.js'

export * from './store-lock.js'
export * from './store-memory.js'

/** Error shape reported through a store reader's `onError` callback. */
export interface StoreError {
  file: string
  message: string
  bucket?: string
}

export interface StoreReadOptions extends StoreScopeOptions {
  onError?: (err: StoreError) => void
}

export interface SkillRead {
  name: string
  file: string
  text: string
  hash: string
}

export interface WriteSkillOptions {
  reason?: string
  memoryIds?: string[]
  txId?: string
  eventId?: string
}

export interface SkillWriteRecord {
  ts: string
  scope: string
  event: string
  skill: string
  reason: string
  memoryIds?: string[]
  before: string | null
  after: string
}

export interface RemoveSkillOptions {
  reason?: string
  eventId?: string | null
  txId?: string | null
}

export interface RollbackSkillTxOptions {
  reason?: string
  txId?: string | null
  eventId?: string | null
}

export interface RestoreSkillOptions {
  reason?: string
}

export interface SkillVersionEntry {
  hash: string
  file: string
}

export interface SkillVersion {
  hash: string
  file: string
  text: string
  bytes: number
  restorable: boolean
  problems: string[]
}

/** A queued signal as `normalize` writes it, or an older permissive row. */
export interface QueueSignal {
  type?: string
  name?: string
  count?: number
  refs?: unknown[]
  categories?: Record<string, unknown>
  [key: string]: unknown
}

/** One queued observation row. Rows are payload-derived and untrusted. */
export interface QueueRecord {
  ts: string
  session: string
  tool?: string
  source?: string
  scope?: string
  project?: string | null
  cwd?: string
  outcome?: string
  signals?: QueueSignal[]
  tokens?: { in?: unknown; out?: unknown }
  billing?: unknown
  claude?: unknown
  id?: string
  event?: string
  kind?: string
  taskId?: string
  [key: string]: unknown
}

export interface CounterState {
  n: number
  since?: number | string | null
  updated?: string
  [key: string]: unknown
}

export interface BatchRecord {
  id: string
  created: string
  reason?: string
  since?: number | string | null
  records?: QueueRecord[]
  attempts?: number
  lastAttempt?: string | null
  submission?: { attempt?: number; ids?: string[] } | null
  closeReason?: string
  closedAt?: string
  produced?: number | null
  [key: string]: unknown
}

export interface BatchSummary {
  id: string | null
  created: string | null
  reason: string | null
  records: number
  attempts: number
  lastAttempt: string | null
  ageHours: number | null
}

export interface CloseBatchOptions {
  reason?: string
  produced?: number | null
}

export interface ReplayTask {
  id: string
  target?: string
  runs?: number
  cwd?: string
  baseline?: { cmd?: string; cwd?: string; [key: string]: unknown }
  candidate?: { cmd?: string; cwd?: string; [key: string]: unknown }
  [key: string]: unknown
}

export interface ReplayRun {
  id: string
  task?: string
  taskHash?: string
  target?: string | null
  targetHash?: string | null
  candidateHash?: string | null
  finished?: string
  started?: string
  verdict: string
  executor?: { type?: string; image?: string | null; network?: string | null; mount?: string | null; [key: string]: unknown } | null
  runs?: number
  runsRequested?: number
  runsOverridden?: boolean
  sigma?: number
  delta?: number
  se?: number
  minEffect?: number
  baseline?: { mean?: number; cmd?: string; [key: string]: unknown }
  candidate?: { mean?: number; cmd?: string; [key: string]: unknown }
  score?: unknown
  warnings?: unknown[]
  contract?: unknown
  evidence?: { policyHash?: unknown; [key: string]: unknown }
  input?: string
  policyHash?: string
  [key: string]: unknown
}

export interface SkillWriteLedgerRecord {
  skill?: string
  reason?: string
  before: string | null
  after: string
  [key: string]: unknown
}

/** One cited observation inside a stored proposal's `evidence` list. */
export interface ProposalEvidence {
  session?: unknown
  signal?: unknown
  step?: unknown
  taskId?: unknown
  at?: unknown
  [key: string]: unknown
}

/** A proposal record as stored in a bucket; fields mirror `types.ts` plus stored metadata. */
export interface StoredProposal {
  id: string
  target: string
  scope?: string
  kind?: string
  status?: string
  title?: string
  claim?: string
  body?: string
  patch?: { before?: string; after?: string }
  verification?: unknown
  knowledgeState?: unknown
  ts?: string
  action?: string
  memoryId?: string | null
  sourceMemoryId?: string | null
  baseHash?: string | null
  project?: string | null
  beforeHash?: string | null
  afterHash?: string | null
  evidence?: ProposalEvidence[]
  risk?: string
  escalate?: string[]
  reason?: string
  reasonCodes?: string[]
  reasonCategory?: string
  reasonSource?: string
  appliedAt?: string
  rejectedAt?: string
  rolledBackAt?: string
  policyHash?: string
  txId?: string
  eventId?: string
  memoryRollback?: { before?: string; after?: string } | null
  tags?: string[]
  when?: string | null
  notWhen?: string | null
  aliases?: string[] | null
  confidence?: string
  sources?: unknown[]
  beforeAfter?: unknown
  related?: unknown[]
  proposal?: string
  memory?: unknown
  stale?: boolean
  candidateVerified?: boolean | null
  replay?: { runId?: string; [key: string]: unknown } | null
  [key: string]: unknown
}

type ProposalDirs = Record<string, string>

export function proposalDirs(paths: StoreLayoutPaths): ProposalDirs {
  return paths as unknown as ProposalDirs
}

export function errorMessageOf(err: unknown): string {
  return (err as Error).message
}


/* ---------------------------------------------------------------- skills */

export function skillDir(scope: string, name: string, opts: StoreScopeOptions = {}): string {
  // A skill name becomes a directory name. The regex admits no separators or
  // dot-dot, so this is the one place traversal has to be stopped.
  assertSkillName(name)
  return path.join(layout(scope, opts).skills, name)
}

export function readSkill(scope: string, name: string, opts: StoreScopeOptions = {}): SkillRead | null {
  const file = path.join(skillDir(scope, name, opts), 'SKILL.md')
  if (!exists(file)) return null
  const text = fs.readFileSync(file, 'utf8')
  return { name, file, text, hash: sha256(text) }
}

/**
 * Directory names under `skills/`, with a symlinked directory followed.
 *
 * A symlinked skill directory is followed for the same reason `readSkill`
 * follows it: the kernel writes real directories, but sharing one skill between
 * stores by symlink is a reasonable thing for a user to do, and `skills` listing
 * nothing while `versions` worked was incoherent.
 *
 * One predicate, because `listSkills` and `orphanSkillDirs` were two copies of
 * it and would eventually disagree about what counts as a skill directory.
 */
function skillDirNames(scope: string, opts: StoreScopeOptions): string[] {
  const dir = layout(scope, opts).skills
  if (!exists(dir)) return []
  const names: string[] = []
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    let isDir = entry.isDirectory()
    if (!isDir && entry.isSymbolicLink()) {
      try {
        isDir = fs.statSync(path.join(dir, entry.name)).isDirectory()
      } catch {
        isDir = false
      }
    }
    if (isDir) names.push(entry.name)
  }
  return names.sort()
}

export function listSkills(scope: string, opts: StoreScopeOptions = {}): string[] {
  return skillDirNames(scope, opts).filter((name) => exists(path.join(layout(scope, opts).skills, name, 'SKILL.md')))
}

/**
 * Directories under `skills/` that hold no `SKILL.md`.
 *
 * `listSkills` filters them out, which is right — they are not skills — but a
 * hand-created directory or an interrupted write then leaves no trace anywhere:
 * `skills` is short by one and `doctor` says nothing.
 */
export function orphanSkillDirs(scope: string, opts: StoreScopeOptions = {}): string[] {
  const dir = layout(scope, opts).skills
  return skillDirNames(scope, opts).filter((name) => !exists(path.join(dir, name, 'SKILL.md')))
}

export function ledgerHasEventId(ledgerPath: string, eventId: unknown): boolean {
  if (typeof eventId !== 'string' || !eventId || !exists(ledgerPath)) return false
  try {
    return readJsonl<Record<string, unknown>>(ledgerPath).some((row) => row && row.eventId === eventId)
  } catch {
    return false
  }
}

export function writeBufferAtomicDurable(file: string, bytes: Buffer, mode: FileModeOption = {}): void {
  ensureDir(path.dirname(file))
  const tmp = `${file}.tmp-${process.pid}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`
  const fd = fs.openSync(tmp, 'w', mode.mode ?? 0o666)
  try {
    fs.writeSync(fd, bytes)
    fs.fsyncSync(fd)
  } finally {
    fs.closeSync(fd)
  }
  if (mode.mode !== undefined) fs.chmodSync(tmp, mode.mode)
  try {
    fs.renameSync(tmp, file)
  } catch (err) {
    try {
      fs.unlinkSync(tmp)
    } catch {
      /* best-effort cleanup of the temp file */
    }
    throw err
  }
  fsyncDir(path.dirname(file))
}

export function ledgerErrorCodeOf(err: unknown): 'ERR_LEDGER_TORN' | 'ERR_LEDGER_CORRUPT' | 'ERR_LEDGER_LOCK' | 'ERR_LEDGER_CHAIN' | 'ERR_LEDGER_IO' {
  return err instanceof LedgerWriteError ? err.code : 'ERR_LEDGER_IO'
}

function snapshotSkill(paths: StoreLayoutPaths, name: string, bytes: Buffer, mode: FileModeOption = {}): string {
  const hash = sha256Bytes(bytes).slice(0, 12)
  const file = path.join(paths.versions, name, `${hash}.md`)
  if (!exists(file)) writeBufferAtomicDurable(file, bytes, mode)
  else if (!fs.readFileSync(file).equals(bytes)) throw new Error(`version ${hash} of ${name} has conflicting bytes`)
  return hash
}

/**
 * Every write is hash-fenced and leaves a version behind, so a bad proposal
 * is always one command away from being undone.
 */
export function writeSkill(scope: string, name: string, text: string, { reason = 'update', memoryIds, txId, eventId }: WriteSkillOptions = {}, opts: StoreScopeOptions = {}): SkillWriteRecord {
  assertSkillBody(text, `${name} body`)
  // The body must be loadable and must name the skill it is stored under — the
  // same rule the proposal path enforces. Restoring a version that predates the
  // rule, or one copied in by hand, could otherwise write a `demo/SKILL.md` whose
  // frontmatter says `name: somethingelse`, and `export` would hand that to the
  // agent as `demo`.
  assertSkillFrontmatter(text, { expectedName: name, label: `${name} body` })
  const paths = layout(scope, opts)
  // Refuse a torn/invalid/damaged ledger before touching SKILL.md, so a ledger
  // failure cannot leave a live skill the audit trail cannot explain.
  assertLedgerWritable(scope, opts)
  const dir = skillDir(scope, name, opts)
  const file = path.join(dir, 'SKILL.md')
  ensureDir(dir)

  // Read and keep the previous body as bytes: decoding it to a string would
  // replace invalid sequences, so the version file would stop being a faithful
  // copy of what was there.
  const beforeBytes = exists(file) ? fs.readFileSync(file) : null
  const before = beforeBytes === null ? null : snapshotSkill(paths, name, beforeBytes, writeMode(scope))
  writeTextAtomic(file, text, { ...writeMode(scope), fsync: true })
  fsyncDir(dir)

  const record = {
    ts: nowIso(),
    scope,
    // Every other ledger event names itself (`proposal`, `memory:amend`, …);
    // a skill write was the one row a reader could not identify.
    event: 'skill:write',
    skill: name,
    reason,
    ...(memoryIds ? { memoryIds } : {}),
    ...(txId ? { txId } : {}),
    ...(eventId ? { eventId } : {}),
    before,
    after: sha256(text).slice(0, 12),
  }
  try {
    appendLedger(scope, record, opts)
  } catch (err) {
    // Put the store back the way it was before reporting the ledger failure.
    // A caller that cannot trust the ledger must not be left with a live body
    // (or a deleted one) that no ledger row explains.
    let compensationError: unknown = null
    try {
      if (beforeBytes === null) {
        if (exists(file)) fs.unlinkSync(file)
        try {
          fs.rmdirSync(dir)
        } catch {
          /* directory held other files; leave it */
        }
      } else {
        writeBufferAtomicDurable(file, beforeBytes, writeMode(scope))
      }
      fsyncDir(dir)
    } catch (compErr) {
      compensationError = compErr
    }
    if (compensationError) {
      throw new LedgerWriteError(
        ledgerErrorCodeOf(err),
        `${errorMessageOf(err)}; rollback of skill ${name} also failed (${errorMessageOf(compensationError)})`,
        { cause: err },
      )
    }
    throw err
  }
  return record
}

/**
 * Remove a generated skill (currently only `nebis-memory`). The previous body
 * is kept in versions/ first, so export is still reversible.
 */
export function removeSkill(scope: string, name: string, { reason = 'remove', eventId = null, txId = null }: RemoveSkillOptions = {}, opts: StoreScopeOptions = {}): { name: string; removed: boolean } | null {
  assertSkillName(name)
  const paths = layout(scope, opts)
  const dir = skillDir(scope, name, opts)
  if (!exists(dir)) return null
  assertLedgerWritable(scope, opts)
  const file = path.join(dir, 'SKILL.md')
  const previousBytes = exists(file) ? fs.readFileSync(file) : null
  if (previousBytes !== null) snapshotSkill(paths, name, previousBytes, writeMode(scope))
  fs.rmSync(dir, { recursive: true, force: true })
  fsyncDir(path.dirname(dir))
  if (!eventId || !ledgerHasEventId(paths.ledger, eventId)) {
    try {
      appendLedger(scope, {
        ts: nowIso(),
        scope,
        event: 'skill:removed',
        skill: name,
        reason,
        ...(txId ? { txId } : {}),
        ...(eventId ? { eventId } : {}),
      }, opts)
    } catch (err) {
      let compensationError: unknown = null
      if (previousBytes !== null) {
        try {
          ensureDir(dir)
          writeBufferAtomicDurable(file, previousBytes, writeMode(scope))
          fsyncDir(dir)
        } catch (compErr) {
          compensationError = compErr
        }
      }
      if (compensationError) {
        throw new LedgerWriteError(
          ledgerErrorCodeOf(err),
          `${errorMessageOf(err)}; restore of skill ${name} also failed (${errorMessageOf(compensationError)})`,
          { cause: err },
        )
      }
      throw err
    }
  }
  return { name, removed: true }
}

/**
 * Idempotent skill rollback for crash recovery of a `prepared` transaction.
 *
 * Unlike `writeSkill` / `removeSkill`, this never snapshots the aborted
 * uncommitted body into `versions/` (preserving existing rollback targets) and
 * skips both disk write and ledger append when the on-disk state already
 * matches `previousSkillText`.
 */
export function rollbackSkillTx(
  scope: string,
  name: string,
  previousSkillText: string | null,
  { reason = 'tx:crash-rollback', txId = null, eventId = null }: RollbackSkillTxOptions = {},
  opts: StoreScopeOptions = {},
): { changed: boolean; action: 'noop' | 'removed' | 'restored' } {
  assertSkillName(name)
  const paths = layout(scope, opts)
  const dir = skillDir(scope, name, opts)
  const file = path.join(dir, 'SKILL.md')
  const current = readSkill(scope, name, opts)
  if (previousSkillText === null) {
    if (current === null && !exists(dir)) return { changed: false, action: 'noop' }
    // Record the compensation before removing the directory. If recovery dies
    // between the two, the next attempt sees the eventId already recorded and
    // finishes the removal without duplicating the ledger row.
    if (!eventId || !ledgerHasEventId(paths.ledger, eventId)) {
      appendLedger(scope, {
        ts: nowIso(),
        scope,
        event: 'skill:removed',
        skill: name,
        reason,
        ...(txId ? { txId } : {}),
        ...(eventId ? { eventId } : {}),
      }, opts)
    }
    if (exists(dir)) {
      fs.rmSync(dir, { recursive: true, force: true })
      fsyncDir(path.dirname(dir))
    }
    return { changed: true, action: 'removed' }
  }
  if (typeof previousSkillText !== 'string') return { changed: false, action: 'noop' }
  if (current !== null && current.text === previousSkillText) {
    return { changed: false, action: 'noop' }
  }
  assertSkillBody(previousSkillText, `${name} body`)
  assertSkillFrontmatter(previousSkillText, { expectedName: name, label: `${name} body` })
  // Same write-ahead ordering as the remove path: the eventId makes a retry
  // finish the disk write without appending the compensation twice.
  if (!eventId || !ledgerHasEventId(paths.ledger, eventId)) {
    appendLedger(scope, {
      ts: nowIso(),
      scope,
      event: 'skill:write',
      skill: name,
      reason,
      before: current ? current.hash.slice(0, 12) : null,
      after: sha256(previousSkillText).slice(0, 12),
      ...(txId ? { txId } : {}),
      ...(eventId ? { eventId } : {}),
    }, opts)
  }
  ensureDir(dir)
  writeTextAtomic(file, previousSkillText, { ...writeMode(scope), fsync: true })
  fsyncDir(dir)
  return { changed: true, action: 'restored' }
}

/**
 * Restore a skill body from a version file. Used by `versions --restore` and by
 * proposal rollback; writeSkill() still versions the current body first.
 */
/**
 * Read a stored version's body without applying it.
 *
 * The escape hatch for a version that cannot be restored: a body written before
 * the frontmatter rule, or one whose name does not match its directory. The
 * operator can see exactly what is there, fix the frontmatter, and file a
 * proposal — which is the path that has a gate. Reading is not a write, so this
 * bypasses nothing.
 *
 * `problems` are reported rather than thrown: the whole point is to inspect a
 * version that `--restore` refuses.
 */
export function showVersion(scope: string, name: string, hash: string, opts: StoreScopeOptions = {}): SkillVersion | null {
  assertSkillName(name)
  assertVersionHash(hash)
  const file = path.join(layout(scope, opts).versions, name, `${hash}.md`)
  if (!exists(file)) return null
  const raw = fs.readFileSync(file)
  const problems: string[] = []
  try {
    assertSkillBody(raw, `version ${hash} of ${name}`)
  } catch (err) {
    problems.push(errorMessageOf(err))
  }
  const text = raw.toString('utf8')
  try {
    assertSkillFrontmatter(text, { expectedName: name, label: `version ${hash} of ${name}` })
  } catch (err) {
    problems.push(errorMessageOf(err))
  }
  const actual = sha256Bytes(raw).slice(0, 12)
  if (actual !== hash) problems.push(`version ${hash} of ${name} has a hash mismatch (found ${actual})`)
  return { hash, file, text, bytes: raw.length, restorable: problems.length === 0, problems }
}

export function restoreSkill(scope: string, name: string, hash: string, { reason = 'restore' }: RestoreSkillOptions = {}, opts: StoreScopeOptions = {}): { name: string; hash: string; skill: SkillWriteRecord } | null {
  const version = showVersion(scope, name, hash, opts)
  if (!version) return null
  if (!version.restorable) {
    throw new ValidationError(`${version.problems[0]} — inspect it with \`nebis versions ${name} --show ${hash}\``)
  }
  const skill = writeSkill(scope, name, version.text, { reason: `restore:${hash} (${reason})` }, opts)
  return { name, hash, skill }
}

/**
 * What counts as a stored version.
 *
 * One rule, used by `skillVersions`, `versions --restore` and `gc`: a 12-hex
 * name with a `.md` extension. `gc` used to prune any `.md` in a versions
 * directory (so a stray `notes.md` was deleted as if it were history) while
 * never touching a `…​.md`-less one, and `versions` hid everything that did not
 * match — two different answers to "is this ours".
 */
export const VERSION_FILE = /^[a-f0-9]{12}\.md$/

/**
 * Files this kernel writes into its history directories.
 *
 * `gc` used to prune *every* file in `replay/runs/` and `batches/`, so a
 * hand-written `notes.txt` or a copied `backup.json` was deleted as if it were
 * history. The names are the ids the validators already require, so the same
 * rule decides "ours" in the writer, the reader and the pruner.
 */
export const REPLAY_RUN_FILE = /^r-[a-z0-9][a-z0-9-]{0,63}\.json$/
export const BATCH_FILE = /^b-[a-z0-9][a-z0-9-]{0,63}\.json$/

/**
 * Files in a versions directory that this kernel did not write.
 *
 * Reported rather than deleted: a hand-copied backup is not history, and
 * removing it because of its name would be the same overreach in the other
 * direction.
 */
export function foreignVersionFiles(scope: string, name: string, opts: StoreScopeOptions = {}): string[] {
  assertSkillName(name)
  const dir = path.join(layout(scope, opts).versions, name)
  if (!exists(dir)) return []
  return fs
    .readdirSync(dir)
    .filter((file) => !VERSION_FILE.test(file))
    .sort()
}

export function skillVersions(scope: string, name: string, opts: StoreScopeOptions = {}): SkillVersionEntry[] {
  assertSkillName(name)
  const dir = path.join(layout(scope, opts).versions, name)
  if (!exists(dir)) return []
  return fs
    .readdirSync(dir)
    .filter((f) => f.endsWith('.md'))
    // `versions --restore` validates a 12-hex hash, so a file with any other
    // name is listed but can never be used. Showing it invites a command that
    // is guaranteed to fail.
    .filter((f) => VERSION_FILE.test(f))
    .map((f) => ({ hash: f.replace(/\.md$/, ''), file: path.join(dir, f) }))
    .sort()
}

