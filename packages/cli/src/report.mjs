/**
 * `nebis report`: the loop as one funnel, and the gate as one table.
 *
 * Every number here already exists in the store. What did not exist was a view
 * that put the four stages in one place — captured, reflected, gated, consumed —
 * because they live in four file families (queue, batches, proposals, usage) that
 * share nothing but an id. `analytics` answers "how much", `status` answers
 * "right now", and neither answers "where in this loop did the work stop".
 *
 * Three rules shape the output, and each one is a failure this file is written
 * against:
 *
 * 1. **Every printed number is derivable from `--json`.** The funnel's text is a
 *    rendering of the payload, never a second computation: two numbers that
 *    disagree are worse than no number, because only one of them can be right.
 * 2. **A pruned window is not an empty window.** Retention removes queue days,
 *    replay runs and closed batches; a view that prints 0 for "we deleted it"
 *    reports a fact about the store as a fact about the loop. `coverage` says
 *    which windows are fully held, and `history` (written by `gc` as it prunes)
 *    is the only thing that can answer for the rest.
 * 3. **A refusal is grouped by what kind of no it was.** "measured and did not
 *    clear the bar" and "the evidence points at another body" look identical in a
 *    bare count and call for opposite reactions. `refusal.mjs` names both.
 *
 * Not a collection format. `analytics` is one — its nodes carry merge rules and a
 * collector unions them. This one is a *local* view: its detail is per-session,
 * per-proposal and per-skill identity, and joining two machines' identities is
 * the disclosure the team-level aggregates exist to avoid. `mergeable: false` is
 * therefore part of the payload, not a footnote.
 */

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { VERSION, die, loadConfig, out, resolvedScope } from './cli-core.mjs'
import { assertDays } from './days.mjs'
import { confidenceWordOf, isFixture, lifecycleSummary } from './lifecycle.mjs'
import { judgeProposal } from './proposal.mjs'
import { discoverProjectRoot } from './scope.mjs'
import { adviceFor, categoryLabel, categoryOf, refusalOfProposal, toneOf } from './refusal.mjs'
import { DEFAULT_LOCALE, resolveLocale } from './locale.mjs'
import {
  BATCH_ID,
  droppedTurns,
  layout,
  listProposals,
  listSkills,
  proposalsSince,
  readBatch,
  readMemory,
  readQueueSince,
  readUsage,
  summarizeBatch,
} from './store.mjs'
import { exists, nowIso, oneLine, readJsonl, sha256 } from './util.mjs'
import { writeReport } from './report-html.mjs'
import { observedSessions, skillDescriptionSources, summarizeQueue } from './views.mjs'

export { assertDays } from './days.mjs'

export const REPORT_FORMAT = 'nebis.report'
export const REPORT_FORMAT_VERSION = 1

const DAY_MS = 24 * 60 * 60 * 1000
/** How many pending verdicts the text view lists before pointing at `--json`. */
const PENDING_LISTED = 10
/** How many decisions the report lists before pointing at `proposal list`. */
const RECENT_LISTED = 10
const PROPOSAL_BUCKETS = ['pending', 'merged', 'rejected', 'rolled_back']
const QUEUE_FILE = /^(\d{4}-\d{2}-\d{2})\.jsonl$/

function days(value, fallback) {
  const number = Number(value)
  return Number.isFinite(number) && number > 0 ? number : fallback
}

function pct(part, whole) {
  return whole > 0 ? Number((part / whole).toFixed(3)) : null
}

function dayOf(value) {
  const when = typeof value === 'string' ? Date.parse(value) : NaN
  return Number.isFinite(when) ? new Date(when).toISOString().slice(0, 10) : null
}

/**
 * When a proposal was decided, in the sense that belongs to its bucket.
 *
 * One precedence chain over all three stamps attributed a *rollback* to its merge
 * date: a skill rolled back this week but merged four months ago fell out of every
 * short window, and the report said nothing had been rolled back. A rolled-back
 * proposal carries both stamps, so the bucket decides which one means "decided".
 */
function decidedWhen(proposal, bucket) {
  const value =
    bucket === 'rolled_back'
      ? proposal?.rolledBackAt ?? proposal?.appliedAt ?? proposal?.ts
      : bucket === 'rejected'
        ? proposal?.rejectedAt ?? proposal?.ts
        : proposal?.appliedAt ?? proposal?.ts
  const when = typeof value === 'string' ? Date.parse(value) : NaN
  return Number.isFinite(when) ? when : NaN
}

/**
 * When a proposal was *written*, which is not when it was decided.
 *
 * The funnel's first gate number is "filed in this window", and a proposal filed
 * four months ago and rejected today is a decision in this window but not a
 * filing. Using the decision time for both counted it twice under two names and
 * inflated the per-batch rate — the one number a reader uses to decide whether
 * reflection is producing too much.
 */
function filedWhen(proposal) {
  const when = typeof proposal?.ts === 'string' ? Date.parse(proposal.ts) : NaN
  return Number.isFinite(when) ? when : NaN
}

/**
 * How much of the requested window the store still holds.
 *
 * This is the honesty machinery, and it is why the report does not simply divide
 * by `days`. Retention is a per-file-family knob: queue 90 days, replays 90,
 * batches 90, usage 180 by default. A 180-day report over a store that prunes the
 * queue at 90 has half its window missing, and the only correct way to say so is
 * to compare the oldest retained row with the window's start.
 */
