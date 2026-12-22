/**
 * `nebis trace`: one causal chain, from an observation to what an agent reads.
 *
 * The store keeps each stage in its own file family — a queue row, a batch, a
 * proposal, a ledger line, a version file, a usage record — joined only by ids.
 * So "why is this rule here, and is anyone using it" was answered by opening five
 * files in the right order, in the right scope, and knowing which fields to match.
 * That is exactly the work a tool should do, and the work nobody repeats often
 * enough to get fast at.
 *
 * A trace never invents a stage. When the file that would prove a link was pruned
 * (`QUEUE_RETENTION_DAYS`, `REPLAY_RETENTION_DAYS`, `VERSION_RETENTION`), the gap
 * is printed as a gap and named with the window that removed it. A chain that
 * silently stops at "no evidence" reads as a proposal with no evidence, which is
 * the opposite of what the store says.
 *
 * Three refs, because there are three questions:
 *   p-YYYYMMDD-NNN   what happened to this proposal
 *   <skill name>     where did this rule come from, and is it still read
 *   <session id>     what did this turn produce
 */

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { VERSION, die, loadConfig, out, resolvedScope } from './cli-core.mjs'
import { lifecycleOf } from './lifecycle.mjs'
import { refusalOfProposal, adviceFor } from './refusal.mjs'
import { DEFAULT_LOCALE, resolveLocale } from './locale.mjs'
import { findSkillWrite, layout, listProposals, listSkills, readMemory, readQueueRows, readSkill, readUsage, skillVersions } from './store.mjs'
import { nowIso, oneLine, readJsonl } from './util.mjs'
import { PROPOSAL_ID } from './validate.mjs'
import { observedSessions, proposalElsewhere } from './views.mjs'
import { loadTeam } from './team.mjs'

export const TRACE_FORMAT = 'nebis.trace'
export const TRACE_FORMAT_VERSION = 1

const BUCKETS = ['pending', 'merged', 'rejected', 'rolled_back']
const DAY_MS = 24 * 60 * 60 * 1000

function days(value, fallback) {
  const number = Number(value)
  return Number.isFinite(number) && number > 0 ? number : fallback
}

/**
 * `readSkill` for a name a proposal file carries.
 *
 * A pending proposal can name a target the current kernel refuses to build a path
 * from (`Bad_Name`, a reserved directory) — the file was written by an older
 * kernel, by hand, or by an agent that skipped validation. Tracing that proposal
 * used to die inside the name fence with a raw stack hint; the question "what
 * happened to this id" has nothing to do with whether the *target* is legal, so
 * the read degrades to "no live body" and the rest of the chain is still shown.
 */
function safeReadSkill(scope, name, cwd) {
  if (typeof name !== 'string' || name === '') return null
  try {
    return readSkill(scope, name, { cwd })
  } catch {
    return null
  }
}

function mtimeOf(file) {
  try {
    return new Date(fs.statSync(file).mtimeMs).toISOString()
  } catch {
    return null
  }
}

/**
 * Where a proposal id lives, across every bucket and every scope.
 *
 * `proposal show` takes a `--scope`; a trace should not need one to answer "what
 * happened to this id", because the answer is a property of the id. It reports
 * which store it found instead, so the reader knows which queue to look in.
 */
function locateProposal(id, scope, cwd) {
  for (const current of [scope, ...['project', 'user'].filter((other) => other !== scope)]) {
    for (const bucket of BUCKETS) {
      let rows = []
      // A store that does not exist yet throws nothing here: `listProposals`
      // treats a missing directory as an empty bucket.
      rows = listProposals(current, bucket, { cwd })
      const found = rows.find((proposal) => proposal?.id === id)
      if (found) return { scope: current, bucket, proposal: found }
    }
  }
  return null
}

/** The ledger lines about one id, oldest first. The ledger is never pruned. */
function ledgerFor(scope, cwd, match) {
  const file = layout(scope, { cwd }).ledger
  let rows = []
  try {
    rows = readJsonl(file)
  } catch {
    return { file, rows: [], unreadable: true }
  }
  return { file, rows: rows.filter(match), unreadable: false }
}

