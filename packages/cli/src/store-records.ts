/**
 * Queue, counter, reflection batch, replay task/run, and proposal persistence.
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
  today,
  writeJson,
  writeJsonAtomic,
} from './util.js'
import {
  assertProposalId,
  assertProposalSkillName,
  assertReplayRunId,
  assertReplayTaskId,
  assertSkillName,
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
  type StoreScopeOptions,
} from './store-lock.js'
import { LedgerWriteError } from './ledger.js'
import { replayDefinitionKey, replayRunDigest } from './replay-contract.js'
import { evidenceDigestOf, evidenceStatusOf, proposalDigestOf, snapshotEvidence } from './evidence-chain.js'
import { signQueueRecord } from './queue-auth.js'
import type { EvidenceUsageLike } from './evidence-chain.js'
import {
  errorMessageOf,
  ledgerErrorCodeOf,
  proposalDirs,
  writeBufferAtomicDurable,
  type BatchRecord,
  type BatchSummary,
  type CloseBatchOptions,
  type CounterState,
  type QueueRecord,
  type ReplayRun,
  type ReplayTask,
  type SkillWriteLedgerRecord,
  type StoreReadOptions,
  type StoredProposal,
} from './store-core.js'

/* ---------------------------------------------------------------- queue */

export function appendQueue(scope: string, record: unknown, opts: StoreScopeOptions = {}): string {
  const paths = layout(scope, opts)
  const restoreJournal = path.join(paths.root, '.restore-journal', 'active.json')
  if (exists(restoreJournal)) {
    throw new StoreRecoveryError(
      `unfinished restore journal at ${restoreJournal} in ${scope} scope; ` +
        'run `nebis doctor --recover-tx --write` before writing to the queue',
      { txState: TX_STATES.VALID },
    )
  }
  const rec = record && typeof record === 'object' && !Array.isArray(record) ? (record as Record<string, unknown>) : null
  // Native-hook records written through `nebis hook` are signed with a
  // dedicated per-host key (`.host-keys/<tool>.key`) so host identities are
  // cryptographically distinct from the store-wide key used by other sources.
  const signed = rec
    ? signQueueRecord(paths.root, rec, { useHostKey: rec.source === 'native-hook' })
    : record
  return appendJsonl(path.join(paths.queue, `${today()}.jsonl`), signed, writeMode(scope))
}

export function readQueue(scope: string, date: string = today(), opts: StoreScopeOptions = {}): QueueRecord[] {
  return readJsonl<QueueRecord>(path.join(layout(scope, opts).queue, `${date}.jsonl`))
}

/**
 * All queued records at or after a timestamp, across day files.
 *
 * The first version only read today's file, so a failure at 23:50 followed by
 * five clean tasks after midnight was silently dropped and the counter reset.
 * The window is a time range, not a filename.
 */
export function readQueueSince(scope: string, sinceMs: number, opts: StoreReadOptions = {}): QueueRecord[] {
  const dir = layout(scope, opts).queue
  if (!exists(dir)) return []
  const records: QueueRecord[] = []
  // Day files are named by UTC date (`today()`); a file older than the day
  // before the window cannot hold a row at or after it. One day of slack
  // covers a payload timestamp that crosses midnight relative to the file
  // name. Non-date names (hand-written fixtures, legacy files) are still read.
  const floorDay = Number.isFinite(sinceMs) ? new Date(sinceMs - 86400000).toISOString().slice(0, 10) : null
  for (const file of fs.readdirSync(dir).filter((f) => f.endsWith('.jsonl'))) {
    const dated = /^(\d{4}-\d{2}-\d{2})\.jsonl$/.exec(file)
    if (floorDay !== null && dated && dated[1] < floorDay) continue
    const full = path.join(dir, file)
    let rows: QueueRecord[]
    try {
      rows = readJsonl<QueueRecord>(full)
    } catch (err) {
      // One torn day must not stop the loop. `record` and `reflect` read the whole
      // queue, so a single malformed line in an old file used to make the front
      // door of the loop fail — and `status`/`doctor` with it. The file is named
      // and skipped; its rows are lost, which is what "unreadable" means.
      if (typeof opts.onError === 'function') opts.onError({ file: full, message: errorMessageOf(err) })
      else throw err
      continue
    }
    for (const record of rows) {
      const ts = new Date(record?.ts).getTime()
      if (!Number.isFinite(ts)) {
        opts.onError?.({ file: full, message: 'invalid queue timestamp' })
        continue
      }
      if (ts >= sinceMs) records.push(record)
    }
  }
  return records.sort((a, b) => String(a.ts).localeCompare(String(b.ts)))
}