function coverageOf(scope, { cwd, home }, sinceMs, usageRows, statsRows, warnings) {
  const paths = layout(scope, { cwd, home })

  const queueDays = []
  try {
    for (const name of fs.readdirSync(paths.queue)) {
      const match = QUEUE_FILE.exec(name)
      if (match) queueDays.push(match[1])
    }
  } catch (err) {
    if (err.code !== 'ENOENT') warnings.push(`could not read ${oneLine(paths.queue)} (${oneLine(err.code ?? err.message)})`)
  }
  queueDays.sort()

  const oldestOf = (values) => {
    let oldest = null
    for (const value of values) {
      const when = typeof value === 'string' ? Date.parse(value) : NaN
      if (!Number.isFinite(when)) continue
      if (oldest === null || when < oldest.when) oldest = { when, at: value }
    }
    return oldest
  }

  const usageOldest = oldestOf(usageRows.map((row) => row?.ts))
  const batchDays = []
  try {
    for (const entry of fs.readdirSync(paths.batches)) {
      if (!entry.endsWith('.json')) continue
      try {
        const stat = fs.statSync(path.join(paths.batches, entry))
        batchDays.push(new Date(stat.mtimeMs).toISOString())
      } catch {
        /* a batch that vanished between readdir and stat is not a gap */
      }
    }
  } catch (err) {
    if (err.code !== 'ENOENT') warnings.push(`could not read ${oneLine(paths.batches)} (${oneLine(err.code ?? err.message)})`)
  }
  const batchOldest = oldestOf(batchDays)
  const statDays = statsRows.map((row) => row?.date).filter((day) => typeof day === 'string').sort()

  // `complete` is null when there is nothing to measure: an empty store is not a
  // truncated window, and printing `false` would read as "retention ate your
  // history" on the first day of use.
  //
  // One day of slack, because these are day-granular: a queue file dated the same
  // day the window opens starts at that day's midnight, which is *after* a window
  // measured from "now". Without it every complete window reported itself as one
  // day short, and a warning that fires always is a warning nobody reads.
  const holds = (oldestIso) => (oldestIso === null ? null : Date.parse(oldestIso) <= sinceMs + DAY_MS)

  return {
    queue: {
      firstDay: queueDays[0] ?? null,
      lastDay: queueDays[queueDays.length - 1] ?? null,
      days: queueDays.length,
      complete: queueDays.length === 0 ? null : holds(`${queueDays[0]}T00:00:00Z`),
    },
    usage: { first: usageOldest?.at ?? null, complete: holds(usageOldest?.at ?? null) },
    batches: { first: batchOldest?.at ?? null, complete: holds(batchOldest?.at ?? null) },
    stats: { firstDay: statDays[0] ?? null, lastDay: statDays[statDays.length - 1] ?? null, rows: statsRows.length },
  }
}

/**
 * What `gc` recorded on its way out, before it deleted anything.
 *
 * The rows are counts, never identities: a pruned queue day contributes how many
 * turns it held and how many were learnable, not who or what they were. That is
 * what makes this safe to keep forever and insufficient to reconstruct a session
 * — which is the point, since the data it describes was deleted on purpose.
 */
function historyOf(statsRows, sinceMs, warnings) {
  const before = []
  let inside = 0
  for (const row of statsRows) {
    const when = typeof row?.date === 'string' ? Date.parse(`${row.date}T00:00:00Z`) : NaN
    if (!Number.isFinite(when)) continue
    if (when < sinceMs) before.push(row)
    else inside += 1
  }
  if (inside > 0) {
    // `gc` pruned files that the requested window also covers, so the window's
    // own counts are missing them. Saying so is the difference between a lower
    // bound and a wrong total.
    warnings.push(
      `${inside} pruned day(s) fall inside this window: retention is shorter than --days, ` +
        'so the counts here are a lower bound',
    )
  }
  const sum = (rows, field) => rows.reduce((total, row) => total + (Number(row?.[field]) || 0), 0)
  const sumSignals = (rows, type) =>
    rows.reduce((total, row) => total + (Number(row?.signals?.[type]) || 0), 0)
  const dates = before.map((row) => row.date).sort()
  const distinctDays = new Set(dates).size
  const queueRows = before.filter((row) => row.kind === 'queue-day')
  const batchRows = before.filter((row) => row.kind === 'batch')
  const runRows = before.filter((row) => row.kind === 'replay-run')
  const reportRows = before.filter((row) => row.kind === 'report')
  return {
    from: dates[0] ?? null,
    to: dates[dates.length - 1] ?? null,
    // A day can contribute three rows (a queue file, a batch, a replay run), so
    // counting rows made "12 days" describe a single afternoon.
    days: distinctDays,
    rows: dates.length,
    records: sum(queueRows, 'records'),
    learnable: sum(queueRows, 'learnable'),
    signals: { S1: sumSignals(queueRows, 'S1'), S2: sumSignals(queueRows, 'S2') },
    batches: sum(batchRows, 'batches'),
    productiveBatches: sum(batchRows, 'productive'),
    replayRuns: runRows.length,
    reports: reportRows.length,
    rowsInsideWindow: inside,
  }
}

/** Skills the agent opened, per name, over every usage row the store still holds. */
function readsBySkill(usageRows, sinceMs) {
  const byName = new Map()
  const totals = { all: 0, byKind: { skill: 0, memory: 0, proposal: 0 } }
  for (const row of usageRows) {
    const kind = typeof row?.kind === 'string' ? row.kind : null
    const when = typeof row?.ts === 'string' ? Date.parse(row.ts) : NaN
    const windowed = Number.isFinite(when) && when >= sinceMs
    if (windowed) {
      totals.all += 1
      if (kind in totals.byKind) totals.byKind[kind] += 1
    }
    if (kind !== 'skill') continue
    const name = String(row?.name ?? '')
    if (name === '') continue
    const entry = byName.get(name) ?? { name, reads: 0, inWindow: 0, lastRead: null }
    entry.reads += 1
    if (windowed) entry.inWindow += 1
    if (!entry.lastRead || String(row.ts) > entry.lastRead) entry.lastRead = String(row.ts)
    byName.set(name, entry)
  }
  return { byName, totals }
}

