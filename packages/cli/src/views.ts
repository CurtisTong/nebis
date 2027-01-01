/**
 * Read-model helpers the views share.
 *
 * `analytics` and `audit` both have to answer "is this merged item still the one
 * on disk?", and they must answer it the same way: a skill is compared by the
 * hash of its live body, a memory row by whether the id it wrote is still merged.
 * One definition, because two views disagreeing about what is live is how a
 * rollback becomes invisible.
 */

import path from 'node:path'
import os from 'node:os'
import fs from 'node:fs'
import { INDEX_MARKER, INDEX_SKILL, descriptionOf, indexDescription, tierOf } from './export.js'
import { checkConfigValues } from './risk.js'
import { loadTeam } from './team.js'
import { findProjectRoot, resolveConfig, resolutionOrder } from './scope.js'
import { beginStoreTx, commitStoreTx, finishStoreTx, layout, listProposals, listSkills, moveProposal, findSkillWrite, readSkill, restoreSkill, rollbackMemoryProposal, skillVersions, removeSkill, readQueueRows, readQueueRowEntries, readQueuePruneDates, writeSkill } from './store.js'
import { LedgerWriteError } from './ledger.js'
import { readJson } from './util.js'
import { out } from './cli-core.js'
import { evidenceRecordDigest } from './evidence-chain.js'
import { verifyQueueRecordAuth, type QueueAuthVerifyOptions } from './queue-auth.js'
import type { EvidenceSessionScope } from './evidence-chain.js'
import type { ConfigSource, ScopeName } from './scope.js'
import type { MemoryRecord, QueueRecord, SkillVersionEntry, StoredProposal } from './store.js'
import type { LoadedTeam } from './team.js'

export interface OtherScopePending {
  scope: string
  count: number
}

export type ConfigErrorView = {
  scope: ScopeName
  file: string
  error: string | undefined
}

export type ConfigValueWarningView = {
  scope: ScopeName
  file: string
  key: string
  value: unknown
  problem: string
}

export type SkillDescriptionSources = Record<string, Map<string, number | null>>

export interface SkillDescriptionProposal {
  scope?: string
  target?: string
  patch?: { after?: string }
}

export interface SkillDescriptionUsage {
  skills: number
  skillsByScope: Record<string, number>
  descChars: number
  descPct: number
  contextTokens: number
}

export type ObservedQueueRecord = {
  session: string
  signals: string[]
  source: string
  correctionCategories: Record<string, number>
  id?: string
  project?: string | null
  cwd?: string | null
  storeScope?: string
  observedAt?: string | null
  queueDay?: string | null
  recordDigest?: string | null
  authStatus?: 'verified' | 'invalid' | 'unsigned' | 'legacy' | 'unverifiable'
  authHostId?: string | null
  [key: string]: unknown
}

export type ObservedSessionsResult = {
  observedSessions: string[]
  observedRecords: Record<string, ObservedQueueRecord>
  /** Every retained record for an id, across stores and rows (duplicates stay visible). */
  observedRecordIndex: Record<string, ObservedQueueRecord[]>
  /** Per session, the store/project each contributing row came from. */
  observedSessionScopes: Record<string, EvidenceSessionScope[]>
  observedSignals: Record<string, string[]> & Record<string, Array<string | null>>
  observedCategories: Record<string, Record<string, Record<string, number>>>
  observedSources: Record<string, Record<string, string[]>>
  observedLayerCounts: Record<string, Record<string, Record<string, number>>>
  observedProject: string | null
  observedProjectRoot: string | null
  /** Queue days the ledger recorded as pruned by retention. */
  prunedQueueDates: string[]
}

function observedProjectRootOf(cwd: string): string | null {
  try {
    return findProjectRoot(cwd, { home: os.homedir() }) ?? path.resolve(cwd)
  } catch {
    return null
  }
}

function observedProjectLabelOf(cwd: string): string | null {
  const root = observedProjectRootOf(cwd)
  return root === null ? null : path.basename(root)
}