/**
 * Every queued row, whatever its timestamp.
 *
 * `readQueueSince` answers "what happened in this window"; this answers "has this
 * session been seen at all", which must not depend on the row being recent or
 * its `ts` being parseable.
 */
export function readQueueRows(scope: string, opts: StoreScopeOptions = {}): QueueRecord[] {
  const dir = layout(scope, opts).queue
  if (!exists(dir)) return []
  const rows: QueueRecord[] = []
  for (const file of fs.readdirSync(dir).filter((name) => name.endsWith('.jsonl'))) {
    try {
      rows.push(...readJsonl<QueueRecord>(path.join(dir, file)))
    } catch {
      /* a torn queue vouches for nothing; the caller decides what to report */
    }
  }
  return rows
}

/**
 * Queue rows with the day file they came from.
 *
 * Evidence snapshots record the queue day so retention can be explained later:
 * after `gc` removes a day file, `evidenceStatus` says `pruned-by-retention`
 * instead of pretending the observation was never seen. The plain row list
 * above remains the API for callers that only ask "was this session seen".
 */
export function readQueueRowEntries(
  scope: string,
  opts: StoreScopeOptions = {},
): Array<{ day: string; file: string; record: QueueRecord }> {
  const dir = layout(scope, opts).queue
  if (!exists(dir)) return []
  const entries: Array<{ day: string; file: string; record: QueueRecord }> = []
  for (const name of fs.readdirSync(dir).filter((entry) => entry.endsWith('.jsonl'))) {
    const full = path.join(dir, name)
    const day = name.replace(/\.jsonl$/, '')
    try {
      for (const record of readJsonl<QueueRecord>(full)) entries.push({ day, file: full, record })
    } catch {
      /* a torn queue vouches for nothing; the caller decides what to report */
    }
  }
  return entries
}

/**
 * Queue days that `gc` recorded as pruned.
 *
 * Read from the append-only ledger: `gc:queue-pruned` rows name the date and the
 * retention window that removed it, so a missing observation can be explained
 * as retention rather than silently changing from "observed" to "unseen".
 */
export function readQueuePruneDates(scope: string, opts: StoreScopeOptions = {}): string[] {
  const paths = layout(scope, opts)
  if (!exists(paths.ledger)) return []
  try {
    const dates = new Set<string>()
    for (const row of readJsonl<Record<string, unknown>>(paths.ledger)) {
      if (!row || row.event !== 'gc:queue-pruned') continue
      if (typeof row.date === 'string' && row.date !== '') dates.add(row.date)
      if (Array.isArray(row.dates)) {
        for (const date of row.dates) if (typeof date === 'string' && date !== '') dates.add(date)
      }
    }
    return [...dates].sort()
  } catch {
    return []
  }
}

export function bumpCounter(scope: string, opts: StoreReadOptions = {}): CounterState {
  const paths = layout(scope, opts)
  // `since` is not stamped at first record: the record was appended just before
  // this call, so "now" would exclude it from its own reflection window. A new
  // counter starts at epoch; a reset writes an explicit timestamp.
  // A torn counter is rewritten whole just below, so reading it tolerantly here
  // both keeps the caller working and heals the file. A silent reset is not
  // acceptable though — the caller reports `onError` through its own channel.
  const current = readCounter(scope, { ...opts, onError: opts.onError ?? (() => {}) })
  current.n = (current.n ?? 0) + 1
  if (current.since === undefined || current.since === null) current.since = 0
  current.updated = nowIso()
  writeJsonAtomic(paths.counter, current, writeMode(scope))
  return current
}

/**
 * The reflection counter.
 *
 * A torn file must not stop the loop: `record` reads this before deciding
 * whether a batch is due. It is derived state — the queue is the record of what
 * happened — so a caller may pass `onError` and receive a fresh counter, which
 * `bumpCounter` then rewrites whole (healing it). Without `onError` the error
 * still propagates, because a silent reset would skip a reflection.
 */