/**
 * A proposal, its evidence, its decision, what it became, and whether it is read.
 *
 * The evidence rows are checked against the queue rather than quoted: the gate
 * refused `evidence-not-observed`, so a trace that repeated the citation without
 * saying whether the store ever saw it would be repeating the agent's claim as if
 * it were the kernel's. `observed: null` means the queue no longer holds the
 * record — which is not the same as "never happened", and not the same as
 * "observed".
 */
function traceProposal(id, scope, cwd, { config, now, locale = DEFAULT_LOCALE }) {
  const found = locateProposal(id, scope, cwd)
  const gaps = []
  const warnings = []
  if (!found) {
    const elsewhere = proposalElsewhere(id, scope, cwd)
    return {
      found: false,
      storeScope: scope,
      elsewhere: elsewhere ?? null,
      gaps: [
        elsewhere
          ? `${id} is ${elsewhere.bucket} in the ${elsewhere.scope} store; re-run with --scope ${elsewhere.scope}`
          : `${id} is not a proposal in this store`,
      ],
      warnings,
    }
  }

  const proposal = found.proposal
  const storeScope = found.scope
  const observed = observedSessions(storeScope, cwd)
  const observedSet = new Set(observed.observedSessions)
  const evidence = (Array.isArray(proposal.evidence) ? proposal.evidence : []).map((entry) => {
    const session = typeof entry?.session === 'string' ? entry.session : null
    const signal = typeof entry?.signal === 'string' ? entry.signal : null
    const produced = session === null ? null : observed.observedSignals?.[session] ?? null
    const sources = session === null ? null : observed.observedSources?.[session]?.[signal] ?? null
    return {
      session,
      step: Number.isFinite(entry?.step) ? entry.step : null,
      signal,
      // true: the queue holds this session. false: it does not. null: no session
      // was named, so there is nothing to check.
      observed: session === null ? null : observedSet.has(session),
      producedSignal: Array.isArray(produced) ? produced.includes(signal) : null,
      sources,
    }
  })

  const ledger = ledgerFor(storeScope, cwd, (entry) => entry?.id === id)
  if (ledger.unreadable) warnings.push(`${oneLine(ledger.file)} could not be read; the history below is incomplete`)
  const history = ledger.rows.map((entry) => ({
    ts: entry.ts ?? null,
    event: entry.event ?? null,
    reason: entry.reason ?? null,
    risk: entry.risk ?? null,
  }))
  if (history.length === 0 && !ledger.unreadable) {
    // Proposals written before the ledger recorded them are the only case: the
    // append-only ledger has no retention. Saying which is which matters, because
    // "missing history" and "no decision yet" look the same otherwise.
    gaps.push('the ledger has no entry for this id (written before the ledger recorded proposals)')
  }

  // What it became. A memory proposal names a row; a skill proposal names a body
  // hash, and the write is looked up by reason `proposal:<id>`.
  let merge = null
  if (typeof proposal.memoryId === 'string' && proposal.memoryId !== '') {
    let rows = []
    try {
      rows = readMemory(storeScope, { cwd, onError: (err) => warnings.push(`${oneLine(err.file)} could not be read`) })
    } catch {
      warnings.push('memory.jsonl could not be read; the merged row is not shown')
    }
    const entry = rows.find((row) => row?.id === proposal.memoryId) ?? null
    merge = {
      kind: 'memory',
      id: proposal.memoryId,
      present: entry !== null,
      status: entry?.status ?? null,
      lifecycle: entry === null ? null : lifecycleOf(entry),
      kindOfClaim: entry?.kind ?? null,
      claim: entry === null ? null : oneLine(entry.claim, 200),
      validFrom: entry?.validFrom ?? null,
      validUntil: entry?.validUntil ?? null,
      supersedes: entry?.supersedes ?? null,
    }
    if (entry === null) gaps.push(`memory row ${proposal.memoryId} is not in memory.jsonl`)
  } else if (proposal.scope === 'skill') {
    const write = findSkillWrite(storeScope, id, { cwd })
    const live = safeReadSkill(storeScope, proposal.target, cwd)
    merge = {
      kind: 'skill',
      target: proposal.target ?? null,
      before: write?.before ?? proposal.beforeHash ?? null,
      after: write?.after ?? proposal.afterHash ?? null,
      // `live` is whether the body this merge wrote is still the one on disk.
      live: live !== null && typeof proposal.afterHash === 'string' ? live.hash.slice(0, 12) === proposal.afterHash : null,
      liveHash: live === null ? null : live.hash.slice(0, 12),
    }
  }

  // Whether anyone opened it: `usage proposal <id>` is the record the audit reads.
  let reads = { count: 0, last: null }
  let usageRows = []
  try {
    usageRows = readUsage(storeScope, { cwd, onError: (err) => warnings.push(`${oneLine(err.file)} could not be read`) })
  } catch {
    warnings.push('usage.jsonl could not be read; reads are not shown')
  }
  for (const row of usageRows) {
    if (row?.kind !== 'proposal' || row?.name !== id) continue
    reads.count += 1
    if (!reads.last || String(row.ts) > reads.last) reads.last = row.ts ?? null
  }

  // The windows that could have removed a link. `now` comes from the caller so a
  // test can state a date instead of racing the clock.
  const retention = {
    queue: days(config.QUEUE_RETENTION_DAYS, 90),
    replay: days(config.REPLAY_RETENTION_DAYS, 90),
    batches: days(config.BATCH_RETENTION_DAYS, 90),
    versions: Number.isFinite(Number(config.VERSION_RETENTION)) ? Number(config.VERSION_RETENTION) : 50,
  }
  if (evidence.some((entry) => entry.observed === false)) {
    gaps.push(
      `a cited session is not in the retained queue (QUEUE_RETENTION_DAYS ${retention.queue}d): ` +
        'the kernel cannot vouch for it either way',
    )
  }
  if (proposal.replay?.runId) {
    const runFile = path.join(layout(storeScope, { cwd }).replayRuns, `${proposal.replay.runId}.json`)
    if (!fs.existsSync(runFile)) {
      gaps.push(`replay run ${proposal.replay.runId} is no longer stored (REPLAY_RETENTION_DAYS ${retention.replay}d)`)
    }
  }
  const refusedAt = typeof proposal.rejectedAt === 'string' ? proposal.rejectedAt : null
  const ageDays = refusedAt === null ? null : Math.floor((now - Date.parse(refusedAt)) / DAY_MS)

  return {
    found: true,
    storeScope,
    bucket: found.bucket,
    proposal: {
      id: proposal.id ?? null,
      ts: proposal.ts ?? null,
      scope: proposal.scope ?? null,
      action: proposal.action ?? null,
      target: proposal.target ?? null,
      claim: oneLine(proposal.claim ?? '', 300),
      kind: proposal.kind ?? null,
      confidence: proposal.confidence ?? null,
      risk: proposal.risk ?? null,
      status: proposal.status ?? null,
      escalate: Array.isArray(proposal.escalate) ? proposal.escalate : [],
      forced: proposal.forced === true,
      overrode: Array.isArray(proposal.overrode) ? proposal.overrode : [],
      appliedAt: proposal.appliedAt ?? null,
      rejectedAt: proposal.rejectedAt ?? null,
      rolledBackAt: proposal.rolledBackAt ?? null,
      reason: proposal.reason ?? null,
      beforeHash: proposal.beforeHash ?? null,
      afterHash: proposal.afterHash ?? null,
      memoryId: proposal.memoryId ?? null,
    },
    // Only a rejection has a refusal; deriving one for a merged proposal would
    // invent a decision that was never made.
    refusal:
      found.bucket === 'rejected'
        ? { ...refusalOfProposal(proposal), advice: adviceFor(refusalOfProposal(proposal).code, { locale }) }
        : null,
    refusalAgeDays: ageDays,
    evidence,
    merge,
    reads,
    history,
    gaps,
    warnings,
  }
}