export interface RollbackResult {
  ok: boolean
  id?: string
  error?: string
  memoryChanged?: boolean
  beforeHash?: string | null
  afterHash?: string | null
}

export type QueueSummary = {
  total: number
  learnable: number
  malformed: number
  signals: { S1: number; S2: number; S3: number }
  corrections: { explicit: number; instruction: number; preference: number; negation: number }
  hostInjected: number
  byTool: Array<{ tool: string; records: number; failed: number; corrections: number }>
}

/**
 * Pending proposals that the current scope cannot show.
 *
 * The store is layered and `proposal list` reads one layer, so a user-scope
 * backlog was invisible from inside a project: the loop could sit with an
 * unreviewed proposal and every command said zero.
 */
export function pendingInOtherScopes(scope: string, cwd: string): OtherScopePending[] {
  return ['project', 'user', 'builtin']
    .filter((other) => other !== scope)
    .map((other) => ({ scope: other, count: listProposals(other, 'pending', { cwd }).length }))
    .filter((entry) => entry.count > 0)
}

export function configErrors(cwd: string): ConfigErrorView[] {
  const { __sources } = resolveConfig({ cwd })
  return (__sources ?? [])
    .filter((source: ConfigSource) => source.error)
    .map((source: ConfigSource) => ({ scope: source.scope, file: source.file, error: source.error }))
}

/**
 * Values that parse but are out of range, per file that set them.
 *
 * Checked per source rather than on the merged object: a project file that
 * overrides a good user value must be the one blamed.
 */
export function configValueWarnings(cwd: string): ConfigValueWarningView[] {
  const warnings: ConfigValueWarningView[] = []
  for (const { scope, root } of resolutionOrder({ cwd })) {
    const file = scope === 'builtin' ? path.join(root, 'defaults.json') : path.join(root, 'config.json')
    let raw: unknown
    try {
      raw = readJson(file, null)
    } catch {
      // Unparsable files are `configErrors`' business; do not report them twice.
      continue
    }
    if (!raw || typeof raw !== 'object') continue
    for (const problem of checkConfigValues(raw as Record<string, unknown>)) {
      warnings.push({ scope, file, ...problem })
    }
  }
  return warnings
}

function descriptionCost(text: unknown): number | null {
  return tierOf(text) === 'core' ? descriptionOf(text, null).length : null
}

// 报告中的每条提案都基于同一份快照独立预测。null 表示按需加载。
export function skillDescriptionSources(
  cwd: string,
  config: Record<string, unknown>,
  { home, team = loadTeam({ cwd, home, config }) }: { home?: string; team?: LoadedTeam } = {},
): SkillDescriptionSources {
  const layers: SkillDescriptionSources = {}
  for (const current of ['project', 'team', 'user', 'builtin']) {
    if (current === 'team') {
      if (team.configured) layers.team = new Map(team.skills.map(({ name, text }): [string, number | null] => [name, descriptionCost(text)]))
      continue
    }
    const costs = new Map<string, number | null>()
    for (const name of listSkills(current, { cwd, home })) {
      const skill = readSkill(current, name, { cwd, home })
      if (!skill || (name === INDEX_SKILL && skill.text.includes(INDEX_MARKER))) continue
      costs.set(name, descriptionCost(skill.text))
    }
    layers[current] = costs
  }
  return layers
}