export function readCounter(scope: string, opts: StoreReadOptions = {}): CounterState {
  const file = layout(scope, opts).counter
  try {
    return readJson<CounterState>(file, { n: 0 })
  } catch (err) {
    if (typeof opts.onError === 'function') {
      opts.onError({ file, message: errorMessageOf(err) })
      return { n: 0 }
    }
    throw err
  }
}

export function resetCounter(scope: string, opts: StoreScopeOptions = {}): { n: number; since: string; updated: string } {
  const paths = layout(scope, opts)
  const next = { n: 0, since: nowIso(), updated: nowIso() }
  writeJsonAtomic(paths.counter, next, writeMode(scope))
  return next
}

/* ----------------------------------------------------------- reflection */

/**
 * The durable "reflection is due" marker. One open batch per scope.
 *
 * The counter says how many tasks accumulated. The batch says what those tasks
 * were, so a reflection run does not have to re-read queue files that may have
 * rotated, crossed midnight, or been pruned. A batch stays open until an agent
 * (or a human) closes it with `nebis reflect --done`.
 */
export function readBatch(scope: string, opts: StoreReadOptions = {}): BatchRecord | null {
  const file = layout(scope, opts).batch
  try {
    return readJson<BatchRecord | null>(file, null)
  } catch (err) {
    // "Is a batch open?" cannot be answered from a torn file. Treating it as
    // absent lets a new window form (writeBatch rewrites the file whole, so it
    // heals), while the caller reports that it happened.
    if (typeof opts.onError === 'function') {
      opts.onError({ file, message: errorMessageOf(err) })
      return null
    }
    throw err
  }
}

export function writeBatch<T extends BatchRecord>(scope: string, batch: T, opts: StoreScopeOptions = {}): T {
  const paths = layout(scope, opts)
  writeJsonAtomic(paths.batch, batch, writeMode(scope))
  return batch
}

/** What a batch id may be. `reflect --done` refuses anything else as corrupt. */
export const BATCH_ID = /^b-[a-z0-9-]+$/

/**
 * How long the open batch has waited. A batch is only closed by
 * `nebis reflect --done`, so an open one never expires on its own: showing the
 * age is what turns "due" into "stuck since Tuesday".
 */
export function batchAge(batch: unknown, now: number = Date.now()): { hours: number; days: number; label: string } | null {
  const created = Date.parse((batch as { created?: string } | null | undefined)?.created ?? '')
  if (!Number.isFinite(created)) return null
  const hours = Math.max(0, Math.floor((now - created) / 3600000))
  return { hours, days: Math.floor(hours / 24), label: hours < 24 ? `${hours}h` : `${Math.floor(hours / 24)}d` }
}

/**
 * A compact view of the open batch, for `status`, `doctor` and `report`. Full
 * records stay in batch.json.
 *
 * `ageHours` lives here rather than at each call site: `doctor` added it and
 * `status --json` did not, so the two machine views of the same batch disagreed
 * about the one number that says whether the loop is stalled. `now` is a
 * parameter for the same reason: a report written against a stated date must
 * not read the wall clock a second time.
 */
export function summarizeBatch(batch: unknown, now: number = Date.now()): BatchSummary | null {
  if (!batch) return null
  const row = batch as BatchRecord
  return {
    id: row.id ?? null,
    created: row.created ?? null,
    reason: row.reason ?? null,
    records: Array.isArray(row.records) ? row.records.length : 0,
    attempts: row.attempts ?? 0,
    lastAttempt: row.lastAttempt ?? null,
    ageHours: batchAge(row, now)?.hours ?? null,
  }
}

export function closeBatch(scope: string, { reason = 'done', produced = null }: CloseBatchOptions = {}, opts: StoreScopeOptions = {}): BatchRecord | null {
  const paths = layout(scope, opts)
  const batch = readJson<BatchRecord | null>(paths.batch, null)
  if (!batch) return null
  ensureDir(paths.batches)
  writeJson(path.join(paths.batches, `${batch.id}.json`), {
    ...batch,
    closedAt: nowIso(),
    closeReason: reason,
    // How many proposals came out of this batch. A batch closed with zero means
    // the loop read the observations and produced nothing, which is the failure
    // nobody would otherwise notice.
    ...(produced === null ? {} : { produced }),
  }, writeMode(scope))
  fs.unlinkSync(paths.batch)
  appendLedger(scope, {
    ts: nowIso(),
    scope,
    event: 'reflect:done',
    id: batch.id,
    reason,
  }, opts)
  return batch
}

