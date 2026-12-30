import fs from 'node:fs'
import path from 'node:path'

import { BATCH_FILE, REPLAY_RUN_FILE, VERSION_FILE, appendLedger, assertNoPendingStoreTx, layout, listProposals, readQueueRowEntries } from './store.js'
import { oneLine } from './text.js'
import { selectTargets, targetRoot } from './export-links.js'
import { appendJsonl, nowIso, readJsonl, sha256, writeJsonl } from './util.js'
import { summarizeQueue } from './views.js'
import type { LedgerRecordInput } from './ledger.js'
import type { StoreError, StoreLayoutPaths, StoreScopeOptions, StoredProposal, UsageRecord } from './store.js'

/**
 * Retention for machine-local history.
 *
 * queue/, versions/, replay/runs/, batches/ and reports/ grow forever in a
 * file store. Skills, memory and the open batch are never deleted by gc: they
 * are the product.
 */

const DAY_MS = 24 * 60 * 60 * 1000
const QUEUE_FILE = /^(\d{4}-\d{2}-\d{2})\.jsonl$/

export interface GcPlans {
  queue: string[]
  versions: string[]
  replayRuns: string[]
  batches: string[]
  reports: string[]
  recalls: string[]
  snapshots: string[]
  [name: string]: string[]
}

export interface GcUsage {
  file: string
  dropped: number
  keep: unknown[]
  skipped?: boolean
}

export interface GcStatRecord {
  kind: string
  date: string
  [key: string]: unknown
}

export interface GcStatsEntry {
  file: string
  row: GcStatRecord
}

export interface GcPlanStats {
  file: string
  rows: GcStatsEntry[]
}

export interface GcResultStats {
  file: string | null
  planned: number
  recorded: number
}

export interface GcUnreadable {
  file: string
  bucket?: string
  message: string
}

export interface GcPlan {
  scope: string
  paths: StoreLayoutPaths
  plans: GcPlans
  /** Queue day files kept because a pending proposal still cites their evidence. */
  pinnedQueueDays: string[]
  /** The retention windows this plan was computed with, so prune events can name them. */
  retention: { queue: number; replay: number; versions: number; batches: number; reports: number; usage: number }
  stats: GcPlanStats
  unmanagedReports: string[]
  usage: GcUsage
  warnings: string[]
  unreadable: GcUnreadable[]
  cwd: string
  home?: string
}

export type GcApplyResult = Omit<GcPlan, 'stats'> & {
  dryRun: boolean
  removed: string[]
  usageDropped: number
  warnings: string[]
  failed: number
  stats: GcResultStats
}

export interface PlanGcOptions {
  cwd?: string
  home?: string
  config?: Record<string, unknown>
  now?: number
}

interface DayOfFile {
  date: string
  parsed: Record<string, unknown> | null
}

function days(value: unknown, fallback: number): number {
  const number = Number(value)
  return Number.isFinite(number) && number > 0 ? number : fallback
}