/**
 * Every scope that holds this skill, in resolution order — project first, not the
 * active scope first.
 *
 * `export` links the winner of project > user > builtin, so that order is the
 * only one in which `found[0]` is the body an agent actually loads. Starting from
 * the active scope printed a user-scope copy as live while a project copy was
 * shadowing it.
 *
 * A ref that is not a legal skill name (a session id with capitals, say) throws
 * from the name fence, so "is this a skill at all" must not be asked by letting
 * the exception escape: the caller is probing.
 */
function skillInScopes(name, _scope, cwd, config = {}) {
  const found = []
  // `team` is a read-only source in the same resolution order export uses
  // (project > team > user > builtin). Leaving it out made a skill the agent
  // really loads look unknown to `trace`.
  let team = null
  for (const current of ['project', 'team', 'user', 'builtin']) {
    let skill = null
    try {
      if (current === 'team') {
        team ??= loadTeam({ cwd, config })
        const entry = team.skills.find((row) => row.name === name)
        if (entry) skill = { hash: entry.hash, file: entry.file }
      } else {
        skill = readSkill(current, name, { cwd })
      }
    } catch {
      return []
    }
    if (skill) found.push({ scope: current, hash: skill.hash.slice(0, 12), file: skill.file })
  }
  return found
}

/**
 * A skill: where the body came from, which versions exist, and whether it is read.
 *
 * The version list is the part that was genuinely hard to assemble — one stored
 * file per write, with the proposal that caused it recorded only in the ledger's
 * `reason` — and the shadowing part is the fact that decides whether the rule is
 * loaded at all.
 */