export function skillDescriptionUsage(
  scope: string,
  cwd: string,
  config: Record<string, unknown>,
  { proposal, sources = skillDescriptionSources(cwd, config) }: { proposal?: SkillDescriptionProposal; sources?: unknown } = {},
): SkillDescriptionUsage {
  const layers: SkillDescriptionSources = { ...(sources as SkillDescriptionSources) }
  if (proposal?.scope === 'skill') {
    layers[scope] = new Map(layers[scope]).set(proposal.target as string, descriptionCost((proposal.patch as { after?: string }).after))
  }
  const seen = new Set<string>()
  const byScope: Record<string, number> = {}
  let chars = 0
  let skills = 0
  let indexScope: string | null = null
  let entries = 0
  for (const [current, costs] of Object.entries(layers)) {
    byScope[current] = 0
    for (const [name, cost] of costs) {
      if (seen.has(name)) continue
      seen.add(name)
      if (cost === null) {
        // 团队条目进入项目索引。多个作用域的同名索引也只暴露最高优先级的一份。
        const owner = current === 'team' ? 'project' : current
        indexScope ??= owner
        if (owner === indexScope) entries++
        continue
      }
      byScope[current]++
      skills++
      chars += cost
    }
  }
  // 用导出器的描述预测首次生成、条目数变化和最后一项升级后的索引成本。
  if (entries && !seen.has(INDEX_SKILL)) {
    byScope[indexScope!]++
    skills++
    chars += indexDescription(entries, indexScope).length
  }
  const contextTokens = Number(config.CONTEXT_TOKENS) > 0 ? Number(config.CONTEXT_TOKENS) : 200000
  return {
    skills,
    skillsByScope: byScope,
    descChars: chars,
    descPct: (chars / 4 / contextTokens) * 100,
    contextTokens,
  }
}

/**
 * A proposal id may exist in exactly one bucket. `moveProposal` writes the
 * destination before unlinking the source, so a crash in between leaves the id
 * in two buckets; replaying `accept` on that duplicate would apply the change
 * twice. Both entry points refuse an id that already left `pending`.
 */
/**
 * Where else a proposal id lives, as the scope that has it.
 *
 * `proposal show/accept/reject/rollback` answered `no proposal p-…` for one filed
 * in the other scope — the same "missing item vs missing flag" confusion `usage`
 * and `versions` had. One lookup for all four.
 */
export function proposalElsewhere(id: unknown, scope: string, cwd: string): { scope: string; bucket: string } | null {
  for (const other of ['project', 'user', 'builtin']) {
    if (other === scope) continue
    for (const bucket of ['pending', 'merged', 'rejected', 'rolled_back']) {
      if (listProposals(other, bucket, { cwd }).some((proposal) => proposal?.id === id)) {
        return { scope: other, bucket }
      }
    }
  }
  return null
}