/* ----------------------------------------------------------------- replay */

export function readReplayTask(scope: string, id: unknown, opts: StoreScopeOptions = {}): ReplayTask | null {
  const taskId = assertReplayTaskId(id)
  return readJson<ReplayTask | null>(path.join(layout(scope, opts).replayTasks, `${taskId}.json`), null)
}

/** Distinguish a deleted card from an unreadable or invalid one for the replay gate. */
export function readReplayTaskStatus(
  scope: string,
  id: unknown,
  opts: StoreScopeOptions = {},
): { status: 'ok' | 'missing' | 'unreadable' | 'invalid'; task?: ReplayTask } {
  let taskId: string
  try {
    taskId = assertReplayTaskId(id)
  } catch {
    return { status: 'invalid' }
  }
  const file = path.join(layout(scope, opts).replayTasks, `${taskId}.json`)
  if (!exists(file)) return { status: 'missing' }
  try {
    const task = readJson<ReplayTask | null>(file, null)
    return task ? { status: 'ok', task } : { status: 'missing' }
  } catch {
    return { status: 'unreadable' }
  }
}

export function listReplayTasks(scope: string, opts: StoreReadOptions = {}): ReplayTask[] {
  const dir = layout(scope, opts).replayTasks
  if (!exists(dir)) return []
  const tasks: ReplayTask[] = []
  for (const file of fs.readdirSync(dir).filter((name) => name.endsWith('.json'))) {
    const full = path.join(dir, file)
    try {
      const parsed = readJson<ReplayTask | null>(full)
      if (parsed) tasks.push(parsed)
    } catch (err) {
      // Same rule as proposals: one torn task file must not hide the others.
      if (typeof opts.onError === 'function') opts.onError({ file: full, message: errorMessageOf(err) })
    }
  }
  return tasks.sort((a, b) => String(a.id).localeCompare(String(b.id)))
}

export function readReplayRun(scope: string, id: unknown, opts: StoreScopeOptions = {}): ReplayRun | null {
  const runId = assertReplayRunId(id)
  return readJson<ReplayRun | null>(path.join(layout(scope, opts).replayRuns, `${runId}.json`), null)
}

export function writeReplayRun(scope: string, run: ReplayRun, opts: StoreScopeOptions = {}): string {
  assertReplayRunId(run.id)
  const file = path.join(layout(scope, opts).replayRuns, `${run.id}.json`)
  // The digest binds the whole recorded run (including the measured samples and
  // the verdict); the ledger carries the same value so a later edit to the run
  // file is visible at the gate.
  const runDigest = replayRunDigest(run)
  run.runDigest = runDigest
  writeJsonAtomic(file, run, writeMode(scope))
  appendLedger(scope, {
    ts: nowIso(),
    scope,
    event: 'replay:run',
    id: run.id,
    task: run.task,
    verdict: run.verdict,
    // Which measurement the run belongs to, so the ledger can be grouped after
    // `replay/runs/` has pruned the file: the ledger has no retention and is the
    // only place a cross-window attempt count can come from. Written only when the
    // run records the field — an old run's missing `targetHash` means
    // "unverifiable", and `null` in the ledger would mean "measured no body",
    // which is a different claim.
    ...(typeof run.taskHash === 'string' ? { taskHash: run.taskHash } : {}),
    ...(Object.prototype.hasOwnProperty.call(run, 'candidateHash') ? { candidateHash: run.candidateHash } : {}),
    ...(Object.prototype.hasOwnProperty.call(run, 'targetHash') ? { targetHash: run.targetHash } : {}),
    ...(typeof run.evidence?.policyHash === 'string' ? { policyHash: run.evidence.policyHash } : {}),
    runDigest,
    ...(typeof run.taskDigest === 'string' ? { taskDigest: run.taskDigest } : {}),
    ...(typeof run.candidateDigest === 'string' ? { candidateDigest: run.candidateDigest } : {}),
    ...(typeof run.inputDigestAfter === 'string'
      ? { inputDigest: run.inputDigestAfter }
      : typeof run.inputDigestBefore === 'string'
        ? { inputDigest: run.inputDigestBefore }
        : {}),
    ...(typeof run.runs === 'number' ? { runs: run.runs } : {}),
    ...(typeof run.score === 'string' ? { score: run.score } : {}),
    definitionHash: replayDefinitionKey(run),
  }, opts)
  return file
}

