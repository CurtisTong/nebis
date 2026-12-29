import fs from 'node:fs'
import path from 'node:path'

import { BATCH_FILE, REPLAY_RUN_FILE, VERSION_FILE, appendLedger, assertNoPendingStoreTx, layout, listProposals } from './store.js'
import { oneLine } from './text.js'
import { appendJsonl, nowIso, readJsonl, writeJsonl } from './util.js'
import { summarizeQueue } from './views.js'

/**
 * Retention for machine-local history.
 *
 * queue/, versions/, replay/runs/, batches/ and reports/ grow forever in a
 * file store. Skills, memory and the open batch are never deleted by gc: they
 * are the product.
 */

const DAY_MS = 24 * 60 * 60 * 1000
const QUEUE_FILE = /^(\d{4}-\d{2}-\d{2})\.jsonl$/

function days(value: any, fallback: any) {
  const number = Number(value)
  return Number.isFinite(number) && number > 0 ? number : fallback
}

function keep(value: any, fallback: any) {
  const number = Number(value)
  return Number.isInteger(number) && number >= 0 ? number : fallback
}

/**
 * Read a directory, recording why it could not be read.
 *
 * A blanket `catch { return [] }` made an unreadable directory, a missing one
 * and an empty one indistinguishable: `gc` reported `versions: 0` and a run
 * that pruned nothing looked exactly like a run with nothing to prune.
 */
function readdir(dir: any, warnings: any) {
  try {
    return fs.readdirSync(dir, { withFileTypes: true })
  } catch (err: any) {
    if (err.code !== 'ENOENT') warnings.push(`could not read ${oneLine(dir)} (${oneLine(err.code ?? err.message)})`)
    return []
  }
}

function listFiles(dir: any, warnings: any = []) {
  return readdir(dir, warnings)
    .filter((entry: any) => entry.isFile())
    .map((entry: any) => path.join(dir, entry.name))
}

function oldEnough(file: any, cutoffMs: any) {
  try {
    return fs.statSync(file).mtimeMs < cutoffMs
  } catch {
    return false
  }
}

/**
 * What a file about to be deleted held, as counts that can be kept.
 *
 * Retention removes the queue days, replay runs and closed batches that the loop
 * would otherwise grow without bound — and with them every question about weeks
 * older than the window: "did the loop capture more turns in June than now" had
 * no answer on any machine that had been running for a quarter. `gc` is the only
 * code that knows what is leaving, so it is the only honest place to write the
 * count down.
 *
 * Counts only, never identities: a day contributes how many turns it held and how
 * many were learnable, not which sessions they were. Membership is exactly what
 * retention was asked to remove, so keeping it here would undo the deletion under
 * another name.
 *
 * A file that cannot be read produces no row. A row is a measurement; one filled
 * with zeros for "we could not look" would be the silent-zero mistake this
 * codebase keeps naming, in the one file that outlives its evidence.
 */
function queueDayRow(file: any, warnings: any) {
  let rows: any
  try {
    rows = readJsonl(file)
  } catch (err: any) {
    warnings.push(`could not read ${oneLine(file)} to record it before pruning (${oneLine(err.message, 120)})`)
    return null
  }
  const summary = summarizeQueue(rows)
  return {
    kind: 'queue-day',
    date: path.basename(file, '.jsonl'),
    records: summary.total,
    learnable: summary.learnable,
    ...(summary.malformed > 0 ? { malformed: summary.malformed } : {}),
    signals: { S1: summary.signals.S1, S2: summary.signals.S2 },
    ...(summary.byTool.length > 0
      ? { byTool: Object.fromEntries(summary.byTool.map((entry: any) => [entry.tool, entry.records])) }
      : {}),
  }
}

function dayOfFile(file: any, field: any) {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'))
    const value = typeof parsed?.[field] === 'string' ? parsed[field] : null
    const when = value === null ? NaN : Date.parse(value)
    if (Number.isFinite(when)) return { date: new Date(when).toISOString().slice(0, 10), parsed }
    return { date: new Date(fs.statSync(file).mtimeMs).toISOString().slice(0, 10), parsed }
  } catch {
    return null
  }
}