function traceSkill(name, scope, cwd, { config }) {
  const gaps = []
  const warnings = []
  const scopes = skillInScopes(name, scope, cwd, config)
  if (scopes.length === 0) {
    const known = [
      ...['project', 'user', 'builtin'].flatMap((current) => listSkills(current, { cwd })),
      ...loadTeam({ cwd, config }).skills.map((row) => row.name),
    ]
    return {
      found: false,
      storeScope: scope,
      gaps: [
        known.includes(name)
          ? `skill ${name} exists but not in a scope this store resolves`
          : `no skill named ${name}`,
      ],
      warnings,
    }
  }
  const live = scopes[0]
  const inherited = scopes.slice(1)

  let versions = []
  let proposals = []
  let reads = { count: 0, last: null, inWindow: 0 }
  const fromTeam = live.scope === 'team'
  if (fromTeam) {
    gaps.push('the team source is read-only: no local versions, proposals or reads are stored for it')
  } else {
    let ledgerRows = []
    const ledger = ledgerFor(live.scope, cwd, (entry) => entry?.event === 'skill:write' && entry?.skill === name)
    if (ledger.unreadable) warnings.push(`${oneLine(ledger.file)} could not be read; version reasons are missing`)
    ledgerRows = ledger.rows
    const reasonOf = new Map()
    for (const entry of ledgerRows) {
      if (typeof entry.after === 'string') reasonOf.set(entry.after, { reason: entry.reason ?? null, ts: entry.ts ?? null })
    }
    for (const version of skillVersions(live.scope, name, { cwd })) {
      const written = reasonOf.get(version.hash) ?? null
      versions.push({ hash: version.hash, at: mtimeOf(version.file), reason: written?.reason ?? null })
    }
    // Oldest last is how a human reads a body's history; the store lists newest
    // first because retention keeps the newest. Sort by time so both agree here.
    versions.sort((a, b) => String(b.at ?? '').localeCompare(String(a.at ?? '')))
    const retention = Number.isFinite(Number(config.VERSION_RETENTION)) ? Number(config.VERSION_RETENTION) : 50
    if (versions.length >= retention) {
      gaps.push(
        `this store keeps ${retention} versions of a skill; the oldest ones were pruned, so the chain above is a tail`,
      )
    }

    // Which proposals touched this name, and what the store did with each.
    for (const bucket of BUCKETS) {
      for (const proposal of listProposals(live.scope, bucket, { cwd })) {
        if (proposal?.scope !== 'skill' || proposal?.target !== name) continue
        proposals.push({
          id: proposal.id ?? null,
          bucket,
          action: proposal.action ?? null,
          risk: proposal.risk ?? null,
          forced: proposal.forced === true,
          at: proposal.appliedAt ?? proposal.rejectedAt ?? proposal.rolledBackAt ?? proposal.ts ?? null,
          refusal: bucket === 'rejected' ? refusalOfProposal(proposal).code : null,
        })
      }
    }
    proposals.sort((a, b) => String(b.at ?? '').localeCompare(String(a.at ?? '')))

    let usageRows = []
    try {
      usageRows = readUsage(live.scope, { cwd, onError: (err) => warnings.push(`${oneLine(err.file)} could not be read`) })
    } catch {
      warnings.push('usage.jsonl could not be read; reads are not shown')
    }
    const usageDays = days(config.USAGE_RETENTION_DAYS, 180)
    const sinceMs = Date.now() - usageDays * DAY_MS
    for (const row of usageRows) {
      if (row?.kind !== 'skill' || row?.name !== name) continue
      reads.count += 1
      const when = typeof row.ts === 'string' ? Date.parse(row.ts) : NaN
      if (Number.isFinite(when) && when >= sinceMs) reads.inWindow += 1
      if (!reads.last || String(row.ts) > reads.last) reads.last = row.ts ?? null
    }
    if (reads.last === null) {
      gaps.push(`no read is recorded in the last ${usageDays}d (USAGE_RETENTION_DAYS) — the rule is loaded by every session that resolves it, and nothing shows it being opened`)
    }
  }

  // The body itself still has to be readable: a skill that fails to parse is
  // exported as nothing, and `doctor` is the only other place that says so.
  // A team skill has no store to read: its text came from the team source.
  const body = fromTeam
    ? { text: loadTeam({ cwd, config }).skills.find((row) => row.name === name)?.text ?? '' }
    : readSkill(live.scope, name, { cwd })
  const frontmatter = /^---\r?\n([\s\S]*?)\r?\n---/.exec(body?.text ?? '')
  const description = /^description:\s*(.*)$/m.exec(frontmatter?.[1] ?? '')?.[1]?.trim() ?? null

  return {
    found: true,
    storeScope: live.scope,
    skill: {
      name,
      live: { scope: live.scope, hash: live.hash, file: live.file, bytes: Buffer.byteLength(body?.text ?? '', 'utf8'), description },
      // Later entries lose to the earlier one and are never loaded; `export`
      // prints the same list as `shadowed`.
      shadowed: inherited,
      versions,
      proposals,
      reads,
    },
    gaps,
    warnings,
  }
}