export function rollbackMergedProposal(scope: string, id: string, cwd: string, reason: string = 'manual'): RollbackResult {
  const merged = listProposals(scope, 'merged', { cwd }).find((proposal) => proposal.id === id)
  if (!merged) {
    // A rollback asked about a proposal in the other scope is the same "missing
    // flag, not missing item" case as the other three actions.
    const other = proposalElsewhere(id, scope, cwd)
    return {
      ok: false,
      error: other
        ? `no merged proposal ${id} in ${scope} scope; it is ${other.bucket} in ${other.scope} — re-run with --scope ${other.scope}`
        : `no merged proposal ${id}`,
    }
  }

  let memoryChanged = false
  let beforeHash: string | null | undefined = merged.beforeHash
  let afterHash: string | null | undefined = merged.afterHash
  if (merged.scope === 'skill' && (beforeHash === undefined || afterHash === undefined)) {
    const ledger = findSkillWrite(scope, id, { cwd })
    if (ledger) {
      beforeHash = ledger.before
      afterHash = ledger.after
    }
  }

  let txStarted = false
  try {
    // The merged body, kept so a failed settle can put the store back. A skill
    // rollback writes the body first and moves the proposal second; if the move
    // fails the skill already holds the pre-merge body while the proposal is
    // still `merged`, and a retry would be refused by the afterHash fence
    // (`skill changed since merge`) — stuck. Undoing the body write lets the
    // same rollback be retried from the reviewed state.
    let mergedBody: string | null = null
    if (merged.scope === 'skill') {
      const current = readSkill(scope, merged.target, { cwd })
      if (!current) {
        // The rollback target is the *previous* body, and that one is stored as a
        // version. Refusing is right — a human deleted the skill and should say
        // so — but the refusal has to carry the command that finishes the job,
        // which is what `versions --restore` does with exactly this body.
        const available =
          typeof beforeHash === 'string' &&
          skillVersions(scope, merged.target, { cwd }).some((row: SkillVersionEntry) => row.hash === beforeHash)
        return {
          ok: false,
          error: available
            ? `cannot roll back ${id}: skill ${merged.target} is missing; its pre-merge body is stored — ` +
              `run \`nebis versions ${merged.target} --restore ${beforeHash}\``
            : `cannot roll back ${id}: skill ${merged.target} is missing and its pre-merge body is not stored`,
        }
      }
      if (afterHash && current.hash.slice(0, 12) !== afterHash) {
        return {
          ok: false,
          error: `cannot roll back ${id}: skill changed since merge (current ${current.hash.slice(0, 12)} != ${afterHash}); use versions --restore after reviewing`,
        }
      }
      if (beforeHash === undefined) {
        return {
          ok: false,
          error: `cannot roll back ${id}: no prior version link; restore a version explicitly with versions --restore`,
        }
      }
      mergedBody = current.text
      beginStoreTx(
        scope,
        {
          op: 'proposal.rollback',
          proposalId: id,
          proposalScope: 'skill',
          target: merged.target,
          mergedBody,
          beforeHash: beforeHash ?? null,
          afterHash: afterHash ?? null,
        },
        { cwd },
      )
      txStarted = true
      if (beforeHash) {
        const restored = restoreSkill(scope, merged.target, beforeHash, { reason: `rollback:${id}` }, { cwd })
        if (!restored) {
          finishStoreTx(scope, { cwd })
          txStarted = false
          return { ok: false, error: `cannot roll back ${id}: version ${beforeHash} not found` }
        }
      } else {
        removeSkill(scope, merged.target, { reason: `rollback:${id}` }, { cwd })
      }
    } else if (merged.scope === 'memory') {
      const memoryTx = beginStoreTx(
        scope,
        {
          op: 'proposal.rollback',
          proposalId: id,
          proposalScope: 'memory',
          target: merged.target,
        },
        { cwd },
      )
      txStarted = true
      rollbackMemoryProposal(scope, merged, {
        cwd,
        txId: memoryTx.txId,
        eventId: `${memoryTx.txId}:memory.rollback`,
      })
      memoryChanged = true
    }

    const settleMeta = { reason }
    const committedTx = txStarted
      ? commitStoreTx(
          scope,
          {
            op: 'proposal.rollback',
            proposalId: id,
            proposalScope: merged.scope,
            target: merged.target,
            settleMeta,
          },
          { cwd },
        )
      : null
    const moveMeta = committedTx
      ? { ...settleMeta, txId: committedTx.txId, eventId: `${committedTx.txId}:proposal.rolled_back` }
      : settleMeta

    // `rolledBackAt` is stamped by `moveProposal`, which now records the decision
    // time for every bucket instead of relying on each caller to remember.
    let moved: StoredProposal | null
    try {
      moved = moveProposal(scope, id, 'merged', 'rolled_back', moveMeta, { cwd })
      if (txStarted) {
        finishStoreTx(scope, { cwd })
        txStarted = false
      }
    } catch (err) {
      // If the proposal already left `merged/` (or landed in `rolled_back/`),
      // keep the committed journal so the next recovery can finish cleanup/ledger.
      const stillMerged = listProposals(scope, 'merged', { cwd }).some((proposal) => proposal.id === id)
      const landedRolledBack = listProposals(scope, 'rolled_back', { cwd }).some((proposal) => proposal.id === id)
      if (landedRolledBack) {
        throw err
      }
      // A committed transaction whose move failed keeps its journal so recovery
      // can finish the settlement; only a move that never landed is cleaned up.
      if (merged.scope === 'skill' && stillMerged && mergedBody !== null) {
        try {
          writeSkill(scope, merged.target, mergedBody, { reason: `rollback:${id}:undo` }, { cwd })
        } catch (undoErr) {
          return {
            ok: false,
            memoryChanged,
            error:
              `cannot roll back ${id}: ${(err as Error).message}; the skill body was restored but could not be ` +
              `put back (${(undoErr as Error).message}) — inspect it before retrying`,
          }
        }
      }
      if (stillMerged) throw err
      if (txStarted) {
        finishStoreTx(scope, { cwd })
        txStarted = false
      }
      return { ok: true, id, beforeHash: beforeHash ?? null, afterHash: afterHash ?? null }
    }
    if (!moved) throw new Error('proposal not found in merged')
    return { ok: true, id, beforeHash: beforeHash ?? null, afterHash: afterHash ?? null }
  } catch (err) {
    if (txStarted) {
      const landedRolledBack = listProposals(scope, 'rolled_back', { cwd }).some((proposal) => proposal.id === id)
      // The memory rollback writes the merged proposal's `memoryRollback`
      // digest before memory.jsonl: its presence means memory was changed even
      // when the ledger append then failed. Keep the prepared journal so
      // recovery can append memory:rollback and a retry can finish the move.
      const memoryApplied = merged.scope === 'memory' && memoryRollbackApplied(scope, id, cwd)
      if (memoryApplied) memoryChanged = true
      // Keep the journal only when the ledger could not record the change. A
      // non-ledger move failure (e.g. a blocked destination) is retried from
      // the `memoryRollback` digest / merged body; recovery of the committed
      // journal would otherwise settle the move before the retry can check
      // whether memory changed since merge.
      const keepJournal = !landedRolledBack && err instanceof LedgerWriteError
      if (!landedRolledBack && !keepJournal) {
        try {
          finishStoreTx(scope, { cwd })
        } catch {
          /* preserve original error */
        }
      }
    }
    return { ok: false, memoryChanged, error: `cannot roll back ${id}: ${(err as Error).message}` }
  }
}

