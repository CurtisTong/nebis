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
import { appendLedger, layout, writeMode } from './store-lock.js'

export * from './store-lock.js'
export * from './store-memory.js'


/* ---------------------------------------------------------------- skills */

export function skillDir(scope: any, name: any, opts: any = {}) {
  // A skill name becomes a directory name. The regex admits no separators or
  // dot-dot, so this is the one place traversal has to be stopped.
  assertSkillName(name)
  return path.join(layout(scope, opts).skills, name)
}

export function readSkill(scope: any, name: any, opts: any = {}) {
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
function skillDirNames(scope: any, opts: any) {
  const dir = layout(scope, opts).skills
  if (!exists(dir)) return []
  const names: any[] = []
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

export function listSkills(scope: any, opts: any = {}) {
  return skillDirNames(scope, opts).filter((name: any) => exists(path.join(layout(scope, opts).skills, name, 'SKILL.md')))
}

/**
 * Directories under `skills/` that hold no `SKILL.md`.
 *
 * `listSkills` filters them out, which is right — they are not skills — but a
 * hand-created directory or an interrupted write then leaves no trace anywhere:
 * `skills` is short by one and `doctor` says nothing.
 */
export function orphanSkillDirs(scope: any, opts: any = {}) {
  const dir = layout(scope, opts).skills
  return skillDirNames(scope, opts).filter((name: any) => !exists(path.join(dir, name, 'SKILL.md')))
}

function snapshotSkill(paths: any, name: any, bytes: any, mode: any = {}) {
  const hash = sha256Bytes(bytes).slice(0, 12)
  const file = path.join(paths.versions, name, `${hash}.md`)
  if (!exists(file)) writeTextAtomic(file, bytes, mode)
  else if (!fs.readFileSync(file).equals(bytes)) throw new Error(`version ${hash} of ${name} has conflicting bytes`)
  return hash
}

/**
 * Every write is hash-fenced and leaves a version behind, so a bad proposal
 * is always one command away from being undone.
 */
export function writeSkill(scope: any, name: any, text: any, { reason = 'update', memoryIds }: any = {}, opts: any = {}) {
  assertSkillBody(text, `${name} body`)
  // The body must be loadable and must name the skill it is stored under — the
  // same rule the proposal path enforces. Restoring a version that predates the
  // rule, or one copied in by hand, could otherwise write a `demo/SKILL.md` whose
  // frontmatter says `name: somethingelse`, and `export` would hand that to the
  // agent as `demo`.
  assertSkillFrontmatter(text, { expectedName: name, label: `${name} body` })
  const paths = layout(scope, opts)
  const dir = skillDir(scope, name, opts)
  const file = path.join(dir, 'SKILL.md')
  ensureDir(dir)

  // Read and keep the previous body as bytes: decoding it to a string would
  // replace invalid sequences, so the version file would stop being a faithful
  // copy of what was there.
  const beforeBytes = exists(file) ? fs.readFileSync(file) : null
  const before = beforeBytes === null ? null : snapshotSkill(paths, name, beforeBytes, writeMode(scope))
  writeTextAtomic(file, text, writeMode(scope))

  const record = {
    ts: nowIso(),
    scope,
    // Every other ledger event names itself (`proposal`, `memory:amend`, …);
    // a skill write was the one row a reader could not identify.
    event: 'skill:write',
    skill: name,
    reason,
    ...(memoryIds ? { memoryIds } : {}),
    before,
    after: sha256(text).slice(0, 12),
  }
  appendLedger(scope, record, opts)
  return record
}

/**
 * Remove a generated skill (currently only `nebis-memory`). The previous body
 * is kept in versions/ first, so export is still reversible.
 */
export function removeSkill(scope: any, name: any, { reason = 'remove', eventId = null }: any = {}, opts: any = {}) {
  assertSkillName(name)
  const paths = layout(scope, opts)
  const dir = skillDir(scope, name, opts)
  if (!exists(dir)) return null
  const file = path.join(dir, 'SKILL.md')
  if (exists(file)) snapshotSkill(paths, name, fs.readFileSync(file), writeMode(scope))
  fs.rmSync(dir, { recursive: true, force: true })
  if (!eventId || !ledgerHasEventId(paths.ledger, eventId)) {
    appendLedger(scope, {
      ts: nowIso(),
      scope,
      event: 'skill:removed',
      skill: name,
      reason,
      ...(eventId ? { eventId } : {}),
    }, opts)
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
  scope: any,
  name: any,
  previousSkillText: any,
  { reason = 'tx:crash-rollback', txId = null, eventId = null }: any = {},
  opts: any = {},
) {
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
    if (exists(dir)) fs.rmSync(dir, { recursive: true, force: true })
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
  writeTextAtomic(file, previousSkillText, writeMode(scope))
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
export function showVersion(scope: any, name: any, hash: any, opts: any = {}) {
  assertSkillName(name)
  assertVersionHash(hash)
  const file = path.join(layout(scope, opts).versions, name, `${hash}.md`)
  if (!exists(file)) return null
  const raw = fs.readFileSync(file)
  const problems: any[] = []
  try {
    assertSkillBody(raw, `version ${hash} of ${name}`)
  } catch (err: any) {
    problems.push(err.message)
  }
  const text = raw.toString('utf8')
  try {
    assertSkillFrontmatter(text, { expectedName: name, label: `version ${hash} of ${name}` })
  } catch (err: any) {
    problems.push(err.message)
  }
  const actual = sha256Bytes(raw).slice(0, 12)
  if (actual !== hash) problems.push(`version ${hash} of ${name} has a hash mismatch (found ${actual})`)
  return { hash, file, text, bytes: raw.length, restorable: problems.length === 0, problems }
}

export function restoreSkill(scope: any, name: any, hash: any, { reason = 'restore' }: any = {}, opts: any = {}) {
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
export function foreignVersionFiles(scope: any, name: any, opts: any = {}) {
  assertSkillName(name)
  const dir = path.join(layout(scope, opts).versions, name)
  if (!exists(dir)) return []
  return fs
    .readdirSync(dir)
    .filter((file: any) => !VERSION_FILE.test(file))
    .sort()
}

export function skillVersions(scope: any, name: any, opts: any = {}) {
  assertSkillName(name)
  const dir = path.join(layout(scope, opts).versions, name)
  if (!exists(dir)) return []
  return fs
    .readdirSync(dir)
    .filter((f: any) => f.endsWith('.md'))
    // `versions --restore` validates a 12-hex hash, so a file with any other
    // name is listed but can never be used. Showing it invites a command that
    // is guaranteed to fail.
    .filter((f: any) => VERSION_FILE.test(f))
    .map((f: any) => ({ hash: f.replace(/\.md$/, ''), file: path.join(dir, f) }))
    .sort()
}

/* ---------------------------------------------------------------- queue */

export function appendQueue(scope: any, record: any, opts: any = {}) {
  const paths = layout(scope, opts)
  return appendJsonl(path.join(paths.queue, `${today()}.jsonl`), record, writeMode(scope))
}

export function readQueue(scope: any, date: any = today(), opts: any = {}) {
  return readJsonl(path.join(layout(scope, opts).queue, `${date}.jsonl`))
}

/**
 * All queued records at or after a timestamp, across day files.
 *
 * The first version only read today's file, so a failure at 23:50 followed by
 * five clean tasks after midnight was silently dropped and the counter reset.
 * The window is a time range, not a filename.
 */
export function readQueueSince(scope: any, sinceMs: any, opts: any = {}) {
  const dir = layout(scope, opts).queue
  if (!exists(dir)) return []
  const records: any[] = []
  // Day files are named by UTC date (`today()`); a file older than the day
  // before the window cannot hold a row at or after it. One day of slack
  // covers a payload timestamp that crosses midnight relative to the file
  // name. Non-date names (hand-written fixtures, legacy files) are still read.
  const floorDay = Number.isFinite(sinceMs) ? new Date(sinceMs - 86400000).toISOString().slice(0, 10) : null
  for (const file of fs.readdirSync(dir).filter((f: any) => f.endsWith('.jsonl'))) {
    const dated = /^(\d{4}-\d{2}-\d{2})\.jsonl$/.exec(file)
    if (floorDay !== null && dated && dated[1] < floorDay) continue
    const full = path.join(dir, file)
    let rows: any
    try {
      rows = readJsonl(full)
    } catch (err: any) {
      // One torn day must not stop the loop. `record` and `reflect` read the whole
      // queue, so a single malformed line in an old file used to make the front
      // door of the loop fail — and `status`/`doctor` with it. The file is named
      // and skipped; its rows are lost, which is what "unreadable" means.
      if (typeof opts.onError === 'function') opts.onError({ file: full, message: err.message })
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
  return records.sort((a: any, b: any) => String(a.ts).localeCompare(String(b.ts)))
}

/**
 * Every queued row, whatever its timestamp.
 *
 * `readQueueSince` answers "what happened in this window"; this answers "has this
 * session been seen at all", which must not depend on the row being recent or
 * its `ts` being parseable.
 */
export function readQueueRows(scope: any, opts: any = {}) {
  const dir = layout(scope, opts).queue
  if (!exists(dir)) return []
  const rows: any[] = []
  for (const file of fs.readdirSync(dir).filter((name: any) => name.endsWith('.jsonl'))) {
    try {
      rows.push(...readJsonl(path.join(dir, file)))
    } catch {
      /* a torn queue vouches for nothing; the caller decides what to report */
    }
  }
  return rows
}

export function bumpCounter(scope: any, opts: any = {}) {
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
export function readCounter(scope: any, opts: any = {}) {
  const file = layout(scope, opts).counter
  try {
    return readJson(file, { n: 0 })
  } catch (err: any) {
    if (typeof opts.onError === 'function') {
      opts.onError({ file, message: err.message })
      return { n: 0 }
    }
    throw err
  }
}

export function resetCounter(scope: any, opts: any = {}) {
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
export function readBatch(scope: any, opts: any = {}) {
  const file = layout(scope, opts).batch
  try {
    return readJson(file, null)
  } catch (err: any) {
    // "Is a batch open?" cannot be answered from a torn file. Treating it as
    // absent lets a new window form (writeBatch rewrites the file whole, so it
    // heals), while the caller reports that it happened.
    if (typeof opts.onError === 'function') {
      opts.onError({ file, message: err.message })
      return null
    }
    throw err
  }
}

export function writeBatch(scope: any, batch: any, opts: any = {}) {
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
export function batchAge(batch: any, now: any = Date.now()) {
  const created = Date.parse(batch?.created ?? '')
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
export function summarizeBatch(batch: any, now: any = Date.now()) {
  if (!batch) return null
  return {
    id: batch.id ?? null,
    created: batch.created ?? null,
    reason: batch.reason ?? null,
    records: Array.isArray(batch.records) ? batch.records.length : 0,
    attempts: batch.attempts ?? 0,
    lastAttempt: batch.lastAttempt ?? null,
    ageHours: batchAge(batch, now)?.hours ?? null,
  }
}

export function closeBatch(scope: any, { reason = 'done', produced = null }: any = {}, opts: any = {}) {
  const paths = layout(scope, opts)
  const batch = readJson(paths.batch, null)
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

export function readReplayTask(scope: any, id: any, opts: any = {}) {
  assertReplayTaskId(id)
  return readJson(path.join(layout(scope, opts).replayTasks, `${id}.json`), null)
}

export function listReplayTasks(scope: any, opts: any = {}) {
  const dir = layout(scope, opts).replayTasks
  if (!exists(dir)) return []
  const tasks: any[] = []
  for (const file of fs.readdirSync(dir).filter((name: any) => name.endsWith('.json'))) {
    const full = path.join(dir, file)
    try {
      const parsed = readJson(full)
      if (parsed) tasks.push(parsed)
    } catch (err: any) {
      // Same rule as proposals: one torn task file must not hide the others.
      if (typeof opts.onError === 'function') opts.onError({ file: full, message: err.message })
    }
  }
  return tasks.sort((a: any, b: any) => String(a.id).localeCompare(String(b.id)))
}

export function readReplayRun(scope: any, id: any, opts: any = {}) {
  assertReplayRunId(id)
  return readJson(path.join(layout(scope, opts).replayRuns, `${id}.json`), null)
}

export function writeReplayRun(scope: any, run: any, opts: any = {}) {
  assertReplayRunId(run.id)
  const file = path.join(layout(scope, opts).replayRuns, `${run.id}.json`)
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
  }, opts)
  return file
}

export function listReplayRuns(scope: any, opts: any = {}) {
  const dir = layout(scope, opts).replayRuns
  if (!exists(dir)) return []
  const runs: any[] = []
  for (const file of fs.readdirSync(dir).filter((name: any) => name.endsWith('.json'))) {
    const full = path.join(dir, file)
    try {
      const parsed = readJson(full)
      if (parsed) runs.push(parsed)
    } catch (err: any) {
      if (typeof opts.onError === 'function') opts.onError({ file: full, message: err.message })
    }
  }
  return runs.sort((a: any, b: any) => String(a.finished ?? a.id).localeCompare(String(b.finished ?? b.id)))
}

/* ------------------------------------------------------------ proposals */

/**
 * The ledger record written when a proposal was applied. Older merged
 * proposals predate beforeHash/afterHash on the proposal itself; their ledger
 * record is the fallback for rollback.
 */
export function findSkillWrite(scope: any, proposalId: any, opts: any = {}) {
  assertProposalId(proposalId)
  const paths = layout(scope, opts)
  if (!exists(paths.ledger)) return null
  const records = readJsonl(paths.ledger)
  for (let i = records.length - 1; i >= 0; i -= 1) {
    const record = records[i]
    if (record && record.skill && record.reason === `proposal:${proposalId}`) return record
  }
  return null
}

export function writeProposal(scope: any, proposal: any, opts: any = {}) {
  const paths = layout(scope, opts)
  // `ts` is part of the schema and was never set: the file mtime is not part of
  // the record, so a proposal had no creation time anyone could read.
  const p = { ts: proposal.ts ?? nowIso(), ...proposal, status: proposal.status ?? 'proposed' }
  delete p.memoryRollback
  delete p.sourceMemoryId
  // The id is a filename stem. Validation here is a second line of defence:
  // cmdPropose already checked the same thing, but writeProposal is also
  // reachable from tests and future callers.
  assertProposalId(p.id)
  if (p.scope === 'skill') assertProposalSkillName(p.target)
  writeJson(path.join(paths.pending, `${p.id}.json`), p, writeMode(scope))
  appendLedger(scope, {
    ts: nowIso(),
    scope,
    event: 'proposal',
    id: p.id,
    risk: p.risk,
  }, opts)
  return p
}

/**
 * List one proposal bucket.
 *
 * A single unreadable file used to throw and take down every command that
 * lists proposals — `proposal list`, `proposal show`, `doctor`. One torn file
 * must not hide the readable ones; callers that care pass `onError` and report
 * the file by name.
 */
export function listProposals(scope: any, bucket: any = 'pending', opts: any = {}) {
  const dir = (layout(scope, opts) as any)[bucket === 'rolled_back' ? 'rolledBack' : bucket]
  if (!exists(dir)) return []
  const proposals: any[] = []
  for (const name of fs.readdirSync(dir).filter((f: any) => f.endsWith('.json'))) {
    const file = path.join(dir, name)
    try {
      const parsed = readJson(file)
      if (parsed) proposals.push(parsed)
    } catch (err: any) {
      if (typeof opts.onError === 'function') opts.onError({ file, bucket, message: err.message })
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
export function proposalsSince(proposals: any, openedAt: any) {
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
function decidedAt(to: any, extra: any) {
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
function refusalStamp(to: any, extra: any) {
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
function ledgerHasEventId(ledgerPath: any, eventId: any) {
  if (!eventId || !exists(ledgerPath)) return false
  try {
    return readJsonl(ledgerPath).some((row: any) => row && row.eventId === eventId)
  } catch {
    return false
  }
}

export function moveProposal(scope: any, id: any, from: any, to: any, extra: any = {}, opts: any = {}) {
  assertProposalId(id)
  extra = { ...decidedAt(to, extra), ...refusalStamp(to, extra), ...extra }
  const paths: any = layout(scope, opts)
  const fromDir = paths[from === 'rolled_back' ? 'rolledBack' : from]
  const toDir = paths[to === 'rolled_back' ? 'rolledBack' : to]
  const src = path.join(fromDir, `${id}.json`)
  const dest = path.join(toDir, `${id}.json`)
  const eventId = typeof extra.eventId === 'string' && extra.eventId ? extra.eventId : null
  const txId = typeof extra.txId === 'string' && extra.txId ? extra.txId : null
  if (!exists(src)) return null
  const proposal = { ...readJson(src), ...extra, status: extra.status ?? to }
  writeJson(dest, proposal, writeMode(scope))
  fs.unlinkSync(src)
  if (!eventId || !ledgerHasEventId(paths.ledger, eventId)) {
    appendLedger(scope, {
      ts: nowIso(),
      scope,
      event: `proposal:${to}`,
      id,
      reason: extra.reason ?? null,
      ...(txId ? { txId } : {}),
      ...(eventId ? { eventId } : {}),
      ...(typeof extra.policyHash === 'string' ? { policyHash: extra.policyHash } : {}),
    }, opts)
  }
  return proposal
}

/**
 * Idempotently complete a committed proposal move during crash recovery.
 * Cleans up a duplicate `pending` copy if `merged` already landed, and appends
 * the ledger event at most once keyed by `eventId`.
 */
export function settleProposalIdempotent(scope: any, id: any, from: any, to: any, extra: any = {}, opts: any = {}) {
  assertProposalId(id)
  const paths: any = layout(scope, opts)
  const fromDir = paths[from === 'rolled_back' ? 'rolledBack' : from]
  const toDir = paths[to === 'rolled_back' ? 'rolledBack' : to]
  const src = path.join(fromDir, `${id}.json`)
  const dest = path.join(toDir, `${id}.json`)
  if (exists(dest)) {
    if (exists(src)) fs.unlinkSync(src)
    const eventId = typeof extra.eventId === 'string' && extra.eventId ? extra.eventId : null
    const txId = typeof extra.txId === 'string' && extra.txId ? extra.txId : null
    if (eventId && !ledgerHasEventId(paths.ledger, eventId)) {
      appendLedger(scope, {
        ts: nowIso(),
        scope,
        event: `proposal:${to}`,
        id,
        reason: extra.reason ?? null,
        ...(txId ? { txId } : {}),
        eventId,
        ...(typeof extra.policyHash === 'string' ? { policyHash: extra.policyHash } : {}),
      }, opts)
    }
    return readJson(dest)
  }
  return moveProposal(scope, id, from, to, extra, opts)
}
