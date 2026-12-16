/**
 * `nebis analytics`: what the loop produced.
 *
 * A read-only view over the store, and the one command whose output is a
 * documented format for a collector to merge across machines (see
 * `builtin/analytics.schema.json` and `analytics --schema`).
 */

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { VERIFICATION } from './adapters.mjs'
import { isFixture, lifecycleOf, lifecycleSummary } from './lifecycle.mjs'
import { discoverProjectRoot, shouldPromote } from './scope.mjs'
import { layout, listProposals, listSkills, droppedTurns, readMemory, readQueueSince, readUsage, listReplayRuns } from './store.mjs'
import { exists, nowIso, oneLine, sha256, readJsonl } from './util.mjs'
import { KERNEL_ROOT, VERSION, die, loadConfig, out, resolvedScope } from './cli-core.mjs'
import { mergedLiveState, summarizeQueue } from './views.mjs'
import { isLearnable } from './record.mjs'
import { assertDays } from './report.mjs'
import { isBaselineUnscored, runBlocker } from './risk.mjs'

// One number, checked against the shipped schema by a test: a report that
// announces a version the schema does not describe is worse than unversioned.
export const ANALYTICS_FORMAT = 'nebis.analytics'
export const ANALYTICS_FORMAT_VERSION = 1

export function cmdAnalytics(flags, cwd) {
  assertDays(flags.days, 'analytics')
  if (flags.days !== undefined && !/^\d+$/.test(flags.days)) {
    die('analytics --days must contain decimal digits only', 2)
  }
  // The report is a collection format, so the schema has to be obtainable from
  // the program that emits it — a collector should not depend on a file in a
  // repository at whatever revision it happens to have checked out.
  if (flags.schema) {
    const schemaFile = path.join(KERNEL_ROOT, 'builtin', 'analytics.schema.json')
    let text
    try {
      text = fs.readFileSync(schemaFile, 'utf8')
    } catch (err) {
      die(`analytics schema is missing from this install (builtin/analytics.schema.json, ${err.code ?? err.message})`, 2)
    }
    process.stdout.write(text)
    return
  }
  const scope = resolvedScope(flags, cwd)
  const home = os.homedir()
  const config = loadConfig(cwd)
  const configuredWindow = Number(config.USAGE_RETENTION_DAYS) > 0 ? Number(config.USAGE_RETENTION_DAYS) : 180
  const days = Number(flags.days ?? configuredWindow)
  const now = Date.now()
  const dayMs = 86400000
  const sinceMs = now - days * dayMs
  const sinceIso = new Date(sinceMs).toISOString()
  const inWindow = (value) => {
    const when = typeof value === 'string' ? Date.parse(value) : NaN
    return Number.isFinite(when) && when >= sinceMs && when <= now
  }
  const warnings = []

  // Records: who is actually reporting, and what they report. One definition of
  // "what a window of records contains", shared with `report`: the funnel divides
  // every later number by this one, so the two commands must not disagree about
  // how many turns were learnable, nor about what the S2s actually were — the
  // loop's input quality, not only its volume.
  const queue = readQueueSince(scope, sinceMs, { cwd, onError: (err) => warnings.push(err) })
  const window = summarizeQueue(queue)
  const byTool = new Map(window.byTool.map((entry) => [entry.tool, entry]))
  const signals = window.signals
  const correctionKinds = window.corrections
  const hostInjectedCorrections = window.hostInjected
  const learnableRecords = window.learnable

  // Batches: closed and what came out of them.
  const batchDir = layout(scope, { cwd, home }).batches
  const batches = { closed: 0, productive: 0, empty: 0, undecided: 0 }
  if (fs.existsSync(batchDir)) {
    for (const name of fs.readdirSync(batchDir).filter((file) => file.endsWith('.json'))) {
      try {
        const batch = JSON.parse(fs.readFileSync(path.join(batchDir, name), 'utf8'))
        if (batch?.closeReason !== 'done') continue
        batches.closed += 1
        if (typeof batch.produced !== 'number') batches.undecided += 1
        else if (batch.produced === 0) batches.empty += 1
        else batches.productive += 1
      } catch {
        /* `doctor` reports unreadable batches; a count is not the place */
      }
    }
  }

  // Proposals: what the gate did with what reflection wrote.
  const buckets = ['pending', 'merged', 'rejected', 'rolled_back']
  const proposals = {
    pending: 0,
    merged: 0,
    rejected: 0,
    rolled_back: 0,
    forced: 0,
    byRisk: { low: 0, high: 0 },
    // A proposal a maintainer filed to exercise the kernel is not a measurement
    // of what the loop learned. Counting it made the one store that had them
    // report two merges and three rollbacks of which most were `no-project root
    // test`. They are still listed, and counted here under a name that says
    // what they are, so the totals can be read either way.
    fixtures: 0,
  }
  const proposalRows = {}
  for (const bucket of buckets) {
    const rows = listProposals(scope, bucket, { cwd, onError: (err) => warnings.push(err) })
    const real = rows.filter((proposal) => !isFixture(proposal))
    proposalRows[bucket] = real
    proposals[bucket] = real.length
    proposals.fixtures += rows.length - real.length
    for (const proposal of real) {
      if (proposal?.forced === true) proposals.forced += 1
      const risk = proposal?.risk === 'high' ? 'high' : 'low'
      proposals.byRisk[risk] += 1
    }
  }
  // 回滚不会抹掉曾经的合并事件。保留各状态桶，另按事件时间统计窗口。
  const applied = [...proposalRows.merged, ...proposalRows.rolled_back]
  const windowMerges = applied.filter((proposal) => inWindow(proposal.appliedAt))
  proposals.mergedInWindow = windowMerges.length
  const decided = proposals.merged + proposals.rejected + proposals.rolled_back
  proposals.acceptRate = decided === 0 ? null : Number((proposals.merged / decided).toFixed(3))

  // Skills: which ones the agent actually opened, and which it never did.
  const usageRows = readUsage(scope, { cwd, home, onError: (err) => warnings.push(err) })
  const usage = usageRows.filter((row) => inWindow(row?.ts))
  const reads = new Map()
  for (const row of usage) {
    if (row?.kind !== 'skill') continue
    const name = String(row.name ?? '')
    const entry = reads.get(name) ?? { name, reads: 0, last: null }
    entry.reads += 1
    if (!entry.last || String(row.ts) > entry.last) entry.last = row.ts
    reads.set(name, entry)
  }
  const known = listSkills(scope, { cwd })
  const skillReads = [...reads.values()].sort((a, b) => b.reads - a.reads || a.name.localeCompare(b.name))
  const skills = {
    // `total` and `read` are per machine and cannot be summed: the same skill on
    // ten machines is one skill. They are reported because a single machine's
    // reader wants them, and they are *derived* from `names` below so a collector
    // has one authoritative list to union instead of inferring the set from a
    // count. `known` is the full set — a skill with no reads and no merge is
    // still a skill that costs context.
    names: known.slice().sort(),
    total: known.length,
    read: skillReads.filter((entry) => known.includes(entry.name)).length,
    // Names read at least once in the window, so `read` is also exact after a
    // union rather than a number a collector has to reconstruct.
    readNames: skillReads.filter((entry) => known.includes(entry.name)).map((entry) => entry.name).sort(),
    neverRead: known.filter((name) => !reads.has(name)).sort(),
    top: skillReads.slice(0, 5),
  }

  // Skill effectiveness: a merge is a claim that this body helps, and the store
  // can test that claim against what happened afterwards — was it read, was it
  // rolled back, did it go stale under the T+7 audit. `reads` alone says who
  // opened it; the other columns say whether it survived.
  const auditWindowDays =
    Number(config.AUTO_MERGE_ROLLBACK_DAYS) > 0 ? Number(config.AUTO_MERGE_ROLLBACK_DAYS) : 7
  // Reads are used two ways, and conflating them was a trap: "how many skills
  // were read in the window" is a windowed question, but "when was this last
  // read" and "was it read after its merge" are not — a read from last year is
  // still the last read. `usage` stays windowed for the counts that say so;
  // everything about a skill's life uses every row the log still holds.
  const usageBySkill = new Map()
  for (const row of usageRows) {
    if (row?.kind !== 'skill' || typeof row.ts !== 'string') continue
    const when = Date.parse(row.ts)
    if (!Number.isFinite(when) || when > now) continue
    const name = String(row.name ?? '')
    const list = usageBySkill.get(name) ?? []
    list.push(row)
    usageBySkill.set(name, list)
  }
  const rolledBack = new Set(proposalRows.rolled_back)
  const versions = new Map()
  for (const proposal of applied) {
    if (proposal.scope !== 'skill' || typeof proposal.target !== 'string') continue
    const list = versions.get(proposal.target) ?? []
    list.push(proposal)
    versions.set(proposal.target, list)
  }
  const readsByVersion = new Map()
  const effectiveness = []
  for (const name of new Set([...known, ...versions.keys()])) {
    const history = versions.get(name) ?? []
    const dated = history
      .filter((p) => typeof p.appliedAt === 'string' && Date.parse(p.appliedAt) <= now)
      .sort((a, b) => Date.parse(a.appliedAt) - Date.parse(b.appliedAt))
    const reads = (usageBySkill.get(name) ?? []).sort((a, b) => Date.parse(a.ts) - Date.parse(b.ts))
    // 一条读取最多归给一个版本。下一次合并或本次回滚即结束归属，时间不明时不猜测。
    let cursor = 0
    for (const [index, proposal] of dated.entries()) {
      const start = Date.parse(proposal.appliedAt)
      const next = dated[index + 1]
      let end = next ? Date.parse(next.appliedAt) : Infinity
      if (rolledBack.has(proposal)) end = Math.min(end, Date.parse(proposal.rolledBackAt ?? proposal.rollbackAt ?? ''))
      while (cursor < reads.length && Date.parse(reads[cursor].ts) < start) cursor++
      const first = cursor
      while (cursor < reads.length && Date.parse(reads[cursor].ts) < end) cursor++
      readsByVersion.set(proposal, reads.slice(first, cursor))
    }
    const latest = dated.at(-1)
    const after = history.length === 0 ? reads : (readsByVersion.get(latest) ?? [])
    const reverted = rolledBack.has(latest)
    const stale = latest && !reverted && !after.length && now - Date.parse(latest.appliedAt) >= auditWindowDays * dayMs
    effectiveness.push({
      name,
      merged: history.filter((p) => !rolledBack.has(p)).length,
      reads: after.length,
      lastRead: after.at(-1)?.ts ?? null,
      stale: stale ? 1 : 0,
      rolledBack: reverted,
    })
  }
  skills.effectiveness = effectiveness
    .map((entry) => ({
      ...entry,
      // One word a reader can act on; the counts stay beside it.
      status: entry.rolledBack
        ? 'rolled-back'
        : entry.reads > 0
          ? 'used'
          : entry.stale > 0
            ? 'stale'
            : 'never-read',
    }))
    .sort((a, b) => b.reads - a.reads || a.name.localeCompare(b.name))

  // Long-term: did what we adopted keep working? A single window cannot say
  // that, because the question is about changes over months — a skill merged in
  // March and read for a week is a different outcome from one still being read,
  // and a merge that was replaced three weeks later never settled.
  //
  // Everything here is bounded by the retention of the files it reads: usage is
  // pruned by `USAGE_RETENTION_DAYS`, proposals by `BATCH_RETENTION_DAYS` only
  // when they are settled files, and the queue by `QUEUE_RETENTION_DAYS`. The
  // window is stated so a gap reads as "not retained" rather than "nothing
  // happened".
  const cohorts = (() => {
    const buckets = new Map()
    for (const [proposal, after] of readsByVersion) {
      const appliedMs = Date.parse(proposal.appliedAt)
      // The month of the merge, not of the read: a cohort is a set of changes
      // adopted together, and the question is what became of them.
      const month = new Date(appliedMs).toISOString().slice(0, 7)
      const bucket =
        buckets.get(month) ??
        { month, merged: 0, readAfter: 0, rolledBack: 0, stillLive: 0, replaced: 0, missing: 0, daysToFirstRead: [] }
      bucket.merged += 1
      if (rolledBack.has(proposal)) bucket.rolledBack += 1
      else {
        const liveState = mergedLiveState(scope, proposal, { cwd, memory: new Map() })
        if (liveState === 'live') bucket.stillLive += 1
        else if (liveState === 'replaced') bucket.replaced += 1
        else if (liveState === 'missing') bucket.missing += 1
      }
      if (after.length > 0) {
        bucket.readAfter += 1
        bucket.daysToFirstRead.push(Number(((Date.parse(after[0].ts) - appliedMs) / dayMs).toFixed(2)))
      }
      buckets.set(month, bucket)
    }
    return [...buckets.values()]
      .sort((a, b) => a.month.localeCompare(b.month))
      .map((bucket) => {
        const sorted = bucket.daysToFirstRead.slice().sort((a, b) => a - b)
        const median =
          sorted.length === 0
            ? null
            : sorted.length % 2 === 1
              ? sorted[(sorted.length - 1) / 2]
              : Number(((sorted[sorted.length / 2 - 1] + sorted[sorted.length / 2]) / 2).toFixed(2))
        return {
          ...bucket,
          readRate: Number((bucket.readAfter / bucket.merged).toFixed(3)),
          medianDaysToFirstRead: median,
          // "Stuck" is the honest summary of a cohort: still the live body and
          // never replaced. A high read rate on changes that were all replaced
          // is not success.
          stuckRate: Number((bucket.stillLive / bucket.merged).toFixed(3)),
        }
      })
  })()

  // Decay: how long since a skill was last opened. A rule that nobody has read
  // in a quarter is either solved or dead, and either way it is costing context.
  const decay = (() => {
    const fresh = []
    const aging = []
    const dormant = []
    const never = []
    for (const entry of skills.effectiveness) {
      const last = entry.lastRead ? Date.parse(entry.lastRead) : NaN
      if (!Number.isFinite(last)) {
        never.push({ name: entry.name, status: entry.status })
        continue
      }
      const days = Math.floor((now - last) / dayMs)
      const row = { name: entry.name, daysSinceRead: days, status: entry.status }
      if (days <= 30) fresh.push(row)
      else if (days <= 90) aging.push(row)
      else dormant.push(row)
    }
    const sortByDays = (a, b) => a.daysSinceRead - b.daysSinceRead
    return {
      fresh: fresh.sort(sortByDays),
      aging: aging.sort(sortByDays),
      dormant: dormant.sort(sortByDays).reverse(),
      never,
      // The number a reader acts on: how much of the loaded rule set is cold.
      dormantCount: dormant.length,
    }
  })()

  // Agents: which tool's data the loop can trust. The verification levels come
  // from the adapter matrix; the rates come from what the queue actually holds.
  const droppedByTool = new Map()
  for (const drop of droppedTurns(scope, { cwd })) {
    const tool = typeof drop?.tool === 'string' && drop.tool !== '' ? drop.tool : 'unknown'
    droppedByTool.set(tool, (droppedByTool.get(tool) ?? 0) + 1)
  }
  const agents = [...byTool.values()]
    .map((entry) => {
      const measured = VERIFICATION[entry.tool]
      const levels = measured?.levels ?? null
      const verified = levels ? ['schema', 'runtime', 'events', 'e2e'].filter((level) => levels[level]).length : 0
      const toolDrops = droppedByTool.get(entry.tool) ?? 0
      return {
        tool: entry.tool,
        records: entry.records,
        failed: entry.failed,
        corrections: entry.corrections,
        dropped: toolDrops,
        verified,
        verifiedOn: measured?.verifiedOn ?? null,
      }
    })
    .map((entry) => {
      // Learnable per tool needs the per-tool pass over the queue; do it here so
      // the rates are comparable across tools rather than store-wide.
      const rows = queue.filter((record) => (typeof record?.tool === 'string' && record.tool !== '' ? record.tool : 'unknown') === entry.tool)
      // The shared predicate, not a private copy of it: this pass crashed on a row
      // whose `signals` was not an array while `report` called the same row
      // `malformed`, and two views disagreeing about a row's readability is the
      // same class of bug as disagreeing about its count.
      const learnable = rows.filter(isLearnable).length
      return {
        ...entry,
        learnable,
        learnableRate: rows.length === 0 ? null : Number((learnable / rows.length).toFixed(3)),
      }
    })
    .sort((a, b) => b.records - a.records || a.tool.localeCompare(b.tool))

  // Trend: the same numbers per week, because "is this getting better" is a
  // different question from "what is the total".
  const weekOf = (value) => {
    const when = typeof value === 'string' ? Date.parse(value) : NaN
    if (!Number.isFinite(when)) return null
    const date = new Date(when)
    const day = date.getUTCDay() || 7
    date.setUTCDate(date.getUTCDate() - (day - 1))
    return date.toISOString().slice(0, 10)
  }
  const trendMap = new Map()
  const bucketFor = (week) => {
    if (!week) return null
    if (!trendMap.has(week)) {
      trendMap.set(week, { week, records: 0, learnable: 0, explicitCorrections: 0, merges: 0, rollbacks: 0 })
    }
    return trendMap.get(week)
  }
  for (const record of queue) {
    const bucket = bucketFor(weekOf(record?.ts))
    if (!bucket) continue
    bucket.records += 1
    let learnable = false
    for (const signal of Array.isArray(record?.signals) ? record.signals : []) {
      if (signal?.type === 'S1' || signal?.type === 'S2') learnable = true
      if (signal?.type === 'S2') bucket.explicitCorrections += Number(signal?.categories?.explicit) || 0
    }
    if (learnable) bucket.learnable += 1
  }
  for (const proposal of windowMerges) {
    const bucket = bucketFor(weekOf(proposal?.appliedAt))
    if (bucket) bucket.merges += 1
  }
  for (const proposal of proposalRows.rolled_back) {
    const at = proposal.rolledBackAt ?? proposal.rollbackAt
    if (!inWindow(at)) continue
    const bucket = bucketFor(weekOf(at))
    if (bucket) bucket.rollbacks += 1
  }
  const trend = [...trendMap.values()].sort((a, b) => a.week.localeCompare(b.week)).slice(-12)

  // Promotion: the claims a registry would want, when the caller names the
  // project stores to compare. Without roots there is nothing to compare, and a
  // guess would be the "seen in one project" mistake `promote` already refuses.
  const promotion = (() => {
    const named = typeof flags.projects === 'string'
      ? flags.projects.split(',').map((value) => value.trim()).filter(Boolean).map((value) => path.resolve(cwd, value))
      : []
    if (named.length === 0) return { roots: [], candidates: [] }
    const groups = new Map()
    const userClaims = new Set(
      readMemory('user', { cwd, home, onError: (err) => warnings.push(err) })
        .filter((entry) => entry?.status === 'merged')
        .map((entry) => String(entry.claim ?? '').trim()),
    )
    for (const root of named) {
      const file = path.join(root, '.nebis', 'memory.jsonl')
      let rows
      try {
        rows = readJsonl(file)
      } catch (err) {
        warnings.push({ file, message: err.message })
        continue
      }
      for (const entry of rows) {
        if (!entry || entry.status !== 'merged' || lifecycleOf(entry) !== 'active') continue
        const claim = String(entry.claim ?? '').trim()
        if (!claim) continue
        const group = groups.get(claim) ?? { claim, projects: [] }
        group.projects.push(root)
        groups.set(claim, group)
      }
    }
    const candidates = [...groups.values()]
      .filter((group) => shouldPromote(group.projects.map((project) => ({ project })), 2))
      .filter((group) => !userClaims.has(group.claim))
      .map((group) => ({ claim: group.claim, projects: [...new Set(group.projects)] }))
    return { roots: named, candidates }
  })()

  // Replay: the evidence the gate consumed.
  const runs = listReplayRuns(scope, { cwd, onError: (err) => warnings.push(err) })
  const verdicts = { improved: 0, tie: 0, regressed: 0 }
  const replayWindow = { ...verdicts, baselineUnscored: 0, excluded: 0 }
  const executors = { local: 0, docker: 0, unrecorded: 0 }
  for (const run of runs) {
    const knownVerdict = Object.hasOwn(verdicts, run?.verdict)
    if (knownVerdict) verdicts[run.verdict] += 1
    if (inWindow(run?.finished)) {
      if (isBaselineUnscored(run)) replayWindow.baselineUnscored += 1
      else if (!knownVerdict || runBlocker(run) || run.parseErrors > 0) replayWindow.excluded += 1
      else replayWindow[run.verdict] += 1
    }
    const type = run?.executor?.type
    if (type === 'docker') executors.docker += 1
    else if (type === 'local') executors.local += 1
    else executors.unrecorded += 1
  }

  // Memory: how much of what was learned still applies.
  const memory = lifecycleSummary(readMemory(scope, { cwd, home, onError: (err) => warnings.push(err) }))

  // A report is meant to leave this machine, so it says what it is before it
  // says anything else: a collector has to be able to tell a v1 report from
  // whatever v2 becomes, and which kernel and machine produced it.
  const storeRoot = layout(scope, { cwd }).root
  const projectBase = scope === 'project' ? discoverProjectRoot(cwd, { home: os.homedir() }) : null
  const report = {
    format: ANALYTICS_FORMAT,
    formatVersion: ANALYTICS_FORMAT_VERSION,
    generatedAt: nowIso(),
    kernel: { version: VERSION },
    machine: {
      platform: process.platform,
      arch: process.arch,
      node: process.version,
      // A name an operator gives this machine, so a collector's output is
      // readable. Never a hostname: that is an asset tag, not a measurement.
      label: oneLine(process.env.NEBIS_MACHINE_LABEL ?? '', 64) || null,
    },
    project: {
      // The store, not the repository: two clones of one repo are two stores,
      // and pretending otherwise would merge two people's counters.
      id: sha256(storeRoot).slice(0, 12),
      label: projectBase === null ? null : path.basename(projectBase),
    },
    scope,
    days,
    since: sinceIso,
    records: {
      total: queue.length,
      learnable: learnableRecords,
      signals,
      corrections: correctionKinds,
      // S2 signals whose pointer is host markup, not a person's words. The
      // adapter stopped writing them at 444f08e; the rows already in the queue
      // are history and are counted here rather than rewritten or dropped.
      hostInjectedCorrections,
      byTool: [...byTool.values()].sort((a, b) => b.records - a.records || a.tool.localeCompare(b.tool)),
    },
    batches,
    proposals,
    skills,
    cohorts,
    decay,
    agents,
    trend,
    promotion,
    replay: { runs: runs.length, verdicts, executors, window: replayWindow },
    memory,
    warnings: warnings.map((err) => `${oneLine(err.file)} could not be read (${oneLine(err.message)}); its rows are not counted`),
  }

  const lines = [
    `analytics (${scope} scope, last ${days}d)`,
    '',
    `records: ${report.records.total} (${report.records.learnable} learnable)` +
      (Object.values(correctionKinds).some((count) => count > 0)
        ? ` — corrections: ${Object.entries(correctionKinds).filter(([, count]) => count > 0).map(([kind, count]) => `${kind} ${count}`).join(', ')}` +
          `${hostInjectedCorrections > 0 ? `  ·  ${hostInjectedCorrections} host-injected, not counted above` : ''}`
        : ''),
    ...report.records.byTool.map(
      (entry) => `  ${entry.tool.padEnd(18)} ${String(entry.records).padStart(4)}  failed ${entry.failed}  corrections ${entry.corrections}`,
    ),
    '',
    `batches: ${batches.closed} closed — ${batches.productive} productive, ${batches.empty} empty${batches.undecided > 0 ? `, ${batches.undecided} without a verdict` : ''}`,
    `proposals (retained): ${proposals.merged} merged, ${proposals.rejected} rejected, ${proposals.rolled_back} rolled back, ${proposals.pending} pending` +
      `${proposals.forced > 0 ? ` (${proposals.forced} forced)` : ''}` +
      `${proposals.acceptRate === null ? '' : ` — accepted ${(proposals.acceptRate * 100).toFixed(1)}%`}` +
      // Never silently dropped from the totals: a reader who expects 7 filed
      // proposals to appear as 7 must see where the other 4 went.
      `${proposals.fixtures > 0 ? `  ·  ${proposals.fixtures} fixture(s) not counted (kind: fixture)` : ''}`,
    `merge events in window: ${proposals.mergedInWindow}`,
    `skills: ${skills.read}/${skills.total} read in the window` +
      (skills.top.length > 0 ? ` — most: ${skills.top.map((entry) => `${entry.name} (${entry.reads})`).join(', ')}` : ''),
    ...(skills.neverRead.length > 0 ? [`  never read: ${skills.neverRead.join(', ')}`] : []),
    `agents (records / learnable / verified):`,
    ...agents.map(
      (entry) =>
        `  ${entry.tool.padEnd(18)} ${String(entry.records).padStart(4)}  ${`${Math.round((entry.learnableRate ?? 0) * 100)}%`.padStart(4)}  ${entry.verified}/4` +
        `${entry.dropped > 0 ? `  dropped ${entry.dropped}` : ''}`,
    ),
    '',
    `skill effectiveness:`,
    ...(skills.effectiveness.length === 0
      ? ['  (no skills)']
      : skills.effectiveness
          .slice(0, 10)
          .map(
            (entry) =>
              `  ${entry.name.padEnd(22)} ${entry.status.padEnd(10)} merged ${entry.merged}  read ${entry.reads}${entry.lastRead ? `  last ${String(entry.lastRead).slice(0, 10)}` : ''}`,
          )),
    ...(cohorts.length > 0
      ? [
          '',
          `cohorts (by month of merge, based on retained reads and current skill bodies):`,
          ...cohorts.map(
            (cohort) =>
              `  ${cohort.month}  merged ${String(cohort.merged).padStart(2)}  read ${`${Math.round(cohort.readRate * 100)}%`.padStart(4)}` +
              `${cohort.medianDaysToFirstRead === null ? '' : `  first read ${cohort.medianDaysToFirstRead}d`}` +
              `  still live ${cohort.stillLive}${cohort.replaced > 0 ? `  replaced ${cohort.replaced}` : ''}` +
              `${cohort.rolledBack > 0 ? `  rolled back ${cohort.rolledBack}` : ''}`,
          ),
        ]
      : []),
    ...(decay.fresh.length + decay.aging.length + decay.dormant.length + decay.never.length > 0
      ? [
          '',
          `decay (time since a skill was last read):`,
          `  fresh ≤30d ${decay.fresh.length}   aging 31-90d ${decay.aging.length}   dormant >90d ${decay.dormantCount}   never read ${decay.never.length}`,
          ...(decay.dormant.length > 0
            ? [`  dormant: ${decay.dormant.slice(0, 6).map((item) => `${item.name} (${item.daysSinceRead}d)`).join(', ')}`]
            : []),
        ]
      : []),
    ...(trend.length > 0
      ? [
          '',
          'trend (weekly):',
          ...trend.map(
            (bucket) =>
              `  ${bucket.week}  records ${String(bucket.records).padStart(3)}  learnable ${String(bucket.learnable).padStart(3)}  merges ${bucket.merges}  rollbacks ${bucket.rollbacks}`,
          ),
        ]
      : []),
    ...(promotion.candidates.length > 0
      ? [
          '',
          `promotion candidates (seen in 2+ of ${promotion.roots.length} project stores):`,
          ...promotion.candidates.slice(0, 10).map((item) => `  ${item.claim.slice(0, 70)}  (${item.projects.length} projects)`),
        ]
      : []),
    '',
    `replay (retained, raw verdicts): ${report.replay.runs} run(s) — ${verdicts.improved} improved, ${verdicts.tie} tie, ${verdicts.regressed} regressed` +
      ` — ${executors.docker} sandboxed, ${executors.local} host${executors.unrecorded > 0 ? `, ${executors.unrecorded} unrecorded` : ''}`,
    `replay in window: ${replayWindow.improved} improved, ${replayWindow.tie} tie, ${replayWindow.regressed} regressed` +
      ` — ${replayWindow.baselineUnscored} unscored baseline, ${replayWindow.excluded} other excluded`,
    `memory: ${memory.active} active, ${memory.scheduled} scheduled, ${memory.expired} expired, ${memory.retired + memory.rolled_back + memory.superseded} history`,
    '',
    `window: last ${days}d for records, skill usage, merge events and replay comparisons. Totals reflect retained files.`,
    ...(report.warnings.length > 0 ? ['', `WARNING — ${report.warnings.length} file(s) could not be read:`, ...report.warnings.map((item) => `  ${item}`)] : []),
  ]
  out(report, flags.json, lines.join('\n'))
}