function memoryRollbackApplied(scope: string, id: string, cwd: string): boolean {
  const file = path.join(layout(scope, { cwd }).merged, `${id}.json`)
  try {
    const merged = readJson<{ memoryRollback?: { after?: unknown } } | null>(file)
    return Boolean(merged?.memoryRollback?.after)
  } catch {
    return false
  }
}

export function mergedLiveState(
  scope: string,
  proposal: StoredProposal,
  { cwd, memory }: { cwd: string; memory?: Map<string, MemoryRecord> },
): 'live' | 'missing' | 'replaced' {
  if (proposal?.scope === 'skill') {
    if (typeof proposal.afterHash !== 'string') return 'live'
    const live = readSkill(scope, proposal.target, { cwd })
    if (live === null) return 'missing'
    return live.hash.slice(0, 12) === proposal.afterHash ? 'live' : 'replaced'
  }
  if (proposal?.scope === 'memory') {
    if (typeof proposal.memoryId !== 'string') return 'live'
    const entry = memory?.get(proposal.memoryId)
    if (!entry) return 'missing'
    return entry.status === 'merged' ? 'live' : 'replaced'
  }
  return 'live'
}

/**
 * Sessions the store has actually seen.
 *
 * Bounded: the queue holds at most `QUEUE_RETENTION_DAYS` of records, and a
 * proposal only needs "was this session observed" — the set, not the rows.
 */
