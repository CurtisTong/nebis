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

import { VERSION, die, out, resolveContext } from './cli-core.js'
import { assertDays } from './days.js'
import { confidenceWordOf, isFixture, lifecycleSummary } from './lifecycle.js'
import { judgeProposal } from './proposal.js'
import { discoverProjectRoot } from './scope.js'
import { adviceFor, categoryLabel, categoryOf, refusalOfProposal, toneOf } from './refusal.js'
import { DEFAULT_LOCALE, resolveLocale } from './locale.js'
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
} from './store.js'
import { exists, nowIso, oneLine, readJsonl, sha256 } from './util.js'
import { writeReport } from './report-html.js'
import { formatReport } from './report-format.js'
import { buildObservabilitySnapshot } from './observability.js'
import { SkillAuditError, buildSkillAdmissionsReport } from './skill-admission-audit.js'
import type { SkillAdmissionsReport } from './skill-admission-audit.js'
import { buildAdmissionProvenance, signAdmissionProvenanceDsse } from './skill-admission.js'
import { normalizeSecurityPreset } from './policy-presets.js'
import { buildCycloneDxSbom } from './sbom.js'
import { readSkillLock } from './skill-lock.js'
import { diagnoseLocalSkills, diagnoseTeamSkills } from './skill-trust.js'
import { teamForConfig } from './team.js'
import {
  coverageOf,
  dayOf,
  days,
  decidedWhen,
  filedWhen,
  historyOf,
  pct,
  readsBySkill,
  vetoOf,
  vetoOfProposal,
} from './report-helpers.js'
import type { CategoryRow, CodeRow, CoverageReport, DailyStatsRow, HistoryReport, OpenBatchReport, PendingRow, RecentDecisionRow, ReportPayload, VetoInfo } from './report-helpers.js'
export type { CategoryRow, CodeRow, OpenBatchReport, PendingRow, RecentDecisionRow, ReportPayload } from './report-helpers.js'
import { observedSessions, skillDescriptionSources, summarizeQueue } from './views.js'
import type { QueueSummary, SkillDescriptionSources } from './views.js'
import type { RefusalTone } from './refusal.js'
import type { CliFlags } from './types.js'
import type { BatchSummary, StoreError, StoredProposal, UsageRecord } from './store.js'

export { assertDays } from './days.js'
export { formatReport } from './report-format.js'
export { vetoOfProposal } from './report-helpers.js'

export const REPORT_FORMAT = 'nebis.report'
export const REPORT_FORMAT_VERSION = 1

const DAY_MS = 24 * 60 * 60 * 1000
/** How many decisions the report lists before pointing at `proposal list`. */
const RECENT_LISTED = 10
const PROPOSAL_BUCKETS = ['pending', 'merged', 'rejected', 'rolled_back']

export interface BuildReportOptions {
  cwd?: string
  home?: string
  days?: number | string
  config?: Record<string, unknown>
  now?: number
  locale?: string
  includeSkillAdmissions?: boolean
  includeProvenance?: boolean
  includeSbom?: boolean
  /** Offline Ed25519 private key PEM used only to sign the provenance statement. */
  privateKeyPem?: string
  keyId?: string
}

/**
 * Build the report payload. Pure with respect to the store: it reads and never
 * writes, never takes a lock, and never runs a command.
 */