/**
 * The append-only ledger rows that describe replay runs. Used by the gate and
 * the selection guard so deleting a run file does not erase the attempt count.
 * A torn ledger is reported through `onError` and returns no rows; callers that
 * need fail-closed selection treat the error as unreadable history.
 */
export function readReplayLedgerRuns(
  scope: string,
  opts: StoreReadOptions = {},
): Record<string, unknown>[] {
  const paths = layout(scope, opts)
  if (!exists(paths.ledger)) return []
  try {
    return readJsonl<Record<string, unknown>>(paths.ledger).filter(
      (row) => row && typeof row === 'object' && row.event === 'replay:run',
    )
  } catch (err) {
    opts.onError?.({ file: paths.ledger, message: (err as Error).message })
    return []
  }
}

export function listReplayRuns(scope: string, opts: StoreReadOptions = {}): ReplayRun[] {
  const dir = layout(scope, opts).replayRuns
  if (!exists(dir)) return []
  const runs: ReplayRun[] = []
  for (const file of fs.readdirSync(dir).filter((name) => name.endsWith('.json'))) {
    const full = path.join(dir, file)
    try {
      const parsed = readJson<ReplayRun | null>(full)
      if (parsed) runs.push(parsed)
    } catch (err) {
      if (typeof opts.onError === 'function') opts.onError({ file: full, message: errorMessageOf(err) })
    }
  }
  return runs.sort((a, b) => String(a.finished ?? a.id).localeCompare(String(b.finished ?? b.id)))
}

/* ------------------------------------------------------------ proposals */

/**
 * The ledger record written when a proposal was applied. Older merged
 * proposals predate beforeHash/afterHash on the proposal itself; their ledger
 * record is the fallback for rollback.
 */
export function findSkillWrite(scope: string, proposalId: unknown, opts: StoreScopeOptions = {}): SkillWriteLedgerRecord | null {
  const id = assertProposalId(proposalId)
  const paths = layout(scope, opts)
  if (!exists(paths.ledger)) return null
  const records = readJsonl<SkillWriteLedgerRecord>(paths.ledger)
  for (let i = records.length - 1; i >= 0; i -= 1) {
    const record = records[i]
    if (record && record.skill && record.reason === `proposal:${id}`) return record
  }
  return null
}