export function observedSessions(scope: string, cwd: string): ObservedSessionsResult {
  // session -> signal -> the layers that produced it. A signal is not one fact:
  // the same `S1` may have been parsed out of a transcript once and asserted by
  // an agent another time, and the proposal cites the session, not the row.
  const seen = new Map<string, Map<string, { sources: Set<string>; categories: Record<string, number>; counts: Record<string, number> }>>()
  // id -> exact observation, for Evidence v2. Older rows without an id remain
  // valid session-level evidence but cannot be cited by observationId.
  const records = new Map<string, ObservedQueueRecord>()
  // Every retained record for an id. A duplicate id is not last-writer-wins: the
  // gate resolves it as ambiguous and asks for a human, so one store's row can
  // never silently overwrite another's.
  const recordIndex = new Map<string, ObservedQueueRecord[]>()
  const sessionScopes: Record<string, EvidenceSessionScope[]> = {}
  // Both scopes: a hook records into whichever store it was wired for, so a
  // user-scope proposal routinely cites sessions the project queue saw. Read the
  // raw files rather than `readQueueSince(…, 0)`, because a session observed in
  // a row with an unreadable timestamp is still an observation.
  const authKeyCache: NonNullable<QueueAuthVerifyOptions['keyCache']> = new Map()
  const authOriginCache: NonNullable<QueueAuthVerifyOptions['originCache']> = new Map()
  // Running from $HOME makes the project and user layouts resolve to the same
  // directory. Reading that queue twice doubled every observation and made a
  // single observationId look ambiguous; a store is one evidence source no
  // matter how many scope names point at it.
  const visitedRoots = new Set<string>()
  const canonicalOf = (root: string) => {
    try { return fs.realpathSync(root) } catch { return root }
  }
  const userCanonicalRoot = canonicalOf(layout('user', { cwd }).root)
  for (const current of new Set([scope, 'project', 'user'])) {
    try {
      const storeRoot = layout(current, { cwd }).root
      const canonicalRoot = canonicalOf(storeRoot)
      if (visitedRoots.has(canonicalRoot)) continue
      visitedRoots.add(canonicalRoot)
      // Under $HOME the project layout resolves to the same directory as the
      // user store. Records written there are user-store rows no matter which
      // scope name discovered the directory; labeling them `project` would
      // let a project proposal treat cross-project user evidence as its own.
      const effectiveScope = current === 'project' && canonicalRoot === userCanonicalRoot ? 'user' : current
      for (const { day, record } of readQueueRowEntries(effectiveScope, { cwd })) {
        if (typeof record?.session !== 'string' || record.session === '') continue
        const authCheck = verifyQueueRecordAuth(
          storeRoot,
          record as unknown as Record<string, unknown>,
          { keyCache: authKeyCache, originCache: authOriginCache },
        )
        // Records written before the field cannot be classified; `unknown` is
        // not `agent`, so they neither vouch nor accuse.
        const source =
          record.source === 'agent' || record.source === 'human' || record.source === 'plugin' || record.source === 'native-hook'
            ? record.source
            : 'unknown'
        const bySignal = seen.get(record.session) ?? new Map<string, { sources: Set<string>; categories: Record<string, number>; counts: Record<string, number> }>()
        const recordSignals: string[] = []
        const recordCategories: Record<string, number> = {}
        for (const signal of record.signals ?? []) {
          if (typeof signal?.type !== 'string') continue
          if (!recordSignals.includes(signal.type)) recordSignals.push(signal.type)
          for (const [category, count] of Object.entries(signal.categories ?? {})) {
            if (typeof count !== 'number' || !Number.isFinite(count) || count <= 0) continue
            recordCategories[category] = (recordCategories[category] ?? 0) + count
          }
          const entry = bySignal.get(signal.type) ?? { sources: new Set<string>(), categories: {}, counts: {} }
          entry.sources.add(source)
          // How many observations of this signal came from each layer. The set
          // alone cannot answer "is the one this proposal leans on an agent's own
          // claim?" — and that question is the difference between evidence the
          // kernel parsed and evidence a model typed.
          entry.counts[source] = (entry.counts[source] ?? 0) + 1
          // What kind of feedback each S2 was, summed across the rows that
          // produced it: one row can carry several.
          for (const [category, count] of Object.entries(signal.categories ?? {})) {
            if (typeof count !== 'number' || !Number.isFinite(count) || count <= 0) continue
            entry.categories[category] = (entry.categories[category] ?? 0) + count
          }
          bySignal.set(signal.type, entry)
        }
        seen.set(record.session, bySignal)
        const project = typeof record.project === 'string' && record.project !== '' ? record.project : null
        const recordCwd = typeof record.cwd === 'string' && record.cwd !== '' ? record.cwd : null
        const observedAt = typeof record.ts === 'string' ? record.ts : null
        const recordId = typeof record.id === 'string' && record.id !== '' ? record.id : null
        const scopeList = sessionScopes[record.session] ?? []
        scopeList.push({ storeScope: effectiveScope, project, cwd: recordCwd, queueDay: day, id: recordId })
        sessionScopes[record.session] = scopeList
        if (recordId !== null) {
          const entry: ObservedQueueRecord = {
            id: recordId,
            session: record.session,
            signals: recordSignals,
            source,
            correctionCategories: recordCategories,
            project,
            cwd: recordCwd,
            storeScope: effectiveScope,
            observedAt,
            queueDay: day,
            recordDigest: evidenceRecordDigest(record),
            authStatus: authCheck.status,
            authHostId: authCheck.hostId,
          }
          const key = `${effectiveScope}:${recordId}`
          // Keep the first row for a namespaced key; the index below carries
          // every row so duplicate ids remain visible as ambiguous.
          if (!records.has(key)) records.set(key, entry)
          const list = recordIndex.get(recordId) ?? []
          list.push(entry)
          recordIndex.set(recordId, list)
        }
      }
    } catch {
      /* an unreadable queue simply does not vouch for anything */
    }
  }
  // No cap: the gate treats this list as the complete membership set. A
  // `slice(0, 5000)` made session #5001 look fabricated (`evidence-not-observed`)
  // even though the queue held it; the projections below are built from the
  // same in-memory map either way, so dropping the cap costs nothing extra.
  const sessions: string[] = [...seen.keys()]
  return {
    observedSessions: sessions,
    // Per observation id, the exact record a proposal may cite, namespaced by the
    // store it came from. An empty map means the retained queue has no id-bearing
    // observations to verify against.
    observedRecords: Object.fromEntries(records),
    observedRecordIndex: Object.fromEntries(recordIndex),
    observedSessionScopes: sessionScopes,
    // Per session, which signals it actually produced.
    observedSignals: Object.fromEntries(
      sessions.map((session) => [session, [...(seen.get(session) ?? new Map()).keys()]]),
    ),
    // Per session and signal, how the feedback was classified (S2 only carries
    // categories). A missing entry means the adapter did not classify.
    observedCategories: Object.fromEntries(
      sessions.map((session) => [
        session,
        Object.fromEntries(
          [...(seen.get(session) ?? new Map())]
            .filter(([, entry]) => Object.keys(entry.categories).length > 0)
            .map(([type, entry]) => [type, entry.categories]),
        ),
      ]),
    ),
    // Per session and signal, which layers produced it: `native-hook` and
    // `plugin` are adapter conclusions, `agent` is the model asserting.
    observedSources: Object.fromEntries(
      sessions.map((session) => [
        session,
        Object.fromEntries(
          [...(seen.get(session) ?? new Map())].map(([type, entry]) => [type, [...entry.sources]]),
        ),
      ]),
    ),
    // Per session and signal, how many observations each layer contributed.
    // `proposal show` reads it so a reviewer can see that a claim rests on four
    // parsed corrections and one the model typed, rather than on "S2 observed".
    observedLayerCounts: Object.fromEntries(
      sessions.map((session) => [
        session,
        Object.fromEntries(
          [...(seen.get(session) ?? new Map())].map(([type, entry]) => [type, { ...entry.counts }]),
        ),
      ]),
    ),
    observedProject: observedProjectLabelOf(cwd),
    observedProjectRoot: observedProjectRootOf(cwd),
    // A proposal in one store can cite an observation retained by the other
    // store's queue; GC records `gc:queue-pruned` in the ledger of the store it
    // pruned, so read both ledgers to attribute the loss to retention.
    prunedQueueDates: [
      ...new Set([
        ...readQueuePruneDates(scope, { cwd }),
        ...readQueuePruneDates(scope === 'user' ? 'project' : 'user', { cwd }),
      ]),
    ],
  }
}