function batchRow(file: any, warnings: any) {
  const seen = dayOfFile(file, 'closedAt')
  if (seen === null) {
    warnings.push(`could not read ${oneLine(file)} to record it before pruning`)
    return null
  }
  const produced = Number.isFinite(seen.parsed?.produced) ? seen.parsed.produced : null
  return {
    kind: 'batch',
    date: seen.date,
    // One row per batch, so a reader can add them without reading the plan.
    batches: 1,
    // A batch with no `produced` never got a verdict; counting it as productive
    // would report work that may never have happened.
    ...(produced === null ? {} : { productive: produced > 0 ? 1 : 0, produced }),
  }
}

function replayRunRow(file: any, warnings: any) {
  const seen = dayOfFile(file, 'finished')
  if (seen === null) {
    warnings.push(`could not read ${oneLine(file)} to record it before pruning`)
    return null
  }
  return {
    kind: 'replay-run',
    date: seen.date,
    ...(typeof seen.parsed?.verdict === 'string' ? { verdict: seen.parsed.verdict } : {}),
  }
}

function reportRow(file: any) {
  // `reportRow` used to stat outside a guard: a file that vanished between the
  // listing and the stat (another process, a spotless cleanup) took the whole
  // `gc` down after it had already deleted files. A row is a measurement; one
  // that cannot be taken is skipped, like every other builder here.
  try {
    return { kind: 'report', date: new Date(fs.statSync(file).mtimeMs).toISOString().slice(0, 10) }
  } catch {
    return null
  }
}

/**
 * Version files that a replayable undo still points at.
 *
 * `proposal rollback` restores `beforeHash`, so deleting that file turns a
 * merged proposal into an unrollbackable one. Retention is a storage policy,
 * not a reason to break the safety net: a version stays while a merged
 * proposal or an un-rolled-back ledger entry names it.
 */
/**
 * Proposals that can still be acted on, read once for both pinning rules.
 *
 * A rejected proposal was never applied and a rolled-back one was undone, so
 * neither pins anything — and neither bucket is ever pruned, which is how
 * pinning their runs once made run retention stop working entirely.
 */
function liveProposals(scope: any, opts: any, onError: any) {
  return ['merged', 'pending'].flatMap((bucket: any) => listProposals(scope, bucket, { ...opts, onError }))
}

function pinnedVersions(scope: any, opts: any, paths: any, onError: any) {
  const pinned = new Set()
  for (const proposal of liveProposals(scope, opts, onError)) {
    // Only `beforeHash` is a rollback target. `afterHash` describes the body that
    // is currently live, so no stored copy is needed for it.
    if (typeof proposal?.beforeHash === 'string') pinned.add(proposal.beforeHash)
  }
  // Legacy fallback: merged proposals written before `beforeHash` existed rely
  // on their ledger `before`. The ledger is append-only, so `after` must stay
  // out of this set — every write records one, and pinning those turned
  // `VERSION_RETENTION` into a knob that could never prune anything.
  let ledger: any[] = []
  try {
    ledger = readJsonl(paths.ledger)
  } catch (err: any) {
    // The ledger is the fallback source of rollback targets. Unreadable, we
    // cannot know what is pinned, so nothing may be pruned.
    if (typeof onError === 'function') onError({ file: paths.ledger, message: err.message })
    return pinned
  }
  // Only a `before` that something could still roll back is pinned: a write
  // driven by a proposal that is still in merged/ or pending/, or a human
  // restore whose previous body may be wanted back. Pinning *every* `before`
  // pinned every version ever written — every write records one — so
  // `VERSION_RETENTION` could never prune anything in a real store, the same
  // way pinning `after` used to.
  const reachable = new Set(
    [...listProposals(scope, 'merged', { ...opts, onError }), ...listProposals(scope, 'pending', { ...opts, onError })]
      .map((proposal: any) => proposal?.id)
      .filter(Boolean),
  )
  for (const entry of ledger) {
    const reason = typeof entry?.reason === 'string' ? entry.reason : ''
    const hasBefore = typeof entry?.before === 'string'
    const fromProposal = /proposal:([^\s]+)/.exec(reason)?.[1]
    if (fromProposal) {
      if (hasBefore && reachable.has(fromProposal)) pinned.add(entry.before)
      continue
    }
    if (reason.startsWith('restore:')) {
      if (hasBefore) pinned.add(entry.before)
      // A real `proposal rollback` writes `restore:<targetHash> (rollback:<id>)`.
      // Pin the restored target too, not only the body that was replaced, so
      // retention cannot prune a version a rollback still names even when
      // `before` was null (restoring a previously deleted skill).
      if (reason.includes('(rollback:')) {
        const target = /^restore:([a-f0-9]{12})\b/.exec(reason)?.[1]
        if (target) pinned.add(target)
      }
      continue
    }
    if (hasBefore && reason.startsWith('rollback:')) pinned.add(entry.before)
  }
  return pinned
}