export function writeProposal(
  scope: string,
  proposal: Record<string, unknown>,
  opts: StoreScopeOptions & { observed?: EvidenceUsageLike | null } = {},
): StoredProposal {
  if (opts === null || typeof opts !== 'object') {
    throw new TypeError('writeProposal options must be an object with an explicit cwd for project scope')
  }
  const paths = layout(scope, opts)
  // `ts` is part of the schema and was never set: the file mtime is not part of
  // the record, so a proposal had no creation time anyone could read.
  const p: Record<string, unknown> = { ts: proposal.ts ?? nowIso(), ...proposal, status: proposal.status ?? 'proposed' }
  // Freeze what the proposal cites when the caller supplied the retained queue.
  // `propose --file` builds this itself; the other writers (reflect, governance,
  // corrections, import) go through here so a new proposal always carries a
  // snapshot instead of silently becoming legacy.
  if (
    !Array.isArray(p.evidenceSnapshot) &&
    Array.isArray(p.evidence) &&
    (p.evidence as unknown[]).length > 0 &&
    opts.observed
  ) {
    const snapshot = snapshotEvidence(p, opts.observed, { proposalScope: scope, cwd: opts.cwd })
    p.evidenceSnapshot = snapshot
    p.evidenceDigest = evidenceDigestOf(snapshot)
    if (typeof p.evidenceStatusAtPropose !== 'string') {
      p.evidenceStatusAtPropose = evidenceStatusOf(p, opts.observed, { proposalScope: scope, cwd: opts.cwd }).status
    }
  }
  delete p.memoryRollback
  delete p.sourceMemoryId
  // The id is a filename stem. Validation here is a second line of defence:
  // cmdPropose already checked the same thing, but writeProposal is also
  // reachable from tests and future callers.
  const id = assertProposalId(p.id)
  if (p.scope === 'skill') assertProposalSkillName(p.target)
  // Fail before writing a pending file the ledger cannot record.
  assertLedgerWritable(scope, opts)
  const file = path.join(paths.pending, `${id}.json`)
  const previousBytes = exists(file) ? fs.readFileSync(file) : null
  writeJson(file, p, { ...writeMode(scope), fsync: true })
  fsyncDir(paths.pending)
  const frozenEvidenceDigest = typeof p.evidenceDigest === 'string'
    ? p.evidenceDigest
    : Array.isArray(p.evidenceSnapshot)
      ? evidenceDigestOf(p.evidenceSnapshot as never)
      : null
  try {
    appendLedger(scope, {
      ts: nowIso(),
      scope,
      event: 'proposal',
      id,
      risk: p.risk,
      // The review decision is recorded in the hash-chained ledger, not only in
      // the proposal file: editing a proposal after it was filed must be visible
      // when `audit` recomputes the digest. `ts`/`status` are excluded because
      // the bucket changes on every move.
      proposalDigest: proposalDigestOf(p),
      ...(frozenEvidenceDigest ? { evidenceDigest: frozenEvidenceDigest } : {}),
      ...(typeof p.evidenceStatusAtPropose === 'string' ? { evidenceStatusAtPropose: p.evidenceStatusAtPropose } : {}),
    }, opts)
  } catch (err) {
    // The ledger append is the commit point for a new proposal: if it failed
    // and did not land, put the pending file back (or remove the one just
    // written) so a retry does not meet a pending proposal with no audit row.
    let landed = false
    try {
      landed = readJsonl<Record<string, unknown>>(paths.ledger).some((row) => row && row.event === 'proposal' && row.id === id)
    } catch {
      landed = false
    }
    if (!landed) {
      try {
        if (previousBytes !== null) writeBufferAtomicDurable(file, previousBytes, writeMode(scope))
        else if (exists(file)) fs.unlinkSync(file)
        fsyncDir(paths.pending)
      } catch {
        /* keep the original ledger error; the pending copy is visible for manual repair */
      }
    }
    throw err
  }
  return p as StoredProposal
}

/**
 * List one proposal bucket.
 *
 * A single unreadable file used to throw and take down every command that
 * lists proposals — `proposal list`, `proposal show`, `doctor`. One torn file
 * must not hide the readable ones; callers that care pass `onError` and report
 * the file by name.
 */
export function listProposals(scope: string, bucket: string = 'pending', opts: StoreReadOptions = {}): StoredProposal[] {
  const dir = proposalDirs(layout(scope, opts))[bucket === 'rolled_back' ? 'rolledBack' : bucket]
  if (!exists(dir)) return []
  const proposals: StoredProposal[] = []
  for (const name of fs.readdirSync(dir).filter((f) => f.endsWith('.json'))) {
    const file = path.join(dir, name)
    try {
      const parsed = readJson<StoredProposal | null>(file)
      if (parsed) proposals.push(parsed)
    } catch (err) {
      if (typeof opts.onError === 'function') opts.onError({ file, bucket, message: errorMessageOf(err) })
    }
  }
  return proposals
}

/**
 * How many proposals were written at or after a moment, whichever bucket they
 * ended in — and how many could not be placed.
 *
 * `reflect --done` records `produced` as the batch's own count, and `report`
 * shows it beside a batch that is still open: the question is whether the loop
 * turned observations into a decision, not whether a human accepted it. One
 * definition, because two would answer "this batch produced nothing"
 * differently the day one of them changed. `null` when the moment is unknown —
 * an unparseable `created` is not "none". A proposal whose `ts` cannot be read
 * is counted in `unknown` rather than in either: "written before the batch
 * opened" and "written after it" are different answers, and a file that cannot
 * say which must not be given one silently. The timestamp is read the way
 * `reflect --done` has always read it, so this helper changes no count it
 * used to make.
 */