/**
 * A session: the turns it produced, the windows they opened, and what came out.
 *
 * This is the only ref that can start a chain at the beginning, and it is the one
 * a reader reaches for when the loop looks idle: "this turn failed, did anything
 * notice". A missing record is reported as one of the three things it can be —
 * never recorded, pruned, or recorded into another store — instead of as "no".
 */
function traceSession(id, scope, cwd, { config }) {
  const gaps = []
  const warnings = []
  const stores = [scope, ...['project', 'user'].filter((other) => other !== scope)]
  const records = []
  const observedIn = []
  for (const current of stores) {
    let rows = []
    try {
      rows = readQueueRows(current, { cwd })
    } catch {
      warnings.push(`the ${current} queue could not be read`)
      continue
    }
    const mine = rows.filter((row) => row?.session === id)
    if (mine.length === 0) continue
    observedIn.push(current)
    for (const row of mine) {
      records.push({
        store: current,
        ts: row.ts ?? null,
        tool: row.tool ?? null,
        outcome: row.outcome ?? null,
        source: row.source ?? null,
        signals: (Array.isArray(row.signals) ? row.signals : []).map((signal) => ({
          // @see traceSession — a non-array `signals` is normalised to [] here, so
          // the `learnable` line below can read `row.signals` safely.
          type: signal?.type ?? null,
          name: signal?.name ?? null,
          count: Number.isFinite(signal?.count) ? signal.count : null,
          refs: Array.isArray(signal?.refs) ? signal.refs.slice(0, 3).map((ref) => oneLine(ref, 120)) : [],
        })),
      })
    }
  }
  records.sort((a, b) => String(a.ts ?? '').localeCompare(String(b.ts ?? '')))

  const retention = {
    queue: days(config.QUEUE_RETENTION_DAYS, 90),
    batches: days(config.BATCH_RETENTION_DAYS, 90),
  }
  if (records.length === 0) {
    gaps.push(
      `no retained record names this session: it was never recorded here, recorded into another store, ` +
        `or pruned (QUEUE_RETENTION_DAYS ${retention.queue}d). ` +
        `If this ref was meant as a proposal id or a skill name, pass --kind`,
    )
  }

  // Batches that carried this session. A batch stores the records it was opened
  // with, which is why this link survives the queue's own retention only until
  // `gc` prunes the batch.
  const batches = []
  const seenBatches = new Set()
  // Batches live in the same stores the records came from. Reading only the
  // active scope printed `batches: []` plus a false "no retained batch" gap for
  // a session whose batch sat in the other store.
  for (const current of stores) {
    const batchDir = layout(current, { cwd }).batches
    try {
      for (const name of fs.readdirSync(batchDir).filter((file) => file.endsWith('.json'))) {
        try {
          const batch = JSON.parse(fs.readFileSync(path.join(batchDir, name), 'utf8'))
          const carried = Array.isArray(batch?.records) ? batch.records.some((row) => row?.session === id) : false
          if (!carried) continue
          const batchId = batch.id ?? name.replace(/\.json$/, '')
          if (seenBatches.has(batchId)) continue
          seenBatches.add(batchId)
          batches.push({
            id: batchId,
            created: batch.created ?? null,
            closedAt: batch.closedAt ?? null,
            closeReason: batch.closeReason ?? null,
            produced: Number.isFinite(batch.produced) ? batch.produced : null,
          })
        } catch {
          /* an unreadable batch is `doctor`'s finding, not a reason to fail a trace */
        }
      }
    } catch (err) {
      if (err.code !== 'ENOENT') warnings.push(`the batches directory could not be read (${oneLine(err.code ?? err.message)})`)
    }
  }
  if (batches.length === 0 && records.length > 0) {
    gaps.push(`no retained batch carried this session (BATCH_RETENTION_DAYS ${retention.batches}d)`)
  }

  // Proposals citing it, in every bucket and every store that observed it.
  const proposals = []
  for (const current of new Set([scope, ...observedIn])) {
    for (const bucket of BUCKETS) {
      for (const proposal of listProposals(current, bucket, { cwd })) {
        const cites = (Array.isArray(proposal?.evidence) ? proposal.evidence : []).some(
          (entry) => entry?.session === id,
        )
        if (!cites) continue
        proposals.push({
          id: proposal.id ?? null,
          storeScope: current,
          bucket,
          scope: proposal.scope ?? null,
          action: proposal.action ?? null,
          target: proposal.target ?? null,
          risk: proposal.risk ?? null,
          signals: (Array.isArray(proposal.evidence) ? proposal.evidence : [])
            .filter((entry) => entry?.session === id)
            .map((entry) => entry.signal ?? null),
        })
      }
    }
  }

  return {
    found: records.length > 0 || proposals.length > 0 || batches.length > 0,
    storeScope: scope,
    observedIn,
    session: {
      id,
      records,
      learnable: records.some((row) => row.signals.some((signal) => signal.type === 'S1' || signal.type === 'S2')),
      batches,
      proposals,
    },
    gaps,
    warnings,
  }
}