/**
 * What `proposal accept` would do with a pending proposal, without doing it.
 *
 * `judgeProposal` is the function `accept` itself calls; this only turns its
 * answer into the row a renderer prints. Nothing here decides anything: a report
 * that predicts a different answer from the command it predicts is a report
 * nobody can act on.
 *
 * `settles` says what `accept` does with a proposal it refuses — move it to
 * `rejected/` with the kernel's sentence, or leave it waiting. The panel offers
 * "merge" only for the second kind, and reads this rather than keeping its own
 * table of which type does which.
 */
function vetoOf(scope, proposal, { cwd, config, usageBase, memory = null }) {
  const decision = judgeProposal(scope, proposal, { cwd, config, usage: usageBase, memory })
  if (decision.merge) return null
  return {
    type: decision.type,
    settles: decision.settle,
    code: decision.code,
    category: decision.category,
    tone: decision.tone,
    detail: oneLine(decision.reason, 200),
  }
}

/**
 * What `proposal accept` would decide about one proposal, without doing it.
 *
 * The report evaluates every pending proposal against one shared usage object (it
 * is expensive and the answer is the same for all of them); `explain` asks about
 * one, so it is cheaper to assemble the object here once. Both end in the same
 * `vetoOf`, which asks `judgeProposal` — the function `proposal accept` itself
 * calls. That is the point: there is one definition of "would this pass".
 */
export function vetoOfProposal(scope, proposal, { cwd = process.cwd(), config = {}, memory = null } = {}) {
  return vetoOf(scope, proposal, { cwd, config, memory })
}

/**
 * Build the report payload. Pure with respect to the store: it reads and never
 * writes, never takes a lock, and never runs a command.
 */