/**
 * Replay runs that a proposal still cites.
 *
 * `gc` pruned runs by age, including the one a pending or merged proposal
 * named as its evidence. After that the gate could only report
 * `replay-run-missing`, and a merged proposal pointed at a file nobody could
 * read again: retention quietly deleting the thing that justified a change.
 * Same rule as version files — the safety net outranks the storage policy.
 */
function pinnedReplayRuns(scope: any, opts: any, onError: any) {
  const pinned = new Set()
  // Only a change that is still live can need its evidence read again.
  for (const proposal of liveProposals(scope, opts, onError)) {
    const runId = proposal?.replay?.runId
    if (typeof runId === 'string' && runId !== '') pinned.add(runId)
  }
  return pinned
}

export function planGc(scope: any, { cwd = process.cwd(), home, config = {}, now = Date.now() }: any = {}) {
  const paths = layout(scope, { cwd, home })
  const queueDays = days(config.QUEUE_RETENTION_DAYS, 90)
  const versionKeep = keep(config.VERSION_RETENTION, 50)
  const replayDays = days(config.REPLAY_RETENTION_DAYS, 90)
  const batchDays = days(config.BATCH_RETENTION_DAYS, 90)
  const reportDays = days(config.REPORT_RETENTION_DAYS, 90)
  const usageDays = days(config.USAGE_RETENTION_DAYS, 180)

  const warnings: any[] = []
  // An unreadable proposal hides the hashes and run ids that pinning depends on,
  // so a store in that state must not prune what a rollback might need.
  const unreadable: any[] = []
  const unreadableFiles = new Set()
  // Proposals and the ledger both decide what pinning protects, so one callback
  // serves both and one skip decision covers them.
  const onProposalError = (err: any) => {
    // Both pinning passes walk the same buckets, so the same file arrives twice.
    if (unreadableFiles.has(err.file)) return
    unreadableFiles.add(err.file)
    unreadable.push({ file: err.file, bucket: err.bucket, message: err.message })
  }

  const recallDir = path.join(paths.stats, 'recalls')
  const recalls = readdir(recallDir, warnings)
    .filter((entry: any) => entry.isFile() && QUEUE_FILE.test(entry.name) &&
      Date.parse(entry.name.slice(0, 10)) + DAY_MS <= now - usageDays * DAY_MS)
    .map((entry: any) => path.join(recallDir, entry.name))
  const queue: any[] = []
  try {
    for (const entry of fs.readdirSync(paths.queue, { withFileTypes: true })) {
      if (!entry.isFile()) continue
      const match = QUEUE_FILE.exec(entry.name)
      if (!match) continue
      const date = Date.parse(`${match[1]}T00:00:00Z`)
      if (Number.isFinite(date) && date < now - queueDays * DAY_MS) {
        queue.push(path.join(paths.queue, entry.name))
      }
    }
  } catch (err: any) {
    if (err.code !== 'ENOENT') warnings.push(`could not read ${oneLine(paths.queue)} (${oneLine(err.code ?? err.message)})`)
  }

  const versions: any[] = []
  const pinned = pinnedVersions(scope, { cwd, home }, paths, onProposalError)
  for (const entry of readdir(paths.versions, warnings)) {
    if (!entry.isDirectory()) continue
    const dir = path.join(paths.versions, entry.name)
    const files = listFiles(dir, warnings)
      // Only files this kernel wrote. Pruning any `.md` in a versions directory
      // deleted a hand-copied `notes.md` while leaving `2024-01-01.txt` forever
      // — a rule the `versions` command did not share.
      .filter((file: any) => VERSION_FILE.test(path.basename(file)))
      .map((file: any) => {
        try {
          return { file, mtime: fs.statSync(file).mtimeMs }
        } catch {
          return null
        }
      })
      .filter(Boolean)
      .sort((a: any, b: any) => b.mtime - a.mtime)
      .filter((item: any) => !pinned.has(path.basename(item.file, '.md')))
    for (const item of (files as any[]).slice(versionKeep)) versions.push(item.file)
  }

  const citedRuns = pinnedReplayRuns(scope, { cwd, home }, onProposalError)
  // Only files this kernel wrote: a hand-written `notes.txt` in a history
  // directory is not history, and deleting it by location is the same overreach
  // `versions/` had.
  const replayRuns = listFiles(paths.replayRuns, warnings).filter(
    (file: any) =>
      REPLAY_RUN_FILE.test(path.basename(file)) &&
      oldEnough(file, now - replayDays * DAY_MS) &&
      !citedRuns.has(path.basename(file, '.json')),
  )
  const batches = listFiles(paths.batches, warnings).filter(
    (file: any) => BATCH_FILE.test(path.basename(file)) && oldEnough(file, now - batchDays * DAY_MS),
  )
  const reports = listFiles(paths.reports, warnings).filter((file: any) => oldEnough(file, now - reportDays * DAY_MS))
  // `listFiles` takes files only, so a report written as a *bundle* in a
  // subdirectory is never pruned — and `counts.reports` counting only files made
  // it look like the whole directory was under retention. Same shape as the
  // foreign-version report: name what this command will not touch, so the reader
  // is not told a retention promise that does not hold.
  const unmanagedReports = readdir(paths.reports, warnings)
    .filter((entry: any) => !entry.isFile())
    .map((entry: any) => path.join(paths.reports, entry.name))

  let usage: any = { file: paths.usage, dropped: 0, keep: [] }
  if (fs.existsSync(paths.usage)) {
    let records: any
    try {
      records = readJsonl(paths.usage)
    } catch (err: any) {
      // Rewriting a torn log from the rows that happen to parse would drop the
      // rest permanently. Skip it and say why.
      warnings.push(`could not read ${paths.usage} (${err.message}); usage retention skipped`)
      records = null
    }
    if (records === null) {
      usage = { file: paths.usage, dropped: 0, keep: [], skipped: true }
    } else {
    const keepRecords = records.filter((record: any) => {
      const ts = Date.parse(record?.ts)
      return !Number.isFinite(ts) || ts >= now - usageDays * DAY_MS
    })
    usage = { file: paths.usage, dropped: records.length - keepRecords.length, keep: keepRecords }
    }
  }

  if (unreadable.length > 0) {
    // Refusing to prune is recoverable; deleting a version a broken proposal
    // still needs is not. Keep the historical notes too, so the reason is in
    // the plan the operator reads.
    warnings.push(
      `${unreadable.length} file(s) that decide what is pinned could not be read, ` +
        'so versions and replay runs are not pruned',
      ...unreadable.map((err: any) => `unreadable ${err.file} (${err.message})`),
    )
    versions.length = 0
    replayRuns.length = 0
  }

  // What each file about to go held, built before anything is deleted: the dry
  // run must show the same rows it would write, or the side effect of `--write`
  // is the one thing an operator cannot review.
  const statsRows: any[] = []
  const note = (file: any, row: any) => {
    if (row !== null) statsRows.push({ file, row })
  }
  for (const file of queue) note(file, queueDayRow(file, warnings))
  for (const file of batches) note(file, batchRow(file, warnings))
  for (const file of replayRuns) note(file, replayRunRow(file, warnings))
  for (const file of reports) note(file, reportRow(file))

  return {
    scope,
    paths,
    plans: { queue, versions, replayRuns, batches, reports, recalls },
    // The counts that survive the files they describe. `report` reads this file
    // to say anything at all about a window older than retention.
    stats: { file: path.join(paths.stats, 'daily.jsonl'), rows: statsRows },
    // Directories in `reports/` are left alone on purpose — deleting a tree a tool
    // manages is not this command's call — but silently leaving them meant the
    // retention window covered only part of the directory.
    unmanagedReports,
    usage,
    warnings,
    unreadable,
    // `applyGc` needs the store roots to write the ledger, and a plan is what it
    // is given.
    cwd,
    home,
  }
}