/**
 * What a window of queued records contains, in the shape both `analytics` and
 * `report` publish.
 *
 * The loop's first stage is the one number every later number is divided by, so
 * it is defined once: `analytics` asks for a collector's view of it and `report`
 * asks for a funnel, and the two must not disagree about how many turns were
 * learnable. `isLearnable` is the kernel's own predicate — `S1` or `S2`, not the
 * shape of the record — so a malformed row that happens to carry a `signals`
 * array is still counted the same way `reflect` would count it.
 *
 * A record with no usable `signals` is counted in `total` and in `malformed`:
 * it is a turn the loop received and could not read, which is not the same as a
 * clean turn.
 */
/**
 * A correction whose `refs` pointer is text the host injected.
 *
 * DSH delivered every context block through `user/message` until 444f08e, so a
 * `Round 2/256 continue working` was recorded as the user objecting — and the
 * record's `source` was `plugin`, which the gate treats as evidence. The adapter
 * no longer does that, but the rows it already wrote are history: the queue is an
 * audit trail, not a workspace, so they are not rewritten. They are counted
 * apart instead, and a correction that points at host markup is not a correction
 * a person made.
 *
 * Matched on the markup rather than on the date of the fix, because a capture
 * from an older plugin carries the same shape and the point is the content.
 */