export function buildReport(
  scope,
  { cwd = process.cwd(), home = os.homedir(), days: requestedDays, config = {}, now = Date.now(), locale = DEFAULT_LOCALE } = {},
) {
  const warnings = []
  const retention = {
    queue: days(config.QUEUE_RETENTION_DAYS, 90),
    replay: days(config.REPLAY_RETENTION_DAYS, 90),
    batches: days(config.BATCH_RETENTION_DAYS, 90),
    usage: days(config.USAGE_RETENTION_DAYS, 180),
    reports: days(config.REPORT_RETENTION_DAYS, 90),
  }
  // The default window is the *shortest* retention among the stages this report
  // describes, not the longest: a report whose first screen is a coverage caveat
  // teaches the reader to skip the caveat. Ask for `--days 180` and the caveat is
  // there, correctly, because the queue really is shorter than that.
  const windowDays =
    Number(requestedDays) > 0
      ? Math.min(3650, Math.floor(Number(requestedDays)))
      : Math.min(retention.queue, retention.replay, retention.batches)
  const sinceMs = now - windowDays * DAY_MS
  const since = new Date(sinceMs).toISOString()
  const paths = layout(scope, { cwd, home })

  // Capture: the loop's input, and the turns it lost.
  const queue = readQueueSince(scope, sinceMs, { cwd, home, onError: (err) => warnings.push(warnOf(err)) })
  const captured = summarizeQueue(queue)
  const dropped = droppedTurns(scope, { cwd, home, days: windowDays, now })
  const droppedByReason = {}
  for (const row of dropped) droppedByReason[row.reason] = (droppedByReason[row.reason] ?? 0) + 1

  // Reflection: how many windows closed, and how many produced nothing.
  //
  // `unreadable` is counted rather than swallowed: a torn batch skipped in
  // silence made the reflection stage read as "0 batches", and the only
  // explanation on screen then blamed retention — a claim the store contradicts,
  // because the file is still there. One torn file must not take the report down,
  // but it must not disappear either.
  const batches = { closed: 0, productive: 0, empty: 0, undecided: 0, unreadable: 0 }
  try {
    for (const name of fs.readdirSync(paths.batches).filter((file) => file.endsWith('.json'))) {
      try {
        const batch = JSON.parse(fs.readFileSync(path.join(paths.batches, name), 'utf8'))
        if (batch?.closeReason !== 'done') continue
        const closedAt = Date.parse(batch.closedAt ?? batch.created ?? '')
        if (Number.isFinite(closedAt) && closedAt < sinceMs) continue
        batches.closed += 1
        if (typeof batch.produced !== 'number') batches.undecided += 1
        else if (batch.produced === 0) batches.empty += 1
        else batches.productive += 1
      } catch (err) {
        batches.unreadable += 1
        warnings.push(`${oneLine(path.join(paths.batches, name))} could not be read (${oneLine(err.message, 120)}); its batch is not counted`)
      }
    }
  } catch (err) {
    if (err.code !== 'ENOENT') warnings.push(`could not read ${oneLine(paths.batches)} (${oneLine(err.code ?? err.message)})`)
  }

  const proposals = {}
  for (const bucket of PROPOSAL_BUCKETS) {
    proposals[bucket] = listProposals(scope, bucket, { cwd, onError: (err) => warnings.push(warnOf(err)) })
  }
  // "Filed" is everything *written* in the window, whichever bucket it later
  // landed in: a proposal that is still pending was filed just as much as one
  // that was merged. A proposal with no readable `ts` is counted — an unreadable
  // timestamp must not silently drop work out of the funnel — and `decidedWhen`
  // governs the other three counts.
  const filed = PROPOSAL_BUCKETS.flatMap((bucket) => proposals[bucket]).filter((proposal) => {
    if (isFixture(proposal)) return false
    const when = filedWhen(proposal)
    return !Number.isFinite(when) || when >= sinceMs
  })

  // The batch that is open right now, if any: what `nebis reflect` would work
  // on, how many times it has been tried, and how many proposals have come out
  // of it so far. `reflect --done` records that same count as `produced`, so a
  // reader can be told where in the loop they are — "run reflect" and "close
  // the batch" are different next steps, and `attempts` is what tells them
  // apart. A torn `batch.json` is a warning, not a missing batch: the closed
  // batches above are still counted.
  let openBatch = null
  try {
    const batch = readBatch(scope, {
      cwd,
      home,
      onError: (err) =>
        warnings.push(
          `${oneLine(err?.file ?? 'batch.json')} could not be read (${oneLine(err?.message ?? 'unknown')}); whether a reflection batch is open is unknown`,
        ),
    })
    // What `reflect --done` calls corrupt is not an open batch here either: a
    // file that is not an object, or one whose id is not a batch id, would make
    // the panel's next step a command that refuses.
    if (batch !== null && typeof batch === 'object' && !Array.isArray(batch) && BATCH_ID.test(batch.id ?? '')) {
      // The shape and the age come from the same helper `status` uses, so the
      // views of one batch cannot disagree about how long it has waited, and
      // the moment is read exactly as `reflect --done` reads it.
      const { reason: _why, ...summary } = summarizeBatch(batch, now)
      const counted = proposalsSince(
        PROPOSAL_BUCKETS.flatMap((bucket) => proposals[bucket]),
        Date.parse(batch.created ?? ''),
      )
      openBatch = {
        ...summary,
        produced: counted?.produced ?? null,
        // Proposals whose `ts` cannot be read: they may or may not belong to
        // this batch, and saying so is the only honest answer.
        producedUnknown: counted?.unknown ?? null,
      }
    } else if (batch !== null) {
      warnings.push('batch.json is not a usable batch (not an object, or its id is not a batch id); run `nebis reflect --cancel` to clear it')
    }
  } catch (err) {
    warnings.push(`batch.json could not be read (${oneLine(err?.message ?? 'unknown')}); whether a reflection batch is open is unknown`)
  }

  // Gate: what the human step did, grouped by the kind of no.
  const rejected = proposals.rejected.filter((proposal) => {
    if (isFixture(proposal)) return false
    const when = decidedWhen(proposal, 'rejected')
    return !Number.isFinite(when) || when >= sinceMs
  })
  const byCategory = new Map()
  const byCode = new Map()
  for (const proposal of rejected) {
    const refusal = refusalOfProposal(proposal)
    // The code is the identity; its category comes from the table, not from this
    // proposal. Taking it from the first row seen let `byCode` say `unknown` for a
    // code that `byCategory` had already grouped as `manual`.
    const category = categoryOf(refusal.code)
    const tone = toneOf(category)
    const categoryRow = byCategory.get(category) ?? { category, tone, count: 0 }
    categoryRow.count += 1
    byCategory.set(category, categoryRow)
    const code = byCode.get(refusal.code) ?? {
      code: refusal.code,
      category,
      // The tone travels with the count: a renderer that had to map
      // category -> tone itself would be the second place that mapping lives.
      tone,
      // And so does the category's sentence ("a human said no"): printing the
      // identifier `manual` where the table already has words for it made the
      // panel show a code twice and a meaning nowhere.
      label: categoryLabel(category, { locale }),
      count: 0,
      lastAt: null,
      example: null,
      // The sentence a reader can act on, carried with the count so a renderer
      // does not have to keep its own table of what each code means.
      advice: adviceFor(refusal.code, { locale }),
    }
    code.count += 1
    const at = typeof proposal.rejectedAt === 'string' ? proposal.rejectedAt : proposal.ts
    if (typeof at === 'string' && (code.lastAt === null || at > code.lastAt)) code.lastAt = at
    if (code.example === null) code.example = oneLine(proposal.reason ?? '', 160) || null
    byCode.set(refusal.code, code)
  }

  // Merged and rolled back: the gate's two other endings.
  //
  // A `kind: fixture` proposal is one a maintainer filed to exercise the kernel.
  // Counting it made the gate line say "3 rolled back" for a store whose three
  // rollbacks were two `no-project root test` probes and one real claim — the
  // funnel is the one place a reader looks to judge the gate, so it cannot carry
  // the maintainer's own test data. They are counted apart and named.
  const merged = proposals.merged.filter((proposal) => {
    if (isFixture(proposal)) return false
    const when = decidedWhen(proposal, 'merged')
    return !Number.isFinite(when) || when >= sinceMs
  })
  const forced = merged.filter((proposal) => proposal?.forced === true).length
  const autoMerged = merged.filter(
    (proposal) => Array.isArray(proposal?.overrode) && proposal.overrode.includes('auto-merge'),
  ).length
  const rolledBack = proposals.rolled_back.filter((proposal) => {
    if (isFixture(proposal)) return false
    const when = decidedWhen(proposal, 'rolled_back')
    return !Number.isFinite(when) || when >= sinceMs
  })
  // `rate` is a cohort ratio: of the proposals merged in this window (still
  // merged or since rolled back), how many were rolled back. Counting every
  // rollback in the window over only the still-merged rows could exceed 100%.
  const rolledBackCohort = proposals.rolled_back.filter((proposal) => {
    if (isFixture(proposal)) return false
    const when = typeof proposal.appliedAt === 'string' ? Date.parse(proposal.appliedAt) : NaN
    return !Number.isFinite(when) || when >= sinceMs
  })
  const fixtures = PROPOSAL_BUCKETS.flatMap((bucket) => proposals[bucket]).filter((proposal) => {
    if (!isFixture(proposal)) return false
    const when = filedWhen(proposal)
    return !Number.isFinite(when) || when >= sinceMs
  }).length
  const decided = merged.length + rejected.length + rolledBack.length

  // What the gate decided, newest first. The counts above say how many; a
  // reader asking "what happened to the proposal I filed" needs the rows, and a
  // view that lists only what is still *waiting* cannot answer it. Capped like
  // every other listing here, with the rest counted rather than hidden.
  const recent = []
  for (const [bucket, list] of [
    ['merged', merged],
    ['rejected', rejected],
    ['rolled_back', rolledBack],
  ]) {
    for (const proposal of list) {
      const at = decidedWhen(proposal, bucket)
      // Only a rejection has a refusal; deriving one for a merged proposal
      // would invent a decision that was never made.
      const refusal = bucket === 'rejected' ? refusalOfProposal(proposal) : null
      recent.push({
        id: proposal?.id ?? null,
        bucket,
        scope: proposal?.scope ?? null,
        action: proposal?.action ?? null,
        target: oneLine(proposal?.target ?? '', 120),
        claim: typeof proposal?.claim === 'string' ? oneLine(proposal.claim, 160) : null,
        risk: proposal?.risk ?? null,
        at: Number.isFinite(at) ? new Date(at).toISOString() : null,
        // A merge recorded as forced is either a person overriding a rule or the
        // store's own auto-merge, which is written in the same shape.
        forced: proposal?.forced === true,
        autoMerged: Array.isArray(proposal?.overrode) && proposal.overrode.includes('auto-merge'),
        code: refusal?.code ?? null,
        // The category, the tone and the sentence travel with the code, as they
        // do in `byCode`: a code alone is not something a reader can act on,
        // and a renderer that kept its own table of meanings would drift.
        category: refusal?.category ?? null,
        tone: refusal?.tone ?? null,
        advice: refusal === null ? null : adviceFor(refusal.code, { locale }),
        // The human's own words when a person refused it, or the kernel's
        // sentence when the kernel did. `reasonSource` says which, so a reader
        // is not shown a kernel message as if a person had written it.
        reason: oneLine(proposal?.reason ?? '', 160) || null,
        reasonSource: typeof proposal?.reasonSource === 'string' ? proposal.reasonSource : null,
      })
    }
  }
  // Newest first; a row whose moment is unknown goes last, and ties are broken
  // by id so the same store always prints the same order. The stamps are ISO
  // strings this file normalised, so a plain comparison is the right one.
  recent.sort((a, b) => {
    const at = String(b.at ?? '')
    const other = String(a.at ?? '')
    if (at !== other) return at > other ? 1 : -1
    const id = String(a.id ?? '')
    const otherId = String(b.id ?? '')
    return id === otherId ? 0 : id > otherId ? 1 : -1
  })

  // Pending: what is waiting, and what would happen if it were accepted now.
  //
  // The usage object the gate needs scans the whole queue (`observedSessions`), and
  // a store with nothing pending is the normal state — including every poll a live
  // panel makes. So it is built on first use, not unconditionally: the answer is
  // identical, and the common case stays cheap enough to ask again in a second.
  let usageBase = null
  const usageFor = (proposal) => {
    usageBase ??= observedSessions(scope, cwd)
    if (proposal.scope === 'skill') usageBase.skillSources ??= skillDescriptionSources(cwd, config, { home })
    return usageBase
  }
  const pendingRows = []
  // One memory snapshot for every pending memory proposal: `judgeProposal` used
  // to re-read memory.jsonl once per proposal (O(pending × rows)).
  let memorySnapshot = null
  const memoryFor = () => {
    memorySnapshot ??= readMemory(scope, { cwd })
    return memorySnapshot
  }
  for (const proposal of proposals.pending) {
    let veto = null
    try {
      veto = vetoOf(scope, proposal, {
        cwd,
        config,
        usageBase: usageFor(proposal),
        ...(proposal?.scope === 'memory' ? { memory: memoryFor() } : {}),
      })
    } catch (err) {
      // `veto: null` means "nothing refuses it". An exception means "the kernel
      // could not judge it", which is a third answer: counting it as `wouldPass`
      // told a human a proposal was ready when `accept` would refuse it (an
      // illegal skill name, an unreadable body) — the worst direction to be wrong.
      warnings.push(`could not evaluate ${oneLine(proposal?.id ?? 'a pending proposal')} (${oneLine(err.message, 120)})`)
      veto = {
        type: 'unreadable',
        // The same shape a judged veto has, so a renderer reads one field: the
        // kernel did not decide, so nothing is settled.
        settles: false,
        code: 'not-evaluated',
        category: 'unknown',
        tone: 'unknown',
        detail: oneLine(err.message, 160),
      }
    }
    const ageDays = (() => {
      const when = typeof proposal?.ts === 'string' ? Date.parse(proposal.ts) : NaN
      return Number.isFinite(when) ? Math.floor((now - when) / DAY_MS) : null
    })()
    pendingRows.push({
      id: proposal?.id ?? null,
      scope: proposal?.scope ?? null,
      action: proposal?.action ?? null,
      target: oneLine(proposal?.target ?? '', 120),
      // What the proposal actually says, in a reader's words. A row that shows
      // only `memory` and `w` cannot be recognised as the thing it proposes —
      // and the claim is the one field the person deciding has to read.
      claim: typeof proposal?.claim === 'string' ? oneLine(proposal.claim, 160) : null,
      risk: proposal?.risk ?? null,
      confidence: typeof proposal?.claim === 'string' ? confidenceWordOf(proposal) : null,
      ageDays,
      // The advice rides with the verdict: "the cited session is not in the
      // retained queue" is the sentence a reader can act on, and a code alone
      // is not. It is the same table `nebis explain` prints.
      veto: veto === null ? null : { ...veto, advice: veto.advice ?? adviceFor(veto.code, { locale }) },
    })
  }
  pendingRows.sort((a, b) => Number(Boolean(b.veto)) - Number(Boolean(a.veto)) || String(a.id).localeCompare(String(b.id)))

  // Consumption: what was learned and whether anyone opened it.
  const usageRows = readUsage(scope, { cwd, home, onError: (err) => warnings.push(warnOf(err)) })
  const reads = readsBySkill(usageRows, sinceMs)
  const known = listSkills(scope, { cwd })
  // Windowed, like `consumption.reads` beside it and like `analytics`' own count:
  // a skill read only before the window is not "read in this window", and a report
  // that said both would contradict itself on the same screen.
  const readNames = known.filter((name) => (reads.byName.get(name)?.inWindow ?? 0) > 0)
  const memory = lifecycleSummary(readMemory(scope, { cwd, home, onError: (err) => warnings.push(warnOf(err)) }))

  // History: the part retention deleted, which only `gc` can describe.
  const statsFile = path.join(paths.stats, 'daily.jsonl')
  let statsRows = []
  if (exists(statsFile)) {
    try {
      statsRows = readJsonl(statsFile)
    } catch (err) {
      warnings.push(`could not read ${oneLine(statsFile)} (${oneLine(err.message, 120)}); history before the retained window is unknown`)
    }
  }
  const history = historyOf(statsRows, sinceMs, warnings)
  // A torn stats row is not worth failing over, but a stats line that is not an
  // object at all is a file someone else wrote: name it rather than counting it.
  const malformedStats = statsRows.filter((row) => !row || typeof row !== 'object' || row.kind === undefined)
  if (malformedStats.length > 0) {
    warnings.push(`${malformedStats.length} row(s) in ${oneLine(paths.stats)} are not counts this kernel wrote`)
  }

  return {
    format: REPORT_FORMAT,
    formatVersion: REPORT_FORMAT_VERSION,
    // The team level is built from aggregates for a reason; this document is not
    // one, and a collector that tried to merge two of them would be merging
    // identities.
    mergeable: false,
    generatedAt: nowIso(new Date(now)),
    kernel: { version: VERSION },
    machine: { platform: process.platform, arch: process.arch, node: process.version },
    project: {
      id: sha256(paths.root).slice(0, 12),
      label: scope === 'project' ? path.basename(discoverProjectRoot(cwd, { home })) : null,
    },
    store: { scope, path: paths.root },
    // The language the sentences in this document are written in. A consumer
    // that renders them needs to know, and a document that silently changed
    // language between two reads would be a document nobody could quote.
    locale,
    days: windowDays,
    since,
    retention,
    coverage: coverageOf(scope, { cwd, home }, sinceMs, usageRows, statsRows, warnings),
    capture: {
      records: captured.total,
      learnable: captured.learnable,
      malformed: captured.malformed,
      learnableRate: pct(captured.learnable, captured.total),
      signals: captured.signals,
      corrections: captured.corrections,
      byTool: captured.byTool,
      dropped: { total: dropped.length, byReason: droppedByReason },
    },
    reflection: {
      batches,
      proposalsFiled: filed.length,
      proposalsPerBatch: batches.productive > 0 ? Number((filed.length / batches.productive).toFixed(2)) : null,
      // `null` when no batch is open. The closed batches above are history; this
      // is the one window a person can still act on.
      batch: openBatch,
    },
    gate: {
      filed: filed.length,
      // Filed by a maintainer to exercise the kernel; counted so the numbers can
      // be reconciled, excluded from every gate verdict above.
      fixtures,
      merged: {
        total: merged.length,
        forced,
        autoMerged,
        forcedRate: pct(forced, merged.length),
        acceptRate: pct(merged.length, decided),
      },
      rejected: {
        total: rejected.length,
        byCategory: [...byCategory.values()].sort((a, b) => b.count - a.count || a.category.localeCompare(b.category)),
        byCode: [...byCode.values()].sort((a, b) => b.count - a.count || a.code.localeCompare(b.code)),
        unclassified: rejected.filter((proposal) => refusalOfProposal(proposal).category === 'unknown').length,
        // Kept beside `unclassified` and never summed with it: this one is not a
        // table gap, so the sentence that offers to extend the table is wrong
        // advice for it.
        unrecorded: rejected.filter((proposal) => refusalOfProposal(proposal).category === 'unrecorded').length,
      },
      rolledBack: { total: rolledBack.length, rate: pct(rolledBackCohort.length, merged.length + rolledBackCohort.length) },
      pending: {
        total: pendingRows.length,
        // Pending is a *stock*, not a flow: a proposal filed before the window is
        // still waiting for a human. Saying how many predate the window is what
        // keeps the funnel's four numbers from being read as one cohort.
        outsideWindow: proposals.pending.filter((proposal) => {
          const when = filedWhen(proposal)
          return Number.isFinite(when) && when < sinceMs
        }).length,
        wouldPass: pendingRows.filter((row) => row.veto === null).length,
        refused: pendingRows.filter((row) => row.veto !== null).length,
        oldestDays: pendingRows.reduce((oldest, row) => (row.ageDays !== null && row.ageDays > oldest ? row.ageDays : oldest), 0),
        rows: pendingRows,
      },
      recent: {
        rows: recent.slice(0, RECENT_LISTED),
        more: Math.max(0, recent.length - RECENT_LISTED),
      },
    },
    consumption: {
      skills: {
        names: known.slice().sort(),
        total: known.length,
        read: readNames.length,
        neverRead: known.filter((name) => (reads.byName.get(name)?.inWindow ?? 0) === 0).sort(),
        readRate: pct(readNames.length, known.length),
      },
      reads: reads.totals,
      memory,
    },
    history,
    warnings: [...new Set(warnings)],
  }
}