export function proposalsSince(proposals: readonly StoredProposal[], openedAt: number): { produced: number; unknown: number } | null {
  if (!Number.isFinite(openedAt)) return null
  let produced = 0
  let unknown = 0
  for (const proposal of proposals) {
    const when = Date.parse(proposal?.ts ?? '')
    if (!Number.isFinite(when)) unknown += 1
    else if (when >= openedAt) produced += 1
  }
  return { produced, unknown }
}

/**
 * The bucket timestamp, stamped by the mover rather than by each caller.
 *
 * `appliedAt` was recorded at the one accept site; `rolledBackAt` and
 * `rejectedAt` were not recorded anywhere, so "when was this decided" was only
 * answerable from the ledger — and `proposal show` could print nothing for it.
 * Seven call sites move a proposal to `rejected`; a timestamp that has to be
 * remembered at each of them will be forgotten at the eighth.
 */
function decidedAt(to: string, extra: Record<string, unknown>): Record<string, string> {
  if (to === 'merged' && !extra.appliedAt) return { appliedAt: nowIso() }
  if (to === 'rejected' && !extra.rejectedAt) return { rejectedAt: nowIso() }
  if (to === 'rolled_back' && !extra.rolledBackAt) return { rolledBackAt: nowIso() }
  return {}
}

/**
 * The refusal code, stamped where the decision is made rather than at each site.
 *
 * Nine call sites move a proposal to `rejected/` (and a tenth is a human running
 * `proposal reject`). A field every caller has to remember is a field the tenth
 * caller forgets, which is the same argument `decidedAt` above is written from.
 * Derivation lives in `refusal.mjs` so a reader of an old proposal, which has no
 * stamp, gets the identical answer.
 */
function refusalStamp(to: string, extra: Record<string, unknown>): Record<string, string> {
  if (to !== 'rejected') return {}
  const source = extra.reasonSource === 'human' ? 'human' : 'kernel'
  const { code, category } = refusalOf(extra.reason, { source })
  return {
    ...(extra.reasonCode ? {} : { reasonCode: code }),
    ...(extra.reasonCategory ? {} : { reasonCategory: category }),
    ...(extra.reasonSource ? {} : { reasonSource: source }),
  }
}

/**
 * Move a proposal between buckets. The destination is written before the
 * source is unlinked, so a crash can leave the id in both buckets; that is
 * recoverable (the duplicate is visible) whereas unlinking first would lose
 * the proposal. `propose` and `proposal accept` refuse an id that already sits
 * in a settled bucket, which is what stops the duplicate from applying twice.
 */
function ledgerHasEventId(ledgerPath: string, eventId: unknown): boolean {
  if (!eventId || !exists(ledgerPath)) return false
  try {
    return readJsonl<Record<string, unknown>>(ledgerPath).some((row) => row && row.eventId === eventId)
  } catch {
    return false
  }
}

/**
 * The decision fields a `proposal:<bucket>` ledger row carries.
 *
 * Derived from the settled proposal file rather than from caller arguments, so
 * every move (accept, reject, rollback, crash recovery) records the same facts:
 * the digest that detects later edits, the evidence digest, the replay run,
 * before/after hashes, the merged memory id and whether a human forced it.
 */
function decisionLedgerFields(proposal: Record<string, unknown>): Record<string, unknown> {
  const replay = proposal.replay as { runId?: unknown } | null | undefined
  const evidenceDigest = typeof proposal.acceptedEvidenceDigest === 'string'
    ? proposal.acceptedEvidenceDigest
    : typeof proposal.evidenceDigest === 'string'
      ? proposal.evidenceDigest
      : Array.isArray(proposal.evidenceSnapshot)
        ? evidenceDigestOf(proposal.evidenceSnapshot as never)
        : null
  return {
    proposalDigest: proposalDigestOf(proposal),
    ...(evidenceDigest ? { evidenceDigest } : {}),
    ...(typeof replay?.runId === 'string' && replay.runId !== '' ? { replayRunId: replay.runId } : {}),
    ...(typeof proposal.beforeHash === 'string' ? { beforeHash: proposal.beforeHash } : {}),
    ...(typeof proposal.afterHash === 'string' ? { afterHash: proposal.afterHash } : {}),
    ...(typeof proposal.memoryId === 'string' ? { memoryId: proposal.memoryId } : {}),
    forced: proposal.forced === true,
    ...(Array.isArray(proposal.overrode) ? { overrode: proposal.overrode } : {}),
    ...(typeof proposal.acceptedEvidenceStatus === 'string' ? { evidenceStatusAtAccept: proposal.acceptedEvidenceStatus } : {}),
  }
}