/**
 * Build the chain for one ref. The caller has already resolved the scope.
 *
 * `kind` is explicit or inferred: an id that looks like a proposal id is one
 * (`p-YYYYMMDD-N` is a filename the store itself validates), a name that resolves
 * as a skill is a skill, and everything else is treated as a session id. Nothing
 * is guessed silently — a ref that resolves as nothing is a bad invocation, and
 * `cmdTrace` says so instead of returning an empty tree.
 */
export function buildTrace(
  scope,
  ref,
  { cwd = process.cwd(), home = os.homedir(), kind = null, config = {}, now = Date.now(), locale = DEFAULT_LOCALE } = {},
) {
  // The proposal-id test is the kernel's own (`validate.PROPOSAL_ID`), not a
  // looser copy: an id shape the store refuses is not an id, and inferring
  // "proposal" for it routed a session id like `p-20261210-1` away from the
  // session it actually names.
  const looksLikeProposal = PROPOSAL_ID.test(ref)
  const wanted = kind ?? (looksLikeProposal ? 'proposal' : skillInScopes(ref, scope, cwd, config).length > 0 ? 'skill' : 'session')
  const base = {
    format: TRACE_FORMAT,
    formatVersion: TRACE_FORMAT_VERSION,
    generatedAt: nowIso(new Date(now)),
    kernel: { version: VERSION },
    ref,
    kind: wanted,
    storeScope: scope,
    // The language this document's sentences are written in, so a consumer that
    // renders them knows which one it is holding.
    locale,
  }
  if (wanted === 'proposal') {
    const proposal = traceProposal(ref, scope, cwd, { config, now, locale })
    // An id-shaped ref that is a proposal nowhere may still be a session id. The
    // inference is a guess; this is the confirmation, and the fallback keeps a
    // guess from turning into "no such thing".
    if (!proposal.found && proposal.elsewhere === null && kind === null) {
      const session = traceSession(ref, scope, cwd, { config })
      if (session.found) return { ...base, kind: 'session', ...session }
    }
    return { ...base, ...proposal }
  }
  if (wanted === 'skill') return { ...base, ...traceSkill(ref, scope, cwd, { config }) }
  return { ...base, ...traceSession(ref, scope, cwd, { config }) }
}