export function applyGc(plan: any, { write = false }: any = {}) {
  if (!write) {
    return {
      ...plan,
      dryRun: true,
      removed: [],
      usageDropped: 0,
      warnings: plan.warnings ?? [],
      failed: 0,
      stats: { file: plan.stats?.file ?? null, planned: plan.stats?.rows?.length ?? 0, recorded: 0 },
    }
  }
  // Enforce the pending-transaction fence inside applyGc itself so direct
  // programmatic callers cannot bypass the CLI-level guard.
  assertNoPendingStoreTx(plan.scope, { cwd: plan.cwd, home: plan.home })
  const removed: any[] = []
  const warnings = [...(plan.warnings ?? [])]
  // Deleting a batch deletes the only record that it produced nothing, and a
  // loop that has been idle for months then looks healthy. Keep the verdict in
  // the ledger, which is never pruned, before the file goes.
  const paths = layout(plan.scope, { write: false, cwd: plan.cwd, home: plan.home })
  // A batch whose deletion fails would otherwise get a fresh verdict on every
  // run, and `doctor` would count one batch three times. One verdict per batch.
  const alreadyRecorded = new Set()
  try {
    for (const entry of readJsonl(paths.ledger)) {
      if (entry?.event === 'batch:pruned' && typeof entry.id === 'string') alreadyRecorded.add(entry.id)
    }
  } catch {
    /* Keep the recorded set empty. An unreadable ledger must not look like
       "everything was already recorded": the batch verdict append below then
       fails closed before any batch file is deleted. */
  }
  for (const file of plan.plans.batches ?? []) {
    let batch: any
    try {
      batch = JSON.parse(fs.readFileSync(file, 'utf8'))
    } catch {
      /* a batch that cannot be read leaves no verdict behind */
      continue
    }
    if (typeof batch?.produced !== 'number') continue
    if (alreadyRecorded.has(batch.id)) continue
    // Ledger write failure (e.g. torn tail) must fail closed rather than
    // silently deleting the batch without recording its verdict.
    appendLedger(plan.scope, {
      ts: nowIso(),
      scope: plan.scope,
      event: 'batch:pruned',
      id: batch.id ?? null,
      produced: batch.produced,
      records: Array.isArray(batch.records) ? batch.records.length : 0,
    }, { cwd: plan.cwd, home: plan.home })
    alreadyRecorded.add(batch.id)
  }
  for (const files of Object.values(plan.plans as Record<string, any[]>)) {
    for (const file of files) {
      try {
        fs.rmSync(file, { force: true })
        removed.push(file)
      } catch (err: any) {
        // A file that would not delete is the difference between "pruned" and
        // "looked pruned"; saying nothing repeats the silent-zero mistake.
        // `file` is a path and can be a name someone else chose: a newline in it
        // would print a `WARNING:` line that the kernel did not write.
        warnings.push(`could not remove ${oneLine(file)} (${oneLine(err.code ?? err.message)})`)
      }
    }
  }
  let usageDropped = 0
  if (plan.usage && plan.usage.dropped > 0) {
    writeJsonl(plan.usage.file, plan.usage.keep)
    usageDropped = plan.usage.dropped
    removed.push(plan.usage.file)
  }
  // Record what the removed files held *after* the removal succeeds.
  //
  // The order is a choice between two failures: a crash here under-reports the
  // history (a gap), while writing first and deleting second would double-count
  // the same day on the next run if the delete failed. A report that says less
  // than happened is recoverable by re-reading the store; one that says more is
  // fabricated, and nothing can tell it apart from a real measurement.
  const removedSet = new Set(removed)
  const plannedRows = (plan.stats?.rows ?? []).filter((entry: any) => removedSet.has(entry.file))
  let statsRecorded = 0
  for (const entry of plannedRows) {
    try {
      appendJsonl(plan.stats.file, { ts: nowIso(), scope: plan.scope, ...entry.row })
      statsRecorded += 1
    } catch (err: any) {
      warnings.push(
        `could not record what ${oneLine(entry.file)} held before it was pruned (${oneLine(err.code ?? err.message)}); ` +
          'the report will under-count this window',
      )
    }
  }
  // Planned is not removed. Reporting the plan counts under a "files removed"
  // header said `versions 1` while the delete had failed.
  const failed = warnings.filter((warning: any) => warning.startsWith('could not remove '))
  return {
    ...plan,
    dryRun: false,
    removed,
    usageDropped,
    warnings,
    failed: failed.length,
    stats: { file: plan.stats?.file ?? null, planned: plan.stats?.rows?.length ?? 0, recorded: statsRecorded },
  }
}

export function formatGc(plan: any) {
  const rows = Object.entries(plan.plans).map(
    ([name, files]: any) => `${name.padEnd(12)} ${String(files.length).padStart(4)}`,
  )
  return rows.join('\n')
}