/** One warning line per unreadable file, in the shape every view reports it. */
function warnOf(err) {
  return `${oneLine(err?.file ?? 'a store file')} could not be read (${oneLine(err?.message ?? 'unknown')}); its rows are not counted`
}

/**
 * The funnel, as text.
 *
 * Order is the loop's order, and each line carries the ratio that decides whether
 * the next stage is even interesting: a capture rate with no learnable turns
 * makes a low merge rate meaningless, and a high merge rate with nothing read
 * afterwards means the loop is producing rules nobody uses.
 */
export function formatReport(report) {
  const rate = (value) => (value === null || value === undefined ? '—' : `${(value * 100).toFixed(1)}%`)
  const { capture, reflection, gate, consumption } = report
  const locale = report.locale ?? DEFAULT_LOCALE
  const lines = [
    `nebis report (${report.store.scope} scope, last ${report.days}d)`,
    `store ${oneLine(report.store.path)}  ·  kernel ${report.kernel.version}  ·  ${report.generatedAt}`,
    '',
    `capture      ${capture.records} turns  ·  ${capture.learnable} learnable (${rate(capture.learnableRate)})` +
      `${capture.malformed > 0 ? `  ·  ${capture.malformed} unreadable` : ''}` +
      `${capture.dropped.total > 0 ? `  ·  ${capture.dropped.total} dropped (${Object.entries(capture.dropped.byReason).map(([reason, count]) => `${reason} ${count}`).join(', ')})` : ''}`,
    `reflection   ${reflection.batches.closed} batches  ·  ${reflection.batches.productive} productive, ${reflection.batches.empty} empty` +
      `  ·  ${reflection.proposalsFiled} proposals filed`,
    `gate         ${gate.filed} filed  ·  ${gate.merged.total} merged (${rate(gate.merged.acceptRate)})` +
      `${gate.merged.forced > 0 ? `  ·  forced ${gate.merged.forced}` : ''}` +
      `  ·  ${gate.rejected.total} rejected  ·  ${gate.rolledBack.total} rolled back` +
      // Named, not dropped: a store with test proposals must say how many it
      // left out, or a reader comparing counts finds a gap with no explanation.
      `${(gate.fixtures ?? 0) > 0 ? `  ·  ${gate.fixtures} fixture(s) not counted` : ''}`,
    `             pending ${gate.pending.total}  ·  would pass now ${gate.pending.wouldPass}` +
      `${gate.pending.refused > 0 ? `  ·  refused ${gate.pending.refused}` : ''}` +
      `${gate.pending.outsideWindow > 0 ? `  ·  ${gate.pending.outsideWindow} filed before this window` : ''}` +
      `${gate.pending.oldestDays > 0 ? `  ·  oldest ${gate.pending.oldestDays}d` : ''}`,
    `consumption  ${consumption.skills.total} skills  ·  ${consumption.skills.read} read (${rate(consumption.skills.readRate)})` +
      `  ·  ${consumption.skills.neverRead.length} never read  ·  memory ${consumption.memory.active} active` +
      `${consumption.memory.expired > 0 ? `, ${consumption.memory.expired} expired` : ''}`,
  ]

  // The window a person can still act on, under the stage it belongs to. What
  // it says is where the loop is: `attempt 0` means reflection has not run yet.
  // It goes directly under the reflection line — pushed at the end of the block
  // it read as a continuation of consumption.
  if (reflection.batch !== null && reflection.batch !== undefined) {
    const open = reflection.batch
    const under = lines.findIndex((line) => line.startsWith('reflection '))
    lines.splice(
      under < 0 ? lines.length : under + 1,
      0,
      `             open ${oneLine(String(open.id ?? 'batch'))}  ·  ${open.records} record(s)  ·  attempt ${open.attempts}` +
        `  ·  ${open.produced === null ? 'produced unknown' : `${open.produced} proposal(s) so far`}` +
        `${open.producedUnknown > 0 ? `  ·  ${open.producedUnknown} could not be placed` : ''}`,
    )
  }

  if (gate.pending.rows.length > 0) {
    lines.push('', 'pending — judged by the same rules `proposal accept` applies:')
    // Capped like every other listing in this kernel: twenty rows of detail turn
    // a terminal view into a wall, and the full list is one `--json` away.
    for (const row of gate.pending.rows.slice(0, PENDING_LISTED)) {
      const verdict =
        row.veto === null
          ? 'would pass'
          : `${row.veto.type}  ${row.veto.code}${row.veto.detail ? `  ${row.veto.detail}` : ''}`
      lines.push(`  ${oneLine(String(row.id ?? '?')).padEnd(18)} ${String(row.scope ?? '').padEnd(7)} ${String(row.target ?? '').slice(0, 28).padEnd(28)} ${verdict}`)
    }
    if (gate.pending.rows.length > PENDING_LISTED) {
      lines.push(`  … ${gate.pending.rows.length - PENDING_LISTED} more; use --json for the whole list`)
    }
  }

  const recentRows = gate.recent?.rows ?? []
  if (recentRows.length > 0) {
    lines.push('', 'recent decisions')
    for (const row of recentRows) {
      lines.push(
        `  ${oneLine(String(row.id ?? '?')).padEnd(18)} ${row.bucket.padEnd(12)} ${String(row.scope ?? '')}/${String(row.action ?? '')}  ` +
          `${String(row.target ?? '').slice(0, 28).padEnd(28)} ${row.at === null ? 'date unknown' : String(row.at).slice(0, 10)}` +
          `${row.forced ? (row.autoMerged ? '  auto-merged' : '  forced') : ''}${row.code ? `  ${row.code}` : ''}`,
      )
    }
    if (gate.recent.more > 0) lines.push(`  … ${gate.recent.more} more; use \`proposal list\` for every bucket`)
  }

  if (gate.rejected.byCode.length > 0) {
    lines.push('', `refusals (${gate.rejected.total})`)
    for (const category of gate.rejected.byCategory) {
      lines.push(`  ${category.tone.padEnd(9)} ${category.category.padEnd(10)} ${String(category.count).padStart(3)}  ${categoryLabel(category.category, { locale })}`)
      const codes = gate.rejected.byCode.filter((row) => row.category === category.category)
      lines.push(`  ${' '.repeat(21)}${codes.map((row) => `${row.code} ${row.count}`).join(' · ')}`)
    }
    if (gate.rejected.unclassified > 0) {
      lines.push(`  ${gate.rejected.unclassified} refusal(s) matched no known code; extend the table in refusal.mjs`)
    }
    // Two different questions were being answered by one sentence. A reason
    // shaped like a machine phrase and missing from the table is a table gap;
    // a reason that is a sentence is evidence the code was never recorded, and
    // no new table entry will ever match it.
    if (gate.rejected.unrecorded > 0) {
      lines.push(
        `  ${gate.rejected.unrecorded} refusal(s) recorded no code and are not machine phrases (older kernel, or a person's words): record a reasonCode — more table entries cannot classify them`,
      )
    }
  }

  if (report.history.days > 0) {
    lines.push(
      '',
      'history before the retained window (stats/daily.jsonl, written by gc as it prunes):',
      `  ${report.history.from} … ${report.history.to}  ·  ${report.history.records} turns` +
        `  ·  ${report.history.learnable} learnable  ·  ${report.history.batches} batch(es)` +
        `  ·  ${report.history.replayRuns} replay run(s)`,
    )
  } else if (report.history.rowsInsideWindow === 0) {
    lines.push('', 'history before the retained window: nothing recorded', '  gc has not pruned anything here yet, so no window has been lost to retention')
  }

  lines.push(
    '',
    `window: queue ${report.retention.queue}d, replay ${report.retention.replay}d, batches ${report.retention.batches}d, ` +
      `usage ${report.retention.usage}d — these counts cover what is still retained.`,
  )
  const gaps = []
  const sinceDay = String(report.since).slice(0, 10)
  if (report.coverage.queue.complete === false) {
    gaps.push(
      `the queue holds ${report.coverage.queue.days} day(s), from ${report.coverage.queue.firstDay}: ` +
        `turns before that were never recorded here or were pruned (window began ${sinceDay})`,
    )
  }
  if (report.coverage.usage.complete === false) {
    gaps.push(`the usage log starts at ${String(report.coverage.usage.first).slice(0, 10)}, after the window began`)
  }
  if (report.coverage.batches.complete === false) {
    gaps.push(
      'the retained batches are newer than this window, so the reflection stage is a lower bound ' +
        '(they were pruned, or nothing closed this early)',
    )
  }
  if (gaps.length > 0) {
    lines.push('  these stages are a lower bound:')
    for (const gap of gaps) lines.push(`    - ${gap}`)
  } else if (report.coverage.queue.complete === null && report.days > 0) {
    // Two very different stores reach this line: one that has never recorded a
    // turn, and one whose queue was pruned away. The history block above is what
    // tells them apart, so the sentence must not claim the first for both.
    lines.push(
      report.history.days > 0
        ? '  the queue holds nothing inside this window; earlier days were pruned (see the history above)'
        : '  the store holds no queued turns at all; every stage below it reads as zero for that reason',
    )
  }

  if (report.warnings.length > 0) {
    lines.push('', `WARNING — ${report.warnings.length} file(s) could not be read:`, ...report.warnings.map((line) => `  ${oneLine(line, 200)}`))
  }
  return lines.join('\n')
}

export function cmdReport(flags, cwd) {
  const scope = resolvedScope(flags, cwd)
  assertDays(flags.days, 'report')
  // "No store" and "a store with nothing in it" are different answers, and a
  // funnel of zeros is the wrong one for the first. `gc` refuses the same way.
  const root = layout(scope, { cwd, home: os.homedir() }).root
  if (!exists(root)) die(`no ${scope} store at ${root} — run nebis init first`, 2)
  const config = loadConfig(cwd)
  const report = buildReport(scope, {
    cwd,
    home: os.homedir(),
    days: flags.days,
    config,
    locale: resolveLocale(flags.locale),
  })
  // `--write` is the artifact for somebody who is not at the terminal: the same
  // payload, rendered once into a file that needs nothing to open. The path is
  // in the payload too, so a script does not have to read the text view.
  const written = flags.write ? writeReport(report, { cwd, home: os.homedir() }) : null
  out(
    written === null ? report : { ...report, written },
    flags.json,
    formatReport(report) + (written === null ? '' : `\n\nwritten to ${oneLine(written.path)} (${written.bytes} bytes)`),
  )
}