function keep(value: unknown, fallback: number): number {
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
function readdir(dir: string, warnings: string[]) {
  try {
    return fs.readdirSync(dir, { withFileTypes: true })
  } catch (err) {
    const failure = err as NodeJS.ErrnoException
    if (failure.code !== 'ENOENT') warnings.push(`could not read ${oneLine(dir)} (${oneLine(failure.code ?? failure.message)})`)
    return []
  }
}

function listFiles(dir: string, warnings: string[] = []): string[] {
  return readdir(dir, warnings)
    .filter((entry) => entry.isFile())
    .map((entry) => path.join(dir, entry.name))
}

function oldEnough(file: string, cutoffMs: number): boolean {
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
function queueDayRow(file: string, warnings: string[]): GcStatRecord | null {
  let rows: unknown
  try {
    rows = readJsonl(file)
  } catch (err) {
    warnings.push(`could not read ${oneLine(file)} to record it before pruning (${oneLine((err as Error).message, 120)})`)
    return null
  }
  const summary = summarizeQueue(rows)
  const observationDigests = (Array.isArray(rows) ? rows : [])
    .map((row) => (row && typeof row === 'object' && typeof (row as { id?: unknown }).id === 'string'
      ? sha256((row as { id: string }).id).slice(0, 12)
      : null))
    .filter((value): value is string => value !== null)
  return {
    kind: 'queue-day',
    date: path.basename(file, '.jsonl'),
    records: summary.total,
    learnable: summary.learnable,
    ...(summary.malformed > 0 ? { malformed: summary.malformed } : {}),
    signals: { S1: summary.signals.S1, S2: summary.signals.S2 },
    // Hashes only: retention was asked to remove the identities, so the stats
    // row keeps enough to correlate an evidence snapshot with a pruned day
    // without re-publishing the observation ids themselves.
    ...(observationDigests.length > 0 ? { observationDigests } : {}),
    ...(summary.byTool.length > 0
      ? { byTool: Object.fromEntries(summary.byTool.map((entry): [string, number] => [entry.tool, entry.records])) }
      : {}),
  }
}

function dayOfFile(file: string, field: string): DayOfFile | null {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, unknown> | null
    const rawValue = parsed?.[field]
    const value = typeof rawValue === 'string' ? rawValue : null
    const when = value === null ? NaN : Date.parse(value)
    if (Number.isFinite(when)) return { date: new Date(when).toISOString().slice(0, 10), parsed }
    return { date: new Date(fs.statSync(file).mtimeMs).toISOString().slice(0, 10), parsed }
  } catch {
    return null
  }
}

function batchRow(file: string, warnings: string[]): GcStatRecord | null {
  const seen = dayOfFile(file, 'closedAt')
  if (seen === null) {
    warnings.push(`could not read ${oneLine(file)} to record it before pruning`)
    return null
  }
  const rawProduced = seen.parsed?.produced
  const produced = typeof rawProduced === 'number' && Number.isFinite(rawProduced) ? rawProduced : null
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

function replayRunRow(file: string, warnings: string[]): GcStatRecord | null {
  const seen = dayOfFile(file, 'finished')
  if (seen === null) {
    warnings.push(`could not read ${oneLine(file)} to record it before pruning`)
    return null
  }
  const verdict = seen.parsed?.verdict
  return {
    kind: 'replay-run',
    date: seen.date,
    ...(typeof verdict === 'string' ? { verdict } : {}),
  }
}

function reportRow(file: string): GcStatRecord | null {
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
function liveProposals(scope: string, opts: StoreScopeOptions, onError: (err: StoreError) => void): StoredProposal[] {
  return ['merged', 'pending'].flatMap((bucket) => listProposals(scope, bucket, { ...opts, onError }))
}

function pinnedVersions(scope: string, opts: StoreScopeOptions, paths: StoreLayoutPaths, onError: (err: StoreError) => void): Set<string> {
  const pinned = new Set<string>()
  for (const proposal of liveProposals(scope, opts, onError)) {
    // Only `beforeHash` is a rollback target. `afterHash` describes the body that
    // is currently live, so no stored copy is needed for it.
    if (typeof proposal?.beforeHash === 'string') pinned.add(proposal.beforeHash)
  }
  // Legacy fallback: merged proposals written before `beforeHash` existed rely
  // on their ledger `before`. The ledger is append-only, so `after` must stay
  // out of this set — every write records one, and pinning those turned
  // `VERSION_RETENTION` into a knob that could never prune anything.
  let ledger: Record<string, unknown>[] = []
  try {
    ledger = readJsonl<Record<string, unknown>>(paths.ledger)
  } catch (err) {
    // The ledger is the fallback source of rollback targets. Unreadable, we
    // cannot know what is pinned, so nothing may be pruned.
    if (typeof onError === 'function') onError({ file: paths.ledger, message: (err as Error).message })
    return pinned
  }
  // Only a `before` that something could still roll back is pinned: a write
  // driven by a proposal that is still in merged/ or pending/, or a human
  // restore whose previous body may be wanted back. Pinning *every* `before`
  // pinned every version ever written — every write records one — so
  // `VERSION_RETENTION` could never prune anything in a real store, the same
  // way pinning `after` used to.
  const reachable = new Set<string>(
    [...listProposals(scope, 'merged', { ...opts, onError }), ...listProposals(scope, 'pending', { ...opts, onError })]
      .map((proposal) => proposal?.id)
      .filter(Boolean),
  )
  for (const entry of ledger) {
    const rawReason = entry?.reason
    const reason = typeof rawReason === 'string' ? rawReason : ''
    const rawBefore = entry?.before
    const before = typeof rawBefore === 'string' ? rawBefore : null
    const fromProposal = /proposal:([^\s]+)/.exec(reason)?.[1]
    if (fromProposal) {
      if (before !== null && reachable.has(fromProposal)) pinned.add(before)
      continue
    }
    if (reason.startsWith('restore:')) {
      if (before !== null) pinned.add(before)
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
    if (before !== null && reason.startsWith('rollback:')) pinned.add(before)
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
function pinnedReplayRuns(scope: string, opts: StoreScopeOptions, onError: (err: StoreError) => void): Set<string> {
  const pinned = new Set<string>()
  // Only a change that is still live can need its evidence read again.
  for (const proposal of liveProposals(scope, opts, onError)) {
    const runId = proposal?.replay?.runId
    if (typeof runId === 'string' && runId !== '') pinned.add(runId)
  }
  return pinned
}

/**
 * Queue days a pending proposal still needs.
 *
 * A pending proposal can be accepted only while the observations it cites are
 * still in the queue, so retention must not delete those day files out from
 * under the gate. Merged proposals are settled: their evidence is frozen in
 * `evidenceSnapshot`, and `gc:queue-pruned` lets the views explain why the
 * retained queue no longer holds it (`pruned-by-retention`).
 */
function pinnedQueueDays(scope: string, opts: StoreScopeOptions, onError: (err: StoreError) => void): Set<string> {
  const pinned = new Set<string>()
  const citedIds = new Set<string>()
  const citedSessions = new Set<string>()
  // A pending proposal in either store can cite an observation retained in the
  // queue being pruned (a user proposal can cite a project row, and vice versa),
  // so collect citations from both stores' pending proposals and match them
  // against this store's queue rows. Snapshot queue days are local to the store
  // that owns the proposal, so only they contribute direct day pins.
  const pendingScopes = scope === 'user' ? ['user', 'project'] : ['project', 'user']
  for (const pendingScope of pendingScopes) {
    for (const proposal of listProposals(pendingScope, 'pending', { ...opts, onError })) {
      const evidence = Array.isArray(proposal?.evidence) ? proposal.evidence : []
      for (const entry of evidence) {
        if (entry && typeof entry === 'object') {
          const id = (entry as { observationId?: unknown }).observationId
          const session = (entry as { session?: unknown }).session
          if (typeof id === 'string' && id !== '') citedIds.add(id)
          if (typeof session === 'string' && session !== '') citedSessions.add(session)
        }
      }
      if (pendingScope !== scope) continue
      const snapshot = Array.isArray(proposal?.evidenceSnapshot) ? proposal.evidenceSnapshot : []
      for (const entry of snapshot) {
        if (!entry || typeof entry !== 'object') continue
        const id = (entry as { observationId?: unknown }).observationId
        const day = (entry as { queueDay?: unknown }).queueDay
        if (typeof id === 'string' && id !== '') citedIds.add(id)
        if (typeof day === 'string' && day !== '') pinned.add(day.slice(0, 10))
      }
    }
  }
  if (citedIds.size === 0 && citedSessions.size === 0) return pinned
  try {
    for (const entry of readQueueRowEntries(scope, opts)) {
      const record = entry.record as { id?: unknown; session?: unknown }
      const id = typeof record?.id === 'string' ? record.id : null
      const session = typeof record?.session === 'string' ? record.session : null
      if ((id !== null && citedIds.has(id)) || (session !== null && citedSessions.has(session))) {
        pinned.add(entry.day)
      }
    }
  } catch {
    /* an unreadable queue cannot tell us which days are cited */
  }
  return pinned
}

export function planGc(scope: string, { cwd = process.cwd(), home, config = {}, now = Date.now() }: PlanGcOptions = {}): GcPlan {
  const paths = layout(scope, { cwd, home })
  const queueDays = days(config.QUEUE_RETENTION_DAYS, 90)
  const versionKeep = keep(config.VERSION_RETENTION, 50)
  const replayDays = days(config.REPLAY_RETENTION_DAYS, 90)
  const batchDays = days(config.BATCH_RETENTION_DAYS, 90)
  const reportDays = days(config.REPORT_RETENTION_DAYS, 90)
  const usageDays = days(config.USAGE_RETENTION_DAYS, 180)

  const warnings: string[] = []
  // An unreadable proposal hides the hashes and run ids that pinning depends on,
  // so a store in that state must not prune what a rollback might need.
  const unreadable: GcUnreadable[] = []
  const unreadableFiles = new Set<string>()
  // Proposals and the ledger both decide what pinning protects, so one callback
  // serves both and one skip decision covers them.
  const onProposalError = (err: StoreError) => {
    // Both pinning passes walk the same buckets, so the same file arrives twice.
    if (unreadableFiles.has(err.file)) return
    unreadableFiles.add(err.file)
    unreadable.push({ file: err.file, bucket: err.bucket, message: err.message })
  }

  const recallDir = path.join(paths.stats, 'recalls')
  const recalls = readdir(recallDir, warnings)
    .filter((entry) => entry.isFile() && QUEUE_FILE.test(entry.name) &&
      Date.parse(entry.name.slice(0, 10)) + DAY_MS <= now - usageDays * DAY_MS)
    .map((entry) => path.join(recallDir, entry.name))
  const queue: string[] = []
  const pinnedDays = pinnedQueueDays(scope, { cwd, home }, onProposalError)
  try {
    for (const entry of fs.readdirSync(paths.queue, { withFileTypes: true })) {
      if (!entry.isFile()) continue
      const match = QUEUE_FILE.exec(entry.name)
      if (!match) continue
      if (pinnedDays.has(match[1])) continue
      const date = Date.parse(`${match[1]}T00:00:00Z`)
      if (Number.isFinite(date) && date < now - queueDays * DAY_MS) {
        queue.push(path.join(paths.queue, entry.name))
      }
    }
  } catch (err) {
    const failure = err as NodeJS.ErrnoException
    if (failure.code !== 'ENOENT') warnings.push(`could not read ${oneLine(paths.queue)} (${oneLine(failure.code ?? failure.message)})`)
  }

  const versions: string[] = []
  const pinned = pinnedVersions(scope, { cwd, home }, paths, onProposalError)
  for (const entry of readdir(paths.versions, warnings)) {
    if (!entry.isDirectory()) continue
    const dir = path.join(paths.versions, entry.name)
    const files = listFiles(dir, warnings)
      // Only files this kernel wrote. Pruning any `.md` in a versions directory
      // deleted a hand-copied `notes.md` while leaving `2024-01-01.txt` forever
      // — a rule the `versions` command did not share.
      .filter((file) => VERSION_FILE.test(path.basename(file)))
      .map((file) => {
        try {
          return { file, mtime: fs.statSync(file).mtimeMs }
        } catch {
          return null
        }
      })
      .filter((item): item is { file: string; mtime: number } => item !== null)
      .sort((a, b) => b.mtime - a.mtime)
      .filter((item) => !pinned.has(path.basename(item.file, '.md')))
    for (const item of files.slice(versionKeep)) versions.push(item.file)
  }

  const citedRuns = pinnedReplayRuns(scope, { cwd, home }, onProposalError)
  // Only files this kernel wrote: a hand-written `notes.txt` in a history
  // directory is not history, and deleting it by location is the same overreach
  // `versions/` had.
  const replayRuns = listFiles(paths.replayRuns, warnings).filter(
    (file) =>
      REPLAY_RUN_FILE.test(path.basename(file)) &&
      oldEnough(file, now - replayDays * DAY_MS) &&
      !citedRuns.has(path.basename(file, '.json')),
  )
  const batches = listFiles(paths.batches, warnings).filter(
    (file) => BATCH_FILE.test(path.basename(file)) && oldEnough(file, now - batchDays * DAY_MS),
  )
  const reports = listFiles(paths.reports, warnings).filter((file) => oldEnough(file, now - reportDays * DAY_MS))
  // `listFiles` takes files only, so a report written as a *bundle* in a
  // subdirectory is never pruned — and `counts.reports` counting only files made
  // it look like the whole directory was under retention. Same shape as the
  // foreign-version report: name what this command will not touch, so the reader
  // is not told a retention promise that does not hold.
  const unmanagedReports = readdir(paths.reports, warnings)
    .filter((entry) => !entry.isFile())
    .map((entry) => path.join(paths.reports, entry.name))

  let usage: GcUsage = { file: paths.usage, dropped: 0, keep: [] }
  if (fs.existsSync(paths.usage)) {
    let records: UsageRecord[] | null
    try {
      records = readJsonl<UsageRecord>(paths.usage)
    } catch (err) {
      // Rewriting a torn log from the rows that happen to parse would drop the
      // rest permanently. Skip it and say why.
      warnings.push(`could not read ${paths.usage} (${(err as Error).message}); usage retention skipped`)
      records = null
    }
    if (records === null) {
      usage = { file: paths.usage, dropped: 0, keep: [], skipped: true }
    } else {
    const keepRecords = records.filter((record) => {
      const ts = Date.parse(record?.ts)
      return !Number.isFinite(ts) || ts >= now - usageDays * DAY_MS
    })
    usage = { file: paths.usage, dropped: records.length - keepRecords.length, keep: keepRecords }
    }
  }

  // Export snapshots that no active host link (or managed host copy) still
  // references are safe to prune. Referenced snapshots (including tombstoned
  // ones still linked by a host) are always preserved.
  const snapshots: string[] = []
  {
    const snapshotsRoot = path.join(paths.exports, 'snapshots')
    if (fs.existsSync(snapshotsRoot)) {
      const referenced = new Set<string>()
      const markReference = (candidate: string): void => {
        try {
          const resolved = fs.realpathSync(candidate)
          referenced.add(resolved)
        } catch {
          referenced.add(path.resolve(candidate))
        }
      }
      const roots: string[] = []
      for (const target of selectTargets({ all: true }, { cwd, home }) ?? []) {
        for (const targetScope of ['project', 'user']) {
          try {
            roots.push(targetRoot(target, { scope: targetScope, cwd, home }))
          } catch {
            /* target unavailable */
          }
        }
      }
      for (const rootDir of [...new Set(roots)]) {
        let entries: fs.Dirent[]
        try {
          entries = fs.readdirSync(rootDir, { withFileTypes: true })
        } catch {
          continue
        }
        for (const entry of entries) {
          if (!entry.isSymbolicLink()) continue
          const dest = path.join(rootDir, entry.name)
          try {
            const link = fs.readlinkSync(dest)
            const resolved = path.resolve(fs.realpathSync(path.dirname(dest)), link)
            markReference(resolved)
          } catch {
            try {
              markReference(path.resolve(fs.realpathSync(dest)))
            } catch {
              /* dangling target cannot reference a snapshot */
            }
          }
        }
      }
      for (const storeScope of ['project', 'user']) {
        const storeRoot = layout(storeScope, { cwd, home }).root
        try {
          const parsed = JSON.parse(fs.readFileSync(path.join(storeRoot, 'exports', 'host-manifest.json'), 'utf8'))
          for (const record of Object.values(parsed?.entries ?? {})) {
            const entry = record as { source?: unknown; dest?: unknown } | null
            const dest = typeof entry?.dest === 'string' ? entry.dest : null
            // A host-manifest row whose destination is gone is not an active reference.
            if (!dest || !fs.existsSync(dest)) continue
            const source = entry?.source
            if (typeof source === 'string' && source) markReference(source)
          }
        } catch {
          /* no host manifest in this scope */
        }
      }
      let digestDirs: fs.Dirent[]
      try {
        digestDirs = fs.readdirSync(snapshotsRoot, { withFileTypes: true })
      } catch {
        digestDirs = []
      }
      for (const digestDir of digestDirs) {
        if (!digestDir.isDirectory() || digestDir.name.startsWith('.')) continue
        const digestPath = path.join(snapshotsRoot, digestDir.name)
        let skillDirs: fs.Dirent[]
        try {
          skillDirs = fs.readdirSync(digestPath, { withFileTypes: true })
        } catch {
          continue
        }
        for (const skillDir of skillDirs) {
          if (!skillDir.isDirectory() || skillDir.name.startsWith('.')) continue
          const leaf = path.join(digestPath, skillDir.name)
          let real = leaf
          try {
            real = fs.realpathSync(leaf)
          } catch {
            /* use lexical path */
          }
          if (!referenced.has(real) && !referenced.has(path.resolve(leaf))) snapshots.push(leaf)
        }
      }
    }
  }

  if (unreadable.length > 0) {
    // Refusing to prune is recoverable; deleting a version a broken proposal
    // still needs is not. Keep the historical notes too, so the reason is in
    // the plan the operator reads.
    warnings.push(
      `${unreadable.length} file(s) that decide what is pinned could not be read, ` +
        'so versions and replay runs are not pruned',
      ...unreadable.map((err) => `unreadable ${err.file} (${err.message})`),
    )
    versions.length = 0
    replayRuns.length = 0
    queue.length = 0
  }

  // What each file about to go held, built before anything is deleted: the dry
  // run must show the same rows it would write, or the side effect of `--write`
  // is the one thing an operator cannot review.
  const statsRows: GcStatsEntry[] = []
  const note = (file: string, row: GcStatRecord | null) => {
    if (row !== null) statsRows.push({ file, row })
  }
  for (const file of queue) note(file, queueDayRow(file, warnings))
  for (const file of batches) note(file, batchRow(file, warnings))
  for (const file of replayRuns) note(file, replayRunRow(file, warnings))
  for (const file of reports) note(file, reportRow(file))

  return {
    scope,
    paths,
    plans: { queue, versions, replayRuns, batches, reports, recalls, snapshots },
    pinnedQueueDays: [...pinnedDays].sort(),
    retention: { queue: queueDays, replay: replayDays, versions: versionKeep, batches: batchDays, reports: reportDays, usage: usageDays },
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

export function applyGc(plan: GcPlan, { write = false }: { write?: boolean } = {}): GcApplyResult {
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
  const removed: string[] = []
  const warnings = [...(plan.warnings ?? [])]
  // Deleting a batch deletes the only record that it produced nothing, and a
  // loop that has been idle for months then looks healthy. Keep the verdict in
  // the ledger, which is never pruned, before the file goes.
  const paths = layout(plan.scope, { write: false, cwd: plan.cwd, home: plan.home })
  // A batch whose deletion fails would otherwise get a fresh verdict on every
  // run, and `doctor` would count one batch three times. One verdict per batch.
  const alreadyRecorded = new Set<string | undefined>()
  try {
    for (const entry of readJsonl<LedgerRecordInput>(paths.ledger)) {
      if (entry?.event === 'batch:pruned' && typeof entry.id === 'string') alreadyRecorded.add(entry.id)
    }
  } catch {
    /* Keep the recorded set empty. An unreadable ledger must not look like
       "everything was already recorded": the batch verdict append below then
       fails closed before any batch file is deleted. */
  }
  for (const file of plan.plans.batches ?? []) {
    let batch: { produced?: unknown; id?: string; records?: unknown } | null
    try {
      batch = JSON.parse(fs.readFileSync(file, 'utf8')) as { produced?: unknown; id?: string; records?: unknown } | null
    } catch {
      /* a batch that cannot be read leaves no verdict behind */
      continue
    }
    if (!batch || typeof batch.produced !== 'number') continue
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
  // Queue retention is explainable only if the ledger says which day was
  // pruned and how many rows it held. Write that event before deleting: a
  // ledger that cannot record the prune fails closed with the file still in
  // place. `observationDigests` lets a snapshot be matched to its pruned day
  // without republishing the observation ids.
  const recordedQueuePrunes = new Set<string>()
  try {
    for (const entry of readJsonl<LedgerRecordInput>(paths.ledger)) {
      if (entry?.event === 'gc:queue-pruned' && typeof entry.date === 'string') recordedQueuePrunes.add(entry.date)
    }
  } catch {
    /* unreadable ledger: the append below fails closed before any queue file is removed */
  }
  for (const file of plan.plans.queue ?? []) {
    const date = path.basename(file, '.jsonl')
    if (recordedQueuePrunes.has(date)) continue
    let rows: unknown[] = []
    try {
      const parsed = readJsonl(file)
      rows = Array.isArray(parsed) ? parsed : []
    } catch {
      rows = []
    }
    const observationDigests = rows
      .map((row) => (row && typeof row === 'object' && typeof (row as { id?: unknown }).id === 'string'
        ? sha256((row as { id: string }).id).slice(0, 12)
        : null))
      .filter((value): value is string => value !== null)
    appendLedger(plan.scope, {
      ts: nowIso(),
      scope: plan.scope,
      event: 'gc:queue-pruned',
      file: path.basename(file),
      date,
      count: rows.length,
      retentionDays: plan.retention?.queue ?? null,
      ...(observationDigests.length > 0 ? { observationDigests } : {}),
    }, { cwd: plan.cwd, home: plan.home })
    recordedQueuePrunes.add(date)
  }
  for (const files of Object.values(plan.plans)) {
    for (const file of files) {
      try {
        fs.rmSync(file, { recursive: true, force: true })
        removed.push(file)
      } catch (err) {
        // A file that would not delete is the difference between "pruned" and
        // "looked pruned"; saying nothing repeats the silent-zero mistake.
        // `file` is a path and can be a name someone else chose: a newline in it
        // would print a `WARNING:` line that the kernel did not write.
        const failure = err as NodeJS.ErrnoException
        warnings.push(`could not remove ${oneLine(file)} (${oneLine(failure.code ?? failure.message)})`)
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
  const plannedRows = (plan.stats?.rows ?? []).filter((entry) => removedSet.has(entry.file))
  let statsRecorded = 0
  for (const entry of plannedRows) {
    try {
      appendJsonl(plan.stats.file, { ts: nowIso(), scope: plan.scope, ...entry.row })
      statsRecorded += 1
    } catch (err) {
      const failure = err as NodeJS.ErrnoException
      warnings.push(
        `could not record what ${oneLine(entry.file)} held before it was pruned (${oneLine(failure.code ?? failure.message)}); ` +
          'the report will under-count this window',
      )
    }
  }
  // Planned is not removed. Reporting the plan counts under a "files removed"
  // header said `versions 1` while the delete had failed.
  const failed = warnings.filter((warning) => warning.startsWith('could not remove '))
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

export function formatGc(plan: Pick<GcPlan, 'plans'>): string {
  const rows = Object.entries(plan.plans).map(
    ([name, files]) => `${name.padEnd(12)} ${String(files.length).padStart(4)}`,
  )
  return rows.join('\n')
}