const HOST_INJECTED_REF = /^<(goal_round|goal_complete|skill_content|skill_resources|subagent-settled|tool-jobs|user-approval|schedule)\b/i

export function isHostInjectedRef(ref: unknown): boolean {
  return typeof ref === 'string' && (HOST_INJECTED_REF.test(ref) || ref.startsWith('Background subagent '))
}

export function summarizeQueue(records: unknown): QueueSummary {
  const signals = { S1: 0, S2: 0, S3: 0 }
  const corrections = { explicit: 0, instruction: 0, preference: 0, negation: 0 }
  const byTool = new Map<string, { tool: string; records: number; failed: number; corrections: number }>()
  // A correction the host wrote, not a person. Summed here so `analytics` can
  // report it beside the real ones instead of inflating them.
  let hostInjected = 0
  let learnable = 0
  let malformed = 0
  const rows = Array.isArray(records) ? (records as QueueRecord[]) : []
  for (const record of rows) {
    const tool = typeof record?.tool === 'string' && record.tool !== '' ? record.tool : 'unknown'
    const entry = byTool.get(tool) ?? { tool, records: 0, failed: 0, corrections: 0 }
    entry.records += 1
    // An outcome is read whether or not the signals are, so a row the kernel
    // cannot classify still counts as failed for the adapter that produced it.
    if (record?.outcome === 'failed' || record?.outcome === 'partial') entry.failed += 1
    if (!Array.isArray(record?.signals)) {
      malformed += 1
      byTool.set(tool, entry)
      continue
    }
    let learnableRecord = false
    for (const signal of record.signals) {
      if (signal?.type !== undefined && signal.type in signals) (signals as Record<string, number>)[signal.type] += 1
      if (signal?.type === 'S1' || signal?.type === 'S2') learnableRecord = true
      if (signal?.type === 'S2') {
        entry.corrections += 1
        const refs = Array.isArray(signal?.refs) ? signal.refs : []
        if (refs.some(isHostInjectedRef)) {
          hostInjected += 1
          if (refs.every(isHostInjectedRef)) continue
        }
      }
      for (const [kind, count] of Object.entries(signal?.categories ?? {})) {
        if (kind in corrections && typeof count === 'number' && Number.isFinite(count)) (corrections as Record<string, number>)[kind] += count
      }
    }
    if (learnableRecord) learnable += 1
    byTool.set(tool, entry)
  }
  return {
    total: Array.isArray(records) ? records.length : 0,
    learnable,
    malformed,
    signals,
    corrections,
    hostInjected,
    byTool: [...byTool.values()].sort((a, b) => b.records - a.records || a.tool.localeCompare(b.tool)),
  }
}