/** `null` and `undefined` print as an absence, not as the word "null". */
function shown(value, fallback = '—') {
  return value === null || value === undefined || value === '' ? fallback : String(value)
}

/** The chain as a terminal-readable tree. One line per fact, no box drawing. */
export function formatTrace(trace) {
  const lines = []
  const store = `(${trace.storeScope} store)`
  if (trace.kind === 'proposal') {
    if (!trace.found) {
      lines.push(`proposal ${trace.ref}  ${store}`, '')
      for (const gap of trace.gaps) lines.push(`  ${gap}`)
      return lines.join('\n')
    }
    const p = trace.proposal
    const decidedAt = p.appliedAt ?? p.rejectedAt ?? p.rolledBackAt ?? null
    const reads =
      trace.reads.count === 0 ? '0' : `${trace.reads.count} (last ${shown(String(trace.reads.last ?? '').slice(0, 10))})`
    lines.push(
      `proposal ${p.id}  ${p.scope}/${p.action}  ${p.target ?? ''}  ${store}`,
      '',
      `  claim      ${p.claim}`,
      `  risk       ${p.risk}${trace.refusal ? `  — ${trace.refusal.code}` : ''}` +
        `${p.forced ? `  forced${p.overrode.length > 0 ? ` (${p.overrode.join(', ')})` : ''}` : ''}` +
        `${p.escalate.length > 0 ? `  escalate ${p.escalate.join(', ')}` : ''}`,
      `  status     ${shown(p.status)}${decidedAt === null ? '' : `  at ${decidedAt}`}`,
    )
    if (trace.refusal) lines.push(`  refusal    ${trace.refusal.category}  ${trace.refusal.advice ?? ''}`)
    if (trace.evidence.length === 0) {
      lines.push('  evidence   (none recorded — the shape check refuses this today)')
    } else {
      lines.push('  evidence')
      for (const entry of trace.evidence) {
        const seen =
          entry.observed === null
            ? 'no session named'
            : entry.observed
              ? `observed${entry.producedSignal === false ? ', but that signal was not produced' : ''}`
              : 'not in the retained queue'
        const layers = Array.isArray(entry.sources) && entry.sources.length > 0 ? ` [${entry.sources.join(', ')}]` : ''
        lines.push(`    ${String(entry.session ?? 'unknown').slice(0, 48)}  step ${entry.step ?? '?'}  ${entry.signal ?? '?'}  ${seen}${layers}`)
      }
    }
    if (trace.merge) {
      lines.push(
        trace.merge.kind === 'memory'
          ? `  memory     ${trace.merge.id}  ${trace.merge.lifecycle}${trace.merge.validUntil ? `  until ${trace.merge.validUntil}` : ''}` +
              `${trace.merge.supersedes ? `  supersedes ${trace.merge.supersedes}` : ''}`
          : `  skill      ${trace.merge.target}  ${trace.merge.live === null ? 'unknown' : trace.merge.live ? 'this body is live' : `live body is ${trace.merge.liveHash}`}`,
      )
    }
    lines.push(`  reads      ${reads}`)
    if (trace.history.length > 0) {
      lines.push('  history')
      for (const row of trace.history) {
        lines.push(`    ${row.ts ?? ''}  ${row.event ?? ''}${row.reason ? `  reason=${row.reason}` : ''}${row.risk ? `  risk=${row.risk}` : ''}`)
      }
    }
    if (trace.gaps.length > 0) {
      lines.push('  gaps')
      for (const gap of trace.gaps) lines.push(`    ${gap}`)
    }
    // The skill and session branches print these; the proposal branch did not, so
    // an unreadable ledger or usage log was visible in `--json` and invisible on
    // screen — the one place the reader was actually looking.
    if (trace.warnings.length > 0) {
      for (const warning of trace.warnings) lines.push(`  warning    ${warning}`)
    }
    return lines.join('\n')
  }

  if (trace.kind === 'skill') {
    lines.push(`skill ${trace.ref}  ${store}`, '')
    if (!trace.found) {
      for (const gap of trace.gaps) lines.push(`  ${gap}`)
      return lines.join('\n')
    }
    const s = trace.skill
    lines.push(
      `  live       ${s.live.hash}  ${s.live.scope}  ${s.live.bytes} bytes`,
      `  reads      ${s.reads.count}  last ${shown(String(s.reads.last ?? '').slice(0, 10))}  (${s.reads.inWindow} in the usage window)`,
    )
    if (s.shadowed.length > 0) {
      lines.push(`  shadowed   ${s.shadowed.map((item) => `${item.scope}:${item.hash}`).join(', ')} (never loaded here)`)
    }
    if (s.versions.length > 0) {
      lines.push('  versions')
      for (const version of s.versions) {
        lines.push(`    ${version.hash}  ${String(version.at ?? '').slice(0, 10)}  ${version.reason ?? '(no ledger entry)'}`)
      }
    } else {
      lines.push('  versions   (none stored: written before version files, or by hand)')
    }
    if (s.proposals.length > 0) {
      lines.push('  proposals')
      for (const proposal of s.proposals) {
        lines.push(
          `    ${proposal.id}  ${proposal.bucket.padEnd(12)} ${String(proposal.at ?? '').slice(0, 10)}  ${proposal.action}` +
            `${proposal.forced ? '  forced' : ''}${proposal.refusal ? `  ${proposal.refusal}` : ''}`,
        )
      }
    }
    for (const gap of trace.gaps) lines.push(`  gap        ${gap}`)
    if (trace.warnings.length > 0) for (const warning of trace.warnings) lines.push(`  warning    ${warning}`)
    return lines.join('\n')
  }

  lines.push(`session ${trace.ref}  ${store}`, '')
  if (!trace.found) {
    for (const gap of trace.gaps) lines.push(`  ${gap}`)
    return lines.join('\n')
  }
  const s = trace.session
  if (s.records.length > 0) {
    lines.push('  turns')
    for (const row of s.records) {
      const signals = row.signals.map((signal) => `${signal.type}:${signal.name}${signal.count ? ` x${signal.count}` : ''}`).join(' ')
      lines.push(
        `    ${row.ts ?? ''}  ${String(row.tool ?? 'unknown').padEnd(16)} ${String(row.outcome ?? '').padEnd(8)} ` +
          `${signals || '(no signal)'}${row.source ? `  [${row.source}]` : ''}`,
      )
    }
  }
  if (s.batches.length > 0) {
    lines.push('  batches')
    for (const batch of s.batches) {
      lines.push(
        `    ${batch.id}  ${batch.closeReason ?? 'open'}  produced ${batch.produced ?? '?'}  ${batch.closedAt ?? batch.created ?? ''}`,
      )
    }
  }
  if (s.proposals.length > 0) {
    lines.push('  proposals')
    for (const proposal of s.proposals) {
      lines.push(
        `    ${proposal.id}  ${proposal.bucket.padEnd(12)} ${proposal.scope}/${proposal.action}  ${proposal.target ?? ''}`,
      )
    }
  }
  for (const gap of trace.gaps) lines.push(`  gap        ${gap}`)
  if (trace.warnings.length > 0) for (const warning of trace.warnings) lines.push(`  warning    ${warning}`)
  return lines.join('\n')
}

export function cmdTrace(flags, args, cwd) {
  const ref = args[0]
  if (typeof ref !== 'string' || ref === '') {
    die('trace needs a proposal id, a skill name or a session id', 2)
  }
  if (flags.kind !== undefined && !['proposal', 'skill', 'session'].includes(flags.kind)) {
    die('--kind must be proposal, skill or session', 2)
  }
  const scope = resolvedScope(flags, cwd)
  const root = layout(scope, { cwd, home: os.homedir() }).root
  if (!fs.existsSync(root)) die(`no ${scope} store at ${root} — run nebis init first`, 2)
  const config = loadConfig(cwd)
  const trace = buildTrace(scope, ref, {
    cwd,
    home: os.homedir(),
    kind: flags.kind ?? null,
    config,
    locale: resolveLocale(flags.locale),
  })
  // A ref that names nothing is a bad invocation, not an empty report: `trace`
  // exists to answer a question, and "no such thing" is a different answer from a
  // chain whose links were pruned. `die` keeps `--json` to one document
  // (`{error, code}`), which is the shape every other failure has.
  if (!trace.found) {
    die(trace.gaps[0] ?? `${ref} is not a proposal, a skill or a session in this store`, 2)
  }
  out(trace, flags.json, formatTrace(trace))
}