export function moveProposal(scope: string, id: unknown, from: string, to: string, extra: Record<string, unknown> = {}, opts: StoreScopeOptions = {}): StoredProposal | null {
  const proposalId = assertProposalId(id)
  extra = { ...decidedAt(to, extra), ...refusalStamp(to, extra), ...extra }
  const paths = layout(scope, opts)
  const dirs = proposalDirs(paths)
  const fromDir = dirs[from === 'rolled_back' ? 'rolledBack' : from]
  const toDir = dirs[to === 'rolled_back' ? 'rolledBack' : to]
  const src = path.join(fromDir, `${proposalId}.json`)
  const dest = path.join(toDir, `${proposalId}.json`)
  const eventId = typeof extra.eventId === 'string' && extra.eventId ? extra.eventId : null
  const txId = typeof extra.txId === 'string' && extra.txId ? extra.txId : null
  if (!exists(src)) return null
  const proposal: StoredProposal = { ...readJson<StoredProposal>(src), ...extra, status: (extra.status ?? to) as string }
  writeJson(dest, proposal, { ...writeMode(scope), fsync: true })
  fsyncDir(toDir)
  fs.unlinkSync(src)
  fsyncDir(fromDir)
  if (!eventId || !ledgerHasEventId(paths.ledger, eventId)) {
    appendLedger(scope, {
      ts: nowIso(),
      scope,
      event: `proposal:${to}`,
      id: proposalId,
      reason: extra.reason ?? null,
      ...(txId ? { txId } : {}),
      ...(eventId ? { eventId } : {}),
      ...(typeof extra.policyHash === 'string' ? { policyHash: extra.policyHash } : {}),
      ...decisionLedgerFields(proposal as unknown as Record<string, unknown>),
    }, opts)
  }
  return proposal
}

/**
 * Idempotently complete a committed proposal move during crash recovery.
 * Cleans up a duplicate `pending` copy if `merged` already landed, and appends
 * the ledger event at most once keyed by `eventId`.
 */
export function settleProposalIdempotent(scope: string, id: unknown, from: string, to: string, extra: Record<string, unknown> = {}, opts: StoreScopeOptions = {}): StoredProposal | null {
  const proposalId = assertProposalId(id)
  const paths = layout(scope, opts)
  const dirs = proposalDirs(paths)
  const fromDir = dirs[from === 'rolled_back' ? 'rolledBack' : from]
  const toDir = dirs[to === 'rolled_back' ? 'rolledBack' : to]
  const src = path.join(fromDir, `${proposalId}.json`)
  const dest = path.join(toDir, `${proposalId}.json`)
  if (exists(dest)) {
    if (exists(src)) {
      fs.unlinkSync(src)
      fsyncDir(fromDir)
    }
    const eventId = typeof extra.eventId === 'string' && extra.eventId ? extra.eventId : null
    const txId = typeof extra.txId === 'string' && extra.txId ? extra.txId : null
    if (eventId && !ledgerHasEventId(paths.ledger, eventId)) {
      const settled = readJson<StoredProposal | null>(dest)
      appendLedger(scope, {
        ts: nowIso(),
        scope,
        event: `proposal:${to}`,
        id: proposalId,
        reason: extra.reason ?? null,
        ...(txId ? { txId } : {}),
        eventId,
        ...(typeof extra.policyHash === 'string' ? { policyHash: extra.policyHash } : {}),
        ...decisionLedgerFields((settled ?? { ...extra, id: proposalId, status: to }) as unknown as Record<string, unknown>),
      }, opts)
    }
    return readJson<StoredProposal | null>(dest)
  }
  return moveProposal(scope, id, from, to, extra, opts)
}