export function buildReport(
  scope: string,
  { cwd = process.cwd(), home = os.homedir(), days: requestedDays, config = {}, now = Date.now(), locale = DEFAULT_LOCALE, includeSkillAdmissions = false, includeProvenance = false, includeSbom = false, privateKeyPem, keyId }: BuildReportOptions = {},
): ReportPayload {
  const warnings: string[] = []
  const retention: ReportPayload['retention'] = {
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
  const queue = readQueueSince(scope, sinceMs, { cwd, home, onError: (err: StoreError) => warnings.push(warnOf(err)) })
  const captured = summarizeQueue(queue)
  const dropped = droppedTurns(scope, { cwd, home, days: windowDays, now })
  const droppedByReason: Record<string, number> = {}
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
        const batch = JSON.parse(fs.readFileSync(path.join(paths.batches, name), 'utf8')) as
          { closeReason?: string; closedAt?: string; created?: string; produced?: unknown } | null
        if (batch?.closeReason !== 'done') continue
        const closedAt = Date.parse(batch.closedAt ?? batch.created ?? '')
        if (Number.isFinite(closedAt) && closedAt < sinceMs) continue
        batches.closed += 1
        if (typeof batch.produced !== 'number') batches.undecided += 1
        else if (batch.produced === 0) batches.empty += 1
        else batches.productive += 1
      } catch (err) {
        batches.unreadable += 1
        warnings.push(`${oneLine(path.join(paths.batches, name))} could not be read (${oneLine((err as Error).message, 120)}); its batch is not counted`)
      }
    }
  } catch (err) {
    const failure = err as NodeJS.ErrnoException
    if (failure.code !== 'ENOENT') warnings.push(`could not read ${oneLine(paths.batches)} (${oneLine(failure.code ?? failure.message)})`)
  }

  const proposals: Record<string, StoredProposal[]> = {}
  for (const bucket of PROPOSAL_BUCKETS) {
    proposals[bucket] = listProposals(scope, bucket, { cwd, onError: (err: StoreError) => warnings.push(warnOf(err)) })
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
  let openBatch: OpenBatchReport | null = null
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
      const { reason: _why, ...summary } = summarizeBatch(batch, now) as BatchSummary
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
    warnings.push(`batch.json could not be read (${oneLine((err as { message?: unknown } | null)?.message ?? 'unknown')}); whether a reflection batch is open is unknown`)
  }

  // Gate: what the human step did, grouped by the kind of no.
  const rejected = proposals.rejected.filter((proposal) => {
    if (isFixture(proposal)) return false
    const when = decidedWhen(proposal, 'rejected')
    return !Number.isFinite(when) || when >= sinceMs
  })
  const byCategory = new Map<string, CategoryRow>()
  const byCode = new Map<string, CodeRow>()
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
    const code: CodeRow = byCode.get(refusal.code) ?? {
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
  const recent: RecentDecisionRow[] = []
  for (const [bucket, list] of [
    ['merged', merged],
    ['rejected', rejected],
    ['rolled_back', rolledBack],
  ] as Array<[string, StoredProposal[]]>) {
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
  let usageBase: (ReturnType<typeof observedSessions> & { skillSources?: SkillDescriptionSources }) | null = null
  const usageFor = (proposal: StoredProposal) => {
    usageBase ??= observedSessions(scope, cwd)
    if (proposal.scope === 'skill') usageBase.skillSources ??= skillDescriptionSources(cwd, config, { home })
    return usageBase
  }
  const pendingRows: PendingRow[] = []
  // One memory snapshot for every pending memory proposal: `judgeProposal` used
  // to re-read memory.jsonl once per proposal (O(pending × rows)).
  let memorySnapshot: ReturnType<typeof readMemory> | null = null
  const memoryFor = () => {
    memorySnapshot ??= readMemory(scope, { cwd })
    return memorySnapshot
  }
  for (const proposal of proposals.pending) {
    let veto: VetoInfo | null = null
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
      warnings.push(`could not evaluate ${oneLine(proposal?.id ?? 'a pending proposal')} (${oneLine((err as Error).message, 120)})`)
      veto = {
        type: 'unreadable',
        // The same shape a judged veto has, so a renderer reads one field: the
        // kernel did not decide, so nothing is settled.
        settles: false,
        code: 'not-evaluated',
        category: 'unknown',
        tone: 'unknown',
        detail: oneLine((err as Error).message, 160),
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
      veto: veto === null ? null : { ...veto, advice: (veto as { advice?: string }).advice ?? adviceFor(veto.code, { locale }) },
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
  let statsRows: DailyStatsRow[] = []
  if (exists(statsFile)) {
    try {
      statsRows = readJsonl<DailyStatsRow>(statsFile)
    } catch (err) {
      warnings.push(`could not read ${oneLine(statsFile)} (${oneLine((err as Error).message, 120)}); history before the retained window is unknown`)
    }
  }
  const history = historyOf(statsRows, sinceMs, warnings)
  // A torn stats row is not worth failing over, but a stats line that is not an
  // object at all is a file someone else wrote: name it rather than counting it.
  const malformedStats = statsRows.filter((row) => !row || typeof row !== 'object' || row.kind === undefined)
  if (malformedStats.length > 0) {
    warnings.push(`${malformedStats.length} row(s) in ${oneLine(paths.stats)} are not counts this kernel wrote`)
  }

  const payload: ReportPayload = {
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
        total: recent.length,
        rows: recent.slice(0, RECENT_LISTED),
        more: Math.max(0, recent.length - RECENT_LISTED),
        truncated: recent.length > RECENT_LISTED,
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
    observability: buildObservabilitySnapshot({ scope, cwd, home, config, now }),
    warnings: [...new Set(warnings)],
  }
  if (includeSkillAdmissions) {
    payload.skillAdmissions = buildSkillAdmissionsReport({
      scope,
      cwd,
      home,
      sinceMs,
      untilMs: now,
      days: windowDays,
    })
    if (includeProvenance) {
      let chainPreset: string | undefined
      for (let index = payload.skillAdmissions.events.length - 1; index >= 0; index -= 1) {
        const eventPreset = payload.skillAdmissions.events[index]?.policyDecisionChain?.preset
        if (typeof eventPreset === 'string' && eventPreset !== '') {
          chainPreset = eventPreset
          break
        }
      }
      const preset =
        normalizeSecurityPreset(chainPreset) ??
        normalizeSecurityPreset(config.SECURITY_PRESET) ??
        undefined
      payload.provenance = buildAdmissionProvenance(payload.skillAdmissions, {
        scope,
        preset,
        generatedAt: new Date(now).toISOString(),
      })
      if (typeof privateKeyPem === 'string' && privateKeyPem.trim() !== '') {
        payload.provenanceEnvelope = signAdmissionProvenanceDsse(payload.provenance, {
          privateKeyPem,
          ...(typeof keyId === 'string' && keyId !== '' ? { keyId } : {}),
        })
      }
    }
  }
  if (includeSbom) {
    const sbomPreset = normalizeSecurityPreset(config.SECURITY_PRESET) ?? undefined
    let localReports: ReturnType<typeof diagnoseLocalSkills> = []
    try {
      localReports = diagnoseLocalSkills({ cwd, home, scopes: [scope], preset: sbomPreset })
    } catch {
      localReports = []
    }
    let teamReport: ReturnType<typeof diagnoseTeamSkills> | null = null
    try {
      const resolvedTeam = teamForConfig(config, { cwd, home })
      if (resolvedTeam.configured && resolvedTeam.root) {
        teamReport = diagnoseTeamSkills({
          root: resolvedTeam.root,
          cwd,
          home,
          ...(sbomPreset ? { preset: sbomPreset } : {}),
          ...(typeof config.REVOCATION_MAX_AGE_HOURS === 'number'
            ? { revocationMaxAgeHours: config.REVOCATION_MAX_AGE_HOURS }
            : {}),
          sourceProblems: resolvedTeam.problems,
          node: resolvedTeam,
          ...(resolvedTeam.usable ? { manifest: resolvedTeam.manifest, effectivePolicy: resolvedTeam.policy } : {}),
        })
      }
    } catch {
      teamReport = null
    }
    const lockRead = readSkillLock(scope, { cwd, home })
    const mcpTools = lockRead.ok ? lockRead.lock?.mcpTools ?? {} : {}
    payload.sbom = buildCycloneDxSbom({
      scope,
      localReports,
      teamReport,
      mcpTools,
      generatedAt: new Date(now).toISOString(),
      toolVersion: VERSION,
    })
  }
  return payload
}

/** One warning line per unreadable file, in the shape every view reports it. */
function warnOf(err: StoreError): string {
  return `${oneLine(err?.file ?? 'a store file')} could not be read (${oneLine(err?.message ?? 'unknown')}); its rows are not counted`
}

export function cmdReport(flags: CliFlags, cwd: string) {
  const { scope, root, config, home } = resolveContext({ flags, cwd })
  assertDays(flags.days, 'report')
  // "No store" and "a store with nothing in it" are different answers, and a
  // funnel of zeros is the wrong one for the first. `gc` refuses the same way.
  if (!exists(root)) die(`no ${scope} store at ${root} — run nebis init first`, 2)
  let privateKeyPem: string | undefined
  if (typeof flags['private-key'] === 'string' && flags['private-key'].trim() !== '') {
    const keyPath = path.resolve(cwd, flags['private-key'].trim())
    if (!exists(keyPath)) die(`private key not found: ${keyPath}`, 2)
    try {
      privateKeyPem = fs.readFileSync(keyPath, 'utf8')
    } catch (err: unknown) {
      die(`cannot read private key ${keyPath}: ${err instanceof Error ? err.message : String(err)}`, 2)
    }
  }
  const keyId = typeof flags['key-id'] === 'string' && flags['key-id'].trim() !== '' ? flags['key-id'].trim() : undefined
  let report: ReportPayload
  try {
    report = buildReport(scope, {
      cwd,
      home,
      days: flags.days,
      config,
      locale: resolveLocale(flags.locale),
      includeSkillAdmissions: Boolean(flags['skill-admissions']),
      includeProvenance: Boolean(flags.provenance),
      includeSbom: Boolean(flags.sbom),
      ...(privateKeyPem !== undefined ? { privateKeyPem } : {}),
      ...(keyId !== undefined ? { keyId } : {}),
    })
  } catch (err) {
    if (err instanceof SkillAuditError) die(err.message, 3)
    if (typeof privateKeyPem === 'string' && /DSSE|private key|key/i.test(err instanceof Error ? err.message : String(err))) {
      die(`cannot sign provenance statement: ${err instanceof Error ? err.message : String(err)}`, 3)
    }
    throw err
  }
  // `--write` is the artifact for somebody who is not at the terminal: the same
  // payload, rendered once into a file that needs nothing to open. The path is
  // in the payload too, so a script does not have to read the text view.
  const written = flags.write ? writeReport(report, { cwd, home }) : null
  out(
    written === null ? report : { ...report, written },
    flags.json,
    formatReport(report) + (written === null ? '' : `\n\nwritten to ${oneLine(written.path)} (${written.bytes} bytes)`),
  )
}
